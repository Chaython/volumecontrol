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
    const intervals = new Map();
    const timeouts = new Map();
    const clock = { now: 1700000000000 };
    let nextTimerId = 1;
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
        setTimeout(fn, ms) {
            const id = nextTimerId++;
            timeouts.set(id, { fn, ms });
            return id;
        },
        clearTimeout(id) { timeouts.delete(id); },
        setInterval(fn, ms) {
            const id = nextTimerId++;
            intervals.set(id, { fn, ms });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
        // Only Date.now() is used by the hook; keep it controllable so the
        // heartbeat watchdog can be tested without real-time sleeping.
        Date: { now: () => clock.now },
        URL,
        crypto: { getRandomValues: (a) => a }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const runIntervals = () => {
        for (const [id, timer] of Array.from(intervals)) {
            if (!intervals.has(id)) continue;
            timer.fn();
        }
    };
    return { sandbox, win, messageListeners, posted, intervals, timeouts, clock, runIntervals };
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

    handleBridgeMessage(setStateEvent(win, { handshake: true }));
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

test('hook uses a fixed managed attribute name shared with cs.js', () => {
    const { sandbox, win, messageListeners } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    handleBridgeMessage(setStateEvent(win, { handshake: true }));
    assert.match(hookSource, /const MANAGED_ATTR_NAME = "vcManaged"/);
    assert.deepEqual(Object.getOwnPropertyNames(win).filter(k => k.startsWith('vcManaged')), []);
});

test('C1: active bridge rejects mismatched handshake takeover', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    handleBridgeMessage(setStateEvent(win, { handshake: true, token: 'real-token-123456' }));
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1);

    // A page script forging handshake:true with a different token while active
    // must NOT replace bridgeToken (requestState would echo the forged token).
    handleBridgeMessage(setStateEvent(win, { handshake: true, token: 'forged-token-999' }));
    handleBridgeMessage({
        source: win,
        data: { source: BRIDGE_SOURCE, target: BRIDGE_TARGET, token: 'forged-token-999', command: 'heartbeat' }
    });
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1);
    assert.equal(posted.filter(m => m.token === 'forged-token-999').length, 0);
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
        handshake: true, token: 'real-token-abcdef'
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
        handshake: true, token: 'real-token-abcdef'
    }));
    const ready = posted.filter(m => m.command === 'hookReady');
    assert.equal(ready.length, 1, 'valid handshake still answers after an unvalidated forceDrmCapture');
});

test('C1: legitimate handshake adopts and answers hookReady exactly once', () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];

    handleBridgeMessage(setStateEvent(win, { handshake: true }));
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
    handleBridgeMessage(setStateEvent(win, { handshake: true, token: 'token-a' }));
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1, 'fresh valid handshake adopts after an unvalidated message');
});

// ---- 12. Bridge reload recovery (hook watchdog + content-script retry) ----

