import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../chrome-extension/content.js', import.meta.url), 'utf8');

function item(label, onClick = () => {}) {
  let checked = false;
  return {
    innerText: label,
    textContent: label,
    offsetWidth: 1,
    getClientRects: () => [1],
    getAttribute(name) {
      if (name === 'aria-checked') return String(checked);
      return null;
    },
    matches: () => false,
    click() { checked = true; onClick(); },
  };
}

function button(label, selected, onClick) {
  return {
    innerText: label,
    offsetWidth: 1,
    getClientRects: () => [1],
    getAttribute(name) {
      if (name === 'aria-pressed') return String(selected());
      if (name === 'aria-label') return label;
      return null;
    },
    matches: () => false,
    click: onClick,
  };
}

test('model picker ignores the upload menu and selects Carbon from a real mode menu', async () => {
  let menuVisible = false;
  let model = 'Hydrogen';
  let currentItems = [item('上传文件...'), item('从云端硬盘添加...')];
  let taskSelected = true;
  const modelButton = {
    offsetWidth: 1,
    getClientRects: () => [1],
    click() { menuVisible = true; },
    closest: () => modelButton,
    getAttribute: () => 'Open mode picker',
  };
  const modelPill = {
    offsetWidth: 1,
    getClientRects: () => [1],
    closest: () => modelButton,
    parentElement: { closest: () => modelButton },
  };
  const task = button('Task', () => taskSelected, () => { taskSelected = true; });
  const chat = button('Chat', () => !taskSelected, () => { taskSelected = false; });
  const menu = {
    offsetWidth: 1,
    getClientRects: () => [1],
    matches: () => true,
    querySelectorAll: () => currentItems,
  };
  const document = {
    querySelector(selector) {
      if (selector === '[data-test-id="logo-pill-label-container"]') return modelPill;
      if (selector.includes('Open mode picker')) return modelButton;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'button[aria-pressed]') return [task, chat];
      if (selector === 'gem-menu, [role="menu"], [role="listbox"], md-menu, mat-menu') {
        return menuVisible ? [menu] : [];
      }
      if (selector === '*') return [];
      return [];
    },
  };
  const context = vm.createContext({
    document,
    location: { href: 'https://gemini.google.com/app/test' },
    console: { log() {}, error() {} },
    chrome: {
      runtime: {
        getManifest: () => ({ version: 'test' }),
        onMessage: { addListener() {} },
      },
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(source, context);
  context.__modelButton = modelButton;
  Object.defineProperty(context, '__model', { get: () => model });
  vm.runInContext('getModelButton = () => globalThis.__modelButton; detectGeminiMode = () => ({ model: globalThis.__model, thinkingLevel: null, extendedThinking: false }); sleep = async () => {};', context);

  const upload = await vm.runInContext('setGeminiMode("Carbon")', context);
  assert.equal(upload.ok, false);
  assert.match(upload.text, /Model menu did not open/i);

  currentItems = [item('Carbon', () => { model = 'Carbon'; })];
  menuVisible = false;
  const selected = await vm.runInContext('setGeminiMode("Carbon")', context);
  assert.equal(selected.ok, true);
  assert.match(selected.text, /Carbon/i);

  model = 'Hydrogen';
  menuVisible = false;
  currentItems = [item('Carbon', () => { model = 'Carbon'; })];
  const forced = await vm.runInContext('setGeminiMode()', context);
  assert.equal(forced.ok, true);
  assert.equal(model, 'Carbon');

  const rejected = await vm.runInContext('setGeminiMode("Hydrogen")', context);
  assert.equal(rejected.ok, false);
  assert.match(rejected.text, /Carbon is required/i);
});
