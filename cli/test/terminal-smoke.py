"""Exercise real TTY backpressure without Docker, credentials, or a model."""
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import tempfile
import termios
import time

menu = (Path(__file__).resolve().parents[2] / 'docker/menu.mjs').as_uri()
with tempfile.TemporaryDirectory(prefix='structure-terminal-test-') as tmp:
    marker = Path(tmp) / 'input'
    script = f"""
import {{chooseMenu}} from {json.dumps(menu)};
import {{writeFileSync}} from 'node:fs';
const result=chooseMenu({{app:'test',animation:true,entries:[
  {{name:'claude',label:'Claude',command:['true']}},
  {{name:'codex',label:'Codex',command:['true']}},
  {{name:'opencode',label:'OpenCode',command:['true']}}
]}});
process.stdin.on('keypress', (_,key)=>{{
  if(key?.name==='down') writeFileSync({json.dumps(str(marker))},'received');
}});
const answer=await result;
process.stdout.write('ANSWER:'+answer);
"""
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH',100,240,0,0))
    child = subprocess.Popen(['node','--input-type=module','-e',script], stdin=slave,stdout=slave,stderr=slave,
                             env={**os.environ,'TERM':'xterm-256color'})
    os.close(slave)
    try:
        # Leave a large initial frame blocked in the PTY output queue.
        time.sleep(0.5)
        os.write(master,b'\x1b[B')
        deadline=time.monotonic()+2
        while not marker.exists() and time.monotonic()<deadline:
            time.sleep(0.01)
        assert marker.exists(), 'Input handler blocked behind terminal output'
        os.write(master,b'\r')
        output=b''
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            if select.select([master],[],[],0.05)[0]:
                try:
                    chunk=os.read(master,65536)
                except OSError as error:
                    if error.errno==errno.EIO: break
                    raise
                if not chunk: break
                output+=chunk
        assert b'ANSWER:codex' in output, 'Selection was lost while output was blocked'
        assert output.count(b'\x1b[?2026h')<=2, 'Stale frames queued behind slow output'
        assert output.index(b'\x1b[?1049l') < output.index(b'ANSWER:'), 'Harness started before terminal restoration'
        assert child.wait(timeout=5)==0
        print('Blocked TTY: input stays responsive, no frame backlog, selection and restoration passed')
    finally:
        if child.poll() is None: child.kill()
        child.wait()
        os.close(master)