test('disabled bridge keeps watchdog alive and recovers a stale-token content-script reload', () => {
    const { sandbox, win, messageListeners, posted, intervals, clock, runIntervals } = createPageSandbox();
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];
    const tokenA = 'a'.repeat(32);
    const tokenB = 'b'.repeat(32);
    const tokenC = 'c'.repeat(32);
    const restrictionMessages = () => posted.filter(m => m.command === 'pageRestrictionChanged');

    handleBridgeMessage(setStateEvent(win, { handshake: true, token: tokenA }));
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1);
    const restrictionCount = restrictionMessages().length;
    assert.ok(restrictionCount >= 1, 'initial handshake publishes the restriction aggregate');
    handleBridgeMessage(setStateEvent(win, { token: tokenA }));
    assert.equal(restrictionMessages().length, restrictionCount,
        'matching-token syncs do not republish the aggregate');

    // Disable/block the site: the token remains active while the controller
    // is still connected, and the lightweight watchdog must stay installed.
    handleBridgeMessage(setStateEvent(win, { token: tokenA, enabled: false }));
    assert.ok(Array.from(intervals.values()).some(t => t.ms === 2000),
        'disabled state keeps the heartbeat watchdog running');
    assert.equal(posted.filter(m => m.command === 'hookReset').length, 0);

    // A reloaded content script uses a new token; while the old bridge is
    // still active (and within the watchdog timeout) it must still be rejected
    // (preserves C1 active-bridge protection).
    handleBridgeMessage(setStateEvent(win, { handshake: true, token: tokenB, dB: 10 }));
    assert.equal(posted.filter(m => m.token === tokenB).length, 0,
        'mismatched token remains rejected while the active bridge lives');
    assert.equal(posted.filter(m => m.command === 'hookReady').length, 1);

    // A heartbeat from the still-live old controller postpones the reset.
    clock.now += 9000;
    handleBridgeMessage({
        source: win,
        data: { source: BRIDGE_SOURCE, target: BRIDGE_TARGET, token: tokenA, command: 'heartbeat' }
    });
    runIntervals();
    assert.equal(posted.filter(m => m.command === 'hookReset').length, 0,
        'live heartbeat keeps the bridge token alive');

    // The old controller is gone: watchdog restores native behavior and
    // announces hookReset with the old token before dropping it.
    clock.now += 10001;
    runIntervals();
    const resets = posted.filter(m => m.command === 'hookReset');
    assert.equal(resets.length, 1);
    assert.equal(resets[0].token, tokenA);

    // The reloaded content script's retry now adopts its token, gets hookReady
    // again, and receives the restriction aggregate republished for the new
    // controller token.
    const beforeAdopt = restrictionMessages().length;
    handleBridgeMessage(setStateEvent(win, { handshake: true, token: tokenB, dB: 10 }));
    const ready = posted.filter(m => m.command === 'hookReady');
    assert.equal(ready.length, 2, 'recovered handshake announces hookReady again');
    assert.equal(ready.at(-1).token, tokenB);
    assert.ok(restrictionMessages().length > beforeAdopt,
        'token adoption republishes the restriction aggregate');
    assert.equal(restrictionMessages().at(-1).token, tokenB);

    // C1 remains intact after recovery: another mismatched handshake cannot
    // replace the newly active token.
    handleBridgeMessage(setStateEvent(win, { handshake: true, token: tokenC }));
    assert.equal(posted.filter(m => m.token === tokenC).length, 0);
});

