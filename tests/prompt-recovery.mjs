import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const extension = (file) => readFileSync(new URL(`../chrome-extension/${file}`, import.meta.url), 'utf8');

function fixture({ parallelTabs = false, dedicated = false, account = dedicated ? 'bridge-test@example.com' : null,
  records = {}, restoredTabId = 1, openTabs = [{id: 1, url: 'https://gemini.google.com/app/test'}] } = {}) {
  const local = {
    get: async key => key === null ? { ...records } : Object.fromEntries([].concat(key).map(k => [k,records[k]])),
    set: async entries => Object.assign(records, entries),
    remove: async keys => keys.forEach(key => delete records[key]),
  };
  let now = 0;
  let timerId = 0;
  const timers = new Map();
  const clock = {
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) {
      timers.set(++timerId, { fn, at: now + delay });
      return timerId;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval() {},
    clearInterval() {},
  };
  async function advance(ms) {
    const until = now + ms;
    while (true) {
      await new Promise((resolve) => setImmediate(resolve));
      const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > until) break;
      const [id, { fn, at }] = next;
      timers.delete(id);
      now = at;
      fn();
    }
    now = until;
  }

  const event = () => ({ addListener() {} });
  const runtime = (listen) => ({ onMessage: { addListener: listen }, getManifest: () => ({ version: 'test' }) });
  let fromBackground;
  let fromContent;
  function deliver(listener, message, sender = {}) {
    return new Promise((resolve) => {
      if (listener(message, sender, resolve) !== true) resolve();
    });
  }

  let socket;
  const outgoing = [];
  const heartbeats = [];
  class WebSocket {
    static OPEN = 1;
    constructor() {
      socket = this;
      this.readyState = WebSocket.OPEN;
      clock.setTimeout(() => this.onopen(), 0);
    }
    send(data) {
      const message = JSON.parse(data);
      (message.type === 'progress' ? heartbeats : outgoing).push({ ...message, at: now });
    }
  }

  const turns = [];
  function nodes(wrapper, selector) {
    if (selector.startsWith('message-actions')) return wrapper.finished ? [wrapper.finished] : [];
    if (selector.startsWith('remy-confirmation-card-v2')) return wrapper.card ? [wrapper.card] : [];
    const { query, model, plain, thought } = wrapper;
    const out = [];
    if (selector.includes('user-query')) out.push(query);
    if (/^model-response(?:$|,)/.test(selector) && model) out.push(model);
    if (selector.includes('message-content') && plain) out.push(plain);
    if (selector.includes('thinking-overlay') && thought) out.push(thought);
    return out;
  }
  function element(innerText = '') {
    return {
      innerText, offsetWidth: 1, getClientRects: () => [1], getAttribute: () => null,
      querySelector: () => null, querySelectorAll: () => [],
      closest: () => null, contains: () => false,
    };
  }
  function addTurn(prompt, text = '', { plain = false } = {}) {
    const wrapper = element();
    turns.push(wrapper);
    const answer = text && element(text);
    wrapper.query = { ...element(prompt), closest: () => wrapper };
    if (answer && !plain) answer.querySelector = (selector) => selector.includes('.markdown') ? element(answer.innerText) : null;
    if (plain) wrapper.plain = answer;
    else wrapper.model = answer;
    wrapper.querySelectorAll = (selector) => nodes(wrapper, selector);
    wrapper.querySelector = (selector) => nodes(wrapper, selector)[0] || null;
    wrapper.contains = (node) => nodes(wrapper, 'user-query, model-response, message-content').includes(node) || node === answer;
    return wrapper;
  }
  const page = { generating: false, clicks: 0, onClick() {}, dropPush: true, dropAck: false, loseStatus: false,
    taskMode: true, model: 'Carbon', onSelectTask() { this.taskMode = true; }, onCompose() {} };
  const stop = { ...element(), getAttribute: (name) => name === 'aria-label' ? 'Stop generating' : null };
  const modeButtons = ['Task', 'Chat'].map((label) => ({
    ...element(label),
    click() { if (label === 'Task') page.onSelectTask(); },
    getAttribute: (name) => name === 'aria-pressed' ? String((label === 'Task') === page.taskMode) : null,
  }));
  const doc = {
    querySelectorAll(selector) {
      if (selector.startsWith('a[href^="https://accounts.google.com/')) {
        return page.signIn ? [{...element('登录'), click: page.signIn}] : [];
      }
      if (selector.startsWith('a[aria-label]')) {
        if (page.signedOut) return [];
        return [{ ...element(), matches: () => false, getAttribute: name => name === 'aria-label'
          ? 'Google Account: ' + (page.accountMatches === false ? 'other@example.com' : 'bridge-test@example.com') : null }];
      }
      if (selector === 'button[aria-pressed]') return modeButtons;
      if (selector.startsWith('button') || selector.includes('button[aria-label]')) return page.generating ? [stop] : [];
      if (selector === 'conversation-container, .conversation-container') return turns;
      return turns.flatMap((wrapper) => nodes(wrapper, selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
  const common = { ...clock, console: { log() {}, error() {}, warn() {} } };
  const content = vm.createContext({
    ...common, document: doc, location: { href: 'https://gemini.google.com/app/test' },
    editor: element(), page,
    sendButton: { click() { page.clicks++; page.onClick(); } },
    chrome: { storage: { local }, runtime: {
      ...runtime((listener) => { fromBackground = listener; }),
      sendMessage(message) {
        if (page.dropPush) return Promise.reject(new Error('Dropped content reply'));
        return deliver(fromContent, message, { tab: { id: 1 } });
      },
    } },
  });
  vm.runInContext(extension('content.js'), content);
  vm.runInContext(`
    detectGeminiMode = () => ({ model: page.model, thinkingLevel: null, extendedThinking: false });
    findInput = () => editor;
    getModelButton = () => editor;
    pastePrompt = async (editor, prompt) => { editor.innerText = prompt; page.onCompose(); };
    waitForSendButton = async () => sendButton;
  `, content);

  const background = vm.createContext({
    ...common, WebSocket,
    GEMINI_AGENT: dedicated ? { instance: 'test', ...(account ? { account } : {}) } : undefined,
    chrome: {
      runtime: runtime((listener) => { fromContent = listener; }),
      tabs: {
        onCreated: event(), onRemoved: event(), onUpdated: event(), onActivated: event(),
        async sendMessage(tabId, message) {
          if (parallelTabs && ['inject', 'requestStatus'].includes(message.action)) {
            return page.tabMessage(tabId, message, now);
          }
          if (message.action === 'requestStatus' && page.loseStatus) throw new Error('Tab disconnected');
          if (message.action === 'requestStatus' && page.statusDelay) {
            await new Promise(resolve => clock.setTimeout(resolve, page.statusDelay));
          }
          const response = await deliver(fromBackground, message, { tab: { id: tabId } });
          if (message.action === 'inject' && page.dropAck) throw new Error('Lost dispatch acknowledgement');
          return response;
        },
        update: async () => {}, query: async () => openTabs,
        get: async id => openTabs.find(tab => tab.id === id),
        create: async ({ url }) => {
          const tab = { id: restoredTabId, url };
          openTabs.push(tab);
          return tab;
        },
      },
      storage: { local, session: { get: async () => ({}), set: async () => {} } },
    },
  });
  vm.runInContext(extension('background.js'), background);
  if (parallelTabs) {
    vm.runInContext(`
      for (const id of [1, 2]) { ownedTabs.add(id); geminiTabIds.add(id); }
      waitForTabReady = async () => true;
      prepareComposer = async () => {};
    `, background);
  } else {
    background.testPage = page;
    vm.runInContext('ensureSessionTab = async () => testPage.prepare?.() ?? 1;', background);
  }

  return {
    page, addTurn, element, advance, outgoing, heartbeats,
    waitForTab: () => vm.runInContext('waitForTabReady(1, 12000)', background),
    ownedTabIds: () => Array.from(vm.runInContext('[...ownedTabs]', background)),
    async recover(bindingId, originalRequestId) {
      await advance(0);
      await socket.onmessage({ data: JSON.stringify({ action: 'readTurn', sessionId: 's', requestId: 'read', bindingId, originalRequestId }) });
      return JSON.parse(outgoing.at(-1).text);
    },
    disconnect() { socket.onclose(); },
    async ask(requestId, prompt, sessionId, bindingId, focusedId) {
      await advance(0);
      if (focusedId) vm.runInContext('focusedTabId = ' + Number(focusedId), background);
      void socket.onmessage({ data: JSON.stringify({ action: 'ask', requestId, prompt, sessionId, bindingId }) });
      await advance(0);
    },
  };
}

test('dedicated tab signs in once and sends only after Google returns to Gemini', async () => {
  const tab = {id:1, status:'complete', url:'https://gemini.google.com/app'};
  const {page, ask, waitForTab, advance, addTurn, outgoing} = fixture({dedicated:true, openTabs:[tab]});
  page.prepare = async () => { await waitForTab(); return 1; };
  page.signedOut = true;
  let clicks = 0;
  page.signIn = () => { clicks++; tab.url = 'https://accounts.google.com/ServiceLogin'; };
  page.onClick = () => addTurn('hello', 'welcome');
  await ask('login', 'hello');
  await advance(1500);
  assert.equal(clicks, 1);
  assert.equal(page.clicks, 0);
  tab.url = 'https://gemini.google.com/app';
  page.signedOut = false;
  await advance(6000);
  assert.equal(clicks, 1);
  assert.equal(page.clicks, 1);
  assert.equal(outgoing.at(-1).text, 'welcome');
});

test('a signed-out existing session waits for sign-in once then requests manual login', async () => {
  const {page, ask, advance, outgoing} = fixture({dedicated:true, openTabs:[
    {id:1, status:'complete', url:'https://gemini.google.com/app'},
  ]});
  page.signedOut = true;
  let clicks = 0;
  page.signIn = () => { clicks++; };
  await ask('manual', 'hello');
  await advance(21000);
  assert.equal(clicks, 1);
  assert.equal(page.clicks, 0);
  assert.equal(outgoing.at(-1).code, 'login_required');
});

test('shared browsers and non-target accounts leave sign-in alone', async () => {
  for (const dedicated of [false, true]) {
    const {page, ask, outgoing} = fixture({dedicated});
    page.signedOut = !dedicated;
    page.accountMatches = false;
    let clicks = 0;
    page.signIn = () => { clicks++; };
    await ask('other', 'hello');
    assert.equal(clicks, 0);
    assert.equal(page.clicks, 0);
    assert.equal(outgoing.at(-1).code, 'login_required');
  }
});

test('a stalled tab fails before submission and late readiness never sends the prompt', async () => {
  const {page, ask, advance, outgoing, recover} = fixture({dedicated:true});
  let resume;
  page.prepare = () => new Promise(resolve => { resume = resolve; });
  await ask('stuck', 'hello', 's', 'binding');
  assert.equal((await recover('binding', 'stuck')).active, true);
  await advance(240_001);
  assert.equal(outgoing.find(r => r.requestId === 'stuck').code, 'before_submit');
  resume(1);
  await advance(3000);
  assert.equal(page.clicks, 0);
  assert.deepEqual(await recover('binding', 'stuck'), {
    state:'missing', active:false, dispatchRecorded:false, intentRecorded:false,
  });
});

test('missing conversation does not hide a recorded click intent', async () => {
  const {recover} = fixture({records:{'intent:b':{requestId:'req'}}});
  assert.equal((await recover('b','req')).intentRecorded, true);
});

test('recovers a visible plain-text answer after the content reply is dropped', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  const answer = 'First paragraph.\n\nSecond paragraph.\n- A list item';
  addTurn('Previous question', 'Previous answer');
  page.dropAck = true;
  page.onClick = () => addTurn('Current question', answer, { plain: true });
  await ask('lost-reply', 'Current question');
  await ask('lost-reply', 'Current question');
  await advance(3_000);
  const replies = outgoing.filter((result) => result.requestId === 'lost-reply');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, answer);
  assert.equal(page.clicks, 1);
});

test('recognizes a bound project prompt when Gemini renders the mention as a chip', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  const id = 'a5e63110-dc67-4020-af03-11daf9c626d2';
  const prompt = '@Local Projects list_project_files bindingId="' + id + '"';
  page.onClick = () => { addTurn(prompt.slice(1), 'verified reply').finished = {}; };
  await ask('project-chip', prompt, 's', id);
  await advance(3_000);
  assert.equal(outgoing.find(result => result.requestId === 'project-chip')?.text, 'verified reply');
  assert.equal(page.clicks, 1);
});

