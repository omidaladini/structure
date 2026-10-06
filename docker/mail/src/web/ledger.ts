import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { atomic, jsonFile } from './io.js';
import { RpcError } from './rpc.js';
export class SendLedger {
  constructor(private directory: string) {}
  async run(id: string, payload: unknown, send: () => Promise<any>) {
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(id)) throw new Error('Invalid message identity');
    const file = join(this.directory, id + '.json');
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const old = await jsonFile(file);
    if (old) {
      if (old.hash !== hash) throw new Error('Message identity was already used for different content');
      return old.status === 'pending' ? { ...old, status: 'uncertain' } : old;
    }
    await atomic(file, { hash, status: 'pending' }); // Record intent before the non-idempotent call.
    let result: any;
    try { result = { hash, status: 'accepted', result: await send() }; }
    catch (e) { result = { hash, status: e instanceof RpcError && e.uncertain ? 'uncertain' : 'rejected', error: e instanceof Error ? e.message : String(e) }; }
    await atomic(file, result);
    return result;
  }
}
