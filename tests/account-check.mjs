import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../chrome-extension/content.js', import.meta.url), 'utf8');
const target = 'emrankourakis201@gmail.com';
const other = 'other@example.com';

function control(attributes, visible = true, avatar = false) {
  return {
    matches: () => avatar,
    getClientRects: () => visible ? [1] : [],
    getAttribute: key => attributes[key] || null,
  };
}

async function check(controls, labels = {}) {
  let listener;
  const document = {
    querySelectorAll: selector => controls.filter(el => el.getAttribute('aria-label')
      || (el.matches('a.mavatar-footer-left') && selector.includes('a.mavatar-footer-left[aria-labelledby]'))),
    getElementById: id => labels[id] && { textContent: labels[id] },
  };
  vm.runInNewContext(source, {
    document, location: { href: 'https://gemini.google.com/u/1/app?authuser=' + target },
    chrome: { runtime: { getManifest: () => ({version:'test'}), onMessage: { addListener(fn) { listener = fn; } } } },
  });
  return new Promise(resolve => listener({action: 'checkAccount', expected: target}, {}, resolve));
}

const oldAvatar = control({'aria-label': 'Google Account: Name (' + target + ')'});
const migrated = control({'aria-labelledby': 'account tier'}, true, true);

test('Gemini migrated avatar uses a visible link and two referenced name fragments', async () => {
  const hidden = control({'aria-label': 'Google 账号：Name (' + other + ')'}, false);
  const result = await check([hidden, migrated], {account: ' Google 账号：Name (' + target + ') ', tier: ' Ultra '});
  assert.equal(result.ok, true);
  assert.equal(result.emails.join(','), target);
  assert.equal(result.url, 'https://gemini.google.com/u/1/app');
  assert.equal((await check([oldAvatar])).ok, true);
});

test('missing, other and conflicting account evidence stays closed after authuser redirect', async () => {
  for (const [controls, labels, reason] of [
    [[migrated], {}, 'account_missing'],
    [[migrated], {account: 'Google 账号：Name (' + other + ')'}, 'account_mismatch'],
    [[oldAvatar, migrated], {account: 'Google 账号：Name (' + other + ')'}, 'account_ambiguous'],
  ]) {
    const result = await check(controls, labels);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
  }
});
