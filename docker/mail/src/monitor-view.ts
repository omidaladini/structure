import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
export type Message = {id: string; ordinal: string; sender: string; recipient: string; body: string; created_at: string; ack_at: string | null; forwarded_from?: string | null};
const segmenter = new Intl.Segmenter();
export function wrap(text: string, width: number) {
  const rows: string[] = [];
  const clean = stripVTControlCharacters(text)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").replaceAll("\t", "    ");
  for (const paragraph of clean.split("\n")) {
    let line = "", used = 0;
    for (const {segment} of segmenter.segment(paragraph)) {
      const size = stringWidth(segment);
      if (used + size > width) { rows.push(line); line = ""; used = 0; }
      line += segment; used += size;
    }
    rows.push(line);
  }
  return rows;
}
export class MailView {
  messages: Message[] = [];
  follow = true;
  filter = "";
  offset = 0;
  revision = 0;
  private width = 80;
  private available = 18;
  private rows: {key: string; text: string}[] = [];
  private cache = new Map<string, {signature: string; rows: string[]}>();
  private get max() { return Math.max(0, this.rows.length - this.available); }
  merge(incoming: Message[], replace = false) {
    const anchor = !this.follow ? this.rows[this.offset]?.key : undefined;
    const all = new Map((replace ? [] : this.messages).map(m => [m.id, m]));
    for (const m of incoming) all.set(m.id, m);
    this.messages = [...all.values()].sort((a, b) => BigInt(a.ordinal) < BigInt(b.ordinal) ? -1 : 1);
    this.layout(this.width, this.available);
    if (anchor) {
      const at = this.rows.findIndex(row => row.key === anchor);
      if (at >= 0) this.offset = Math.min(at, this.max);
    }
  }
  layout(width: number, available: number) {
    const anchor = !this.follow ? this.rows[this.offset]?.key : undefined;
    this.width = width; this.available = available;
    this.rows = [];
    const retained = new Set<string>();
    for (const m of this.messages) {
      retained.add(m.id);
      if (this.filter && m.sender !== this.filter && m.recipient !== this.filter) continue;
      const signature = JSON.stringify([width, m.sender, m.recipient, m.created_at, m.ack_at, m.body, m.forwarded_from]);
      let cached = this.cache.get(m.id);
      if (cached?.signature !== signature) {
        const heading = `${new Date(m.created_at).toLocaleTimeString()}  ${m.sender} -> ${m.recipient}  [${m.ack_at ? "acknowledged" : "pending"}]${m.forwarded_from ? " [forwarded]" : ""}`;
        cached = {signature, rows: [
          `\x1b[1;38;5;183m${wrap(heading, width - 2)[0]}\x1b[0m`,
          ...wrap(m.body, width - 4).map(row => "  " + row), "",
        ]};
        this.cache.set(m.id, cached);
      }
      this.rows.push(...cached.rows.map((text, i) => ({key: `${m.id}:${i}`, text})));
    }
    for (const id of this.cache.keys()) if (!retained.has(id)) this.cache.delete(id);
    const at = anchor ? this.rows.findIndex(row => row.key === anchor) : -1;
    this.offset = this.follow ? this.max : Math.max(0, Math.min(at >= 0 ? at : this.offset, this.max));
    return this.rows.slice(this.offset, this.offset + this.available).map(row => row.text);
  }
  move(lines: number) { this.follow = false; this.offset = Math.max(0, Math.min(this.offset + lines, this.max)); this.revision++; }
  home() { this.follow = false; this.offset = 0; this.revision++; }
  end() { this.follow = true; this.offset = this.max; this.revision++; }
  select(filter: string) { this.filter = filter; this.end(); }
}
