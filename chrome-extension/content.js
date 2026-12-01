// Gemini Web Bridge content script.
//
// Gemini's composer is a Quill editor. Assigning text through execCommand or
// setting innerText leaves Quill's internal model empty, so the Send button
// appears enabled but does nothing. A synthetic paste event goes through
// Quill's own clipboard pipeline and is therefore reliable.
const GEMINI_BRIDGE_VERSION = '1.4.0';

// Re-injection (extension reload, worker restart) must not stack listeners.
// Each injection bumps a generation; older listeners become no-ops.
(() => {
  const generation = (globalThis.__geminiBridgeGeneration || 0) + 1;
  globalThis.__geminiBridgeGeneration = generation;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (generation !== globalThis.__geminiBridgeGeneration) return;

    if (message.action === 'inject') {
      // Long-running: the final answer is sent through chrome.runtime so the
      // tab message channel is not held open for minutes.
      executeGeminiPrompt(message.prompt, message.requestId, message.files || []);
      return;
    }

    handleRequest(message)
      .then((result) => sendResponse(result))
      .catch((e) => sendResponse({ ok: false, text: `Error: ${e.message}` }));
    return true;
  });
})();

let activeRequest = null;

function replyToServer(payload) {
  try {
    const p = chrome.runtime.sendMessage({ action: 'response', ...payload });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

async function handleRequest(message) {
  if (message.action === 'ping') {
    return { ok: true, version: GEMINI_BRIDGE_VERSION, busy: !!activeRequest };
  }
  if (message.action === 'waitForGeminiReady') {
    return await waitForGeminiReady(message.timeoutMs || 30_000);
  }
  if (message.action === 'getMode') {
    return { ok: true, ...detectGeminiMode(), busy: !!activeRequest };
  }
  if (message.action === 'getConversationState') {
    return {
      ok: true,
      users: countUserQueries(),
      models: document.querySelectorAll('model-response').length,
      url: location.href,
    };
  }
  if (message.action === 'newChat') {
    return await startNewChat();
  }
  if (message.action === 'setMode') {
    return await setGeminiMode(message.model, message.thinking);
  }
  if (message.action === 'cancel') {
    if (activeRequest) activeRequest.cancelled = true;
    return { ok: true, text: 'Cancellation requested.' };
  }
  return { ok: false, text: `Unknown action: ${message.action}` };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function detectThinkingLevel(text) {
  const s = String(text || '').toLowerCase();
  if (/\bhigh\b|extra thorough|extended/.test(s)) return 'high';
  if (/\bmedium\b|balanced/.test(s)) return 'medium';
  if (/\blow\b|fast and efficient/.test(s)) return 'low';
  return null;
}

function detectGeminiMode() {
  try {
    const pill = document.querySelector('[data-test-id="logo-pill-label-container"]');
    if (!pill) return { model: 'unknown', thinkingLevel: null, extendedThinking: false };

    const primary = pill.querySelector('.picker-primary-text');
    const secondary = pill.querySelector('.picker-secondary-text');
    const primaryText = primary?.textContent?.trim() || '';
    const secondaryText = secondary?.textContent?.trim() || '';

    // The pill button's aria-label is the most stable source, e.g.
    // "Open mode picker, currently Hydrogen High".
    let labelText = '';
    const button = pill.closest('button');
    if (button) labelText = button.getAttribute('aria-label') || '';
    const fromLabel = labelText.match(/currently\s+(.+?)$/i)?.[1] || '';

    const model = primaryText || fromLabel || secondaryText || 'unknown';
    const thinkingLevel = detectThinkingLevel(
      `${secondaryText} ${fromLabel} ${primaryText}`
    );

    return {
      model,
      thinkingLevel,
      extendedThinking: thinkingLevel === 'high',
    };
  } catch {
    return { model: 'unknown', thinkingLevel: null, extendedThinking: false };
  }
}

// ── Model / thinking-mode selection ─────────────────────────────

function normalizeModelName(value) {
  return String(value || '').toLowerCase().replace(/[\s_]+/g, ' ').trim();
}

const MODEL_ALIASES = {
  auto: ['auto', 'adapts to your needs'],
  hydrogen: ['hydrogen', 'everyday help', 'everyday', '4 hydrogen', 'h4 hydrogen', 'pro', 'gemini pro'],
  neon: ['neon', 'deeper analysis', 'deeper', '4 neon'],
  carbon: ['carbon', 'code & complex work', 'code and complex work', 'code and complex', 'complex work', '4 carbon'],
};

function parseModelRequest(model) {
  const raw = String(model || '').trim();
  const lower = raw.toLowerCase();
  let level = null;
  if (/\bhigh\b/.test(lower)) level = 'high';
  else if (/\bmedium\b/.test(lower)) level = 'medium';
  else if (/\blow\b/.test(lower)) level = 'low';
  const name = raw.replace(/\b(high|medium|low)\b/gi, '').replace(/[\s_]+/g, ' ').trim();
  return { name: normalizeModelName(name), level };
}

function normalizeThinking(value) {
  if (typeof value === 'string') {
    const v = value.toLowerCase();
    if (['low', 'medium', 'high'].includes(v)) return v;
    if (v === 'true') return 'high';
    if (v === 'false') return 'low';
  }
  if (value === true) return 'high';
  if (value === false) return 'low';
  return 'high';
}

function effectiveModelName(model) {
  const n = normalizeModelName(model);
  if (Object.prototype.hasOwnProperty.call(MODEL_ALIASES, n)) return n;
  for (const [key, names] of Object.entries(MODEL_ALIASES)) {
    if (names.some((name) => n.includes(name) || name.includes(n))) return key;
  }
  return n;
}

function getModelButton() {
  const pill = document.querySelector('[data-test-id="logo-pill-label-container"]');
  if (pill) {
    const clickable = pill.closest('button, [role="button"]');
    if (clickable && isVisible(clickable)) return clickable;
    const parentButton = pill.parentElement?.closest('button, [role="button"]');
    if (parentButton && isVisible(parentButton)) return parentButton;
    if (isVisible(pill)) return pill;
  }
  return [...deepQueryAll('button, [role="button"]')].find((el) => {
    if (!isVisible(el)) return false;
    const hay = [el.getAttribute('aria-label'), el.getAttribute('title'),
      el.getAttribute('data-test-id'), el.innerText].join(' ').toLowerCase();
    return /model|switch model|change model|mode picker/.test(hay);
  }) || null;
}

function visibleButtonDescriptions() {
  return [...deepQueryAll('button, [role="button"], [data-test-id="logo-pill-label-container"]')]
    .filter(isVisible).slice(0, 25).map(describeElement);
}

function visibleMenus() {
  return [...deepQueryAll('gem-menu, [role="menu"], [role="listbox"], md-menu, mat-menu')]
    .filter(isVisible);
}

function menuItems() {
  const out = [];
  const seen = new Set();
  for (const menu of visibleMenus()) {
    for (const el of menu.querySelectorAll(
      'gem-menu-item, [role="menuitemradio"], [role="menuitem"], [role="option"], button[data-test-id*="model"]'
    )) {
      if (seen.has(el) || !isVisible(el)) continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

function modelMenuOpen() {
  return visibleMenus().some((menu) =>
    menu.matches('gem-menu, [role="menu"], [role="listbox"], md-menu, mat-menu'));
}

function optionText(el) {
  return normalizeModelName([el.innerText, el.getAttribute('aria-label'), el.textContent].join(' '));
}

function isLocked(el) {
  if (!el) return false;
  if (el.matches?.('[disabled],[aria-disabled="true"]')) return true;
  const label = String(el.getAttribute('aria-label') || '');
  const cls = String(el.className || '');
  return /lock|premium|upgrade/i.test(label) || /lock|premium/i.test(cls);
}

function isThinkingTrigger(el) {
  const text = (el?.innerText || el?.textContent || '').trim();
  return /^thinking level\b/i.test(text) && text.length < 40;
}

function findModelOption(options, target) {
  const names = MODEL_ALIASES[target] || [target];
  let best = null;
  let bestScore = 0;
  for (const el of options) {
    if (isLocked(el) || isThinkingTrigger(el)) continue;
    const text = optionText(el);
    let score = 0;
    for (const name of names) {
      if (text === name) score = Math.max(score, 100);
      else if (text.includes(name)) score = Math.max(score, 60 + name.length);
    }
    if (score > bestScore) { bestScore = score; best = el; }
  }
  return bestScore > 0 ? best : null;
}

function findThinkingLevelOption(options, level) {
  const re = new RegExp(`^${level}\\b`, 'i');
  return options.find((el) => !isLocked(el) && !isThinkingTrigger(el) && re.test(optionText(el))) || null;
}

async function openModelPicker() {
  let options = menuItems();
  if (options.length > 0 && modelMenuOpen()) return options;

  const button = getModelButton();
  if (!button) {
    throw new Error('Model picker button not found. Visible candidates: '
      + JSON.stringify(visibleButtonDescriptions()).slice(0, 1400));
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    button.click();
    for (let i = 0; i < 25; i++) {
      await sleep(80);
      options = menuItems();
      if (options.length > 0) return options;
    }
  }
  throw new Error('Model menu did not open. Visible candidates: '
    + JSON.stringify(visibleButtonDescriptions()).slice(0, 1400));
}

async function selectModelOption(target) {
  const options = await openModelPicker();
  const chosen = findModelOption(options, target);
  if (!chosen) {
    throw new Error(`Model "${target}" not found. Available options: `
      + JSON.stringify(options.map(optionText)).slice(0, 1400));
  }
  if (chosen.getAttribute('aria-checked') !== 'true') {
    chosen.click();
    await sleep(450);
  }
}

async function selectThinkingLevel(level) {
  let options = await openModelPicker();

  // Selecting a model usually closes the menu; make sure it is open and that
  // the thinking row is expanded before looking for Low/Medium/High.
  let trigger = options.find((el) => !isLocked(el) && isThinkingTrigger(el)) || null;
  if (!trigger) {
    const direct = findThinkingLevelOption(options, level);
    if (direct) {
      if (direct.getAttribute('aria-checked') !== 'true') direct.click();
      await sleep(350);
      return;
    }
    throw new Error(`Thinking level "${level}" not found. Available options: `
      + JSON.stringify(options.map(optionText)).slice(0, 1400));
  }

  if (trigger.getAttribute('aria-expanded') === 'false' || !findThinkingLevelOption(options, level)) {
    trigger.click();
    for (let i = 0; i < 15; i++) {
      await sleep(80);
      options = menuItems();
      if (findThinkingLevelOption(options, level)) break;
    }
  }

  const chosen = findThinkingLevelOption(options, level);
  if (!chosen) {
    throw new Error(`Thinking level "${level}" not found. Available options: `
      + JSON.stringify(options.map(optionText)).slice(0, 1400));
  }
  if (chosen.getAttribute('aria-checked') !== 'true') {
    chosen.click();
    await sleep(350);
  }
}

async function waitForMode(target, level, timeoutMs = 4000) {
  const started = Date.now();
  let mode = detectGeminiMode();
  while (Date.now() - started < timeoutMs) {
    const modelOk = !target
      || effectiveModelName(parseModelRequest(mode.model).name) === target
      || normalizeModelName(mode.model).includes(target);
    if (modelOk && (!level || mode.thinkingLevel === level)) return { mode, ok: true };
    await sleep(150);
    mode = detectGeminiMode();
  }
  return { mode, ok: false };
}

async function setGeminiMode(model, thinking) {
  const parsed = parseModelRequest(model);
  const target = parsed.name ? effectiveModelName(parsed.name) : '';
  const level = parsed.level || (thinking === undefined ? null : normalizeThinking(thinking));
  const before = detectGeminiMode();

  if (!target && !level) {
    return { ok: true, text: `Model unchanged (${before.model}, thinking ${before.thinkingLevel || 'unknown'}).`, mode: before, before };
  }

  const alreadyModel = !target
    || effectiveModelName(parseModelRequest(before.model).name) === target
    || normalizeModelName(before.model).includes(target);
  if (alreadyModel && (!level || before.thinkingLevel === level)) {
    const text = `Already ${before.model} with thinking level ${before.thinkingLevel || level}.`;
    console.log(`[Gemini Bridge] Mode unchanged: ${before.model}/${before.thinkingLevel}`);
    return { ok: true, text, mode: before, before };
  }

  try {
    if (target && !alreadyModel) {
      await selectModelOption(target);
      await sleep(250);
    }
    if (level && before.thinkingLevel !== level) {
      await selectThinkingLevel(level);
    }
  } catch (e) {
    console.error('[Gemini Bridge] Mode selection failed:', e.message);
    return {
      ok: false,
      text: `Error setting mode: ${e.message}`,
      mode: detectGeminiMode(),
      before,
    };
  }

  const verified = await waitForMode(target, level, 4000);
  const after = verified.mode;
  const modelMatches = !target
    || normalizeModelName(after.model).includes(target)
    || effectiveModelName(parseModelRequest(after.model).name) === target;
  const thinkingMatches = !level || after.thinkingLevel === level;
  const ok = modelMatches && thinkingMatches;
  const text = ok
    ? `Model set to ${after.model} with thinking level ${after.thinkingLevel || level}.`
    : `Requested "${model || before.model}" at thinking level ${level || before.thinkingLevel}; Gemini reports ${after.model} with thinking level ${after.thinkingLevel || 'unknown'}.`;

  console.log(`[Gemini Bridge] Mode: ${before.model}/${before.thinkingLevel} -> ${after.model}/${after.thinkingLevel}, ok=${ok}`);
  return { ok, text, mode: after, before };
}

// ── Page readiness ─────────────────────────────────────────────

async function waitForGeminiReady(timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const input = findInput();
    const pill = document.querySelector('[data-test-id="logo-pill-label-container"]');
    const newChat = findNewChatButton();
    if (input && pill && newChat) {
      return { ok: true, text: 'Gemini is ready', version: GEMINI_BRIDGE_VERSION };
    }
    await sleep(250);
  }
  return {
    ok: false,
    text: `Gemini did not finish loading (composer=${!!findInput()}, modelSelector=${!!document.querySelector('[data-test-id="logo-pill-label-container"]')}, newChat=${!!findNewChatButton()}).`,
  };
}

function findNewChatButton() {
  const selectors = [
    'a[aria-label="New chat"]',
    'button[aria-label*="New chat"]',
    '[data-test-id="new-chat-button"]',
    'a[aria-label*="New chat"]',
  ];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (isVisible(el)) return el;
    }
  }
  return [...deepQueryAll('button, [role="button"], a')].find((el) => {
    if (!isVisible(el)) return false;
    const hay = [el.getAttribute('aria-label'), el.getAttribute('title'),
      el.innerText, el.getAttribute('data-test-id')].join(' ').toLowerCase();
    return /new chat|new conversation|start new/.test(hay);
  }) || null;
}

async function startNewChat() {
  const beforeUsers = document.querySelectorAll('user-query').length;
  const button = findNewChatButton();
  if (!button) {
    throw new Error('New chat button not found. Visible candidates: '
      + JSON.stringify(visibleButtonDescriptions()).slice(0, 1400));
  }
  button.click();

  const started = Date.now();
  while (Date.now() - started < 12_000) {
    await sleep(200);
    const input = findInput();
    const pill = document.querySelector('[data-test-id="logo-pill-label-container"]');
    const users = document.querySelectorAll('user-query').length;
    if (input && pill && users === 0) {
      return { ok: true, text: 'Started a new Gemini chat for this session.', mode: detectGeminiMode() };
    }
    // A fresh composer with the old turn gone is enough even if the SPA still
    // shows a skeleton response for a moment.
    if (input && pill && users < beforeUsers && location.pathname === '/app') {
      return { ok: true, text: 'Started a new Gemini chat for this session.', mode: detectGeminiMode() };
    }
  }
  return { ok: true, text: 'Clicked New chat; waiting for a fresh composer.', mode: detectGeminiMode() };
}

// ── Prompt execution ───────────────────────────────────────────

async function executeGeminiPrompt(prompt, requestId, files) {
  if (activeRequest) {
    replyToServer({
      ok: false,
      text: `Error: this Gemini tab is already handling request ${activeRequest.requestId}. Wait for it to finish or call refresh_gemini_chat.`,
      requestId,
    });
    return;
  }
  activeRequest = { requestId, started: Date.now(), cancelled: false };
  try {
    const result = await doInject(prompt, requestId, files);
    replyToServer({ ...result, ok: true, requestId });
  } catch (e) {
    if (!activeRequest.cancelled) {
      console.error('[Gemini Bridge] Error:', e.message);
      replyToServer({
        ok: false,
        text: `Error: ${e.message}`,
        requestId,
        mode: detectGeminiMode(),
        elapsedMs: Date.now() - activeRequest.started,
      });
    }
  } finally {
    activeRequest = null;
  }
}

function throwIfCancelled() {
  if (activeRequest?.cancelled) throw new Error('Cancelled by refresh_gemini_chat.');
}

function countUserQueries() {
  return document.querySelectorAll('user-query').length;
}

function lastModelResponse() {
  const nodes = [...document.querySelectorAll('model-response')];
  return nodes.length ? nodes[nodes.length - 1] : null;
}

async function doInject(prompt, requestId, files) {
  const mode = detectGeminiMode();
  if (!mode.model || mode.model === 'unknown') {
    throw new Error(
      'Gemini is only partially loaded (the model selector is missing). '
      + 'Reload the tab or call refresh_gemini_chat before sending this prompt.'
    );
  }
  const highThinking = mode.thinkingLevel === 'high' || mode.extendedThinking;
  const responseTimeoutMs = highThinking ? 540_000 : 280_000;
  const t0 = Date.now();
  const mark = (label) => console.log(`[Gemini Bridge] ${label} +${Date.now() - t0}ms`);
  console.log(`[Gemini Bridge] Mode: ${mode.model}/${mode.thinkingLevel || 'unknown'}, timeout: ${responseTimeoutMs / 1000}s`);

  let inputEl = findInput();
  if (!inputEl) throw new Error('Gemini composer not found. Reload the tab or call refresh_gemini_chat.');

  const previousModel = lastNonEmptyModelResponse();
  const before = {
    user: lastUserQuery(),
    userText: userQueryText(lastUserQuery()),
    model: previousModel,
    modelText: previousModel ? extractResponseText(previousModel) : '',
    container: lastConversationContainer(),
    users: countUserQueries(),
  };

  // Always start from a clean Quill state. Chrome can restore a draft into the
  // DOM without updating Quill's/Angular's model, which makes Send a no-op.
  const quill = getQuill(inputEl);
  if (quill) {
    try {
      quill.focus();
      quill.setContents([]);
      quill.setSelection(0, 0);
    } catch {}
  }

  if (Array.isArray(files) && files.length > 0) {
    await attachFiles(files);
    mark('files attached');
    await waitForUploads(files.map((f) => f.name));
    mark('uploads ready');
    // Uploading can re-render the composer; never keep a stale element.
    inputEl = findInput();
    if (!inputEl) throw new Error('Gemini composer disappeared after attaching files.');
  }

  await pastePrompt(inputEl, prompt, { clear: false });
  await waitForComposerText(prompt, 3000);
  mark('prompt inserted');

  let sendBtn = await waitForSendButton(3000);
  if (!sendBtn) {
    // Quill occasionally misses a paste during a re-render. Retry once with a
    // fresh editor reference before giving up. Never clear after attaching
    // files: that would drop the attachment preview.
    inputEl = findInput();
    if (!inputEl) throw new Error('Gemini composer disappeared after inserting the prompt.');
    await pastePrompt(inputEl, prompt, { clear: files.length === 0 });
    await waitForComposerText(prompt, 3000);
    sendBtn = await waitForSendButton(3000);
    mark('prompt reinserted');
  }
  if (!sendBtn) {
    throw new Error(
      'Gemini showed the prompt but never enabled the Send button. '
      + 'The composer did not accept the text. Reload the tab or call refresh_gemini_chat.'
    );
  }

  const submitted = await submitPrompt(prompt, before, 9000, sendBtn);
  if (!submitted) {
    throw new Error(
      'Gemini did not submit the prompt after click + Enter fallback. '
      + 'The composer still contains the text. Reload the tab or call refresh_gemini_chat.'
    );
  }
  mark('prompt submitted');

  const responseEl = await waitForNewModelResponse(before, prompt, 75_000);
  mark('response container ready');

  const text = await waitForStableResponse(
    responseEl, responseTimeoutMs, mark, before.modelText, before.users > 0
  );
  if (!text) throw new Error('No response text extracted from Gemini.');
  mark('response received');

  const attachments = await extractAttachments(responseEl);

  return {
    text,
    mode: detectGeminiMode(),
    attachments,
    elapsedMs: Date.now() - t0,
    tabUrl: location.href,
  };
}

function findInput() {
  const selectors = [
    'rich-textarea [contenteditable="true"]',
    'rich-textarea [contenteditable]',
    '[contenteditable="true"]',
    'textarea',
  ];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (el.className && String(el.className).includes('ql-clipboard')) continue;
      if (el.offsetParent !== null) return el;
    }
  }
  return null;
}

function deepQueryAll(selector, root = document) {
  const results = [...root.querySelectorAll(selector)];
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot) results.push(...deepQueryAll(selector, el.shadowRoot));
  }
  return results;
}

