import fs from 'node:fs';
let raw='';for await(const c of process.stdin)raw+=c;
const input=JSON.parse(raw);input.probe_socket_env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/SOCKET|CODEX.*(PATH|HOME|DIR|SESSION|THREAD)/.test(k)));fs.appendFileSync('/tmp/mail-probe-hooks.jsonl',JSON.stringify(input)+'\n');
if(input.hook_event_name==='SessionStart' && process.env.MAIL_PROBE_CLAUDE==='1') console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',watchPaths:['/tmp/mail-probe-signal']}}));
if(input.hook_event_name==='FileChanged') {console.error('You have a message from OpenCode.');process.exitCode=2;}
