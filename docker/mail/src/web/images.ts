import {constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,open,rename,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {atomic,jsonFile} from './io.js';
export const MAX_IMAGE_BYTES=10*1024*1024;
export const MAX_IMAGES=4;
const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
export function imageType(bytes:Buffer){
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
  if(/^GIF8[79]a$/.test(bytes.subarray(0,6).toString()))return 'image/gif';
  if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return 'image/webp';
  throw new Error('Choose a PNG, JPEG, WebP or GIF image');
}
export function decodeImage(data:string){
  const match=/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]*={0,2})$/.exec(data);
  if(!match||match[2].length>Math.ceil(MAX_IMAGE_BYTES/3)*4)throw new Error('Choose an image up to 10 MB');
  const bytes=Buffer.from(match[2],'base64');if(!bytes.length||bytes.length>MAX_IMAGE_BYTES||bytes.toString('base64')!==match[2])throw new Error('Invalid image data');
  if(imageType(bytes)!=='image/'+match[1])throw new Error('Image format does not match its content');
  return bytes;
}
type Source={path:string}|{data:string};
export class Images {
  private pending=new Map<string,Promise<unknown>>();
  constructor(private directory:string){}
  private check(id:string){if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Unknown image');return id;}
  private async save(bytes:Buffer){
    const type=imageType(bytes),id=digest(bytes),path=join(this.directory,id+'.'+type.split('/')[1]);await mkdir(this.directory,{recursive:true,mode:0o700});
    const temp=path+'.'+randomUUID();const file=await open(temp,'wx',0o600);try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}try{await rename(temp,path);}finally{await rm(temp,{force:true});}
    await atomic(join(this.directory,id+'.json'),{path,upload:true});return{id,path,type};
  }
  async flush(){await Promise.allSettled(this.pending.values());}
  async upload(data:string){return this.save(decodeImage(data));}
  async inputs(ids:unknown){
    if(ids===undefined)return [];
    if(!Array.isArray(ids)||ids.length>MAX_IMAGES||ids.some(id=>typeof id!=='string'))throw new Error('Attach up to four images');
    return Promise.all(ids.map(async id=>{this.check(id);const ref=await jsonFile(join(this.directory,id+'.json'));if(!ref?.upload)throw new Error('Attachment is unavailable. Add it again.');await this.read(id);return {type:'localImage',path:ref.path};}));
  }
  private register(source:Source,scope:string){
    const id=digest(JSON.stringify([scope,source]));
    if(!this.pending.has(id)){
      const task=(async()=>{if(await jsonFile(join(this.directory,id+'.json')))return;const bytes='data' in source?decodeImage(source.data):(await this.readPath(source.path)).bytes;const saved=await this.save(bytes);await atomic(join(this.directory,id+'.json'),{path:saved.path});})();
      // Reads wait for persistence; rejected media never crash a native event handler.
      task.catch(()=>{if(this.pending.get(id)===task)this.pending.delete(id);});this.pending.set(id,task);if(this.pending.size>2000)this.pending.delete(this.pending.keys().next().value!);
    }
    return {id};
  }
  async read(id:string){
    this.check(id);await this.pending.get(id);const ref=await jsonFile(join(this.directory,id+'.json'));if(!ref?.path)throw new Error('Image is no longer available');
    return this.readPath(ref.path);
  }
  private async readPath(path:string){
    const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK);try{const stat=await file.stat();if(!stat.isFile()||stat.size>MAX_IMAGE_BYTES)throw new Error('Image is unavailable or exceeds 10 MB');const bytes=Buffer.alloc(stat.size);let offset=0;while(offset<bytes.length){const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}if(offset!==bytes.length)throw new Error('Image changed while reading');return {bytes,type:imageType(bytes)};}finally{await file.close();}
  }
  // Extract before bounded() truncates large native output strings. Only explicit
  // image-bearing protocol fields enter the catalog; the HTTP API accepts no paths.
  project(value:any,depth=0,scope=''):any{
    if(depth>12||!value||typeof value!=='object')return value;
    if(Array.isArray(value))return value.map(v=>this.project(v,depth+1,scope));
    scope=typeof value.id==='string'?value.id:scope;
    const item={...value},images:any[]=[];
    const add=(raw:unknown,path=false)=>{if(typeof raw!=='string'||!raw||images.length>=16)return;if(path)images.push(this.register({path:raw},scope));else if(raw.startsWith('data:image/'))images.push(this.register({data:raw},scope));};
    if(item.type==='localImage'||item.type==='imageView')add(item.path,true);
    if(item.type==='image'){add(item.url);if(item.data&&item.mimeType)add('data:'+item.mimeType+';base64,'+item.data);if(item.data)delete item.data;if(item.url?.startsWith('data:'))item.url='[Image]';}
    if(item.type==='inputImage'){add(item.imageUrl);if(item.imageUrl?.startsWith('data:'))item.imageUrl='[Image]';}
    if(item.type==='imageGeneration'){
      if(item.savedPath)add(item.savedPath,true);
      else if(item.result){const data=String(item.result);if(data.startsWith('data:'))add(data);else {try{const bytes=Buffer.from(data,'base64');add('data:'+imageType(bytes)+';base64,'+data);}catch{}}}
      if(item.result)item.result='[Image result]';
    }
    // Agent-authored Markdown image links can refer to generated workspace files.
    // Ordinary text links and remote URLs do not grant access to local files.
    if(item.type==='agentMessage'&&typeof item.text==='string')for(const match of item.text.matchAll(/!\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))\)/g)){
      const path=(match[2]||match[3]).replace(/^sandbox:/,'');if(!/^[a-z][a-z0-9+.-]*:/i.test(path)&&!path.startsWith('//')){try{add(resolve(decodeURIComponent(path)),true);}catch{}}
    }
    for(const [key,child] of Object.entries(item))if(key!=='structureImages')item[key]=this.project(child,depth+1,scope);
    if(images.length)item.structureImages=images.slice(0,16);
    return item;
  }
}