test('content script retries an unacknowledged handshake and immediately re-handshakes on hookReset', () => {
    const syncStart = csSource.indexOf('let lastSyncedPageAudioState = null;');
    const syncEnd = csSource.indexOf('function disableIsolatedTruePeak(reason) {', syncStart);
    const timerStart = csSource.indexOf('let pageBridgeHeartbeatInterval = null;');
    const timerEnd = csSource.indexOf('function resumeAudioContext() {', timerStart);
    const listenerStart = csSource.indexOf('// Listen for requests from the page-audio hook');
    const listenerEnd = csSource.indexOf('// Keep content script state in sync', listenerStart);
    assert.ok(syncStart >= 0 && syncEnd > syncStart, 'syncPageAudioHook section must exist');
    assert.ok(timerStart >= 0 && timerEnd > timerStart, 'bridge timer helpers must exist');
    assert.ok(listenerStart >= 0 && listenerEnd > listenerStart, 'bridge message listener must exist');

    const posted = [];
    const retryTimeouts = new Map();
    const heartbeatIntervals = new Map();
    let nextTimerId = 1;
    let messageHandler = null;
    const win = {
        location: { href: 'https://example.com/watch' },
        addEventListener(type, handler) {
            if (type === 'message') messageHandler = handler;
        },
        postMessage(msg) { posted.push(msg); }
    };
    const tc = {
        vars: {
            pageHookReady: false,
            isBlocked: false,
            dB: 12,
            mono: true,
            muted: false,
            normalizerEnabled: true,
            normalizerPeakDb: -Infinity,
            normalizerGainDb: 0
        },
        settings: {
            debugMode: false,
            normalizerConfig: { mode: 'music', targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 },
            forceDrmCapture: false,
            forceCorsCapture: false,
            debugRouteMode: 'auto'
        }
    };
    const context = {
        window: win,
        tc,
        PAGE_BRIDGE_SOURCE: BRIDGE_SOURCE,
        PAGE_BRIDGE_TARGET: BRIDGE_TARGET,
        PAGE_BRIDGE_TOKEN: 'test-token',
        PAGE_BRIDGE_HEARTBEAT_MS: 3000,
        BRIDGE_VERSION: 3,
        controlProfileReady: true,
        profileControlUrl: '',
        normalizeDb(v) {
            const n = Math.round(Number(v));
            return Number.isFinite(n) ? n : 0;
        },
        isTopFrame: () => true,
        start() {},
        runtimeSendMessage: () => Promise.resolve(),
        invalidateBoostLimitCache() {},
        reportFrameBoostLimit() {},
        setTimeout(fn, ms) {
            const id = nextTimerId++;
            retryTimeouts.set(id, { fn, ms });
            return id;
        },
        clearTimeout(id) { retryTimeouts.delete(id); },
        setInterval(fn, ms) {
            const id = nextTimerId++;
            heartbeatIntervals.set(id, { fn, ms });
            return id;
        },
        clearInterval(id) { heartbeatIntervals.delete(id); }
    };
    const script = csSource.slice(syncStart, syncEnd) + '\n' +
        csSource.slice(timerStart, timerEnd) + '\n' +
        csSource.slice(listenerStart, listenerEnd);
    vm.runInNewContext(script, context, { filename: 'cs-bridge-harness.js' });
    assert.equal(typeof messageHandler, 'function', 'content script registers bridge listener');

    const dispatch = (data) => messageHandler({ source: win, data });
    const runNextTimeout = () => {
        const [id, timer] = retryTimeouts.entries().next().value;
        retryTimeouts.delete(id);
        timer.fn();
    };

    context.syncPageAudioHook();
    assert.equal(posted.length, 1, 'initial sync posts one setState handshake');
    assert.equal(posted[0].command, 'setState');
    assert.equal(posted[0].handshake, true);
    assert.equal(posted[0].token, 'test-token');
    assert.equal(posted[0].enabled, true);
    assert.equal(posted[0].dB, 12);
    assert.equal(posted[0].mono, true);
    assert.equal(retryTimeouts.size, 1, 'unacknowledged handshake schedules a retry');

    context.syncPageAudioHook();
    assert.equal(posted.length, 1, 'unchanged state remains deduped while awaiting hookReady');

    runNextTimeout();
    assert.equal(posted.length, 2, 'retry re-sends the handshake');
    assert.equal(posted.at(-1).command, 'setState');
    assert.equal(posted.at(-1).handshake, true);
    assert.equal(retryTimeouts.size, 1, 'retry continues until hookReady arrives');

    dispatch({
        source: BRIDGE_TARGET,
        target: BRIDGE_SOURCE,
        token: 'test-token',
        command: 'hookReady'
    });
    assert.equal(tc.vars.pageHookReady, true);
    assert.equal(retryTimeouts.size, 0, 'hookReady clears the handshake retry');
    assert.equal(heartbeatIntervals.size, 1, 'hookReady starts the keepalive heartbeat');
    assert.equal(posted.at(-1).command, 'heartbeat');

    // Watchdog reset from the page hook: drop cached handshake state, resend
    // immediately, and keep retrying until the re-handshake is acknowledged.
    const beforeReset = posted.length;
    dispatch({
        source: BRIDGE_TARGET,
        target: BRIDGE_SOURCE,
        token: 'test-token',
        command: 'hookReset'
    });
    assert.equal(tc.vars.pageHookReady, false);
    assert.equal(posted.length, beforeReset + 1);
    assert.equal(posted.at(-1).command, 'setState');
    assert.equal(posted.at(-1).handshake, true);
    assert.equal(retryTimeouts.size, 1);

    context.stopPageBridgeTimers();
    assert.equal(heartbeatIntervals.size, 0);
    assert.equal(retryTimeouts.size, 0);

    // A blocked page stays silent on hookReset and must not re-handshake.
    tc.vars.isBlocked = true;
    const blockedCount = posted.length;
    dispatch({
        source: BRIDGE_TARGET,
        target: BRIDGE_SOURCE,
        token: 'test-token',
        command: 'hookReset'
    });
    assert.equal(posted.length, blockedCount, 'blocked content script does not re-handshake');
    assert.equal(retryTimeouts.size, 0);

    // Wrong-token messages cannot reset the bridge state.
    tc.vars.isBlocked = false;
    tc.vars.pageHookReady = true;
    const forgedCount = posted.length;
    dispatch({
        source: BRIDGE_TARGET,
        target: BRIDGE_SOURCE,
        token: 'forged-token',
        command: 'hookReset'
    });
    assert.equal(tc.vars.pageHookReady, true);
    assert.equal(posted.length, forgedCount);

    dispatch({
        source: BRIDGE_TARGET,
        target: BRIDGE_SOURCE,
        token: 'test-token',
        command: 'requestState'
    });
    assert.equal(posted.at(-2).command, 'setState');
    assert.equal(posted.at(-1).command, 'heartbeat');
    assert.equal(heartbeatIntervals.size, 1);
    context.stopPageBridgeTimers();
});