function isVisible(el) {
  return !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
}

function describeElement(el) {
  return {
    tag: el.tagName,
    role: el.getAttribute('role'),
    aria: el.getAttribute('aria-label'),
    title: el.getAttribute('title'),
    testid: el.getAttribute('data-test-id'),
    text: (el.innerText || '').trim().slice(0, 100),
    cls: String(el.className || '').slice(0, 160),
  };
}

function composerText(el) {
  return (el?.innerText || el?.value || '').replace(/\s+/g, ' ').trim();
}

function selectEditorContents(el) {
  try {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  } catch {
    return false;
  }
}

function getQuill(el) {
  try {
    const host = el?.closest?.('rich-textarea') || document.querySelector('rich-textarea');
    return host?.__quill || null;
  } catch {
    return null;
  }
}

// Quill ignores execCommand/innerText for send purposes. Clearing through the
// Quill instance and pasting a ClipboardEvent goes through Quill's own input
// pipeline, which is what enables Gemini's Send button.
async function pastePrompt(el, prompt, { clear = true } = {}) {
  const quill = getQuill(el);

  if (quill) {
    try {
      quill.focus();
      if (clear) {
        quill.setContents([]);
        quill.setSelection(0, 0);
      }
    } catch {}
    const dt = new DataTransfer();
    dt.setData('text/plain', prompt);
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    const handled = !quill.root.dispatchEvent(event);
    if (handled) return;
    // Quill ignored the paste (rare); put the text in its model directly. The
    // caller will verify that Send actually appeared.
    try {
      quill.setText(prompt);
      quill.setSelection(Math.max(0, quill.getLength() - 1), 0);
    } catch {}
    return;
  }

  selectEditorContents(el);
  const dt = new DataTransfer();
  dt.setData('text/plain', prompt);
  const event = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  });
  const handled = !el.dispatchEvent(event);

  if (!handled) {
    // Last resort for layouts that do not expose a paste handler.
    el.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('insertText', false, prompt);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
  }
}

