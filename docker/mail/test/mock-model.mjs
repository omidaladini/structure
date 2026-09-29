// Local-only model stand-in. No account credentials or external requests.
import http from 'node:http';
import {boundaryReply} from './boundary-model.mjs';
import {appendFileSync} from 'node:fs';
let changedDirectory = false;
http.createServer(async (req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;
 appendFileSync('/tmp/mail-probe-requests.jsonl',JSON.stringify({url:req.url,body:raw})+'\n');
 if(req.url.includes('count_tokens')) {res.setHeader('Content-Type','application/json');res.end('{"input_tokens":10}');return;}
 if(boundaryReply(req,res,raw)) return;
 if(req.url.includes('/messages')) {
  const message={id:'msg_probe',type:'message',role:'assistant',model:'claude-sonnet-4-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}};
  res.setHeader('Content-Type','text/event-stream');
  const event=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
  if(process.env.MAIL_PROBE_CWD_CHANGE==='1' && !changedDirectory && JSON.parse(raw).tools?.some(t=>t.name==='Bash')) {
   changedDirectory=true;
   event('message_start',{message});
   event('content_block_start',{index:0,content_block:{type:'tool_use',id:'tool_cwd_probe',name:'Bash',input:{}}});
   event('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({command:'cd /tmp',description:'Exercise mailbox watch after a working directory change'})}});
   event('content_block_stop',{index:0});
   event('message_delta',{delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:3}});
   event('message_stop',{});res.end();return;
  }
  event('message_start',{message});event('content_block_start',{index:0,content_block:{type:'text',text:''}});
  event('content_block_delta',{index:0,delta:{type:'text_delta',text:'Probe finished.'}});
  event('content_block_stop',{index:0});event('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:3}});event('message_stop',{});res.end();return;
 }
 if(req.url.includes('/responses')) {
  const output={type:'message',id:'msg_probe',role:'assistant',status:'completed',content:[{type:'output_text',text:'Probe finished.',annotations:[]}]};
  const response={id:'resp_probe',object:'response',created_at:Math.floor(Date.now()/1000),status:'completed',output:[output],usage:{input_tokens:10,output_tokens:3,total_tokens:13}};
  res.setHeader('Content-Type','text/event-stream');
  for(const event of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item:{...output,status:'in_progress',content:[]}},{type:'response.output_text.delta',item_id:'msg_probe',output_index:0,content_index:0,delta:'Probe finished.'},{type:'response.output_item.done',output_index:0,item:output},{type:'response.completed',response}]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();return;
 }
 res.writeHead(200,{'Content-Type':'application/json'});res.end('{}');
}).listen(3981,'127.0.0.1');
