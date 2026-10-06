"""Infrastructure persists, but restart/menu/browser never start a harness."""
import fcntl,json,os,pty,select,struct,subprocess,termios,time
from pathlib import Path
name='structure-web-lifecycle-'+str(os.getpid())
root=Path(__file__).resolve().parents[1]
config=json.dumps({'app':'lifecycle','animation':False,'initial':None,'entries':[{'name':'codex','label':'Codex','command':['codex']}]})
subprocess.run(['docker','run','-d','--init','--name',name,'--network','none','-e','STRUCTURE_MAIL_APP=lifecycle','-e','STRUCTURE_PERSISTENT=1','-e','STRUCTURE_LAUNCHER_CONFIG='+config,'-v',str(root/'dist')+':/usr/local/lib/structure/mail/dist:ro',os.environ.get('WEB_TEST_IMAGE','structure:latest'),'node','/usr/local/lib/structure/mail/dist/persistent.mjs'],check=True,stdout=subprocess.DEVNULL)
try:
 def inside(*args):return subprocess.run(['docker','exec','--user','dev',name,*args],capture_output=True,text=True)
 for _ in range(100):
  if inside('test','-f','/tmp/structure-runtime.json').returncode==0 and inside('test','-f','/home/dev/.codex/structure-web/access-key').returncode==0:break
  time.sleep(.2)
 else:raise AssertionError('Workspace did not become ready')
 pid,fd=pty.fork()
 if pid==0:os.execvp('docker',['docker','exec','-it','--user','dev','-e','TERM=xterm-256color',name,'node','/usr/local/lib/structure/mail/dist/attach.mjs'])
 fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',32,100,0,0));output=b''
 def drain(duration):
  global output
  end=time.monotonic()+duration
  while time.monotonic()<end:
   if select.select([fd],[],[],.1)[0]:
    try:c=os.read(fd,65536)
    except OSError:return
    output+=c
 drain(2);os.write(fd,b'0');drain(2)
 if b'Detached' not in output:os.write(fd,b'\r');drain(1)
 assert b'Detached' in output,output[-2000:]
 os.close(fd);os.waitpid(pid,0)
 assert subprocess.check_output(['docker','inspect','-f','{{.State.Running}}',name]).strip()==b'true'
 assert inside('pg_isready').returncode==0
 assert inside('test','-S','/tmp/structure-codex-engine.sock').returncode!=0
 key=inside('cat','/home/dev/.codex/structure-web/access-key').stdout
 assert len(key.strip())==64
 subprocess.run(['docker','restart','--time','15',name],check=True,stdout=subprocess.DEVNULL)
 for _ in range(100):
  if inside('test','-f','/tmp/structure-runtime.json').returncode==0 and inside('pg_isready').returncode==0:break
  time.sleep(.2)
 else:
  print(subprocess.check_output(['docker','logs',name],stderr=subprocess.STDOUT).decode())
  print(inside('sh','-c','tail -40 /home/dev/.codex/structure-web/codex-engine.log /home/dev/.codex/structure-web/engine.log').stdout)
  print(inside('pg_isready').stdout,inside('pg_isready').stderr)
  raise AssertionError('Workspace did not recover after container restart')
 assert inside('cat','/home/dev/.codex/structure-web/access-key').stdout==key
 assert inside('test','-S','/tmp/structure-codex-engine.sock').returncode!=0
 print('PASS container restart recovers database and web gateway without starting Codex')
 subprocess.run(['docker','kill',name],check=True,stdout=subprocess.DEVNULL)
 subprocess.run(['docker','start',name],check=True,stdout=subprocess.DEVNULL)
 # An unclean restart must not launch an agent either.
 for _ in range(220):
  if inside('test','-f','/tmp/structure-runtime.json').returncode==0 and inside('pg_isready').returncode==0:break
  time.sleep(.25)
 else:raise AssertionError('Workspace did not recover after abrupt container death')
 assert inside('test','-S','/tmp/structure-codex-engine.sock').returncode!=0
 assert inside('pg_isready').returncode==0
 assert inside('cat','/home/dev/.codex/structure-web/access-key').stdout==key
 print('PASS abrupt container death recovers infrastructure only')
 # The native engine test separately checks durable conversation restoration.
 print('PASS whole workspace: launcher exit retains database and gateway, no Codex agent')
 subprocess.run(['docker','stop','--time','15',name],check=True,stdout=subprocess.DEVNULL)
 assert subprocess.check_output(['docker','inspect','-f','{{.State.Running}}',name]).strip()==b'false'
 print('PASS explicit workspace stop shuts down the supervised services')
finally:subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
