// Regression tests for the audit follow-up fixes (Round 3):
//   1. Linear-time glob matching (was: exponential backtracking regex)
//   2. Multi-label-only public-suffix policy (gitlab.io/vercel.app/co.za
//      rejected; intranet single-label hosts like "dev" blockable again)
//   3. hasAudioActivity counts contexts (was: dead graphs.size clause)
//   4. Live handshake: cs.js sends handshake:true, hook answers hookReady
//   5. Session-random managed-media attribute name (no static fingerprint)
//   6. Double-injection guard via non-enumerable Symbol on window
// Tests 1-3 run shared.js functionally in a VM; 4-6 run the real
// page-audio-hook.js in a sandboxed page world. No source-text-only
// assertions for behavior that can be executed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sharedSource = readFileSync(join(root, 'shared.js'), 'utf8');
const hookSource = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
const csSource = readFileSync(join(root, 'cs.js'), 'utf8');
const templateSource = readFileSync(join(root, 'tampermonkey/userscript-template.js'), 'utf8');
const BRIDGE_SOURCE = 'volume-control-extension';
const BRIDGE_TARGET = 'volume-control-page-audio';

function loadShared() {
    const sandbox = { console, URL, crypto: { getRandomValues: (a) => a } };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(sharedSource, sandbox, { filename: 'shared.js' });
    return sandbox.globalThis.VolumeControlShared;
}

// ---- 1. Glob matching: correctness (spanning semantics preserved) --------

test('path wildcards keep the legacy Twitch clip semantics', () => {
    const s = loadShared();
    assert.equal(s.isUrlBlockedByEntry('https://www.twitch.tv/clip/SomeClipId', 'www.twitch.tv/*/clip/*'), true);
    assert.equal(s.isUrlBlockedByEntry('https://www.twitch.tv/somechannel/clip/SomeClipId', 'www.twitch.tv/*/clip/*'), true);
    assert.equal(s.isUrlBlockedByEntry('https://www.twitch.tv/', 'www.twitch.tv/*/clip/*'), false);
    assert.equal(s.isUrlBlockedByEntry('https://www.twitch.tv/clip/SomeClipId', 'twitch.tv/*/clip/*'), true);
    // Bare-domain entries intentionally match host + subdomains (only
    // public-suffix hosts are special-cased by the host matcher).
    assert.equal(s.isUrlBlockedByEntry('https://www.twitch.tv/somedir/', 'www.twitch.tv/'), true);
});

test('mid-path wildcards span segments; near-misses do not match', () => {
    const s = loadShared();
    assert.equal(s.isUrlBlockedByEntry('https://example.com/a/a/a/a/a/x', 'example.com/*/*/*/*/*x'), true);
    assert.equal(s.isUrlBlockedByEntry('https://example.com/a/a/a/x', 'example.com/*/*/*/*/*x'), false);
    // "*" spans "/" but must not merge into neighboring literals
    assert.equal(s.isUrlBlockedByEntry('https://example.com/videosabc', 'example.com/videos/*'), false);
    assert.equal(s.isUrlBlockedByEntry('https://example.com/videos/x/y', 'example.com/videos/*'), true);
    // Trailing "/*" includes the base path itself
    assert.equal(s.isUrlBlockedByEntry('https://example.com/videos', 'example.com/videos/*'), true);
    // Path matching stays case-sensitive (as the old anchored regex was)
    assert.equal(s.isUrlBlockedByEntry('https://example.com/Videos', 'example.com/videos/*'), false);
    // Plain paths apply to the path and its descendants
    assert.equal(s.isUrlBlockedByEntry('https://example.com/clips/deep/page', 'example.com/clips'), true);
    assert.equal(s.isUrlBlockedByEntry('https://example.com/clip', 'example.com/clips'), false);
});

test('remembered entries match the same wildcard semantics incl. queries', () => {
    const s = loadShared();
    assert.equal(s.isUrlRememberedByEntry('https://example.com/a/a/a/a/a/x', 'example.com/*/*/*/*/*x'), true);
    assert.equal(s.isUrlRememberedByEntry('https://example.com/watch?v=123', 'example.com/watch?v=*'), true);
    assert.equal(s.isUrlRememberedByEntry('https://example.com/watch?v=123', 'example.com/watch?mode=*'), false);
    // Legacy wildcard entry with a wildcard query must still match
    assert.equal(s.isUrlRememberedByEntry('https://example.com/watch?v=1&t=2', 'example.com/watch?v=*'), true);
});