test('a Local Projects permission card stays pending on the original turn', async () => {
  const id = '18d664bd-9658-400c-b8f6-19dd7128ee71';
  const prompt = 'project="texus" bindingId="' + id + '"';
  const card = 'Local Projects\n\n要允许 Gemini 使用“patch project file”吗？\n\n查看权限';
  const source = fixture();
  source.page.onClick = () => { source.addTurn(prompt, card).finished = {}; };
  await source.ask('edit', prompt, 's', id);
  await source.advance(6000);
  assert.equal(source.outgoing.at(-1).code, 'tool_approval_required');
  assert.equal(source.outgoing.at(-1).ok, false);
  assert.equal((await source.recover(id, 'edit')).state, 'tool_approval_required');
  assert.equal(source.page.clicks, 1);
});

const sensitiveCard = '您确定要继续执行此操作吗？\n\n运行命令\n\n' +
  'This action has been flagged as potentially unsafe.\n\nprivate-command\n\n' +
  '请审核你认为可能敏感的操作和信息。了解相关风险';

test('a flagged command with completion controls requires human review on dispatch and recovery', async () => {
  const id = '59db01a5-5223-48e2-8bb8-3d99c28a4f09';
  const prompt = 'bindingId="' + id + '"';
  const records = {};
  const source = fixture({ records });
  source.page.onClick = () => { source.addTurn(prompt, sensitiveCard).finished = {}; };
  await source.ask('review', prompt, 's', id);
  await source.advance(3000);
  const result = source.outgoing.at(-1);
  assert.equal(result.code, 'action_approval_required');
  assert.equal(result.ok, false);
  assert.match(result.text, /https:\/\/gemini\.google\.com\/app\/test/);
  assert.doesNotMatch(result.text, /private-command/);
  assert.equal(source.heartbeats.at(-1).conversationUrl, 'https://gemini.google.com/app/test');
  assert.equal((await source.recover(id, 'review')).state, 'action_approval_required');
  assert.equal(source.page.clicks, 1);

  const restored = fixture({ records });
  restored.addTurn(prompt, sensitiveCard).finished = {};
  const read = () => restored.recover(id, 'review');
  assert.equal((await read()).state, 'action_approval_required');
  restored.addTurn('你说 继续\n\n继续', 'review complete').finished = {};
  assert.equal((await read()).text, 'review complete');
  assert.equal(restored.page.clicks, 0);
});

