// Gemini Web Bridge background service worker.
//
// Responsibilities:
//  - keep one WebSocket to the local bridge,
//  - map each MCP session to one Gemini tab/chat,
//  - serialize work per tab, but allow recovery to abort a stuck operation,
//  - relay exactly one response per request id.
const BRIDGE_URL = 'ws://127.0.0.1:8085';
const EXTENSION_VERSION = '1.4.0';
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_TABS = 3;
const ASK_TIMEOUT_MS = 600_000;
const MODE_TIMEOUT_MS = 30_000;
const NEW_CHAT_TIMEOUT_MS = 20_000;

let ws = null;
let reconnectTimer = null;
let keepaliveTimer = null;
let reconnectDelay = 3000;

// Tabs and sessions
let geminiTabIds = new Set();
let focusedTabId = null;
let ownedTabs = new Set();          // tabs created by this extension
let tabMeta = new Map();            // tabId -> { createdAt }
const sessionTabs = new Map();      // sessionId -> { tabId, lastSeen }
const tabStates = new Map();        // tabId -> { queue, gen, running }
const inflight = new Map();         // requestId -> { tabId, resolve, reject }
const pendingClaims = new Set();    // tabs being prepared for a session
let currentMode = null;

// ── Small helpers ───────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label || 'Operation'} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function safeSend(obj) {
  if (ws?.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

function log(...args) {
  console.log('[Bridge BG]', ...args);
}

// ── Tab state / operation queue ────────────────────────────────

function getTabState(tabId) {
  if (!tabStates.has(tabId)) {
    tabStates.set(tabId, { queue: Promise.resolve(), gen: 0, running: 0 });
  }
  return tabStates.get(tabId);
}

async function runOnTab(tabId, task, { timeoutMs = 30_000, kind = 'operation' } = {}) {
  const state = getTabState(tabId);
  const gen = state.gen;
  const run = async () => {
    if (state.gen !== gen) throw new Error('Operation cancelled by a tab refresh.');
    state.running++;
    try {
      return await withTimeout(Promise.resolve().then(task), timeoutMs, kind);
    } finally {
      state.running--;
    }
  };
  const next = state.queue.then(run, run);
  state.queue = next.then(() => {}, () => {});
  return next;
}

function isTabIdle(tabId) {
  const state = tabStates.get(tabId);
  if (state && (state.running > 0)) return false;
  for (const entry of inflight.values()) {
    if (entry.tabId === tabId) return false;
  }
  return true;
}

// Reject every queued/active operation for a tab and invalidate the queue.
function abortTab(tabId, reason) {
  const state = getTabState(tabId);
  state.gen++;
  state.queue = Promise.resolve();
  for (const [requestId, entry] of [...inflight]) {
    if (entry.tabId !== tabId) continue;
    inflight.delete(requestId);
    try { entry.reject(new Error(reason)); } catch {}
  }
  persistSoon();
}

// ── Persistence (survives service-worker suspension) ───────────

let persistTimer = null;
function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistState();
  }, 500);
}

async function persistState() {
  try {
    await chrome.storage.session.set({
      sessionTabs: [...sessionTabs].map(([sid, info]) => ({ sid, ...info })),
      ownedTabs: [...ownedTabs],
      tabMeta: [...tabMeta].map(([id, meta]) => ({ id, ...meta })),
      focusedTabId,
    });
  } catch {}
}

async function restoreState() {
  try {
    const data = await chrome.storage.session.get(['sessionTabs', 'ownedTabs', 'tabMeta', 'focusedTabId']);
    const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    const live = new Set(tabs.map((t) => t.id));

    for (const id of data.ownedTabs || []) if (live.has(id)) ownedTabs.add(id);
    for (const meta of data.tabMeta || []) {
      if (live.has(meta.id)) tabMeta.set(meta.id, { createdAt: meta.createdAt || Date.now() });
    }
    for (const s of data.sessionTabs || []) {
      if (live.has(s.tabId)) sessionTabs.set(s.sid, { tabId: s.tabId, lastSeen: s.lastSeen || Date.now() });
    }
    focusedTabId = live.has(data.focusedTabId) ? data.focusedTabId : null;

    for (const tab of tabs) {
      geminiTabIds.add(tab.id);
      if (!tabMeta.has(tab.id)) tabMeta.set(tab.id, { createdAt: Date.now() });
    }
    if (!focusedTabId && geminiTabIds.size > 0) {
      focusedTabId = geminiTabIds.values().next().value;
    }
    releaseStaleSessions();
    log(`Restored ${geminiTabIds.size} Gemini tab(s), ${sessionTabs.size} session(s)`);
  } catch (e) {
    log('restoreState failed:', e.message);
  }
}

