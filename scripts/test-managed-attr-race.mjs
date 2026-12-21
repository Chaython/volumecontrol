// Regression tests for the managed-media attribute race window (Round 4):
// the hook can register a media element BEFORE a setState delivers the
// session-random managedAttrName (the legacy-content-script case: v7.0 cs.js
// never sends one). These tests pin that window's behavior by running the
// REAL page-audio-hook.js — the entire production file — in a sandboxed page
// world with faithful prototype accessors:
//   1. Elements registered while no name is known carry NO vcManaged* dataset
//      attribute (a static fingerprint must not reappear).
//   2. The first setState carrying a valid name retroactively marks every
//      already-registered element (the race window closes permanently).
//   3. Invalid names are rejected non-stickily; a later valid name applies.
//   4. The name never leaks into a world-visible global.
//   5. DRM-restricted elements are marked (claim visible to cs.js) but NEVER
//      routed: createMediaElementSource is never called for them.
//   6. cs.js's PAGE_AUDIO_MANAGED_ATTR generator (crypto path and fallback)
//      produces names the hook's validator accepts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const hookSource = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
const csSource = readFileSync(join(root, 'cs.js'), 'utf8');
const BRIDGE_SOURCE = 'volume-control-extension';
const BRIDGE_TARGET = 'volume-control-page-audio';
const BRIDGE_TOKEN = 't'.repeat(32);

