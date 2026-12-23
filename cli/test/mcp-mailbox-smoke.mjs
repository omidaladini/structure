// Run with node --import tsx test/mcp-mailbox-smoke.mjs after building docker/mail.
// Uses a disposable, offline workspace and a private Structure home.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkspaceSource } from '../src/mcp/source.ts';
import { readMode } from '../src/mcp/access.ts';
import { writeMcpConfig } from '../src/mcp/config.ts';

const home = await mkdtemp(join(tmpdir(), 'structure-mcp-'));
const name = 'mail-' + process.pid;
const path = join(home, name);
const project = {hostname:name+'-mcp.app.example.com', accessId:'test', audience:'test',
  emails:['test@example.com'], enabled:true};
const dist = fileURLToPath(new URL('../../docker/mail/dist', import.meta.url));
const base = '/usr/local/lib/structure/mail/dist';
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8'}).trim();
const cli = (...args) => execFileSync(process.execPath,['--import','tsx','src/index.ts','mcp','access',name,...args],
  {env:{...process.env, STRUCTURE_HOME:home}, encoding:'utf8'});
let container;
try {
  await mkdir(path);
  await writeFile(join(path, 'example.txt'), 'Workspace file fixture');
  await writeFile(join(home,'config.yaml'), 'apps_dir: '+home+'\nlibs_dir: '+home+'\n');
  await writeMcpConfig(join(home,'tunnel','mcp.json'), {
    version:1,domain:'app.example.com',accountId:'test',teamName:'test',projects:{[name]:project},
  });
  container=docker('run','--rm','-d','--network','none','--user','dev','--name','structure-'+name,
    '--label','structure.runtime=web-v1','-v',path+':/app/apps/'+name+':ro',...(process.argv.includes('--built-image') ? [] : ['-v', dist+':'+base+':ro']),
    '--entrypoint','sh','structure:latest','-ec',`
      initdb -D /var/lib/postgresql/data -A trust >/dev/null
      pg_ctl -D /var/lib/postgresql/data -l /tmp/postgres.log -w start
      exec node ${base}/supervisor.mjs node ${base}/persistent.mjs
    `);
  for(let i=0;i<60;i++){
    if(docker('exec',container,'node','-p','require("fs").existsSync("/tmp/structure-runtime.json")')==='true')break;
    await sleep(200);
  }
  assert.match(cli(),/read-only/);
  assert.match(cli('collaborator'),/collaborator/);
  assert.equal(await readMode(join(home,'tunnel'),project),'collaborator');
  const source=new WorkspaceSource(home);
  assert.equal((await source.read(name, 'read_file', {path:'example.txt'})).lines[0].text, 'Workspace file fixture');
  const mail=(op,args={})=>source.mail(name,op,args);
  assert((await mail('list_agents')).some(a=>a.id==='chatgpt'&&a.status==='on-demand'));
  const input={recipient:'chatgpt',body:'Round trip 📨',idempotency_key:'one'};
  const sent=await mail('send_message',input);
  assert.equal((await mail('send_message',input)).duplicate,true);
  const {messages}=await mail('get_messages');
  assert.equal(messages[0].body,input.body);
  await mail('reply_message',{message_id:sent.id,body:'Confirmed',idempotency_key:'two'});
  await mail('ack_messages',{ids:[sent.id]});
  assert.equal((await mail('get_messages')).messages[0].reply_to,sent.id);
  assert.match(cli('disabled'),/disabled/);
  console.log('PASS isolated CLI, container bridge, daemon and PostgreSQL round trip');
} finally {
  if(container)docker('rm','-f',container);
  await rm(home,{recursive:true,force:true});
}