// ── Tab tracking ───────────────────────────────────────────────

function trackTab(tabId, url) {
  const isGemini = url && url.startsWith('https://gemini.google.com');
  const had = geminiTabIds.has(tabId);
  if (isGemini && !had) {
    geminiTabIds.add(tabId);
    if (!tabMeta.has(tabId)) tabMeta.set(tabId, { createdAt: Date.now() });
    if (focusedTabId === null) focusedTabId = tabId;
    persistSoon();
  } else if (!isGemini && had) {
    geminiTabIds.delete(tabId);
    if (focusedTabId === tabId) {
      focusedTabId = geminiTabIds.values().next().value || null;
    }
    persistSoon();
  }
}

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.url) trackTab(tab.id, tab.url);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab.url;
  if (url) trackTab(tabId, url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  geminiTabIds.delete(tabId);
  ownedTabs.delete(tabId);
  tabMeta.delete(tabId);
  tabStates.delete(tabId);
  if (focusedTabId === tabId) {
    focusedTabId = geminiTabIds.values().next().value || null;
  }
  for (const [sid, info] of sessionTabs) {
    if (info.tabId === tabId) sessionTabs.delete(sid);
  }
  for (const [requestId, entry] of [...inflight]) {
    if (entry.tabId === tabId) {
      inflight.delete(requestId);
      try { entry.reject(new Error('Gemini tab was closed.')); } catch {}
    }
  }
  persistSoon();
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (geminiTabIds.has(tabId)) {
    focusedTabId = tabId;
    persistSoon();
  }
});

function releaseStaleSessions() {
  const now = Date.now();
  for (const [sid, info] of sessionTabs) {
    if (now - info.lastSeen > SESSION_IDLE_MS) sessionTabs.delete(sid);
  }
}

// ── Content-script readiness ───────────────────────────────────

async function pingTab(tabId, timeoutMs = 1500) {
  try {
    const res = await withTimeout(
      chrome.tabs.sendMessage(tabId, { action: 'ping' }), timeoutMs, 'ping');
    return res?.ok ? res : null;
  } catch {
    return null;
  }
}

async function ensureContentScript(tabId, injectIfMissing = true) {
  const existing = await pingTab(tabId);
  if (existing) return existing;
  if (!injectIfMissing) return null;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (e) {
    log(`executeScript failed for tab ${tabId}: ${e.message}`);
    return null;
  }
  await sleep(300);
  return await pingTab(tabId);
}

async function waitForTabReady(tabId, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.status === 'complete') {
      const ping = await ensureContentScript(tabId);
      if (ping) {
        const ready = await withTimeout(
          chrome.tabs.sendMessage(tabId, { action: 'waitForGeminiReady', timeoutMs: 12_000 }),
          14_000, 'Gemini ready check'
        ).catch(() => null);
        if (ready?.ok) return true;
      }
    }
    await sleep(300);
  }
  return false;
}

async function probeTabMode(tabId, timeoutMs = 2500) {
  return await withTimeout(
    sendToGeminiTab(tabId, { action: 'getMode' }), timeoutMs, 'getMode'
  ).catch(() => null);
}

function tabLooksReady(mode) {
  return !!mode?.ok && !!mode.model && mode.model !== 'unknown';
}

async function sendToGeminiTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    const text = String(e?.message || e);
    if (!/Receiving end does not exist|Could not establish connection|message port closed/i.test(text)) {
      throw e;
    }
    const injected = await ensureContentScript(tabId, true);
    if (!injected) throw new Error('Gemini content script is not responding. Reload the tab.');
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

async function waitForChatReady(tabId, timeoutMs = 20_000) {
  const ready = await withTimeout(
    sendToGeminiTab(tabId, { action: 'waitForGeminiReady', timeoutMs }),
    timeoutMs + 2000, 'Gemini render'
  ).catch(() => null);
  return !!ready?.ok;
}