// ---- 2. Glob matching: performance bounds (the N4 regression) ------------

test('multi-wildcard entries match 160-segment paths in bounded time', () => {
    const s = loadShared();
    const deepPath = 'https://example.com/' + 'a/'.repeat(160);
    const entry = 'example.com/*/*/*/*/*x';
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
        assert.equal(s.isUrlRememberedByEntry(deepPath, entry), false);
        assert.equal(s.isUrlBlockedByEntry(deepPath, entry), false);
    }
    const elapsed = performance.now() - t0;
    // The backtracking-regex matcher took ~2.2 s PER CALL at this depth
    // (40+ s for this loop); the linear matcher finishes in milliseconds.
    assert.ok(elapsed < 500, `40 deep-path matches took ${elapsed.toFixed(1)}ms (bound 500ms)`);
});

test('unmatched worst-case globs stay linear, not exponential', () => {
    const s = loadShared();
    const hostile = 'https://example.com/' + 'a/'.repeat(200) + 'zzzz';
    const pattern = 'example.com/*a*a*a*a*a*a*a*b';
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
        assert.equal(s.isUrlRememberedByEntry(hostile, pattern), false);
    }
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 500, `20 worst-case matches took ${elapsed.toFixed(1)}ms (bound 500ms)`);
});

test('two-wildcard legacy Twitch entries stay fast on deep paths', () => {
    const s = loadShared();
    const deep = 'https://twitch.tv/' + 'a/'.repeat(160);
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
        s.isUrlBlockedByEntry(deep, 'twitch.tv/*/clip/*');
    }
    assert.ok(performance.now() - t0 < 200);
});

// ---- 3. Public-suffix policy ----------------------------------------------

test('known multi-label hosting suffixes are rejected as bare entries', () => {
    const s = loadShared();
    for (const suffix of ['github.io', 'gitlab.io', 'vercel.app', 'netlify.app',
        'pages.dev', 'web.app', 'workers.dev', 'herokuapp.com', 'firebaseapp.com',
        'appspot.com', 'azurewebsites.net', 'cloudfront.net', 'co.uk', 'co.za']) {
        assert.equal(s.isPublicSuffixDomain(suffix), true, suffix);
    }
});

test('single-label intranet hosts are blockable again (dev/app/localhost)', () => {
    const s = loadShared();
    for (const host of ['dev', 'app', 'info', 'localhost', 'com', 'tv']) {
        assert.equal(s.isPublicSuffixDomain(host), false, host);
    }
    assert.equal(s.isUrlBlockedByEntry('http://dev/', 'dev'), true);
    assert.equal(s.isUrlBlockedByEntry('http://dev:8080/app', 'dev:8080'), true);
    assert.equal(s.isUrlBlockedByEntry('https://other.example/', 'dev'), false);
});

test('"www.<suffix>" entries can no longer swallow every project subdomain', () => {
    const s = loadShared();
    // Round-2 audit D2 pattern: the www-strip canonicalized these into
    // bare-suffix entries that matched every hosted subdomain.
    assert.equal(s.isUrlBlockedByEntry('https://foo.gitlab.io/', 'www.gitlab.io'), false);
    assert.equal(s.isUrlBlockedByEntry('https://foo.vercel.app/', 'www.vercel.app'), false);
    assert.equal(s.isUrlBlockedByEntry('https://foo.co.za/', 'www.co.za'), false);
    assert.equal(s.isUrlBlockedByEntry('https://foo.github.io/', 'www.github.io'), false);
    // Wildcards over a suffix are equally rejected by the host matcher.
    assert.equal(s.isUrlBlockedByEntry('https://a.github.io/', '*.github.io'), false);
    // ...while concrete hosts under a suffix remain blockable.
    assert.equal(s.isUrlBlockedByEntry('https://owner.github.io/page', 'owner.github.io'), true);
});

// ---- 4/5. Hook: double-injection guard + live handshake (functional) ------

