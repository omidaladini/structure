"""Start real disposable workspaces without running agents or app dependencies."""
import fcntl
import http.client
import json
import os
from pathlib import Path
import pty
import re
import secrets
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import time

cli = str(Path(__file__).resolve().parents[2] / 'structure')


def attach(name, env):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 34, 120, 0, 0))
    proc = subprocess.Popen([cli, 'start', name], env=env, stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    output = b''
    try:
        until = time.monotonic() + 90
        # Keep draining the PTY after selection. On macOS even the rest of the
        # first frame can fill its output queue and block the Docker client.
        selected = False
        while time.monotonic() < until:
            if not select.select([master], [], [], .2)[0]:
                if proc.poll() is not None:
                    break
                continue
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            output += chunk
            if not selected and b'SELECT YOUR HARNESS' in output:
                os.write(master, b'0')
                selected = True
                until = time.monotonic() + 20
        assert selected and b'Detached.' in output, output[-1000:]
        assert proc.wait(timeout=5) == 0, 'Detach failed'
    finally:
        os.close(master)
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def check(image, home):
    name = 'life-' + secrets.token_hex(6)
    container = 'structure-' + name
    tmp = home / 'temporary'
    for folder in [tmp, home / 'apps', home / 'libs']:
        folder.mkdir()
    env = dict(os.environ, STRUCTURE_HOME=str(home), TMPDIR=str(tmp), STRUCTURE_ANIMATION='off', TERM='xterm-256color')
    for key in ('OPENAI_API_KEY', 'ANTHROPIC_API_KEY'):
        env.pop(key, None)
    (home / 'config.yaml').write_text(f'apps_dir: {home}/apps\nlibs_dir: {home}/libs\ndocker_image: {image}\nremote_control: false\n')
    app = home / 'apps' / name

    def run(*args):
        return subprocess.check_output(args, env=env, text=True, timeout=60).strip()

    def inspect():
        return json.loads(run('docker', 'inspect', container))[0]

    def database(query):
        return run('docker', 'exec', '--user', 'dev', container, 'psql', '-d', 'postgres', '-Atc', query)

    def web():
        # Keep the private link and session cookie out of terminal output.
        # The launcher can become ready just before the web server starts.
        deadline = time.monotonic() + 30
        while True:
            result = subprocess.run([cli, 'web', name], env=env, text=True, capture_output=True, timeout=15)
            if result.returncode == 0:
                link = result.stdout
                break
            if time.monotonic() >= deadline or 'service is starting' not in result.stderr:
                raise AssertionError('Private web link unavailable')
            time.sleep(.5)
        match = re.search(r'http://localhost:(\d+)/codex/#key=([0-9a-f]{64})', link)
        assert match, 'Missing private web link'
        connection = http.client.HTTPConnection('127.0.0.1', int(match[1]), timeout=10)
        try:
            def request(path, method='GET', body=None, headers=None):
                connection.request(method, '/codex/' + path, body, headers or {})
                response = connection.getresponse()
                response.read()
                return response
            # A saved key can outlive the web process during container restarts.
            while True:
                try:
                    assert request('').status == 200
                    break
                except (ConnectionError, http.client.RemoteDisconnected):
                    connection.close()
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(.25)
            assert request('api/session').status == 401
            login = request('api/login', 'POST', json.dumps({'key': match[2]}),
                            {'Content-Type': 'application/json', 'X-Structure-Request': '1'})
            assert login.status == 200
            cookie = login.getheader('Set-Cookie').split(';')[0]
            assert request('api/session', headers={'Cookie': cookie}).status == 200
        finally:
            connection.close()
        return link

    # Simulate a pre-existing Claude login with a brand-new project.
    (home / 'claude').mkdir(mode=0o700)
    credentials = home / 'claude' / '.credentials.json'
    credentials.write_text('{"fixture":true}')
    credentials.chmod(0o600)
    run(cli, 'new', name)
    (app / 'setup.sh').write_text('echo started >> starts.txt\n')
    try:
        attach(name, env)
        info = inspect()
        target = '/home/dev/.claude/.credentials.json'
        assert any(m['Destination'] == target for m in info['Mounts'])
        assert run('docker', 'exec', '--user', 'dev', container, 'cat', target) == credentials.read_text()
        assert (app / '.claude' / '.credentials.json').read_bytes() == b''
        stage = home / 'runtime' / info['Config']['Labels']['structure.staging']
        assert stage.is_dir() and stage.stat().st_mode & 0o777 == 0o700
        first = web()
        database('CREATE TABLE desktop_probe AS SELECT 42 AS value')
        attach(name, env)
        assert inspect()['Id'] == info['Id']
        assert (app / 'starts.txt').read_text() == 'started\n'
        assert list((home / 'runtime').iterdir()) == [stage]
        # Match the grace period used by structure stop on shared filesystems.
        run('docker', 'stop', '--time', '20', info['Id'])
        assert inspect()['State']['ExitCode'] == 0, 'Workspace did not shut down cleanly'
        shutil.rmtree(tmp)
        tmp.mkdir()
        attach(name, env)
        assert inspect()['Id'] == info['Id']
        assert web() == first and database('SELECT value FROM desktop_probe') == '42'
        run(cli, 'stop', name)
        assert not stage.exists()
        attach(name, env)
        assert inspect()['Id'] != info['Id']
        assert web() == first and database('SELECT value FROM desktop_probe') == '42'
        assert (app / 'starts.txt').read_text().splitlines() == ['started'] * 3
        run(cli, 'stop', name)
        assert not list((home / 'runtime').iterdir())
        print(image, 'passed detach, reattach, temp cleanup, restart, web authentication and database persistence', flush=True)
    finally:
        try:
            remaining = json.loads(subprocess.check_output(['docker', 'inspect', container], stderr=subprocess.DEVNULL, timeout=15))[0]
        except subprocess.CalledProcessError:
            remaining = None
        if remaining and any(m['Destination'] == '/app/apps/' + name and
                             Path(m['Source']).resolve() == app.resolve() for m in remaining['Mounts']):
            run('docker', 'rm', '-f', remaining['Id'])


for tag in sys.argv[1:] or ['structure:latest', 'structure:debian']:
    with tempfile.TemporaryDirectory(prefix='structure lifecycle ') as root:
        check(tag, Path(root))