// ── Session → tab mapping ──────────────────────────────────────

function sessionTabId(sessionId) {
  const info = sessionId ? sessionTabs.get(sessionId) : null;
  return info && geminiTabIds.has(info.tabId) ? info.tabId : null;
}

async function createGeminiTab() {
  // Keep the pool bounded: close the oldest idle tab the bridge created.
  if (geminiTabIds.size >= MAX_TABS) {
    const claimed = new Set([...sessionTabs.values()].map((v) => v.tabId));
    const candidates = [...ownedTabs]
      .filter((id) => geminiTabIds.has(id) && !claimed.has(id) && isTabIdle(id))
      .sort((a, b) => (tabMeta.get(a)?.createdAt || 0) - (tabMeta.get(b)?.createdAt || 0));
    if (candidates.length > 0) {
      const victim = candidates[0];
      await chrome.tabs.remove(victim).catch(() => {});
      geminiTabIds.delete(victim);
      ownedTabs.delete(victim);
      tabMeta.delete(victim);
    }
  }

  const tab = await chrome.tabs.create({ url: 'https://gemini.google.com/app', active: true });
  geminiTabIds.add(tab.id);
  ownedTabs.add(tab.id);
  tabMeta.set(tab.id, { createdAt: Date.now() });
  if (focusedTabId === null) focusedTabId = tab.id;
  persistSoon();
  return tab.id;
}

function idleTabCandidates() {
  const claimed = new Set([...sessionTabs.values()].map((v) => v.tabId));
  const ordered = [];
  if (focusedTabId) ordered.push(focusedTabId);
  for (const id of geminiTabIds) ordered.push(id);
  return [...new Set(ordered)].filter((id) =>
    geminiTabIds.has(id) && !claimed.has(id) && !pendingClaims.has(id) && isTabIdle(id));
}

async function conversationState(tabId) {
  return await withTimeout(
    sendToGeminiTab(tabId, { action: 'getConversationState' }), 3000, 'conversation state'
  ).catch(() => null);
}

async function prepareComposer(tabId) {
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  const tab = await chrome.tabs.get(tabId);
  const atApp = /^https:\/\/gemini\.google\.com\/app\/?$/.test(tab.url || '');
  const mode = await probeTabMode(tabId);
  const state = await conversationState(tabId);

  // A URL of /app is not enough: a restored SPA state can keep an old
  // conversation visible under the same URL. Require a rendered composer and
  // zero user turns.
  const fresh = atApp && tabLooksReady(mode) && state?.ok === true && state.users === 0;
  if (fresh) {
    return { ok: true, navigated: false, text: 'Fresh composer ready.' };
  }

  // A real navigation/reload is slower than clicking New chat but does not
  // race Gemini's SPA transition. A reloaded /app always renders a blank chat.
  if (!atApp) {
    log(`Navigating tab ${tabId} to a fresh chat`);
    await chrome.tabs.update(tabId, { url: 'https://gemini.google.com/app' });
  } else {
    log(`Reloading tab ${tabId} for a fresh chat`);
    await chrome.tabs.reload(tabId);
  }
  if (!(await waitForTabReady(tabId, 75_000))) {
    throw new Error('Gemini composer did not render after starting a new chat.');
  }

  const after = await conversationState(tabId);
  if (after?.ok === true && after.users > 0) {
    log('Conversation survived the reload; using New chat');
    await withTimeout(
      sendToGeminiTab(tabId, { action: 'newChat' }), NEW_CHAT_TIMEOUT_MS, 'newChat'
    ).catch((e) => log(`newChat after reload failed: ${e.message}`));
    if (!(await waitForChatReady(tabId))) {
      throw new Error('Gemini composer did not render a new chat after reload.');
    }
  }
  return { ok: true, navigated: true, text: 'Started a new Gemini chat for this session.' };
}

