// Gemini Web Bridge background service worker.
//
// Responsibilities:
//  - keep one WebSocket to the local bridge,
//  - map each MCP session to one Gemini tab/chat,
//  - serialize work per tab, but allow recovery to abort a stuck operation,
//  - relay exactly one response per request id.
const agentInstance = globalThis.GEMINI_AGENT;
const BRIDGE_URL = agentInstance?.url || 'ws://127.0.0.1:8085';
const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const TARGET_ACCOUNT = agentInstance?.account || null;
const REQUIRED_TASK_MODEL = 'Carbon';
const CHAT_URL = TARGET_ACCOUNT
  ? 'https://gemini.google.com/app?authuser=' + encodeURIComponent(TARGET_ACCOUNT)
  : 'https://gemini.google.com/app';
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_TABS = 3;
const PROMPT_HEARTBEAT_MS = 15_000;
const PROMPT_POLL_MS = 3_000;
const PROMPT_MESSAGE_TIMEOUT_MS = 2_000;
const PROMPT_UNREACHABLE_MS = 15_000;
const PROMPT_STALLED_MS = 130_000;
const CONFIRMED_RECOVERY_MS = 5 * 60_000;
const ASK_RELAY_TIMEOUT_MS = 20_000;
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
const activeAsks = new Set();
const unsentAskResults = new Map();
const pendingClaims = new Set();    // tabs being prepared for a session
let currentMode = null;
let lastDispatchIssue = null;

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
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (error) {
      log(`WebSocket send failed for ${obj.requestId || obj.action}: ${error.message}`);
    }
  }
  return false;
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
      return timeoutMs === null ? await task() : await withTimeout(Promise.resolve().then(task), timeoutMs, kind);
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
  const isGemini = url && url.startsWith('https://gemini.google.com/');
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

function forgetTab(tabId) {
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
}
chrome.tabs.onRemoved.addListener(forgetTab);

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (geminiTabIds.has(tabId)) {
    focusedTabId = tabId;
    persistSoon();
  }
});

function releaseStaleSessions() {
  const now = Date.now();
  for (const [sid, info] of sessionTabs) {
    if (now - info.lastSeen > SESSION_IDLE_MS && isTabIdle(info.tabId)) sessionTabs.delete(sid);
  }
}

// ── Content-script readiness ───────────────────────────────────

async function pingTab(tabId, timeoutMs = 1500) {
  try {
    const res = await withTimeout(
      chrome.tabs.sendMessage(tabId, { action: 'ping' }), timeoutMs, 'ping');
    return res?.ok && res.version === EXTENSION_VERSION ? res : null;
  } catch {
    return null;
  }
}

async function ensureContentScript(tabId, injectIfMissing = true) {
  const existing = await pingTab(tabId);
  if (existing) return existing;
  if (!injectIfMissing) return null;
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }),
      5000, 'Inject Gemini content script');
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
    if (tab?.status === 'complete' && tab.url?.startsWith('https://gemini.google.com/')) {
      const ping = await ensureContentScript(tabId);
      if (ping) {
        const ready = await withTimeout(
          chrome.tabs.sendMessage(tabId, { action: 'waitForGeminiReady', timeoutMs: 12_000,
            expected: agentInstance ? TARGET_ACCOUNT : undefined }),
          14_000, 'Gemini ready check'
        ).catch(() => null);
        if (ready?.ok) return true;
        if (agentInstance && ready?.code === 'login_required') {
          await ensureDispatchAccount(tabId);
          return true;
        }
        if (agentInstance && ready?.code === 'service_unavailable')
          throw Object.assign(Error(ready.text),{code:ready.code});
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

async function ensureTaskOnly(tabId, timeoutMs = 10_000) {
  const ready = await withTimeout(
    sendToGeminiTab(tabId, {
      action: 'waitForGeminiReady',
      timeoutMs: Math.max(2000, timeoutMs - 2000),
      expected: agentInstance ? TARGET_ACCOUNT : undefined,
    }),
    timeoutMs,
    'Gemini Task mode',
  ).catch(() => null);
  if (!ready?.ok || ready.taskMode !== true || ready.requiredModel !== REQUIRED_TASK_MODEL) {
    throw new Error(ready?.text || 'Gemini Task mode with Carbon is unavailable. Nothing sent.');
  }
  return ready;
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
      .filter((id) => geminiTabIds.has(id) && !claimed.has(id) && !pendingClaims.has(id) && isTabIdle(id))
      .sort((a, b) => (tabMeta.get(a)?.createdAt || 0) - (tabMeta.get(b)?.createdAt || 0));
    if (candidates.length > 0) {
      const victim = candidates[0];
      ownedTabs.delete(victim);
      await chrome.tabs.remove(victim).catch(() => {});
      geminiTabIds.delete(victim);
      tabMeta.delete(victim);
    }
  }

  const tab = agentInstance
    ? (await chrome.windows.create({url:CHAT_URL,focused:false})).tabs[0]
    : await chrome.tabs.create({ url: CHAT_URL, active: true });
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
    ownedTabs.has(id) && geminiTabIds.has(id) && !claimed.has(id) && !pendingClaims.has(id) && isTabIdle(id));
}