async function waitForComposerText(prompt, timeoutMs) {
  const needle = prompt.replace(/\s+/g, ' ').trim().slice(0, 40);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    throwIfCancelled();
    const el = findInput();
    if (el && composerText(el).includes(needle)) return true;
    await sleep(100);
  }
  return false;
}

function findSendButton() {
  const area = document.querySelector('input-container')
    || document.querySelector('input-area-v2')
    || document.querySelector('rich-textarea')?.closest("div[class*='container']")
    || document.body;

  // Gemini binds the submit handler to the gem-icon-button host, not to its
  // inner <button>. Clicking the inner button does nothing.
  const gemSelectors = [
    'gem-icon-button.send-button',
    'gem-icon-button[class*="send-button"]',
  ];
  for (const sel of gemSelectors) {
    for (const el of area.querySelectorAll(sel)) {
      if (!isVisible(el)) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      if (String(el.className || '').includes('disabled')) continue;
      return el;
    }
  }

  const inner = area.querySelector('button[aria-label="Send message"]');
  if (inner && isVisible(inner) && !inner.disabled) {
    return inner.closest('gem-icon-button') || inner;
  }
  // Never fall back to an arbitrary composer button: clicking "Open mode
  // picker" or "Upload & tools" by mistake corrupts the next steps.
  return null;
}