test('a visible safety card takes precedence over an ordinary tool permission or partial answer', async () => {
  const id = 'b9a29db4-21a5-4143-9b40-d34426222bc0';
  const prompt = 'bindingId="' + id + '"';
  const source = fixture();
  let approvals = 0;
  source.page.onClick = () => {
    const turn = source.addTurn(prompt, 'Local Projects\nAllow Gemini to use "run build check"?');
    turn.card = source.element('Are you sure you want to proceed?\nRun command\n' +
      'This action has been flagged as potentially unsafe.');
    turn.card.querySelectorAll = () => [{ ...source.element('Allow'), click() { approvals++; } }];
  };
  await source.ask('card', prompt, 's', id);
  await source.advance(3000);
  assert.equal(source.outgoing.at(-1).code, 'action_approval_required');
  assert.equal(approvals, 0);
  source.addTurn('different question', 'unrelated').finished = {};
  assert.equal((await source.recover(id, 'card')).state, 'action_approval_required');
});

test('a normal answer discussing a warning is still delivered', async () => {
  const answer = 'The warning reads:\n' + sensitiveCard;
  const source = fixture();
  source.page.onClick = () => { source.addTurn('explain', answer).finished = {}; };
  await source.ask('explain', 'explain');
  await source.advance(3000);
  assert.equal(source.outgoing.at(-1).text, answer);
});