async function claimTab(tabId, sessionId, { isNew = false } = {}) {
  if (pendingClaims.has(tabId)) {
    throw new Error('Gemini tab is already being claimed by another session.');
  }
  pendingClaims.add(tabId);
  try {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    // A reused tab gets a short grace period, then one normal reload. This is
    // what repairs a tab left half-rendered by an earlier crash or slow load.
    let ready = await waitForTabReady(tabId, isNew ? 75_000 : 12_000);
    if (!ready && !isNew) {
      log(`Tab ${tabId} is not ready; reloading once`);
      await chrome.tabs.reload(tabId);
      ready = await waitForTabReady(tabId, 75_000);
    }
    if (!ready) {
      if (ownedTabs.has(tabId)) {
        await chrome.tabs.remove(tabId).catch(() => {});
        geminiTabIds.delete(tabId);
        ownedTabs.delete(tabId);
        tabMeta.delete(tabId);
      }
      throw new Error('Gemini tab did not become ready (partial UI, login page, or network error).');
    }

    await prepareComposer(tabId);

    // Enforce High thinking for every newly claimed chat. setMode is a no-op in
    // the content script when High is already selected.
    const mode = await probeTabMode(tabId);
    if (mode && mode.thinkingLevel !== 'high') {
      await withTimeout(
        sendToGeminiTab(tabId, { action: 'setMode', model: '', thinking: 'high' }),
        MODE_TIMEOUT_MS, 'setMode'
      ).catch((e) => log(`High-thinking setup failed: ${e.message}`));
    }

    sessionTabs.set(sessionId, { tabId, lastSeen: Date.now() });
    persistSoon();
    log(`Session ${sessionId.slice(0, 20)}… -> tab ${tabId}`);
    return tabId;
  } finally {
    pendingClaims.delete(tabId);
  }
}

async function ensureSessionTab(sessionId) {
  releaseStaleSessions();

  const mapped = sessionTabId(sessionId);
  if (mapped) {
    const info = sessionTabs.get(sessionId);
    if (info) info.lastSeen = Date.now();
    persistSoon();
    return mapped;
  }

  const candidates = idleTabCandidates();

  // Prefer a tab that is already fully rendered.
  for (const tabId of candidates) {
    const mode = await probeTabMode(tabId);
    if (tabLooksReady(mode)) {
      return await claimTab(tabId, sessionId);
    }
  }

  // Repair the focused/first candidate, then fall back to a fresh tab.
  if (candidates.length > 0) {
    try {
      return await claimTab(candidates[0], sessionId);
    } catch (e) {
      log(`Repairing tab ${candidates[0]} failed: ${e.message}`);
    }
  }

  const newTab = await createGeminiTab();
  return await claimTab(newTab, sessionId, { isNew: true });
}

async function resolveTab(sessionId) {
  const mapped = sessionTabId(sessionId);
  if (mapped) return mapped;
  if (focusedTabId && geminiTabIds.has(focusedTabId)) return focusedTabId;
  return [...geminiTabIds][0] || null;
}

// ── Prompt execution ───────────────────────────────────────────

function sendPromptMessage(tabId, data) {
  return new Promise((resolve, reject) => {
    inflight.set(data.requestId, { tabId, resolve, reject });
    sendToGeminiTab(tabId, {
      action: 'inject',
      prompt: data.prompt,
      requestId: data.requestId,
      files: data.files || [],
    }).catch((e) => {
      const entry = inflight.get(data.requestId);
      if (entry) {
        inflight.delete(data.requestId);
        reject(e);
      }
    });
  });
}

async function askOnTab(tabId, data) {
  const requestId = data.requestId;
  try {
    // Gemini ignores Send in a hidden/background tab.
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    let result = await runOnTab(
      tabId, () => sendPromptMessage(tabId, data),
      { timeoutMs: ASK_TIMEOUT_MS, kind: 'prompt' }
    );

    // A navigation or a slow Angular render can leave the first prompt in the
    // composer without submitting it. Reload once and resend; this is safe
    // because the content script already reported that nothing was sent.
    if (result?.ok === false && /did not submit|never enabled the Send button/i.test(result.text || '')) {
      log(`Prompt not submitted; reloading tab ${tabId} and retrying once`);
      await chrome.tabs.reload(tabId);
      if (await waitForTabReady(tabId, 75_000)) {
        inflight.delete(requestId);
        result = await runOnTab(
          tabId, () => sendPromptMessage(tabId, data),
          { timeoutMs: ASK_TIMEOUT_MS, kind: 'prompt retry' }
        );
      }
    }
    return result;
  } finally {
    inflight.delete(requestId);
  }
}

