// Preview actual terminal cells at native monospace size; no reimplementation of
// the artwork. The generated HTML cycles through real frames for motion review.
import {mkdir,writeFile} from 'node:fs/promises';
import {renderCells} from '../../docker/visuals.mjs';
const directory=process.argv[2] || '/tmp/structure-visual-preview';
const width=Number(process.argv[3] || 100),height=Number(process.argv[4] || 34);
const offset=Number(process.argv[5] || 0);
const entries=['Claude','Codex','OpenCode'].map(label=>({label,name:label.toLowerCase(),command:['true']}));
const frames=[];
for(let i=0;i<80;i++) {
  const {cells}=renderCells({width,height,time:offset+i*0.1,selected:1,entries,app:'structure-landing'});
  // Run-length spans retain precisely the terminal's foreground/background RGB.
  let html='',color='',run='';
  const flush=()=> {if(run) html+=`<span style="${color}">${run.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')}</span>`;run='';};
  cells.forEach((cell,index)=> {
    if(index && index%width===0) {flush();html+='\n';}
    const next=`color:rgb(${cell.fg});background:rgb(${cell.bg})`;
    if(next!==color) {flush();color=next;}
    run+=cell.char;
  });
  flush(); frames.push(html);
}
await mkdir(directory,{recursive:true});
await writeFile(`${directory}/index.html`,`<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{margin:0;background:#000;color:#aab2bd}
pre{font:15px/18px "DejaVu Sans Mono",monospace;letter-spacing:0;margin:18px;white-space:pre}
</style><pre id="screen">${frames[0]}</pre><script>
const frames=${JSON.stringify(frames)};let frame=0;
if(!location.search.includes('still'))setInterval(()=>{document.getElementById('screen').innerHTML=frames[++frame%frames.length]},100);
</script>`);
console.log(`${directory}/index.html (${width}x${height}, ${offset}s)`);
