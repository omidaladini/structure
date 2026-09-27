import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeFrame, createPainter} from '../../docker/terminal.mjs';
import {renderCells, renderMenu} from '../../docker/visuals.mjs';
const entries = ['Claude','Codex','OpenCode','All'].map(label=>({label,name:label.toLowerCase(),command:['true']}));
const args = {width:100,height:34,entries,app:'test',moving:false};
const settle = () => new Promise(resolve => setImmediate(resolve));

test('delta frames reproduce full frames, including erased cells and resize', () => {
  // Minimal ANSI screen emulator: independently apply emitted writes/cursor moves.
  let screen = [], x=0, y=0, fg=16, bg=16, width=100, height=34;
  function apply(text) {
    for (const part of text.match(/\x1b\[[0-9;?]*[A-Za-z]|[^\x1b]+/g) ?? []) {
      if (!part.startsWith('\x1b')) {
        for (const char of part) screen[y*width+x++] = {char,fg:char===' '?16:fg,bg};
      } else if (part.endsWith('H')) {
        const [row,col] = part.slice(2,-1).split(';').map(Number); y=row-1; x=col-1;
      } else if (part === '\x1b[2J') {
        screen=Array.from({length:width*height},()=>({char:' ',fg:16,bg}));
      } else if (part.endsWith('m')) {
        const codes=part.slice(2,-1).split(';').map(Number);
        for(let i=0;i<codes.length;i++) {
          if(codes[i]===38 && codes[i+1]===5) {fg=codes[i+2];i+=2;}
          else if(codes[i]===48 && codes[i+1]===5) {bg=codes[i+2];i+=2;}
        }
      }
    }
  }
  let previous;
  for (const update of [{}, {time:1}, {time:1,selected:1,typed:'codex'}, {time:1}, {width:80,height:24}, {width:20,height:10}]) {
    const surface=renderCells({...args,...update});
    width=surface.width; height=surface.height;
    const encoded=encodeFrame(surface,previous);
    apply(encoded.text);
    assert.deepEqual(screen,encoded.frame.cells);
    previous=encoded.frame;
    assert.equal(encodeFrame(surface,previous).text,'');
  }
  const first=encodeFrame(renderCells(args));
  assert(Buffer.byteLength(first.text)<Buffer.byteLength(renderMenu(args)));
  const selection=encodeFrame(renderCells({...args,selected:1}),first.frame);
  assert(Buffer.byteLength(selection.text)<Buffer.byteLength(first.text)/2);
});

test('slow output drops animation and coalesces input to the latest state', async () => {
  let selected=0, renders=0;
  const writes=[], pending=[];
  const painter=createPainter(()=>{renders++; return renderCells({...args,selected});}, {
    write:text=>{writes.push(text); return new Promise(resolve=>pending.push(resolve));},
  });
  painter.draw();
  for(let i=0;i<100;i++) painter.draw();
  selected=1; painter.draw(true);
  selected=2; painter.draw(true);
  assert.equal(renders,1);
  assert.equal(writes.length,1);
  pending.shift()(); await settle();
  assert.equal(renders,2);
  assert.equal(writes[1],encodeFrame(renderCells({...args,selected:2}),encodeFrame(renderCells(args)).frame).text);
  selected=3; painter.draw(true);
  const closing=painter.close('RESTORE');
  pending.shift()(); await settle();
  assert.equal(renders,2,'close must discard pending animation and input repaint');
  assert.equal(writes.at(-1),'RESTORE');
  pending.shift()(); await closing;
  painter.draw(true);
  assert.equal(writes.length,3);
});
