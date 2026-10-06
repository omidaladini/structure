import WebSocket from 'ws';
import { EventEmitter } from 'node:events';

export class RpcError extends Error {
  constructor(message: string, public uncertain = false) { super(message); }
}
export class CodexRpc extends EventEmitter {
  private ws?: WebSocket;
  private sequence = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  async connect(endpoint: string) {
    const ws = this.ws = new WebSocket(endpoint, { maxPayload: 64 * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: 5000 });
    ws.on('message', data => {
      let m: any;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.method) this.emit('event', m);
      else {
        const entry = this.pending.get(m.id);
        if (!entry) return;
        clearTimeout(entry.timer); this.pending.delete(m.id);
        m.error ? entry.reject(new RpcError(m.error.message || 'Codex rejected the request')) : entry.resolve(m.result);
      }
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new RpcError('Connection lost; delivery is uncertain', true)); }
      this.pending.clear(); this.emit('disconnect');
    });
    ws.on('error', () => {});
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await this.call('initialize', { clientInfo: { name: 'structure_web', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ method: 'initialized' }));
  }
  call(method: string, params: any = {}, timeout = 20_000): Promise<any> {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new RpcError('Codex is disconnected'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new RpcError('Codex response timed out; delivery is uncertain', true)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }
  respond(id: string | number, result: unknown) {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new RpcError('Codex is disconnected');
    this.ws.send(JSON.stringify({ id, result }));
  }
  close() { this.ws?.close(); }
}
