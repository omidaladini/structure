import { write } from 'node:fs';

// POSIX TTY writes through process.stdout can block the input event loop.
// fs.write runs on the worker pool; handle short writes without queuing frames.
export function writeTerminal(text, fd = 1) {
  const buffer = Buffer.from(text);
  return new Promise((resolve, reject) => {
    const next = offset => {
      if (offset === buffer.length) return resolve();
      write(fd, buffer, offset, Math.min(8192, buffer.length - offset), null, (error, count) => {
        if (error && ['EINTR', 'EAGAIN'].includes(error.code)) return setTimeout(() => next(offset), 10);
        if (error) return reject(error);
        if (!count) return reject(new Error('Terminal write made no progress'));
        next(offset + count);
      });
    };
    next(0);
  });
}

const levels = [0, 95, 135, 175, 215, 255];
function palette(rgb) {
  const cube = rgb.map(v => levels.reduce((best, n, i) => Math.abs(n-v) < Math.abs(levels[best]-v) ? i : best, 0));
  const gray = Math.max(0, Math.min(23, Math.round((rgb.reduce((a,b) => a+b)/3 - 8)/10)));
  const grayError = rgb.reduce((sum,v) => sum + (v-(8+gray*10))**2, 0);
  const cubeError = rgb.reduce((sum,v,i) => sum + (v-levels[cube[i]])**2, 0);
  return grayError < cubeError ? 232+gray : 16+36*cube[0]+6*cube[1]+cube[2];
}

// Compare the colors actually displayed, not tiny changes in scene lighting.
export function encodeFrame(surface, previous) {
  const {width, height} = surface;
  const cells = surface.cells.map(({char,fg,bg}) => ({char, fg:char === ' ' ? 16 : palette(fg), bg:palette(bg)}));
  const reset = !previous || previous.width !== width || previous.height !== height;
  const changed = cells.map((cell, i) => {
    const old = reset ? {char:' ', fg:16, bg:16} : previous.cells[i];
    return cell.char !== old.char || cell.fg !== old.fg || cell.bg !== old.bg;
  });
  // Short unchanged gaps cost less to print than another cursor escape.
  let last = -100;
  for (let i=0; i<cells.length; i++) {
    if (!changed[i]) continue;
    if (i-last <= 8 && Math.floor(i/width) === Math.floor(last/width)) {
      for (let j=last+1; j<i; j++) changed[j] = true;
    }
    last = i;
  }
  let output = reset ? '\x1b[0;48;5;16m\x1b[2J' : '';
  let color = '', foreground = 16, end = -1;
  for (let i=0; i<cells.length; i++) {
    const cell = cells[i];
    if (!changed[i]) continue;
    if (i !== end || i % width === 0) output += `\x1b[${Math.floor(i/width)+1};${i%width+1}H`;
    if (cell.char !== ' ') foreground = cell.fg;
    const nextColor = `38;5;${foreground};48;5;${cell.bg}`;
    if (color !== nextColor) { output += `\x1b[${nextColor}m`; color = nextColor; }
    output += cell.char;
    end = i+1;
  }
  return {frame:{width,height,cells}, text:output ? '\x1b[?2026h'+output+'\x1b[0m\x1b[?2026l' : ''};
}

// Only user changes may request another frame while output is busy. They are
// coalesced by rendering the latest state after the current write completes.
export function createPainter(render, {write = writeTerminal, onFrame = () => {}, onError = () => {}} = {}) {
  let previous, active = null, dirty = false, closed = false;
  const draw = (interactive = false) => {
    if (closed) return;
    if (active) { dirty ||= interactive; return; }
    const {frame, text} = encodeFrame(render(), previous);
    if (!text) return;
    active = write(text).then(() => {
      previous = frame;
      onFrame(Buffer.byteLength(text));
    }).catch(error => { closed = true; onError(error); }).finally(() => {
      active = null;
      if (dirty && !closed) { dirty = false; draw(true); }
    });
  };
  return {
    draw,
    get busy() { return active !== null; },
    async close(suffix = '') {
      closed = true;
      dirty = false;
      await active;
      if (suffix) await write(suffix);
    },
  };
}
