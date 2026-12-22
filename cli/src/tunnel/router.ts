import { readdir } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { getPortForApp } from '../docker.js';
import { DNS_LABEL } from './config.js';

export async function appRoutes(appsDir: string): Promise<Map<string, number>> {
  const entries = await readdir(appsDir, {withFileTypes: true});
  const routes = new Map<string, number>();
  const owners = new Map<number, string>();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    // Directory names are the registry. Symlinks and arbitrary Host headers
    // cannot turn this into a general-purpose forward proxy.
    if (!entry.isDirectory() || !DNS_LABEL.test(entry.name)) continue;
    const port = getPortForApp(entry.name);
    const previous = owners.get(port);
    if (previous) throw new Error(`Stable port collision: ${previous} and ${entry.name} both use ${port}. Rename one app before tunneling.`);
    owners.set(port, entry.name);
    routes.set(entry.name, port);
  }
  return routes;
}

function appFromHost(host: string | undefined, domain: string): string | undefined {
  if (!host) return;
  const normalized = host.toLowerCase().replace(/:443$/, '');
  const suffix = `.${domain}`;
  if (!normalized.endsWith(suffix)) return;
  const app = normalized.slice(0, -suffix.length);
  return DNS_LABEL.test(app) ? app : undefined;
}

function cleanHeaders(headers: IncomingMessage['headers']): OutgoingHttpHeaders {
  const result = {...headers};
  const hop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
  for (const name of String(headers.connection ?? '').split(',')) hop.push(name.trim().toLowerCase());
  for (const name of hop) delete result[name];
  return result;
}

function upstreamHeaders(req: IncomingMessage, upgrade = false): OutgoingHttpHeaders {
  const headers = cleanHeaders(req.headers);
  headers.host = req.headers.host;
  headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = 'https';
  headers['x-forwarded-for'] = req.headers['cf-connecting-ip'] ?? '127.0.0.1';
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
  return headers;
}

export async function startRouter(appsDir: string, domain: string, mcp?: (req:IncomingMessage,res:ServerResponse)=>Promise<boolean>) {
  await appRoutes(appsDir); // Fail before listening if the initial registry is ambiguous.
  const sockets = new Set<Duplex>();
  const pending = new Set<ReturnType<typeof request>>();
  const track = (socket: Duplex) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); };
  let closing = false;
  const lookup = async (req: IncomingMessage) => {
    const name = appFromHost(req.headers.host, domain);
    if (!name) return;
    // Fresh directory snapshots also recognize newly created apps without a
    // platform-specific watcher, Docker events, or Cloudflare reconfiguration.
    const port = (await appRoutes(appsDir)).get(name);
    const path = (req.url || '/').split('?')[0];
    if (port && (path === '/codex' || path.startsWith('/codex/'))) return port + 10_000;
    return port;
  };
  const server = createServer(async (req, res) => {
    if (mcp) {
      try { if (await mcp(req,res)) return; }
      catch { res.writeHead(503).end(); return; }
    }
    let port: number | undefined;
    try { port = await lookup(req); }
    catch { res.writeHead(503, {'cache-control':'no-store'}).end('App routing unavailable; check app names for port collisions.\n'); return; }
    if (closing || req.destroyed) return;
    if (!port) { res.writeHead(404, {'cache-control':'no-store'}).end('Unknown Structure app.\n'); return; }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) { res.writeHead(400).end(); return; }
    const upstream = request({hostname:'127.0.0.1', port, method:req.method, path:req.url, headers:upstreamHeaders(req)}, response => {
      res.writeHead(response.statusCode ?? 502, cleanHeaders(response.headers));
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    pending.add(upstream);
    upstream.once('close', () => pending.delete(upstream));
    upstream.on('socket', track);
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, {'content-type':'text/plain; charset=utf-8', 'cache-control':'no-store'}).end('Structure app is not running or is not responding on its configured port.\n');
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on('connection', track);
  server.on('upgrade', async (req, socket, head) => {
    socket.pause(); // Keep frames arriving during directory lookup/handshake.
    socket.on('error', () => socket.destroy());
    const reject = (status: number) => socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (mcp && req.headers.host?.toLowerCase().replace(/:443$/, '').endsWith(`-mcp.${domain}`)) { reject(405); return; }
    let port: number | undefined;
    try { port = await lookup(req); } catch { reject(503); return; }
    if (closing || socket.destroyed) return;
    if (!port) { reject(404); return; }
    if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !req.url?.startsWith('/') || req.url.startsWith('//')) { reject(400); return; }
    const upstream = request({hostname:'127.0.0.1', port, method:req.method, path:req.url, headers:upstreamHeaders(req, true)});
    pending.add(upstream);
    upstream.once('close', () => pending.delete(upstream));
    upstream.on('socket', track);
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.on('upgrade', (response, peer, peerHead) => {
      track(peer);
      peer.setTimeout(0);
      if (socket.destroyed || closing) { peer.destroy(); return; }
      const headers = cleanHeaders(response.headers);
      headers.connection = 'Upgrade'; headers.upgrade = 'websocket';
      socket.write('HTTP/1.1 101 Switching Protocols\r\n' + Object.entries(headers).flatMap(([k, v]) =>
        (Array.isArray(v) ? v : [v]).map(value => `${k}: ${value}\r\n`)).join('') + '\r\n');
      if (peerHead.length) socket.write(peerHead);
      if (head.length) peer.write(head);
      socket.on('error', () => peer.destroy()); peer.on('error', () => socket.destroy());
      socket.on('close', () => peer.destroy()); peer.on('close', () => socket.destroy());
      peer.pipe(socket); socket.pipe(peer);
    });
    upstream.on('response', response => { response.resume(); reject(response.statusCode ?? 502); });
    upstream.on('error', () => { if (!socket.destroyed) reject(502); });
    socket.on('error', () => upstream.destroy());
    socket.once('close', () => upstream.destroy());
    upstream.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind the tunnel router.');
  return {
    port: address.port,
    close: () => new Promise<void>(resolve => {
      closing = true;
      server.close(() => resolve());
      for (const req of pending) req.destroy();
      for (const socket of sockets) socket.destroy();
    }),
  };
}
