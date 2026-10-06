"""Attach the stock TUI to the synthetic web-native preview's actual app-server."""
import fcntl, json, os, pty, re, select, struct, subprocess, termios, time
from pathlib import Path
name=os.environ.get('WEB_TEST_CONTAINER','structure-web-preview')
thread=json.loads(subprocess.check_output(['docker','exec',name,'cat','/tmp/structure-web-native/home/structure-web/thread.json']))['id']
pid,fd=pty.fork()
if pid==0:
 os.execvp('docker',['docker','exec','-it','--user','dev','-w','/app','-e','TERM=xterm-256color','-e','CODEX_HOME=/tmp/structure-web-native/home',name,'node','/usr/local/lib/structure/mail/dist/codex-attach.mjs','codex','--dangerously-bypass-approvals-and-sandbox'])
fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',42,120,0,0))
output=b''
def drain(seconds):
 global output
 end=time.monotonic()+seconds
 while time.monotonic()<end:
  if select.select([fd],[],[],.1)[0]:
   try: chunk=os.read(fd,65536)
   except OSError:return
   output+=chunk
   if b'\x1b[6n' in chunk:os.write(fd,b'\x1b[1;1R')
def state():
 script="const http=require('http');http.get({socketPath:'/tmp/structure-codex-engine.sock',path:'/state'},r=>r.pipe(process.stdout))"
 return json.loads(subprocess.check_output(['docker','exec',name,'node','-e',script]))
try:
 drain(4)
 screen=re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]','',output.decode(errors='replace'))
 if 'trust' in screen.lower() and 'Yes' in screen:os.write(fd,b'\r');drain(2)
 before=len(next(t for t in state()['threads'] if t['id']==thread)['turns'])
 os.write(fd,b'Hello from the actual stock TUI');drain(.4);os.write(fd,b'\r');drain(7)
 after=state()
 turns=next(t for t in after['threads'] if t['id']==thread)['turns']
 assert len(turns)==before+1,(len(turns),before,output[-4000:])
 assert any('Hello from the actual stock TUI' in str(i) for i in turns[-1]['items'])
 os.write(fd,b'\x03');drain(.2);os.write(fd,b'\x03');drain(1)
 assert state()['ready'], 'Closing TUI stopped engine'
 print('PASS native stock TUI sends into the same web thread and can exit without stopping engine')
finally:
 Path('/tmp/structure-web-artifacts/native-tui.terminal').write_bytes(output)
 try:os.close(fd)
 except OSError:pass
 try:os.kill(pid,15)
 except ProcessLookupError:pass
 os.waitpid(pid,0)
