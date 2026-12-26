// Gemini Web Bridge content script.
//
// Gemini's composer is a Quill editor. Assigning text through execCommand or
// setting innerText leaves Quill's internal model empty, so the Send button
// appears enabled but does nothing. A synthetic paste event goes through
// Quill's own clipboard pipeline and is therefore reliable.
const GEMINI_BRIDGE_VERSION = chrome.runtime.getManifest().version;

// Re-injection (extension reload, worker restart) must not stack listeners.
// Each injection bumps a generation; older listeners become no-ops.
(() => {
  const generation = (globalThis.__geminiBridgeGeneration || 0) + 1;
  globalThis.__geminiBridgeGeneration = generation;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (generation !== globalThis.__geminiBridgeGeneration) return;

    if (message.action === 'inject') {
      sendResponse(startGeminiPrompt(message));
      return;
    }

    handleRequest(message)
      .then((result) => sendResponse(result))
      .catch((e) => sendResponse({ ok: false, text: `Error: ${e.message}` }));
    return true;
  });
})();

let activeRequest = null;
let lastRequest = null;
const seenRequestIds = new Set();
let taskModeConfirmed = false;
let taskModePage = '';

const SUBMISSION_TIMEOUT_MS = 15_000;
const PROJECT_SUBMISSION_TIMEOUT_MS = 90_000;
const MISSING_TURN_TIMEOUT_MS = 45_000;
const ATTACHMENT_TIMEOUT_MS = 15_000;
const RESPONSE_SELECTOR = 'model-response, model-response-content, message-content, .response-container, [data-message-author-role="assistant"]';
const THOUGHT_SELECTOR = 'thinking-overlay, model-thoughts, .thinking';