// ── Refresh / recovery ─────────────────────────────────────────

async function refreshSessionTab(sessionId, model, thinking, reloadPage) {
  let tabId = await resolveTab(sessionId);
  let created = false;
  if (!tabId) {
    tabId = await createGeminiTab();
    created = true;
    if (!(await waitForTabReady(tabId, 75_000))) {
      throw new Error('No usable Gemini tab and a new one did not become ready.');
    }
  }

  // Kill a stuck prompt before touching the page. Its caller gets an error
  // immediately instead of waiting for the full generation timeout.
  const wasBusy = !isTabIdle(tabId);
  abortTab(tabId, 'Gemini tab was refreshed, which cancelled the in-flight prompt.');
  if (wasBusy) {
    await withTimeout(
      chrome.tabs.sendMessage(tabId, { action: 'cancel' }).catch(() => null), 1500, 'cancel'
    ).catch(() => {});
  }

  const modeBefore = await probeTabMode(tabId);
  let reloaded = false;
  // A tab that was busy has a prompt still running in the page and an
  // activeRequest guard that would reject the next prompt. A tab whose model
  // selector is missing is only half-rendered. Reload both.
  if (reloadPage || wasBusy || !tabLooksReady(modeBefore)) {
    await chrome.tabs.reload(tabId);
    reloaded = true;
    if (!(await waitForTabReady(tabId, 75_000))) {
      // The old tab is unusable. Replace it instead of leaving a broken tab.
      if (ownedTabs.has(tabId)) {
        await chrome.tabs.remove(tabId).catch(() => {});
        geminiTabIds.delete(tabId);
        ownedTabs.delete(tabId);
        tabMeta.delete(tabId);
      }
      tabId = await createGeminiTab();
      created = true;
      if (!(await waitForTabReady(tabId, 75_000))) {
        throw new Error('Gemini tab did not become ready after reload, even on a fresh tab.');
      }
    }
  }

  let newChat;
  try {
    newChat = await prepareComposer(tabId);
  } catch (e) {
    // One more reload, then a fresh tab if navigation still fails.
    await chrome.tabs.reload(tabId);
    if (!(await waitForTabReady(tabId, 75_000))) {
      if (ownedTabs.has(tabId)) {
        await chrome.tabs.remove(tabId).catch(() => {});
        geminiTabIds.delete(tabId);
        ownedTabs.delete(tabId);
        tabMeta.delete(tabId);
      }
      tabId = await createGeminiTab();
      created = true;
      if (!(await waitForTabReady(tabId, 75_000))) {
        throw new Error(`Gemini tab did not become ready after refresh: ${e.message}`);
      }
    }
    newChat = await prepareComposer(tabId);
  }

  let modeResult = null;
  if (model || thinking !== undefined) {
    modeResult = await withTimeout(
      sendToGeminiTab(tabId, { action: 'setMode', model, thinking }), MODE_TIMEOUT_MS, 'setMode');
  }

  sessionTabs.set(sessionId, { tabId, lastSeen: Date.now() });
  persistSoon();
  return {
    ok: (!modeResult || modeResult.ok !== false),
    tabId,
    reloaded,
    created,
    newChat: newChat?.text || '',
    modeResult,
    text: `Refreshed Gemini chat (tab ${tabId}${reloaded ? ', page reloaded' : ''}).`
      + (newChat?.text ? ` ${newChat.text}` : '')
      + (modeResult?.text ? ` ${modeResult.text}` : ''),
    mode: modeResult?.mode || newChat?.mode || null,
  };
}

