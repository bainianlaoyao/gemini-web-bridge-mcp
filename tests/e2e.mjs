#!/usr/bin/env node
// End-to-end regression tests for the Gemini Web Bridge MCP.
//
// Spawns server.js as an MCP client (proxy mode when another workspace owns
// port 8085), then exercises status, mode, plain prompts, session context,
// attachments, refresh, and recovery. Prompts are fixed test strings; no user
// data is read or logged.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FULL = process.argv.includes('--full');

class McpClient {
  constructor(name) {
    this.name = name;
    const bridgeEnv = { ...process.env };
    // On Windows, omitting GEMINI_BRIDGE_PORT lets server.js select the
    // dedicated managed agent endpoint. Keep the portable 8085 fallback for
    // platforms without that agent.
    if (!bridgeEnv.GEMINI_BRIDGE_PORT && process.platform !== 'win32') {
      bridgeEnv.GEMINI_BRIDGE_PORT = '8085';
    }
    this.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: bridgeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.child.stdout.on('data', (d) => this.onData(d));
    this.child.stderr.on('data', (d) => { this.stderr += d.toString(); });
    this.child.on('exit', (code) => {
      for (const [, p] of this.pending) p.reject(new Error(`server exited (${code})`));
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk.toString();
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  }

  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async init(timeoutMs = 30_000) {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: this.name, version: '1.0.0' },
    }, timeoutMs);
    this.notify('notifications/initialized');
  }

  async call(name, args = {}, timeoutMs = 120_000) {
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const text = result?.content?.map((c) => c.text || '').join('\n') || '';
    return { text, isError: result?.isError === true, raw: result };
  }

  close() {
    try { this.child.stdin.end(); } catch {}
    setTimeout(() => { try { this.child.kill(); } catch {} }, 800).unref?.();
  }
}

const results = [];
function record(name, ok, detail, ms) {
  results.push({ name, ok, detail, ms });
  const suffix = ms ? ` (${(ms / 1000).toFixed(1)}s)` : '';
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${suffix}${detail ? `: ${detail}` : ''}`);
}

async function runTest(name, fn, timeoutMs) {
  const started = Date.now();
  let timeout;
  try {
    const detail = await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`test timed out after ${Math.round(timeoutMs / 1000)}s`)),
          timeoutMs,
        );
      }),
    ]);
    record(name, true, detail || '', Date.now() - started);
    return true;
  } catch (e) {
    record(name, false, e.message, Date.now() - started);
    return false;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseStatus(text) {
  const start = text.indexOf('{');
  assert(start >= 0, `status did not return JSON: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start));
}