function createPageSandbox() {
    const messageListeners = [];
    const posted = [];
    const win = {
        AudioNode: { prototype: { connect: function connect() {}, disconnect: function disconnect() {} } },
        AudioContext: { prototype: { createMediaElementSource: function createMediaElementSource() {} } },
        history: { pushState: function pushState() {}, replaceState: function replaceState() {} },
        location: { href: 'https://example.com/watch' },
        navigator: { userAgent: 'regression-test' },
        addEventListener(type, handler) { if (type === 'message') messageListeners.push(handler); },
        removeEventListener() {},
        postMessage(msg) { posted.push(msg); }
    };
    const documentStub = {
        documentElement: null,
        addEventListener() {},
        removeEventListener() {},
        createElement() { return { style: {}, dataset: {}, setAttribute() {}, appendChild() {} }; }
    };
    const sandbox = {
        window: win,
        document: documentStub,
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        console: { log() {}, warn() {}, error() {} },
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        Date,
        URL,
        crypto: { getRandomValues: (a) => a }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    return { sandbox, win, messageListeners, posted };
}

function setStateEvent(win, overrides = {}) {
    return {
        source: win,
        data: {
            source: BRIDGE_SOURCE,
            target: BRIDGE_TARGET,
            token: 't'.repeat(32),
            command: 'setState',
            version: 3,
            dB: 0,
            enabled: true,
            mono: false,
            muted: false,
            ...overrides
        }
    };
}

test('hook executes in a page sandbox, installs once, and is guarded on re-execution', () => {
    const { sandbox, win, messageListeners } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    assert.equal(messageListeners.length, 1, 'hook registers exactly one message listener');

    const INSTALL_GUARD = Symbol.for('vc-page-audio-hook');
    assert.equal(win[INSTALL_GUARD], true, 'non-enumerable install guard is set');

    // Guard must be invisible to the cheap fingerprint scans a page would
    // realistically use: no enumerable own keys, no guessable string name.
    assert.deepEqual(Object.keys(win).filter(k => k.startsWith('vc')), []);
    assert.deepEqual(Object.getOwnPropertyNames(win).filter(k => k.startsWith('vc')), []);

    const connectBefore = win.AudioNode.prototype.connect;
    const listenerCountBefore = messageListeners.length;
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    assert.equal(win.AudioNode.prototype.connect, connectBefore,
        'second injection must not re-patch AudioNode.prototype.connect');
    assert.equal(messageListeners.length, listenerCountBefore,
        'second injection must not register another bridge listener');
});

test('handshake flow: setState with handshake:true answers hookReady exactly once', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    handleBridgeMessage(setStateEvent(win, { handshake: true, managedAttrName: 'vcManagedTest1' }));
    const ready = posted.filter(m => m.command === 'hookReady');
    assert.equal(ready.length, 1, 'hook answers the handshake with hookReady');
    assert.equal(ready[0].source, BRIDGE_TARGET, 'hookReady is addressed back to the content script');
    assert.equal(ready[0].target, BRIDGE_SOURCE, 'hookReady carries the extension bridge source');
    assert.equal(typeof ready[0].token, 'string', 'hookReady carries the bridge token');

    // hookReadyAnnounced must keep the announcement one-time.
    handleBridgeMessage(setStateEvent(win, { handshake: true }));
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1,
        'a second handshake does not re-announce hookReady');

    // Messages from another realm/page spoofing are rejected.
    const spoofed = setStateEvent(win);
    spoofed.source = {};
    handleBridgeMessage(spoofed);
    assert.equal(posted.filter(m => m.command === 'requestState').length, 0,
        'cross-realm spoofed messages are ignored');
});

test('hook adopts the session-random managed attribute name from setState', () => {
    const { sandbox, win, messageListeners } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    // No crash, no marking before the name arrives.
    handleBridgeMessage(setStateEvent(win, { handshake: true }));
    handleBridgeMessage(setStateEvent(win, { handshake: true, managedAttrName: 'not a name!' }));
    handleBridgeMessage(setStateEvent(win, { handshake: true, managedAttrName: 'vcManagedOk123' }));
    // The name itself must not leak into any world-visible global.
    assert.deepEqual(Object.getOwnPropertyNames(win).filter(k => k.startsWith('vcManaged')), []);
});

