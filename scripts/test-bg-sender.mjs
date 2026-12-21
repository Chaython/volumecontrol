// Security test for M5: background.js's runtime.onMessage listener must
// authorize its sender before mutating extension storage. Any other extension
// that learns this extension's ID could otherwise send runtime messages and
// mutate per-site volume/normalizer/debug settings and access lists.
//
// Follows the VM-harness style of scripts/test-regressions.mjs: the real
// shared.js + background.js sources are executed in a sandboxed VM context
// with injected browser/chrome mocks, and the real onMessage listener is
// exercised directly (no source-text-only assertions).
//
// No source-text-only assertions for behavior that can be executed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sharedSource = readFileSync(join(root, 'shared.js'), 'utf8');
const bgSource = readFileSync(join(root, 'background.js'), 'utf8');

const RUNTIME_ID = 'volume-control-test-extension-id';
const FOREIGN_ID = 'other-extension-id';

// Build a fresh sandbox: real shared.js + real background.js, mocked browser.
// Returns the captured onMessage listener plus spies for storage writes.
function harness() {
    let capturedListener;
    const storageData = {
        siteSettings: {},
        siteNormalizerSettings: {},
        siteDebugSettings: {},
        fqdns: [],
        whitelist: [],
        archivedFqdns: [],
        whitelistMode: false
    };
    const setCalls = [];
    const browser = {
        runtime: {
            id: RUNTIME_ID,
            lastError: null,
            onMessage: { addListener: (listener) => { capturedListener = listener; } }
        },
        storage: {
            local: {
                get: (keys) => Promise.resolve({ ...storageData, ...keys }),
                set: (obj) => { setCalls.push(obj); Object.assign(storageData, obj); return Promise.resolve(); }
            }
        }
    };
    const sandbox = {
        console,
        browser,
        URL,
        crypto: { getRandomValues: (a) => a },
        setTimeout,
        clearTimeout,
        performance: { now: () => Date.now() }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(sharedSource, sandbox, { filename: 'shared.js' });
    vm.runInContext(bgSource, sandbox, { filename: 'background.js' });
    const shared = sandbox.globalThis.VolumeControlShared;
    if (!shared) throw new Error('VolumeControlShared not exposed by shared.js');
    if (typeof capturedListener !== 'function') throw new Error('onMessage listener was not registered');
    return { capturedListener, shared, setCalls };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// Invoke the real listener and wait for its sendResponse callback (the
// mutate* paths answer asynchronously, return true).
async function invoke(listener, message, sender) {
    let response;
    await new Promise((resolve) => {
        listener(message, sender, (result) => { response = result; resolve(); });
    });
    await flush();
    return response;
}

test('background.js onMessage rejects a foreign extension sender with unauthorized-sender and performs no storage mutation', async () => {
    const { capturedListener, setCalls } = harness();
    await flush();
    const before = setCalls.length;
    const response = await invoke(capturedListener, {
        command: 'mutateSiteSettings',
        mutation: { type: 'create', key: 'evil.example.com', value: { volume: 6 } }
    }, { id: FOREIGN_ID, tab: { id: 3 } });
    assert.equal(response.ok, false);
    assert.equal(response.reason, 'unauthorized-sender');
    assert.equal(setCalls.length, before, 'no storage.write must result from a foreign sender');
});

test('background.js onMessage accepts sender.id equal to the extension runtime.id and reaches the mutate handler', async () => {
    const { capturedListener, setCalls } = harness();
    await flush();
    const before = setCalls.length;
    const response = await invoke(capturedListener, {
        command: 'mutateSiteSettings',
        mutation: { type: 'create', key: 'trusted.example.com', value: { volume: 3 } }
    }, { id: RUNTIME_ID, tab: { id: 3 } });
    assert.equal(response.ok, true);
    assert.equal(response.key, 'trusted.example.com');
    assert.equal(setCalls.length, before + 1);
    assert.equal(setCalls[before].siteSettings['trusted.example.com'].volume, 3);
});

test('background.js onMessage accepts a message with no sender.id (conservative allow)', async () => {
    const { capturedListener, setCalls } = harness();
    await flush();
    const before = setCalls.length;
    const response = await invoke(capturedListener, {
        command: 'mutateSiteSettings',
        mutation: { type: 'create', key: 'no-sender.example.com', value: { volume: 1 } }
    }, undefined);
    assert.equal(response.ok, true);
    assert.equal(setCalls.length, before + 1);
});