// A faithful page world for the real hook. volume/muted live on the PROTOTYPE
// as accessors — exactly like a browser — so the hook's captured
// nativeVolumeDescriptor/nativeMutedDescriptor are real and its patches
// install. createElement('audio'/'video') returns a real media element, so
// the hook's patched-creation registration path actually registers.
function createHookWorld() {
    const messageListeners = [];
    const posted = [];
    const world = { createdMediaElementSources: [] };

    function makeNode() {
        return {
            connect() { return undefined; },
            disconnect() {},
            gain: { value: 1 },
            channelInterpretation: '',
            fftSize: 0,
            smoothingTimeConstant: 0,
            context: null
        };
    }

    class FakeAudioContext {
        constructor() {
            this.state = 'running';
            this.destination = makeNode();
            this.sampleRate = 48000;
        }
        createGain() { return makeNode(); }
        createAnalyser() { return makeNode(); }
        createChannelSplitter() { return makeNode(); }
        createChannelMerger() { return makeNode(); }
        createDynamicsCompressor() { return makeNode(); }
        createMediaElementSource(element) {
            world.createdMediaElementSources.push(element);
            return makeNode();
        }
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
    }

    class FakeHTMLMediaElement {
        constructor(tagName) {
            this.tagName = tagName;
            this.dataset = {};
            this._volume = 1;
            this._muted = false;
            this.paused = true;
            this.ended = false;
            // An element in the document reports connected; without this the
            // hook's detached-element sweep would drop it from mediaElements
            // between setState rounds, which is not the scenario under test.
            this.isConnected = true;
            this.currentSrc = 'https://example.com/media.mp3';
            this.src = '';
            this.crossOrigin = null;
            this.readyState = 4;
            this.listeners = {};
        }
        get volume() { return this._volume; }
        set volume(v) { this._volume = v; }
        get muted() { return this._muted; }
        set muted(v) { this._muted = v; }
        addEventListener(type, handler) {
            (this.listeners[type] = this.listeners[type] || []).push(handler);
        }
        removeEventListener(type, handler) {
            const arr = this.listeners[type];
            if (arr) {
                const i = arr.indexOf(handler);
                if (i >= 0) arr.splice(i, 1);
            }
        }
        dispatch(type) {
            for (const handler of (this.listeners[type] || []).slice()) handler({ target: this });
        }
        play() { this.paused = false; return Promise.resolve(); }
        pause() { this.paused = true; }
        querySelector() { return null; }
    }

    const win = {
        AudioNode: { prototype: { connect: function connect() {}, disconnect: function disconnect() {} } },
        AudioContext: FakeAudioContext,
        HTMLMediaElement: FakeHTMLMediaElement,
        Document: {
            prototype: {
                createElement(tag) {
                    const name = String(tag).toLowerCase();
                    return (name === 'audio' || name === 'video')
                        ? new FakeHTMLMediaElement(name.toUpperCase())
                        : { dataset: {}, tagName: String(tag).toUpperCase() };
                },
                createElementNS(ns, tag) {
                    return this.createElement(tag);
                }
            }
        },
        history: { pushState() {}, replaceState() {} },
        location: { href: 'https://example.com/watch', origin: 'https://example.com' },
        navigator: { userAgent: 'Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36' },
        addEventListener(type, handler) { if (type === 'message') messageListeners.push(handler); },
        removeEventListener() {},
        postMessage(msg) { posted.push(msg); }
    };

    const documentStub = {
        documentElement: { dataset: {} },
        addEventListener() {},
        removeEventListener() {},
        querySelectorAll() { return []; },
        createElement(tag) { return win.Document.prototype.createElement(tag); },
        createElementNS(ns, tag) { return win.Document.prototype.createElementNS(ns, tag); }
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
        Float32Array,
        Promise,
        WeakMap,
        WeakSet,
        WeakRef,
        Set,
        Map,
        Array,
        Object,
        Symbol,
        Math,
        RegExp,
        JSON,
        String,
        Number,
        Boolean,
        Error,
        crypto: { getRandomValues: (a) => a }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(hookSource, sandbox, { filename: 'page-audio-hook.js' });
    world.win = win;
    world.documentStub = documentStub;
    world.messageListeners = messageListeners;
    world.posted = posted;
    world.FakeHTMLMediaElement = FakeHTMLMediaElement;
    return world;
}

function setStateEvent(win, overrides = {}) {
    return {
        source: win,
        data: {
            source: BRIDGE_SOURCE,
            target: BRIDGE_TARGET,
            token: BRIDGE_TOKEN,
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

// Send state that NEEDS a route (muted) so applyStateToMediaElements really
// attempts ensureMediaRoute. omitName=true simulates legacy v7.0 cs.js.
function sendState(world, overrides = {}) {
    world.messageListeners[0](setStateEvent(world.win, overrides));
}

// Register a media element with the real hook via the patched
// Document.prototype.createElement it installs once enabled.
function registerViaCreateElement(world, tag = 'video') {
    return world.win.Document.prototype.createElement.call(
        Object.create(world.win.Document.prototype), tag);
}

// Register via the page-facing volume-setter path (the hook patches
// HTMLMediaElement.prototype.volume on enable).
function registerViaVolumeSetter(world, volume = 0.5) {
    const element = new world.FakeHTMLMediaElement('VIDEO');
    const descriptor = Object.getOwnPropertyDescriptor(world.win.HTMLMediaElement.prototype, 'volume');
    if (!descriptor || !descriptor.set) throw new Error('volume setter was not patched');
    descriptor.set.call(element, volume);
    return element;
}

// ---- 1/2. The race window: unmarked before the name, marked after ---------

test('elements registered without a name carry NO managed attribute (no static fingerprint)', () => {
    const world = createHookWorld();
    // Legacy window: first setState (handshake, route needed) carries NO
    // managedAttrName, exactly like the v7.0 content script.
    sendState(world, { handshake: true, muted: true });

    const viaCreate = registerViaCreateElement(world);
    const viaVolume = registerViaVolumeSetter(world);
    for (const element of [viaCreate, viaVolume]) {
        assert.deepEqual(Object.keys(element.dataset).filter(k => k.startsWith('vcManaged')), [],
            'no managed mark may exist while no name has been delivered');
    }
    // And nothing guessable leaked onto the window either.
    assert.deepEqual(Object.getOwnPropertyNames(world.win).filter(k => /^vc/i.test(k)), []);
});

test('the first setState with a valid name retroactively marks registered elements', () => {
    const world = createHookWorld();
    // Legacy window first: enable without a name and register two elements.
    sendState(world, { handshake: true, muted: true });
    const viaCreate = registerViaCreateElement(world);
    const viaVolume = registerViaVolumeSetter(world);

    // The upgrade lands: a newer cs.js delivers the session-random name.
    sendState(world, { muted: true, managedAttrName: 'vcManagedLater' });
    for (const element of [viaCreate, viaVolume]) {
        assert.equal(element.dataset.vcManagedLater, 'true',
            'retroactive marking must cover every already-registered element');
    }
    // Repeated syncs with the same name must not pile up duplicate keys.
    sendState(world, { muted: true, managedAttrName: 'vcManagedLater' });
    sendState(world, { muted: true, managedAttrName: 'vcManagedLater' });
    for (const element of [viaCreate, viaVolume]) {
        assert.deepEqual(Object.keys(element.dataset).filter(k => k.startsWith('vcManaged')), ['vcManagedLater']);
    }
    // Elements registered AFTER the name arrives are marked immediately.
    const lateElement = registerViaVolumeSetter(world, 0.9);
    assert.equal(lateElement.dataset.vcManagedLater, 'true');
});

test('invalid managedAttrName values are rejected; a valid name still applies later', () => {
    const world = createHookWorld();
    sendState(world, { handshake: true, muted: true });
    const element = registerViaVolumeSetter(world);

    // Hostile values must not become dataset keys.
    for (const bad of ['not a name!', '9startsDigit', 'a'.repeat(65), '', 'x;y=1', '<script>']) {
        sendState(world, { muted: true, managedAttrName: bad });
        assert.deepEqual(Object.keys(element.dataset).filter(k => k.startsWith('vcManaged')), [],
            `rejected invalid managedAttrName: ${JSON.stringify(bad)}`);
    }
    // The rejection is non-sticky: a valid name still lands afterwards.
    sendState(world, { muted: true, managedAttrName: 'vcManagedValid1' });
    assert.equal(element.dataset.vcManagedValid1, 'true');
});

test('the managed attribute name never leaks into a world-visible global', () => {
    const world = createHookWorld();
    sendState(world, { handshake: true, muted: true, managedAttrName: 'vcManagedSecret1' });
    registerViaVolumeSetter(world);
    registerViaCreateElement(world);
    assert.deepEqual(Object.getOwnPropertyNames(world.win).filter(k => /managed/i.test(k)), [],
        'window carries no managed-name property');
    assert.deepEqual(Object.getOwnPropertyNames(world.documentStub.documentElement).filter(k => /managed/i.test(k)), [],
        'documentElement carries no managed-name property beyond its dataset');
});

// ---- 3. DRM interplay: marked claim, refused route -------------------------

test('DRM-restricted elements are marked managed but NEVER routed', () => {
    const world = createHookWorld();
    sendState(world, { handshake: true, muted: true, managedAttrName: 'vcManagedRace1' });
    const element = new world.FakeHTMLMediaElement('VIDEO');
    element.currentSrc = 'blob:https://tv.youtube.com/stream-id';

    // Register + install per-element listeners via the volume-setter path.
    const descriptor = Object.getOwnPropertyDescriptor(world.win.HTMLMediaElement.prototype, 'volume');
    descriptor.set.call(element, 0.7);

    // The DRM evidence the hook itself records on the "encrypted" event.
    element.dispatch('encrypted');
    assert.equal(element.dataset.vcRestrictedMedia, 'true',
        'the encrypted event marks the element restricted');
    assert.equal(element.dataset.vcManagedRace1, 'true',
        'the restricted element is still marked managed — its claim stays visible to cs.js');

    // Now make the element playing+audible and re-sync state: the routing
    // attempt must refuse BEFORE createMediaElementSource is ever called.
    element.paused = false;
    world.documentStub.documentElement.dataset.vcPageUsesEme = 'true';
    sendState(world, { muted: true, managedAttrName: 'vcManagedRace1' });
    assert.equal(world.createdMediaElementSources.length, 0,
        'createMediaElementSource must never run for DRM-restricted media (one-way silence)');

    // Control: the same flow with a CLEAR element DOES create the source,
    // proving the refusal above comes from the DRM gate and not the sandbox.
    const clearElement = new world.FakeHTMLMediaElement('VIDEO');
    clearElement.currentSrc = 'https://example.com/clear.mp3';
    descriptor.set.call(clearElement, 0.8);
    clearElement.paused = false;
    sendState(world, { muted: true, managedAttrName: 'vcManagedRace1' });
    assert.equal(world.createdMediaElementSources.length, 1,
        'a clear, playing, audible element gets a WebAudio route');
    assert.equal(clearElement.dataset.vcManagedRace1, 'true');
});

// ---- 4. cs.js name generator compatibility --------------------------------

function extractCsGenerator() {
    const start = csSource.indexOf('const PAGE_AUDIO_MANAGED_ATTR = (() => {');
    const end = csSource.indexOf('})();', start);
    assert.ok(start >= 0 && end > start, 'cs.js managed-attr generator located');
    return csSource.slice(start, end + 5);
}

test('cs.js PAGE_AUDIO_MANAGED_ATTR generator produces names the hook validator accepts', () => {
    const sandbox = {
        crypto: {
            getRandomValues(array) {
                for (let i = 0; i < array.length; i++) array[i] = 0xABCDEF12;
                return array;
            }
        },
        Date,
        Math
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractCsGenerator() + '; globalThis.name = PAGE_AUDIO_MANAGED_ATTR;', sandbox, { filename: 'cs-generator.js' });
    const name = sandbox.name;
    assert.match(name, /^vcManaged/, 'name starts with the vcManaged prefix');
    assert.match(name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'name passes the hook validator regex');
});

test('cs.js generator fallback (no crypto) still produces valid names', () => {
    const sandbox = {
        crypto: undefined, // crypto.getRandomValues throws -> documented fallback
        Date,
        Math
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractCsGenerator() + '; globalThis.name = PAGE_AUDIO_MANAGED_ATTR;', sandbox, { filename: 'cs-generator-fallback.js' });
    const name = sandbox.name;
    assert.match(name, /^vcManaged/, 'fallback name starts with the prefix');
    assert.match(name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'fallback name passes the hook validator');
});

// ---- 5. Wire-shape invariant across the bridge ------------------------------

test('the hook validator and cs.js generator stay in sync via the same charset', () => {
    // The hook accepts ^[A-Za-z][A-Za-z0-9_-]{0,63}$ and cs.js builds
    // "vcManaged" + base36 digits joined by "". Pin BOTH sides so a future
    // edit on either cannot silently break the other.
    assert.ok(hookSource.includes('^[A-Za-z][A-Za-z0-9_-]{0,63}$'),
        'hook keeps the validator charset');
    assert.match(csSource, /"vcManaged" \+/);
    assert.match(csSource, /Array\.from\(bytes, value => value\.toString\(36\)\)\.join\(""\)/);
});