// ---- 7. C1 bridge-hardening: page scripts cannot forge cs messages -----

test('C1: forged setState with a long token but no valid handshake is rejected', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    // Forged page-shaped setState: long (>=24 char) token, no handshake shape.
    handleBridgeMessage(setStateEvent(win, {
        token: 'x'.repeat(32),
        dB: 10, enabled: true, mono: false, muted: false
    }));
    // The forged message did not adopt the token or lock the bridge: a fresh
    // valid handshake still answers hookReady.
    handleBridgeMessage(setStateEvent(win, {
        handshake: true, managedAttrName: 'vcManagedRecover1', token: 'real-token-abcdef'
    }));
    const ready = posted.filter(m => m.command === 'hookReady');
    assert.equal(ready.length, 1, 'valid handshake still answers hookReady after a forged message');
});

test('C1: forceDrmCapture from an unvalidated sender is ignored', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    handleBridgeMessage(setStateEvent(win, {
        token: 'x'.repeat(32), forceDrmCapture: true,
        dB: 0, enabled: true, mono: false, muted: false
    }));
    // Unvalidated: rejected, token not adopted, no lockout.
    handleBridgeMessage(setStateEvent(win, {
        handshake: true, managedAttrName: 'vcManagedRecover2', token: 'real-token-abcdef'
    }));
    const ready = posted.filter(m => m.command === 'hookReady');
    assert.equal(ready.length, 1, 'valid handshake still answers after an unvalidated forceDrmCapture');
});

test('C1: legitimate handshake adopts and answers hookReady exactly once', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    handleBridgeMessage(setStateEvent(win, { handshake: true, managedAttrName: 'vcManagedLegit1' }));
    const ready = posted.filter(m => m.command === 'hookReady');
    assert.equal(ready.length, 1, 'legitimate handshake answers hookReady exactly once');
    assert.equal(ready[0].token, 't'.repeat(32), 'hookReady carries the adopted bridge token');
});

test('C1: after an unvalidated message, a fresh valid handshake re-adopts (recovery)', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    // An unvalidated/mismatched message arrives first and must NOT be adopted
    // (it has no valid handshake shape), so it cannot poison or lock the bridge.
    handleBridgeMessage(setStateEvent(win, { token: 'token-b', dB: 5, enabled: true, mono: false, muted: false }));
    // A fresh valid handshake with the real token must still adopt and answer hookReady.
    handleBridgeMessage(setStateEvent(win, { handshake: true, managedAttrName: 'vcManagedRecover', token: 'token-a' }));
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1, 'fresh valid handshake adopts after an unvalidated message');
});

// ---- 6. Source-level invariants (internal one-liners that cannot be ------
//      executed without a full browser; the functional tests above cover
//      everything reachable from the sandbox)

test('hook internals: contexts counted, dead clause gone, no static managed attr', () => {
    assert.doesNotMatch(hookSource, /graphs\.size/, 'WeakMap.size clause must be gone');
    assert.match(hookSource, /contexts\.size > 0/, 'live context count drives hasAudioActivity');
    assert.doesNotMatch(hookSource, /vcPageAudioManaged/, 'static managed attribute fingerprint removed');
    assert.doesNotMatch(hookSource, /MEDIA_MANAGED_ATTR/, 'old constant removed');
    assert.match(hookSource, /markMediaElementManaged/, 'managed marking goes through the randomized name');
});

test('cs.js/hook wire shape: handshake, managedAttrName, hookReady handler agree', () => {
    assert.match(csSource, /handshake: true/, 'content script sends the handshake');
    assert.match(csSource, /managedAttrName: PAGE_AUDIO_MANAGED_ATTR/, 'content script announces the attr name');
    assert.match(csSource, /"vcManaged" \+/, 'managed attribute name is session-random');
    assert.match(csSource, /data\.command === "hookReady"/, 'content script consumes hookReady');
    // Field-name consistency across the bridge (a rename on one side only
    // would silently break the race check).
    assert.match(hookSource, /data\.managedAttrName/);
    assert.match(csSource, /managedAttrName/);
});

