import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const WEB_EXT_VERSION = '10.7.0';
const extensionRoot = process.env.VC_EXTENSION_DIR ? resolve(process.env.VC_EXTENSION_DIR) : null;
if (!extensionRoot || !existsSync(join(extensionRoot, 'manifest.json'))) {
    throw new Error(`Firefox extension smoke requires VC_EXTENSION_DIR containing manifest.json (got ${extensionRoot || 'unset'}).`);
}

function findFirefox() {
    const candidates = [
        process.env.FIREFOX_PATH,
        process.platform === 'win32' ? 'C:\\Program Files\\Mozilla Firefox\\firefox.exe' : null,
        process.platform === 'win32' ? 'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe' : null,
        '/usr/bin/firefox',
        '/usr/bin/firefox-esr'
    ].filter(Boolean);
    return candidates.find(existsSync) || null;
}

const browser = findFirefox();
if (!browser) throw new Error('Installed-extension smoke could not find Firefox.');

const work = mkdtempSync(join(tmpdir(), 'volume-control-installed-firefox-'));
let server = null;
let child = null;

// Terminate the whole npx → web-ext → Firefox tree. On POSIX this needs the
// process group (see the detached:true spawn below); on Windows, taskkill /T.
function killProcessTree() {
    if (!child || !child.pid) return;
    if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) {}
        return;
    }
    try { process.kill(-child.pid, 'SIGTERM'); } catch (e) {
        try { child.kill('SIGTERM'); } catch (e2) {}
    }
}

