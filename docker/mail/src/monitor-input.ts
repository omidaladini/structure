import { PassThrough } from "node:stream";
import { emitKeypressEvents, type Key } from "node:readline";

// Consume mouse reports before readline: their coordinates must never become
// keyboard shortcuts. Keep partial reports across TTY reads.
export function monitorInput(keypress: (key: Key) => void, scroll: (lines: number) => void) {
  const keyboard = new PassThrough();
  emitKeypressEvents(keyboard);
  keyboard.on("keypress", (_, key) => key && keypress(key));
  let pending = Buffer.alloc(0);
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  const wheel = (button: number, press: boolean) => {
    const code = button & 0x43;
    if (press && (code === 64 || code === 65)) scroll(code === 64 ? -3 : 3);
  };
  return (data: Buffer) => {
    clearTimeout(escapeTimer);
    pending = Buffer.concat([pending, data]);
    while (pending.length) {
      const esc = pending.indexOf(27);
      if (esc < 0) { keyboard.write(pending); pending = Buffer.alloc(0); break; }
      if (esc > 0) { keyboard.write(pending.subarray(0, esc)); pending = pending.subarray(esc); }
      const text = pending.toString("latin1");
      if (["\x1b[<", "\x1b[M"].some(prefix => prefix.startsWith(text))) break;
      if (text.startsWith("\x1b[<")) {
        const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(text);
        if (!match && pending.length < 64 && /^\x1b\[<[\d;]*$/.test(text)) break;
        if (match) {
          wheel(Number(match[1]), match[4] === "M");
          pending = pending.subarray(match[0].length);
          continue;
        }
      } else if (text.startsWith("\x1b[M")) {
        if (pending.length < 6) break;
        wheel(pending[3] - 32, true);
        pending = pending.subarray(6);
        continue;
      }
      keyboard.write(pending.subarray(0, 1));
      pending = pending.subarray(1);
    }
    // Escape is also the prefix of mouse/arrow sequences. Give fragmented
    // input time to arrive, then emit a standalone Escape for the menu.
    if (pending.length === 1 && pending[0] === 27) {
      escapeTimer = setTimeout(() => {
        pending = Buffer.alloc(0);
        keypress({ name: 'escape', sequence: '\x1b' });
      }, 250);
      escapeTimer.unref();
    }
  };
}
