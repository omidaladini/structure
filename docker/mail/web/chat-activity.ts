import type {Item} from '../src/web/state.js';
export type ChatEntry={type:'message';id:string;item:Item}|{type:'activity';id:string;items:Item[]};
const hasImages=(value:any,depth=0):boolean=>!!value&&typeof value==='object'&&depth<12&&(Array.isArray(value.structureImages)&&value.structureImages.length>0||Object.values(value).some(v=>hasImages(v,depth+1)));
export const reasoningText=(item:Item)=>(Array.isArray(item.summary)?item.summary:[]).filter((s:unknown)=>typeof s==='string'&&s.trim()).join('\n\n');
// Empty reasoning markers have no text to show. Empty message starts do not split
// the current strip until actual conversational content arrives.
export function chatEntries(items:Item[]):ChatEntry[]{
  const entries:ChatEntry[]=[];let boundary='start';
  for(const item of items){
    if(item.type==='reasoning'&&!reasoningText(item))continue;
    if(['agentMessage','plan'].includes(item.type)&&!item.text?.trim()&&!item.structureImages?.length)continue;
    if(['userMessage','agentMessage','plan','imageView','imageGeneration'].includes(item.type)||hasImages(item)){
      entries.push({type:'message',id:item.id,item});boundary=item.id;continue;
    }
    const previous=entries.at(-1);
    if(previous?.type==='activity')previous.items.push(item);
    else entries.push({type:'activity',id:'after/'+boundary,items:[item]});
  }
  return entries;
}
export const activityFailed=(item:Item)=>item.status==='failed'||!!item.error||(item.exitCode!=null&&item.exitCode!==0);