function currentAccount(expected) {
  const controls = document.querySelectorAll(
    'a[aria-label],button[aria-label],[role="button"][aria-label],a.mavatar-footer-left[aria-labelledby]'
  );
  const emails = new Set();
  for (const control of controls) {
    if (!control.getClientRects().length) continue;
    const references = control.matches('a.mavatar-footer-left') && control.getAttribute('aria-labelledby');
    const label = references
      ? references.trim().split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ')
      : control.getAttribute('aria-label') || '';
    if (!/^Google\s+(Account|帐号|账号|帐户|账户)\s*[:：]/i.test(label.trim())) continue;
    for (const email of label.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+/gi) || []) {
      emails.add(email.toLowerCase());
    }
  }
  const expectedAccount = expected?.toLowerCase();
  const reason = !emails.size ? 'account_missing' : emails.size > 1 ? 'account_ambiguous'
    : !expectedAccount || emails.has(expectedAccount) ? 'verified' : 'account_mismatch';
  return { ok: reason === 'verified', reason, emails: [...emails], url: location.href.split(/[?#]/)[0] };
}

function matchesCurrentAccount(expected) {
  return currentAccount(expected).ok;
}

function signInControl() {
  return [...document.querySelectorAll(
    'a[href^="https://accounts.google.com/ServiceLogin"],a[href^="https://accounts.google.com/signin"],' +
    'a[href="/signin"],a[href="https://gemini.google.com/signin"],.mavatar-sign-in-button button,' +
    'a[data-test-id="sidenav-error-action-link"]'
  )].find(el => el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
    /^(登录|登入|sign in)$/i.test((el.getAttribute('aria-label') || el.innerText || '').trim()));
}

async function replyToServer(payload) {
  try {
    await chrome.runtime.sendMessage({ action: 'response', ...payload });
  } catch (error) {
    console.warn(`[Gemini Bridge] ${payload.requestId} response push failed; result is available by requestId`, error.message);
  }
}

async function handleRequest(message) {
  if (message.action === 'requestStatus') return promptStatus(message.requestId);
  if (message.action === 'readSavedTurn') return readSavedTurn(message);
  if (message.action === 'checkAccount') {
    const account = currentAccount(message.expected);
    if (message.trySignIn && account.reason === 'account_missing') {
      const control = signInControl();
      if (control) {
        // Acknowledge the click request before navigation unloads the message port.
        setTimeout(() => control.click(), 0);
        return { ...account, signInStarted: true };
      }
    }
    return account;
  }
  if (message.action === 'ping') {
    return { ok: true, version: GEMINI_BRIDGE_VERSION, busy: !!activeRequest };
  }
  if (message.action === 'waitForGeminiReady') {
    return await waitForGeminiReady(message.timeoutMs || 30_000, message.expected);
  }
  if (message.action === 'getMode') {
    return {
      ok: true,
      ...detectGeminiMode(),
      taskMode: taskModeIsSelected(),
      requiredModel: REQUIRED_TASK_MODEL_LABEL,
      carbonSelected: isRequiredTaskModel(detectGeminiMode().model),
      busy: !!activeRequest,
    };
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
    return await setGeminiMode(message.model);
  }
  if (message.action === 'cancel') {
    if (activeRequest && (!message.requestId || activeRequest.requestId === message.requestId)) {
      activeRequest.cancelled = true;
    }
    return { ok: true, text: 'Cancellation requested.' };
  }
  return { ok: false, text: `Unknown action: ${message.action}` };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function taskModePageKey() {
  // Gemini changes /app into /app/<conversation-id> after the first send.
  // Keep the Task confirmation for that same SPA route family. New-chat
  // explicitly clears it before selecting Task again.
  const href = String(location.href || '').split(/[?#]/)[0];
  const appRoute = href.match(/^(https?:\/\/[^/]+)\/(?:u\/\d+\/)?app(?:\/|$)/i);
  return appRoute ? `${appRoute[1]}/app` : href;
}

function clearTaskModeConfirmation() {
  taskModeConfirmed = false;
  taskModePage = '';
}

function rememberTaskMode() {
  taskModeConfirmed = true;
  taskModePage = taskModePageKey();
}

function cachedTaskModeAvailable() {
  return taskModeConfirmed && (!taskModePage || taskModePage === taskModePageKey());
}

function detectThinkingLevel(text) {
  const s = String(text || '').toLowerCase();
  if (/\bhigh\b|extra thorough|extended|深入|深度/.test(s)) return 'high';
  if (/\bmedium\b|balanced|平衡/.test(s)) return 'medium';
  if (/\blow\b|fast and efficient|快速/.test(s)) return 'low';
  return null;
}

function detectGeminiMode() {
  try {
    const pill = getModelButton();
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
    const fromLabel = labelText.match(/(?:currently\s+|当前模式为[“"]?)(.+?)[”"]?$/i)?.[1] || '';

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
const REQUIRED_TASK_MODEL = 'carbon';
const REQUIRED_TASK_MODEL_LABEL = 'Carbon';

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

function modelKey(value) {
  return effectiveModelName(parseModelRequest(value).name);
}

function isRequiredTaskModel(value) {
  return modelKey(value) === REQUIRED_TASK_MODEL;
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
  const localized = document.querySelector('button[aria-label*="打开模式选择器"], button[aria-label*="Open mode picker" i]');
  if (localized && isVisible(localized)) return localized;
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

function isModeMenuItem(el) {
  if (!el || !isVisible(el)) return false;
  const text = optionText(el);
  if (isThinkingTrigger(el)) return true;
  if (Object.values(MODEL_ALIASES).flat().some((name) =>
    text === name || text.includes(name)
  )) return true;
  // Keep upload/file menus out.  A label such as “代码文件” is unrelated to
  // Gemini's Carbon model and must not make an arbitrary menu look usable.
  return /thinking level|low\b|medium\b|high\b|快速(?:思考)?|平衡(?:思考)?|深入(?:思考)?|代码[与和]复杂工作|复杂工作/.test(text);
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
  return /^(?:thinking level\b|思考等级|思考级别)/i.test(text) && text.length < 40;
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
  const patterns = {
    low: [/^low\b/i, /^快速(?:思考)?/i, /^低(?:级|档)?/i],
    medium: [/^medium\b/i, /^平衡(?:思考)?/i, /^中(?:级|档)?/i],
    high: [/^high\b/i, /^深入(?:思考)?/i, /^高(?:级|档)?/i],
  }[level] || [new RegExp(`^${level}\\b`, 'i')];
  return options.find((el) => !isLocked(el) && !isThinkingTrigger(el)
    && patterns.some((pattern) => pattern.test(optionText(el)))) || null;
}

function thinkingSelectionResult(level, element) {
  return {
    level,
    text: optionText(element),
    confirmed: element.getAttribute('aria-checked') === 'true'
      || element.getAttribute('aria-selected') === 'true',
  };
}

async function openModelPicker() {
  let options = menuItems();
  if (options.some(isModeMenuItem) && modelMenuOpen()) return options;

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
      // Gemini keeps unrelated composer menus in the DOM.  Do not accept
      // those as the mode picker just because they contain menu items.
      if (options.some(isModeMenuItem)) return options;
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
       return thinkingSelectionResult(level, direct);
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
  return thinkingSelectionResult(level, chosen);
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

async function setGeminiMode(model) {
  const parsed = parseModelRequest(model);
  const requested = parsed.name ? effectiveModelName(parsed.name) : '';
  const before = detectGeminiMode();

  await selectTaskMode();

  if (requested && requested !== REQUIRED_TASK_MODEL) {
    return {
      ok: false,
      code: 'carbon_required',
      text: `${REQUIRED_TASK_MODEL_LABEL} is required in Task mode. Requested "${model}" was rejected.`,
      mode: { ...before, taskMode: true, requiredModel: REQUIRED_TASK_MODEL_LABEL },
      before,
    };
  }

  const target = REQUIRED_TASK_MODEL;
  const alreadyModel = isRequiredTaskModel(before.model);
  if (alreadyModel) {
    const text = `${REQUIRED_TASK_MODEL_LABEL} is already selected. Task mode is selected.`;
    console.log(`[Gemini Bridge] Model unchanged: ${before.model}; Task mode selected`);
    return { ok: true, text, mode: { ...before, taskMode: true, requiredModel: REQUIRED_TASK_MODEL_LABEL }, before };
  }

  try {
    await selectModelOption(target);
    await sleep(250);

    const verified = await waitForMode(target, null, 4000);
    const after = verified.mode;
    const modelMatches = isRequiredTaskModel(after.model);
    const taskMode = taskModeIsSelected();
    const ok = modelMatches && taskMode;
    const resolvedMode = { ...after, taskMode, requiredModel: REQUIRED_TASK_MODEL_LABEL };
    const text = ok
      ? `Model set to ${resolvedMode.model}. Task mode is selected.`
      : `Gemini reports ${after.model} and Task mode is ${taskMode ? 'selected' : 'unavailable'}, but Carbon is required.`;

    console.log(`[Gemini Bridge] Model: ${before.model} -> ${resolvedMode.model}; Task mode=${taskMode}, ok=${ok}`);
    return { ok, text, mode: resolvedMode, before };
  } catch (e) {
    console.error('[Gemini Bridge] Mode selection failed:', e.message);
    return {
      ok: false,
      text: `Error setting mode: ${e.message}`,
      mode: { ...detectGeminiMode(), taskMode: taskModeIsSelected(), requiredModel: REQUIRED_TASK_MODEL_LABEL },
      before,
    };
  }

}

async function ensureTaskAndCarbon(timeoutMs = 6000) {
  await selectTaskMode(timeoutMs);
  const current = detectGeminiMode();
  if (!isRequiredTaskModel(current.model)) {
    const result = await setGeminiMode(REQUIRED_TASK_MODEL_LABEL);
    if (!result.ok) throw new Error(result.text || 'Carbon is required in Task mode.');
  }
  const mode = detectGeminiMode();
  const taskMode = taskModeIsSelected();
  if (!taskMode || !isRequiredTaskModel(mode.model)) {
    throw new Error('Gemini must be in Task mode with Carbon selected. Nothing sent.');
  }
  return {
    ok: true,
    taskMode: true,
    model: mode.model,
    requiredModel: REQUIRED_TASK_MODEL_LABEL,
    mode: { ...mode, taskMode: true, requiredModel: REQUIRED_TASK_MODEL_LABEL },
  };
}

// ── Page readiness ─────────────────────────────────────────────

async function waitForGeminiReady(timeoutMs = 30_000, expected) {
  const started = Date.now();
  let taskModeError = null;
  while (Date.now() - started < timeoutMs) {
    const input = findInput();
    const pill = getModelButton();
    if (!input && location.pathname === '/') {
      const regionalNotice = (document.body.innerText || '').match(/Gemini 目前不支持你所在的地区。?|Gemini (?:isn't|isn’t|is not) (?:currently )?(?:supported|available) in your (?:country|region|location)/i);
      if (regionalNotice) return {ok:false,code:'service_unavailable',text:regionalNotice[0]};
    }
    if (signInControl() && currentAccount(expected).reason === 'account_missing') {
      return {ok:false, code:'login_required', text:'Gemini is signed out.'};
    }
    if (input && pill) {
      try {
        const ensured = await ensureTaskAndCarbon(4000);
        return {
          ok: true,
          text: 'Gemini is ready in Task mode with Carbon selected',
          version: GEMINI_BRIDGE_VERSION,
          ...ensured,
        };
      } catch (error) {
        taskModeError = error;
      }
    }
    await sleep(250);
  }
  const unavailable = (document.body.innerText || '').match(/Gemini (?:isn.t|is not) (?:currently )?available in your (?:country|region)|(?:你|您)(?:所在)?的(?:国家|地区).{0,20}(?:无法使用|尚未推出|不支持)|目前(?:无法|尚未能)在.{0,20}(?:国家|地区)使用/i);
  if (unavailable) return {ok:false,code:'service_unavailable',text:unavailable[0]};
  if (taskModeError && findInput() && getModelButton()) {
    return {ok:false,code:'task_mode_unready',text:taskModeError.message};
  }
  return {
    ok: false,
    code: document.querySelector('a[href*="accounts.google.com/ServiceLogin"],a[href*="accounts.google.com/signin"]') ? 'login_required' : 'page_unready',
    text: `Gemini did not finish loading (composer=${!!findInput()}, modelSelector=${!!getModelButton()}, newChat=${!!findNewChatButton()}).`,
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
    return /new chat|new conversation|start new/.test(hay) ||
      [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText].some(text => text?.trim() === '发起新对话');
  }) || null;
}

async function startNewChat() {
  clearTaskModeConfirmation();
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
    const pill = getModelButton();
    const users = document.querySelectorAll('user-query').length;
    if (input && pill && users === 0) {
      const ensured = await ensureTaskAndCarbon(4000);
      return { ok: true, text: 'Started a new Gemini Task session with Carbon.', ...ensured };
    }
    // A fresh composer with the old turn gone is enough even if the SPA still
    // shows a skeleton response for a moment.
    if (input && pill && users < beforeUsers && location.pathname === '/app') {
      const ensured = await ensureTaskAndCarbon(4000);
      return { ok: true, text: 'Started a new Gemini Task session with Carbon.', ...ensured };
    }
  }
  if (findInput() && getModelButton()) {
    const ensured = await ensureTaskAndCarbon(4000);
    return { ok: true, text: 'Started a new Gemini Task session with Carbon.', ...ensured };
  }
  throw new Error('Fresh Gemini Task composer not ready. Nothing sent.');
}

// ── Prompt execution ───────────────────────────────────────────

function promptStatus(requestId) {
  const request = activeRequest?.requestId === requestId ? activeRequest : lastRequest;
  if (!request || request.requestId !== requestId) return { requestId, phase: 'unknown' };
  const { phase, lastProgressAt, observedAt, result } = request;
  return { requestId, phase, lastProgressAt, observedAt, result, conversationUrl: request.conversationUrl };
}

function startGeminiPrompt({ expected, prompt, requestId, bindingId, files = [] }) {
  const known = promptStatus(requestId);
  if (known.phase !== 'unknown') return known;

  let error;
  if (seenRequestIds.has(requestId)) error = 'Request already handled; its result is no longer cached.';
  else if (!matchesCurrentAccount(expected)) error = 'Cannot confirm target Gemini account. Nothing sent. '
    + JSON.stringify(currentAccount(expected));
  else if (activeRequest) error = `This Gemini tab is already handling request ${activeRequest.requestId}.`;
  if (error) return { requestId, phase: 'failed', result: { requestId, ok: false, text: `Error: ${error}` } };

  const started = Date.now();
  const request = { requestId, bindingId, expected, started, phase: 'preparing', lastProgressAt: started };
  seenRequestIds.add(requestId);
  activeRequest = request;
  void executeGeminiPrompt(request, prompt, files);
  return promptStatus(requestId);
}

function markProgress(request, phase) {
  if (phase !== request.phase) console.log(`[Gemini Bridge] ${request.requestId} ${phase} +${Date.now() - request.started}ms`);
  request.phase = phase;
  request.lastProgressAt = Date.now();
}

async function executeGeminiPrompt(request, prompt, files) {
  const { requestId, started } = request;
  try {
    const result = await doInject(request, prompt, files);
    throwIfCancelled();
    request.result = { ...result, ok: true, requestId };
    markProgress(request, 'completed');
  } catch (e) {
    const text = `Error [${requestId}, ${request.phase}]: ${e.message}`;
    console.error('[Gemini Bridge]', text);
    const phaseCode = ['submitting','generating','waiting_for_response','collecting_attachments'].includes(request.phase) ? 'submission_uncertain' : 'before_submit';
    request.result = { requestId, ok: false, code: e.code || phaseCode, text, conversationUrl: request.conversationUrl,
      mode: detectGeminiMode(), elapsedMs: Date.now() - started };
    markProgress(request, 'failed');
  } finally {
    lastRequest = request;
    activeRequest = null;
  }
  void replyToServer(request.result);
}

function throwIfCancelled() {
  if (activeRequest?.cancelled) throw new Error('Gemini request was cancelled.');
}

function countUserQueries() {
  return document.querySelectorAll('user-query').length;
}

function taskModeControls() {
  const controls = [];
  const seen = new Set();
  const collect = (selector) => {
    for (const el of deepQueryAll(selector)) {
      if (!seen.has(el) && isVisible(el)) {
        seen.add(el);
        controls.push(el);
      }
    }
  };
  // Keep explicit state selectors alongside the broad scan. Gemini has used
  // both aria-pressed buttons and role=tab/menuitemradio controls over time.
  // The explicit queries also cross shadow roots through deepQueryAll.
  collect('button[aria-pressed]');
  collect('[role="tab"][aria-selected]');
  collect('[role="menuitemradio"][aria-checked]');
  collect('button, [role="button"], [role="tab"], [role="menuitemradio"]');
  const label = el => [el.innerText, el.getAttribute('aria-label'), el.getAttribute('title')]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const task = controls.find(el => {
    const text = label(el);
    const attrs = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-test-id')]
      .filter(Boolean).join(' ');
    return /^(?:任务|Task)(?:\s*(?:模式|mode))?(?:\s*[-–—(].*)?$/i.test(text)
      || /(?:任务模式|Task mode)/i.test(text)
      || /(?:^|[-_])task(?:[-_]|$)/i.test(attrs);
  });
  const chat = controls.find(el => {
    const text = label(el);
    return /^(?:对话|Chat)(?:\s*(?:模式|mode))?(?:\s*[-–—(].*)?$/i.test(text)
      || /(?:对话模式|Chat mode)/i.test(text);
  });
  const selected = el => {
    if (!el) return false;
    const values = ['aria-pressed', 'aria-selected', 'aria-checked', 'data-state', 'data-selected']
      .map(name => el.getAttribute(name)?.toLowerCase());
    return values.some(value => ['true', 'on', 'selected', 'checked', 'active'].includes(value));
  };
  return { task, chat, selected: selected(task), chatSelected: selected(chat) };
}

function taskModeIsSelected() {
  const state = taskModeControls();
  return state.selected || (!state.task && !state.chatSelected && cachedTaskModeAvailable());
}

async function selectTaskMode(timeoutMs = 6000) {
  const until = Date.now() + timeoutMs;
  let state = taskModeControls();
  while (!state.task && Date.now() < until) {
    await sleep(150);
    state = taskModeControls();
  }
  if (state.selected) {
    rememberTaskMode();
    return { ok: true, selected: true };
  }
  // Gemini can temporarily remove the Chat/Task toggle while a Task turn is
  // rendering. The last verified Task selection remains valid for this same
  // conversation. A visible Chat selection still blocks dispatch.
  if (!state.task && !state.chatSelected && cachedTaskModeAvailable()) {
    return { ok: true, selected: true, persisted: true };
  }
  if (!state.task) throw Error('Task mode control unavailable. Carbon and Task are required. Nothing sent.');
  state.task.click();
  const confirmUntil = Date.now() + 4000;
  while (Date.now() < confirmUntil) {
    if (taskModeControls().selected) {
      rememberTaskMode();
      return { ok: true, selected: true };
    }
    await sleep(150);
  }
  throw Error('Gemini did not confirm Task mode. Carbon and Task are required. Nothing sent.');
}

async function doInject(request, prompt, files) {
  await ensureTaskAndCarbon();
  const mode = detectGeminiMode();
  if (!mode.model || mode.model === 'unknown') {
    throw new Error(
      'Gemini is only partially loaded (the model selector is missing). '
      + 'Reload the tab or call refresh_gemini_chat before sending this prompt.'
    );
  }
  let inputEl = findInput();
  if (!inputEl) throw new Error('Gemini composer not found. Reload the tab or call refresh_gemini_chat.');
  if (isGenerating()) throw new Error('Gemini is still generating a previous response. Nothing sent.');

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
    markProgress(request, 'uploading');
    await attachFiles(files);
    await waitForUploads(files.map((f) => f.name));
    // Uploading can re-render the composer; never keep a stale element.
    inputEl = findInput();
    if (!inputEl) throw new Error('Gemini composer disappeared after attaching files.');
    await ensureTaskAndCarbon(4000);
  }

  markProgress(request, 'composing');
  await pastePrompt(inputEl, prompt, { clear: false });
  await waitForComposerText(prompt, 3000);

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
  }
  if (!sendBtn) {
    throw new Error(
      'Gemini showed the prompt but never enabled the Send button. '
      + 'The composer did not accept the text. Reload the tab or call refresh_gemini_chat.'
    );
  }

  throwIfCancelled();
  const users = [...document.querySelectorAll('user-query')];
  const earlierResponses = [...document.querySelectorAll(RESPONSE_SELECTOR)];
  const before = {
    users: users.length,
    lastUser: users.at(-1),
    responses: new Set(earlierResponses),
    lastText: extractResponseText(earlierResponses.at(-1)),
  };
  markProgress(request, 'submitting');
  // Once clicked, the submission is ambiguous until the turn renders. Clicking again can duplicate it.
  const submissionMode = detectGeminiMode();
  if (!taskModeIsSelected() || !isRequiredTaskModel(submissionMode.model)) {
    throw Error('Task mode with Carbon is no longer selected. Nothing sent.');
  }
  const account = currentAccount(request.expected);
  if (!account.ok) throw Error('Account changed before submission. Nothing sent. ' + JSON.stringify(account));
  if (request.bindingId) {
    const key = 'intent:' + request.bindingId;
    const existing = (await chrome.storage.local.get(key))[key];
    if (existing) throw Error('This project submission already has a recorded click intent.');
    await chrome.storage.local.set({[key]: {requestId: request.requestId, savedAt: Date.now()}});
  }
  sendBtn.click();
  const { response, text } = await waitForCurrentResponse(request, prompt, before);

  markProgress(request, 'collecting_attachments');
  let timer;
  let attachments = [];
  try {
    attachments = await Promise.race([
      extractAttachments(response),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Attachment collection timed out after 15s.')), ATTACHMENT_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.warn(`[Gemini Bridge] ${request.requestId} ${error.message}`);
  } finally {
    clearTimeout(timer);
  }

  return {
    text,
    mode: {
      ...detectGeminiMode(),
      taskMode: true,
      requiredModel: REQUIRED_TASK_MODEL_LABEL,
      taskModeAtSubmit: true,
    },
    attachments,
    elapsedMs: Date.now() - request.started,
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

function currentUserQuery(before, prompt, bindingId) {
  const users = [...document.querySelectorAll('user-query')];
  if (bindingId) {
    const matching = users.filter(user => hasBinding(user,bindingId));
    return matching.length === 1 && matching[0] !== before.lastUser ? matching[0] : null;
  }
  const user = users[before.users];
  if (users.length !== before.users + 1 || user === before.lastUser) return null;
  // Gemini renders @Local Projects as a chip, changing the plain-text prefix.
  // Expanded content may exist in the DOM even when the displayed prompt is collapsed.
  const needle = prompt.replace(/\s+/g, ' ').trim().slice(0, 80);
  return needle && [user.innerText, user.textContent].some((text) => text?.replace(/\s+/g, ' ').includes(needle)) ? user : null;
}

function isGenerating(container) {
  const stop = [...document.querySelectorAll('button, gem-icon-button.stop-button, [data-test-id="stop-response-button"]')].some((button) => {
    if (!isVisible(button)) return false;
    const label = button.getAttribute('aria-label') || button.getAttribute('title') || '';
    return button.getAttribute('data-test-id') === 'stop-response-button'
      || button.classList?.contains('stop-button')
      || /stop (?:response|generating)|停止(?:生成|回答|回复|回应|响应)/i.test(label);
  });
  return stop || !!container && [...container.querySelectorAll('[role="progressbar"]')].some(isVisible);
}

function extractResponseText(container) {
  if (!container) return '';
  const answer = [...container.querySelectorAll('.markdown')].find((node) => isVisible(node) && !node.closest(THOUGHT_SELECTOR))
    || container.querySelector('message-content, model-response-content') || container;
  // innerText on a live element retains the visible paragraph and list breaks.
  let text = answer.innerText || '';
  for (const node of answer.querySelectorAll(THOUGHT_SELECTOR + ', button, [role="toolbar"]')) {
    if (!isVisible(node)) continue;
    const chromeText = node.innerText?.trim();
    if (chromeText) text = text.replace(chromeText, '');
  }
  return text.replace(/^\s*(?:Gemini said|Gemini 说)[ \t]*(?:[:：]|\r?\n)\s*/i, '').trim();
}

function responseForQuery(query, before, turn) {
  const candidates = (turn || document).querySelectorAll(RESPONSE_SELECTOR);
  let emptyResponse;
  for (const response of candidates) {
    if (before.responses.has(response) || !isVisible(response) || query.contains(response)
      || response.contains(query) || response.closest(THOUGHT_SELECTOR)) continue;
    if (!turn && !(query.compareDocumentPosition(response) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;

    const text = extractResponseText(response);
    // On layouts paired only by DOM order, an old response can be re-mounted after the query.
    if (!turn && text && text === before.lastText) continue;
    if (text) return { response, text };
    emptyResponse ||= response;
  }
  return { response: emptyResponse, text: '' };
}

function hasBinding(query, bindingId) {
  const marker = 'bindingId="' + bindingId + '"';
  return [query.innerText, query.textContent].some(text => text?.includes(marker));
}

function finishedAnswerControl(turn) {
  return turn?.querySelector(
    'message-actions copy-button, [data-test-id="copy-response-button"], [data-test-id="thumb-up-button"],' +
    ' button[aria-label="Copy response" i], button[aria-label="Good response" i],' +
    ' button[aria-label="复制回答"], button[aria-label="复制回复"], button[aria-label="复制回答内容"],' +
    ' model-response button[aria-label="答得好"], model-response button[aria-label="复制"],' +
    ' model-response button[aria-label="Good response" i]'
  );
}

function requestedToolPermission(text) {
  const header = text?.trim().replace(/^(?:needs? confirmation|需要确认)\s+/i, '');
  const card = /^Local Projects\s+(?:要允许 Gemini 使用[“"]([^”"\n]+)[”"]吗[？?]|Allow Gemini to use ["“]([^”"\n]+)[”"]\?)/i.exec(header);
  return card?.[1] || card?.[2];
}

const persistentApproval = /^(?:始终允许|一律允许|总是允许|always allow)$/i;
const singleApproval = /^(?:允许|允许一次|本次允许|allow|allow once)$/i;

const actionHeading = /^(?:[您你]?确定要继续执行此操作吗[？?]|are you sure you want to (?:proceed|continue)(?: with this action)?\?)/i;
const actionWarning = /this action has been flagged as potentially unsafe|请审核你认为可能敏感的操作和信息|此操作已被标记为可能不安全/i;

function turnApproval(turn, text) {
  const cards = [...(turn?.querySelectorAll('remy-confirmation-card-v2, gem-banner.remy-confirmation-card-v2') || [])];
  // After a choice Gemini hides the old card, but its warning remains in textContent.
  if ((actionHeading.test(text.trim()) && actionWarning.test(text)) ||
      cards.some(card => actionWarning.test(card.textContent || card.innerText))) {
    return {state:'action_approval_required'};
  }
  const card = cards.find(node => requestedToolPermission(node.innerText));
  const tool = requestedToolPermission(card?.innerText || text);
  if (tool) return {state:'tool_approval_required', reason:tool, card};
}

// Gemini appends each tool consent as a user turn. Its successor can hold the
// next tool prompt or the final answer, while the original card stays visible.
function latestApprovalQuery(query) {
  const queries = [...document.querySelectorAll('user-query')];
  for (let i = queries.indexOf(query) + 1; i < queries.length; i++) {
    const next = queries[i];
    const label = (next.innerText || next.textContent || '').trim().replace(/\s+/g, ' ');
    const choice = /^(?:你说|you said) (.+?)\s*\1$/i.exec(label)?.[1] || label;
    const turn = query.closest('conversation-container, .conversation-container');
    if (turn?.querySelectorAll('user-query').length !== 1) break;
    const {text} = responseForQuery(query, {responses:new Set()}, turn);
    const approval = turnApproval(turn, text);
    if (approval?.state === 'action_approval_required') {
      if (!/^(?:继续|确认|允许|不允许|取消|拒绝|(?:yes, )?(?:continue|proceed)|allow|don't allow|cancel|deny)$/i.test(choice)) break;
    } else if (!approval?.card || !(persistentApproval.test(choice) || singleApproval.test(choice))) break;
    query = next;
  }
  return query;
}

function allowProjectTool(card, request) {
  if (!card || !request.bindingId || !matchesCurrentAccount(request.expected)) return false;
  if (request.approval?.card === card) return Date.now() - request.approval.at < 60000;
  const buttons = [...card.querySelectorAll('button, [role="button"]')].filter(button =>
    isVisible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true');
  const findChoice = pattern => buttons.find(button =>
    [button.innerText, button.getAttribute('aria-label')].some(label => pattern.test(label?.trim())));
  const allow = findChoice(persistentApproval) || findChoice(singleApproval);
  if (!allow) return false;
  request.approval = {card, at:Date.now()};
  allow.click();
  markProgress(request, 'approving_tool');
  return true;
}

function readSavedTurn({ expected, bindingId, originalRequestId, conversationId }) {
  const here = location.href.match(/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/([\w-]+)(?:[?#]|$)/);
  if (here?.[1] !== conversationId) return {state:'unverified',reason:'conversation_mismatch'};
  const account = currentAccount(expected);
  if (!account.ok) return {state:'unverified',reason:account.reason};
  const queries = [...document.querySelectorAll('user-query')].filter(q => hasBinding(q, bindingId));
  if (queries.length !== 1) return {state:'unverified',reason:'binding_count_' + queries.length};
  const cached = promptStatus(originalRequestId);
  if (cached.result?.ok) return { state: 'ready', text: cached.result.text };
  if (activeRequest?.requestId === originalRequestId) return { state: 'running' };
  // After a reload the original DOM baseline is gone. Require a single paired turn and a finished-answer control.
  const query = latestApprovalQuery(queries[0]);
  const turn = query.closest('conversation-container, .conversation-container');
  if (turn?.querySelectorAll('user-query').length !== 1) return {state:'unverified',reason:'turn_not_paired'};
  const { text, response } = responseForQuery(query, { responses: new Set() }, turn);
  const approval = turnApproval(turn, text);
  if (approval) return {state:approval.state, reason:approval.reason};
  if (isGenerating(response)) return {state:'running',reason:'generating'};
  if (!text) return {state:'running',reason:'no_answer'};
  const finished = finishedAnswerControl(turn);
  return text && finished ? { state: 'ready', text } : {state:'unverified',reason:'no_completion_control'};
}

async function waitForCurrentResponse(request, prompt, before) {
  let lastText = '';
  let lastThought = '';
  let wasGenerating = false;
  let sawResponse = false;
  let idleSince = null;
  let pendingPermission;

  while (true) {
    throwIfCancelled();
    const now = Date.now();
    const query = currentUserQuery(before, prompt, request.bindingId);
    if (!query) {
      const submitting = request.phase === 'submitting';
      const submissionLimit = request.bindingId ? PROJECT_SUBMISSION_TIMEOUT_MS : SUBMISSION_TIMEOUT_MS;
      const limit = submitting ? submissionLimit : MISSING_TURN_TIMEOUT_MS;
      if (now - (request.observedAt ?? request.lastProgressAt) >= limit) {
        throw new Error(submitting
          ? `The current prompt did not appear on the page within ${limit / 1000}s after clicking Send. Submission is uncertain.`
          : 'The submitted turn is no longer the latest turn on this page.');
      }
      idleSince = null;
      await sleep(250);
      continue;
    }

    // Research may queue or run silently. Only renew while this exact turn is still present.
    request.observedAt = now;
    if (!request.conversationUrl && /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[\w-]+(?:[?#]|$)/.test(location.href)) {
      request.conversationUrl = location.href.split(/[?#]/, 1)[0];
    }
    if (request.bindingId && request.conversationUrl && !request.checkpointAttempted && hasBinding(query, request.bindingId)) {
      try {
        await chrome.storage.local.set({ ['turn:' + request.bindingId]: {
          requestId: request.requestId, url: request.conversationUrl, savedAt: now,
        } });
        request.checkpointAttempted = true;
      } catch (error) {
        console.warn(`[Gemini Bridge] Cannot save restart checkpoint for ${request.requestId}: ${error.message}`);
      }
    }
    const answerQuery = request.bindingId ? latestApprovalQuery(query) : query;
    const container = answerQuery.closest('conversation-container, .conversation-container');
    const turn = container?.querySelectorAll('user-query').length === 1 ? container : null;
    const { response, text } = responseForQuery(answerQuery, before, turn);
    const approval = turnApproval(turn, text);
    if (approval?.state === 'action_approval_required') {
      throw Object.assign(Error('Gemini 等待人工审核敏感操作，请打开原对话：' + (request.conversationUrl || location.href)), {code:approval.state});
    }
    if (approval) {
      // The permission text can render before Gemini enables its buttons.
      if (pendingPermission?.query !== answerQuery) pendingPermission = {query: answerQuery, since: now};
      if (allowProjectTool(approval.card, request) ||
          (request.bindingId && now - pendingPermission.since < 5000)) {
        idleSince = null;
        await sleep(250);
        continue;
      }
      throw Object.assign(Error('请在原 Gemini 对话确认 Local Projects 工具 ' + approval.reason + '：' + location.href), {code:approval.state});
    }
    pendingPermission = null;
    const generating = isGenerating(response);
    const thought = [...((turn || response)?.querySelectorAll(THOUGHT_SELECTOR) || [])]
      .filter(isVisible)
      .map((node) => (node.innerText || '').replace(/\b\d{1,2}:\d{2}\b/g, '').trim())
      .join('\n');
    const phase = generating || text ? 'generating' : 'waiting_for_response';
    if (phase !== request.phase || (response && !sawResponse) || generating !== wasGenerating
      || (text && text !== lastText) || (thought && thought !== lastThought)) {
      markProgress(request, phase);
    }
    sawResponse ||= !!response;
    wasGenerating = generating;
    lastThought = thought;

    if (generating || !text) idleSince = null;
    else if (idleSince === null || text !== lastText) idleSince = now;
    if (idleSince !== null && now - idleSince >= 1200 && (!request.bindingId || finishedAnswerControl(turn))) return { response, text };
    lastText = text;

    await sleep(250);
  }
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
