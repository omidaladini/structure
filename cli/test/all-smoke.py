"""Real Zellij + PTY, synthetic harnesses, no credentials or network access."""
import errno
import fcntl
import json
import os
import pty
from pathlib import Path
import tempfile
import sys
import re
import select
import struct
import subprocess
import termios
import time


def check_image(image):
    names = ['claude', 'codex', 'opencode']
    entries = []
    for name, label in zip(names, ['Claude', 'Codex', 'OpenCode']):
        script = f"echo $$ > /tmp/{name}.pid; pwd > /tmp/{name}.cwd; echo {name}_READY; exec sleep 300"
        entries.append({'name': name, 'label': label, 'command': ['sh', '-c', script]})
    app = 'all-test-' + str(os.getpid())
    config = {'app': app, 'initial': None, 'entries': entries}
    container = 'structure-' + app
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp('docker', ['docker', 'run', '--rm', '--network', 'none', '--init', '-it', '--name', container, '--label', 'structure.runtime=web-v1',
            *(['-v', os.environ['MAIL_TEST_DIST']+':/usr/local/lib/structure/mail/dist:ro'] if os.environ.get('MAIL_TEST_DIST') else []),
            '-e', 'TERM=xterm-256color', '-e', 'ZELLIJ=0', '-e', 'ZELLIJ_SESSION_NAME=outer-do-not-touch',
            '-e', 'STRUCTURE_LAUNCHER_CONFIG=' + json.dumps(config), image,
            'node', '/usr/local/lib/structure/launcher.mjs'])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 120, 0, 0))
    output = b''
    def read_terminal(master):
        try:
            chunk = os.read(master, 65536)
        except OSError as error:
            if error.errno == errno.EIO:
                return b''
            raise
        if b'\x1b[6n' in chunk:
            os.write(master, b'\x1b[1;1R')
        return chunk
    def drain(timeout=0.1):
        nonlocal output
        if select.select([fd], [], [], timeout)[0]:
            output += read_terminal(fd)
    def expect(text, timeout=30):
        nonlocal output
        end = time.monotonic() + timeout
        while text.encode() not in output:
            if time.monotonic() > end:
                raise AssertionError('Waiting for ' + text + '\n' + output[-16000:].decode(errors='replace'))
            drain()
        output = output.split(text.encode(), 1)[1]
    def inside(script, check=True):
        result = subprocess.run(['docker', 'exec', '--user', 'dev', container, 'sh', '-c', script], capture_output=True, text=True, timeout=10)
        if check:
            assert result.returncode == 0, result.stderr + result.stdout
        return result
    def eventually(script, timeout=20):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            drain()
            result = inside(script, check=False)
            if result.returncode == 0:
                return result.stdout
        raise AssertionError('Container check failed: ' + script + '\n' + output[-16000:].decode(errors='replace'))
    try:
        expect('SELECT YOUR HARNESS')
        assert inside('codex --version').stdout.startswith('codex-cli ')
        pg_start = inside("psql -d postgres -Atc 'select pg_postmaster_start_time()'").stdout
        inside('sleep 300 >/dev/null 2>&1 & echo $! > /tmp/app-service.pid')
        os.write(fd, b'4')
        expect('Opening zellij')
        eventually('test -f /tmp/claude.pid && test -f /tmp/codex.pid && test -f /tmp/opencode.pid')
        pids = inside('cat /tmp/claude.pid /tmp/codex.pid /tmp/opencode.pid').stdout.split()
        for name in names:
            assert inside(f'cat /tmp/{name}.cwd').stdout.strip() == '/app'
        zellij = 'set -- /tmp/structure-all-*/sockets; export ZELLIJ_SOCKET_DIR="$1"; unset ZELLIJ ZELLIJ_SESSION_NAME; '
        tabs = json.loads(inside(zellij + 'zellij action list-tabs --json --state').stdout)
        assert [tab['name'] for tab in tabs] == ['Claude', 'Codex', 'OpenCode', 'Mailbox', 'Observe'], tabs
        panes = json.loads(inside(zellij + 'zellij action list-panes --json').stdout)
        terminals = [pane for pane in panes if not pane['is_plugin']]
        assert len(terminals) == 5
        assert all(p['pane_x'] == 1 and p['pane_columns'] == 118 and p['pane_y'] == 2 and p['pane_rows'] == 25 for p in terminals), terminals
        # Inset geometry must survive a smaller terminal; only the visible tab resizes.
        output = b''
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
        eventually(zellij + "zellij action list-panes --json | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d);process.stdin.on(\"end\",()=>process.exit(JSON.parse(s).some(p=>!p.is_plugin&&p.tab_name===\"Claude\"&&p.pane_x===1&&p.pane_columns===78&&p.pane_y===2&&p.pane_rows===19)?0:1))'")
        # Check the actual terminal output, not just the KDL: a complete purple box.
        end = time.monotonic() + 10
        while not all(marker in output for marker in ['╭'.encode(), '╮'.encode(), '╰'.encode(), '╯'.encode(), b'38;2;192;132;252']):
            assert time.monotonic() < end, 'Purple rounded workspace frame was not rendered'
            drain()
        # Click the rendered Codex tab while the keyboard is in locked mode.
        labels = []
        end = time.monotonic() + 10
        while not labels:
            rows = re.findall(rb'\x1b\[(\d+);(\d+)H(.*?)(?=\x1b\[\d+;\d+H)', output, re.S)
            labels = []
            for y, x, row in rows:
                row = re.sub(rb'\x1b\][^\x07]*?(?:\x07|\x1b\\)', b'', row)
                row = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', row)
                text = row.decode(errors='replace')
                if 'Claude' in text and 'Codex' in text:
                    labels.append((int(y), int(x), text))
            if not labels:
                assert time.monotonic() < end, 'Could not locate rendered tab bar\n' + output[-24000:].decode(errors='replace')
                drain()
        tab_row, tab_column, tab_text = labels[-1]
        assert tab_row == 2, (tab_row, tab_text)
        column = tab_column + tab_text.index('Codex') + 1
        click_row = tab_row  # Compact tabs occupy exactly one row.
        os.write(fd, f'\x1b[<0;{column};{click_row}M\x1b[<0;{column};{click_row}m'.encode())
        eventually(zellij + "zellij action list-tabs --json --state | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d);process.stdin.on(\"end\",()=>process.exit(JSON.parse(s).some(x=>x.name===\"Codex\"&&x.active)?0:1))'")
        # Return with the mouse so the following keyboard check must switch again.
        column = tab_column + tab_text.index('Claude') + 1
        click_row = tab_row
        os.write(fd, f'\x1b[<0;{column};{click_row}M\x1b[<0;{column};{click_row}m'.encode())
        eventually(zellij + "zellij action list-tabs --json --state | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d);process.stdin.on(\"end\",()=>process.exit(JSON.parse(s).some(x=>x.name===\"Claude\"&&x.active)?0:1))'")
        os.write(fd, b'\x19')
        drain(0.2)
        os.write(fd, b'2')
        eventually(zellij + "zellij action list-tabs --json --state | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d);process.stdin.on(\"end\",()=>{const t=JSON.parse(s);process.exit(t.some(x=>x.name===\"Codex\"&&x.active)?0:1)})'")
        os.write(fd, b'\x195')
        expect('OBSERVE')
        os.write(fd, b' \x1b[C ')
        eventually("""psql -d structure_mail -Atc "select peek and watch from observation where observer='claude' and target='codex'" | grep -qx t""")
        os.write(fd, b' \x1b[D ')
        eventually("""psql -d structure_mail -Atc "select not peek and not watch from observation where observer='claude' and target='codex'" | grep -qx t""")
        os.write(fd, b'\x194')
        eventually(zellij + "zellij action list-tabs --json --state | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d);process.stdin.on(\"end\",()=>process.exit(JSON.parse(s).some(x=>x.name===\"Mailbox\"&&x.active)?0:1))'")
        expect('MAILBOX')
        expect('M settings')
        # Exercise the monitor's own scrolling through real Zellij mouse routing.
        inside("psql -d structure_mail -c \"INSERT INTO messages(id,sender,sender_run,recipient,body,seq,idempotency_key) SELECT gen_random_uuid(),'claude',gen_random_uuid(),'codex','SCROLL_PROBE_' || i || chr(10) || repeat('body line' || chr(10),5),i,'scroll-probe-' || i FROM generate_series(1,120) i\"")
        eventually(zellij + "zellij action dump-screen --pane-id 3 | grep -q SCROLL_PROBE_120")
        os.write(fd, b'\x1b[<64;20;10M')
        eventually(zellij + "zellij action dump-screen --pane-id 3 | grep -q 'SCROLL  all agents'")
        os.write(fd, b'\x1b[H')
        eventually(zellij + "zellij action dump-screen --pane-id 3 | grep -q SCROLL_PROBE_21")
        os.write(fd, b'\x1b[5~')
        eventually(zellij + "zellij action dump-screen --pane-id 3 | grep -q SCROLL_PROBE_20")
        os.write(fd, b'\x1b[F')
        eventually(zellij + "zellij action dump-screen --pane-id 3 | grep -q SCROLL_PROBE_120")
        # A monitor-only update can restart this pane without disturbing agents.
        inside("kill $(pgrep -f '^node /usr/local/lib/structure/mail/dist/monitor.mjs$')")
        eventually(zellij + "zellij action list-panes --json | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d);process.stdin.on(\"end\",()=>process.exit(JSON.parse(s).some(p=>!p.is_plugin&&p.id===3&&p.exited)?0:1))'")
        inside(zellij + "zellij action send-keys --pane-id 3 Enter")
        eventually(zellij + "zellij action dump-screen --pane-id 3 | grep -q SCROLL_PROBE_120")
        inside('kill -0 "$(cat /tmp/claude.pid)" "$(cat /tmp/codex.pid)" "$(cat /tmp/opencode.pid)"')
        # Exiting one harness leaves the held tab and the other processes intact.
        inside('kill "$(cat /tmp/claude.pid)"')
        inside('kill -0 "$(cat /tmp/codex.pid)" && kill -0 "$(cat /tmp/opencode.pid)"')
        output = b''
        os.write(fd, b'\x19q')
        expect('SELECT YOUR HARNESS')
        eventually('for p in ' + ' '.join(pids) + '; do test ! -d /proc/$p || exit 1; done')
        inside('kill -0 "$(cat /tmp/app-service.pid)"')
        assert inside("psql -d postgres -Atc 'select pg_postmaster_start_time()'").stdout == pg_start
        inside('test -z "$(find /tmp -maxdepth 1 -type d -name "structure-all-*")"')
        # Enter All again, then join the live session from a second host terminal.
        inside('rm /tmp/claude.pid /tmp/codex.pid /tmp/opencode.pid')
        os.write(fd, b'all\n')
        expect('Opening zellij')
        eventually('test -f /tmp/claude.pid && test -f /tmp/codex.pid && test -f /tmp/opencode.pid')
        output = b''
        cli = Path(__file__).resolve().parents[2] / 'structure'
        with tempfile.TemporaryDirectory() as home:
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 120, 0, 0))
            child = subprocess.Popen([str(cli), 'start', app], stdin=slave, stdout=slave, stderr=slave,
                                     env=dict(os.environ, STRUCTURE_HOME=home, TERM='xterm-256color'))
            os.close(slave)
            try:
                second = b''
                deadline = time.monotonic() + 30
                # Service both clients through the final redraw. An unread
                # terminal can block docker exec before it reports its exit.
                quitting = False
                while time.monotonic() < deadline:
                    ready = select.select([fd, master], [], [], .1)[0]
                    if fd in ready:
                        output += read_terminal(fd)
                    if master in ready:
                        chunk = read_terminal(master)
                        if not chunk:
                            break
                        second += chunk
                    if not quitting and b'claude_READY' in second:
                        assert f'Reattaching to {app}.'.encode() in second
                        os.write(fd, b'\x19q')
                        quitting = True
                        deadline = time.monotonic() + 15
                assert quitting, second[-800:]
                assert child.wait(timeout=5) == 0, second[-800:]
                expect('SELECT YOUR HARNESS')
            finally:
                os.close(master)
                if child.poll() is None:
                    child.kill()
                    child.wait()
        os.write(fd, b'0')
        expect('Tucking the container in')
        end = time.monotonic() + 20
        while time.monotonic() < end:
            drain()
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                assert os.waitstatus_to_exitcode(status) == 0
                break
        else:
            raise AssertionError('Container did not exit')
        print(image + ': Codex executable, one-cell margins, single-row tabs, resize, purple rounded frame, three harness tabs plus Mailbox and Observe controls, mailbox wheel and history scrolling, cwd, mouse and Ctrl+Y switching, held exit, live CLI reattachment, clean quit/re-entry, and surviving app/Postgres passed')
    finally:
        subprocess.run(['docker', 'rm', '-f', container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        os.close(fd)

for image in sys.argv[1:] or ['structure:latest', 'structure:debian']:
    check_image(image)
