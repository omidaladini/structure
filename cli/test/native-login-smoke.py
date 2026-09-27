"""Real native sign-in screens with empty disposable credential mounts.
Codex is network-disabled. OpenCode permits its baseline dependency bootstrap,
but no provider is selected and no real credentials or model requests are used.
"""
import fcntl, os, pty, re, select, struct, subprocess, tempfile, termios, time
from pathlib import Path


def check(image, harness):
    with tempfile.TemporaryDirectory(prefix='structure-native-login-') as root:
        home = Path(root) / 'credentials'
        home.mkdir()
        if harness == 'codex':
            (home / 'config.toml').write_text('cli_auth_credentials_store = "file"\n')
        target = '/home/dev/.codex' if harness == 'codex' else '/home/dev/.local/share/opencode'
        name = 'structure-native-login-' + harness + '-' + str(os.getpid())
        args = ['docker', 'run', '--rm', '--init', '-it', '--name', name,
                '--network', 'none' if harness == 'codex' else 'bridge',
                '-e', 'TERM=xterm-256color', '-e', 'STRUCTURE_MAIL_APP=native-login-test',
                '-e', 'CODEX_HOME=/home/dev/.codex',
                '-e', 'OPENCODE_DISABLE_DEFAULT_PLUGINS=1', '-e', 'OPENCODE_DISABLE_MODELS_FETCH=1',
                '-e', 'HOST_UID=' + str(os.getuid()), '-e', 'HOST_GID=' + str(os.getgid()),
                '-v', str(home) + ':' + target,
                image, 'node', '/usr/local/lib/structure/mail/dist/wrapper.mjs', harness, harness]
        args += ['--dangerously-bypass-approvals-and-sandbox'] if harness == 'codex' else ['--auto']
        pid, fd = pty.fork()
        if pid == 0:
            os.execvp(args[0], args)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
        output = b''
        def drain(seconds):
            nonlocal output
            until = time.monotonic() + seconds
            while time.monotonic() < until:
                if select.select([fd], [], [], .1)[0]:
                    try: chunk = os.read(fd, 65536)
                    except OSError: return
                    output += chunk
                    if b'\x1b[6n' in chunk: os.write(fd, b'\x1b[1;1R')
        def screen():
            return re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', output.decode(errors='replace'))
        try:
            for _ in range(60):
                drain(1)
                if harness == 'codex' and 'Sign in' in screen(): break
                if harness == 'opencode' and ('Ask anything' in screen() or 'Ask a question' in screen()): break
            if harness == 'opencode':
                os.write(fd, b'/connect')
                drain(.3)
                os.write(fd, b'\r')
                drain(5)
                assert 'Connect a provider' in screen() or 'Select provider' in screen(), screen()[-5000:]
            else:
                assert 'Sign in' in screen(), screen()[-5000:]
            assert not (home / 'auth.json').exists(), 'Merely opening sign-in must not create credentials'
            print(image, harness + ': native sign-in available inside managed tab with empty persistent home', flush=True)
        finally:
            Path('/tmp/native-login-' + harness + '-' + image.split(':')[-1] + '.terminal').write_bytes(output)
            subprocess.run(['docker', 'rm', '-f', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            os.close(fd)
            os.waitpid(pid, 0)

if __name__ == '__main__':
    for image in ['structure:latest', 'structure:debian']:
        for harness in ['codex', 'opencode']:
            check(image, harness)
