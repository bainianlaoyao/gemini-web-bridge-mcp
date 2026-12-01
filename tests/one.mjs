#!/usr/bin/env node
// Runs one MCP tool sequence for debugging:
//   node tests/one.mjs --new-chat --file /path --prompt "..." [--model Hydrogen] [--thinking high]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(name);

class Client {
  constructor() {
    this.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.id = 1;
    this.pending = new Map();
    this.buf = '';
    this.child.stdout.on('data', (d) => this.onData(d));
    this.child.stderr.on('data', () => {});
  }
  onData(d) {
    this.buf += d.toString();
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      const p = m.id && this.pending.get(m.id);
      if (!p) continue;
      this.pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  }
  req(method, params, timeoutMs) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timeout`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init() {
    await this.req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'one', version: '1' } }, 20_000);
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

for (let i = 0; i < 18; i++) {
  const r = await c.call('get_bridge_status', {}, 30_000);
  if (!r.isError && /extensionConnected/.test(r.text)) break;
  await new Promise((resolve) => setTimeout(resolve, 5000));
}

if (flag('--new-chat')) {
  const t = Date.now();
  const r = await c.call('new_gemini_chat', {}, 150_000);
  console.log(`NEW_CHAT (${((Date.now() - t) / 1000).toFixed(1)}s) ${r.isError ? 'ERROR' : 'OK'}: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`);
}

const prompt = opt('--prompt') || 'Reply with exactly: ONE_OK';
const file = opt('--file');
const a = { prompt };
if (file) a.files = [file];
if (opt('--model')) a.model = opt('--model');
if (opt('--thinking')) a.thinking_level = opt('--thinking');
const t = Date.now();
const r = await c.call('ask_gemini_web', a, 300_000);
console.log(`ASK (${((Date.now() - t) / 1000).toFixed(1)}s) ${r.isError ? 'ERROR' : 'OK'}: ${r.text.replace(/\s+/g, ' ').slice(0, 800)}`);
c.close();
process.exit(r.isError ? 1 : 0);