test('cold recovery follows the recorded choice when Gemini hides the previous command card', async () => {
  const id = '4129c164-438a-498f-8829-331c776e0089';
  const source = fixture({ records: { ['turn:' + id]: {
    requestId:'hidden', url:'https://gemini.google.com/app/test', savedAt:0,
  } } });
  const original = source.addTurn('bindingId="' + id + '"');
  original.card = source.element('');
  original.card.textContent = '运行命令 This action has been flagged as potentially unsafe.\n 不允许  允许 ';
  const read = () => source.recover(id, 'hidden');
  assert.equal((await read()).state, 'action_approval_required');
  const next = source.addTurn('你说 允许\n\n允许', 'confirmed result');
  next.finished = {};
  source.page.generating = true;
  assert.equal((await read()).state, 'running');
  source.page.generating = false;
  assert.equal((await read()).text, 'confirmed result');
  assert.equal(source.page.clicks, 0);
});

for (const heading of ['', 'Needs confirmation\n']) {
  test('waits for a bound Local Projects button to become enabled: ' + (heading.trim() || 'plain'), async () => {
    const id = '18d664bd-9658-400c-b8f6-19dd7128ee71';
    const prompt = 'project="texus" bindingId="' + id + '"';
    const source = fixture();
    const button = source.element('Allow once');
    button.disabled = true;
    let approvals = 0;
    button.click = () => {
      approvals++;
      source.addTurn('Allow once', 'verified').finished = {};
    };
    source.page.onClick = () => {
      const text = heading + 'Local Projects\nAllow Gemini to use "list project files"?';
      const turn = source.addTurn(prompt, text);
      turn.finished = {};
      turn.card = source.element(text);
      turn.card.querySelectorAll = () => [button];
    };
    await source.ask('verify', prompt, 's', id);
    await source.advance(1700);
    assert.equal(approvals, 0);
    button.disabled = false;
    await source.advance(5000);
    assert.equal(approvals, 1);
    assert.equal(source.page.clicks, 1);
    assert.equal(source.outgoing.at(-1).text, 'verified');
  });
}

