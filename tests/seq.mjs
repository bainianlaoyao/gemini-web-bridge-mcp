#!/usr/bin/env node
// Replicates the e2e text->context->file sequence in one session.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
class Client {
  constructor() {
    this.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.id = 1; this.pending = new Map(); this.buf = '';
    this.child.stdout.on('data', (d) => this.onData(d));
    this.child.stderr.on('data', () => {});
  }
  onData(d) {
    this.buf += d.toString();
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      const p = m.id && this.pending.get(m.id); if (!p) continue;
      this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  }
  req(method, params, timeoutMs) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timeout')); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init() {
    await this.req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'seq', version: '1' } }, 20000);
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }
  async call(name, a, timeoutMs) {
    const r = await this.req('tools/call', { name, arguments: a }, timeoutMs);
    return { text: (r?.content || []).map((c) => c.text || '').join('\n'), isError: r?.isError === true };
  }
  close() { try { this.child.stdin.end(); } catch {} setTimeout(() => this.child.kill(), 500).unref?.(); }
}

const c = new Client();
await c.init();

// The extension reconnects on its own schedule after the test server starts.
for (let i = 0; i < 18; i++) {
  const r = await c.call('get_bridge_status', {}, 30_000);
  if (!r.isError && /extensionConnected/.test(r.text)) break;
  await new Promise((resolve) => setTimeout(resolve, 5000));
}

let t = Date.now();
let r = await c.call('new_gemini_chat', {}, 150000);
console.log(`NEW_CHAT ${((Date.now() - t) / 1000).toFixed(1)}s ${r.isError ? 'ERROR' : 'OK'}: ${r.text.replace(/\s+/g, ' ').slice(0, 200)}`);

t = Date.now();
r = await c.call('ask_gemini_web', { prompt: 'Reply with exactly: SEQ_TEXT_OK' }, 240000);
console.log(`TEXT ${((Date.now() - t) / 1000).toFixed(1)}s ${r.isError ? 'ERROR' : 'OK'}: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`);

t = Date.now();
r = await c.call('ask_gemini_web', { prompt: 'In my previous message I asked you to reply with an exact token. Reply with only that token.' }, 240000);
console.log(`CONTEXT ${((Date.now() - t) / 1000).toFixed(1)}s ${r.isError ? 'ERROR' : 'OK'}: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`);

const filePath = path.join(os.tmpdir(), 'seq-attachment.txt');
fs.writeFileSync(filePath, 'ATTACHMENT_TOKEN=SEQ_FILE_OK\n', 'utf8');
t = Date.now();
r = await c.call('ask_gemini_web', {
  prompt: 'Read the attached file. Reply with exactly the value after ATTACHMENT_TOKEN=. Reply with only that value.',
  files: [filePath],
}, 300000);
console.log(`FILE ${((Date.now() - t) / 1000).toFixed(1)}s ${r.isError ? 'ERROR' : 'OK'}: ${r.text.replace(/\s+/g, ' ').slice(0, 500)}`);
c.close();
process.exit(r.isError || !r.text.includes('SEQ_FILE_OK') ? 1 : 0);