test('content script restarts the page bridge heartbeat after a blocked page is unblocked', async () => {
    const startStart = csSource.indexOf('async function start() {');
    const startEnd = csSource.indexOf('\nstart();', startStart);
    assert.ok(startStart >= 0 && startEnd > startStart, 'start() section must exist');

    let storage = {
        fqdns: ['example.com'],
        whitelist: [],
        whitelistMode: false,
        whitelistSeparatedV1: true,
        siteSettings: {},
        siteNormalizerSettings: {},
        normalizerDefaultEnabled: false,
        siteDebugSettings: {},
        siteDebugSettingsSeparatedV1: false,
        debugMode: false,
        forceDrmCapture: false,
        forceCorsCapture: false,
        debugRouteMode: 'auto',
        normalizerConfig: { mode: 'adaptive', targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 },
        legacyTwitchDefaultsPurged: true
    };
    const counts = { applyState: 0, stopTimers: 0, heartbeat: 0, init: 0 };
    const tc = {
        vars: {
            normalizerConfig: null,
            normalizerGainDb: 0,
            musicLevelState: null,
            normalizerPeakDb: -Infinity,
            normalizerEnabled: false,
            isBlocked: false,
            dB: 0,
            requestedDb: 0,
            mono: false,
            muted: false
        },
        settings: { debugMode: false, normalizerConfig: null }
    };
    const context = {
        browserAPI: {},
        tc,
        DEFAULT_NORMALIZER_CONFIG: {},
        storageGet: async () => storage,
        resolveControlUrl: async () => 'https://example.com/watch',
        isTopFrame: () => true,
        extractRootDomain: url => { try { return new URL(url).hostname; } catch (e) { return null; } },
        applyEffectiveDebugSettings: () => null,
        normalizeNormalizerConfig: value => value,
        getSiteSettingsKey: () => null,
        isUrlRememberedByEntry: () => false,
        isUrlBlockedByEntries: (url, entries) => entries.some(entry => url.includes(entry)),
        normalizeDb: value => value,
        log: () => {},
        applyState: () => { counts.applyState++; },
        stopPageBridgeTimers: () => { counts.stopTimers++; },
        stopFrameReporting: () => {},
        stopBoostLimitObserver: () => {},
        setupBoostLimitObserver: () => {},
        startFrameReporting: () => {},
        ensurePageBridgeHeartbeat: () => { counts.heartbeat++; },
        initWhenReady: () => { counts.init++; }
    };
    const script = 'let startGeneration = 0;\n' +
        'let controlProfileReady = false;\n' +
        'let profileControlUrl = "";\n' +
        csSource.slice(startStart, startEnd) +
        '\nthis.start = start;';
    vm.runInNewContext(script, context, { filename: 'cs-start-harness.js' });

    await context.start();
    assert.equal(tc.vars.isBlocked, true);
    assert.equal(counts.applyState, 1);
    assert.equal(counts.stopTimers, 1);
    assert.equal(counts.heartbeat, 0, 'blocked start must not start the heartbeat');
    assert.equal(counts.init, 0);

    storage = { ...storage, fqdns: [] };
    await context.start();
    assert.equal(tc.vars.isBlocked, false);
    assert.equal(counts.applyState, 2);
    assert.equal(counts.heartbeat, 1, 'unblocked start must restart the page bridge heartbeat');
    assert.equal(counts.init, 1);
});