async function conversationState(tabId) {
  return await withTimeout(
    sendToGeminiTab(tabId, { action: 'getConversationState' }), 3000, 'conversation state'
  ).catch(() => null);
}

async function prepareComposer(tabId) {
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  const tab = await chrome.tabs.get(tabId);
  const atApp = /^\/(?:u\/\d+\/)?app\/?$/.test(new URL(tab.url).pathname) &&
    (await withTimeout(sendToGeminiTab(tabId,{ action:'checkAccount', expected:TARGET_ACCOUNT }),
      5000, 'Composer account check')).ok;
  const mode = await probeTabMode(tabId);
  const state = await conversationState(tabId);

  // A URL of /app is not enough: a restored SPA state can keep an old
  // conversation visible under the same URL. Require a rendered composer and
  // zero user turns.
  const fresh = atApp && tabLooksReady(mode) && state?.ok === true && state.users === 0;
  if (fresh) {
    await ensureTaskOnly(tabId);
    return { ok: true, navigated: false, text: 'Fresh Task composer ready.', taskMode: true };
  }

  // A real navigation/reload is slower than clicking New chat but does not
  // race Gemini's SPA transition. A reloaded /app always renders a blank chat.
  if (!atApp) {
    log(`Navigating tab ${tabId} to a fresh chat`);
    await chrome.tabs.update(tabId, { url: CHAT_URL });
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
  return { ok: true, navigated: true, text: 'Started a new Gemini Task session.', taskMode: true };
}

async function claimTab(tabId, sessionId) {
  if (pendingClaims.has(tabId)) {
    throw new Error('Gemini tab is already being claimed by another session.');
  }
  pendingClaims.add(tabId);
  try {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    // A tab gets a short grace period, then one normal reload. This is
    // what repairs a tab left half-rendered by an earlier crash or slow load.
    let ready = await waitForTabReady(tabId, 12_000);
    if (!ready) {
      const previous = await chrome.tabs.get(tabId);
      if (agentInstance && !/^\/(?:u\/\d+\/)?app(?:\/|$)/.test(new URL(previous.url).pathname))
        await chrome.tabs.update(tabId,{url:CHAT_URL});
      else await chrome.tabs.reload(tabId);
      ready = await waitForTabReady(tabId, 75_000);
    }
    if (!ready) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const detail = await withTimeout(sendToGeminiTab(tabId, { action: 'waitForGeminiReady', timeoutMs: 1 }),
        2000, 'readiness diagnostic').catch(error => ({ text: error.message }));
      if (ownedTabs.has(tabId)) {
        await chrome.tabs.remove(tabId).catch(() => {});
        geminiTabIds.delete(tabId);
        ownedTabs.delete(tabId);
        tabMeta.delete(tabId);
      }
      if (agentInstance && (tab?.url?.startsWith('https://accounts.google.com/') || detail?.code === 'login_required')) {
        throw Object.assign(Error('Sign in to the dedicated browser (windows-agent.mjs login).'),{code:'login_required'});
      }
      throw new Error(`Gemini tab did not become ready (path=${tab?.url ? new URL(tab.url).pathname : 'unknown'}, status=${tab?.status}). ${detail?.text || ''}`);
    }

    await prepareComposer(tabId);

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

  for (const id of idleTabCandidates()) {
    const candidate = await chrome.tabs.get(id).catch(() => null);
    if (!candidate) { forgetTab(id); continue; }
    // A previous /app request may have redirected here. Its notice describes
    // that navigation, so a new dispatch must check a fresh app page.
    if (agentInstance && candidate.url?.split(/[?#]/)[0] === 'https://gemini.google.com/') continue;
    if (!idleTabCandidates().includes(id)) continue;
    try {
      return await claimTab(id, sessionId);
    } catch (e) {
      if (e.code === 'login_required' || e.code === 'service_unavailable') throw e;
      log(`Repairing tab ${id} failed: ${e.message}`);
    }
  }

  const newTab = await createGeminiTab();
  return await claimTab(newTab, sessionId);
}

async function resolveTab(sessionId) {
  const mapped = sessionTabId(sessionId);
  if (mapped) return mapped;
  if (!sessionId && focusedTabId && geminiTabIds.has(focusedTabId)) return focusedTabId;
  return null;
}

// ── Prompt execution ───────────────────────────────────────────

function sendPromptMessage(tabId, data) {
  const { requestId } = data;
  const state = getTabState(tabId);
  let lastContact = Date.now();
  let lastObservation;
  let conversationUrl;
  let resultUnconfirmed = false;
  let lastHeartbeat = -Infinity;
  state.ask = { requestId, phase: 'dispatching', lastProgressAt: lastContact };
  let timer;
  const result = new Promise((resolve, reject) => {
    const entry = { tabId, reject, resolve: (reply, channel) => {
      inflight.delete(requestId);
      state.ask.phase = reply.ok ? 'completed' : 'failed';
      state.ask.lastProgressAt = Date.now();
      state.ask.channel = channel;
      state.ask.issue = reply.ok ? undefined : reply.text;
      // A confirmation can arrive before the first periodic status poll.
      if (reply.conversationUrl && ['action_approval_required', 'tool_approval_required'].includes(reply.code)) {
        safeSend({type:'progress', requestId, phase:reply.code, tabId, conversationUrl:reply.conversationUrl});
      }
      log(`${requestId} ${state.ask.phase} on tab ${tabId} via ${channel}`, state.ask.issue || '');
      resolve(reply);
    } };
    inflight.set(requestId, entry);

    function readStatus(status, channel) {
      if (inflight.get(requestId) !== entry) return;
      if (status?.requestId !== requestId || status.phase === 'unknown') {
        state.ask.issue = 'The page has no matching request state.';
        return;
      }
      lastContact = Date.now();
      if (status.result?.requestId === requestId) {
        entry.resolve(status.result, channel);
        return;
      }
      if (lastObservation !== undefined && !(status.observedAt >= lastObservation)) return;
      if (status.observedAt !== undefined) {
        lastObservation = status.observedAt;
        if (status.conversationUrl) conversationUrl = status.conversationUrl;
      }
      if (state.ask.phase !== status.phase) log(`${requestId} ${status.phase} on tab ${tabId}`);
      state.ask = { requestId, phase: status.phase, lastProgressAt: status.lastProgressAt, observedAt: status.observedAt, conversationUrl };
      if (status.observedAt !== undefined && lastContact - status.observedAt < PROMPT_STALLED_MS
        && lastContact - lastHeartbeat >= PROMPT_HEARTBEAT_MS) {
        if (safeSend({ type: 'progress', requestId, phase: status.phase, tabId, conversationUrl })) lastHeartbeat = lastContact;
      }
    }

    async function poll() {
      try {
        // A delayed reply can still carry the final result after this individual probe times out.
        const probe = chrome.tabs.sendMessage(tabId, { action: 'requestStatus', requestId })
          .then(status => readStatus(status, 'status pull'));
        await withTimeout(probe, lastObservation === undefined ? PROMPT_MESSAGE_TIMEOUT_MS : 10_000, 'Gemini request status');
      } catch (error) {
        if (inflight.get(requestId) === entry) state.ask.issue = error.message;
      }
      if (inflight.get(requestId) !== entry) return;
      const now = Date.now();
      if (lastObservation !== undefined && now - lastObservation >= CONFIRMED_RECOVERY_MS) {
        // Keep the original chat out of both the reuse and cleanup pools.
        ownedTabs.delete(tabId);
        persistSoon();
        resultUnconfirmed = true;
        reject(new Error(`Result unconfirmed: could not verify the submitted turn for 5 minutes. Check the original Gemini conversation before resubmitting: ${conversationUrl || 'tab ' + tabId}`));
      } else if (lastObservation !== undefined && (now - lastContact >= PROMPT_UNREACHABLE_MS || now - lastObservation >= PROMPT_STALLED_MS)) {
        if (state.ask.phase !== 'reconnecting') log(`${requestId} reconnecting to original tab ${tabId}`);
        state.ask.phase = 'reconnecting';
        timer = setTimeout(poll, PROMPT_POLL_MS);
      } else if (now - lastContact >= PROMPT_UNREACHABLE_MS) {
        const elapsed = Math.floor((now - lastContact) / 1000);
        reject(new Error(`Gemini request state was unreachable for ${elapsed}s. ${state.ask.issue || ''}`.trim()));
      } else if (now - (state.ask.observedAt ?? state.ask.lastProgressAt) >= PROMPT_STALLED_MS) {
        reject(new Error('The page stopped checking the current request. The web task may still be running.'));
      } else {
        timer = setTimeout(poll, PROMPT_POLL_MS);
      }
    }

    // A missing acknowledgement may follow a successful click. Recovery only reads this request's state.
    log(`${requestId} dispatching to tab ${tabId}`);
    const dispatch = chrome.tabs.sendMessage(tabId, {
      action: 'inject',
      expected: TARGET_ACCOUNT,
      prompt: data.prompt,
      bindingId: data.bindingId,
      requestId,
      files: data.files || [],
    });
    withTimeout(dispatch, PROMPT_MESSAGE_TIMEOUT_MS, 'Gemini prompt acknowledgement')
      .then((status) => readStatus(status, 'dispatch acknowledgement'))
      .catch((error) => {
        if (inflight.get(requestId) === entry) state.ask.issue = error.message;
        log(`${requestId} dispatch acknowledgement failed: ${error.message}`);
      });
    timer = setTimeout(poll, PROMPT_POLL_MS);
  });
  return result.catch((error) => {
    const phase = state.ask.phase;
    state.ask = { requestId, phase: resultUnconfirmed ? 'result_unconfirmed' : 'failed', lastProgressAt: Date.now(), conversationUrl, issue: error.message };
    if (!data.bindingId) void chrome.tabs.sendMessage(tabId, { action: 'cancel', requestId }).catch(() => {});
    throw Object.assign(new Error(`[${requestId}, ${phase}] ${error.message}`), {code:'submission_uncertain'});
  }).finally(() => {
    clearTimeout(timer);
    inflight.delete(requestId);
  });
}

async function ensureDispatchAccount(tabId) {
  const check = {action:'checkAccount', expected:TARGET_ACCOUNT};
  let account = await withTimeout(sendToGeminiTab(tabId, {...check, trySignIn:!!agentInstance}),
    5000, 'Gemini account check');
  if (account?.ok) return;
  if (account?.signInStarted) {
    // A cached Google session may redirect straight back. Never click on the Google account page.
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      await sleep(500);
      const tab = await chrome.tabs.get(tabId);
      if (tab.status !== 'complete' || !tab.url?.startsWith('https://gemini.google.com/')) continue;
      account = await withTimeout(chrome.tabs.sendMessage(tabId, check), 2000, 'Sign-in return').catch(() => null);
      if (account?.ok) {
        if (await waitForChatReady(tabId)) return;
        throw Error('Gemini composer did not render after sign-in.');
      }
      if (account && account.reason !== 'account_missing') break;
    }
  }
  throw Object.assign(Error('Target Google account check: ' + (account?.reason || 'page_unavailable') +
    '. Sign in with windows-agent.mjs login.'), {code:'login_required'});
}

async function askOnTab(tabId, data) {
  try {
    return await runOnTab(tabId, async () => {
      // Gemini ignores Send in a hidden/background tab.
      await withTimeout(chrome.tabs.update(tabId, { active: true }), 5_000, 'Activate Gemini tab').catch(() => {});
      await ensureDispatchAccount(tabId);
      if (data.bindingId) await chrome.storage.local.set({['dispatch:' + data.bindingId]: {
        requestId:data.requestId,tabId,instance:agentInstance?.instance,savedAt:Date.now()
      }});
      return sendPromptMessage(tabId, data);
    }, { timeoutMs: null, kind: `Gemini prompt ${data.requestId}` });
  } catch (error) {
    const entry = inflight.get(data.requestId);
    if (entry) {
      const phase = getTabState(tabId).ask.phase;
      entry.reject(error);
      throw new Error(`[${data.requestId}, ${phase}] ${error.message}`);
    }
    throw error;
  }
}

function relayAskResult(result) {
  const { requestId } = result;
  if (safeSend(result)) {
    log(`${requestId} result sent to the bridge`);
    return;
  }
  log(`${requestId} result waiting for WebSocket reconnect`);
  const timer = setTimeout(() => {
    unsentAskResults.delete(requestId);
    log(`${requestId} result relay failed after ${ASK_RELAY_TIMEOUT_MS / 1000}s`);
  }, ASK_RELAY_TIMEOUT_MS);
  unsentAskResults.set(requestId, { result, timer });
}

async function readSavedTurn({ bindingId, originalRequestId, sessionId }) {
  const key = 'turn:' + bindingId;
  const stored = await chrome.storage.local.get([key,'dispatch:' + bindingId,'intent:' + bindingId]);
  let record = stored[key];
  const dispatch = stored['dispatch:' + bindingId];
  if (!record && dispatch?.requestId === originalRequestId && stored['intent:' + bindingId]?.requestId === originalRequestId) {
    const tab = await chrome.tabs.get(dispatch.tabId).catch(() => null);
    if (!tab?.url?.match(/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[\w-]+(?:[?#]|$)/)) return {state:'unverified'};
    record = {requestId:originalRequestId,url:tab.url.split(/[?#]/)[0]};
  }
  if (!record || record.requestId !== originalRequestId) return {
    state: 'missing', active: activeAsks.has(originalRequestId),
    dispatchRecorded: !!dispatch, intentRecorded: !!stored['intent:' + bindingId],
  };
  const match = record.url.match(/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/([\w-]+)$/);
  if (!match) return { state: 'missing' };
  const conversationId = match[1];
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  const matches = tab => [tab.url, tab.pendingUrl].some(url => url?.split(/[?#]/)[0] === record.url);
  const previous = sessionTabs.get(sessionId);
  let tab = previous?.recoveryRequest === originalRequestId
    ? await chrome.tabs.get(previous.tabId).catch(() => null) : null;
  tab ||= tabs.find(t => t.id === previous?.tabId && matches(t)) || tabs.find(t => matches(t) && (!agentInstance || ownedTabs.has(t.id)));
  if (!tab) {
    const url = 'https://gemini.google.com/app/' + conversationId
      + (TARGET_ACCOUNT ? '?authuser=' + encodeURIComponent(TARGET_ACCOUNT) : '');
    tab = await chrome.tabs.create({ url, active: false });
    ownedTabs.add(tab.id);
  }
  sessionTabs.set(sessionId, { tabId: tab.id, lastSeen: Date.now(), recoveryRequest: originalRequestId });
  persistSoon();
  if (!tab.url?.startsWith('https://gemini.google.com/')) return { state: 'unverified', url: record.url };
  const reply = await withTimeout(sendToGeminiTab(tab.id, {
    action: 'readSavedTurn', bindingId, originalRequestId, conversationId, expected: TARGET_ACCOUNT,
  }), 5000, 'Read original Gemini turn').catch(() => null);
  return { state: reply?.state || 'unverified', reason:reply?.reason || (!reply ? 'content_unavailable' : undefined), text: reply?.text, url: record.url };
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
  modeResult = await withTimeout(
    sendToGeminiTab(tabId, { action: 'setMode', model: REQUIRED_TASK_MODEL }),
    MODE_TIMEOUT_MS, 'setMode');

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
    if (!tab) { forgetTab(id); continue; }
    tabs.push({ tabId: id, url: tab.url, title: tab.title, status: tab.status });
  }

  const tabId = sessionTabId(sessionId) || (agentInstance
    ? [...ownedTabs].reverse().find(id => geminiTabIds.has(id) && !pendingClaims.has(id))
    : focusedTabId || [...geminiTabIds][0]) || null;
  let mode = null;
  let accountStatus = 'not_checked';
  let busy = false;
  if (tabId) {
    busy = !isTabIdle(tabId);
    if (agentInstance) accountStatus = (await withTimeout(sendToGeminiTab(tabId,{action:'checkAccount',expected:TARGET_ACCOUNT}),2000,'account status').catch(()=>null))?.reason || 'page_unavailable';
    mode = await withTimeout(
      sendToGeminiTab(tabId, { action: 'getMode' }).catch(() => null), 2500, 'getMode'
    ).catch(() => null);
  }

  return {
    extensionVersion: EXTENSION_VERSION,
    extensionConnected: true,
    accountStatus,
    lastDispatchIssue,
    inFlight:activeAsks.size,
    instance: agentInstance?.instance || null,
    protocol: agentInstance?.protocol || null,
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
    asks: [...tabStates].filter(([, state]) => state.ask)
      .map(([tabId, state]) => ({ tabId, ...state.ask })),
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
    ws.send(JSON.stringify({ action: 'identify', role: 'extension', version: EXTENSION_VERSION, ...(agentInstance || {}) }));
    startKeepalive();
    for (const [requestId, { result, timer }] of unsentAskResults) {
      if (!safeSend(result)) continue;
      clearTimeout(timer);
      unsentAskResults.delete(requestId);
      log(`${requestId} result sent to the bridge after reconnect`);
    }
  };

  ws.onmessage = async (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }

    if (data.action === 'readTurn') {
      try {
        const snapshot = await readSavedTurn(data);
        safeSend({ requestId: data.requestId, ok: true, text: JSON.stringify(snapshot) });
      } catch (error) {
        safeSend({ requestId: data.requestId, ok: false, text: error.message });
      }
      return;
    }

    if (data.action === 'setMode') {
      try {
        const tabId = await ensureSessionTab(data.sessionId);
        const result = await runOnTab(tabId, () =>
          sendToGeminiTab(tabId, { action: 'setMode', model: REQUIRED_TASK_MODEL }),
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
      if (data.sessionId) {
        const tabId = sessionTabId(data.sessionId);
        if (tabId && !isTabIdle(tabId) && !agentInstance) abortTab(tabId, 'The calling session ended.');
        sessionTabs.delete(data.sessionId);
      }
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
      if (activeAsks.has(data.requestId) || unsentAskResults.has(data.requestId)) return;
      activeAsks.add(data.requestId);
      lastDispatchIssue = null;
      try {
        // Bound only preparation. A late tab cannot reach askOnTab after this deadline.
        const tabId = await withTimeout(ensureSessionTab(data.sessionId), 240_000, 'Prepare Gemini tab before submission');
        const result = await askOnTab(tabId, data);
        if (result?.mode) currentMode = result.mode;
        relayAskResult({ ...result, requestId: data.requestId, tabId });
      } catch (e) {
        lastDispatchIssue = {requestId:data.requestId,code:e.code || 'before_submit',at:Date.now()};
        log(`${data.requestId} ask failed:`, e.message);
        relayAskResult({ requestId: data.requestId, ok: false, code:e.code || 'before_submit', text: `Error: ${e.message}` });
      } finally {
        activeAsks.delete(data.requestId);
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
    const entry = inflight.get(message.requestId);
    if (!entry || sender.tab?.id !== entry.tabId) {
      sendResponse({ acknowledged: false });
      return;
    }
    const { action, ...result } = message;
    entry.resolve(result, 'content push');
    sendResponse({ acknowledged: true });
    return;
  }

  if (message.action === 'setMode') {
    (async () => {
      try {
        const tabId = await resolveTab(null);
        if (!tabId) throw new Error('No Gemini tab open.');
        const res = await runOnTab(tabId, () =>
          sendToGeminiTab(tabId, { action: 'setMode', model: REQUIRED_TASK_MODEL }),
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
  const checkpoints = await chrome.storage.local.get(null);
  const stale = Object.entries(checkpoints).filter(([key, turn]) =>
    key.startsWith('turn:') && Date.now() - turn.savedAt > 24 * 60 * 60_000);
  if (stale.length) await chrome.storage.local.remove(stale.map(([key]) => key));
  releaseStaleSessions();
  const claimed = new Set([...sessionTabs.values()].map((v) => v.tabId));
  const idleOwned = [...ownedTabs]
    .filter((id) => geminiTabIds.has(id) && !claimed.has(id) && !pendingClaims.has(id) && isTabIdle(id))
    .sort((a, b) => (tabMeta.get(a)?.createdAt || 0) - (tabMeta.get(b)?.createdAt || 0));

  // Keep one warm tab for the next session; close the rest.
  while (idleOwned.length > 1) {
    const victim = idleOwned.shift();
    if (!idleTabCandidates().includes(victim)) continue;
    ownedTabs.delete(victim);
    await chrome.tabs.remove(victim).catch(() => {});
    geminiTabIds.delete(victim);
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
