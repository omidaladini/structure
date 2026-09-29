// Synthetic multi-step model: send mail during a real shell call, require its
// notice on the very next inference, fetch/ack via real MCP, repeat on failure.
import { appendFileSync } from 'node:fs';
let step = 0;
export function boundaryReply(req, res, raw) {
  const harness = process.env.MAIL_PROBE_BOUNDARY;
  if (!harness || !/\/(messages|responses)(\?|$)/.test(req.url)) return false;
  const body = JSON.parse(raw);
  const shell = harness === 'claude' ? 'Bash' : harness === 'codex' ? 'exec_command' : 'bash';
  if (!body.tools?.some(t => t.name === shell)) return false;
  const phase = step % 3, round = Math.floor(step / 3);
  let call, text = 'Boundary probe finished.';
  const flattened = (body.tools || []).flatMap(t => t.type === 'namespace' ? t.tools.map(x => ({...x, namespace:t.name})) : [t]);
  const mailTool = suffix => flattened.find(t => t.name?.endsWith(suffix));
  try {
    if (step < 6) {
      if (phase === 0) {
        const command = `node /probe/probe-mail.mjs send ${harness} boundary-${round}; sleep 1; echo BOUNDARY_TOOL_${round}; exit ${round}`;
        call = { name: shell, args: harness === 'codex' ? {cmd:command} : {command, description:'Synthetic mailbox boundary test'} };
      } else if (phase === 1) {
        // Check the newest notice rather than matching the first round's history.
        const expected = harness === 'claude' ? 'Codex' : 'Claude';
        const notices = raw.split(`You have a message from ${expected}.`).length - 1;
        if (notices < round + 1 || !raw.includes(`BOUNDARY_TOOL_${round}`)) throw new Error('notice missing at tool boundary '+round);
        const tool = mailTool('get_messages');
        if (!tool) throw new Error('mail MCP missing');
        call = {name:tool.name, namespace:tool.namespace, args:{}};
      } else {
        // Only actual tool results can establish receipt; never use the notice.
        const results = harness === 'claude'
          ? (body.messages || []).flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'tool_result') : [])
          : (body.input || []).filter(m => m.type === 'function_call_output');
        const latest = JSON.stringify(harness === 'claude' ? results.at(-1)?.content : results.at(-1)?.output);
        const ids = [...latest.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)].map(m=>m[0]);
        if (!latest.includes('PRIVATE_MAIL_BODY_MUST_ONLY_TRAVEL_THROUGH_MCP') || !ids.length) throw new Error('model did not fetch inbox');
        const tool = mailTool('ack_messages');
        call = {name:tool.name, namespace:tool.namespace, args:{ids:[...new Set(ids)]}};
      }
    }
    appendFileSync('/tmp/mail-boundary-progress.jsonl', JSON.stringify({step, call:call?.name, done:step===6})+'\n');
    step++;
  } catch(error) {
    text = 'Boundary probe failed: '+error.message;
    appendFileSync('/tmp/mail-boundary-progress.jsonl', JSON.stringify({step,error:error.message})+'\n');
  }
  res.setHeader('Content-Type','text/event-stream');
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
  const id = 'boundary_'+step;
  if (req.url.includes('/messages')) {
    event('message_start',{message:{id:'msg_'+id,type:'message',role:'assistant',model:'claude-sonnet-4-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    event('content_block_start',{index:0,content_block:call ? {type:'tool_use',id,name:call.name,input:{}} : {type:'text',text:''}});
    event('content_block_delta',{index:0,delta:call ? {type:'input_json_delta',partial_json:JSON.stringify(call.args)} : {type:'text_delta',text}});
    event('content_block_stop',{index:0});
    event('message_delta',{delta:{stop_reason:call?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:3}});
    event('message_stop',{});
  } else {
    const output = call ? {type:'function_call',id:'fc_'+id,call_id:id,name:call.name,...(call.namespace ? {namespace:call.namespace}:{}),arguments:JSON.stringify(call.args),status:'completed'} : {type:'message',id:'msg_'+id,role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
    const response = {id:'resp_'+id,object:'response',created_at:Math.floor(Date.now()/1000),status:'completed',output:[output],usage:{input_tokens:10,output_tokens:3,total_tokens:13}};
    event('response.created',{response:{...response,status:'in_progress',output:[]}});
    event('response.output_item.added',{output_index:0,item:call?{...output,arguments:'',status:'in_progress'}:{...output,content:[],status:'in_progress'}});
    if(call) event('response.function_call_arguments.delta',{item_id:output.id,output_index:0,delta:output.arguments});
    else event('response.output_text.delta',{item_id:output.id,output_index:0,content_index:0,delta:text});
    event('response.output_item.done',{output_index:0,item:output});
    event('response.completed',{response});
  }
  res.end();return true;
}
