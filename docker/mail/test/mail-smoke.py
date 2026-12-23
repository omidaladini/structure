"""Native TUI wakes against a local mock model, with synthetic credentials; optional bootstrap network for OpenCode."""
import fcntl,json,os,pty,select,struct,subprocess,termios,time
from pathlib import Path
ROOT=Path(__file__).resolve().parent

def probe(harness):
 cold=harness=='opencode' and os.environ.get('MAIL_PROBE_COLD')=='1'
 name='structure-mail-integration-'+harness+'-'+str(os.getpid())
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
  start+='mkdir -p /home/dev/probe-codex; cat > /home/dev/probe-codex/config.toml <<\'CONFIG\'\n'+config+'CONFIG\nexec node /usr/local/lib/structure/mail/dist/wrapper.mjs codex codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust "Initial probe"'
 elif harness=='claude':
  settings={}
  start+='mkdir -p /tmp/claude; touch /tmp/mail-probe-signal; cat > /tmp/claude/.claude.json <<\'CONFIG\'\n'+json.dumps({'hasCompletedOnboarding':True,'bypassPermissionsModeAccepted':True,'customApiKeyResponses':{'approved':['synthetic-probe-key'],'rejected':[]},'theme':'dark','projects':{'/app':{'hasTrustDialogAccepted':True}}})+'\nCONFIG\ncat > /tmp/claude/settings.json <<\'CONFIG\'\n'+json.dumps(settings)+'\nCONFIG\nexec node /usr/local/lib/structure/mail/dist/wrapper.mjs claude claude --dangerously-skip-permissions --model claude-sonnet-4-5'
 else:
  config={'model':'openai/test-model','provider':{'openai':{'options':{'baseURL':'http://127.0.0.1:3981/v1','apiKey':'synthetic-probe-key'},'models':{'test-model':{'name':'Test','limit':{'context':128000,'output':4096}}}}}}
  start+='cat > /tmp/opencode.json <<\'CONFIG\'\n'+json.dumps(config)+'\nCONFIG\nexec node /usr/local/lib/structure/mail/dist/wrapper.mjs opencode opencode --print-logs --log-level DEBUG --port 4099 --model openai/test-model'+('' if cold else ' --prompt "Initial probe"')
 pid,fd=pty.fork()
 if pid==0:
  os.execvp('docker',['docker','run','--rm','--init','--cpus','1','--memory','1536m','--network',('bridge' if os.environ.get('MAIL_PROBE_NETWORK')=='1' else 'none'),'-it','--name',name,'-v',str(ROOT)+':/probe:ro','-e','OPENCODE_DISABLE_DEFAULT_PLUGINS=1','-e','OPENCODE_CONFIG=/tmp/opencode.json','-e','OPENCODE_DISABLE_MODELS_FETCH=1','-e','TERM=xterm-256color','-e','MAIL_PROBE_BOUNDARY='+(harness if os.environ.get('MAIL_PROBE_BOUNDARY')=='1' else ''),'-e','MAIL_PROBE_CLAUDE='+('1' if harness=='claude' else '0'),'-e','CODEX_HOME=/home/dev/probe-codex','-e','CLAUDE_CONFIG_DIR=/tmp/claude','-e','ANTHROPIC_API_KEY=synthetic-probe-key','-e','ANTHROPIC_BASE_URL=http://127.0.0.1:3981','-e','MAIL_PROBE_CWD_CHANGE='+os.environ.get('MAIL_PROBE_CWD_CHANGE','0'),'-e','ENABLE_TOOL_SEARCH=true','-e','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1','-e','STRUCTURE_MAIL_APP=mail-probe','-e','XDG_CACHE_HOME=/tmp/cache','-e','XDG_DATA_HOME=/tmp/data','-e','XDG_STATE_HOME=/tmp/state','-v',os.environ.get('MAIL_PROBE_DIST',str(ROOT.parent/'dist'))+':/usr/local/lib/structure/mail/dist:ro',os.environ.get('MAIL_TEST_IMAGE','structure:latest'),'sh','-c',start])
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
 def inside(*args):
  result=subprocess.run(['docker','exec',name,*args],capture_output=True,text=True,timeout=10)
  if args[:2]==('node','/probe/probe-mail.mjs'):
   assert result.returncode==0, result.stderr
  return result
 try:
  drain(5)
  # First-launch confirmations are answered only in this fake-account probe.
  for _ in range(0 if cold else 3):
   if b'Probe finished.' in output:break
   if harness=='claude' and b'Yes, I accept' in output:os.write(fd,b'\x1b[B')
   elif harness=='claude' and b'ANTHROPIC_API_KEY' in output:os.write(fd,b'\x1b[A')
   os.write(fd,b'\r');drain(2)
  if harness=='claude':
   os.write(fd,b'Initial probe');drain(.3);os.write(fd,b'\r');drain(2)
  Path('/tmp/mail-probe-'+harness+'.terminal').write_bytes(output)
  if os.environ.get('MAIL_PROBE_BOUNDARY')=='1':
   for _ in range(30):
    drain(1)
    progress=inside('cat','/tmp/mail-boundary-progress.jsonl').stdout
    if '"done":true' in progress or '"error"' in progress:break
   Path('/tmp/mail-boundary-'+harness+'.terminal').write_bytes(output)
   Path('/tmp/mail-boundary-'+harness+'.requests').write_text(inside('cat','/tmp/mail-probe-requests.jsonl').stdout)
   print(harness,'boundary progress:',progress,flush=True)
   assert '"error"' not in progress and '"done":true' in progress, 'Active-turn delivery failed'
   agents=json.loads(inside('node','/probe/probe-mail.mjs','list').stdout)
   assert next(a for a in agents if a['id']==harness)['pending']==0, 'Model did not acknowledge mail'
   print(harness,'two active-turn fetch/ack rounds passed (success and failed shell)',flush=True)
   return
  if harness=='opencode':
   # First-run dependencies can take a minute on a single Docker Desktop CPU.
   # Start timing delivery only once the plugin has a usable session.
   deadline=time.monotonic()+120
   while time.monotonic()<deadline:
    drain(2)
    agents=json.loads(inside('node','/probe/probe-mail.mjs','list').stdout)
    if any(a['id']==harness and a['status']=='idle' for a in agents):
     if cold or inside('test','-s','/tmp/mail-probe-requests.jsonl').returncode==0:break
   else:
    raise AssertionError('OpenCode did not finish startup. First launch needs MAIL_PROBE_NETWORK=1 for dependencies.')
  if cold:
   sessions=json.loads(inside('node','-e',"console.log(JSON.stringify(await(await fetch('http://127.0.0.1:4099/session')).json()))").stdout)
   Path('/tmp/mail-probe-'+harness+'.terminal').write_bytes(output)
   assert len(sessions)==1, 'Cold start did not create exactly one session'
   assert sessions[0]['model']=={'providerID':'openai','id':'test-model'}, sessions[0].get('model')
   assert b'Structure / mail-probe' in output, 'TUI did not select the prepared chat'
   assert not inside('cat','/tmp/mail-probe-requests.jsonl').stdout.strip(), 'Startup unexpectedly called the model'
   print('PASS empty session selected with configured model before any user input',flush=True)
  print(harness,'registered:',inside('node','/probe/probe-mail.mjs','list').stdout,flush=True)
  if harness=='claude' and os.environ.get('MAIL_PROBE_STOP_FAILURE')=='1':
   inside('sh','-c','node /probe/fault-state.mjs > /tmp/mail-fault.log 2>&1 &')
   drain(1)
   assert inside('test','-f','/tmp/mail-fault-ready').returncode==0
  if harness=='codex':
   os.write(fd,b'My unsent draft');drain(1)
  print('send:',inside('node','/probe/probe-mail.mjs','send',harness).stdout,flush=True)
  if harness=='codex':
   drain(2)
   before=inside('cat','/tmp/mail-probe-requests.jsonl').stdout
   assert 'You have a message from' not in before, 'Wake interfered with an unsent draft'
   os.write(fd,b'\x15');drain(.3);os.write(fd,b'\x1b')
  drain(12)
  requests=inside('cat','/tmp/mail-probe-requests.jsonl').stdout
  Path('/tmp/mail-probe-'+harness+'.requests').write_text(requests)
  Path('/tmp/mail-probe-'+harness+'.terminal').write_bytes(output)
  delivered=any('You have a message from' in json.loads(x)['body'] for x in requests.splitlines())
  print(harness,'wake reached model:',delivered,flush=True)
  print('state:',inside('node','/probe/probe-mail.mjs','list').stdout,flush=True)
  assert delivered, 'Notification did not wake '+harness
  if harness=='claude' and os.environ.get('MAIL_PROBE_STOP_FAILURE')=='1':
   assert inside('test','-f','/tmp/mail-stop-failed').returncode==0, 'Stop fault was not exercised'
  assert 'structure_mail' in requests, 'Mailbox MCP was not advertised to '+harness
  if harness=='claude':
   if os.environ.get('MAIL_PROBE_CWD_CHANGE')=='1':assert 'tool_cwd_probe' in requests, 'Cwd regression did not execute the synthetic shell tool'
   model_requests=[json.loads(x) for x in requests.splitlines() if json.loads(x)['url'].split('?')[0].endswith('/messages')]
   first=next(json.loads(r['body']) for r in model_requests if json.loads(r['body']).get('tools'))
   mail_tools=[t for t in first['tools'] if 'structure_mail' in t.get('name','')]
   expected={'register_agent','unregister_agent','list_agents','send_message','get_messages','ack_messages','peek','watch'}
   assert {t['name'] for t in mail_tools}=={'mcp__structure_mail__'+name for name in expected}, 'Incomplete mailbox tool list'
   assert all(not t.get('defer_loading') for t in mail_tools), 'Mailbox tools must load upfront even with tool search enabled'
  assert 'PRIVATE_MAIL_BODY_MUST_ONLY_TRAVEL_THROUGH_MCP' not in requests, 'Wake leaked the message body'
  inside('node','/probe/probe-mail.mjs','ack',harness)
  print('acknowledged:',inside('node','/probe/probe-mail.mjs','list').stdout,flush=True)
  # Include an idle interval; short back-to-back probes miss delayed lifecycle events.
  idle_seconds=int(os.environ.get('MAIL_PROBE_IDLE_SECONDS','0'))
  if idle_seconds:
   drain(idle_seconds)
   print('after idle:',inside('node','/probe/probe-mail.mjs','list').stdout,flush=True)
  # A second arrival must wake the same existing TUI, not just the first turn.
  previous=sum('You have a message from' in json.loads(x)['body'] for x in requests.splitlines())
  print('send again:',inside('node','/probe/probe-mail.mjs','send',harness,'second-message').stdout,flush=True)
  drain(8)
  requests=inside('cat','/tmp/mail-probe-requests.jsonl').stdout
  current=sum('You have a message from' in json.loads(x)['body'] for x in requests.splitlines())
  assert current>previous, 'Second arrival did not wake '+harness
  assert 'PRIVATE_MAIL_BODY_MUST_ONLY_TRAVEL_THROUGH_MCP' not in requests
  inside('node','/probe/probe-mail.mjs','ack',harness)
  print(harness,'repeated wake passed',flush=True)
 finally:
  subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  os.close(fd);os.waitpid(pid,0)

if __name__=='__main__':
 import sys
 for harness in sys.argv[1:] or ['codex','claude','opencode']:probe(harness)