async function main() {
  const primary = new McpClient('e2e-primary');
  await primary.init();

  const tools = await primary.request('tools/list', {}, 20_000);
  const names = (tools.tools || []).map((t) => t.name);
  await runTest('tools/list includes recovery tools', async () => {
    for (const required of ['ask_gemini_web', 'set_gemini_model', 'new_gemini_chat', 'refresh_gemini_chat', 'get_bridge_status']) {
      assert(names.includes(required), `missing ${required}; got ${names.join(', ')}`);
    }
    return names.join(', ');
  }, 25_000);

  await runTest('bridge status is healthy', async () => {
    let res;
    for (let i = 0; i < 12; i++) {
      res = await primary.call('get_bridge_status', {}, 100_000);
      if (!res.isError) break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    assert(!res.isError, res.text.slice(0, 300));
    const status = parseStatus(res.text);
    assert(status.extensionConnected === true, 'extension is not connected');
    assert(Number.isInteger(status.geminiTabCount) && status.geminiTabCount >= 0,
      'invalid Gemini tab count');
    return `tab ${status.sessionTabId || status.focusedTabId}, ${status.bridgeMode}, ${status.mode?.model || '?'}, task=${status.mode?.taskMode}`;
  }, 180_000);

  await runTest('rejects non-Carbon model', async () => {
    const res = await primary.call('set_gemini_model', { model: 'Hydrogen' }, 30_000);
    assert(res.isError, 'Hydrogen was accepted');
    assert(/Carbon.*mandatory|required/i.test(res.text), `unexpected response: ${res.text.slice(0, 300)}`);
    return 'Hydrogen rejected before dispatch';
  }, 45_000);

  await runTest('set model + Task mode', async () => {
    const res = await primary.call('set_gemini_model', { model: 'Carbon' }, 160_000);
    assert(!res.isError, res.text.slice(0, 400));
    assert(/Carbon/i.test(res.text), `unexpected response: ${res.text.slice(0, 300)}`);
    const status = await primary.call('get_bridge_status', {}, 60_000);
    assert(!status.isError, status.text.slice(0, 400));
    const state = parseStatus(status.text);
    assert(state.mode?.taskMode === true, `Task mode is not selected: ${status.text.slice(0, 400)}`);
    return res.text.slice(0, 120);
  }, 170_000);

  await runTest('plain prompt', async () => {
    const res = await primary.call('ask_gemini_web', {
      prompt: 'Reply with exactly: E2E_TEXT_OK',
    }, 240_000);
    assert(!res.isError, res.text.slice(0, 500));
    assert(res.text.includes('E2E_TEXT_OK'), `missing token: ${res.text.slice(0, 500)}`);
    return 'E2E_TEXT_OK';
  }, 250_000);

  await runTest('same session keeps chat context', async () => {
    const res = await primary.call('ask_gemini_web', {
      prompt: 'In my previous message I asked you to reply with an exact token. Reply with only that token.',
    }, 240_000);
    assert(!res.isError, res.text.slice(0, 500));
    assert(res.text.includes('E2E_TEXT_OK'), `lost context: ${res.text.slice(0, 500)}`);
    return 'E2E_TEXT_OK';
  }, 250_000);

  const filePath = path.join(os.tmpdir(), `gemini-e2e-${crypto.randomUUID().slice(0, 8)}.txt`);
  fs.writeFileSync(filePath, 'ATTACHMENT_TOKEN=E2E_FILE_OK\n', 'utf8');

  await runTest('file attachment prompt', async () => {
    const res = await primary.call('ask_gemini_web', {
      prompt: 'Read the attached file. Reply with exactly the value after ATTACHMENT_TOKEN=. Reply with only that value.',
      files: [filePath],
    }, 300_000);
    assert(!res.isError, res.text.slice(0, 600));
    assert(res.text.includes('E2E_FILE_OK'), `file answer missing token: ${res.text.slice(0, 600)}`);
    return 'E2E_FILE_OK';
  }, 310_000);

  await runTest('refresh recovers the tab', async () => {
    const res = await primary.call('refresh_gemini_chat', {}, 210_000);
    assert(!res.isError, res.text.slice(0, 500));
    assert(/(?:Refreshed|Fresh Task session ready)/i.test(res.text), `unexpected refresh response: ${res.text.slice(0, 300)}`);
    return res.text.slice(0, 140);
  }, 220_000);

  await runTest('prompt works after refresh', async () => {
    const res = await primary.call('ask_gemini_web', {
      prompt: 'Reply with exactly: E2E_AFTER_REFRESH_OK',
    }, 240_000);
    assert(!res.isError, res.text.slice(0, 500));
    assert(res.text.includes('E2E_AFTER_REFRESH_OK'), `missing token: ${res.text.slice(0, 500)}`);
    return 'E2E_AFTER_REFRESH_OK';
  }, 250_000);

  await runTest('new chat starts a clean conversation', async () => {
    const res = await primary.call('new_gemini_chat', {}, 150_000);
    assert(!res.isError, res.text.slice(0, 400));
    const follow = await primary.call('ask_gemini_web', {
      prompt: 'Reply with exactly: E2E_NEW_CHAT_OK',
    }, 240_000);
    assert(!follow.isError, follow.text.slice(0, 500));
    assert(follow.text.includes('E2E_NEW_CHAT_OK'), `missing token: ${follow.text.slice(0, 500)}`);
    return 'E2E_NEW_CHAT_OK';
  }, 400_000);

  if (FULL) {
    // A prompt stuck behind a wedged page must be cancellable, not wait 10 min.
    await runTest('refresh aborts an in-flight prompt quickly', async () => {
      const askPromise = primary.call('ask_gemini_web', {
        prompt: 'Write a detailed 900-word essay about the history of tea. Do not use any tools.',
      }, 300_000);
      await new Promise((r) => setTimeout(r, 7000));
      const started = Date.now();
      const refresh = await primary.call('refresh_gemini_chat', { reload_page: false }, 150_000);
      assert(!refresh.isError, refresh.text.slice(0, 500));
      const ask = await Promise.race([
        askPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('in-flight prompt was not aborted')), 90_000)),
      ]);
      assert(ask.isError || /abort|cancel|refresh/i.test(ask.text), `prompt was not reported as cancelled: ${ask.text.slice(0, 300)}`);
      return `aborted in ${((Date.now() - started) / 1000).toFixed(1)}s`;
    }, 300_000);

    await runTest('prompt works after abort', async () => {
      const res = await primary.call('ask_gemini_web', {
        prompt: 'Reply with exactly: E2E_AFTER_ABORT_OK',
      }, 240_000);
      assert(!res.isError, res.text.slice(0, 500));
      assert(res.text.includes('E2E_AFTER_ABORT_OK'), `missing token: ${res.text.slice(0, 500)}`);
      return 'E2E_AFTER_ABORT_OK';
    }, 250_000);

    // Two MCP sessions must never share a Gemini chat.
    const secondary = new McpClient('e2e-secondary');
    try {
      await secondary.init();
      const tokenA = `SESSION_A_${crypto.randomUUID().slice(0, 6)}`;
      const tokenB = `SESSION_B_${crypto.randomUUID().slice(0, 6)}`;
      await runTest('concurrent sessions stay isolated', async () => {
        const storeA = await primary.call('ask_gemini_web', {
          prompt: `Remember this codeword and reply only with STORED: ${tokenA}`,
        }, 240_000);
        assert(storeA.text.includes('STORED'), `session A did not store: ${storeA.text.slice(0, 300)}`);
        const storeB = await secondary.call('ask_gemini_web', {
          prompt: `Remember this codeword and reply only with STORED: ${tokenB}`,
        }, 240_000);
        assert(storeB.text.includes('STORED'), `session B did not store: ${storeB.text.slice(0, 300)}`);

        const recallA = await primary.call('ask_gemini_web', {
          prompt: 'What codeword did I ask you to remember? Reply with only the codeword.',
        }, 240_000);
        const recallB = await secondary.call('ask_gemini_web', {
          prompt: 'What codeword did I ask you to remember? Reply with only the codeword.',
        }, 240_000);
        assert(recallA.text.includes(tokenA), `session A lost its codeword: ${recallA.text.slice(0, 300)}`);
        assert(recallB.text.includes(tokenB), `session B lost its codeword: ${recallB.text.slice(0, 300)}`);
        assert(!recallA.text.includes(tokenB), 'session A saw session B codeword');
        assert(!recallB.text.includes(tokenA), 'session B saw session A codeword');
        return 'A and B isolated';
      }, 900_000);
    } finally {
      secondary.close();
    }
  }

  primary.close();
  fs.rmSync(filePath, { force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    console.log('Failed:', failed.map((f) => f.name).join('; '));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('HARNESS ERROR:', e.message);
  process.exit(2);
});