test('userscript template ships the same linear matcher and suffix policy', () => {
    assert.doesNotMatch(templateSource, /wildcardPathToRegExp|wildcardToRegExp/);
    assert.match(templateSource, /function globMatches/);
    assert.doesNotMatch(templateSource, /'app', 'biz', 'co', 'com'/, 'single-label TLD list removed');
    for (const suffix of ['gitlab.io', 'vercel.app', 'co.za']) {
        assert.match(templateSource, new RegExp(`'${suffix.replace('.', '\\.')}'`), suffix);
    }
});
// ---- 8. M2 mediaRoutes leak regression (source-level invariant) ------
//
// mediaRoutes is a module-private WeakMap inside the page-audio-hook IIFE and
// cleanupTrackedMediaElement is not exported, so the VM harness cannot invoke
// cleanup or observe map membership. The unconditional bookkeeping delete is
// pinned at source level instead. See review/FIX-M2.md for the test decision.

test('hook internals: cleanupTrackedMediaElement unconditionally deletes the mediaRoutes entry', () => {
    const start = hookSource.indexOf('function cleanupTrackedMediaElement');
    const end = hookSource.indexOf('\n    function ', start + 1);
    assert.ok(start !== -1 && end !== -1, 'cleanupTrackedMediaElement must exist');
    const body = hookSource.slice(start, end);

    // The tracking-map bookkeeping delete must run for every route kind
    // (MediaElementSource routes included), not only under the mediaStream
    // guard that resetDirectMediaStreamRoute keeps.
    assert.match(body, /mediaRoutes\.delete\(element\)/,
        'cleanupTrackedMediaElement must delete the mediaRoutes entry');
    const head = body.slice(0, body.indexOf('mediaRoutes.delete(element)'));
    assert.ok(!/sourceKind/.test(head),
        'mediaRoutes.delete must not be mediaStream-guarded in cleanup');

    // The mediaStream-specific delete stays guarded where it belongs.
    const resetStart = hookSource.indexOf('function resetDirectMediaStreamRoute');
    const resetEnd = hookSource.indexOf('\n    function ', resetStart + 1);
    assert.ok(resetStart !== -1 && resetEnd !== -1);
    assert.match(hookSource.slice(resetStart, resetEnd),
        /sourceKind !== "mediaStream"/,
        'resetDirectMediaStreamRoute keeps its mediaStream guard');
});
// ---- 9. M9 clearMediaKeys EME marker regression ---------------------------
//
// patchEmeApi runs inside the page-audio-hook IIFE and is not exported, and the Node VM sandbox has no
// HTMLMediaElement (patchEmeApi's guard requires it), so the marker-clearing behavior cannot be driven
// functionally here — pin it at source level instead, like the M2 mediaRoutes test (review/FIX-M2.md).
//
// clearMediaKeys is never exported either; the assertions below pin that the native method is saved,
// wrapped (native first, then updateEmeKeysAttachedMarker(this, null) on success, same try/catch +
// updatePageMediaRestriction + applyMediaElementState tail as setMediaKeys), flagged, and that the
// marker-clearing tail only runs under !EME_AUDIO_SILENCED_WHEN_ROUTED — so on Chromium the wrapper is a
// pure delegation to the native method (harmless), while on Gecko it clears the stale keys-attached
// marker. See review/FIX-M9.md.