try {
    let resolveResult;
    let rejectResult;
    const resultPromise = new Promise((resolvePromise, rejectPromise) => {
        resolveResult = resolvePromise;
        rejectResult = rejectPromise;
    });

    const page = `<!doctype html>
<meta charset="utf-8">
<title>Volume Control Firefox temporary-addon smoke</title>
<body>waiting for extension</body>
<script>
(async () => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const deadline = Date.now() + 15000;
    let isolated = false;
    let main = false;
    let historyHook = false;
    while (Date.now() < deadline) {
        isolated = document.body.classList.contains("vc-init");
        main = Boolean(AudioNode.prototype.__volumeControlPatched) ||
            AudioNode.prototype.connect.name === "patchedConnect";
        historyHook = history.pushState.name === "patchedHistoryMethod" &&
            history.replaceState.name === "patchedHistoryMethod";
        if (isolated && main && historyHook) break;
        await sleep(100);
    }
    const historyChecks = {
        nativeRejectsWindowReceiver: false,
        directPushReceiver: false,
        directReplaceReceiver: false,
        instrumentedPushReceiver: false,
        instrumentedReplaceReceiver: false,
        errors: []
    };
    try {
        History.prototype.pushState.call(window, { vcNativeReceiverProbe: true }, "", location.href);
    } catch (error) {
        historyChecks.nativeRejectsWindowReceiver = error instanceof TypeError;
    }

    if (historyHook) {
        try {
            const state = { vcHistoryReceiver: "direct-push" };
            history.pushState.call(window, state, "", location.pathname + "?vc-history-direct-push=1");
            historyChecks.directPushReceiver = history.state?.vcHistoryReceiver === state.vcHistoryReceiver &&
                location.search === "?vc-history-direct-push=1";
        } catch (error) {
            historyChecks.errors.push("direct pushState: " + error.name + ": " + error.message);
        }

        try {
            const state = { vcHistoryReceiver: "direct-replace" };
            history.replaceState.call(window, state, "", location.pathname + "?vc-history-direct-replace=1");
            historyChecks.directReplaceReceiver = history.state?.vcHistoryReceiver === state.vcHistoryReceiver &&
                location.search === "?vc-history-direct-replace=1";
        } catch (error) {
            historyChecks.errors.push("direct replaceState: " + error.name + ": " + error.message);
        }

        // Model site instrumentation that calls its captured method with the
        // Window receiver. The extension wrapper must still call the native
        // History operation with the actual History object.
        const hookedPushState = history.pushState;
        history.pushState = function instrumentedPushState() {
            return Reflect.apply(hookedPushState, window, arguments);
        };
        try {
            const state = { vcHistoryReceiver: "instrumented-push" };
            history.pushState(state, "", location.pathname + "?vc-history-instrumented-push=1");
            historyChecks.instrumentedPushReceiver = history.state?.vcHistoryReceiver === state.vcHistoryReceiver &&
                location.search === "?vc-history-instrumented-push=1";
        } catch (error) {
            historyChecks.errors.push("instrumented pushState: " + error.name + ": " + error.message);
        }

        const hookedReplaceState = history.replaceState;
        history.replaceState = function instrumentedReplaceState() {
            return Reflect.apply(hookedReplaceState, window, arguments);
        };
        try {
            const state = { vcHistoryReceiver: "instrumented-replace" };
            history.replaceState(state, "", location.pathname + "?vc-history-instrumented-replace=1");
            historyChecks.instrumentedReplaceReceiver = history.state?.vcHistoryReceiver === state.vcHistoryReceiver &&
                location.search === "?vc-history-instrumented-replace=1";
        } catch (error) {
            historyChecks.errors.push("instrumented replaceState: " + error.name + ": " + error.message);
        }
    }

    const pass = isolated && main && historyHook &&
        historyChecks.nativeRejectsWindowReceiver && historyChecks.directPushReceiver &&
        historyChecks.directReplaceReceiver && historyChecks.instrumentedPushReceiver &&
        historyChecks.instrumentedReplaceReceiver;
    const detail = { isolated, main, historyHook, historyChecks };
    document.body.textContent = pass ? "VC_FIREFOX_EXTENSION_HISTORY_E2E_PASS" : "VC_FIREFOX_EXTENSION_HISTORY_E2E_FAIL";
    fetch("/result?pass=" + (pass ? "1" : "0") +
        "&detail=" + encodeURIComponent(JSON.stringify(detail))).catch(() => {});
})();
</script>`;

    server = createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/result') {
            const pass = url.searchParams.get('pass') === '1';
            const detail = url.searchParams.get('detail') || '';
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
            res.end('ok');
            resolveResult({ pass, detail });
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        res.end(page);
    });
    await new Promise((resolvePromise, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(0, '127.0.0.1', resolvePromise);
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    if (!port) throw new Error('Could not allocate Firefox installed-extension smoke port.');

    const isWindows = process.platform === 'win32';
    const webExtArgs = [
        '--yes',
        `web-ext@${WEB_EXT_VERSION}`,
        'run',
        '--source-dir', isWindows ? '.' : extensionRoot,
        // "firefox" is a documented web-ext binary alias. On Windows this
        // avoids passing "C:\\Program Files\\..." through cmd.exe entirely.
        '--firefox', isWindows ? 'firefox' : browser,
        '--no-reload',
        '--start-url', `http://127.0.0.1:${port}/`
    ];

    let stderr = '';
    // detached:true on POSIX makes npx a process-group leader, so the group
    // kill in killProcessTree() reaches web-ext and Firefox too. A bare
    // child.kill() would only signal the npx wrapper: web-ext and Firefox
    // survive as orphans, Firefox keeps a keep-alive connection to the
    // result server, and server.close() never fires (the smoke hangs after
    // PASSING — observed on Linux CI containers).
    child = spawn('npx', webExtArgs, {
        shell: isWindows,
        cwd: isWindows ? extensionRoot : undefined,
        windowsHide: true,
        detached: !isWindows,
        // web-ext 10.7 has no --headless option. Firefox itself honors this
        // environment variable when launched by web-ext on CI runners.
        env: { ...process.env, MOZ_HEADLESS: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const appendDiagnostic = chunk => {
        stderr += String(chunk);
        if (stderr.length > 24000) stderr = stderr.slice(-24000);
    };
    child.stdout?.on('data', appendDiagnostic);
    child.stderr?.on('data', appendDiagnostic);
    child.once('error', rejectResult);
    child.once('exit', code => {
        if (code && code !== 0) rejectResult(new Error(`web-ext/Firefox exited early with code ${code}.\n${stderr}`));
    });

    // A clean hosted runner may spend close to a minute downloading the
    // pinned web-ext package through npx before Firefox even starts. Keep that
    // bootstrap inside the test for reproducibility, but do not mistake it for
    // a browser failure.
    const timeout = setTimeout(() => {
        rejectResult(new Error('Firefox temporary-addon smoke timed out.\n' + stderr));
    }, 180000);

    const result = await resultPromise;
    clearTimeout(timeout);
    if (!result.pass) throw new Error('Firefox temporary-addon History E2E failed: ' + result.detail);
    console.log(`Firefox temporary-addon E2E passed via web-ext ${WEB_EXT_VERSION}: MAIN and isolated scripts loaded; native and instrumented History receiver checks passed.`);
} finally {
    if (child && child.exitCode === null) {
        killProcessTree();
        await Promise.race([
            new Promise(resolvePromise => child.once('exit', resolvePromise)),
            new Promise(resolvePromise => setTimeout(resolvePromise, 4000))
        ]);
        // Firefox on some Linux setups ignores SIGTERM (or a wrapper race
        // re-parents it). Escalate so the smoke can never hang in cleanup
        // after a PASS — the failure mode observed on CI containers.
        if (child.exitCode === null) {
            if (process.platform === 'win32') {
                if (child.pid) {
                    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) {}
                }
            } else if (child.pid) {
                try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {
                    try { child.kill('SIGKILL'); } catch (e2) {}
                }
            }
            await Promise.race([
                new Promise(resolvePromise => child.once('exit', resolvePromise)),
                new Promise(resolvePromise => setTimeout(resolvePromise, 2000))
            ]);
        }
    }
    if (server) {
        // Firefox's keep-alive connection can keep server.close()'s callback
        // pending forever. closeAllConnections() (Node 18.2+) drops idle
        // sockets so the close completes even if a browser process survived
        // the kill escalation above; the race bounds the worst case anyway.
        await new Promise(resolvePromise => {
            try {
                const forced = setTimeout(() => {
                    try { server.closeAllConnections?.(); } catch (e) {}
                    resolvePromise();
                }, 2000);
                server.close(() => { clearTimeout(forced); resolvePromise(); });
            } catch (e) { resolvePromise(); }
        });
    }
    rmSync(work, { recursive: true, force: true });
}