test('approves the Local Projects tool in the bound turn and delivers its final answer', async () => {
  const id = '18d664bd-9658-400c-b8f6-19dd7128ee71';
  const prompt = 'project="texus" bindingId="' + id + '"';
  const source = fixture();
  const approvals = [];
  function addPermission(query, tool, next) {
    const text = 'Local Projects\n\n要允许 Gemini 使用“' + tool + '”吗？';
    const turn = source.addTurn(query, text);
    turn.finished = {};
    turn.card = source.element(text);
    const buttons = ['不允许', '允许一次', '始终允许'].map(label => source.element(label));
    buttons[2].disabled = tool === 'run build check';
    for (const button of buttons) {
      button.click = () => {
        approvals.push(button.innerText);
        button.disabled = true;
        next('你说 ' + button.innerText + '\n\n' + button.innerText);
      };
    }
    turn.card.querySelectorAll = () => buttons;
  }
  source.page.onClick = () => addPermission(prompt, 'patch project file', q =>
    addPermission(q, 'run build check', last => { source.addTurn(last, 'exit 0').finished = {}; }));
  await source.ask('check', prompt, 's', id);
  await source.advance(3000);
  assert.deepEqual(approvals, ['始终允许', '允许一次']);
  assert.equal(source.page.clicks, 1);
  assert.equal(source.outgoing.at(-1).text, 'exit 0');
});

test('a cold browser recovers only the confirmed turn with a new tab id and zero new submissions', async () => {
  const id = 'b3cb4642-7e71-4ae8-a0fa-ff0ec338c549';
  const prompt = 'project="texus" bindingId="' + id + '"';
  const records = {};
  const before = fixture({ records, dedicated: true });
  before.page.onClick = () => { before.addTurn(prompt); before.page.generating = true; };
  await before.ask('source', prompt, 's', id);
  await before.advance(4000);
  assert.deepEqual(Object.keys(records['turn:' + id]).sort(), ['requestId', 'savedAt', 'url']);
  const openTabs = [];
  const after = fixture({ records, dedicated: true, openTabs, restoredTabId: 87 });
  const other = after.addTurn('another delegation', 'unrelated answer');
  other.finished = after.element();
  const read = () => after.recover(id, 'source');
  assert.equal((await after.recover(id, 'wrong request')).state, 'missing');
  assert.equal((await read()).state, 'unverified');
  const turn = after.addTurn(prompt, 'first paragraph\n\nsecond paragraph');
  assert.equal((await read()).state, 'unverified');
  turn.finished = after.element();
  after.page.accountMatches = false;
  assert.equal((await read()).state, 'unverified');
  after.page.accountMatches = true;
  after.page.generating = true;
  assert.equal((await read()).state, 'running');
  after.page.generating = false;
  assert.equal((await read()).text, 'first paragraph\n\nsecond paragraph');
  after.addTurn(prompt, 'duplicate marker');
  assert.equal((await read()).state, 'unverified');
  assert.equal(openTabs.length, 1);
  assert.equal(openTabs[0].id, 87);
  assert.equal(before.page.clicks, 1);
  assert.equal(after.page.clicks, 0);
});

