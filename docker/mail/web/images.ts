export type Attachment={id:string;name:string};
const url=(id:string)=>'/codex/api/images/'+encodeURIComponent(id);
const valid=(id:unknown):id is string=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const node=<K extends keyof HTMLElementTagNameMap>(tag:K,cls='')=>{const el=document.createElement(tag);el.className=cls;return el;};
const dialog=document.getElementById('image-viewer') as HTMLDialogElement;
const full=dialog.querySelector('img')!;
document.getElementById('close-image')!.onclick=()=>dialog.close();
dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
dialog.addEventListener('close',()=>full.removeAttribute('src'));
function preview(id:string,label:string,onLoad?:()=>void){
  const button=node('button','chat-image');button.type='button';button.setAttribute('aria-label','Enlarge '+label);
  const img=node('img');img.alt=label;img.loading='lazy';img.decoding='async';img.src=url(id);button.append(img);img.onload=()=>{img.hidden=false;button.querySelector('.image-unavailable')?.remove();button.setAttribute('aria-label','Enlarge '+label);onLoad?.();};
  img.onerror=()=>{img.hidden=true;button.querySelector('.image-unavailable')?.remove();button.setAttribute('aria-label','Retry loading '+label);const message=node('span','image-unavailable');message.textContent='Image unavailable · Retry';button.append(message);};
  button.onclick=()=>{if(img.hidden){img.src=url(id)+'?retry='+Date.now();return;}full.src=url(id);full.alt=label;const download=document.getElementById('download-image') as HTMLAnchorElement;download.href=url(id);download.download='codex-image';dialog.showModal();};
  return button;
}
export function imageIds(item:any):string[]{
  const ids=new Set<string>();const scan=(value:any,depth=0)=>{if(!value||typeof value!=='object'||depth>12)return;for(const image of value.structureImages||[])if(valid(image.id))ids.add(image.id);if(Array.isArray(value))value.forEach(v=>scan(v,depth+1));else for(const [key,v] of Object.entries(value))if(key!=='structureImages')scan(v,depth+1);};scan(item);return [...ids].slice(0,16);
}
export function renderImages(parent:HTMLElement,ids:string[],label='Image from Codex',onLoad?:()=>void){
  let gallery=parent.querySelector<HTMLElement>(':scope > .image-gallery');
  if(!ids.length){gallery?.remove();return;}
  if(!gallery){gallery=node('div','image-gallery');parent.append(gallery);}
  const signature=ids.join('/');if(gallery.dataset.images===signature)return;gallery.dataset.images=signature;
  gallery.replaceChildren(...ids.map((id,i)=>preview(id,ids.length>1?`${label} ${i+1}`:label,onLoad)));
}
export class ImageComposer {
  attachments:Attachment[]=[];private busy=0;private supported=false;private locked=false;
  private tray=document.getElementById('attachments')!;
  private picker=document.getElementById('image-files') as HTMLInputElement;
  private addButton=document.getElementById('attach-image') as HTMLButtonElement;
  constructor(private api:(path:string,data?:any)=>Promise<any>,private changed:()=>void,private notice:(text:string)=>void){
    try{const saved=JSON.parse(sessionStorage.getItem('structure-codex-images')||'[]');if(Array.isArray(saved))this.attachments=saved.filter(a=>valid(a.id)&&typeof a.name==='string').slice(0,4);}catch{}
    this.addButton.onclick=()=>this.picker.click();this.picker.onchange=()=>{void this.add([...this.picker.files||[]]);this.picker.value='';};
    const compose=document.getElementById('compose')!;
    compose.addEventListener('paste',event=>{const files=[...(event.clipboardData?.items||[])].filter(i=>i.kind==='file').map(i=>i.getAsFile()).filter((f):f is File=>!!f);if(files.length){event.preventDefault();void this.add(files);}});
    compose.addEventListener('dragover',event=>{if(event.dataTransfer?.types.includes('Files')){event.preventDefault();compose.classList.add('drop-images');}});
    compose.addEventListener('dragleave',()=>compose.classList.remove('drop-images'));
    compose.addEventListener('drop',event=>{event.preventDefault();compose.classList.remove('drop-images');void this.add([...event.dataTransfer?.files||[]]);});
    this.render();
  }
  get uploading(){return this.busy>0;}
  get ids(){return this.attachments.map(a=>a.id);}
  update(supported:boolean,locked:boolean){this.supported=supported;this.locked=locked;this.addButton.disabled=!supported||locked||this.attachments.length+this.busy>=4;this.addButton.title=supported?'Add pictures · paste or drop here':'Image attachments are available after the Codex engine is updated';for(const button of this.tray.querySelectorAll<HTMLButtonElement>('.remove-image'))button.disabled=locked;}
  clear(ids:string[]){this.attachments=this.attachments.filter(a=>!ids.includes(a.id));this.save();this.render();}
  private save(){try{sessionStorage.setItem('structure-codex-images',JSON.stringify(this.attachments));}catch{this.notice('Your browser could not save the attachment draft. Keep this tab open.');}}
  private render(){this.tray.replaceChildren();this.tray.hidden=!this.attachments.length&&!this.busy;
    for(const attachment of this.attachments){const card=node('div','attachment');const img=node('img');img.src=url(attachment.id);img.alt=attachment.name;const remove=node('button','remove-image');remove.type='button';remove.textContent='×';remove.setAttribute('aria-label','Remove '+attachment.name);remove.disabled=this.locked;remove.onclick=()=>{this.clear([attachment.id]);this.changed();};const name=node('span');name.textContent=attachment.name;card.append(img,name,remove);this.tray.append(card);}
    if(this.busy){const progress=node('span','image-uploading');progress.setAttribute('role','status');progress.textContent=`Adding ${this.busy===1?'image':this.busy+' images'}…`;this.tray.append(progress);}}
  private async add(files:File[]){
    if(this.locked||!this.supported){this.notice(this.locked?'Wait for this message to finish sending.':'Image attachments need the updated Codex engine.');return;}
    for(const file of files){
      if(this.attachments.length+this.busy>=4){this.notice('Attach up to four pictures per message.');break;}
      if(!['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)||file.size>10*1024*1024){this.notice('Choose PNG, JPEG, WebP or GIF pictures, up to 10 MB each.');continue;}
      this.busy++;this.render();this.changed();
      void (async()=>{try{const data=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(new Error('Could not read image'));reader.readAsDataURL(file);});const result=await this.api('images',{data});if(!valid(result.id))throw new Error('Invalid upload response');if(!this.attachments.some(a=>a.id===result.id))this.attachments.push({id:result.id,name:file.name});this.save();}catch(e){this.notice(`Could not attach ${file.name}: ${e instanceof Error?e.message:String(e)}`);}finally{this.busy--;this.render();this.changed();}})();
    }
  }
}
