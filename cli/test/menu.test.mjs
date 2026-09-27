import test from 'node:test';
import assert from 'node:assert/strict';
import {renderMenu} from '../../docker/menu.mjs';
import {renderCells} from '../../docker/visuals.mjs';
import {createSurface,rasterTriangle,renderMachine} from '../../docker/scene.mjs';
const entries = ['Claude','Codex','OpenCode'].map(label=>({label,name:label.toLowerCase(),command:['true']}));
const strip = value => value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

test('full-screen menu stays within terminal bounds and animates the assembly', () => {
  for (const [width,height] of [[120,40],[80,24],[44,18],[20,10]]) {
    const args = {width,height,frame:0,selected:0,entries,app:'structure-landing'};
    const frame = strip(renderMenu(args));
    const lines = frame.split('\r\n');
    assert.equal(lines.length,height);
    assert(lines.every(line=>line.length===width));
    assert.notEqual(renderMenu(args),renderMenu({...args,frame:30}));
    assert(!frame.includes('\x1b'));
  }
});

test('intersecting surfaces resolve depth independently of drawing order', () => {
  const near=[[0,0,0.3],[8,0,0.3],[0,8,0.3]];
  const far=[[0,0,0.1],[8,0,0.1],[0,8,0.1]];
  const pixel=char=>()=>({char,fg:[100,100,100],bg:[0,0,0]});
  for(const order of [[near,far],[far,near]]) {
    const s=createSurface(10,10);
    for(const triangle of order) rasterTriangle(s,triangle,pixel(triangle===near?'N':'F'));
    assert.equal(s.cells[11].char,'N');
    assert.equal(s.cells[99].char,' ');
  }
});

test('title silhouettes and selected menu plates remain fixed while geometry moves', () => {
  const args={width:80,height:24,selected:1,entries,app:'structure-landing'};
  const a=renderCells({...args,time:1}),b=renderCells({...args,time:13});
  const pane=s=>s.cells.filter((_,i)=>i%80>=2&&i%80<62&&Math.floor(i/80)>=1&&Math.floor(i/80)<22).map(c=>c.char);
  assert.deepEqual(pane(a),pane(b));
  const selected=cells=>cells.map((c,i)=>c.fg[0]===255?`${i}:${c.char}`:null).filter(Boolean);
  assert.deepEqual(selected(a.cells),selected(b.cells));
  const shape=time=>renderMachine(createSurface(100,34),time).cells.map(c=>c.char).join('');
  assert.notEqual(shape(1),shape(9));
  assert.notEqual(shape(1),shape(25));
});
test('floating pane leaves the surrounding scene intact, without horizontal bands', () => {
  for(const [width,height] of [[100,34],[120,40],[80,24]]) {
    const args={width,height,time:8,selected:2,entries,app:'structure-landing'};
    const actual=renderCells(args);
    const left=width>=100?4:2, paneWidth=60;
    const scene=renderMachine(createSurface(width,height),args.time,{
      centerX:width*0.70,
      centerY:height*0.51,scale:Math.min(width/6.7,height/2.6),
    });
    actual.cells.forEach((cell,i)=> {
      if(i%width<left||i%width>=left+paneWidth) assert.deepEqual(cell,scene.cells[i]);
    });
    assert.match(strip(renderMenu(args)), />>/);
    assert.match(strip(renderMenu(args)), /<</);
  }
});
test('selection, unavailable harnesses, and terminal-control injection', () => {
  const args = {width:100,height:34,frame:0,selected:3,entries,app:'app\x1b[2J'};
  assert.match(strip(renderMenu(args)), /Exit container and stop its services/);
  const unavailable = {...args,selected:1,entries:entries.map(e=>({...e,command:null}))};
  assert.match(strip(renderMenu(unavailable)), /structure setup --harness codex/);
  assert(!renderMenu(args).includes('\x1b[2J'));
});

test('All and Exit fit in the expanded menu, and setup includes the app name', () => {
  const expanded=[...entries,{name:'all',label:'All',command:['zellij']}];
  for (const [width,height] of [[80,24],[44,18],[20,10]]) {
    const rendered=strip(renderMenu({width,height,entries:expanded,app:'sample',selected:3}));
    assert.match(rendered,/ALL/);
    assert.match(rendered,/EXIT/);
    assert.equal(rendered.split('\r\n').length,height);
  }
  const frame=strip(renderMenu({width:80,height:24,entries:entries.map(e=>({...e,command:null})),app:'sample',selected:1}));
  assert.match(frame,/structure setup --harness codex sample/);
  assert.match(frame,/Exit container \(0\)/);
});