async function waitForSendButton(timeoutMs = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    throwIfCancelled();
    const btn = findSendButton();
    if (btn) return btn;
    await sleep(100);
  }
  return null;
}

function dispatchEnter(el) {
  const init = {
    key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
    bubbles: true, cancelable: true, composed: true,
  };
  for (const type of ['keydown', 'keypress', 'keyup']) {
    try { el.dispatchEvent(new KeyboardEvent(type, init)); } catch {}
  }
}

function lastUserQuery() {
  const nodes = [...document.querySelectorAll('user-query')];
  return nodes.length ? nodes[nodes.length - 1] : null;
}

function userQueryText(node) {
  return (node?.innerText || '').replace(/\s+/g, ' ').trim();
}

function userQueryContains(prompt, node = lastUserQuery()) {
  if (!node) return false;
  const text = userQueryText(node);
  const needle = prompt.replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!needle) return false;
  return text.includes(needle);
}

async function submissionObserved(prompt, before, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    throwIfCancelled();
    const el = findInput();
    const text = composerText(el);
    const stillHasPrompt = text.includes(prompt.replace(/\s+/g, ' ').trim().slice(0, 40));
    const last = lastUserQuery();
    const newTurn = last && (last !== before.user || userQueryText(last) !== before.userText);
    if (!stillHasPrompt && newTurn) {
      if (userQueryContains(prompt, last)) return true;
      // Long prompts can be collapsed in the UI; a new query plus a
      // generating indicator is still proof that this prompt was accepted.
      if (isGenerating()) return true;
    }
    await sleep(120);
  }
  return false;
}