async function buildStatus(sessionId) {
  const sessions = [];
  for (const [sid, info] of sessionTabs) {
    const tab = await chrome.tabs.get(info.tabId).catch(() => null);
    if (!tab) { sessionTabs.delete(sid); continue; }
    sessions.push({
      sessionId: sid,
      tabId: info.tabId,
      title: tab.title,
      url: tab.url,
      lastSeen: info.lastSeen,
      busy: !isTabIdle(info.tabId),
    });
  }

  const tabs = [];
  for (const id of geminiTabIds) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) continue;
    tabs.push({ tabId: id, url: tab.url, title: tab.title, status: tab.status });
  }

  const tabId = sessionTabId(sessionId) || focusedTabId || [...geminiTabIds][0] || null;
  let mode = null;
  let busy = false;
  if (tabId) {
    busy = !isTabIdle(tabId);
    mode = await withTimeout(
      sendToGeminiTab(tabId, { action: 'getMode' }).catch(() => null), 2500, 'getMode'
    ).catch(() => null);
  }

  return {
    extensionVersion: EXTENSION_VERSION,
    extensionConnected: true,
    focusedTabId,
    focusedTabUrl: tabs.find((t) => t.tabId === focusedTabId)?.url || null,
    geminiTabCount: geminiTabIds.size,
    activeMode: currentMode,
    sessionTabId: sessionTabId(sessionId),
    sessionTabUrl: tabs.find((t) => t.tabId === sessionTabId(sessionId))?.url || null,
    mode: mode || null,
    busy,
    tabs,
    sessions,
  };
}

// ── WebSocket connection ───────────────────────────────────────

function scheduleReconnect() {
  stopKeepalive();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectDelay = Math.min(Math.round(reconnectDelay * 1.5), 10_000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectDelay);
  log(`Reconnect scheduled in ${reconnectDelay}ms`);
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

  ws = new WebSocket(BRIDGE_URL);

  ws.onopen = () => {
    log('WebSocket connected');
    reconnectDelay = 3000;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    ws.send(JSON.stringify({ action: 'identify', role: 'extension', version: EXTENSION_VERSION }));
    startKeepalive();
  };

  ws.onmessage = async (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }

    if (data.action === 'setMode') {
      try {
        const tabId = await ensureSessionTab(data.sessionId);
        const result = await runOnTab(tabId, () =>
          sendToGeminiTab(tabId, { action: 'setMode', model: data.model, thinking: data.thinking }),
        { timeoutMs: MODE_TIMEOUT_MS, kind: 'setMode' });
        if (result?.mode) currentMode = result.mode;
        safeSend({ requestId: data.requestId, ok: result?.ok !== false, ...result, text: result?.text || '' });
      } catch (e) {
        safeSend({ requestId: data.requestId, ok: false, text: `Error setting model: ${e.message}` });
      }
      return;
    }

    if (data.action === 'refreshChat') {
      try {
        const result = await refreshSessionTab(data.sessionId, data.model, data.thinking, data.reloadPage);
        if (result.mode) currentMode = result.mode;
        safeSend({ requestId: data.requestId, ...result });
      } catch (e) {
        safeSend({ requestId: data.requestId, ok: false, text: `Error refreshing chat: ${e.message}` });
      }
      return;
    }

    if (data.action === 'newChat') {
      try {
        const tabId = await ensureSessionTab(data.sessionId);
        const result = await prepareComposer(tabId);
        const mode = await probeTabMode(tabId);
        safeSend({
          requestId: data.requestId,
          ok: true,
          text: result.text,
          navigated: result.navigated,
          mode: mode || null,
        });
      } catch (e) {
        safeSend({ requestId: data.requestId, ok: false, text: `Error: ${e.message}` });
      }
      return;
    }

    if (data.action === 'status') {
      try {
        const status = await buildStatus(data.sessionId);
        safeSend({ requestId: data.requestId, ok: true, text: JSON.stringify(status) });
      } catch (e) {
        safeSend({ requestId: data.requestId, ok: false, text: `Error: ${e.message}` });
      }
      return;
    }

    if (data.action === 'sessionEnd') {
      if (data.sessionId) sessionTabs.delete(data.sessionId);
      persistSoon();
      return;
    }

    if (data.action === 'abort') {
      const tabId = await resolveTab(data.sessionId);
      if (tabId) abortTab(tabId, data.reason || 'Prompt was aborted by the client.');
      safeSend({ requestId: data.requestId, ok: true, text: 'Aborted.' });
      return;
    }

    if (data.action === 'ask') {
      try {
        const tabId = await ensureSessionTab(data.sessionId);
        const result = await askOnTab(tabId, data);
        if (result?.mode) currentMode = result.mode;
        safeSend({ ...result, requestId: data.requestId, tabId });
      } catch (e) {
        log('ask failed:', e.message);
        safeSend({ requestId: data.requestId, ok: false, text: `Error: ${e.message}` });
      }
    }
  };

  ws.onclose = () => {
    log('WebSocket disconnected');
    ws = null;
    scheduleReconnect();
  };

  ws.onerror = () => {
    console.warn('[Bridge BG] WebSocket error');
    try { ws?.close(); } catch {}
    scheduleReconnect();
  };
}

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ action: 'ping' })); } catch {}
    }
  }, 10_000);
}

