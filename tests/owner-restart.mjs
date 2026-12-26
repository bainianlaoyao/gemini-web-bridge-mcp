import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../server.js', import.meta.url));
const manifest = JSON.parse(await readFile(new URL('../chrome-extension/manifest.json', import.meta.url)));

test('the same stdio call recovers its original answer across a real owner process restart',
  { timeout: 35_000 }, t => exerciseRestart(t, false));

test('a pending action after owner restart returns a typed error and the original URL without resending',
  { timeout: 35_000 }, t => exerciseRestart(t, true));

async function exerciseRestart(t, pendingApproval) {
  const reserve = net.createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gemini-restart-'));
  const env = { ...process.env, GEMINI_BRIDGE_PORT: String(port), GEMINI_BRIDGE_LOG: path.join(dir, 'bridge.log') };
  const client = new Client({ name: 'restart-test', version: '1' });
  let owner, browser;
  const start = () => spawn(process.execPath, [server], { env: { ...env, GEMINI_BRIDGE_DAEMON: '1' }, stdio: 'ignore', windowsHide: true });
  async function stopOwner() {
    if (owner && owner.exitCode === null && owner.signalCode === null) {
      const ended = once(owner, 'exit');
      owner.kill();
      await ended;
    }
  }
  t.after(async () => {
    await client.close();
    browser?.terminate();
    await stopOwner();
    await rm(dir, { recursive: true, force: true });
  });
  async function connectBrowser() {
    for (let i = 0; i < 80; i++) {
      const socket = new WebSocket('ws://127.0.0.1:' + port);
      try {
        await once(socket, 'open');
        socket.send(JSON.stringify({ action: 'identify', role: 'extension', version: manifest.version }));
        return socket;
      } catch { await delay(100); }
    }
    throw Error('Test bridge failed to start');
  }
  owner = start();
  browser = await connectBrowser();
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server],
    env: { ...env, GEMINI_BRIDGE_PROXY_ONLY: '1', GEMINI_BRIDGE_DAEMON: '0' }, stderr: 'ignore' }));
  const bindingId = '2e106494-0d7a-4e7c-b1aa-55424e9094bc';
  const reply = client.callTool({ name: 'ask_gemini_web',
    arguments: { binding_id: bindingId, prompt: 'bindingId="' + bindingId + '" test' } });
  const nextBrowserMessage = async () => JSON.parse((await once(browser, 'message'))[0]);
  let ask = await nextBrowserMessage();
  if (ask.action === 'setMode') {
    assert.equal(ask.model, 'Carbon');
    browser.send(JSON.stringify({ requestId: ask.requestId, ok: true,
      text: 'Carbon is selected. Task mode is selected.' }));
    ask = await nextBrowserMessage();
  }
  assert.equal(ask.action, 'ask');
  assert.equal(ask.bindingId, bindingId);
  await stopOwner();
  owner = start();
  browser = await connectBrowser();
  const reads = [];
  const url = 'https://gemini.google.com/app/restart-test';
  browser.on('message', bytes => {
    const msg = JSON.parse(bytes);
    if (msg.action === 'sessionEnd') return;
    reads.push([msg.action, msg.originalRequestId, msg.bindingId, msg.sessionId]);
    browser.send(JSON.stringify({ requestId: msg.requestId, ok: true,
      text: JSON.stringify(pendingApproval ? { state:'action_approval_required', url }
        : { state: 'ready', text: 'Answer from the original turn.' }) }));
  });
  const result = await reply;
  if (pendingApproval) {
    assert.equal(result.isError, true);
    assert.equal(result._meta.code, 'action_approval_required');
    assert.ok(result.content[0].text.includes(url));
    assert.deepEqual(reads, [['readTurn', ask.requestId, bindingId, ask.sessionId]]);
    return;
  }
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, 'Answer from the original turn.');
  assert.deepEqual(reads, Array(2).fill(['readTurn', ask.requestId, bindingId, ask.sessionId]));
}