async function submitPrompt(prompt, before, timeoutMs, sendBtn) {
  const started = Date.now();
  const send = sendBtn || findSendButton();
  if (send) {
    console.log('[Gemini Bridge] Clicking send button');
    send.click();
  } else {
    console.log('[Gemini Bridge] Send button missing before click');
  }
  if (await submissionObserved(prompt, before, Math.min(2500, timeoutMs))) return true;

  const el = findInput();
  if (el) {
    console.log('[Gemini Bridge] Trying Enter fallback');
    dispatchEnter(el);
  }
  if (await submissionObserved(prompt, before, Math.min(2500, timeoutMs))) return true;

  const send2 = findSendButton();
  if (send2) {
    console.log('[Gemini Bridge] Retrying send button');
    send2.click();
  }
  const remaining = Math.max(1000, timeoutMs - (Date.now() - started));
  return await submissionObserved(prompt, before, remaining);
}

function isGenerating(container) {
  const stop = [...document.querySelectorAll('button')].find((b) => {
    if (!isVisible(b)) return false;
    const label = (b.getAttribute('aria-label') || b.getAttribute('title') || '').toLowerCase();
    return /stop response|stop generating/.test(label);
  });
  if (stop) return true;
  if (container && [...container.querySelectorAll('[role="progressbar"]')].some(isVisible)) return true;
  const latest = lastModelResponse();
  if (latest && [...latest.querySelectorAll('[role="progressbar"]')].some(isVisible)) return true;
  return false;
}

