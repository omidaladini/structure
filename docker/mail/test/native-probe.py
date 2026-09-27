"""Native TUI wakes against a local mock model, with no real credentials/network."""
import fcntl,json,os,pty,select,struct,subprocess,termios,time
from pathlib import Path
ROOT=Path(__file__).resolve().parent

def probe(harness):
 name='structure-mail-probe-'+harness+'-'+str(os.getpid())
 start='node /probe/mock-model.mjs > /tmp/mock.log 2>&1 & '
 if harness=='codex':
  config='''model = "test-model"
model_provider = "mock"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:3981/v1"
wire_api = "responses"
[hooks]
SessionStart = [{hooks = [{type = "command", command = "node /probe/probe-hook.mjs"}]}]
'''
  start+='mkdir -p /home/dev/probe-codex; cat > /home/dev/probe-codex/config.toml <<\'CONFIG\'\n'+config+'CONFIG\nexec codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust "Initial probe"'
 elif harness=='claude':
  settings={'hooks':{'SessionStart':[{'hooks':[{'type':'command','command':'node /probe/probe-hook.mjs'}]}],'FileChanged':[{'hooks':[{'type':'command','command':'node /probe/probe-hook.mjs','asyncRewake':True}]}]}}
  start+='mkdir -p /tmp/claude; touch /tmp/mail-probe-signal; cat > /tmp/claude/.claude.json <<\'CONFIG\'\n'+json.dumps({'hasCompletedOnboarding':True,'bypassPermissionsModeAccepted':True,'customApiKeyResponses':{'approved':['synthetic-probe-key'],'rejected':[]},'theme':'dark','projects':{'/app':{'hasTrustDialogAccepted':True}}})+'\nCONFIG\ncat > /tmp/claude/settings.json <<\'CONFIG\'\n'+json.dumps(settings)+'\nCONFIG\nexec claude --dangerously-skip-permissions --model claude-sonnet-4-5 "Initial probe"'
 else:
  config={'model':'openai/test-model','provider':{'openai':{'options':{'baseURL':'http://127.0.0.1:3981/v1','apiKey':'synthetic-probe-key'},'models':{'test-model':{'name':'Test','limit':{'context':128000,'output':4096}}}}}}
  start+='cat > /tmp/opencode.json <<\'CONFIG\'\n'+json.dumps(config)+'\nCONFIG\nexec opencode --port 4099 --prompt "Initial probe"'
 pid,fd=pty.fork()
 if pid==0:
  os.execvp('docker',['docker','run','--rm','--init','--network','none','--user','dev','-it','--name',name,'-v',str(ROOT)+':/probe:ro','-e','XDG_CACHE_HOME=/tmp/cache','-e','XDG_DATA_HOME=/tmp/data','-e','OPENCODE_CONFIG=/tmp/opencode.json','-e','OPENCODE_DISABLE_MODELS_FETCH=1','-e','TERM=xterm-256color','-e','MAIL_PROBE_CLAUDE='+('1' if harness=='claude' else '0'),'-e','CODEX_HOME=/home/dev/probe-codex','-e','CLAUDE_CONFIG_DIR=/tmp/claude','-e','ANTHROPIC_API_KEY=synthetic-probe-key','-e','ANTHROPIC_BASE_URL=http://127.0.0.1:3981','-e','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1','--entrypoint','sh','structure:latest','-c',start])
 fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',40,140,0,0))
 output=b''
 def drain(seconds):
  nonlocal output
  end=time.monotonic()+seconds
  while time.monotonic()<end:
   if select.select([fd],[],[],.1)[0]:
    try:chunk=os.read(fd,65536)
    except OSError:return
    output+=chunk
    if b'\x1b[6n' in chunk:os.write(fd,b'\x1b[1;1R')
 def inside(*args):return subprocess.run(['docker','exec','--user','dev',name,*args],capture_output=True,text=True,timeout=10)
 try:
  drain(5)
  # First-launch confirmations are answered only in this fake-account probe.
  for _ in range(3):
   if b'Probe finished.' in output:break
   if harness=='claude' and b'Yes, I accept' in output:os.write(fd,b'\x1b[B')
   elif harness=='claude' and b'ANTHROPIC_API_KEY' in output:os.write(fd,b'\x1b[A')
   os.write(fd,b'\r');drain(2)
  Path('/tmp/mail-probe-'+harness+'.terminal').write_bytes(output)
  hooks=inside('cat','/tmp/mail-probe-hooks.jsonl').stdout
  print(harness,'hooks:',hooks[:1500],flush=True)
  if harness=='codex':
   print('sockets:',inside('find','/tmp','/home/dev/probe-codex','-type','s').stdout,flush=True)
   events=[json.loads(x) for x in hooks.splitlines()]
   session=next(x.get('session_id') or x.get('thread_id') for x in events if x.get('hook_event_name')=='SessionStart')
   r=inside('codex','queue','--thread',session,'--message','You have a message from Claude.','--remote','unix://')
   print('queue:',r.returncode,r.stdout,r.stderr,flush=True)
  elif harness=='claude':print('signal:',inside('sh','-c','echo wake >> /tmp/mail-probe-signal').returncode,flush=True)
  else:
   print(inside('node','-e',"const sessions=await(await fetch('http://127.0.0.1:4099/session')).json();console.log(await(await fetch('http://127.0.0.1:4099/session/'+sessions[0].id+'/prompt_async',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({parts:[{type:'text',text:'You have a message from Claude.'}]})})).text())").stdout,flush=True)
  drain(12)
  requests=inside('cat','/tmp/mail-probe-requests.jsonl').stdout
  Path('/tmp/mail-probe-'+harness+'.requests').write_text(requests)
  Path('/tmp/mail-probe-'+harness+'.terminal').write_bytes(output)
  print(harness,'wake reached model:',any('You have a message from' in json.loads(x)['body'] for x in requests.splitlines()),flush=True)
  print('last hooks:',inside('cat','/tmp/mail-probe-hooks.jsonl').stdout[-1500:],flush=True)
 finally:
  subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  os.close(fd);os.waitpid(pid,0)

if __name__=='__main__':
 import sys
 for harness in sys.argv[1:] or ['codex','claude']:probe(harness)
