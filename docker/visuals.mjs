import { setupHint } from './all.mjs';
import {createSurface, renderMachine} from './scene.mjs';

// Outlined lettering: each glyph owns its whitespace, so stems and counters
// stay readable without terminal-specific fonts or a FIGlet dependency.
const OUTLINE = {
  A:['    _    ','   / \\   ','  / _ \\  ',' / ___ \\ ','/_/   \\_\\'],
  C:['  ____',' / ___|','| |    ','| |___ ',' \\____|'],
  O:['  ___  ',' / _ \\ ','| | | |','| |_| |',' \\___/ '],
  E:[' _____','| ____|','|  _|  ','| |___ ','|_____|'],
  l:[' _ ','| |','| |','| |','|_|'],
  a:['       ','  __ _ ',' / _` |','| (_| |',' \\__,_|'],
  u:['       ',' _   _ ','| | | |','| |_| |',' \\__,_|'],
  d:['     _ ','  __| |',' / _` |','| (_| |',' \\__,_|'],
  e:['      ','  ___ ',' / _ \\','|  __/',' \\___|'],
  o:['       ','  ___  ',' / _ \\ ','| (_) |',' \\___/ '],
  x:['      ','__  __','\\ \\/ /',' >  < ','/_/\\_\\'],
  p:['       ',' _ __  ','| \'_ \\ ','| |_) |','| .__/ '],
  n:['       ',' _ __  ','| \'_ \\ ','| | | |','|_| |_|'],
  i:[' _ ','(_)','| |','| |','|_|'],
  t:[' _   ','| |_ ','| __|','| |_ ',' \\__|'],
};
const TITLE = {
  S:['######','######','##    ','######','    ##','######','######'],
  T:['######','######','  ##  ','  ##  ','  ##  ','  ##  ','  ##  '],
  R:['##### ','######','##  ##','##### ','####  ','## ## ','##  ##'],
  U:['##  ##','##  ##','##  ##','##  ##','##  ##','######','######'],
  C:['######','######','##    ','##    ','##    ','######','######'],
  E:['######','######','##    ','##### ','##    ','######','######'],
};
export const lettering = text => {
  const glyphs=[...text].map(c=>OUTLINE[c]??[' ',' ',' ',' ',' ']);
  return [0,1,2,3,4].map(row=>glyphs.map(g=>g[row].padEnd(Math.max(...g.map(s=>s.length)))).join(''));
};
const safe = value => String(value).replace(/[^\x20-\x7e]/g,'');
const C = {black:[0,0,0], border:[23,22,43], corner:[47,78,92],
  text:[151,166,173], muted:[85,104,118], selected:[255,244,199],
  ivory:[228,215,173], top:[168,145,93], violet:[60,37,89],
  magenta:[114,63,110]};

function title(surface,left,top,time,short=false) {
  const {width,cells}=surface;
  const mask=new Set();
  // Keep the original solid alphabet and extrusion, removing just one front
  // column and tightening letter spacing to fit the portrait pane.
  const rows=short?[0,2,3,4,6]:[0,1,2,3,4,5,6];
  [...'STRUCTURE'].forEach((letter,i)=>rows.forEach((sourceY,y)=>[0,1,2,4,5].forEach((sourceX,x)=> {
    if(TITLE[letter][sourceY][sourceX]!==' ') mask.add(`${i*6+x},${y}`);
  })));
  const write=(x,y,char,fg)=> {
    x+=left; y+=top;
    if(x>=0&&x<width&&y>=0&&y<surface.height) cells[y*width+x]={char,fg,bg:C.black};
  };
  // Sweep each occupied front voxel along one constant extrusion vector. The
  // front masks are then drawn last, preserving all counters and silhouettes.
  for(let d=2;d>=1;d--) for(const pixel of mask) {
    const [x,y]=pixel.split(',').map(Number);
    const exposedTop=!mask.has(`${x},${y-1}`);
    write(x+d,y+2-d,exposedTop?(d===1?'*':'+'):(d===1?'=':':'),exposedTop?C.top:d===1?C.magenta:C.violet);
  }
  const lightPosition=34+32*Math.sin(time/19);
  for(const pixel of mask) {
    const [x,y]=pixel.split(',').map(Number);
    const light=Math.exp(-Math.pow((x-lightPosition)/10,2))*0.08;
    const edge=!mask.has(`${x},${y-1}`);
    const fg=C.ivory.map((v,i)=>Math.min(245,Math.round(v+light*[150,160,80][i]+(edge?5:0))));
    write(x,y+2,'#',fg);
  }
}

