import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import pg from 'pg';
import { serve } from '../src/daemon.js';
import { rpc } from '../src/common.js';

test('external inbox survives restart and cannot impersonate agents or operate their mailboxes', async () => {
  const opts={host: process.env.PGHOST || '/run/postgresql',user: process.env.PGUSER || 'dev'};
  const database='external_test_'+randomBytes(6).toString('hex');
  const root=new pg.Client({...opts,database:'postgres'});
  await root.connect();
  await root.query('CREATE DATABASE '+database);
  const pool=new pg.Pool({...opts,database});
  const dir=await mkdtemp(join(tmpdir(),'external-mail-'));
  const socket=join(dir,'mail.sock');
  const admin={socket,token:'admin'}, agent={socket,token:randomUUID()}, external={socket,token:randomUUID()};
  const launch=()=>serve(socket,admin.token,'monitor',pool,{},external.token);
  let service=await launch();
  const close=async()=>{const done=once(service.server,'close');service.server.close();await done;};
  try {
    await rpc(admin,'register',{agent:'codex',harness:'codex',token:agent.token});
    const agents=await rpc(external,'list_agents');
    assert.equal(agents.find((a:any)=>a.id==='chatgpt').status,'on-demand');
    await assert.rejects(rpc(admin,'register',{agent:'chatgpt',harness:'codex',token:randomUUID()}),/External/);
    for(const op of ['health','register','configure_developer','history','heartbeat','wake','unregister_agent'])
      await assert.rejects(rpc(external,op),/Unsupported/);
    const msg={recipient:'codex',body:'Hello 🌍',idempotency_key:'hello'};
    await assert.rejects(rpc(external,'send_message',{...msg,sender:'claude'}));
    const sent=await rpc(external,'send_message',msg);
    const inbox=await rpc(agent,'get_messages');
    assert.equal(inbox.messages[0].sender,'chatgpt');
    assert.equal(inbox.messages[0].body,msg.body);
    await assert.rejects(rpc(external,'ack_messages',{ids:[sent.id]}));
    await assert.rejects(rpc(external,'reply_message',{message_id:sent.id,body:'test',idempotency_key:'bad'}));
    const incoming=await rpc(agent,'send_message',{recipient:'chatgpt',body:'Done',reply_to:sent.id,idempotency_key:'done'});
    assert.equal((await rpc(external,'get_messages')).messages[0].id,incoming.id);
    await close();
    const previous={...external};
    external.token=randomUUID();
    service=await launch();
    await assert.rejects(rpc(previous,'get_messages'));
    assert.equal((await rpc(external,'get_messages')).messages[0].id,incoming.id);
    assert.equal((await rpc(external,'send_message',msg)).duplicate,true);
    await assert.rejects(rpc(external,'send_message',{...msg,body:'different'}),/Idempotency/);
    await rpc(external,'reply_message',{message_id:incoming.id,body:'Thanks',idempotency_key:'reply'});
    assert.equal((await rpc(agent,'get_messages')).messages.at(-1).reply_to,incoming.id);
    await rpc(external,'ack_messages',{ids:[incoming.id]});
    assert.deepEqual((await rpc(external,'get_messages')).messages,[]);
    assert.equal((await pool.query("SELECT * FROM agent_runs WHERE agent='chatgpt'")).rowCount,0);
    assert.equal((await pool.query("SELECT * FROM wake_state WHERE agent='chatgpt'")).rowCount,0);
  } finally {
    await close();
    await pool.end();
    await root.query('DROP DATABASE '+database);
    await root.end();
    await rm(dir,{recursive:true,force:true});
  }
});