function stopKeepalive() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

// ── Message handlers (content script + popup) ──────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'ping') {
    if (!ws || ws.readyState !== WebSocket.OPEN) connect();
    return;
  }

  if (message.action === 'response') {
    if (message.mode) currentMode = message.mode;
    const entry = inflight.get(message.requestId);
    if (!entry) {
      log(`Ignoring response for unknown/aborted request ${message.requestId}`);
      return;
    }
    inflight.delete(message.requestId);
    try { entry.resolve(message); } catch {}
    return;
  }

  if (message.action === 'setMode') {
    (async () => {
      try {
        const tabId = await resolveTab(null);
        if (!tabId) throw new Error('No Gemini tab open.');
        const res = await runOnTab(tabId, () =>
          sendToGeminiTab(tabId, { action: 'setMode', model: message.model, thinking: message.thinking }),
        { timeoutMs: MODE_TIMEOUT_MS, kind: 'setMode' });
        if (res?.mode) currentMode = res.mode;
        sendResponse(res || { ok: false, text: 'No response from Gemini tab.' });
      } catch (e) {
        sendResponse({ ok: false, text: e.message });
      }
    })();
    return true;
  }

  if (message.action === 'fetchAttachment') {
    fetch(message.url, { credentials: 'include' })
      .then(async (resp) => {
        if (!resp.ok) {
          sendResponse({ ok: false, status: resp.status });
          return;
        }
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        sendResponse({
          ok: true,
          status: resp.status,
          mimeType: resp.headers.get('content-type') || 'application/octet-stream',
          data: btoa(binary),
        });
      })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (message.action === 'getStatus') {
    if (!ws || ws.readyState !== WebSocket.OPEN) connect();
    buildStatus(message.sessionId || null)
      .then((status) => sendResponse({
        connected: !!(ws && ws.readyState === WebSocket.OPEN),
        ...status,
        mode: status.mode || currentMode,
      }))
      .catch((e) => sendResponse({ connected: false, error: e.message }));
    return true;
  }

  if (message.action === 'focusTab') {
    const tabId = message.tabId;
    if (geminiTabIds.has(tabId)) {
      focusedTabId = tabId;
      chrome.tabs.update(tabId, { active: true }).catch(() => {});
      persistSoon();
    }
    sendResponse({ success: true });
    return;
  }
});

// ── Scheduled maintenance ──────────────────────────────────────

async function cleanupTabs() {
  releaseStaleSessions();
  const claimed = new Set([...sessionTabs.values()].map((v) => v.tabId));
  const idleOwned = [...ownedTabs]
    .filter((id) => geminiTabIds.has(id) && !claimed.has(id) && isTabIdle(id))
    .sort((a, b) => (tabMeta.get(a)?.createdAt || 0) - (tabMeta.get(b)?.createdAt || 0));

  // Keep one warm tab for the next session; close the rest.
  while (idleOwned.length > 1) {
    const victim = idleOwned.shift();
    await chrome.tabs.remove(victim).catch(() => {});
    geminiTabIds.delete(victim);
    ownedTabs.delete(victim);
    tabMeta.delete(victim);
  }
  persistSoon();
}

chrome.alarms?.create('gemini-bridge-reconnect', { periodInMinutes: 1 });
chrome.alarms?.create('gemini-bridge-cleanup', { periodInMinutes: 5 });
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === 'gemini-bridge-reconnect') connect();
  if (alarm.name === 'gemini-bridge-cleanup') cleanupTabs().catch(() => {});
});
chrome.runtime.onStartup?.addListener(() => connect());
chrome.runtime.onInstalled?.addListener(() => connect());

// Restore state before connecting so the first request sees existing mappings.
(async () => {
  await restoreState();
  connect();
})();
