"""Run with python3 test/launcher-smoke.py after building both images.
Uses a real PTY and synthetic harness commands; no credentials or model calls.
"""
import errno
import fcntl
import json
import os
import pty
import select
import subprocess
import struct
import termios
import time


def check_image(image):
    first = "sleep 300 & echo $! > /tmp/structure-service.pid; psql -d postgres -Atc 'select pg_postmaster_start_time()' > /tmp/structure-pg-start; echo FIRST_OK; exit 7"
    second = "kill -0 $(cat /tmp/structure-service.pid) && test \"$(cat /tmp/structure-pg-start)\" = \"$(psql -d postgres -Atc 'select pg_postmaster_start_time()')\" && echo SERVICES_STILL_ALIVE"
    config = {'app': 'launcher-test', 'initial': None, 'entries': [
        {'name': 'claude', 'label': 'Claude', 'command': ['sh', '-c', first]},
        {'name': 'codex', 'label': 'Codex', 'command': ['sh', '-c', second]},
        {'name': 'opencode', 'label': 'OpenCode', 'command': ['sh', '-c', 'echo INTERRUPT_ME; sleep 300']},
    ]}
    container = 'structure-menu-test-' + str(os.getpid())
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp('docker', ['docker', 'run', '--rm', '--network', 'none', '--init', '-it', '--name', container,
            '-e', 'STRUCTURE_LAUNCHER_CONFIG=' + json.dumps(config), image,
            'node', '/usr/local/lib/structure/launcher.mjs'])
    output = b''
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH',34,100,0,0))
    def expect(text, timeout=60):
        nonlocal output
        target = text.encode()
        end = time.monotonic() + timeout
        while target not in output:
            if time.monotonic() > end:
                raise AssertionError('Timed out waiting for ' + text + '\n' + output.decode(errors='replace'))
            if select.select([fd], [], [], 0.2)[0]:
                try:
                    chunk = os.read(fd, 65536)
                except OSError as error:
                    if error.errno == errno.EIO:
                        chunk = b''
                    else:
                        raise
                if not chunk:
                    raise AssertionError('Container exited before ' + text + '\n' + output.decode(errors='replace'))
                output += chunk
        output = output.split(target, 1)[1]
    try:
        expect('SELECT YOUR HARNESS')
        animation = b''
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if select.select([fd], [], [], 0.1)[0]:
                animation += os.read(fd, 65536)
        frames = animation.split(b'\x1b[?2026h')[1:]
        assert 2 <= len(frames) <= 30, f'Animation frame count outside limits: {len(frames)}'
        assert len(set(frames)) >= 2, 'The live geometry was static'
        assert len(animation) < 65000, 'Animation exceeded its output budget'
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH',24,80,0,0))
        output = b''
        expect('SELECT YOUR HARNESS')
        before = subprocess.check_output(['docker', 'inspect', '-f', '{{.Id}} {{.State.Pid}}', container])
        os.write(fd, b'claude\n')
        expect('FIRST_OK')
        expect('Harness exited (7)')
        expect('SELECT YOUR HARNESS')
        os.write(fd, b'\x1b[B\r')
        expect('SERVICES_STILL_ALIVE')
        expect('SELECT YOUR HARNESS')
        after = subprocess.check_output(['docker', 'inspect', '-f', '{{.Id}} {{.State.Pid}}', container])
        assert before == after, 'Container or init process changed across switch'
        os.write(fd, b'Open Code\n')
        expect('INTERRUPT_ME')
        os.write(fd, b'\x03')
        expect('SELECT YOUR HARNESS')
        os.write(fd, b'\x03')
        expect('Choose 0 to exit')
        def collect(seconds):
            data = b''
            until = time.monotonic() + seconds
            while time.monotonic() < until:
                if select.select([fd], [], [], 0.05)[0]:
                    data += os.read(fd, 65536)
            return data
        collect(0.3)  # Drain the final interaction repaint.
        assert not collect(0.6), 'Animation continued after input'
        os.write(fd, b'\x1bOQ')  # F2 resumes motion.
        resumed = collect(1.5)
        assert resumed.count(b'\x1b[?2026h') >= 2, 'F2 did not resume animation'
        os.write(fd, b'\x1bOQ')
        collect(0.3)
        assert not collect(0.6), 'F2 did not pause animation'
        os.write(fd, b'0')
        expect('Tucking the container in')
        end = time.monotonic() + 20
        while True:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                assert os.waitstatus_to_exitcode(status) == 0, status
                break
            if time.monotonic() > end:
                raise AssertionError('Explicit exit did not stop the container')
            time.sleep(0.1)
        print(image + ': animation, resize, switching, service lifetime, crash, Ctrl-C and exit passed')
    finally:
        subprocess.run(['docker', 'rm', '-f', container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(fd)


for image in ['structure:latest', 'structure:debian']:
    check_image(image)
