import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { test } from 'node:test';

const template = readFileSync(new URL('../tampermonkey/userscript-template.js', import.meta.url), 'utf8');
const generated = readFileSync(new URL('../tampermonkey/volume-control.user.js', import.meta.url), 'utf8');
const published = readFileSync(new URL('../website/public/tampermonkey/volume-control.user.js', import.meta.url), 'utf8');

test('generated and published userscripts are byte-identical', () => {
  assert.equal(published, generated);
});

test('Tampermonkey metadata requests the required APIs and sandbox', () => {
  assert.match(template, /^\/\/ @grant\s+GM_addElement$/m);
  assert.match(template, /^\/\/ @sandbox\s+JavaScript$/m);
});

test('engine injection prefers CSP-aware GM_addElement and retains a fallback', () => {
  assert.match(template, /GM_addElement\('script'/);
  assert.match(template, /inline engine injection failed/);
});

test('Shadow DOM styles use GM_addElement and stylesheet fallback', () => {
  assert.match(template, /GM_addElement\(shadow, 'style'/);
  assert.match(template, /shadow\.adoptedStyleSheets = \[sheet\]/);
});

test('UI remains visible, retries failed early mounts, and keeps the fallback popup interactive', () => {
  assert.match(template, /host\.style\.visibility = 'visible'/);
  assert.match(template, /uiRetryTimer = setInterval/);
  assert.match(template, /if \(styleFailureReported\)/);
  assert.match(template, /Could not mount the floating UI/);
});

test('generated userscript has no unresolved build placeholders and parses', () => {
  assert.doesNotMatch(generated, /__ENGINE_SOURCE__|__POPUP_CSS__|__VERSION__/);
  assert.match(generated, /@version\s+\d+(?:\.\d+){1,3}/);
  new Script(generated, { filename: 'volume-control.user.js' });
});


test('userscript exposes a hide button and Alt+Shift+H overlay visibility toggle', () => {
  assert.match(template, /id="hide-overlay"/);
  assert.match(template, /toggleOverlayVisibility/);
  assert.match(template, /key === 'h' \|\| key === 'H'/);
  assert.match(template, /Toggle Volume Control overlay visibility/);
});
