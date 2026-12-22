import { CloudflareAccess, publicHost } from './web/cloudflare-access.js';
import http from 'node:http';
import { createGzip, gzipSync, constants as zlibConstants } from 'node:zlib';
import { BrowserFeed } from './web/browser-feed.js';
import { HistoryCache } from './web/history-cache.js';
import { HistoryFeed } from './web/history-feed.js';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { MAX_IMAGE_BYTES } from './web/images.js';
import { body, json, localCall } from './web/io.js';
import { LegacyTrace, encodeEvent } from './web/legacy-trace.js';

const state = join(process.env.CODEX_HOME || '/home/dev/.codex', 'structure-web');
await mkdir(state, { recursive: true, mode: 0o700 });
const keyFile = join(state, 'access-key');
try { await writeFile(keyFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
catch(e: any) { if (e.code !== 'EEXIST') throw e; }
const key = (await readFile(keyFile, 'utf8')).trim();
if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid workspace web access key');
const access = new CloudflareAccess(join(state,'cloudflare-access.json'));
const socketPath = process.env.STRUCTURE_CODEX_SOCKET || '/tmp/structure-codex-engine.sock';
const legacyTrace=new LegacyTrace(socketPath,join(state,'trace-compat.json'));
await legacyTrace.start();
const history=new HistoryCache(join(state,'history.sqlite'),(threadId,cursor)=>localCall(socketPath,'/history',{threadId,cursor,limit:5}));
const feed=new HistoryFeed(new BrowserFeed(socketPath,data=>legacyTrace.decorate(data)),history);
const assets = join(dirname(fileURLToPath(import.meta.url)), 'web');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sign = (text: string) => createHmac('sha256', key).update(text).digest('hex');
function authenticated(req: http.IncomingMessage) {
  const value = /(?:^|;\s*)structure_codex=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '';
  const [expires, signature] = value.split('.');
  return /^\d+$/.test(expires || '') && Number(expires) > Date.now() && same(signature || '', sign(expires));
}
const failed = new Map<string, { at: number; count: number }>();
let streams = 0;
const server = http.createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('cache-control', 'no-store');
  try {
    const url = new URL(req.url || '/', 'http://local');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/codex') { res.writeHead(308, { location: '/codex/' }).end(); return; }
    const staticFiles: Record<string, [string, string]> = {
      '/codex/': ['index.html', 'text/html; charset=utf-8'],
      '/codex/client.js': ['client.js', 'text/javascript; charset=utf-8'],
      '/codex/style.css': ['style.css', 'text/css; charset=utf-8'],
      '/codex/icon.svg': ['icon.svg', 'image/svg+xml'],
    };
    if (req.method === 'GET' && staticFiles[path]) {
      const [file, type] = staticFiles[path];
      res.setHeader('content-type', type);
      const bytes=await readFile(join(assets,file));res.setHeader('vary','Accept-Encoding');
      if(/\bgzip\b/.test(req.headers['accept-encoding']||'')){res.setHeader('content-encoding','gzip');res.end(gzipSync(bytes));}else res.end(bytes);return;
    }
    if (!path.startsWith('/codex/api/')) { json(res, 404, { error: 'Not found' }); return; }
    const accessConfig = await access.config();
    const google = publicHost(accessConfig,req.headers.host);
    if(path === '/codex/api/auth' && req.method === 'GET') { json(res,200,{mode:google?'google':'key',url:accessConfig?`https://${accessConfig.hostname}/codex/`:null}); return; }
    // Mutations require a custom same-origin request. No CORS is enabled.
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      const expected = `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;
      if (req.headers['x-structure-request'] !== '1' || (origin && origin !== expected)) { json(res, 403, { error: 'Origin not allowed' }); return; }
    }
    const googleAuthenticated = google && await access.verify(String(req.headers['cf-access-jwt-assertion'] || ''),accessConfig!);
    if (path === '/codex/api/login' && req.method === 'POST' && !google) {
      const addr = req.socket.remoteAddress || 'local';
      const entry = failed.get(addr);
      if (entry && Date.now() - entry.at < 60_000 && entry.count >= 10) { json(res, 429, { error: 'Please wait a minute before trying again' }); return; }
      const input = await body(req);
      if (typeof input.key !== 'string' || !same(input.key, key)) {
        failed.set(addr, { at: Date.now(), count: entry && Date.now() - entry.at < 60_000 ? entry.count + 1 : 1 });
        json(res, 401, { error: 'That access link is not valid for this workspace' }); return;
      }
      failed.delete(addr);
      const expires = String(Date.now() + 30 * 24 * 3600_000);
      res.setHeader('set-cookie', `structure_codex=${expires}.${sign(expires)}; HttpOnly; SameSite=Strict; Path=/codex/; Max-Age=2592000${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
      json(res, 200, { ok: true }); return;
    }
    if (google ? !googleAuthenticated : !authenticated(req)) { json(res, 401, { error: google ? 'Your Google sign-in could not be verified. Refresh to sign in again.' : 'Open the workspace sign-in link to connect' }); return; }
    if (google && path === '/codex/api/login' && req.method === 'POST') { json(res,200,{ok:true}); return; }
    const operation = path.slice('/codex/api'.length);
    if(req.method==='GET'&&operation==='/session'){json(res,200,{ok:true});return;}
    if(req.method==='GET'&&operation==='/events'){
      if(streams>=32){json(res,429,{error:'Too many connections'});return;}
      streams++;res.once('close',()=>streams--);
      const compressed=/\bgzip\b/.test(req.headers['accept-encoding']||'');
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','x-accel-buffering':'no','vary':'Accept-Encoding',...(compressed?{'content-encoding':'gzip'}:{})});
      const output=compressed?createGzip({flush:zlibConstants.Z_SYNC_FLUSH}):res;
      if(output!==res){output.on('error',()=>res.destroy());output.pipe(res);}
      const write=(frame:string)=>{if(output.writableLength>64_000_000||res.writableLength>64_000_000){res.destroy();return;}output.write(frame);};
      write(': connected\n\n');
      const activity=url.searchParams.get('activity')==='1';
      const unsubscribe=feed.subscribe((type,data)=>write(encodeEvent(type,data)),activity);
      const legacyUnsubscribe=activity?legacyTrace.listen((type,data)=>write(encodeEvent(type,data))):()=>{};
      const heartbeat=setInterval(()=>write(': heartbeat\n\n'),15000);
      res.once('close',()=>{clearInterval(heartbeat);unsubscribe();legacyUnsubscribe();if(output!==res)output.destroy();});
      return;
    }
    if(req.method==='POST'&&['/history','/activity','/item','/agent'].includes(operation)){
      const input=await body(req),id=feed.allowed(input.threadId);
      let value:any;
      if(operation==='/history')value=await history.page(id,input.cursor);
      else if(operation==='/activity')value=history.activity(id,input.turnId,input.groupId,input.cursor);
      else if(operation==='/item')value=history.item(id,input.turnId,input.itemId);
      else {
        const thread=await localCall(socketPath,'/agent',input);
        value=feed.observe(thread);
      }
      const bytes=Buffer.from(JSON.stringify(value));res.setHeader('content-type','application/json');res.setHeader('vary','Accept-Encoding');
      if(/\bgzip\b/.test(req.headers['accept-encoding']||'')){res.setHeader('content-encoding','gzip');res.end(gzipSync(bytes));}else res.end(bytes);
      return;
    }
    if (!(req.method === 'GET' && (['/state', '/events'].includes(operation)||/^\/images\/[a-f0-9]{64}$/.test(operation))) &&
        !(req.method === 'POST' && ['/send', '/interrupt', '/answer', '/history', '/agent', '/images'].includes(operation))) {
      json(res, 404, { error: 'Not found' }); return;
    }
    const data = req.method === 'POST' ? JSON.stringify(await body(req,operation==='/images'?Math.ceil(MAX_IMAGE_BYTES/3)*4+1024:65536)) : undefined;
    const compressed=/\bgzip\b/.test(req.headers['accept-encoding']||'')&&!operation.startsWith('/images/');
    const upstream = http.request({ socketPath, method: req.method, path: operation, headers: { 'content-type': 'application/json' } }, incoming => {
      res.writeHead(incoming.statusCode || 502, {
        'content-type': operation.startsWith('/images/')&&incoming.statusCode===200?String(incoming.headers['content-type']||'application/octet-stream'):'application/json',
        'cache-control':'no-store','vary':'Accept-Encoding',...(compressed?{'content-encoding':'gzip'}:{}),
      });
      const output=compressed?createGzip():res;
      if(output!==res){output.on('error',()=>res.destroy());output.pipe(res);res.once('close',()=>output.destroy());}
      incoming.on('error', () => res.destroy());
      if(operation==='/state'&&incoming.statusCode===200){
        incoming.setEncoding('utf8');let text='';
        incoming.on('data',chunk=>{text+=chunk;if(text.length>64_000_000)incoming.destroy(new Error('State too large'));});
        incoming.on('end',()=>{try{output.end(JSON.stringify(legacyTrace.decorate(JSON.parse(text))));}catch{res.destroy();}});
      }else incoming.pipe(output);
    });
    upstream.on('error', () => { if (res.headersSent) res.destroy(); else json(res, 503, { error: 'Codex is not running. Open Codex or All in the Structure launcher.' }); });
    upstream.setTimeout(30_000, () => upstream.destroy());
    res.once('close', () => upstream.destroy()); upstream.end(data);
  } catch(e) { if (!res.headersSent) json(res, 400, { error: e instanceof Error ? e.message : String(e) }); else res.destroy(); }
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.listen(Number(process.env.STRUCTURE_WEB_PORT || 4546), process.env.STRUCTURE_WEB_HOST || '0.0.0.0');
process.on('SIGTERM', () => { server.close(); server.closeAllConnections(); feed.stop(); void legacyTrace.stop(); });
