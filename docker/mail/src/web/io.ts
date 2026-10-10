import { readFile, rename, mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
export async function jsonFile(file: string, fallback: any = null) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (e: any) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export async function atomic(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, file);
  const directory = await open(dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}
export async function body(req: http.IncomingMessage, limit = 65536) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new Error('Message too large');
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
export function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(data));
}
export function localCall(socketPath: string, path: string, data?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: data === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' } }, res => {
      res.setEncoding('utf8');
      let text = ''; res.on('data', c => { text += c; if (text.length > 32_000_000) res.destroy(new Error('Response too large')); });
      res.on('error', reject); res.on('end', () => { try { const result = JSON.parse(text); res.statusCode === 200 ? resolve(result) : reject(new Error(result.error || 'Service unavailable')); } catch(e) { reject(e); } });
    });
    req.on('error', reject); req.setTimeout(30_000, () => req.destroy(new Error('Service response timed out')));
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}