// The structured frame is used by the ANSI encoder and the preview tool alike.
export function renderCells({width,height,frame=0,time=frame/20,selected=0,entries,app,notice='',typed='',moving}) {
  width=Math.max(1,Math.min(240,Math.floor(width)));
  height=Math.max(1,Math.min(100,Math.floor(height)));
  const surface=createSurface(width,height);
  const {cells}=surface;
  const paneWidth=Math.min(60,Math.max(1,width-4));
  const left=width>=100?4:width>=6?2:0;
  const count=entries.length+1;
  const bigMenu=paneWidth>=58&&height>=14+count*5;
  const spacious=bigMenu&&height>=20+count*5;
  const fullTitle=paneWidth>=58;
  const titleHeight=fullTitle?(bigMenu&&!spacious?7:9):1;
  const optionHeight=bigMenu?5:1;
  let gap=spacious||(!bigMenu&&height>=13)?1:0;
  const captionHeight=height<count+6?0:spacious?2:1;
  const desiredHeight=2+titleHeight+captionHeight+count*optionHeight+(count-1)*gap+2;
  const breathingRoom=spacious?Math.min(10,Math.max(0,height-4-desiredHeight)):0;
  const paneHeight=Math.min(height,desiredHeight+breathingRoom);
  gap+=Math.floor(breathingRoom/Math.max(1,count-1));
  const top=Math.max(0,Math.floor((height-paneHeight)/2));
  const bottom=top+paneHeight-1;
  renderMachine(surface,time,{centerX:width*0.70,centerY:height*0.51,scale:Math.min(width/6.7,height/2.6)});
  const put=(x,y,text,fg=C.text,bg=C.black)=> {
    if(y<0||y>=height) return;
    [...text].forEach((char,i)=> { if(x+i>=0&&x+i<width) cells[y*width+x+i]={char,fg,bg}; });
  };
  const center=(y,text,fg=C.text,limit=paneWidth-4)=> {
    text=safe(text).slice(0,Math.max(0,limit));
    put(left+Math.floor((paneWidth-text.length)/2),y,text,fg);
  };
  const clear=(x,y,w,h)=> { for(let row=y;row<y+h;row++) put(x,row,' '.repeat(Math.max(0,w))); };
  // One floating occluder, never a screen-wide title or footer band.
  clear(left,top,paneWidth,paneHeight);
  for(let y=top+1;y<bottom;y++) {
    put(left,y,'|',C.border);put(left+paneWidth-1,y,'|',C.border);
  }
  put(left,top,'.'+'-'.repeat(Math.max(0,paneWidth-2))+'.',C.border);
  put(left,bottom,"'"+'-'.repeat(Math.max(0,paneWidth-2))+"'",C.border);
  put(left,top,'.',C.corner);put(left+paneWidth-1,bottom,"'",C.magenta);
  if(fullTitle) title(surface,left+Math.floor((paneWidth-55)/2),top+1,time,titleHeight===7);
  else center(top+1,'S T R U C T U R E',C.ivory);
  if(captionHeight) center(top+1+titleHeight,!spacious&&paneWidth>=44?`${safe(app).slice(0,paneWidth-27)} / SELECT YOUR HARNESS`:'SELECT YOUR HARNESS',C.muted);
  if(spacious) center(top+2+titleHeight,safe(app),C.muted);
  const menuTop=top+1+titleHeight+captionHeight;
  const options=[...entries.map(e=>({label:e.label,ready:!!e.command})),{label:'Exit',ready:true}];
  options.forEach((option,i)=> {
    const row=menuTop+i*(optionHeight+gap);
    const active=i===selected;
    const distance=Math.abs(i-selected);
    const fg=active?C.selected:option.ready?[91-distance*13,132-distance*17,147-distance*17]:[51,62,70];
    const digit=i===entries.length?'0':String(i+1);
    if(bigMenu) {
      lettering(option.label).forEach((line,j)=>center(row+j,line,fg));
      put(left+2,row,digit,fg);
      if(active) {put(left+1,row+2,'>>',fg);put(left+paneWidth-3,row+2,'<<',fg);}
    } else if(row<bottom-2) center(row,`${digit}    ${active?'>> ':'   '}${option.label.toUpperCase()}${active?' <<':'   '}`,fg);
  });
  const current=selected===entries.length?'Exit container and stop its services':
    entries[selected]?.name==='all'?'Three harnesses in container Zellij':
    entries[selected]?.command?'Your services stay online between sessions':`Exit container (0), then run:\n${setupHint(entries[selected],app)}`;
  const footer=bottom-2;
  const message=(typed?`> ${typed}_`:notice||current).split('\n');
  center(footer,message[0],C.text);
  center(footer+1,message[1]||(moving === undefined ? `UP / DOWN + ENTER | ${entries.map((_,i)=>i+1).join(' / ')} / 0` : `UP/DN ENTER | ${entries.map((_,i)=>i+1).join('/')}/0 | F2 ${moving ? 'pause' : 'animate'}`),message[1]?C.text:C.muted);
  return surface;
}

export function renderMenu(args) {
  const {cells,width,height}=renderCells(args);
  let output='\x1b[?2026h\x1b[H',previous='';
  for(let y=0;y<height;y++) {
    if(y) output+='\r\n';
    for(let x=0;x<width;x++) {
      const {char,fg,bg}=cells[y*width+x];
      const color=`38;2;${fg.join(';')};48;2;${bg.join(';')}`;
      if(color!==previous) { output+=`\x1b[0;${color}m`; previous=color; }
      output+=char;
    }
  }
  return output+'\x1b[0m\x1b[?2026l';
}
