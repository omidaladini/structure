import fs from 'node:fs';
import http from 'node:http';
const dir='/tmp/'+fs.readdirSync('/tmp').find(x=>x.startsWith('structure-mail-'));
const admin=JSON.parse(fs.readFileSync(dir+'/launcher.json','utf8'));
function rpc(ctx,op,args={}){return new Promise((resolve,reject)=>{const r=http.request({socketPath:ctx.socket,path:'/rpc',method:'POST',headers:{authorization:'Bearer '+ctx.token}},res=>{let text='';res.on('data',c=>text+=c);res.on('end',()=>{const data=JSON.parse(text);res.statusCode===200?resolve(data):reject(new Error(text));});});r.on('error',reject);r.end(JSON.stringify({op,args}));});}
const action=process.argv[2],recipient=process.argv[3];
if(action==='send'){
 const agent=recipient==='claude'?'codex':'claude',token='test-mail-peer-'.repeat(4);
 try{await rpc({...admin,token},'register_agent');}catch{await rpc(admin,'register',{agent,harness:agent,token});}
 console.log(JSON.stringify(await rpc({...admin,token},'send_message',{recipient,body:'PRIVATE_MAIL_BODY_MUST_ONLY_TRAVEL_THROUGH_MCP',idempotency_key:process.argv[4]||'probe-message'})));
}else if(action==='list'){
 const monitor=JSON.parse(fs.readFileSync(dir+'/monitor.json','utf8'));console.log(JSON.stringify(await rpc(monitor,'list_agents')));
}else if(action==='ack'){
 for(const folder of fs.readdirSync(dir).filter(x=>x.startsWith('agent-'))){const ctx=JSON.parse(fs.readFileSync(dir+'/'+folder+'/context.json','utf8'));if(ctx.agent===recipient){const inbox=await rpc(ctx,'get_messages');if(inbox.messages.length)await rpc(ctx,'ack_messages',{ids:inbox.messages.map(m=>m.id)});}}
}