function lastNonEmptyModelResponse() {
  const nodes = [...document.querySelectorAll('model-response')];
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (extractResponseText(nodes[i]).trim()) return nodes[i];
  }
  return nodes.length ? nodes[nodes.length - 1] : null;
}

function lastConversationContainer() {
  const nodes = [...document.querySelectorAll('conversation-container, .conversation-container')];
  return nodes.length ? nodes[nodes.length - 1] : null;
}

function responsesAfter(user) {
  const models = [...document.querySelectorAll('model-response')];
  if (!user) return models;
  return models.filter((m) => {
    try {
      return !!(user.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
    } catch {
      return false;
    }
  });
}

function containerMatchesPrompt(container, prompt) {
  if (!container) return false;
  const queries = [...container.querySelectorAll('user-query')];
  const query = queries.length ? queries[queries.length - 1] : null;
  return !!query && userQueryContains(prompt, query);
}

async function waitForNewModelResponse(before, prompt, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    throwIfCancelled();

    // The cleanest pairing: Gemini wraps a turn in a conversation container.
    // A new container for this turn cannot contain an old answer.
    const container = lastConversationContainer();
    if (container && container !== before.container
        && !(before.model && container.contains(before.model))
        && containerMatchesPrompt(container, prompt)) {
      const inside = container.querySelector('model-response');
      if (inside) return inside;
    }

    const user = lastUserQuery();
    const newTurn = !!user && (user !== before.user || userQueryText(user) !== before.userText);
    const after = responsesAfter(user);
    let candidate = after.length ? after[after.length - 1] : null;

    // Some layouts order the response before the query in the DOM. Use the
    // visual position as a second signal: the answer is below its query.
    if (user) {
      const userRect = user.getBoundingClientRect();
      const visual = [...document.querySelectorAll('model-response')].filter((m) => {
        const r = m.getBoundingClientRect();
        return r.height > 0 && r.top >= userRect.top - 5;
      });
      if (visual.length > 0) candidate = visual[visual.length - 1];
    }

    if (candidate && (newTurn || candidate !== before.model)) return candidate;

    await sleep(150);
  }

  const container = lastConversationContainer();
  if (container && container !== before.container
      && !(before.model && container.contains(before.model))
      && containerMatchesPrompt(container, prompt)) {
    const inside = container.querySelector('model-response');
    if (inside) return inside;
  }
  throw new Error('Gemini accepted the prompt but never created a response for it. The UI may have changed.');
}