test('a click intent without a saved conversation can recover only its matching original tab', async () => {
  const id='038584a2-02cd-48de-acc6-763c2532c040';
  const records={['dispatch:'+id]:{requestId:'submitted',tabId:1},['intent:'+id]:{requestId:'submitted'}};
  const page=fixture({records});
  assert.equal((await page.recover(id,'other')).state,'missing');
  assert.equal((await page.recover(id,'submitted')).state,'unverified');
  const turn=page.addTurn('bindingId="'+id+'"','recovered');
  turn.finished=page.element();
  assert.equal((await page.recover(id,'submitted')).text,'recovered');
  assert.equal(page.page.clicks,0);
});

test('selects Task before sending and records the verified submission mode', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  page.taskMode = false;
  page.onClick = () => addTurn('Hello', 'An ordinary reply.');
  await ask('select-task', 'Hello');
  await advance(6000);
  assert.equal(page.clicks, 1);
  assert.equal(outgoing.find(x => x.requestId === 'select-task').mode.taskModeAtSubmit, true);
});

test('does not send when Task cannot be activated or selection changes before submission', async () => {
  for (const state of ['onboarding', 'switch-to-chat']) {
    const { page, advance, ask, outgoing } = fixture();
    if (state === 'onboarding') {
      page.taskMode = false;
      page.onSelectTask = () => {};
    } else {
      page.onCompose = () => { page.taskMode = false; };
    }
    await ask(state, 'Hello');
    await advance(7000);
    assert.equal(page.clicks, 0);
    assert.equal(outgoing.find(x => x.requestId === state).ok, false);
  }
});

test('does not send when Carbon changes before submission', async () => {
  const { page, advance, ask, outgoing } = fixture();
  page.onCompose = () => { page.model = 'Hydrogen'; };
  await ask('switch-to-carbon-alternative', 'Hello');
  await advance(7000);
  assert.equal(page.clicks, 0);
  assert.equal(outgoing.find(x => x.requestId === 'switch-to-carbon-alternative').ok, false);
  assert.match(outgoing.find(x => x.requestId === 'switch-to-carbon-alternative').text, /Carbon/i);
});

test('relays the usual content push once without waiting for a status poll', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  page.dropPush = false;
  page.onClick = () => addTurn('Current question', 'Answer');
  await ask('normal', 'Current question');
  await advance(5_000);
  const replies = outgoing.filter((result) => result.requestId === 'normal');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'Answer');
  assert.ok(replies[0].at < 3_000);
});

test('ignores the previous answer even if Gemini reuses its node in the current turn', async () => {
  const { page, addTurn, element, advance, ask, outgoing } = fixture();
  const previous = addTurn('Previous question', 'Previous answer');
  let current;
  page.onClick = () => { current = addTurn('Current question'); current.model = previous.model; };
  await ask('stale-answer', 'Current question');
  await advance(75_000);
  assert.equal(outgoing.find((entry) => entry.requestId === 'stale-answer'), undefined);
  current.model = element('Current answer');
  await advance(3_000);
  assert.equal(outgoing.find(entry => entry.requestId === 'stale-answer')?.text, 'Current answer');
  assert.equal(page.clicks, 1);
});

test('fails fast when the click is never confirmed, without clicking again', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  addTurn('Previous question', 'Previous answer');
  await ask('unconfirmed', 'Current question');
  await advance(18_000);
  const result = outgoing.find((entry) => entry.requestId === 'unconfirmed');
  assert.equal(result.ok, false);
  assert.match(result.text, /submitting.*within 15s.*Submission is uncertain/);
  assert.equal(page.clicks, 1);
});

