import { emitKeypressEvents, createInterface } from 'node:readline';
import { renderCells } from './visuals.mjs';
import { createPainter, writeTerminal } from './terminal.mjs';
let motionPreference;
export { renderMenu, lettering } from './visuals.mjs';
const safe = value => String(value).replace(/[^\x20-\x7e]/g, '');

export function chooseMenu(config, notice = '', initialSelection = 0) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.TERM === 'dumb') {
    return new Promise(resolve => {
      const rl = createInterface({input:process.stdin, output:process.stdout});
      console.log('\nSTRUCTURE / ' + safe(config.app));
      config.entries.forEach((entry,i) => console.log(`${i+1}. ${entry.label}${entry.command ? '' : ' (not configured)'}`));
      console.log('0. Exit container');
      if (notice) console.log(safe(notice.replaceAll('\n', ' ')));
      let done = false;
      rl.on('close', () => { if (!done) resolve('0'); });
      rl.on('SIGINT', () => { done=true; rl.close(); resolve(''); });
      rl.question('Your pick > ', answer => { done=true; rl.close(); resolve(answer.trim().toLowerCase()); });
    });
  }
  return new Promise((resolve, reject) => {
    let selected = initialSelection;
    let moving = motionPreference ?? config.animation ?? true;
    let sceneTime = 0;
    let lastTick = performance.now();
    let nextFrame = 0;
    let firstWrite = true;
    let typed = '';
    let status = notice;
    let finished = false;
    const wasRaw = process.stdin.isRaw;
    const painter = createPainter(() => renderCells({width:process.stdout.columns || 80, height:process.stdout.rows || 24,
      time:sceneTime, selected, entries:config.entries, app:config.app, notice:status, typed, moving}), {
      write: text => {
        const prefix = firstWrite ? '\x1b[?1049h\x1b[?25l' : '';
        firstWrite = false;
        return writeTerminal(prefix + text);
      },
      // Cap motion at 10 fps and roughly 16 KiB/s, even when upstream buffers
      // accept output immediately. A remote multiplexer can hide a slow link.
      onFrame: bytes => { nextFrame = performance.now() + Math.max(100, bytes / 16384 * 1000); },
      onError: error => { void finish(null, error); },
    });
    const draw = () => painter.draw(true);
    const finish = async (answer, error) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      process.stdin.off('keypress', keypress);
      process.stdin.off('end', eof);
      process.stdout.off('resize', draw);
      process.stdin.setRawMode(!!wasRaw);
      process.stdin.pause();
      try {
        await painter.close('\x1b[?1049l\x1b[?25h\x1b[0m');
        if (error) reject(error); else resolve(answer);
      } catch (writeError) { reject(writeError); }
    };
    const eof = () => finish('0');
    const keypress = (str, key = {}) => {
      if (key.name === 'f2') {
        moving = !moving;
        motionPreference = moving;
        lastTick = performance.now();
        draw();
        return;
      }
      // Keep the artwork still during navigation and across harness switches.
      moving = false;
      motionPreference = false;
      if (key.ctrl && key.name === 'c') { status = 'Choose 0 to exit the container'; typed=''; draw(); return; }
      if (key.ctrl && key.name === 'd') { finish('0'); return; }
      if (key.name === 'up' || key.name === 'down') {
        selected = (selected + (key.name === 'up' ? config.entries.length : 1)) % (config.entries.length+1);
        typed=''; status='';
      } else if (key.name === 'escape') { typed=''; status=''; }
      else if (key.name === 'backspace') typed=typed.slice(0,-1);
      else if (key.name === 'return' || key.name === 'enter') {
        const answer = typed.trim().toLowerCase();
        if (answer) finish(answer);
        else finish(selected === config.entries.length ? '0' : config.entries[selected].name);
        return;
      } else if (str && /^[0-9]$/.test(str) && Number(str) <= config.entries.length && !typed) {
        finish(str); return;
      } else if (str && /^[a-zA-Z ]+$/.test(str)) { typed=(typed+str).slice(0,24); }
      draw();
    };
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', keypress);
    process.stdin.once('end', eof);
    process.stdout.on('resize', draw);
    const timer = setInterval(() => {
      const now = performance.now();
      if (moving && !painter.busy && now >= nextFrame) {
        sceneTime += (now - lastTick)/1000;
        lastTick = now;
        painter.draw();
      }
    }, 100);
    draw();
  });
}
