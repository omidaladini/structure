import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { allLayout, prepareAll } from '../../docker/all.mjs';

const config = {app:'sample', entries:[
  {name:'claude',label:'Claude',command:['claude','--remote-control','sample','-n','sample']},
  {name:'codex',label:'Codex',command:['codex','--model','example']},
  {name:'opencode',label:'OpenCode',command:['opencode','--auto']},
]};

test('All keeps three harness tabs and Mailbox and Observe, exact argument boundaries and the app directory', () => {
  const layout = allLayout(config, '/app/apps/sample with spaces');
  assert.equal((layout.match(/tab name=/g)||[]).length,5);
  for (const entry of config.entries) {
    assert(layout.includes(`tab name="${entry.label}"`));
    assert(layout.includes(`command="${entry.command[0]}" close_on_exit=false`));
    assert(layout.includes('args '+entry.command.slice(1).map(JSON.stringify).join(' ')));
  }
  assert.equal((layout.match(/cwd "\/app\/apps\/sample with spaces"/g)||[]).length,5);
  assert.match(layout,/tab name="Mailbox"/);
  assert.match(layout,/tab name="Observe"/);
  assert.match(layout,/observe-panel.mjs/);
  assert.match(layout,/mail\/dist\/monitor.mjs/);
  assert.match(layout,/sample \/ Claude/);
  assert(!layout.includes('start_suspended=true'));
  const injection = allLayout({...config,entries:[{...config.entries[0],command:['echo','"; $(touch /tmp/not-executed)']}]}, '/app');
  assert(injection.includes(JSON.stringify('"; $(touch /tmp/not-executed)')));
  assert(!injection.includes('command="sh"'));
});

test('Unconfigured tabs show app-specific setup without starting a harness', () => {
  const layout=allLayout({...config,entries:config.entries.map(e=>({...e,command:null}))},'/app');
  assert(!layout.includes('command="codex"'));
  assert.match(layout,/Codex needs a separate login for sample/);
  assert.match(layout,/structure setup --harness codex sample/);
  assert.match(layout,/structure setup --harness opencode/);
});

test('All strips outer Zellij session state and retains harness authentication environment', () => {
  const run=prepareAll(config,'/app',{
    PATH:'/nonexistent', ZELLIJ:'0', ZELLIJ_SESSION_NAME:'outer', ZELLIJ_PANE_ID:'7',
    ZELLIJ_CONFIG_FILE:'/outer/config', CODEX_HOME:'/home/dev/.codex', OPENAI_API_KEY:'synthetic',
  });
  try {
    assert.equal(run.env.ZELLIJ,undefined);
    assert.equal(run.env.ZELLIJ_SESSION_NAME,undefined);
    assert.equal(run.env.ZELLIJ_PANE_ID,undefined);
    assert.equal(run.env.ZELLIJ_CONFIG_FILE,undefined);
    assert.equal(run.env.CODEX_HOME,'/home/dev/.codex');
    assert.equal(run.env.OPENAI_API_KEY,'synthetic');
    assert.match(run.env.ZELLIJ_SOCKET_DIR,/structure-all-/);
    assert.match(run.command[run.command.indexOf('--session')+1],/^container-sample-/);
    assert.match(readFileSync(run.command.at(-1),'utf8'),/tab name="Codex"/);
  } finally { run.cleanup(); }
  assert.throws(()=>readFileSync(run.command.at(-1)),{code:'ENOENT'});
});