test('hook preserves and chains page history wrappers across enable and exclusion', async () => {
    const { sandbox, win, messageListeners, posted } = createPageSandbox();
    const calls = [];
    const pagePushState = function pagePushState() {
        calls.push({ method: 'pushState', receiver: this, args: Array.from(arguments) });
        return 'page-push';
    };
    const pageReplaceState = function pageReplaceState() {
        calls.push({ method: 'replaceState', receiver: this, args: Array.from(arguments) });
        return 'page-replace';
    };
    win.history.pushState = pagePushState;
    win.history.replaceState = pageReplaceState;
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    const handleBridgeMessage = messageListeners[0];
    const token = 'p'.repeat(32);

    handleBridgeMessage(setStateEvent(win, { handshake: true, token }));
    assert.equal(win.history.pushState.name, 'patchedHistoryMethod');
    assert.equal(win.history.replaceState.name, 'patchedHistoryMethod');

    assert.equal(win.history.pushState({ page: 1 }, '', '/next'), 'page-push');
    assert.equal(win.history.replaceState({ page: 2 }, '', '/current'), 'page-replace');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].receiver, win.history, 'page wrapper keeps the History receiver');
    assert.deepEqual(calls[0].args, [{ page: 1 }, '', '/next']);
    assert.deepEqual(calls[1].args, [{ page: 2 }, '', '/current']);
    await Promise.resolve();
    const navMessages = posted.filter(m => m.command === 'locationChanged');
    assert.equal(navMessages.length, 2, 'hook still announces SPA navigation');

    // Excluding restores the page's own wrappers rather than clobbering
    // them with the native History methods.
    handleBridgeMessage(setStateEvent(win, { token, enabled: false }));
    assert.equal(win.history.pushState, pagePushState);
    assert.equal(win.history.replaceState, pageReplaceState);

    // A page wrapper installed after our wrapper must survive disable.
    handleBridgeMessage(setStateEvent(win, { token, enabled: true }));
    const newerPushState = function newerPushState() {};
    const newerReplaceState = function newerReplaceState() {};
    win.history.pushState = newerPushState;
    win.history.replaceState = newerReplaceState;
    handleBridgeMessage(setStateEvent(win, { token, enabled: false }));
    assert.equal(win.history.pushState, newerPushState);
    assert.equal(win.history.replaceState, newerReplaceState);
});

// ---- 6. Source-level invariants (internal one-liners that cannot be ------
//      executed without a full browser; the functional tests above cover
//      everything reachable from the sandbox)

test('hook internals: contexts counted, dead clause gone, fixed managed attr', () => {
    assert.doesNotMatch(hookSource, /graphs\.size/, 'WeakMap.size clause must be gone');
    assert.match(hookSource, /contexts\.size > 0/, 'live context count drives hasAudioActivity');
    assert.match(hookSource, /const MANAGED_ATTR_NAME = "vcManaged"/, 'fixed managed attr name');
    assert.match(hookSource, /markMediaElementManaged/, 'managed marking goes through MANAGED_ATTR_NAME');
});