test('project submission stays pending for a delayed bound turn without resending', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  const id = '54d37688-b758-42fa-b96d-e7c8c6e99931';
  const prompt = '@Local Projects bindingId="' + id + '"';
  await ask('delayed-binding', prompt, 's', id);
  await advance(34_000);
  assert.equal(outgoing.some(result => result.requestId === 'delayed-binding'), false);
  const turn = addTurn(prompt.slice(1), 'bound answer');
  await advance(6000);
  assert.equal(outgoing.some(result => result.requestId === 'delayed-binding'), false);
  turn.finished = {};
  await advance(3_000);
  assert.equal(outgoing.find(result => result.requestId === 'delayed-binding')?.text, 'bound answer');
  assert.equal(page.clicks, 1);
});

test('confirmed research can queue silently then generate without text changes beyond all old deadlines', async () => {
  const { page, addTurn, element, advance, ask, outgoing, heartbeats } = fixture();
  let turn;
  page.onClick = () => { turn = addTurn('Current question'); };
  await ask('research', 'Current question');
  await advance(180_000);
  page.generating = true;
  await advance(720_000);
  const results = () => outgoing.filter(entry => entry.requestId === 'research' && 'ok' in entry);
  assert.deepEqual(results(), []);
  const beats = heartbeats.filter(entry => entry.requestId === 'research');
  assert.ok(beats.some(entry => entry.at < 120_000) && beats.some(entry => entry.at >= 780_000));
  turn.model = element('Research finished');
  page.generating = false;
  await advance(3_000);
  assert.equal(results().length, 1);
  assert.equal(results()[0].text, 'Research finished');
  assert.equal(page.clicks, 1);
});

test('recognizes visible thinking progress during a long generation', async () => {
  const { page, addTurn, element, advance, ask, outgoing } = fixture();
  let turn;
  page.onClick = () => {
    turn = addTurn('Current question', '');
    turn.model = element();
    turn.thought = element('Reading source file');
    turn.model.querySelectorAll = (selector) => selector.includes('thinking-overlay') ? [turn.thought] : [];
    page.generating = true;
  };
  await ask('slow', 'Current question');
  await advance(115_000);
  turn.thought.innerText = 'Comparing the changes';
  await advance(115_000);
  turn.thought.innerText = 'Drafting the review';
  await advance(100_000);
  assert.equal(outgoing.find((entry) => entry.requestId === 'slow'), undefined);
  turn.thought.innerText = '';
  turn.model.innerText = 'Final review';
  page.generating = false;
  await advance(3_000);
  const result = outgoing.find((entry) => entry.requestId === 'slow');
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Final review');
  assert.equal(page.clicks, 1);
});

test('reports a disconnected content script instead of waiting for the hard limit', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  page.loseStatus = true;
  page.dropAck = true;
  page.onClick = () => addTurn('Current question');
  await ask('disconnected', 'Current question');
  await advance(15_000);
  const result = outgoing.find((entry) => entry.requestId === 'disconnected');
  assert.equal(result.ok, false);
  assert.match(result.text, /dispatching.*unreachable for 15s.*Tab disconnected/);
  assert.equal(page.clicks, 1);
});

test('confirmed turn survives a status outage and slow replies; recovers the existing result once', async () => {
  const { page, addTurn, element, advance, ask, outgoing } = fixture();
  let turn;
  page.onClick = () => { turn = addTurn('Current question'); page.generating = true; };
  await ask('recover', 'Current question');
  await advance(6_000);
  page.loseStatus = true;
  await advance(42_000);
  turn.model = element('Already completed on the web');
  page.generating = false;
  await advance(6_000);
  assert.equal(outgoing.some(r => r.requestId === 'recover'), false);
  page.loseStatus = false;
  page.statusDelay = 14_000;
  await advance(24_000);
  const replies = outgoing.filter(r => r.requestId === 'recover');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'Already completed on the web');
  assert.equal(page.clicks, 1);
});