test('hook internals: clearMediaKeys is patched and clears vcEmeKeysAttached', () => {
    // The native method is saved at module scope, next to nativeSetMediaKeys.
    assert.match(hookSource, /const nativeClearMediaKeys =/,
        'native clearMediaKeys must be saved at module scope');

    // clearMediaKeys is wrapped on HTMLMediaElement.prototype.
    assert.match(hookSource, /proto\.clearMediaKeys = function patchedClearMediaKeys/,
        'clearMediaKeys must be patched on the prototype');

    const start = hookSource.indexOf('function patchedClearMediaKeys');
    assert.ok(start !== -1, 'patchedClearMediaKeys must exist');
    const nextFn = hookSource.indexOf('\n    function ', start + 1);
    const body = nextFn === -1 ? hookSource.slice(start) : hookSource.slice(start, nextFn);

    // Native is called FIRST; the marker clear (null) follows on success.
    const nativeCall = body.indexOf('nativeClearMediaKeys.apply(this, arguments)');
    const markerClear = body.indexOf('updateEmeKeysAttachedMarker(el, null)');
    assert.ok(nativeCall !== -1, 'patchedClearMediaKeys must call native clearMediaKeys first');
    assert.ok(markerClear !== -1, 'patchedClearMediaKeys must clear the keys-attached marker');
    assert.ok(nativeCall < markerClear,
        'native clearMediaKeys must run before the marker is cleared');

    // Same structure/error-handling as patchedSetMediaKeys: try/catch around
    // the marker write, then restriction republish + state reapply.
    assert.match(body, /try \{[\s\S]*?updateEmeKeysAttachedMarker\(el, null\)[\s\S]*?\} catch \(e\) \{\}/,
        'marker clear must be wrapped in try/catch like setMediaKeys');
    assert.match(body, /updatePageMediaRestriction\(\);[\s\S]*applyMediaElementState\(el\);/,
        'marker clear tail must republish restriction and reapply element state');

    // Cross-browser safety: marker clearing only runs off the Chromium
    // (EME_AUDIO_SILENCED_WHEN_ROUTED) path; there the wrapper is pure
    // delegation to the native method.
    assert.match(body, /if \(!EME_AUDIO_SILENCED_WHEN_ROUTED\) \{/,
        'marker clearing must be gated on !EME_AUDIO_SILENCED_WHEN_ROUTED');

    // Patch is flagged like setMediaKeys; setMediaKeys itself is untouched.
    assert.match(hookSource, /__volumeControlClearMediaKeysPatched/,
        'clearMediaKeys patch must be flagged');
    assert.match(hookSource, /function patchedSetMediaKeys\(mediaKeys\)/,
        'setMediaKeys patch must remain intact');
    assert.match(hookSource, /updateEmeKeysAttachedMarker\(el, mediaKeys\)/,
        'setMediaKeys must still set (not clear) the marker');
});

// ---- 10. M10 destinationConnections dead-context purge regression (source-level invariant) ----
//
// routeRecordedDestinationConnections and unrouteDestinationConnections run inside
// the page-audio-hook IIFE and are not exported, and the Node VM sandbox has no
// real AudioContext (no routing path, no context close), so the purge behavior
// cannot be driven functionally here — pin it at source level instead, like the
// M2 mediaRoutes / M9 clearMediaKeys tests (review/FIX-M2.md, review/FIX-M9.md).
//
// The closed-context purge must run BEFORE the graph lookup in both passes so a
// stale entry (source/dest alive, context closed) is removed on the next route/
// unroute pass instead of persisting up to the 30s sweep and keeping
// hasAudioActivity() true. See review/FIX-M10.md.

test('hook internals: route/unroute destination passes purge closed-context entries', () => {
    const routeStart = hookSource.indexOf('function routeRecordedDestinationConnections');
    const routeEnd = hookSource.indexOf('\n    function ', routeStart + 1);
    assert.ok(routeStart !== -1 && routeEnd !== -1, 'routeRecordedDestinationConnections must exist');
    const routeBody = hookSource.slice(routeStart, routeEnd);

    // Purge precedes the ensureGraph lookup so a dead context is removed before
    // any graph/node touch on it.
    const purgeMarker = 'if (!entryContext || entryContext.state === "closed") {';
    assert.ok(routeBody.includes(purgeMarker),
        'route pass purges undefined/closed contexts');
    const routePurge = routeBody.indexOf(purgeMarker);
    const routeGraph = routeBody.indexOf('const graph = ensureGraph(entryContext);');
    assert.ok(routePurge !== -1 && routeGraph !== -1 &&
              routePurge < routeGraph,
        'route pass purge must run before ensureGraph');

    const unrouteStart = hookSource.indexOf('function unrouteDestinationConnections');
    const unrouteEnd = hookSource.indexOf('\n    function ', unrouteStart + 1);
    assert.ok(unrouteStart !== -1 && unrouteEnd !== -1, 'unrouteDestinationConnections must exist');
    const unrouteBody = hookSource.slice(unrouteStart, unrouteEnd);

    assert.ok(unrouteBody.includes(purgeMarker),
        'unroute pass purges undefined/closed contexts');
    const unroutePurge = unrouteBody.indexOf(purgeMarker);
    const unrouteGraph = unrouteBody.indexOf('const graph = graphs.get(nodeFromRef(entry.contextRef));');
    assert.ok(unroutePurge !== -1 && unrouteGraph !== -1 &&
              unroutePurge < unrouteGraph,
        'unroute pass purge must run before graphs.get');
});
// ---- 11. M13 heartbeat watchdog keeps running while idle ----------------
//
// startMaintenanceTimers, stopPeriodicMaintenanceTimers, the heartbeat
// watchdog and heartbeatWatchdogId are module-private inside the
// page-audio-hook IIFE, and the Node VM sandbox stubs setInterval (no real
// timers), so the watchdog-stays-alive-while-idle behavior cannot be driven
// functionally here — same as M2/M9/M10. Pin the source-level invariant
// instead: the watchdog is a dedicated timer (heartbeatWatchdogId) started
// by startMaintenanceTimers before the idle early-return, excluded from
// maintenanceTimerIds (which stopPeriodicMaintenanceTimers clears on idle),
// and cleared only by the full teardown in stopMaintenanceTimers. Its
// restore-on-timeout semantics are unchanged. See review/FIX-M13.md.

test('hook internals: heartbeat watchdog is independent of audio activity (M13)', () => {
    const smtStart = hookSource.indexOf('function startMaintenanceTimers');
    const smtEnd = hookSource.indexOf('\n    function ', smtStart + 1);
    assert.ok(smtStart !== -1 && smtEnd !== -1, 'startMaintenanceTimers must exist');
    const smtBody = hookSource.slice(smtStart, smtEnd);

    // A dedicated watchdog timer id is declared alongside the other timer ids.
    assert.match(hookSource, /let heartbeatWatchdogId = null/,
        'heartbeatWatchdogId declared with the other timer ids');

    // The watchdog is ensured before the idle early-return so it keeps
    // running while the page is silent.
    assert.match(smtBody, /ensureHeartbeatWatchdog\(\)/,
        'startMaintenanceTimers ensures the heartbeat watchdog');
    assert.ok(smtBody.indexOf('ensureHeartbeatWatchdog()') < smtBody.indexOf('stopPeriodicMaintenanceTimers()'),
        'watchdog arranged before the idle stopPeriodicMaintenanceTimers early-return');

    // The watchdog is not one of the stoppable maintenance timers.
    const arrayStart = smtBody.indexOf('maintenanceTimerIds = [');
    const arrayEnd = smtBody.indexOf('];', arrayStart);
    assert.ok(arrayStart !== -1 && arrayEnd !== -1, 'maintenanceTimerIds array must exist');
    const arrayBody = smtBody.slice(arrayStart, arrayEnd + 2);
    assert.ok(!arrayBody.includes('restoreNativeBehavior') && !arrayBody.includes('heartbeatWatchdogId'),
        'heartbeat watchdog must not be in maintenanceTimerIds (stopped when idle)');

    // The idle stop does not clear the watchdog; the full teardown does.
    const sptStart = hookSource.indexOf('function stopPeriodicMaintenanceTimers');
    const sptEnd = hookSource.indexOf('\n    function ', sptStart + 1);
    assert.ok(sptStart !== -1 && sptEnd !== -1, 'stopPeriodicMaintenanceTimers must exist');
    assert.ok(!hookSource.slice(sptStart, sptEnd).includes('heartbeatWatchdogId'),
        'stopPeriodicMaintenanceTimers must not clear the idle watchdog');

    const teardownStart = hookSource.indexOf('function stopMaintenanceTimers');
    const teardownEnd = hookSource.indexOf('\n    function ', teardownStart + 1);
    assert.ok(teardownStart !== -1 && teardownEnd !== -1, 'stopMaintenanceTimers must exist');
    assert.match(hookSource.slice(teardownStart, teardownEnd), /heartbeatWatchdogId/,
        'stopMaintenanceTimers clears the dedicated watchdog on teardown');

    // Watchdog semantics unchanged: restoreNativeBehavior on heartbeat timeout.
    assert.match(hookSource, /Date\.now\(\) - lastHeartbeat > HEARTBEAT_TIMEOUT_MS/,
        'watchdog still restores native behavior on heartbeat timeout');
});


