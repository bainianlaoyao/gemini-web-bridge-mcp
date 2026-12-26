#!/usr/bin/env node
// Fast smoke test: status, model selection, one plain prompt. Intended for
// deploy loops; the full suite lives in e2e.mjs.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    await this.req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } }, 20_000);
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }
  async call(name, args, timeoutMs) {
    const r = await this.req('tools/call', { name, arguments: args }, timeoutMs);
    return { text: (r?.content || []).map((c) => c.text || '').join('\n'), isError: r?.isError === true };
  }
  close() { try { this.child.stdin.end(); } catch {} setTimeout(() => this.child.kill(), 500).unref?.(); }
}

function log(label, ms, text, isError) {
  console.log(`${label} (${(ms / 1000).toFixed(1)}s) ${isError ? 'ERROR' : 'OK'}: ${String(text).replace(/\s+/g, ' ').slice(0, 500)}`);
}

const c = new Client();
await c.init();

let status;
const started = Date.now();
for (let i = 0; i < 18; i++) {
  const r = await c.call('get_bridge_status', {}, 30_000);
  if (!r.isError && /extensionConnected/.test(r.text)) { status = r; break; }
  await new Promise((r2) => setTimeout(r2, 5000));
}
if (!status) {
  console.log('STATUS FAILED after', ((Date.now() - started) / 1000).toFixed(1), 's');
  c.close();
  process.exit(1);
}
log('STATUS', Date.now() - started, status.text);

let t = Date.now();
const set = await c.call('set_gemini_model', { model: 'Carbon' }, 150_000);
log('SETMODE', Date.now() - t, set.text, set.isError);
const afterSet = await c.call('get_bridge_status', {}, 60_000);
const afterSetStatus = JSON.parse(afterSet.text);
if (afterSet.isError || afterSetStatus.mode?.taskMode !== true) {
  log('TASK_MODE', 0, afterSet.text, true);
  c.close();
  process.exit(1);
}
log('TASK_MODE', Date.now() - t, 'taskMode=true', false);

t = Date.now();
const ask = await c.call('ask_gemini_web', { prompt: 'Reply with exactly: SMOKE_OK' }, 240_000);
log('ASK', Date.now() - t, ask.text, ask.isError);

c.close();
process.exit(ask.isError || !ask.text.includes('SMOKE_OK') ? 1 : 0);