test('parallel sessions keep distinct tabs and deliver in reverse order while one loses contact', async () => {
  const {page, ask, advance, outgoing} = fixture({parallelTabs: true, openTabs: [1, 2].map(id => ({ id, url: 'https://gemini.google.com/app' }))});
  const turns = new Map();
  page.tabMessage = (tabId, message, now) => {
    const {requestId} = message;
    if (message.action === 'inject') {
      assert.ok(!turns.has(tabId));
      turns.set(tabId, requestId);
    }
    assert.equal(turns.get(tabId), requestId);
    if (requestId === 'a' && now > 6_000 && now < 60_000) throw Error('Tab busy');
    const done = now >= (requestId === 'a' ? 60_000 : 18_000);
    return {requestId, phase: done ? 'completed' : 'generating', observedAt: now, lastProgressAt: now,
      result: done ? {requestId, ok: true, text: 'reply ' + requestId} : undefined};
  };
  await Promise.all([ask('a', 'first', 'session-a'), ask('b', 'second', 'session-b')]);
  await advance(65_000);
  assert.equal(turns.size, 2);
  assert.deepEqual(outgoing.filter(r => 'ok' in r).map(r => [r.requestId,r.text]), [['b','reply b'],['a','reply a']]);
});

test('persistent loss after a confirmed send returns the original chat link and no duplicate', async () => {
  const {page, addTurn, advance, ask, outgoing} = fixture();
  page.onClick = () => { addTurn('Current question'); page.generating = true; };
  await ask('unconfirmed-result', 'Current question');
  await advance(6_000);
  page.loseStatus = true;
  await advance(306_000);
  const replies = outgoing.filter(r => r.requestId === 'unconfirmed-result');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, false);
  assert.match(replies[0].text, /Result unconfirmed.*https:\/\/gemini\.google\.com\/app\/test/);
  assert.equal(page.clicks, 1);
});

test('times a missing confirmed turn from its disappearance after long research', async () => {
  const { page, addTurn, advance, ask, outgoing } = fixture();
  page.onClick = () => addTurn('Current question');
  await ask('turn-changed', 'Current question');
  await advance(160_000);
  addTurn('Another question', 'Unrelated answer');
  await advance(30_000);
  assert.equal(outgoing.find(entry => entry.requestId === 'turn-changed'), undefined);
  await advance(18_000);
  const result = outgoing.find(entry => entry.requestId === 'turn-changed');
  assert.equal(result.ok, false);
  assert.match(result.text, /no longer the latest turn/);
  assert.equal(page.clicks, 1);
});

test('relays a recovered response when the bridge WebSocket reconnects', async () => {
  const { page, addTurn, advance, ask, outgoing, disconnect } = fixture();
  page.onClick = () => addTurn('Current question', 'Answer');
  await ask('reconnect', 'Current question');
  disconnect();
  await advance(3_000);
  assert.equal(outgoing.find((entry) => entry.requestId === 'reconnect'), undefined);
  await advance(2_000);
  assert.equal(outgoing.find((entry) => entry.requestId === 'reconnect')?.text, 'Answer');
  assert.equal(page.clicks, 1);
});

test('account switch after composing blocks the send click', async () => {
  const { page, ask, advance, outgoing } = fixture({ dedicated: true });
  page.onCompose = () => { page.accountMatches = false; };
  await ask('account-switch', 'Hello');
  await advance(3000);
  assert.equal(page.clicks, 0);
  assert.match(outgoing.at(-1).text, /account_mismatch/);
});

test('a new dedicated dispatch skips the previous regional landing page', async () => {
  const { page, ask, advance, outgoing } = fixture({
    parallelTabs: true, dedicated: true, openTabs: [
      { id: 1, url: 'https://gemini.google.com/?hl=zh' },
      { id: 2, url: 'https://gemini.google.com/app' },
    ],
  });
  page.tabMessage = (tabId, {requestId}) => ({
    requestId, phase: 'completed', result: {requestId, ok: true, text: 'Tab ' + tabId},
  });
  await ask('retry', 'Hello', 'new-session', null, 1);
  await advance(3000);
  assert.equal(outgoing.at(-1).text, 'Tab 2');
});

test('skips a vanished owned tab and claims the surviving idle owned tab', async () => {
  const { page, ask, advance, outgoing, ownedTabIds } = fixture({
    parallelTabs: true, openTabs: [{ id: 2, url: 'https://gemini.google.com/u/1/app' }],
  });
  page.tabMessage = (tabId, message) => ({
    requestId: message.requestId, phase: 'completed',
    result: { requestId: message.requestId, ok: true, text: 'Tab ' + tabId },
  });
  await ask('ghost-tab', 'Hello', 'new-session', null, 1);
  await advance(3000);
  assert.equal(outgoing.at(-1).text, 'Tab 2');
  assert.deepEqual(ownedTabIds(), [2]);
});