test('cs.js/hook wire shape: handshake, fixed managed attr, hookReady handler agree', () => {
    assert.match(csSource, /handshake: true/, 'content script sends the handshake');
    assert.match(csSource, /const PAGE_AUDIO_MANAGED_ATTR = "vcManaged"/, 'content script uses fixed managed attr');
    assert.match(csSource, /data\.command === "hookReady"/, 'content script consumes hookReady');
    assert.doesNotMatch(csSource, /managedAttrName:/, 'cs.js no longer sends managedAttrName');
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

test('hook internals: cleanupTrackedMediaElement preserves mediaRoutes for replay', () => {
    const start = hookSource.indexOf('function cleanupTrackedMediaElement');
    const end = hookSource.indexOf('\n    function ', start + 1);
    assert.ok(start !== -1 && end !== -1, 'cleanupTrackedMediaElement must exist');
    const body = hookSource.slice(start, end);

    // MediaElementSourceNode can only be created once per element, and
    // mediaRoutes is a WeakMap. Deleting it here silences replay after sweep.
    assert.doesNotMatch(body, /mediaRoutes\.delete\(element\)/,
        'cleanupTrackedMediaElement must not delete the mediaRoutes entry');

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
    assert.match(hookSource, /proto\.clearMediaKeys = nativeClearMediaKeys/,
        'restorePatchedPageApis must restore clearMediaKeys');
    assert.match(hookSource, /deletePatchMarker\(proto, "__volumeControlClearMediaKeysPatched"\)/,
        'restorePatchedPageApis must clear the clearMediaKeys patch marker');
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

test('hook internals: heartbeat watchdog stays active on idle connected tabs for reload recovery', () => {
    const smtStart = hookSource.indexOf('function startMaintenanceTimers');
    const smtEnd = hookSource.indexOf('\n    function ', smtStart + 1);
    assert.ok(smtStart !== -1 && smtEnd !== -1, 'startMaintenanceTimers must exist');
    const smtBody = hookSource.slice(smtStart, smtEnd);

    assert.match(hookSource, /let heartbeatWatchdogId = null/,
        'heartbeatWatchdogId declared with the other timer ids');
    assert.match(smtBody, /ensureHeartbeatWatchdog\(\)/,
        'startMaintenanceTimers ensures the heartbeat watchdog');
    assert.ok(smtBody.indexOf('ensureHeartbeatWatchdog()') < smtBody.indexOf('stopPeriodicMaintenanceTimers()'),
        'watchdog starts before the hasAudioActivity() guard so idle tabs recover on extension reload');

    const sptStart = hookSource.indexOf('function stopPeriodicMaintenanceTimers');
    const sptEnd = hookSource.indexOf('\n    function ', sptStart + 1);
    assert.ok(sptStart !== -1 && sptEnd !== -1, 'stopPeriodicMaintenanceTimers must exist');
    assert.ok(!hookSource.slice(sptStart, sptEnd).includes('heartbeatWatchdogId'),
        'stopPeriodicMaintenanceTimers leaves the watchdog running while connected');

    const teardownStart = hookSource.indexOf('function stopMaintenanceTimers');
    const teardownEnd = hookSource.indexOf('\n    function ', teardownStart + 1);
    assert.ok(teardownStart !== -1 && teardownEnd !== -1, 'stopMaintenanceTimers must exist');
    assert.match(hookSource.slice(teardownStart, teardownEnd), /heartbeatWatchdogId/,
        'stopMaintenanceTimers clears the watchdog on teardown');

    assert.match(hookSource, /Date\.now\(\) - lastHeartbeat > HEARTBEAT_TIMEOUT_MS/,
        'watchdog still restores native behavior on heartbeat timeout');
});


