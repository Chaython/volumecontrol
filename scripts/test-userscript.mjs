import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext, Script } from 'node:vm';
import { test } from 'node:test';

const template = readFileSync(new URL('../tampermonkey/userscript-template.js', import.meta.url), 'utf8');
const generated = readFileSync(new URL('../tampermonkey/volume-control.user.js', import.meta.url), 'utf8');
const published = readFileSync(new URL('../website/public/tampermonkey/volume-control.user.js', import.meta.url), 'utf8');
const harness = readFileSync(new URL('../website/public/tampermonkey/test-harness.html', import.meta.url), 'utf8');
const pageAudioHook = readFileSync(new URL('../page-audio-hook.js', import.meta.url), 'utf8');

test('generated and published userscripts are byte-identical', () => {
  assert.equal(published, generated);
});

test('extension and Tampermonkey History wrappers always use the native History receiver', () => {
  for (const source of [pageAudioHook, generated]) {
    assert.match(source, /Reflect\.apply\(original, history, arguments\)/);
    assert.doesNotMatch(source, /original\.apply\(this, arguments\)/);
  }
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

test('Tampermonkey URL and access-list matching covers wildcard, port, and legacy clip entries', () => {
  const start = template.indexOf('    function canonicalHost(host)');
  const end = template.indexOf('    function gmKeys()', start);
  assert.ok(start >= 0 && end > start, 'userscript matching helpers must have stable boundaries');
  const context = {
    URL,
    HOST: 'www.example.com',
    MULTI_LABEL_PUBLIC_SUFFIXES: new Set(['co.uk', 'github.io', 'gitlab.io', 'vercel.app'])
  };
  runInNewContext(template.slice(start, end), context);

  assert.equal(context.entryMatchesUrl('*.example.com', 'https://sub.example.com/'), true);
  assert.equal(context.entryMatchesUrl('*.example.com', 'https://example.com/'), false);
  assert.equal(context.entryMatchesUrl('example.com/videos/*', 'https://example.com/videos'), true);
  assert.equal(context.entryMatchesUrl('example.com/videos/*', 'https://example.com/videos/a/b'), true);
  assert.equal(context.entryMatchesUrl('example.com/*/season/*', 'https://example.com/show/season/1'), true);
  assert.equal(context.entryMatchesUrl('www.tv', 'https://www.tv/'), true);
  assert.equal(context.entryMatchesUrl('www.tv', 'https://example.tv/'), false);
  assert.equal(context.entryMatchesUrl('co.uk', 'https://example.co.uk/'), false);
  assert.equal(context.entryMatchesUrl('github.io', 'https://owner.github.io/'), false);
  assert.equal(context.isPublicSuffixDomain('co.uk/path'), true);
  assert.equal(context.isPublicSuffixDomain('github.io'), true);
  assert.equal(context.isPublicSuffixDomain('owner.github.io'), false);
  assert.equal(context.entryMatchesUrl('localhost:3000', 'http://localhost:3000/'), true);
  assert.equal(context.entryMatchesUrl('localhost:3000', 'http://localhost:3001/'), false);
  assert.equal(context.entryMatchesUrl(
    'www.twitch.tv/*/clip/*',
    'https://www.twitch.tv/clip/SomeClipId'
  ), true);
  assert.equal(context.isUrlRememberedByEntry(
    'http://localhost:3001/',
    'localhost:3000'
  ), false);
  assert.equal(context.isUrlRememberedByEntry(
    'http://localhost:3000/',
    'localhost:3000'
  ), true);
  assert.equal(context.getSiteSettingsKey(
    { 'localhost:3000': { volume: 1 } },
    'http://localhost:3001/'
  ), null);
  assert.equal(context.getSiteSettingsKey({}, 'http://constructor/'), null);
  assert.equal(context.getSiteSettingsKey(
    { 'example.com/videos/*': { volume: 1 } },
    'https://example.com/videos/a/b'
  ), 'example.com/videos/*');
});

test('page hook handshake avoids a persistent page-world installation marker', () => {
  assert.doesNotMatch(pageAudioHook, /__volumeControlPageAudioHook|Symbol\.for\(['"]volume-control\.page-audio-hook/);
  assert.doesNotMatch(generated, /__volumeControlPageAudioHook|Symbol\.for\(['"]volume-control\.page-audio-hook/);
  assert.match(pageAudioHook, /postToContentScript\("hookReady"\)/);
  assert.match(template, /data\.command === 'hookReady'/);
  assert.match(template, /handshake: true/);
  assert.match(template, /if \(injectEngineInline\(\)\) sendState\(\)/);
  assert.match(template, /injectEngineSandbox\(\);\s*sendState\(\)/);
});


test('userscript exposes a hide button and Alt+Shift+H overlay visibility toggle', () => {
  assert.match(template, /id="hide-overlay"/);
  assert.match(template, /toggleOverlayVisibility/);
  assert.match(template, /key === 'h' \|\| key === 'H'/);
  assert.match(template, /Toggle Volume Control overlay visibility/);
});

test('floating UI markup is compatible with YouTube Trusted Types enforcement', () => {
  assert.match(template, /tt\.createPolicy\(trustedHTMLPolicyName/);
  assert.match(template, /createHTML: function \(value\) \{ return value; \}/);
  assert.match(template, /btn\.innerHTML = trustedHTML\(/);
  assert.match(template, /popupWrap\.innerHTML = trustedHTML\(POPUP_HTML \+ ADVANCED_HTML\)/);
  assert.equal((template.match(/\.innerHTML\s*=/g) || []).length, 2,
    'the icon and popup must be the only remaining innerHTML assignments');
  assert.doesNotMatch(template, /createPolicy\(['"]default['"]/,
    'the userscript must not install a page-wide permissive default policy');
});

test('Advanced list resets avoid HTML sinks and the harness enforces Trusted Types', () => {
  for (const list of ['advSiteList', 'advMemoryList', 'advDebugList']) {
    assert.match(template, new RegExp(list + '\\.replaceChildren\\(\\);'));
  }
  assert.doesNotMatch(template, /\.innerHTML\s*=\s*['"]['"]/);
  assert.match(harness, /Content-Security-Policy" content="require-trusted-types-for 'script'"/);
});