function extractResponseText(container) {
  if (!container) return '';
  const md = container.querySelector(
    'model-response-content .markdown, message-content .markdown, .response-container .markdown, .markdown'
  );
  let text = md?.innerText?.trim() || '';
  if (!text) {
    const clone = container.cloneNode(true);
    clone.querySelectorAll('thinking-overlay, .thinking, [class*="thought"]').forEach((el) => el.remove());
    text = (clone.innerText || '').trim();
  }
  return text.replace(/^Gemini said\s*/i, '').trim();
}

async function waitForStableResponse(container, timeoutMs, mark, baselineText = '', requireProof = false) {
  const started = Date.now();
  let last = '';
  let stableSince = 0;
  let changedFromBaseline = false;
  let sawGenerating = false;
  const initial = extractResponseText(container);
  // A new turn can briefly render with the previous answer in place, and a
  // placeholder from an earlier turn can make the text baseline empty. In an
  // existing conversation, never accept non-empty initial text without a real
  // generation signal or a text change.
  const needsProof = !!initial && (initial === baselineText || requireProof);
  // A short settle window is enough now that pairing requires this prompt's
  // container and either a generation signal or a text change.
  const minWaitMs = 1000;

  while (Date.now() - started < timeoutMs) {
    throwIfCancelled();
    if (isGenerating(container)) sawGenerating = true;
    const current = extractResponseText(container);
    if (current) {
      if (current !== last) {
        last = current;
        stableSince = Date.now();
      }
      if (baselineText && current !== baselineText) changedFromBaseline = true;
      const proven = !needsProof || changedFromBaseline || sawGenerating
        || Date.now() - started >= 15_000;
      const settled = Date.now() - started >= minWaitMs;
      if (proven && settled && !isGenerating(container) && Date.now() - stableSince >= 1200) {
        mark('response stable');
        return current;
      }
    }
    await sleep(250);
  }
  if (last && (changedFromBaseline || sawGenerating || !needsProof)) return last;
  return '';
}

// ── File uploads ───────────────────────────────────────────────

function findFileInput() {
  const inputs = deepQueryAll("input[type='file']").filter((i) => !i.disabled);
  if (inputs.length === 0) return null;
  // Prefer the documents input; the image/video one is usually second.
  const docs = inputs.find((i) => /\.txt|\.pdf|\.docx|\.csv/i.test(i.accept || ''));
  if (docs) return docs;
  return inputs.find((i) => i.multiple) || inputs[0];
}

