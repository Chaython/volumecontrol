// Access-list removal normalization fix (M14).
//
// Reuses the VM-harness style of scripts/test-bg-sender.mjs: real shared.js +
// real background.js run in a sandboxed VM with injected browser/storage mocks,
// and the real mutateAccessLists handler is exercised directly.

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

// Build a fresh sandbox: real shared.js + real background.js, mocked browser.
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
                get: (keys) => Promise.resolve({ ...keys, ...storageData }),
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
    if (typeof capturedListener !== 'function') throw new Error('onMessage listener was not registered');
    return { capturedListener, setCalls, storageData };
}

async function invoke(listener, mutation, sender = { id: RUNTIME_ID }) {
    let response;
    await new Promise((resolve) => {
        listener({ command: 'mutateAccessLists', mutation }, sender, (result) => { response = result; resolve(); });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return response;
}

// Blocklist normalizes domain to lowercase, strips www, trims trailing slash.
// add 'WWW.Example.COM/' => 'example.com'; remove via case-variant 'https://Example.COM' => 'example.com'.
test("removeBlocklist removes a stored entry via a non-normalized variant that normalizes identically", async () => {
    const { capturedListener, storageData } = harness();
    const add = await invoke(capturedListener, { type: 'addBlocklist', entry: 'WWW.Example.COM/' });
    assert.equal(add.ok, true, 'add should normalize and store');
    assert.equal(JSON.stringify(storageData.fqdns), JSON.stringify(['example.com']), 'blocklist stores the normalized bare domain');
    const rem = await invoke(capturedListener, { type: 'removeBlocklist', entry: 'https://Example.COM' });
    assert.equal(rem.ok, true, 'removal should report ok');
    assert.equal(JSON.stringify(storageData.fqdns), JSON.stringify([]), 'the normalized entry was removed despite non-normalized input');
});

test("removeBlocklist of a genuinely-absent entry returns ok and changes nothing", async () => {
    const { capturedListener, storageData } = harness();
    const before = JSON.stringify(storageData.fqdns);
    const rem = await invoke(capturedListener, { type: 'removeBlocklist', entry: 'does-not-exist.example.com' });
    assert.equal(rem.ok, true, 'removing an absent entry should still report ok');
    assert.equal(JSON.stringify(storageData.fqdns), before, 'nothing changed');
});

test("removeBlocklist with invalid input returns invalid-entry", async () => {
    const { capturedListener } = harness();
    const rem = await invoke(capturedListener, { type: 'removeBlocklist', entry: '' });
    assert.equal(rem.ok, false);
    assert.equal(rem.reason, 'invalid-entry');
});

// Whitelist normalizer preserves path case; 'HTTPS://WWW.Example.COM/Watch?v=1' => 'example.com/Watch?v=1'.
// Remove via 'https://example.com/Watch?v=1' (scheme/www stripped, identical normalization) => 'example.com/Watch?v=1'.
test("removeWhitelist removes a stored entry via a non-normalized variant", async () => {
    const { capturedListener, storageData } = harness();
    const add = await invoke(capturedListener, { type: 'addWhitelist', entry: 'HTTPS://WWW.Example.COM/Watch?v=1' });
    assert.equal(add.ok, true, 'whitelist add should normalize with query preserved');
    assert.equal(JSON.stringify(storageData.whitelist), JSON.stringify(['example.com/Watch?v=1']));
    const rem = await invoke(capturedListener, { type: 'removeWhitelist', entry: 'https://example.com/Watch?v=1' });
    assert.equal(rem.ok, true, 'whitelist removal should report ok');
    assert.equal(JSON.stringify(storageData.whitelist), JSON.stringify([]), 'the normalized whitelist entry was removed');
});

test("removeWhitelist of a genuinely-absent entry returns ok and changes nothing", async () => {
    const { capturedListener, storageData } = harness();
    const before = JSON.stringify(storageData.whitelist);
    const rem = await invoke(capturedListener, { type: 'removeWhitelist', entry: 'https://absent.example.com/watch?v=1' });
    assert.equal(rem.ok, true);
    assert.equal(JSON.stringify(storageData.whitelist), before);
});

test("removeWhitelist with invalid input returns invalid-entry", async () => {
    const { capturedListener } = harness();
    const rem = await invoke(capturedListener, { type: 'removeWhitelist', entry: '' });
    assert.equal(rem.ok, false);
    assert.equal(rem.reason, 'invalid-entry');
});

test("removeBlocklist and removeWhitelist also remove legacy raw stored entries", async () => {
    const { capturedListener, storageData } = harness();
    storageData.fqdns = ['www.example.com', 'keep.example.com'];
    storageData.whitelist = ['HTTPS://WWW.Example.COM/Watch?v=1', 'keep.example.com/ok'];

    const remBlock = await invoke(capturedListener, { type: 'removeBlocklist', entry: 'www.example.com' });
    assert.equal(remBlock.ok, true);
    assert.equal(JSON.stringify(storageData.fqdns), JSON.stringify(['keep.example.com']));

    const remWhite = await invoke(capturedListener, { type: 'removeWhitelist', entry: 'HTTPS://WWW.Example.COM/Watch?v=1' });
    assert.equal(remWhite.ok, true);
    assert.equal(JSON.stringify(storageData.whitelist), JSON.stringify(['keep.example.com/ok']));
});
