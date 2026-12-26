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

test('minified userscript keeps header, parses, and is smaller than unminified', () => {
  const minified = readFileSync(new URL('../tampermonkey/volume-control.min.user.js', import.meta.url), 'utf8');
  assert.match(minified, /^\/\/ ==UserScript==/);
  assert.match(minified, /\/\/ ==\/UserScript==/);
  assert.match(minified, /@version\s+\d+(?:\.\d+){1,3}/);
  assert.match(minified, /function handleBridgeMessage\(event\)/);
  assert.ok(minified.length < generated.length, 'minified should be smaller than unminified');
  new Script(minified, { filename: 'volume-control.min.user.js' });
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

test('hotkeys ignore editable targets inside the floating UI shadow root', () => {
  const start = template.indexOf('    function hotkeyTargetOk(event) {');
  const end = template.indexOf("    document.addEventListener('keydown'", start);
  assert.ok(start >= 0 && end > start, 'hotkeyTargetOk must have stable boundaries');
  const context = {};
  runInNewContext(template.slice(start, end) + '\nthis.hotkeyTargetOk = hotkeyTargetOk;', context);
  const input = { tagName: 'INPUT' };
  const textarea = { tagName: 'TEXTAREA' };
  const select = { tagName: 'SELECT' };
  const editable = { tagName: 'DIV', isContentEditable: true };
  const host = { tagName: 'DIV' };
  const plain = { tagName: 'BUTTON' };
  assert.equal(context.hotkeyTargetOk({ target: input }), false);
  assert.equal(context.hotkeyTargetOk({ target: textarea }), false);
  assert.equal(context.hotkeyTargetOk({ target: select }), false);
  assert.equal(context.hotkeyTargetOk({ target: editable }), false);
  assert.equal(context.hotkeyTargetOk({ target: plain, composedPath: () => [plain, {}] }), true);
  assert.equal(context.hotkeyTargetOk({
    target: host,
    composedPath: () => [input, host, {}]
  }), false, 'shadow-DOM input retargeted to the host must still block hotkeys');
  assert.equal(context.hotkeyTargetOk({
    target: host,
    composedPath: () => [select, host, {}]
  }), false, 'shadow-DOM select retargeted to the host must block hotkeys');
  assert.equal(context.hotkeyTargetOk({ target: host, composedPath: () => [host] }), true);
  assert.equal(context.hotkeyTargetOk({ target: null }), true);
  assert.equal(context.hotkeyTargetOk(null), true);
  assert.match(template, /if \(!hotkeyTargetOk\(e\)\) return;/);
});

test('floating UI markup is compatible with YouTube Trusted Types enforcement', () => {
  assert.match(template, /tt\.createPolicy\(trustedHTMLPolicyName/);
  assert.match(template, /createHTML: function \(value\) \{ return value; \}/);
  assert.match(template, /btn\.innerHTML = trustedHTML\(/);
  assert.match(template, /popupWrap\.innerHTML = trustedHTML\(HIDE_OVERLAY_HTML \+ POPUP_HTML \+ ADVANCED_HTML\)/);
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

test('iframe state relay transmits only non-privileged audio fields and verifies sender', () => {
  assert.match(template, /var TM_FRAME_SOURCE = 'volume-control-tm-frame-relay'/);
  assert.match(template, /data\.command === 'syncState' && !IS_TOP_FRAME && event\.source === window\.parent/);
  assert.match(template, /data\.command === 'requestState' && event\.source && isDirectChildFrame\(event\.source\)/);
  assert.match(template, /data\.command === 'reportRestriction' && event\.source && isDirectChildFrame\(event\.source\)/);
  assert.match(template, /function pickRelayAudioState\(\)/);
  const start = template.indexOf('function pickRelayAudioState()');
  const end = template.indexOf('function relayStateKey', start);
  assert.ok(start >= 0 && end > start);
  const body = template.slice(start, end);
  for (const forbidden of ['forceDrmCapture', 'forceCorsCapture', 'debugMode', 'debugRouteMode', 'normalizerConfig']) {
    assert.ok(!body.includes(forbidden), `relay payload must never include ${forbidden}`);
  }
});

/**
 * Extract the live restriction + bridge relay section from userscript-template.js
 * and run it inside an isolated VM simulating a frame window.
 */
function createRelayFrame({ isTopFrame, parent = null, childFrames = [], initialState = {}, debugConfig = {}, dataset = {} }) {
  const listeners = [];
  const postedToSelf = [];
  const postedToParent = [];
  const timers = [];
  let nextTimerId = 1;
  let notifyCount = 0;
  let heartbeatStarts = 0;

  const win = {
    frames: childFrames,
    closed: false,
    parent: isTopFrame ? null : parent,
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    },
    postMessage(msg) {
      postedToSelf.push(structuredClone(msg));
    }
  };
  if (isTopFrame) win.parent = win;

  const start = template.indexOf('    var localEngineRestriction = ');
  const end = template.indexOf('    // ============================================================= engine', start);
  assert.ok(start >= 0 && end > start, 'relay/restriction section boundaries must remain intact');

  const actionsStart = template.indexOf('    // ============================================================= actions');
  const actionsEnd = template.indexOf('    // ============================================================= UI (top frame)', actionsStart);
  assert.ok(actionsStart >= 0 && actionsEnd > actionsStart, 'actions section boundaries must remain intact');

  const snippet = template
    .slice(start, end)
    .replace("var PAGE_BRIDGE_TOKEN = makeToken();", "var PAGE_BRIDGE_TOKEN = 'test-token';")
    + '\n'
    + template.slice(actionsStart, actionsEnd);

  const storeWrites = [];
  const store = {
    set(key, val) { storeWrites.push({ op: 'set', key, val: structuredClone(val) }); },
    del(key) { storeWrites.push({ op: 'del', key }); }
  };

  const context = {
    IS_TOP_FRAME: isTopFrame,
    MIN_DB: -32,
    MAX_DB: 32,
    BRIDGE_SOURCE: 'volume-control-extension',
    BRIDGE_TARGET: 'volume-control-page-audio',
    BRIDGE_VERSION: 3,
    HEARTBEAT_MS: 3000,
    SITE_PREFIX: 'vc-site:',
    NORMALIZER_PREFIX: 'vc-normalizer:',
    PAGE_URL: isTopFrame ? 'https://top.example/watch' : 'https://embed.example/player',
    siteSettings: { remember: true },
    siteSettingsKey: isTopFrame ? 'top.example' : 'embed.example',
    remembered: true,
    store,
    bestSaveKey(prefix) {
      return prefix === 'vc-site:'
        ? (isTopFrame ? 'top.example' : 'embed.example')
        : (isTopFrame ? 'top.example' : 'embed.example');
    },
    BOOST_LIMIT_NOTES: {
      restricted: 'DRM restricted',
      'cross-origin': 'CORS restricted',
      'native-route': 'Native route',
      fallback: 'Fallback restricted'
    },
    state: {
      enabled: true,
      dB: 0,
      mono: false,
      muted: false,
      normalizerEnabled: false,
      ...initialState
    },
    normalizerConfig: { mode: 'music' },
    effectiveDebugConfig() {
      return {
        debugMode: false,
        forceDrmCapture: false,
        forceCorsCapture: false,
        debugRouteMode: 'auto',
        ...debugConfig
      };
    },
    normalizeDb(v) {
      const n = Math.round(Number(v));
      if (!Number.isFinite(n)) return 0;
      return Math.max(-32, Math.min(32, n));
    },
    window: win,
    document: { documentElement: { dataset } },
    notifyUI() { notifyCount++; },
    startHeartbeat() { heartbeatStarts++; },
    reevaluateForLocation() {},
    clearInterval() {},
    clearTimeout(id) {
      const t = timers.find((entry) => entry.id === id);
      if (t) t.cleared = true;
    },
    setTimeout(fn, delay) {
      const entry = { id: nextTimerId++, fn, delay, cleared: false, ran: false };
      timers.push(entry);
      return entry.id;
    },
    Number,
    Boolean,
    Math
  };

  if (!isTopFrame && parent) {
    win.parent = {
      postMessage(msg) {
        postedToParent.push(structuredClone(msg));
        if (parent.dispatch) parent.dispatch({ source: win, data: msg });
      }
    };
  }

  runInNewContext(snippet, context);

  return {
    win,
    context,
    postedToSelf,
    postedToParent,
    timers,
    get notifyCount() { return notifyCount; },
    get heartbeatStarts() { return heartbeatStarts; },
    storeWrites,
    dispatch(event) {
      for (const fn of listeners) fn(event);
    },
    runNextTimer() {
      const t = timers.find((entry) => !entry.cleared && !entry.ran);
      if (!t) return null;
      t.ran = true;
      t.fn();
      return t;
    }
  };
}

function sendSync(frame, overrides = {}) {
  frame.dispatch({
    source: frame.win.parent,
    data: {
      source: 'volume-control-tm-frame-relay',
      command: 'syncState',
      enabled: true,
      dB: 0,
      mono: false,
      muted: false,
      normalizerEnabled: false,
      ...overrides
    }
  });
}

test('top → child → grandchild syncState relays non-privileged fields and deduplicates unchanged updates', () => {
  const grandchildMessages = [];
  const grandchildWin = {
    closed: false,
    postMessage(msg) { grandchildMessages.push(structuredClone(msg)); }
  };
  const child = createRelayFrame({
    isTopFrame: false,
    parent: {},
    childFrames: [grandchildWin],
    initialState: { dB: 0 },
    debugConfig: { debugMode: true, forceDrmCapture: true, forceCorsCapture: true, debugRouteMode: 'native' }
  });
  const top = createRelayFrame({
    isTopFrame: true,
    childFrames: [child.win],
    initialState: { enabled: true, dB: 10, mono: true, muted: false, normalizerEnabled: true },
    debugConfig: { debugMode: true, forceDrmCapture: true, forceCorsCapture: true, debugRouteMode: 'auto' }
  });
  const spoofed = { closed: false, postMessage() { throw new Error('spoofed frame must not receive state'); } };

  // Child asks top via spoofed source → ignored
  top.dispatch({ source: spoofed, data: { source: 'volume-control-tm-frame-relay', command: 'requestState' } });
  // Direct child asks top → receives only the 5 non-privileged fields
  const relayedToChild = [];
  child.win.postMessage = (msg) => {
    if (msg && msg.source === 'volume-control-tm-frame-relay') relayedToChild.push(structuredClone(msg));
    else child.postedToSelf.push(structuredClone(msg));
  };
  top.dispatch({ source: child.win, data: { source: 'volume-control-tm-frame-relay', command: 'requestState' } });
  assert.equal(relayedToChild.length, 1);
  assert.deepEqual(Object.keys(relayedToChild[0]).sort(), [
    'command', 'dB', 'enabled', 'mono', 'muted', 'normalizerEnabled', 'source'
  ]);

  // Spoofed syncState sent to child from non-parent → ignored
  child.dispatch({ source: spoofed, data: relayedToChild[0] });
  assert.equal(child.postedToSelf.length, 0);
  assert.equal(grandchildMessages.length, 0);

  // Genuine syncState from parent → applies to child hook (clamped to child's native-route 0 dB) and relays to grandchild
  child.dispatch({ source: child.win.parent, data: relayedToChild[0] });
  assert.equal(child.postedToSelf.length, 1);
  assert.equal(child.postedToSelf[0].dB, 0); // local native-route clamped in child
  assert.equal(child.postedToSelf[0].mono, true);
  assert.equal(child.postedToSelf[0].normalizerEnabled, true);
  assert.equal(grandchildMessages.length, 1);
  assert.equal(grandchildMessages[0].dB, 10); // raw requested dB relayed cleanly to grandchild

  // Duplicate identical syncState from parent → deduplicated (no redundant setState or grandchild broadcast)
  child.dispatch({ source: child.win.parent, data: relayedToChild[0] });
  assert.equal(child.postedToSelf.length, 1);
  assert.equal(grandchildMessages.length, 1);

  // appliedDb in child tracks parentFrameState.dB clamped by currentLimitation().maxDb
  assert.equal(child.context.appliedDb(), 0);
});

test('child and grandchild DRM/CORS verdicts relay upward, clamp top hook to match UI, and prune detached frames', () => {
  const topDataset = {};
  const childAFrames = [];
  const childA = createRelayFrame({ isTopFrame: false, childFrames: childAFrames });
  const childB = createRelayFrame({ isTopFrame: false });
  const top = createRelayFrame({
    isTopFrame: true,
    childFrames: [childA.win, childB.win],
    initialState: { dB: 12 },
    dataset: topDataset
  });
  // Wire upward postMessage parent links and mark children synced with top
  childA.win.parent = { postMessage: (msg) => top.dispatch({ source: childA.win, data: msg }) };
  childB.win.parent = { postMessage: (msg) => top.dispatch({ source: childB.win, data: msg }) };
  sendSync(childA, { dB: 12 });
  sendSync(childB, { dB: 12 });

  const grandchild = createRelayFrame({ isTopFrame: false });
  childAFrames.push(grandchild.win);
  grandchild.win.parent = { postMessage: (msg) => childA.dispatch({ source: grandchild.win, data: msg }) };
  sendSync(grandchild, { dB: 12 });

  // Spoofed frame trying to report DRM restriction → ignored
  top.dispatch({
    source: { closed: false },
    data: { source: 'volume-control-tm-frame-relay', command: 'reportRestriction', restriction: 'restricted' }
  });
  assert.equal(top.context.currentLimitation().reason, '');

  // Child B reports cross-origin → top warns, clamps UI AND clamps top's hook to 0 dB while preserving state.dB
  childB.dispatch({
    source: childB.win,
    data: { source: 'volume-control-page-audio', target: 'volume-control-extension', token: 'test-token', command: 'pageRestrictionChanged', restriction: 'cross-origin' }
  });
  assert.equal(top.context.currentLimitation().reason, 'cross-origin');
  assert.equal(top.context.currentLimitation().maxDb, 0);
  assert.equal(top.context.appliedDb(), 0);
  assert.equal(top.context.state.dB, 12);
  assert.equal(top.postedToSelf.at(-1).dB, 0);

  // Empty top dataset must NOT clobber child-frame verdict
  topDataset.vcPageMediaRestriction = '';
  assert.equal(top.context.currentLimitation().reason, 'cross-origin');

  // Grandchild reports DRM ('restricted') → bubbles through childA to top and outranks 'cross-origin'
  grandchild.dispatch({
    source: grandchild.win,
    data: { source: 'volume-control-page-audio', target: 'volume-control-extension', token: 'test-token', command: 'pageRestrictionChanged', restriction: 'restricted' }
  });
  assert.equal(childA.context.currentLimitation().reason, 'restricted');
  assert.equal(top.context.currentLimitation().reason, 'restricted');

  // Detach childA from top.win.frames → top prunes childA and falls back to childB's 'cross-origin'
  top.win.frames.splice(0, 1);
  assert.equal(top.context.currentLimitation().reason, 'cross-origin');

  // ChildB clears restriction → top returns to unrestricted and restores +12 dB to top hook
  childB.dispatch({
    source: childB.win,
    data: { source: 'volume-control-page-audio', target: 'volume-control-extension', token: 'test-token', command: 'pageRestrictionChanged', restriction: '' }
  });
  assert.equal(top.context.currentLimitation().reason, '');
  assert.equal(top.context.currentLimitation().maxDb, 32);
  assert.equal(top.context.appliedDb(), 12);
  assert.equal(top.postedToSelf.at(-1).dB, 12);
});

test('child iframe retries requestParentFrameState, avoids pre-sync restriction leakage, and flushes restriction on syncState', () => {
  const child = createRelayFrame({ isTopFrame: false, parent: {} });
  child.context.requestParentFrameState(true);
  assert.equal(child.postedToParent.length, 1);
  assert.equal(child.postedToParent[0].command, 'requestState');
  assert.equal(child.timers.length, 1);

  // First retry fires before parent is ready
  child.runNextTimer();
  assert.equal(child.postedToParent.length, 2);

  // Restriction detected before syncState MUST NOT leak to an unverified parent page
  child.dispatch({
    source: child.win,
    data: { source: 'volume-control-page-audio', target: 'volume-control-extension', token: 'test-token', command: 'pageRestrictionChanged', restriction: 'restricted' }
  });
  assert.equal(child.postedToParent.filter((m) => m.command === 'reportRestriction').length, 0);

  // hookReady retries requestState while unsynced, still without leaking restriction
  child.dispatch({
    source: child.win,
    data: { source: 'volume-control-page-audio', target: 'volume-control-extension', token: 'test-token', command: 'hookReady' }
  });
  assert.equal(child.postedToParent.filter((m) => m.command === 'requestState').length, 3);
  assert.equal(child.postedToParent.filter((m) => m.command === 'reportRestriction').length, 0);

  // Parent responds → retry timer cleared and queued restriction is immediately flushed upward
  sendSync(child, { dB: 6 });
  assert.equal(child.context.appliedDb(), 0); // local 'restricted' clamps appliedDb to 0
  assert.equal(child.postedToParent.filter((m) => m.command === 'reportRestriction').length, 1);
  assert.equal(child.postedToParent.find((m) => m.command === 'reportRestriction').restriction, 'restricted');
  const activeTimers = child.timers.filter((t) => !t.cleared && !t.ran);
  assert.equal(activeTimers.length, 0);
});

test('synced iframe hotkeys forward frameAction to top without mutating iframe storage, and reject spoofed/invalid actions', () => {
  const childFrames = [];
  const child = createRelayFrame({ isTopFrame: false, childFrames, initialState: { dB: 0, muted: false } });
  const top = createRelayFrame({ isTopFrame: true, childFrames: [child.win], initialState: { dB: 4, muted: false, mono: false, normalizerEnabled: false } });
  const grandchild = createRelayFrame({ isTopFrame: false, initialState: { dB: 0 } });
  childFrames.push(grandchild.win);

  const forwardToTop = (msg) => top.dispatch({ source: child.win, data: msg });
  child.win.parent = { postMessage: forwardToTop };
  grandchild.win.parent = { postMessage: (msg) => child.dispatch({ source: grandchild.win, data: msg }) };

  // Wire top's child sync replies back into child for end-to-end verification
  const childRelayed = [];
  child.win.postMessage = (msg) => {
    if (msg && msg.source === 'volume-control-tm-frame-relay') childRelayed.push(structuredClone(msg));
  };
  sendSync(child, { dB: 4 });
  sendSync(grandchild, { dB: 4 });

  // Spoofed/invalid frameActions ignored
  const spoofed = { closed: false };
  top.dispatch({ source: spoofed, data: { source: 'volume-control-tm-frame-relay', command: 'frameAction', action: 'setVolume', dB: -32 } });
  top.dispatch({ source: child.win, data: { source: 'volume-control-tm-frame-relay', command: 'frameAction', action: 'bumpVolume', delta: NaN } });
  top.dispatch({ source: child.win, data: { source: 'volume-control-tm-frame-relay', command: 'frameAction', action: 'resetAll' } });
  assert.equal(top.context.state.dB, 4);
  assert.equal(top.storeWrites.length, 0);

  // Grandchild presses bumpVolume(+2), toggleMute, toggleMono, toggleNormalizer, setVolume(-3)
  grandchild.context.bumpVolume(2);
  assert.equal(top.context.state.dB, 6);
  grandchild.context.toggleMute();
  assert.equal(top.context.state.muted, true);
  grandchild.context.toggleMono();
  assert.equal(top.context.state.mono, true);
  grandchild.context.toggleNormalizer();
  assert.equal(top.context.state.normalizerEnabled, true);
  grandchild.context.setVolume(-3);
  assert.equal(top.context.state.dB, -3);

  // Child and grandchild local storage & state were NEVER mutated
  assert.equal(child.storeWrites.length, 0);
  assert.equal(grandchild.storeWrites.length, 0);
  assert.equal(grandchild.context.state.dB, 0);
  assert.equal(child.context.state.dB, 0);

  // Top persisted the real changes once per action under top.example
  const siteWrites = top.storeWrites.filter((w) => w.key === 'vc-site:top.example');
  const normWrites = top.storeWrites.filter((w) => w.key === 'vc-normalizer:top.example');
  assert.equal(siteWrites.length, 4);
  assert.equal(normWrites.length, 1);
  assert.equal(siteWrites.at(-1).val.volume, -3);
  assert.equal(siteWrites.at(-1).val.muted, true);
  assert.equal(siteWrites.at(-1).val.mono, true);
  assert.equal(normWrites[0].val.enabled, true);
});

test('pre-token dataset restriction fallback works and authenticated pageRestrictionChanged overrides it', () => {
  const dataset = { vcPageMediaRestriction: 'restricted' };
  const frame = createRelayFrame({ isTopFrame: true, initialState: { dB: 10 }, dataset });
  assert.equal(frame.context.currentLimitation().reason, 'restricted');
  assert.equal(frame.context.appliedDb(), 0);

  // Even if dataset still holds stale 'restricted', authenticated bridge message clears it authoritatively
  frame.dispatch({
    source: frame.win,
    data: { source: 'volume-control-page-audio', target: 'volume-control-extension', token: 'test-token', command: 'pageRestrictionChanged', restriction: '' }
  });
  assert.equal(frame.context.currentLimitation().reason, '');
  assert.equal(frame.context.appliedDb(), 10);
});

test('userscript hookReset immediately re-handshakes and restarts heartbeat', () => {
  const top = createRelayFrame({
    isTopFrame: true,
    initialState: { dB: 7, mono: true, muted: false, normalizerEnabled: false }
  });
  const baseHeartbeats = top.heartbeatStarts;
  top.postedToSelf.length = 0;
  top.dispatch({
    source: top.win,
    data: {
      source: 'volume-control-page-audio', target: 'volume-control-extension',
      token: 'test-token', command: 'hookReady'
    }
  });
  assert.equal(top.context.engineReady, true);
  assert.equal(top.heartbeatStarts, baseHeartbeats + 1);

  top.postedToSelf.length = 0;
  top.dispatch({
    source: top.win,
    data: {
      source: 'volume-control-page-audio', target: 'volume-control-extension',
      token: 'test-token', command: 'hookReset'
    }
  });
  assert.equal(top.context.engineReady, false);
  assert.equal(top.heartbeatStarts, baseHeartbeats + 2);
  assert.equal(top.postedToSelf.length, 1);
  assert.equal(top.postedToSelf[0].command, 'setState');
  assert.equal(top.postedToSelf[0].handshake, true);
  assert.equal(top.postedToSelf[0].token, 'test-token');
  assert.equal(top.postedToSelf[0].dB, 7);
  assert.equal(top.postedToSelf[0].mono, true);

  // Wrong-token hookReset is ignored and cannot reset engine readiness.
  top.context.engineReady = true;
  top.postedToSelf.length = 0;
  top.dispatch({
    source: top.win,
    data: {
      source: 'volume-control-page-audio', target: 'volume-control-extension',
      token: 'forged-token', command: 'hookReset'
    }
  });
  assert.equal(top.context.engineReady, true);
  assert.equal(top.postedToSelf.length, 0);
});

test('child storage resync does not spam sendState when parentFrameState owns audio fields', () => {
  assert.match(template, /if \(IS_TOP_FRAME \|\| !parentFrameState \|\| policyChanged\) sendState\(\);/);
  assert.match(template, /if \(IS_TOP_FRAME\) setInterval\(watchStorage, 5000\);/);
});

test('page-audio-hook preserves anti-crackling ramps and idle Bluetooth suspend lifecycle', () => {
  assert.match(pageAudioHook, /linearRampToValueAtTime\(targetGain, now \+ 0\.015\)/);
  assert.match(pageAudioHook, /setTargetAtTime\(target, now, gainDb < previousGainDb \? 0\.008 : 0\.035\)/);
  assert.match(pageAudioHook, /function suspendMediaContextIfIdle\(\)/);
  assert.match(pageAudioHook, /suspendContext\(mediaAudioContext/);
  assert.match(pageAudioHook, /function isLikelyDrmMedia\(element\)/);
  assert.match(pageAudioHook, /function isLikelyCrossOriginMedia\(element\)/);
});

test('userscript advanced status uses engineReady and never calls removed hookInstalled', () => {
  assert.doesNotMatch(template, /\bhookInstalled\b/);
  assert.doesNotMatch(generated, /\bhookInstalled\b/);
  assert.equal((template.match(/var installed = engineReady;/g) || []).length, 2);
});

test('userscript normalizer config preserves an explicit 0 dB max boost', () => {
  const numberStart = template.indexOf('    function normalizerNumber(');
  const loadEnd = template.indexOf('    var normalizerConfig = loadNormalizerConfig();', numberStart);
  assert.ok(numberStart >= 0 && loadEnd > numberStart);
  const configSnippet = template.slice(numberStart, loadEnd);
  const defaults = {
    mode: 'music', targetDb: -16, maxBoostDb: 12,
    ceilingDb: -1, responseMs: 600, experimentalTruePeak: false
  };
  const load = (stored) => {
    const context = {
      DEFAULT_NORMALIZER_CONFIG: defaults,
      store: { get: (key, fallback) => key === 'vc-normalizer-config' ? stored : fallback }
    };
    runInNewContext(configSnippet + '\nthis.loaded = loadNormalizerConfig();', context);
    return context.loaded;
  };
  assert.equal(load({ ...defaults, maxBoostDb: 0 }).maxBoostDb, 0);
  assert.equal(load({ ...defaults, maxBoostDb: '' }).maxBoostDb, 12);

  const commitStart = template.indexOf('        function commitAdvanced() {');
  const commitEnd = template.indexOf('        [advMode, advTarget', commitStart);
  const numEnd = template.indexOf('    function loadNormalizerConfig()', numberStart);
  assert.ok(commitStart >= 0 && commitEnd > commitStart && numEnd > numberStart);
  let saved = null;
  const commitContext = {
    advMode: { value: 'music' },
    advTarget: { value: '-16' },
    advBoost: { value: '0' },
    advCeiling: { value: '-1' },
    advResponse: { value: '600' },
    advTruePeak: { checked: false },
    normalizerConfig: null,
    store: { set(key, value) { if (key === 'vc-normalizer-config') saved = value; } },
    sendState() {},
    syncAdvanced() {}
  };
  runInNewContext(template.slice(numberStart, numEnd) + '\n' +
    template.slice(commitStart, commitEnd) + '\ncommitAdvanced();', commitContext);
  assert.equal(saved.maxBoostDb, 0);
});

test('userscript reset-site deletes every matching remembered, normalizer, and debug profile', () => {
  const matchStart = template.indexOf('    function canonicalHost(host)');
  const matchEnd = template.indexOf('    function bestSaveKey(prefix, url)', matchStart);
  const helperStart = template.indexOf('    function deleteMatchingStoredProfiles(prefix, url)');
  const helperEnd = template.indexOf('    function resetSiteSettings()', helperStart);
  assert.ok(matchStart >= 0 && matchEnd > matchStart, 'profile matching helpers must have stable boundaries');
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'reset profile helper must have stable boundaries');

  const pageUrl = 'https://www.example.com/music/song?track=1';
  const values = {
    'vc-site:example.com': { remember: true, volume: 1 },
    'vc-site:example.com/music': { remember: true, volume: 2 },
    'vc-site:example.com/music/song?track=1': { remember: true, volume: 3 },
    'vc-site:example.com/music/song?track=2': { remember: true, volume: 4 },
    'vc-site:www.example.com': { remember: true, volume: 5 },
    'vc-site:other.com': { remember: true, volume: 6 },
    'vc-normalizer:example.com': { enabled: true },
    'vc-normalizer:example.com/music': true,
    'vc-normalizer:other.com': { enabled: true },
    'vc-debug:example.com': { debugMode: true },
    'vc-debug:www.example.com': { debugMode: true },
    'vc-debug:other.com': { debugMode: true }
  };
  const deleted = [];
  const context = {
    URL,
    HOST: 'www.example.com',
    MULTI_LABEL_PUBLIC_SUFFIXES: new Set(['co.uk', 'github.io', 'gitlab.io', 'vercel.app']),
    GM_listValues: () => Object.keys(values),
    store: {
      get(key, fallback) {
        return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : fallback;
      },
      del(key) {
        deleted.push(key);
        delete values[key];
      }
    }
  };
  runInNewContext(template.slice(matchStart, matchEnd) + '\n' +
    template.slice(helperStart, helperEnd), context);
  context.deleteMatchingStoredProfiles('vc-site:', pageUrl);
  context.deleteMatchingStoredProfiles('vc-normalizer:', pageUrl);
  context.deleteMatchingStoredProfiles('vc-debug:', pageUrl);

  assert.deepEqual(deleted.sort(), [
    'vc-debug:example.com',
    'vc-debug:www.example.com',
    'vc-normalizer:example.com',
    'vc-normalizer:example.com/music',
    'vc-site:example.com',
    'vc-site:example.com/music',
    'vc-site:example.com/music/song?track=1',
    'vc-site:www.example.com'
  ].sort());
  assert.deepEqual(Object.keys(values).sort(), [
    'vc-debug:other.com',
    'vc-normalizer:other.com',
    'vc-site:example.com/music/song?track=2',
    'vc-site:other.com'
  ]);
});

test('userscript toggleRemember persists the profile and announces state through the page bridge', () => {
  const top = createRelayFrame({
    isTopFrame: true,
    initialState: { dB: 5, mono: true, muted: false, normalizerEnabled: true }
  });
  const beforeNotify = top.notifyCount;
  top.postedToSelf.length = 0;

  top.context.toggleRemember();
  assert.equal(top.context.remembered, false);
  assert.ok(top.storeWrites.some((w) => w.op === 'del' && w.key === 'vc-site:top.example'),
    'Remember-off must delete the remembered profile');
  assert.equal(top.postedToSelf.length, 1, 'Remember toggle must send the new state through the bridge');
  assert.equal(top.postedToSelf[0].command, 'setState');
  assert.equal(top.postedToSelf[0].dB, 5);
  assert.equal(top.notifyCount, beforeNotify + 1);

  top.postedToSelf.length = 0;
  top.context.toggleRemember();
  assert.equal(top.context.remembered, true);
  const restored = top.storeWrites.filter((w) => w.op === 'set' && w.key === 'vc-site:top.example').at(-1);
  assert.ok(restored, 'Remember-on must write the remembered profile');
  assert.equal(restored.val.volume, 5);
  assert.equal(restored.val.mono, true);
  assert.equal(top.postedToSelf.length, 1);
  assert.equal(top.postedToSelf[0].command, 'setState');
});

test('userscript normalizer migration preserves non-normalizer profile fields', () => {
  const matchStart = template.indexOf('    function canonicalHost(host)');
  const matchEnd = template.indexOf('    function bestSaveKey(prefix, url)', matchStart);
  const migrationStart = template.indexOf('    (function migrateNormalizerPrefs() {');
  const migrationEnd = template.indexOf('    var resolvedSite = resolveSiteSettings(PAGE_URL);', migrationStart);
  assert.ok(matchStart >= 0 && matchEnd > matchStart, 'profile matching helpers must have stable boundaries');
  assert.ok(migrationStart >= 0 && migrationEnd > migrationStart, 'normalizer migration must have stable boundaries');

  const values = {
    'vc-site:example.com': { remember: false, volume: 8, mono: true, muted: false, normalizer: true },
    'vc-site:example.com/empty': { normalizer: false },
    'vc-site:www.example.com/path': { remember: true, volume: -4, normalizer: true },
    'vc-site:other.com': { remember: true, normalizer: true },
    'vc-normalizer:other.com': { enabled: false }
  };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const store = {
    get(key, fallback) {
      return Object.prototype.hasOwnProperty.call(values, key) ? clone(values[key]) : fallback;
    },
    set(key, value) {
      values[key] = clone(value);
      return true;
    },
    del(key) {
      delete values[key];
    }
  };
  const context = {
    URL,
    HOST: 'example.com',
    MULTI_LABEL_PUBLIC_SUFFIXES: new Set(['co.uk', 'github.io', 'gitlab.io', 'vercel.app']),
    SITE_PREFIX: 'vc-site:',
    NORMALIZER_PREFIX: 'vc-normalizer:',
    GM_listValues: () => Object.keys(values),
    store
  };
  runInNewContext(template.slice(matchStart, matchEnd) + '\n' +
    template.slice(migrationStart, migrationEnd), context);

  assert.deepEqual(values['vc-site:example.com'], { remember: false, volume: 8, mono: true, muted: false });
  assert.deepEqual(values['vc-normalizer:example.com'], { enabled: true });
  assert.equal(Object.prototype.hasOwnProperty.call(values, 'vc-site:example.com/empty'), false,
    'an entry with only the migrated normalizer field should be deleted');
  assert.deepEqual(values['vc-normalizer:example.com/empty'], { enabled: false });
  assert.deepEqual(values['vc-site:www.example.com/path'], { remember: true, volume: -4 });
  assert.deepEqual(values['vc-normalizer:example.com/path'], { enabled: true });
  assert.deepEqual(values['vc-site:other.com'], { remember: true });
  assert.deepEqual(values['vc-normalizer:other.com'], { enabled: false },
    'an existing independent normalizer preference must not be overwritten');
});

test('userscript access-list writes roll back and report failure when storage is unavailable', () => {
  const storeStart = template.indexOf('    var store = {');
  const storeEnd = template.indexOf('    };', storeStart) + '    };'.length;
  const persistStart = template.indexOf('    function persistLists() {');
  const persistEnd = template.indexOf('    // shared.js canonicalizeHostname()', persistStart);
  assert.ok(storeStart >= 0 && storeEnd > storeStart, 'store definition must have stable boundaries');
  assert.ok(persistStart >= 0 && persistEnd > persistStart, 'persistLists must have stable boundaries');

  let failWrites = false;
  const storeContext = {
    GM_setValue() {
      if (failWrites) throw new Error('quota exceeded');
    }
  };
  runInNewContext(template.slice(storeStart, storeEnd) + '\nthis.store = store;', storeContext);
  assert.equal(storeContext.store.set('vc-test', { ok: true }), true);
  failWrites = true;
  assert.equal(storeContext.store.set('vc-test', { ok: true }), false);

  const persistContext = {
    LISTS_KEY: 'vc-lists',
    lists: { blocklist: [], whitelist: [], whitelistMode: false },
    store: { set: () => false }
  };
  runInNewContext(template.slice(persistStart, persistEnd) + '\nthis.persistLists = persistLists;', persistContext);
  assert.equal(persistContext.persistLists(), false);
  persistContext.store.set = () => { throw new Error('blocked'); };
  assert.equal(persistContext.persistLists(), false);
  persistContext.store.set = () => true;
  assert.equal(persistContext.persistLists(), true);

  const handlersStart = template.indexOf('        function addAccessEntry() {');
  const handlersEnd = template.indexOf('        // ---- remembered profiles', handlersStart);
  assert.ok(handlersStart >= 0 && handlersEnd > handlersStart, 'access-list handlers must have stable boundaries');
  const lists = { blocklist: ['blocked.test'], whitelist: ['allowed.test'], whitelistMode: false };
  let persistOk = true;
  let applyCalls = 0;
  const statuses = [];
  const modeHandlers = {};
  const advSiteInput = { value: '', addEventListener() {} };
  const advListMode = {
    value: 'blacklist',
    addEventListener(type, fn) { modeHandlers[type] = fn; }
  };
  const context = {
    lists,
    normalizeAccessInput: (value) => String(value || '').trim(),
    splitEntry: (entry) => ({ domain: entry, path: '' }),
    isPublicSuffixDomain: () => false,
    persistLists: () => persistOk,
    advSiteInput,
    advSiteAdd: { addEventListener() {} },
    advListMode,
    applyAccessChange: () => { applyCalls++; },
    showAccessStatus: (text) => { statuses.push(text); }
  };
  runInNewContext(template.slice(handlersStart, handlersEnd) +
    '\nthis.addAccessEntry = addAccessEntry; this.removeAccessEntry = removeAccessEntry;', context);

  persistOk = false;
  advSiteInput.value = 'new.example';
  context.addAccessEntry();
  assert.deepEqual([...lists.blocklist], ['blocked.test'], 'failed add must not leave the in-memory list mutated');
  assert.equal(advSiteInput.value, 'new.example', 'failed add should keep the input for retry');
  assert.match(statuses.at(-1), /storage is unavailable/i);
  assert.equal(applyCalls, 1, 'failed add must still resync engine/UI state');

  persistOk = true;
  context.addAccessEntry();
  assert.deepEqual([...lists.blocklist], ['blocked.test', 'new.example']);
  assert.equal(advSiteInput.value, '');
  assert.match(statuses.at(-1), /added to blocked sites/);
  assert.equal(applyCalls, 2);

  persistOk = false;
  context.removeAccessEntry('new.example');
  assert.deepEqual([...lists.blocklist], ['blocked.test', 'new.example'], 'failed removal must restore the list');
  assert.match(statuses.at(-1), /storage is unavailable/i);
  assert.equal(applyCalls, 3);
  persistOk = true;
  context.removeAccessEntry('new.example');
  assert.deepEqual([...lists.blocklist], ['blocked.test']);
  assert.equal(applyCalls, 4);

  lists.whitelistMode = true;
  advListMode.value = 'whitelist';
  persistOk = false;
  context.removeAccessEntry('allowed.test');
  assert.deepEqual([...lists.whitelist], ['allowed.test'], 'failed whitelist removal must restore the list');
  assert.equal(applyCalls, 5);
  persistOk = true;
  context.removeAccessEntry('allowed.test');
  assert.deepEqual([...lists.whitelist], []);
  assert.equal(applyCalls, 6);

  lists.whitelistMode = false;
  advListMode.value = 'whitelist';
  persistOk = false;
  modeHandlers.change();
  assert.equal(lists.whitelistMode, false, 'failed mode change must restore blacklist mode');
  assert.equal(advListMode.value, 'blacklist');
  assert.match(statuses.at(-1), /storage is unavailable/i);
  assert.equal(applyCalls, 7);

  advListMode.value = 'whitelist';
  persistOk = true;
  modeHandlers.change();
  assert.equal(lists.whitelistMode, true);
  assert.equal(applyCalls, 8);
});

test('Tampermonkey build script supports --check freshness verification and CI workflows cover all inputs', () => {
  const buildScript = readFileSync(new URL('../scripts/build-userscript.mjs', import.meta.url), 'utf8');
  assert.match(buildScript, /process\.argv\.includes\("--check"\)/);
  assert.match(buildScript, /stale artifact:/);
  const minifyScript = readFileSync(new URL('../scripts/minify-userscript.mjs', import.meta.url), 'utf8');
  assert.match(minifyScript, /process\.argv\.includes\("--check"\)/);
  assert.match(minifyScript, /stale minified artifact:/);
  const ciWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const deployWorkflow = readFileSync(new URL('../.github/workflows/deploy-website.yml', import.meta.url), 'utf8');
  const userscriptWorkflow = readFileSync(new URL('../.github/workflows/userscript.yml', import.meta.url), 'utf8');
  assert.match(ciWorkflow, /build-userscript\.mjs --check/);
  assert.match(ciWorkflow, /minify-userscript\.mjs --check/);
  assert.doesNotMatch(ciWorkflow, /Copy-Item -LiteralPath \$canonical -Destination \$published/);
  assert.match(deployWorkflow, /"scripts\/minify-userscript\.mjs"/);
  assert.match(deployWorkflow, /npm ci/);
  assert.ok(deployWorkflow.indexOf('npm ci') < deployWorkflow.indexOf('node scripts/minify-userscript.mjs --check'));
  assert.match(deployWorkflow, /build-userscript\.mjs --check/);
  assert.match(deployWorkflow, /minify-userscript\.mjs --check/);
  assert.doesNotMatch(deployWorkflow, /cp -f "\$canonical" "\$published"/);
  assert.match(userscriptWorkflow, /build-userscript\.mjs --check/);
  assert.match(userscriptWorkflow, /minify-userscript\.mjs --check/);
  assert.match(userscriptWorkflow, /test-userscript\.mjs/);
  assert.match(userscriptWorkflow, /test:eme/);
  assert.match(userscriptWorkflow, /scripts\/test-bg-sender\.mjs/);
  assert.match(userscriptWorkflow, /scripts\/test-list-removal\.mjs/);
  assert.match(userscriptWorkflow, /website\/public\/tampermonkey\/test-harness\.html/);
  assert.ok((userscriptWorkflow.match(/- "package-lock\.json"/g) || []).length >= 2,
    'userscript push and pull_request filters must include package-lock.json');
});