function uploadCandidates() {
  const els = [
    ...deepQueryAll('button'),
    ...deepQueryAll("[role='button']"),
    ...deepQueryAll("[role='menuitem']"),
  ];
  const seen = new Set();
  return els.filter((el) => {
    if (seen.has(el) || !isVisible(el)) return false;
    seen.add(el);
    const hay = [
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      el.getAttribute('data-test-id'),
      el.innerText,
      el.className,
    ].join(' ').toLowerCase();
    return /add|upload|attach|file|plus|image|drive/.test(hay)
      && !/send|microphone|mic|stop|settings|menu|more/.test(hay);
  });
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function attachFiles(files) {
  let input = findFileInput();

  if (!input) {
    const addBtn = uploadCandidates().find((el) => {
      const hay = [
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('data-test-id'),
        el.innerText,
      ].join(' ').toLowerCase();
      return /upload|attach|add files|add file|plus/i.test(hay);
    });
    if (addBtn) {
      addBtn.click();
      for (let i = 0; i < 15; i++) {
        await sleep(100);
        input = findFileInput();
        if (input) break;
      }
    }
  }

  if (!input) {
    throw new Error('Gemini file input not found. Visible candidates: '
      + JSON.stringify(uploadCandidates().map(describeElement)).slice(0, 1800));
  }

  const dt = new DataTransfer();
  for (const f of files) {
    if (!f || typeof f.data !== 'string') continue;
    const bytes = base64ToBytes(f.data);
    dt.items.add(new File([bytes], f.name || 'file', {
      type: f.mimeType || 'application/octet-stream',
    }));
  }
  if (dt.files.length === 0) throw new Error('No valid files to upload');

  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  console.log(`[Gemini Bridge] Attached ${dt.files.length} file(s) via input accept="${String(input.accept || '').slice(0, 80)}"`);
}

async function waitForUploads(fileNames = [], timeoutMs = 20_000) {
  const started = Date.now();
  const needles = fileNames.map((n) => String(n || '').toLowerCase().replace(/\.[^.]+$/, '')).filter(Boolean);
  let quietTicks = 0;
  while (Date.now() - started < timeoutMs) {
    throwIfCancelled();
    const area = document.querySelector('input-container') || document.querySelector('input-area-v2');
    const text = (area?.innerText || '').slice(-400);
    // Only *visible* progress indicators count; Gemini keeps hidden spinners
    // in the DOM at all times.
    const busy = [...document.querySelectorAll("[role='progressbar']")].some(isVisible)
      || /uploading|processing|preparing|analyzing/i.test(text);
    const bodyText = document.body.innerText.toLowerCase();
    const chipVisible = needles.length === 0 || needles.some((n) => bodyText.includes(n));
    const elapsed = Date.now() - started;
    if (!busy && chipVisible && elapsed >= 1500) {
      quietTicks++;
      if (quietTicks >= 3) {
        console.log(`[Gemini Bridge] Uploads look ready (chip=${chipVisible}, elapsed=${elapsed}ms)`);
        return;
      }
    } else {
      quietTicks = 0;
    }
    await sleep(300);
  }
  console.warn('[Gemini Bridge] Upload wait timed out; file preview may be missing');
}

// ── Response attachments ───────────────────────────────────────

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function extFromMime(mime) {
  const map = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'image/svg+xml': 'svg', 'application/pdf': 'pdf', 'text/plain': 'txt',
    'text/csv': 'csv', 'application/json': 'json', 'application/zip': 'zip',
  };
  return map[mime] || 'bin';
}

async function fetchAsBase64(url) {
  if (!url) return null;
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const meta = url.slice(5, comma);
    return { base64: url.slice(comma + 1), mimeType: meta.split(';')[0] || 'application/octet-stream' };
  }
  if (url.startsWith('blob:')) {
    try {
      const blob = await (await fetch(url)).blob();
      return { base64: await blobToBase64(blob), mimeType: blob.type || 'application/octet-stream' };
    } catch {
      return null;
    }
  }
  try {
    const res = await chrome.runtime.sendMessage({ action: 'fetchAttachment', url });
    if (res?.ok && res.data) {
      return { base64: res.data, mimeType: res.mimeType || 'application/octet-stream' };
    }
  } catch {}
  try {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return { base64: await blobToBase64(blob), mimeType: blob.type || 'application/octet-stream' };
  } catch {
    return null;
  }
}

async function extractAttachments(container) {
  if (!container) return [];
  const seen = new Set();
  const items = [];

  for (const img of container.querySelectorAll('img')) {
    const src = img.currentSrc || img.src;
    if (!src || seen.has(src)) continue;
    if ((img.naturalWidth || 0) < 64 || (img.naturalHeight || 0) < 64) continue;
    seen.add(src);
    items.push({ src, kind: 'image' });
  }

  for (const a of container.querySelectorAll('a[href]')) {
    const href = a.href;
    if (!href || seen.has(href)) continue;
    const download = a.getAttribute('download');
    const looksLikeFile = !!download
      || /\.(pdf|zip|txt|csv|docx?|xlsx?|pptx?|json|md|py|js|ts|html?|png|jpe?g|webp|gif)(\?|$)/i.test(href);
    if (!looksLikeFile) continue;
    seen.add(href);
    let name = download;
    if (!name) {
      try { name = decodeURIComponent(new URL(href).pathname.split('/').pop() || ''); } catch {}
    }
    items.push({ src: href, kind: 'file', name });
  }

  const datas = await Promise.all(items.map((item) => fetchAsBase64(item.src)));
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const data = datas[i];
    const item = items[i];
    if (!data?.base64 || data.base64.length > 28_000_000) continue;
    out.push({
      name: item.name || `gemini-${item.kind}-${out.length + 1}.${extFromMime(data.mimeType)}`,
      mimeType: data.mimeType || 'application/octet-stream',
      data: data.base64,
    });
  }
  return out;
}
