import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { runInNewContext, Script } from 'node:vm';
import { estimateInterSamplePeaks } from './audio-peak-lab.mjs';
import { LookaheadTruePeakLimiter } from './true-peak-lookahead.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
const fixtureRoot = mkdtempSync(join(dist, 'build-test-'));

after(() => {
    assert.equal(dirname(realpathSync(fixtureRoot)), realpathSync(dist));
    rmSync(fixtureRoot, { recursive: true, force: true });
});

mkdirSync(join(fixtureRoot, 'scripts'));
copyFileSync(join(root, 'scripts/build.ps1'), join(fixtureRoot, 'scripts/build.ps1'));
copyFileSync(join(root, 'scripts/minify.mjs'), join(fixtureRoot, 'scripts/minify.mjs'));
copyFileSync(join(root, 'scripts/bundle-true-peak.mjs'), join(fixtureRoot, 'scripts/bundle-true-peak.mjs'));
copyFileSync(join(root, 'scripts/true-peak-lookahead.mjs'), join(fixtureRoot, 'scripts/true-peak-lookahead.mjs'));
const assets = readdirSync(root).filter(name => /\.(js|html|css)$/.test(name) || name === 'LICENSE');
for (const name of [...assets, 'manifest.json', 'ico.svg', 'chrome.png']) {
    copyFileSync(join(root, name), join(fixtureRoot, name));
}
copyFileSync(new URL('./fixtures/build-regression.js', import.meta.url), join(fixtureRoot, 'build-regression.js'));

const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';

// On Linux/macOS this suite drives build.ps1 through PowerShell Core, which
// is installed at distro-specific paths that may not be on PATH (containers,
// source-only checkouts). Give that failure a diagnosis instead of a bare
// ENOENT, and honor an explicit override for unusual layouts.
function resolvePwsh() {
    const override = process.env.PWSH_PATH;
    if (override) return override;
    const probe = spawnSync(powershell, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' });
    if (probe.error && probe.error.code === 'ENOENT') {
        const candidates = [
            '/usr/bin/pwsh',
            '/usr/local/bin/pwsh',
            '/opt/microsoft/powershell/7/pwsh',
            '/snap/bin/pwsh'
        ].filter(existsSync);
        const found = candidates[0];
        if (!found) {
            console.error(
                'test-build.mjs needs PowerShell (pwsh) to run scripts/build.ps1 on this platform.\n' +
                'Install PowerShell Core, or point PWSH_PATH at the executable.'
            );
        }
        return found || powershell;
    }
    return powershell;
}

const pwsh = resolvePwsh();
function runBuild(...args) {
    return spawnSync(pwsh, [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(fixtureRoot, 'scripts/build.ps1'), ...args,
    ], { encoding: 'utf8' });
}
const build = runBuild();
assert.ifError(build.error);
assert.equal(build.status, 0, build.stdout + build.stderr);
const baseManifest = JSON.parse(readFileSync(join(fixtureRoot, 'manifest.json'), 'utf8'));

function listZipEntries(zipPath) {
    const escaped = zipPath.replace(/'/g, "''");
    const command = [
        'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        `$archive = [System.IO.Compression.ZipFile]::OpenRead('${escaped}')`,
        'try { $archive.Entries | ForEach-Object { $_.FullName } } finally { $archive.Dispose() }'
    ].join('; ');
    const result = spawnSync(pwsh, ['-NoProfile', '-Command', command], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean).sort();
}

for (const browser of ['chrome', 'firefox']) {
    const packageDir = join(fixtureRoot, 'dist', browser);
    const packageManifest = JSON.parse(readFileSync(join(packageDir, 'manifest.json'), 'utf8'));

    test(`${browser}: manifest contains only browser-valid background metadata`, () => {
        if (browser === 'chrome') {
            assert.equal(packageManifest.minimum_chrome_version, baseManifest.minimum_chrome_version);
            assert.equal(packageManifest.background.service_worker, 'background.js');
            assert.equal('scripts' in packageManifest.background, false);
            assert.equal('browser_specific_settings' in packageManifest, false);
            assert.deepEqual(packageManifest.icons, { '128': 'chrome.png' });
            assert.equal('web_accessible_resources' in packageManifest, false);
        } else {
            assert.equal('minimum_chrome_version' in packageManifest, false);
            assert.equal('service_worker' in packageManifest.background, false);
            assert.deepEqual(packageManifest.background.scripts, ['shared.js', 'background.js']);
            assert.ok(packageManifest.browser_specific_settings?.gecko);
            assert.deepEqual(packageManifest.icons, { '96': 'ico.svg' });
            assert.equal('web_accessible_resources' in packageManifest, false);
        }
    });

    test(`${browser}: content scripts exclude Cloudflare Turnstile challenge frames`, () => {
        for (const script of packageManifest.content_scripts) {
            assert.deepEqual(script.exclude_matches, ['https://challenges.cloudflare.com/*']);
        }
    });

    test(`${browser}: ZIP contains exactly the packaged extension files`, () => {
        const icon = browser === 'chrome' ? 'chrome.png' : 'ico.svg';
        const zipPath = join(
            fixtureRoot,
            'dist',
            `volume-control-${browser}-v${baseManifest.version}.zip`
        );
        const expected = [...assets, 'build-regression.js', 'manifest.json', icon].sort();
        assert.deepEqual(listZipEntries(zipPath), expected);
    });

    test(`${browser}: packaging preserves JavaScript behavior`, () => {
        const context = {};
        runInNewContext(readFileSync(join(packageDir, 'build-regression.js'), 'utf8'), context);
        assert.equal(context.buildRegression.domain, 'example.com/path');
        assert.equal(context.buildRegression.regexClass, true);
        assert.equal(context.buildRegression.tokenType, 'number');
        assert.equal(context.buildRegression.template, 'outer inner https://example.com');
        assert.equal(context.buildRegression.multiline, 'first\n\nlast');
        assert.equal(context.buildRegression.unicode, '× − → café 🎵');
    });



    test(`${browser}: JavaScript is minified without changing source files`, () => {
        for (const name of [...assets.filter(name => name.endsWith('.js')), 'build-regression.js']) {
            const source = readFileSync(join(fixtureRoot, name));
            const packaged = readFileSync(join(packageDir, name));
            assert.ok(packaged.length < source.length, `${name} should be smaller after minification`);
            const original = name === 'build-regression.js'
                ? readFileSync(new URL('./fixtures/build-regression.js', import.meta.url))
                : readFileSync(join(root, name));
            assert.ok(source.equals(original), `Build modified source: ${name}`);
        }
    });

    test(`${browser}: HTML and CSS are minified without changing source files`, () => {
        for (const name of assets.filter(name => name.endsWith('.html') || name.endsWith('.css'))) {
            const source = readFileSync(join(fixtureRoot, name));
            const packaged = readFileSync(join(packageDir, name));
            assert.ok(packaged.length < source.length, `${name} should be smaller after minification`);
            assert.ok(source.equals(readFileSync(join(root, name))), `Build modified source: ${name}`);
        }

        const popupHtml = readFileSync(join(packageDir, 'popup.html'), 'utf8');
        const optionsHtml = readFileSync(join(packageDir, 'options.html'), 'utf8');
        assert.match(popupHtml, /id="volume-slider"/);
        assert.match(popupHtml, /id="normalizer-checkbox"/);
        assert.match(popupHtml, /id="peak-meter-fill"/);
        assert.match(popupHtml, /src="shared\.js"/);
        assert.match(optionsHtml, /id="debugRouteMode"/);
        assert.match(optionsHtml, /id="normalizerTargetDb"/);
        assert.match(optionsHtml, /id="normalizerCeilingDb"/);
        assert.match(optionsHtml, /src="options\.js"/);

        const popupCss = readFileSync(join(packageDir, 'popup.css'), 'utf8');
        const optionsCss = readFileSync(join(packageDir, 'options.css'), 'utf8');
        assert.match(popupCss, /--vc-range-steps/);
        assert.match(optionsCss, /\.site-debug-group/);
        // Firefox Android's responsive layouts survive packaged minification.
        assert.match(popupCss, /@media\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)/);
        assert.doesNotMatch(popupCss, /@media\s*\(max-width:\s*480px\)\s*,/);
        assert.match(popupCss, /touch-action:\s*pan-y/);
        assert.match(optionsCss, /max-width:\s*600px/);
        assert.match(optionsCss, /min-width:\s*0/);
    });

    test(`${browser}: non-code assets preserve source bytes and encoding`, () => {
        for (const name of assets.filter(name => !/\.(js|html|css)$/.test(name))) {
            assert.ok(readFileSync(join(packageDir, name)).equals(readFileSync(join(root, name))), name);
        }
    });

    test(`${browser}: extension scripts parse and shared URL helpers work`, () => {
        for (const name of assets.filter(name => name.endsWith('.js'))) {
            new Script(readFileSync(join(packageDir, name), 'utf8'), { filename: name });
        }
        const context = { URL };
        runInNewContext(readFileSync(join(packageDir, 'shared.js'), 'utf8'), context);
        const shared = context.VolumeControlShared;
        assert.equal(shared.normalizeDomainInput('https://www.example.com/path'), 'example.com');
        assert.equal(shared.normalizeDomainInput('http://[::1]:8080/path'), '[::1]:8080');
        assert.equal(shared.normalizeDomainInput('https://bücher.example/path'), 'xn--bcher-kva.example');
        assert.equal(shared.normalizeBlocklistEntryInput('http://[::1]:8080/media'), '[::1]:8080/media');
        assert.equal(shared.normalizeBlocklistEntryInput('https://www.example.com/videos/*'), 'example.com/videos/*');
        assert.equal(shared.normalizeBlocklistEntryInput('https://EXAMPLE.com/Case/Path/?x=1#top'), 'example.com/Case/Path');
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/videos/one', 'example.com/videos/*'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/videos/one', 'example.com/videos'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/Videos/one', 'example.com/videos'), false);
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/', 'example.com/videos/*'), false);
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/videos', 'example.com/videos/*'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/videos/a/b', 'example.com/videos/*'), true);
        assert.equal(shared.normalizeBlocklistEntryInput('*.example.com'), '*.example.com');
        assert.equal(shared.isUrlBlockedByEntry('https://sub.example.com/', '*.example.com'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://example.com/', '*.example.com'), false);
        assert.equal(shared.isUrlRememberedByEntry('https://sub.example.com/', '*.example.com'), true);
        assert.equal(shared.isUrlRememberedByEntry('https://example.com/', '*.example.com'), false);
        assert.equal(shared.isUrlRememberedByEntry('https://example.com/videos', 'example.com/videos/*'), true);
        assert.equal(shared.isUrlRememberedByEntry('https://example.com/videos/a/b', 'example.com/videos/*'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://www.tv/', 'www.tv'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://example.tv/', 'www.tv'), false);
        assert.equal(shared.isUrlBlockedByEntry('https://www.io/', 'www.io'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://example.io/', 'www.io'), false);
        assert.equal(shared.isUrlBlockedByEntry('https://owner.github.io/', 'github.io'), false);
        assert.equal(shared.isUrlBlockedByEntry('https://example.co.uk/', 'co.uk'), false);
        assert.equal(shared.isPublicSuffixDomain('github.io'), true);
        assert.equal(shared.isPublicSuffixDomain('co.uk/path'), true);
        assert.equal(shared.isPublicSuffixDomain('owner.github.io'), false);
        assert.equal(shared.isUrlBlockedByEntry('https://localhost:3000/', 'localhost:3000'), true);
        assert.equal(shared.isUrlBlockedByEntry('https://localhost:3001/', 'localhost:3000'), false);
        assert.equal(shared.getSiteSettingsKey(
            { 'localhost:3000': { volume: 1 } },
            'http://localhost:3001/'
        ), null);
        assert.equal(shared.getSiteSettingsKey(
            { 'localhost:3000': { volume: 1 } },
            'http://localhost:3000/'
        ), 'localhost:3000');
        assert.equal(shared.getSiteSettingsKey({}, 'http://constructor/'), null);
        assert.equal(shared.isUrlBlockedByEntry(
            'https://www.twitch.tv/clip/SomeClipId',
            'www.twitch.tv/*/clip/*'
        ), true);
        for (const protocol of ['brave', 'opera', 'vivaldi', 'arc']) {
            assert.equal(shared.isRestrictedUrl(`${protocol}://settings/`), true);
            assert.equal(shared.extractRootDomain(`${protocol}://settings/`, { nullForInvalid: true }), null);
        }
        for (const url of ['ftp://example.com/', 'blob:https://example.com/id', 'data:text/plain,hi', 'not a URL']) {
            assert.equal(shared.isRestrictedUrl(url), true);
            assert.equal(shared.extractRootDomain(url, { nullForInvalid: true }), null);
        }
        assert.equal(shared.isRestrictedUrl('file:///C:/Music/song.mp3'), false);

        assert.equal(
            shared.normalizeSiteSettingsEntryInput('https://www.Example.com/Videos/?view=grid#top'),
            'example.com/Videos'
        );
        assert.equal(
            shared.normalizeSiteSettingsEntryInput('https://www.Example.com/Videos/?view=grid#top', { includeQuery: true }),
            'example.com/Videos?view=grid'
        );
        assert.equal(shared.extractRootDomain('file:///C:/Music/song.mp3'), 'file');

        const remembered = {
            'example.com': { volume: -2 },
            'sub.example.com': { volume: -1 },
            'example.com/videos': { volume: 3 },
            'example.com/videos/special': { volume: 6 },
            'example.com/*/season/*': { volume: 9 },
        };
        assert.equal(
            shared.getSiteSettingsKey(remembered, 'https://example.com/videos/special/episode-1'),
            'example.com/videos/special'
        );
        assert.equal(
            shared.getSiteSettingsKey(remembered, 'https://sub.example.com/videos/other'),
            'example.com/videos'
        );
        assert.equal(
            shared.getSiteSettingsKey(remembered, 'https://sub.example.com/unmatched'),
            'sub.example.com'
        );
        assert.equal(
            shared.getSiteSettingsKey(remembered, 'https://example.com/show/season/1'),
            'example.com/*/season/*'
        );
        assert.equal(
            shared.getSiteSettingsKey(remembered, 'https://example.com/unmatched'),
            'example.com'
        );
        assert.equal(
            shared.getSiteSettingsKey({ 'Local File': { volume: 1 } }, 'file:///C:/Music/song.mp3'),
            'Local File'
        );
        const queryScoped = {
            'example.com/watch': { volume: 1 },
            'example.com/watch?v=abc': { volume: 2 },
            'example.com/watch?v=*': { volume: 3 }
        };
        assert.equal(
            shared.getSiteSettingsKey(queryScoped, 'https://example.com/watch?v=abc'),
            'example.com/watch?v=abc'
        );
        assert.equal(
            shared.getSiteSettingsKey(queryScoped, 'https://example.com/watch?v=xyz'),
            'example.com/watch?v=*'
        );
    });
}

test('background serializes hotkeys and remembered-setting mutations', () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    assert.match(source, /const commandChains = new Map\(\)/);
    assert.match(source, /let siteSettingsMutationChain = Promise\.resolve\(\)/);
    assert.match(source, /type === "mergeForUrl"/);
    assert.match(source, /type === "ensureForUrl"/);
    assert.match(source, /if \(!domainState \|\| domainState\.blocked\) return/);
    assert.match(source, /enqueueCommand\(command, tab\)/);
    assert.match(source, /message\.command === "getTopTabUrl"/);
});

test('remembered profile lookup and writes treat prototype-like host keys as own data', () => {
    const sharedContext = { URL };
    runInNewContext(readFileSync(join(root, 'shared.js'), 'utf8'), sharedContext);
    assert.equal(sharedContext.VolumeControlShared.getSiteSettingsKey({}, 'http://constructor/'), null);

    const record = {};
    const helper = readFileSync(join(root, 'background.js'), 'utf8')
        .match(/function setOwnRecordValue\(record, key, value\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(helper, 'background must expose a safe own-property record writer');
    runInNewContext(`${helper}; setOwnRecordValue(record, '__proto__', { volume: 5 });`, { record });
    assert.equal(Object.prototype.hasOwnProperty.call(record, '__proto__'), true);
    assert.equal(record.__proto__.volume, 5);
    assert.equal(Object.getPrototypeOf(record), Object.prototype);
});

test('topUrlChanged accepts only the top frame and same-origin page URL updates', () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    const start = source.indexOf('if (message.command === "topUrlChanged")');
    const end = source.indexOf('if (message.command !== "showNativeVolumeFeedback")', start);
    assert.ok(start >= 0 && end > start);
    const handler = source.slice(start, end);
    assert.match(handler, /sender\.frameId !== 0/);
    assert.match(handler, /requested\.origin === current\.origin/);
    assert.match(handler, /let url = tabUrl/);
});

test('content scripts resolve iframe profiles from the top tab URL and refresh on SPA navigation', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /async function resolveControlUrl\(\)/);
    assert.match(source, /runtimeSendMessage\(\{ command: "getTopTabUrl" \}\)/);
    assert.match(source, /msg\.command === "profileUrlChanged"/);
    assert.match(source, /let startGeneration = 0/);
    assert.match(source, /generation !== startGeneration/);
    assert.match(source, /command: "topUrlChanged"/);
    assert.match(source, /const PAGE_BRIDGE_TOKEN/);
    assert.match(source, /data\.token !== PAGE_BRIDGE_TOKEN/);
    assert.match(source, /let pageHookActivated = false/);
    assert.match(source, /pageHookActivated = true/);
    assert.doesNotMatch(source, /if \(!currentState\.enabled && !pageHookActivated\) return/);
    assert.match(source, /stopBoostLimitObserver\(\)/);
    assert.match(source, /command: "frameBoostLimitReport"/);
    assert.match(source, /if \(!reason && lastPostedFrameReport\.reason === null && !force\) return/);
    assert.match(source, /reportFrameBoostLimit\(true\)/);
    assert.match(source, /getSiteSettingsKey\(data\.siteSettings \|\| \{\}, controlUrl\)/);
    assert.match(source, /isUrlBlockedByEntries\(controlUrl, data\.fqdns \|\| \[\]\)/);
});

test('bridge observability and maintenance work are limited to active documents', () => {
    const hook = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.doesNotMatch(hook, /__volumeControlPageAudioHook|volumeControlNavigationPatched/);
    assert.match(hook, /data\.handshake === true[\s\S]*?postToContentScript\("hookReady"\)/);
    assert.match(hook, /!state\.extensionActive \|\| !state\.enabled \|\| !hasAudioActivity\(\)/);
    assert.match(hook, /pageActivityAnnounced \|\| !state\.extensionActive \|\| !state\.enabled/);
    assert.doesNotMatch(content, /ensurePageBridgeResync/);
    assert.match(content, /data\.command === "pageActivity"[\s\S]*?ensurePageBridgeHeartbeat\(\)/);
});

test('browser API wrapper uses Promise APIs for Firefox and callbacks for Chromium', async () => {
    const source = readFileSync(join(root, 'shared.js'), 'utf8');
    const firefox = { browser: { runtime: { lastError: null } }, URL };
    runInNewContext(source, firefox);
    let firefoxArgCount = 0;
    const promiseResult = await firefox.VolumeControlShared.callApi(function () {
        firefoxArgCount = arguments.length;
        return Promise.resolve('promise');
    }, ['value']);
    assert.equal(promiseResult, 'promise');
    assert.equal(firefoxArgCount, 1);

    const chromium = { chrome: { runtime: { lastError: null } }, URL };
    runInNewContext(source, chromium);
    let chromiumArgCount = 0;
    const callbackResult = await chromium.VolumeControlShared.callApi(function (value, callback) {
        chromiumArgCount = arguments.length;
        callback(value);
    }, ['callback']);
    assert.equal(callbackResult, 'callback');
    assert.equal(chromiumArgCount, 2);
});

test('manifest grants only the declared web origins and required extension APIs', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.permissions, ['storage']);
    assert.equal(manifest.host_permissions.includes('<all_urls>'), false);
    assert.equal(manifest.permissions.includes('activeTab'), false);
    assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*', 'file:///*']);
    for (const script of manifest.content_scripts) {
        assert.deepEqual(script.matches, manifest.host_permissions);
    }
});

test('release workflow pins actions, limits write scopes, and gates mutating jobs', () => {
    const workflow = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8');
    const actionRefs = workflow.match(/uses:\s+[^@\s]+@([^\s#]+)/g) || [];
    assert.ok(actionRefs.length > 0);
    assert.ok(actionRefs.every(ref => /@[0-9a-f]{40}/i.test(ref)), 'all actions must use full commit SHAs');
    assert.match(workflow, /permissions:\s*\n\s+actions: read\s*\n\s+contents: read/);
    const jobBlock = (name) => {
        const match = new RegExp(`^  ${name}:`, 'm').exec(workflow);
        assert.ok(match, `missing ${name} job`);
        const start = match.index;
        const remaining = workflow.slice(start + 1);
        const relativeEnd = remaining.search(/\n(?=  [A-Za-z0-9_-]+:[ \t]*$)/m);
        return workflow.slice(start, relativeEnd === -1 ? workflow.length : start + 1 + relativeEnd);
    };
    for (const [job, environment] of [
        ['tag', 'release-publishing'],
        ['github_release', 'release-publishing'],
        ['userscript_sync', 'release-publishing'],
        ['firefox_release', 'browser-store-publishing'],
        ['edge_release', 'browser-store-publishing']
    ]) {
        const block = jobBlock(job);
        assert.match(block, new RegExp(`environment:\\s*\\n\\s+name: ${environment}`), `${job} environment`);
        assert.equal((block.match(/^\s{4}environment:/gm) || []).length, 1, `${job} has one environment`);
    }
    assert.match(jobBlock('tag'), /permissions:\s*\n\s+contents: write/);
    assert.match(jobBlock('github_release'), /permissions:\s*\n\s+contents: write/);
    assert.match(jobBlock('userscript_sync'), /permissions:\s*\n\s+contents: write/);
    assert.match(workflow, /DEFAULT_BRANCH:\s+\$\{\{ github\.event\.repository\.default_branch \}\}/);
    assert.doesNotMatch(workflow, /^\s*run:.*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/m);
});


test('normalizer input detection is upstream of the manual slider in all audio paths', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(page, /connectNative\(inputAnalyser, gain\)/);
    assert.match(page, /connectNative\(route\.source, inputAnalyser\)/);
    assert.match(page, /connectNative\(source, graph\.inputAnalyser/);
    assert.match(page, /connectNative\(this, graph\.inputAnalyser/);
    assert.match(page, /connectNative\(masterGain, graph\.inputAnalyser\)/);
    assert.match(page, /sourceAnalyser\.getFloatTimeDomainData\(processor\.inputBuffer\)/);
    assert.doesNotMatch(page, /gainDb \+ \(config\.targetDb - rmsDb\)/);
    assert.match(content, /input\.connect\(gain\)/);
    assert.match(content, /source\.connect\(tc\.vars\.inputAnalyserNode\)/);
    assert.match(content, /sourceAnalyser\.getFloatTimeDomainData\(tc\.vars\.inputAnalyserBuffer\)/);
    assert.doesNotMatch(content, /gainDb \+ \(config\.targetDb - rmsDb\)/);
});

test('moving volume slider cannot cause the MAIN-world normalizer to compensate', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {');
    const end = source.indexOf('    function updateNormalizerAndMeter() {', start);
    assert.ok(start >= 0 && end > start);
    let outputAmplitude = 0.1;
    let manualGain = 1;
    const input = { fftSize: 1024, getFloatTimeDomainData: (data) => data.fill(0.1) };
    const output = { fftSize: 1024, getFloatTimeDomainData: (data) => data.fill(outputAmplitude) };
    const controls = { lastGain: null, cancelScheduledValues() {}, setTargetAtTime(gain) { this.lastGain = gain; } };
    const processor = {
        inputAnalyser: input, analyser: output,
        context: { state: 'running', currentTime: 1 },
        gain: { gain: controls }, normalizerGainDb: 0
    };
    const state = { normalizerEnabled: true, extensionActive: true, enabled: true, muted: false };
    const config = { targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 100 };
    const sample = runInNewContext('(function () {\n' + source.slice(start, end) + '\nreturn sampleProcessor;\n})()', {
        state, mediaSourceGain: () => 1, normalizeNormalizerConfig: () => config, configureLimiter: () => {},
        effectiveGain: () => manualGain, dbToGain: dB => 10 ** (dB / 20)
    });
    for (let n = 0; n < 40; n++) sample(processor);
    const settledGain = processor.normalizerGainDb;
    const settledOutput = controls.lastGain;

    // Move the volume slider -20 dB. The post-fader output drops 20 dB,
    // but the normalizer's SOURCE detector sees exactly the same source.
    manualGain = 0.1;
    outputAmplitude = 0.01;
    for (let n = 0; n < 40; n++) sample(processor);
    assert.ok(Math.abs(processor.normalizerGainDb - settledGain) < 0.02,
        'AGC gain must not move in response to manual slider changes');
    assert.ok(Math.abs(controls.lastGain / settledOutput - 0.1) < 0.005,
        'manual slider attenuation must remain a -20 dB adjustment');
});

test('moving volume slider cannot cause the isolated-world normalizer to compensate', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {');
    const end = source.indexOf('function ensureIsolatedNormalizerTimer() {', start);
    assert.ok(start >= 0 && end > start);
    let outputAmplitude = 0.1;
    const output = { fftSize: 1024, getFloatTimeDomainData: (data) => data.fill(outputAmplitude) };
    const input = { fftSize: 1024, getFloatTimeDomainData: (data) => data.fill(0.1) };
    const controls = { lastGain: null, cancelScheduledValues() {}, setTargetAtTime(gain) { this.lastGain = gain; } };
    const tc = {
        vars: {
            normalizerEnabled: true, normalizerGainDb: 0, muted: false, isBlocked: false, dB: 0,
            audioCtx: { state: 'running', currentTime: 1 }, analyserNode: output,
            inputAnalyserNode: input, gainNode: { gain: controls }
        },
        settings: { normalizerConfig: {} }
    };
    const sample = runInNewContext('(function () {\n' + source.slice(start, end) + '\nreturn sampleIsolatedNormalizer;\n})()', {
        tc, normalizeNormalizerConfig: () => ({ targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 100 }),
        configureIsolatedLimiter: () => {}, getGainValue: db => 10 ** (db / 20)
    });
    for (let n = 0; n < 40; n++) sample();
    const settledGain = tc.vars.normalizerGainDb;
    const settledOutput = controls.lastGain;
    tc.vars.dB = -20;
    outputAmplitude = 0.01;
    for (let n = 0; n < 40; n++) sample();
    assert.ok(Math.abs(tc.vars.normalizerGainDb - settledGain) < 0.02);
    assert.ok(Math.abs(controls.lastGain / settledOutput - 0.1) < 0.005);
});


test('offline 4x FIR peak lab catches inter-sample overs and stereo cancellation', () => {
    const frames = 2048;
    // A quarter-sample-shifted Nyquist/2 tone measures ~-1.4 dBFS at
    // discrete sample locations even when its reconstructed peaks exceed 0.
    const signal = Float64Array.from({ length: frames },
        (_, n) => 1.2 * Math.sin(n * Math.PI / 2 + Math.PI / 4));
    const inverted = Float64Array.from(signal, x => -x);
    const result = estimateInterSamplePeaks([signal, inverted]);
    assert.equal(result.oversamplingFactor, 4);
    assert.equal(result.compliantTruePeakMeter, false,
        'the offline diagnostic is not certified to BS.1770');
    assert.ok(result.samplePeak < 1, 'all actual PCM samples are below full scale');
    assert.ok(result.interpolatedPeak > 1.1,
        'reconstructed waveform peaks above full-scale between samples');
    assert.ok(result.interSampleOvershootDb > 2,
        'the per-channel estimate should expose multi-dB inter-sample overs');
    assert.ok(Math.abs(result.channels[0].interpolatedPeak -
        result.channels[1].interpolatedPeak) < 1e-10,
        'opposite-phase channels must not cancel in the peak detector');
    const silent = estimateInterSamplePeaks([new Float32Array(128)]);
    assert.equal(silent.samplePeak, 0);
    assert.equal(silent.interpolatedPeak, 0);
    assert.equal(silent.samplePeakDb, -Infinity);
    assert.throws(() => estimateInterSamplePeaks([
        new Float32Array([0, 1]), new Float32Array([0])
    ]), /same non-zero frame length/);
    assert.throws(() => estimateInterSamplePeaks([new Float32Array([NaN, 1])]),
        /Non-finite PCM sample/);
    const pcm = Float32Array.from([0.2, -0.7, 0.5, -0.2]);
    const before = Array.from(pcm);
    estimateInterSamplePeaks([pcm]);
    assert.deepEqual(Array.from(pcm), before, 'analysis must not modify audio');
});

test('lookahead prototype bounds inter-sample over without flattening channel balance', () => {
    for (const sampleRate of [44100, 48000, 96000]) {
        const frames = 4096;
        const testInput = Float32Array.from({ length: frames },
            (_, n) => 1.2 * Math.sin(n * Math.PI / 2 + Math.PI / 4));
        const first = new Float32Array(frames + 2048);
        first.set(testInput);
        const second = Float32Array.from(first, value => -value);
        const before = estimateInterSamplePeaks([first, second]);
        assert.ok(before.samplePeak < 1 && before.interpolatedPeak > 1.1);
        const limiter = new LookaheadTruePeakLimiter({ sampleRate, channels: 2 });
        const out = limiter.process([first, second]);
        const after = estimateInterSamplePeaks(out);
        assert.ok(after.interpolatedPeakDb < -0.9,
            `lookahead should keep reconstructed musical peaks beneath -0.9 dBFS at ${sampleRate} Hz: ${after.interpolatedPeakDb}`);
        assert.ok(limiter.maximumDetectedPeak > 1.1);
        assert.equal(limiter.maximumInputSample < 1, true);
        for (let i = 0; i < 100; i++) {
            assert.equal(out[0][i], 0, 'output begins with lookahead silence');
        }
        for (let i = limiter.delaySamples; i < out[0].length; i++) {
            assert.ok(Math.abs(out[0][i] + out[1][i]) < 1e-6,
                'linked gain must preserve anti-phase stereo balance');
        }
    }
});

test('lookahead prototype remains bit-identical across audio quantum boundaries', () => {
    const frames = 8192;
    const input = Float32Array.from({ length: frames }, (_, n) => {
        const envelope = n < 1000 ? 0 : n < 2500 ? 2.4 : n < 3400 ? 0.03 : 1.1;
        return envelope * Math.sin(n * 0.04 + 0.7);
    });
    const opts = { channels: 1, sampleRate: 48000, ceilingDb: -1 };
    const allAtOnce = new LookaheadTruePeakLimiter(opts).process([input])[0];
    const streaming = new LookaheadTruePeakLimiter(opts);
    const streamed = new Float32Array(frames);
    for (let start = 0; start < frames; start += 128) {
        const segment = input.subarray(start, Math.min(start + 128, frames));
        const result = new Float32Array(segment.length);
        const written = streaming.processInto([segment], [result]);
        assert.equal(written[0], result, 'processInto must use preallocated output');
        streamed.set(result, start);
    }
    assert.deepEqual(streamed, allAtOnce, 'state must survive AudioWorklet 128-frame blocks');
    const truePeak = estimateInterSamplePeaks([streamed]);
    assert.ok(truePeak.interpolatedPeakDb < -0.7,
        `crest-factor changes should remain under the safety reference: ${truePeak.interpolatedPeakDb}`);
    streaming.reset();
    assert.equal(streaming.position, 0);
    assert.equal(streaming.gain, 1);
    const afterReset = streaming.process([new Float32Array(512)])[0];
    assert.ok(afterReset.every(x => x === 0), 'stream reset cannot replay stale audio');
});

test('lookahead prototype rejects malformed frames before they leak into future blocks', () => {
    const limiter = new LookaheadTruePeakLimiter({ sampleRate: 48000, channels: 2 });
    assert.throws(() => limiter.process([new Float32Array(10)]), /configured number/);
    assert.throws(() => limiter.process([new Float32Array(5), new Float32Array(4)]),
        /equal, non-zero lengths/);
    assert.throws(() => limiter.processInto(
        [new Float32Array(10), new Float32Array(10)],
        [new Float32Array(10), new Float32Array(9)]),
        /matching all input channels/);
    const same = new Float32Array(128);
    assert.throws(() => limiter.processInto([same, new Float32Array(128)],
        [same, new Float32Array(128)]), /separate output PCM buffers/);

    assert.throws(() => limiter.process([new Float32Array([NaN]), new Float32Array([0])]),
        /Non-finite PCM/);
    assert.equal(limiter.position, 0, 'invalid PCM resets any buffered output');
    assert.throws(() => new LookaheadTruePeakLimiter({ sampleRate: 1000 }), /sampleRate/);
    assert.throws(() => new LookaheadTruePeakLimiter({ channels: 9 }), /channels/);
});

test('automatic normalization gains are bounded by source peaks and silence gate in both worlds', () => {
    for (const file of ['page-audio-hook.js', 'cs.js']) {
        const src = readFileSync(join(root, file), 'utf8');
        const start = src.indexOf('function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {');
        const end = src.indexOf(file === 'cs.js' ? 'function activeIsolatedMediaCount(pendingElement = null) {' : 'function sampleProcessor(processor) {', start);
        assert.ok(start >= 0 && end > start, file + ': missing gain guard');
        const update = runInNewContext('(' + src.slice(start, end).trim() + '\n)');
        const cfg = { targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 };

        assert.equal(update(12, -65, -50, cfg), 0, 'no boost of quiet background/noise');
        assert.equal(update(10, -55, -40, cfg), 0, 'gate boundary resets stale boost');
        assert.equal(update(10, NaN, -30, cfg), 0, 'bad RMS fails to unity');
        assert.equal(update(10, -30, NaN, cfg), 0, 'missing peak fails to unity');
        assert.equal(update(12, -25, -0.1, cfg), -2.9, 'sudden full-scale peak sheds previous boost immediately');
        assert.ok(update(0, -32, -23, cfg) > 0, 'quiet valid content can gain boost');
        assert.ok(update(0, -32, -23, cfg) < 12, 'gain increases gradually');

        let gain = 0;
        for (let n = 0; n < 50; n++) gain = update(gain, -24, -4, cfg);
        assert.ok(gain <= 1.001, 'source peak headroom must cap RMS-requested boost');
        assert.ok(gain >= 0.95);

        const highCfg = { ...cfg, maxBoostDb: 24 };
        let highGain = 0;
        for (let n = 0; n < 100; n++) highGain = update(highGain, -50, -45, highCfg);
        assert.ok(highGain <= 24, 'even user-selected high boost remains bounded');
        assert.match(src, /(?:inputAnalyser|input)\.fftSize = 8192/);
        assert.match(src, /0\.008 : 0\.035/);
    }
});



test('music leveling preserves dynamics and resets safely while adaptive remains fast', () => {
    for (const file of ['page-audio-hook.js', 'cs.js']) {
        const src = readFileSync(join(root, file), 'utf8');
        const start = src.indexOf('function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {');
        const end = src.indexOf(file === 'cs.js' ? 'function activeIsolatedMediaCount(pendingElement = null) {' : 'function sampleProcessor(processor) {', start);
        const gainFor = runInNewContext('(' + src.slice(start, end).trim() + '\n)');
        const config = { mode: 'music', targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 };
        const memory = {};
        let gain = 0;
        for (let n = 0; n < 24; n++) gain = gainFor(gain, -30, -20, config, memory);
        assert.ok(gain <= 0, file + ': no early intro boost');
        for (let n = 0; n < 90; n++) gain = gainFor(gain, -30, -20, config, memory);
        assert.ok(gain > 1 && gain <= 12, file + ': steady quiet music should rise slowly');
        const beforeTransient = gain;
        gain = gainFor(gain, -12, -13, config, memory);
        assert.ok(gain >= beforeTransient - 1, file + ': transient should not force an audible volume plunge');
        const actualDigitalSilence = gain;
        gain = gainFor(gain, -120, -Infinity, config, memory);
        assert.equal(gain, actualDigitalSilence, file + ': digital silence must hold gain instead of instantly resetting');
        // The sampled output reports real digital silence as -Infinity peak,
        // but malformed live analyser data must still fail to unity.
        assert.equal(gainFor(8, NaN, NaN, config, {}), 0,
            file + ': invalid analyser samples never retain stale boost');
        const beforeSilence = gain;
        for (let n = 0; n < 10; n++) gain = gainFor(gain, -120, -120, config, memory);
        assert.equal(gain, beforeSilence, file + ': fade does not pump the gain');
        for (let n = 0; n < 21; n++) gain = gainFor(gain, -120, -120, config, memory);
        assert.equal(gain, 0, file + ': extended silence resets gain and history');
        gain = gainFor(0, -30, -20, config, memory);
        assert.ok(gain <= 0, file + ': new song starts without stale boost');
        const quietHistory = {};
        let heldAttenuation = -15;
        heldAttenuation = gainFor(heldAttenuation, -24, -22, config, quietHistory);
        for (let n = 0; n < 42; n++) heldAttenuation = gainFor(heldAttenuation, -120, -Infinity, config, quietHistory);
        assert.ok(heldAttenuation <= -14 && heldAttenuation >= -15,
            file + ': dramatic pause must not undo protective attenuation');
        let boostedBeforeSilence = 12;
        const boostedHistory = {};
        boostedBeforeSilence = gainFor(boostedBeforeSilence, -28, -25, config, boostedHistory);
        for (let n = 0; n < 42; n++) boostedBeforeSilence = gainFor(boostedBeforeSilence, -120, -Infinity, config, boostedHistory);
        assert.equal(boostedBeforeSilence, 0,
            file + ': digital silence must discard positive boost before a new loud segment');
        gain = gainFor(10, -25, -0.1, config, memory);
        assert.equal(gain, 0, file + ': loud new peak removes positive boost without permanent extra attenuation');
        const peakHistory = {};
        let peakLimitedGain = gainFor(0, -35, -0.1, config, peakHistory);
        assert.equal(peakLimitedGain, 0, file + ': full-scale music without boost must not be attenuated solely for headroom');
        for (let n = 0; n < 200; n++) peakLimitedGain = gainFor(peakLimitedGain, -35, -25, config, peakHistory);
        assert.ok(peakLimitedGain > 0, file + ': a lone transient eventually releases its peak hold');
        assert.ok(peakHistory.peakDb < -16, file + ': stale peak must decay instead of persisting all song');
        const fast = gainFor(0, -30, -20, { ...config, mode: 'adaptive' }, {});
        assert.ok(fast > 0, file + ': adaptive responds immediately');
    }
});

test('legacy normalizer configurations stay Adaptive while fresh installs default to Music', () => {
    const context = { URL };
    runInNewContext(readFileSync(join(root, 'shared.js'), 'utf8'), context);
    const shared = context.VolumeControlShared;
    assert.equal(shared.DEFAULT_NORMALIZER_CONFIG.mode, 'music');
    assert.equal(shared.normalizeNormalizerConfig(shared.DEFAULT_NORMALIZER_CONFIG).mode, 'music');
    assert.equal(shared.normalizeNormalizerConfig({ targetDb: -16, responseMs: 600 }).mode, 'adaptive');
    assert.equal(shared.normalizeNormalizerConfig({ mode: 'adaptive' }).mode, 'adaptive');
    assert.equal(shared.normalizeNormalizerConfig({ mode: 'music' }).mode, 'music');
    for (const file of ['page-audio-hook.js', 'cs.js']) {
        const src = readFileSync(join(root, file), 'utf8');
        assert.match(src, /musicLevelState = null/, file + ': resetting history is required');
    }
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(page, /previousNormalizerMode !== state.normalizerConfig.mode/, 'page-mode switches reset graph gain');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(content, /previousNormalizerMode !== tc.settings.normalizerConfig.mode/, 'isolated mode switches reset gain');
    assert.match(content, /element.addEventListener\('emptied', resetIsolatedSongGain/, 'captured media source swap resets stale gain');
    assert.match(content, /element.addEventListener\('ended', resetIsolatedSongGain/, 'captured media end resets stale gain');
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(options, /normalizerResponseMs.disabled = !adaptive/, 'response speed disabled while Music is selected');
});

test('isolated track boundaries reset stale gain without interrupting another playing media element', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('const resetIsolatedSongGain = (event) => {');
    const end = source.indexOf("element.addEventListener('seeking', resetIsolatedSongGain", start);
    assert.ok(start > 0 && end > start, 'isolated source-boundary reset must be wired');
    const current = { paused: true, ended: true, muted: false, volume: 1 };
    const other = { paused: false, ended: false, muted: false, volume: 1 };
    const param = {
        value: 5, cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; }
    };
    const tc = { vars: {
        mediaElements: new Set([current, other]),
        normalizerEnabled: true, normalizerGainDb: 12,
        musicLevelState: { peakDb: -2 }, normalizerPeakDb: -4,
        gainNode: { gain: param }, audioCtx: { currentTime: 2 },
        isolatedOutputUsesLimiter: true, dB: 0, muted: false, isBlocked: false
    }, settings: { debugMode: false } };
    const reset = runInNewContext('(() => { ' + source.slice(start, end) +
        '; return resetIsolatedSongGain; })()', {
        tc, element: current,
        isMediaPlaying: el => !el.paused && !el.ended,
        isAudibleMediaElement: el => !el.muted && el.volume > 0,
        getGainValue: db => 10 ** (db / 20), log: () => {}
    });
    reset();
    assert.equal(tc.vars.normalizerGainDb, 12, 'playing secondary source keeps its gain');
    assert.equal(param.value, 5, 'do not cut over the active second source');
    other.paused = true;
    reset();
    assert.equal(tc.vars.normalizerGainDb, 0, 'single-source playlist clears auto gain');
    assert.equal(tc.vars.musicLevelState, null, 'new song requires fresh loudness history');
    assert.equal(param.value, 1, 'AudioParam is reset immediately, not after a 100ms tick');
    tc.vars.normalizerGainDb = -14;
    tc.vars.musicLevelState = { rmsDb: -4 };
    reset({ type: 'seeking' });
    assert.equal(tc.vars.normalizerGainDb, -14, 'seek must keep protective negative gain');
    assert.ok(Math.abs(param.value - 10 ** (-14 / 20)) < 0.00001,
        'seek must not briefly jump from negative auto gain to full-scale audio');
    tc.vars.normalizerGainDb = 12;
    reset({ type: 'seeking' });
    assert.equal(tc.vars.normalizerGainDb, 0, 'seek must discard positive automatic boost');
    assert.equal(param.value, 1);
});

test('seeking clears stale automatic boost immediately on captured audio routes', () => {
    const main = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = main.indexOf('const resetGainOnSeek = () => {');
    const end = main.indexOf('            listen("play", applyOnPlay,', start);
    assert.ok(start >= 0 && end > start, 'MAIN seek handler and event must exist');
    const el = { paused: false, ended: false };
    const route = {
        normalizerGainDb: 12,
        musicLevelState: { rmsDb: -31, peakDb: -20 },
        meterPeakDb: -8,
        sourceGainResetPending: false,
        outputConnected: true
    };
    const state = { normalizerEnabled: true, extensionActive: true, enabled: true };
    const events = [];
    const mediaRoutes = new Map([[el, route]]);
    const wireMediaRoute = r => {
        events.push('wire');
        if (r.sourceGainResetPending) {
            events.push('reset');
            r.sourceGainResetPending = false;
        }
    };
    const listen = (evt, fn) => { if (evt === 'seeking') events.push(fn); };
    runInNewContext('(() => { ' + main.slice(start, end) + ' })()', {
        element: el, state, mediaRoutes, wireMediaRoute, listen,
        scheduleMediaRouteRecovery: () => events.push('retry')
    });
    const seek = events.find(e => typeof e === 'function');
    assert.equal(typeof seek, 'function');
    seek();
    assert.equal(route.normalizerGainDb, 0, 'previous positive music boost cleared on seek');
    assert.equal(route.musicLevelState, null, 'seek starts new loudness history');
    assert.equal(route.meterPeakDb, -Infinity);
    assert.equal(route.sourceGainResetPending, false, 'route resets gain immediately');
    assert.deepEqual(events.filter(e => typeof e === 'string'), ['wire', 'reset']);
    route.normalizerGainDb = -12;
    route.musicLevelState = { peakDb: -8 };
    seek();
    assert.equal(route.normalizerGainDb, -12, 'MAIN seek must keep protective attenuation');
    assert.equal(route.musicLevelState, null, 'MAIN seek starts a fresh history');
    route.normalizerGainDb = 8;
    state.normalizerEnabled = false;
    seek();
    assert.equal(route.normalizerGainDb, 8, 'Normalize-off playback remains untouched');
    assert.match(isolated,
        /element.addEventListener\('seeking', resetIsolatedSongGain, \{ passive: true \}\)/,
        'isolated captured media seeks reset gain before next 100ms sample');
});

test('pause and idle keep protective attenuation but discard stale positive automatic boost', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const helperStart = source.indexOf('    function discardStalePositiveNormalizerGain(route) {');
    const helperEnd = source.indexOf('    function wireMediaRoute(route) {', helperStart);
    assert.ok(helperStart >= 0 && helperEnd > helperStart, 'pause/idle gain reset helper must exist');
    const helper = source.slice(helperStart, helperEnd);
    const applyStart = source.indexOf('    function applyMediaElementState(element, options = {}) {');
    const applyEnd = source.indexOf('    function detachMediaElementListeners(element) {', applyStart);
    assert.ok(applyStart >= 0 && applyEnd > applyStart, 'applyMediaElementState must exist');

    const element = { paused: true, ended: false };
    const entry = { baseVolume: 1 };
    const route = {
        normalizerGainDb: 12,
        musicLevelState: { rmsDb: -28, peakDb: -18 },
        meterPeakDb: -6,
        sourceGainResetPending: false,
        outputConnected: true,
        muteNative: false,
        sourceKind: 'mediaElement'
    };
    const mediaRoutes = new Map([[element, route]]);
    const state = { normalizerEnabled: true, extensionActive: true, enabled: true };
    let wireCalls = 0;
    const apply = runInNewContext('(() => {\n' + helper + '\n' + source.slice(applyStart, applyEnd) +
        '\nreturn applyMediaElementState;\n})()', {
        element,
        state,
        mediaRoutes,
        isMediaElement: value => value === element,
        getMediaState: () => entry,
        effectiveGain: () => 1,
        resetDirectMediaStreamRoute: () => {},
        setNativeVolume: () => {},
        isMediaPlaying: el => !el.paused && !el.ended,
        isAudibleMediaElement: () => true,
        wireMediaRoute: () => { wireCalls++; },
        nativeVolumeForBase: (el, base) => base,
        scheduleMediaRouteRecovery: () => {},
        mediaNeedsAudioRoute: () => true,
        ensureMediaRoute: () => route,
        writeFallbackVolume: () => {}
    });

    apply(element);
    assert.equal(route.normalizerGainDb, 0, 'idle existing route drops stale positive boost');
    assert.equal(route.musicLevelState, null, 'idle existing route starts fresh loudness history');
    assert.equal(route.meterPeakDb, -Infinity);
    assert.equal(route.sourceGainResetPending, true, 'AudioParam resets before resume');
    assert.equal(wireCalls, 1);

    route.normalizerGainDb = -12;
    route.musicLevelState = { rmsDb: -4 };
    route.meterPeakDb = -3;
    route.sourceGainResetPending = false;
    apply(element);
    assert.equal(route.normalizerGainDb, -12, 'idle route must retain protective attenuation');
    assert.equal(route.musicLevelState, null);
    assert.equal(route.sourceGainResetPending, true);

    route.normalizerGainDb = 8;
    route.musicLevelState = { rmsDb: -30 };
    route.meterPeakDb = -8;
    route.sourceGainResetPending = false;
    state.normalizerEnabled = false;
    apply(element);
    assert.equal(route.normalizerGainDb, 8, 'Normalize-off playback remains untouched');

    // The pause event itself must also arm the reset so a quick pause/resume
    // cannot resume with stale positive gain before an idle state sync arrives.
    const suspendStart = source.indexOf('            const suspendWhenIdle = () => {');
    const suspendEnd = source.indexOf('            const applyOnVolumeChange = () => {', suspendStart);
    assert.ok(suspendStart >= 0 && suspendEnd > suspendStart, 'pause handler must exist');
    const pauseElement = {};
    const pauseRoute = {
        normalizerGainDb: 10,
        musicLevelState: { rmsDb: -26 },
        meterPeakDb: -5,
        sourceGainResetPending: false
    };
    const pauseRoutes = new Map([[pauseElement, pauseRoute]]);
    const timers = [];
    const suspendWhenIdle = runInNewContext('(() => {\n' + helper + '\n' +
        source.slice(suspendStart, suspendEnd) + '\nreturn suspendWhenIdle;\n})()', {
        element: pauseElement,
        mediaRoutes: pauseRoutes,
        state: { normalizerEnabled: true, extensionActive: true, enabled: true },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        suspendMediaContextIfIdle: () => {}
    });
    suspendWhenIdle();
    assert.equal(pauseRoute.normalizerGainDb, 0, 'pause discards stale positive boost immediately');
    assert.equal(pauseRoute.musicLevelState, null);
    assert.equal(pauseRoute.meterPeakDb, -Infinity);
    assert.equal(pauseRoute.sourceGainResetPending, true);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 250);
});

test('isolated fallback stops unsafe automatic boost when two captured sources play', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function activeIsolatedMediaCount(pendingElement = null) {');
    const end = source.indexOf('function sampleIsolatedNormalizer() {', start);
    assert.ok(start >= 0 && end > start, 'concurrent isolated guard must exist');
    const first = { paused: false, ended: false, muted: false, volume: 1 };
    const second = { paused: false, ended: false, muted: false, volume: 1 };
    const captured = new WeakMap([[first, { connected: true }], [second, { connected: false }]]);
    const param = { value: 3, history: [],
        cancelScheduledValues(t) { this.history.push(['cancel', t]); },
        setValueAtTime(value, t) { this.value = value; this.history.push(['set', value, t]); }
    };
    const tc = { vars: {
        mediaElements: new Set([first, second]), capturedMediaSources: captured,
        normalizerEnabled: true, normalizerGainDb: 12,
        musicLevelState: { rmsDb: -32 }, audioCtx: { currentTime: 2 },
        gainNode: { gain: param }, isolatedOutputUsesLimiter: true,
        dB: 0, muted: false, isBlocked: false
    }, settings: { debugMode: false } };
    let limiterUpdates = 0;
    const fn = runInNewContext('(() => { ' + source.slice(start, end) +
        '; return { activeIsolatedMediaCount, guardConcurrentIsolatedNormalizer }; })()', {
        tc, isMediaPlaying: element => !element.paused && !element.ended,
        isAudibleMediaElement: element => !element.muted && element.volume > 0,
        getGainValue: db => 10 ** (db / 20),
        configureIsolatedLimiter: () => { limiterUpdates++; }, log: () => {}
    });
    assert.equal(fn.activeIsolatedMediaCount(), 1);
    assert.equal(fn.guardConcurrentIsolatedNormalizer(), false);
    assert.equal(tc.vars.normalizerGainDb, 12, 'single playing source is not affected');
    // Count a freshly captured (but not yet connected) second source before
    // the first audio block can escape through the shared gain.
    assert.equal(fn.activeIsolatedMediaCount(second), 2);
    assert.equal(fn.guardConcurrentIsolatedNormalizer(second), true);
    assert.equal(tc.vars.normalizerGainDb, 0, 'pending second source must shed AGC before connection');
    assert.equal(param.value, 1, 'pending source is clamped synchronously');
    tc.vars.normalizerGainDb = 12;
    tc.vars.musicLevelState = { rmsDb: -32 };
    captured.get(second).connected = true;
    assert.equal(fn.activeIsolatedMediaCount(), 2);
    assert.equal(fn.guardConcurrentIsolatedNormalizer(), true);
    assert.equal(tc.vars.normalizerGainDb, 0, 'second source immediately sheds positive AGC');
    assert.equal(tc.vars.musicLevelState, null, 'mixed audio never reuses track loudness history');
    assert.equal(param.value, 1, 'AudioParam clamps before next 100ms sampler');
    assert.equal(limiterUpdates, 2, 'both preconnection and active second-source clamps refresh limiter safety');
    tc.vars.normalizerGainDb = -9;
    param.value = 10 ** (-9 / 20);
    assert.equal(fn.guardConcurrentIsolatedNormalizer(), true);
    assert.equal(tc.vars.normalizerGainDb, -9, 'existing negative gain remains protective');
    assert.ok(Math.abs(param.value - 10 ** (-9 / 20)) < 0.00001);
    tc.vars.normalizerGainDb = 8;
    tc.vars.dB = 6;
    assert.equal(fn.guardConcurrentIsolatedNormalizer(), true);
    assert.ok(Math.abs(param.value - 10 ** (6 / 20)) < 0.00001,
        'manual boost remains user-controlled under the compressor');
    second.paused = true;
    assert.equal(fn.activeIsolatedMediaCount(), 1);
    assert.equal(fn.guardConcurrentIsolatedNormalizer(), false);
    const content = source;
    assert.match(content, /const concurrent = guardConcurrentIsolatedNormalizer\(\)/,
        'the sampler must not calculate AGC from the combined waveform');
    assert.match(content, /if \(concurrent\) \{\s*gainDb = Math.min\(0, gainDb\)/);
    assert.match(content, /guardConcurrentIsolatedNormalizer\(\);[\s\S]*?applyState\(\);/,
        'newly captured audio must shed old boost before state routing');
    assert.match(content, /element.addEventListener\('play', \(\) => \{[\s\S]*?guardConcurrentIsolatedNormalizer\(element\);[\s\S]*?reconnectIsolatedCapturedSource\(element\)/,
        'a returning captured source must clamp before reconnecting, not after it plays');
    assert.match(content, /tc\.vars\.mediaElements\.add\(element\);\s*\/\/ This captured node[\s\S]*?guardConcurrentIsolatedNormalizer\(element\);\s*const sourceConnected = reconnectIsolatedCapturedSource\(element\)/,
        'initial MediaElementSource connection must not happen before concurrent AGC clamp');
});

test('music mode avoids needless compressor reduction at unity while protecting boosted output', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    for (const [file, source, startText, endText, scope] of [
        ['MAIN', page, '    function configureLimiter(processor) {', '    function markNode(node) {', 'main'],
        ['isolated', isolated, 'function configureIsolatedLimiter() {', 'function computeSafeNormalizerGainDb(', 'isolated']
    ]) {
        const start = source.indexOf(startText);
        const end = source.indexOf(endText, start);
        assert.ok(start >= 0 && end > start, file + ': compressor configuration block not found');
        const config = { mode: 'music', targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 };
        const limiter = Object.fromEntries(['threshold', 'knee', 'ratio', 'attack', 'release'].map(k => [k, { value: null }]));
        const state = { normalizerEnabled: true, dB: 0, normalizerConfig: config };
        const tc = { vars: { limiterNode: limiter, normalizerGainDb: 0, normalizerEnabled: true, dB: 0 },
            settings: { normalizerConfig: config, debugMode: false } };
        const fn = runInNewContext('(() => {\n' + source.slice(start, end) +
            '\nreturn ' + (scope === 'main' ? 'configureLimiter' : 'configureIsolatedLimiter') + ';})()', {
                state, tc, normalizeNormalizerConfig: () => config, log: () => {}
            });
        const configure = (gainDb) => {
            if (scope === 'main') fn({ limiter, normalizerGainDb: gainDb });
            else { tc.vars.normalizerGainDb = gainDb; fn(); }
            return limiter.threshold.value;
        };
        assert.equal(configure(0), 0, file + ': unboosted music must not compress near-fullscale peaks');
        assert.equal(configure(-6), 0, file + ': attenuated music must preserve peak dynamics');
        assert.equal(configure(3), -1, file + ': automatic boost restores conservative limiter threshold');
        if (scope === 'main') state.dB = 8;
        else tc.vars.dB = 8;
        assert.equal(configure(0), -1, file + ': positive manual boost retains limiter protection');
        if (scope === 'main') state.dB = 0;
        else tc.vars.dB = 0;
        config.mode = 'adaptive';
        assert.equal(configure(0), -1, file + ': adaptive mode keeps original limiter behavior');
    }
    assert.match(page, /if \(!Number.isFinite\(sample\)\) throw new Error\("invalid source sample"\)/);
    assert.match(isolated, /if \(!Number.isFinite\(sample\)\) throw new Error\("invalid source sample"\)/);
});

test('MAIN-world graph failures restore clamped direct output, then retry limiting', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function clampUnprotectedOutput(processor) {');
    const end = source.indexOf('    function ensureGraph(context) {', start);
    assert.ok(start >= 0 && end > start);
    let failLimiter = true;
    const names = ['gain', 'splitter', 'leftGain', 'rightGain', 'merger', 'limiter', 'analyser'];
    const graph = {};
    for (const name of names) graph[name] = { name, edges: [] };
    const destination = { name: 'destination' };
    const gainParam = {
        value: 10, history: [], cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; this.history.push(['set', value]); },
        linearRampToValueAtTime(value) { this.value = value; this.history.push(['ramp', value]); }
    };
    graph.gain.gain = gainParam;
    graph.context = { state: 'running', currentTime: 2, destination };
    graph.currentMode = null;
    graph.normalizerGainDb = 12;
    graph.limiterFallbackActive = false;
    let safeOnDirectConnection = false;
    const connectNative = (from, to) => {
        if (from === graph.limiter && to === graph.analyser && failLimiter) {
            throw new Error('limiter output rejected');
        }
        if (from === graph.gain && to === destination) {
            safeOnDirectConnection = gainParam.value <= 1;
        }
        from.edges.push(to);
    };
    const state = { extensionActive: true, enabled: true, muted: false, mono: false,
        dB: 20, normalizerEnabled: true };
    const fns = runInNewContext('(() => {\n' + source.slice(start, end) + '\nreturn { wireGraph };})()', {
        state, mediaSourceGain: () => 1, effectiveGain: () => 10, dbToGain: db => 10 ** (db / 20),
        safeDisconnect: node => { node.edges = []; }, connectNative,
        configureLimiter: () => {}, log: () => {}
    });
    fns.wireGraph(graph);
    assert.equal(safeOnDirectConnection, true, 'direct fallback must clamp before it becomes audible');
    assert.equal(graph.limiterFallbackActive, true);
    assert.equal(graph.currentMode, null, 'a transient graph error stays retryable');
    assert.equal(graph.normalizerGainDb, 0, 'discard stale boost on route failure');
    assert.equal(graph.gain.edges[0], destination);
    assert.equal(gainParam.value, 1);

    failLimiter = false;
    fns.wireGraph(graph);
    assert.equal(graph.limiterFallbackActive, false);
    assert.equal(graph.gain.edges.length, 1);
    assert.equal(graph.gain.edges[0], graph.limiter);
    assert.equal(graph.limiter.edges[0], graph.analyser);
    assert.equal(graph.analyser.edges[0], destination);
    assert.ok(gainParam.value > 1, 'positive gain resumes only after protection is restored');

    // A failed AudioParam clamp must NOT expose the boosted direct route.
    graph.currentMode = null;
    gainParam.value = 9;
    gainParam.cancelScheduledValues = () => { throw new Error('AudioParam closed'); };
    failLimiter = true;
    fns.wireGraph(graph);
    assert.equal(graph.limiterFallbackActive, true);
    assert.equal(graph.gain.edges.length, 0, 'failed safety clamp must stay disconnected');
});

test('MAIN-world media element route failures cannot bypass limiter with boosted gain', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function setMediaGainValue(route) {');
    const end = source.indexOf('    function ensureMediaRoute(element) {', start);
    assert.ok(start >= 0 && end > start);
    const route = {};
    for (const name of ['gain', 'splitter', 'leftGain', 'rightGain', 'merger', 'limiter', 'analyser']) {
        route[name] = { name, edges: [] };
    }
    const destination = {};
    route.context = { state: 'running', currentTime: 2, destination };
    route.currentMode = null;
    route.limiterFallbackActive = false;
    route.outputConnected = false;
    route.normalizerGainDb = 8;
    const gain = { value: 12, cancelScheduledValues() {},
        setValueAtTime(v) { this.value = v; },
        linearRampToValueAtTime(v) { this.value = v; }
    };
    route.gain.gain = gain;
    let fail = true;
    let lastSafeDirect = null;
    const connectNative = (from, to) => {
        if (from === route.limiter && to === route.analyser && fail) throw new Error('failure');
        if (from === route.gain && to === destination) lastSafeDirect = gain.value <= 1;
        from.edges.push(to);
    };
    const wire = runInNewContext('(() => {\n' + source.slice(start, end) + '\nreturn wireMediaRoute;})()', {
        state: { extensionActive: true, enabled: true, mono: false, normalizerEnabled: true, muted: false, dB: 20 },
        mediaSourceGain: () => 1, effectiveGain: () => 10, dbToGain: d => 10 ** (d / 20), connectNative,
        configureLimiter: () => {}, log: () => {}, safetyLimiterRequired: () => true,
        syncNormalizerMeterTimer: () => {},
        currentRoutingMode: () => 'stereo-limited',
        disconnectMediaRouteOutput: r => {
            for (const name of ['gain', 'splitter', 'leftGain', 'rightGain', 'merger', 'limiter', 'analyser']) r[name].edges = [];
            r.outputConnected = false;
        },
        clampUnprotectedOutput: r => {
            r.limiterFallbackActive = true; r.normalizerGainDb = 0; r.meterPeakDb = -Infinity;
            r.gain.gain.setValueAtTime(1);
            return true;
        }
    });
    wire(route);
    assert.equal(lastSafeDirect, true);
    assert.equal(route.limiterFallbackActive, true);
    assert.equal(route.currentMode, null);
    assert.equal(route.gain.edges[0], destination);
    assert.equal(gain.value, 1);
    fail = false;
    wire(route);
    assert.equal(route.limiterFallbackActive, false);
    assert.equal(route.currentMode, 'stereo-limited');
    assert.equal(route.gain.edges.length, 1);
    assert.equal(route.gain.edges[0], route.limiter);
    assert.equal(route.limiter.edges[0], route.analyser);
    assert.equal(route.analyser.edges[0], destination);
    assert.ok(gain.value > 1);
    assert.match(source, /!processor\.limiterFallbackActive/);
    assert.match(source, /processor\.limiterFallbackActive\s*\?\s*Math\.min\(1, effectiveGain\(\)\)/);
});

test('normalizer bridge, limiter, persistence, and meter stay wired', () => {
    const sharedSource = readFileSync(join(root, 'shared.js'), 'utf8');
    const contentSource = readFileSync(join(root, 'cs.js'), 'utf8');
    const hookSource = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const popupSource = readFileSync(join(root, 'popup.js'), 'utf8');
    const backgroundSource = readFileSync(join(root, 'background.js'), 'utf8');

    assert.match(sharedSource, /const BRIDGE_VERSION = 3/);
    assert.match(sharedSource, /DEFAULT_NORMALIZER_CONFIG/);
    assert.match(contentSource, /case "setNormalizer"/);
    assert.match(contentSource, /command === "meterUpdate"/);
    assert.match(contentSource, /createDynamicsCompressor\(\)/);
    assert.match(hookSource, /const BRIDGE_VERSION = 3/);
    assert.match(hookSource, /function updateNormalizerAndMeter\(\)/);
    assert.match(hookSource, /createDynamicsCompressor\(\)/);
    assert.match(hookSource, /createAnalyser\(\)/);
    assert.match(popupSource, /command: "getMeterState"/);
    assert.match(popupSource, /mutateSiteNormalizerSettings/);
    assert.match(backgroundSource, /siteNormalizerSettings/);
});

test('page hook captures MediaStream/srcObject call audio and watches SPA history', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /function patchMediaSrcObject\(\)/);
    assert.match(source, /createMediaStreamSource\(stream\)/);
    assert.match(source, /streamBacked/);
    assert.match(source, /immediateFallback: true/);
    assert.match(source, /function patchSpaNavigation\(\)/);
    assert.match(source, /"pushState", "replaceState"/);
    assert.match(source, /postToContentScript\("locationChanged"/);
    assert.match(source, /extensionActive: false/);
    assert.match(source, /function ensurePageHooksInstalled\(\)/);
    assert.match(source, /data\.token !== bridgeToken/);
    assert.match(source, /recorded destination rollback failed/);
    assert.match(source, /unroute rollback failed/);
    assert.match(source, /n < 0 \|\| n > 1/);
});

test('build refuses to delete or use the repository root as output', () => {
    const manifestPath = join(fixtureRoot, 'manifest.json');
    const before = readFileSync(manifestPath);
    const result = runBuild('-OutputDir', '.');
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /repository root as build output/i);
    assert.ok(existsSync(manifestPath));
    assert.ok(readFileSync(manifestPath).equals(before));
});

test('build rejects sibling paths that only share the repository name prefix', () => {
    const siblingName = basename(fixtureRoot) + '-sibling-output';
    const siblingPath = join(dirname(fixtureRoot), siblingName);
    rmSync(siblingPath, { recursive: true, force: true });
    const result = runBuild('-OutputDir', join('..', siblingName));
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /outside repo/i);
    assert.equal(existsSync(siblingPath), false);
});

test('invalid JavaScript fails the build before producing a ZIP', () => {
    const invalidFile = join(fixtureRoot, 'broken.js');
    writeFileSync(invalidFile, 'const broken = ;', 'utf8');
    try {
        const result = runBuild('-OutputDir', 'invalid-output');
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, /Could not minify broken\.js/);
        assert.equal(readdirSync(join(fixtureRoot, 'invalid-output')).some(name => name.endsWith('.zip')), false);
    } finally {
        rmSync(invalidFile);
    }
});

test('a missing build helper fails before replacing the existing release', () => {
    const existingFile = join(fixtureRoot, 'dist/chrome/shared.js');
    const existingBytes = readFileSync(existingFile);
    rmSync(join(fixtureRoot, 'scripts/minify.mjs'));
    const result = runBuild();
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /Required build helper is missing/);
    assert.ok(existsSync(existingFile));
    assert.ok(readFileSync(existingFile).equals(existingBytes));
});


test('popup only accepts a signed integer dB value and uses atomic URL settings mutations', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    assert.match(source, /function parseDbText\(value\)/);
    assert.match(source, /type: "mergeForUrl"/);
    assert.match(source, /type: "removeForUrl"/);
    assert.match(source, /type: "setSiteActive"/);
});

test('remembered-setting saves do not rebroadcast every audio control', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = source.indexOf('async function saveSiteSettingsNow');
    const end = source.indexOf('\nfunction saveSiteSettings', start);
    const saveBody = source.slice(start, end);
    assert.doesNotMatch(saveBody, /tabsSendMessage/);
    assert.match(source, /await tabsSendMessage\(tab\.id, \{ command: "setMono"/);
});

test('options queues a rerender requested during an active render', () => {
    const source = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(source, /memoryListRenderPending = true/);
    assert.match(source, /fqdnListRenderPending = true/);
    assert.match(source, /queueMicrotask\(\(\) => renderMemoryList\(\)\)/);
    assert.match(source, /command: "mutateSiteSettings"/);
});

test('daily prerelease compares against stable releases and ignores test-only script changes', () => {
    const source = readFileSync(join(root, '.github/workflows/daily-prerelease.yml'), 'utf8');
    assert.match(source, /git tag --list "V\*"/);
    assert.match(source, /'LICENSE'/);
    assert.match(source, /'scripts\/build\.ps1'/);
    assert.match(source, /'scripts\/minify\.mjs'/);
    for (const file of [
        'scripts/build-userscript.mjs',
        'scripts/minify-userscript.mjs',
        'scripts/bundle-true-peak.mjs',
        'scripts/true-peak-lookahead.mjs',
        'scripts/audio-peak-lab.mjs'
    ]) {
        assert.ok(source.includes(`'${file}'`), `daily prerelease releasable files must include ${file}`);
    }
    assert.doesNotMatch(source, /\$_ -like 'scripts\/\*'/);
});


test('CI crosses the ZIP boundary and runs real installed-extension smoke coverage', () => {
    const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const hookSmoke = readFileSync(join(root, 'scripts/browser-smoke.mjs'), 'utf8');
    const chromiumInstall = readFileSync(join(root, 'scripts/chromium-extension-smoke.mjs'), 'utf8');
    const firefoxInstall = readFileSync(join(root, 'scripts/firefox-extension-smoke.mjs'), 'utf8');
    assert.match(workflow, /Expand-Archive/);
    assert.match(workflow, /VC_EXTENSION_DIR: dist\/smoke\/chrome/);
    assert.match(workflow, /VC_EXTENSION_DIR: dist\/smoke\/firefox/);
    assert.match(workflow, /node scripts\/chromium-extension-smoke\.mjs/);
    assert.match(workflow, /node scripts\/firefox-extension-smoke\.mjs/);
    assert.ok(workflow.indexOf('Build Firefox and Chrome packages') < workflow.indexOf('Extract release ZIPs'));
    assert.doesNotMatch(workflow, /upload-build|@actions\/artifact/);
    assert.match(hookSmoke, /VC_BROWSER_SMOKE_PASS/);
    assert.match(chromiumInstall, /--load-extension/);
    assert.match(chromiumInstall, /vc-init/);
    assert.match(firefoxInstall, /web-ext@\$\{WEB_EXT_VERSION\}/);
    assert.match(firefoxInstall, /--source-dir/);
});


test('startup preflight mute hides temporary physical mute from site UI while guarding audio', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function getRequestedMediaMuted(element) {');
    const end = source.indexOf('    function restorePreflightMutedPatch() {', start);
    assert.ok(start >= 0 && end > start);
    const proto = {};
    const native = {
        configurable: true, enumerable: true,
        get() { return this.nativeMuted; },
        set(value) { this.nativeMuted = Boolean(value); }
    };
    Object.defineProperty(proto, 'muted', native);
    const tracked = new Set(), desired = new WeakMap();
    const env = {
        window: { HTMLMediaElement: { prototype: proto } },
        nativeMutedDescriptor: native, authorizationResolved: false,
        preflightMutedElements: tracked, preflightDesiredMuted: desired,
        readNativeMuted: element => element.nativeMuted, log: () => {}
    };
    const handlers = runInNewContext('(function () {\n' + source.slice(start, end) +
        '\nreturn { patchPreflightMuted, getRequestedMediaMuted };\n})()', env);
    const player = Object.create(proto);
    player.nativeMuted = true; // extension's physical safety mute
    tracked.add(player); desired.set(player, false);
    handlers.patchPreflightMuted();
    assert.equal(player.muted, false, 'site sees its own requested unmuted value');
    assert.equal(player.nativeMuted, true, 'actual audio stays muted until authorized');
    player.muted = true;
    assert.equal(player.muted, true, 'site mute request is visible');
    player.muted = false;
    assert.equal(player.muted, false, 'latest site unmute is visible');
    assert.equal(player.nativeMuted, true, 'site unmute cannot bypass preflight');
    env.authorizationResolved = true;
    player.muted = false;
    assert.equal(player.nativeMuted, false, 'normal native setter works after authorization');

    const audibleStart = source.indexOf('    function isAudibleMediaElement(element) {');
    const audibleEnd = source.indexOf('    // Returns true if any media element', audibleStart);
    const isAudible = runInNewContext('(function () {\n' +
        source.slice(audibleStart, audibleEnd) +
        '\nreturn isAudibleMediaElement;\n})()', {
        isMediaElement: () => true,
        getRequestedMediaMuted: () => desired.get(player),
        getMediaState: () => ({ baseVolume: 0.6 })
    });
    assert.equal(isAudible(player), true,
        'startup safety mute cannot defer eager WebAudio/MediaStream routing');
    desired.set(player, true);
    assert.equal(isAudible(player), false, 'actual site mute must suppress eager routing');
});

test('direct WebRTC capture preserves native slider and mute across processing paths', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const sourceGainStart = source.indexOf('    function mediaSourceGain(processor) {');
    const sourceGainEnd = source.indexOf('    function clampUnprotectedOutput(processor) {', sourceGainStart);
    const setGainStart = source.indexOf('    function setMediaGainValue(route) {');
    const setGainEnd = source.indexOf('    function resetMediaBoundaryGain(route) {', setGainStart);
    assert.ok(sourceGainStart >= 0 && sourceGainEnd > sourceGainStart);
    assert.ok(setGainStart >= 0 && setGainEnd > setGainStart);
    const player = { muted: false, volume: 0.3 };
    const funcs = runInNewContext('(function () {\n' +
        source.slice(sourceGainStart, sourceGainEnd) + '\n' +
        source.slice(setGainStart, setGainEnd) +
        '\nreturn { mediaSourceGain, setMediaGainValue };\n})()', {
        state: { normalizerEnabled: false },
        effectiveGain: () => 2, dbToGain: x => Math.pow(10, x / 20),
        getRequestedMediaMuted: el => el.muted,
        getMediaState: el => ({ baseVolume: el.volume }), log: () => {}
    });
    const gain = { value: 0 };
    const route = {
        sourceKind: 'mediaStream', element: player,
        context: { state: 'suspended', currentTime: 0 },
        gain: { gain }, normalizerGainDb: 0
    };
    funcs.setMediaGainValue(route);
    assert.ok(Math.abs(gain.value - 0.6) < 0.00001,
        '30% native slider multiplies extension +6dB, instead of being ignored');
    player.volume = 0.1;
    funcs.setMediaGainValue(route);
    assert.ok(Math.abs(gain.value - 0.2) < 0.00001, 'fine native slider moves affect stream');
    player.muted = true;
    funcs.setMediaGainValue(route);
    assert.equal(gain.value, 0, 'native player mute must silence captured stream');
    player.muted = false;
    route.limiterFallbackActive = true;
    funcs.setMediaGainValue(route);
    assert.ok(Math.abs(gain.value - 0.1) < 0.00001,
        'limiter fallback still applies native volume');
    assert.equal(funcs.mediaSourceGain({ sourceKind: 'mediaElement' }), 1,
        'normal MediaElementSource must not apply native volume twice');
    assert.match(source, /Math\.max\(0, Math\.min\(1, effectiveGain\(\)\)\) \* mediaSourceGain\(route\)/,
        'first direct stream sample is clamped by native volume');
    assert.match(source, /\*\s*mediaSourceGain\(processor\)/,
        'normalizer gain updates retain the native player volume');
});

test('WebRTC native output stays suppressed while connected and restores on disable', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function nativeVolumeForBase(element, baseVolume) {');
    const end = source.indexOf('    function patchMediaVolume() {', start);
    assert.ok(start >= 0 && end > start);
    const routes = new Map();
    const state = { extensionActive: true, enabled: true };
    const nativeVolumeForBase = runInNewContext('(function () {\n' +
        source.slice(start, end) +
        '\nreturn nativeVolumeForBase;\n})()', {
        state, mediaRoutes: routes, effectiveGain: () => 0.5
    });
    const player = {};
    const direct = { muteNative: true, outputConnected: true };
    routes.set(player, direct);
    assert.equal(nativeVolumeForBase(player, 0.8), 0,
        'adjusting the native slider must not create a second audible output');
    direct.outputConnected = false;
    assert.equal(nativeVolumeForBase(player, 0.8), 0.4,
        'unconnected direct stream falls back to safe native attenuation');
    routes.set(player, { muteNative: false, outputConnected: true });
    assert.equal(nativeVolumeForBase(player, 0.8), 0.8,
        'MediaElementSource must keep exactly one native-volume factor');
    state.enabled = false;
    assert.equal(nativeVolumeForBase(player, 0.8), 0.8);
    assert.match(source, /if \(route && route\.sourceKind === "mediaStream"\) \{\s*\/\/ Native output and native controls must work after disconnect/,
        'heartbeat loss must remove reversible stream capture and restore slider');
});

test('WebRTC video-only track changes do not drop audio but audio swaps refresh capture', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function bindMediaStreamLifecycle(element, stream) {');
    const end = source.indexOf('    function patchMediaSrcObject() {', start);
    assert.ok(start >= 0 && end > start);
    const player = { stream: null }, entry = {};
    let resets = 0, registrations = 0;
    const events = {};
    const stream = {
        getTracks: () => [], getAudioTracks: () => [],
        addEventListener: (name, fn) => { events[name] = fn; },
        removeEventListener: name => { delete events[name]; }
    };
    player.stream = stream;
    const bind = runInNewContext('(function () {\n' + source.slice(start, end) +
        '\nreturn bindMediaStreamLifecycle;\n})()', {
        getMediaState: () => entry,
        isMediaStreamLike: value => value === stream,
        readMediaSrcObject: el => el.stream,
        resetDirectMediaStreamRoute: () => { resets++; },
        registerMediaElement: () => { registrations++; }
    });
    bind(player, stream);
    events.addtrack({ track: { kind: 'video' } });
    events.removetrack({ track: { kind: 'video' } });
    assert.equal(resets, 0, 'video-only changes must not rebuild audio graph');
    events.addtrack({ track: { kind: 'audio' } });
    assert.equal(resets, 1);
    assert.equal(registrations, 1, 'new remote audio track refreshes route');
    entry.streamCleanup();
    assert.equal(events.addtrack, undefined, 'listeners are cleaned up');
});

test('failed direct WebRTC route restores native fallback then suppresses echo on recovery', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function scheduleMediaRouteRecovery(element, route) {');
    const end = source.indexOf('    function ensureMediaRoute(element) {', start);
    assert.ok(start >= 0 && end > start);
    const player = { volume: 0.6 };
    const route = {
        sourceKind: 'mediaStream', muteNative: true, outputConnected: false,
        context: { state: 'running' }
    };
    const routes = new Map([[player, route]]);
    const written = [];
    const timers = [];
    const schedule = runInNewContext('(function () {\n' + source.slice(start, end) +
        '\nreturn scheduleMediaRouteRecovery;\n})()', {
        mediaRoutes: routes,
        nativeVolumeForBase: () => 0.3,
        getMediaState: () => ({ baseVolume: 0.6 }),
        setNativeVolume: (_element, value) => { written.push(value); },
        setTimeout: cb => { timers.push(cb); return timers.length; },
        wireMediaRoute: r => { r.outputConnected = true; },
        isMediaPlaying: () => false, resumeContext: () => {}
    });
    schedule(player, route);
    assert.equal(written[0], 0.3,
        'native fallback must be audible during a failed WebAudio connection');
    assert.equal(timers.length, 1);
    timers.shift()();
    assert.equal(route.outputConnected, true);
    assert.equal(written.at(-1), 0,
        'recovered WebRTC route must mute native duplicate immediately');
});

test('WebRTC stream already attached before hooks receives lifecycle listeners on discovery', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = source.indexOf('    function registerMediaElement(element, options = {}) {');
    const end = source.indexOf('    function scanMediaElements(root) {', begin);
    assert.ok(begin >= 0 && end > begin);
    const first = { id: 'first' }, second = { id: 'second' };
    const media = { stream: first, dataset: {}, addEventListener() {}, removeEventListener() {} };
    const entry = { listenersInstalled: true };
    let bindings = 0, resets = 0, registrations = 0;
    const register = runInNewContext('(function () {\n' +
        source.slice(begin, end) +
        '\nreturn registerMediaElement;\n})()', {
        state: { extensionActive: false, enabled: true },
        isMediaElement: () => true,
        mediaElements: new Set(),
        updatePageMediaRestriction: () => {}, log: () => {},
        getMediaState: () => entry,
        readMediaSrcObject: element => element.stream,
        resetDirectMediaStreamRoute: () => { resets++; },
        bindMediaStreamLifecycle: (_element, stream) => {
            entry.observedStream = stream;
            bindings++;
        },
        applyMediaElementState: () => { registrations++; }
    });
    register(media);
    assert.equal(bindings, 1, 'pre-existing stream gets its lifecycle binding');
    assert.equal(resets, 0);
    register(media);
    assert.equal(bindings, 1, 'repeat scans cannot duplicate stream listeners');
    media.stream = second;
    register(media);
    assert.equal(bindings, 2, 'native setter bypass must refresh stream listeners');
    assert.equal(resets, 1, 'old stream route must be detached once');
    assert.equal(registrations, 3);
});

test('MAIN hook preflights early WebAudio but restores page APIs on exclusion', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /patchAudioNodeRouting\(\);\s*\n\s*window\.addEventListener\("message", handleBridgeMessage\)/);
    assert.match(source, /function restorePatchedPageApis\(\)/);
    assert.match(source, /if \(!state\.enabled\) \{\s*restorePatchedPageApis\(\);[\s\S]*?ensureHeartbeatWatchdog\(\);\s*\}/);
    assert.match(source, /bridgeToken = null/);
    assert.match(source, /if \(!isHandshake \|\| state\.extensionActive\) return;/);
});

test('fallback routing preserves native site volume and invalidates new restriction reasons', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /element\.__vc_originalVolume = currentVolume/);
    assert.doesNotMatch(source, /gain > 1 \? 1 : currentVolume/);
    assert.match(source, /previousFallbackReason/);
    assert.match(source, /invalidateBoostLimitCache\(\)/);
});

test('native player sliders retain fine steps while isolated fallback gain changes', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /const lastApplied = element\.__vc_lastAppliedVolume/);
    assert.match(source, /Math\.abs\(currentVolume - lastApplied\) > 0\.000001/);
    assert.match(source, /element\.__vc_lastAppliedVolume = newVol/);
    assert.match(source, /delete element\.__vc_lastAppliedVolume/);
    assert.doesNotMatch(source, /Math\.abs\(currentVolume - expectedScaled\) > 0\.05/);
});

test('MAIN-world volumechange adopts real browser-native slider edits', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function adoptNativePlayerVolume(element, entry) {');
    const end = source.indexOf('    function getMediaState(element) {', start);
    assert.ok(start >= 0 && end > start);
    const adopt = runInNewContext('(function () {\n' + source.slice(start, end) +
        '\nreturn adoptNativePlayerVolume;\n})()', {
        readNativeVolume: element => element.actual
    });
    const entry = { baseVolume: 0.7, lastNativeVolume: 0.35 };
    const player = { actual: 0.35 };
    assert.equal(adopt(player, entry), false, 'extension volumechange is ignored');
    assert.equal(entry.baseVolume, 0.7);
    player.actual = 0.36;
    assert.equal(adopt(player, entry), true, 'small native slider step is preserved');
    assert.equal(entry.baseVolume, 0.36);
    entry.lastNativeVolume = 0.18;
    player.actual = 0.18;
    assert.equal(adopt(player, entry), false, 'deferred own write must not alter base');
    assert.equal(entry.baseVolume, 0.36);
    assert.match(source, /const volumeChanged = adoptNativePlayerVolume\(element, currentEntry\)/);
    assert.match(source, /if \(!volumeChanged && !muteChanged\) return/);
});

test('clearing isolated fallback respects native slider edits while paused or muted', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function clearFallbackVolume(element) {');
    const end = source.indexOf('// Track the last state sent to the page-audio hook', start);
    assert.ok(start >= 0 && end > start);
    const clear = runInNewContext('(function () {\n' + source.slice(start, end) +
        '\nreturn clearFallbackVolume;\n})()');
    const element = (volume, original, lastApplied) => ({
        volume, __vc_originalVolume: original,
        ...(lastApplied === undefined ? {} : { __vc_lastAppliedVolume: lastApplied }),
        dataset: { vcFallback: 'true' }
    });
    const pausedSlider = element(0.60, 0.50, 0.25);
    clear(pausedSlider);
    assert.equal(pausedSlider.volume, 0.60, 'paused native slider must take priority');
    assert.equal(pausedSlider.dataset.vcFallback, undefined);

    const unchanged = element(0.25, 0.50, 0.25);
    clear(unchanged);
    assert.equal(unchanged.volume, 0.50, 'restore original base when only extension adjusted volume');

    const mutedNoVolumeWrite = element(0.65, 0.50);
    clear(mutedNoVolumeWrite);
    assert.equal(mutedNoVolumeWrite.volume, 0.65,
        'mute-only fallback must not restore a stale initial volume');
});

test('main-world volumechange processes mute-only player changes', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('            const applyOnVolumeChange = () => {');
    const end = source.indexOf('            const sourceBoundary = () => {', start);
    assert.ok(start >= 0 && end > start);
    const media = { muted: false };
    const entry = { lastObservedNativeMuted: false };
    let routeUpdates = 0;
    let volumeChanged = false;
    const listener = runInNewContext('(function () {\n' + source.slice(start, end) +
        '\nreturn applyOnVolumeChange;\n})()', {
        element: media,
        getMediaState: () => entry,
        readNativeMuted: el => el.muted,
        adoptNativePlayerVolume: () => volumeChanged,
        applyMediaElementState: () => { routeUpdates++; },
        setTimeout: () => {},
        suspendMediaContextIfIdle: () => {}
    });
    listener();
    assert.equal(routeUpdates, 0, 'unchanged native event should be ignored');
    media.muted = true;
    listener();
    assert.equal(routeUpdates, 1, 'native mute must update route');
    listener();
    assert.equal(routeUpdates, 1, 'duplicate mute event must not rewire');
    media.muted = false;
    listener();
    assert.equal(routeUpdates, 2, 'native unmute must update route');
    volumeChanged = true;
    listener();
    assert.equal(routeUpdates, 3, 'volume-only change still updates route');
});

test('detached isolated media retains volume and mute updates while playing', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const retainStart = source.indexOf('function shouldRetainDetachedMediaElement(element) {');
    const retainEnd = source.indexOf('function sweepKnownMediaElements() {', retainStart);
    const stateStart = source.indexOf('function applyState() {');
    const stateEnd = source.indexOf('function configureIsolatedLimiter() {', stateStart);
    assert.ok(retainStart >= 0 && retainEnd > retainStart);
    assert.ok(stateStart >= 0 && stateEnd > stateStart);

    const detached = {
        isConnected: false, paused: false, ended: false,
        volume: 0.25, muted: false, dataset: { vcFallback: 'true' }
    };
    const records = [];
    const vars = {
        knownMediaElements: new Set([detached]), mediaElements: new Set([detached]),
        isBlocked: false, muted: false, dB: -12, normalizerEnabled: false
    };
    let emeResets = 0;
    const sandbox = {
        tc: { vars, settings: { debugMode: false } },
        enforceBoostLimit: () => {}, syncPageAudioHook: () => {},
        guardConcurrentIsolatedNormalizer: () => {},
        needsAudioRoute: () => false,
        getGainValue: db => 10 ** (db / 20),
        isMediaPlaying: element => !element.paused && !element.ended,
        isAudibleMediaElement: element => !element.muted && element.volume > 0,
        isPageAudioManaged: () => false,
        applyFallbackVolume: element => records.push(['attenuate', element]),
        clearFallbackVolume: element => {
            records.push(['restore', element]);
            delete element.dataset.vcFallback;
        },
        connectOutput: () => {},
        suspendAudioContextIfIdle: () => {},
        resetEmePending: () => { emeResets++; },
        setTimeout: () => 1
    };
    const funcs = runInNewContext('(function () {\n' +
        source.slice(retainStart,retainEnd) + '\n' +
        source.slice(stateStart,stateEnd) +
        '\nreturn { shouldRetainDetachedMediaElement, applyState };\n})()',sandbox);
    assert.equal(funcs.shouldRetainDetachedMediaElement(detached), true);
    funcs.applyState();
    assert.deepEqual(records.map(x => x[0]), ['attenuate'],
        'active detached video must receive updated dB, not only be retained');
    assert.equal(vars.knownMediaElements.has(detached), true);

    // A native fallback temporarily muted by the extension must not be
    // dropped merely because isAudibleMediaElement now returns false.
    detached.muted = true;
    vars.muted = true;
    funcs.applyState();
    assert.equal(vars.knownMediaElements.has(detached), true);
    assert.equal(records.filter(x => x[0] === 'attenuate').length, 2);

    detached.paused = true;
    vars.muted = false;
    funcs.applyState();
    assert.equal(vars.knownMediaElements.has(detached), false);
    assert.equal(vars.mediaElements.has(detached), false,
        'idle detached element must be dropped from every strong tracking set');
    assert.equal(emeResets, 1, 'dropped element must not keep stale EME proof state');
    assert.equal(records.at(-1)[0], 'restore',
        'idle detached fallback must be restored before tracking stops');
});

test('detached fallback sweep retains silent playing elements but clears idle elements', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = source.indexOf('function shouldRetainDetachedMediaElement(element) {');
    const end = source.indexOf('function setupBoostLimitObserver() {', begin);
    assert.ok(begin >= 0 && end > begin);
    const playing = { isConnected: false, paused: false, ended: false,
        muted: true, volume: 0, dataset: { vcFallback: 'true' } };
    const idle = { isConnected: false, paused: true, ended: false,
        muted: true, volume: 0, dataset: { vcFallback: 'true' } };
    const connected = { isConnected: true, paused: true, dataset: {} };
    const vars = { knownMediaElements: new Set([playing,idle,connected]),
        mediaElements: new Set(), normalizerEnabled: false };
    const restored = [];
    const sweep = runInNewContext('(function () {\n' + source.slice(begin,end) +
        '\nreturn sweepKnownMediaElements;\n})()', {
        tc: { vars },
        isMediaPlaying: el => !el.paused && !el.ended,
        isAudibleMediaElement: el => !el.muted && el.volume > 0,
        clearFallbackVolume: el => restored.push(el),
        resetEmePending: () => {},
        suspendAudioContextIfIdle: () => {}
    });
    sweep();
    assert.equal(vars.knownMediaElements.has(playing), true);
    assert.equal(vars.knownMediaElements.has(idle), false);
    assert.equal(vars.knownMediaElements.has(connected), true);
    assert.deepEqual(restored,[idle]);
});

test('live exclusion restores isolated fallback state before teardown', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /if \(blocked\) \{[\s\S]*lastSyncedPageAudioState = null;[\s\S]*applyState\(\);[\s\S]*stopPageBridgeTimers\(\)/);
    assert.match(source, /const gain = isEnabled \? \(tc\.vars\.muted \? 0 : getGainValue\(tc\.vars\.dB\)\) : 1/);
    assert.match(source, /isEnabled && tc\.vars\.muted/);

    const stateStart = source.indexOf('function applyState() {');
    const stateEnd = source.indexOf('function configureIsolatedLimiter() {', stateStart);
    assert.ok(stateStart >= 0 && stateEnd > stateStart);
    const fallback = { isConnected: true, paused: false, ended: false,
        dataset: { vcFallback: 'true', vcFallbackReason: 'cross-origin' } };
    const vars = {
        knownMediaElements: new Set([fallback]), isBlocked: true,
        muted: true, mono: true, dB: -12, normalizerEnabled: false
    };
    const calls = [];
    const funcs = runInNewContext('(function () {\n' +
        source.slice(stateStart, stateEnd) +
        '\nreturn { applyState };\n})()', {
        tc: { vars, settings: { debugMode: false } },
        enforceBoostLimit: () => {},
        syncPageAudioHook: () => {},
        guardConcurrentIsolatedNormalizer: () => {},
        needsAudioRoute: () => false,
        getGainValue: db => 10 ** (db / 20),
        isMediaPlaying: element => !element.paused && !element.ended,
        isPageAudioManaged: () => false,
        applyFallbackVolume: () => calls.push('attenuate'),
        clearFallbackVolume: element => {
            calls.push('restore');
            delete element.dataset.vcFallback;
        },
        connectOutput: () => {},
        suspendAudioContextIfIdle: () => {},
        setTimeout: () => 1
    });
    funcs.applyState();
    assert.deepEqual(calls, ['restore'],
        'blocked sites must restore native fallback volume even when muted/mono');
    assert.equal(fallback.dataset.vcFallback, undefined);
});

test('content-script initialization failure releases preflight to native audio', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /start\(\) storage read failed/);
    assert.match(source, /tc\.vars\.isBlocked = true;[\s\S]*lastSyncedPageAudioState = null;[\s\S]*applyState\(\)/);
});

test('isolated media tracking periodically prunes detached idle elements', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /const KNOWN_MEDIA_SWEEP_MS = 30000/);
    assert.match(source, /function sweepKnownMediaElements\(\)/);
    assert.match(source, /knownMediaSweepInterval = setInterval\(sweepKnownMediaElements/);
    assert.match(source, /clearInterval\(knownMediaSweepInterval\)/);
});

test('detached MediaStream media releases external stream listeners', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /function cleanupTrackedMediaElement\(element\)/);
    assert.match(source, /entry\.streamCleanup\(\)/);
    assert.match(source, /cleanupTrackedMediaElement\(element\)/);
});

test('isolated fallback never reuses a GainNode from a closed AudioContext', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(source, /tc\.vars\.gainNode = undefined/);
    assert.match(source, /Previously hooked media lost its AudioContext/);
    assert.match(source, /applyState\(\);\s*\n\s*stopPageBridgeTimers\(\)/);
});


test('whitelist authorization is independent from remembered site settings', () => {
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(background, /let accessListMutationChain = Promise\.resolve\(\)/);
    assert.match(background, /type === "setWhitelistMode"/);
    assert.match(background, /type === "setSiteActive"/);
    assert.match(content, /\(data\.whitelist \|\| \[\]\)\.some/);
    assert.doesNotMatch(content, /Whitelist is derived from remembered sites/);
    assert.match(options, /type: "addWhitelist"/);
});

test('unsaved tab controls survive SPA and playlist URL changes without storage persistence', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('        if (siteSettingsKey) {');
    const end = source.indexOf('        // With Remember off, preserve unsaved volume', start);
    assert.ok(start >= 0 && end > start);
    const profileLogic = source.slice(start, end);
    assert.match(profileLogic, /data\.siteSettings\[siteSettingsKey\]/);
    assert.doesNotMatch(profileLogic, /tc\.vars\.dB = 0/);
    assert.doesNotMatch(source, /lastResolvedControlUrl/);
    assert.match(source, /With Remember off, preserve unsaved volume/);
});

test('opening Remembered popup never replays potentially stale storage into a live tab', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = source.indexOf('        const audioState = await refreshAudioControlState(tab);');
    const end = source.indexOf('    } catch (e) {', start);
    assert.ok(start >= 0 && end > start);
    const initialization = source.slice(start, end);
    assert.match(initialization, /if \(saved\) \{/);
    assert.match(initialization, /if \(!audioState\) \{/);
    assert.doesNotMatch(initialization, /await setVolume\(saved\.volume/);
    assert.doesNotMatch(initialization, /command: "setMono"/);
    assert.doesNotMatch(initialization, /command: "setMute"/);
});

test('popup ignores stale async volume responses', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    assert.match(source, /let volumeRequestGeneration = 0/);
    assert.match(source, /requestGeneration !== volumeRequestGeneration/);
    assert.match(source, /command: "mutateAccessLists"/);
});


test('whitelist changes propagate without remembered settings', () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(popup, /isUrlRememberedByEntry/);
    assert.match(popup, /Allowed Sites/);
    assert.match(content, /changes\.whitelist \|\|/);
});


test('all-frame manifest keeps the earliest supported fallback injection flags', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.content_scripts.length >= 2, true);
    for (const script of manifest.content_scripts) {
        assert.equal(script.run_at, 'document_start');
        assert.equal(script.all_frames, true);
        assert.equal(script.match_about_blank, true);
        assert.equal(script.match_origin_as_fallback, true);
    }
    assert.equal(manifest.content_scripts[0].world, 'MAIN');
});


test('all-frame content scripts leave Cloudflare Turnstile challenge frames untouched', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    for (const script of manifest.content_scripts) {
        assert.deepEqual(script.exclude_matches, ['https://challenges.cloudflare.com/*']);
    }
});


test('existing whitelist-mode users migrate remembered allow entries once', () => {
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(background, /async function migrateSeparatedWhitelistOnce\(\)/);
    assert.match(background, /whitelistSeparatedV1: true/);
    assert.match(background, /Object\.keys\(data\.siteSettings \|\| \{\}\)/);
    assert.match(content, /legacyAllowed = !data\.whitelistSeparatedV1/);
});


test('all blocklist/whitelist migrations share the serialized access-list queue', () => {
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(background, /accessListMutationChain = accessListMutationChain\.then\(run, run\)/);
    assert.match(background, /async function purgeLegacyDefaultsOnce\(\)/);
    assert.match(background, /async function migrateSeparatedWhitelistOnce\(\)/);
    assert.doesNotMatch(content, /await storageSet\(Object\.assign\([\s\S]*legacyTwitchDefaultsPurged/);
});


test('exclusion teardown removes reversible per-element listeners without muting captured routes', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /listenerCleanup: null/);
    assert.match(source, /function detachMediaElementListeners\(element\)/);
    assert.match(source, /entry\.listenerCleanup = \(\) =>/);
    assert.match(source, /if \(!mediaRoutes\.has\(element\)\)/);
});


test('whitelist migration is seamless in popup and hotkeys before the one-time write completes', () => {
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    assert.match(background, /!data\.whitelistSeparatedV1 && Boolean\(settingsKey\)/);
    assert.match(popup, /legacyAllowed = !data\.whitelistSeparatedV1/);
});


test('AudioNode disconnect overloads keep route tracking in sync', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /typeof destination === "number"/);
    assert.match(source, /takeDestinationConnections\(this, entry => entry\.outputIndex === outputIndex\)/);
    assert.match(source, /if \(arguments\.length >= 3 && entry\.inputIndex !== inputIndex\) return false/);
});

test('AudioContext suspend and resume operations are serialized', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(page, /const pendingContextSuspends = new WeakMap\(\)/);
    assert.match(page, /pendingContextSuspends\.get\(context\)/);
    assert.match(content, /audioSuspendPromise/);
    assert.match(content, /function resumeAudioContext\(\)/);
});

test('page wrapper ownership survives exclusion and re-enable', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /if \(ownsConnect && ownsDisconnect\) deletePatchMarker/);
    assert.match(source, /if \(ownsPushState && previousHistoryPushState\) window\.history\.pushState = previousHistoryPushState/);
    assert.match(source, /if \(ownsReplaceState && previousHistoryReplaceState\) window\.history\.replaceState = previousHistoryReplaceState/);
    assert.match(source, /if \(original\.name === "patchedHistoryMethod"\) continue/);
    assert.doesNotMatch(source, /volumeControlNavigationPatched/);
    assert.match(source, /window\.Audio !== nativeAudioConstructor/);
});

test('same-player source changes keep unsaved volume without skipping DRM proof reset', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.doesNotMatch(source, /resetEphemeralControlsForMediaBoundary/);
    assert.doesNotMatch(source, /ephemeralBoundaryPending/);
    assert.match(source, /element\.addEventListener\('emptied', \(\) => \{\s*resetEmePending\(element\)/);
});

test('startup preflight bounds native-media burst before authorization resolves', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(source, /preflightMutedElements/);
    assert.match(source, /document\.addEventListener\("play", preflightPlaybackCapture, true\)/);
    assert.match(source, /const PREFLIGHT_FAILSAFE_MS = 3000/);
    assert.match(source, /preflightDesiredMuted/);
    assert.match(source, /function patchedPreflightMutedSetter/);
    assert.match(source, /restorePreflightMutedPatch\(\)/);
    assert.match(source, /setTimeout\(releasePreflightMediaMute, PREFLIGHT_FAILSAFE_MS\)/);
    assert.doesNotMatch(source, /setTimeout\(releasePreflightMediaMute, 250\)/);

    const start = source.indexOf('    function releasePreflightMediaMute() {');
    const end = source.indexOf('    patchPreflightMuted();', start);
    assert.ok(start >= 0 && end > start, 'preflight release block must exist');
    const removed = [];
    const writes = [];
    let clearedTimer = null;
    let restoreCalls = 0;
    const fns = runInNewContext('(() => {\n' +
        'let authorizationResolved = false;\n' +
        'let preflightReleaseTimer = 77;\n' +
        'const preflightMutedElements = new Set();\n' +
        'const preflightOriginalMuted = new Map();\n' +
        'const preflightDesiredMuted = new Map();\n' +
        'const element = {};\n' +
        'preflightMutedElements.add(element);\n' +
        'preflightOriginalMuted.set(element, false);\n' +
        'preflightDesiredMuted.set(element, true);\n' +
        source.slice(start, end) +
        '\nreturn {\n' +
        '  release: releasePreflightMediaMute,\n' +
        '  handler: preflightPlaybackCapture,\n' +
        '  resolved: () => authorizationResolved,\n' +
        '  timer: () => preflightReleaseTimer,\n' +
        '  mutedSize: () => preflightMutedElements.size,\n' +
        '  originalSize: () => preflightOriginalMuted.size,\n' +
        '  desiredSize: () => preflightDesiredMuted.size\n' +
        '};\n})()', {
            document: {
                removeEventListener(type, fn, capture) {
                    removed.push({ type, fn, capture });
                }
            },
            writeNativeMuted: (element, muted) => writes.push({ element, muted }),
            restorePreflightMutedPatch: () => { restoreCalls++; },
            clearTimeout: id => { clearedTimer = id; }
        });

    fns.release();
    assert.equal(fns.resolved(), true);
    assert.equal(clearedTimer, 77, 'failsafe timer is cancelled');
    assert.equal(fns.timer(), null);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].muted, true, 'site desired unmuted state is restored');
    assert.equal(fns.mutedSize(), 0, 'muted element tracking is cleared');
    assert.equal(fns.originalSize(), 0, 'original-muted records are released');
    assert.equal(fns.desiredSize(), 0, 'desired-muted records are released');
    assert.equal(restoreCalls, 1);
    assert.equal(removed.length, 2, 'both capture listeners are removed');
    assert.deepEqual(removed.map(r => [r.type, r.capture]), [['play', true], ['playing', true]]);
    assert.ok(removed.every(r => r.fn === fns.handler), 'exact capture listener is removed');
    fns.release();
    assert.equal(writes.length, 1, 'repeat release is idempotent');
});


test('manifest keeps the four Chromium-safe default shortcuts', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.commands['volume-up'].suggested_key.default, 'Alt+Shift+Up');
    assert.equal(manifest.commands['volume-down'].suggested_key.default, 'Alt+Shift+Down');
    assert.equal(manifest.commands['volume-reset'].suggested_key.default, 'Alt+Shift+0');
    assert.equal(manifest.commands['toggle-mono'].suggested_key.default, 'Alt+Shift+M');
    assert.equal(manifest.commands['_execute_action'].suggested_key, undefined);
    assert.equal(manifest.commands['toggle-mute'].suggested_key, undefined);
});

test('shortcut UI explains unassigned defaults and exposes Firefox reset only', () => {
    const source = readFileSync(join(root, 'options.js'), 'utf8');
    const html = readFileSync(join(root, 'options.html'), 'utf8');
    assert.match(source, /function getSuggestedShortcut\(commandName\)/);
    assert.match(source, /Not set — suggested:/);
    assert.match(source, /function restoreShortcutDefaults\(\)/);
    assert.match(source, /browserApi\.commands\.reset/);
    assert.match(source, /commands\.openShortcutSettings/);
    assert.match(source, /window\.addEventListener\('focus'/);
    assert.match(source, /document\.visibilityState === 'visible'/);
    assert.match(source, /isFirefoxBrowser\(\)/);
    assert.match(html, /id="restoreShortcutDefaults" hidden/);
});

test('popup shortcut hints follow browser assignments instead of hardcoded defaults', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const html = readFileSync(join(root, 'popup.html'), 'utf8');
    assert.match(source, /commands\.getAll/);
    assert.match(source, /applyShortcutHintsToControls/);
    assert.match(source, /shortcutToAria/);
    assert.doesNotMatch(source, /Alt\+Shift\+Up \/ Alt\+Shift\+Down/);
    assert.doesNotMatch(html, /aria-keyshortcuts="Alt\+Shift/);
});

test('per-site debug overrides are independent from remembered audio', () => {
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    const html = readFileSync(join(root, 'options.html'), 'utf8');
    assert.match(background, /function mutateSiteDebugSettings/);
    assert.match(background, /migrateSeparatedSiteDebugSettingsOnce/);
    assert.match(background, /siteDebugSettingsSeparatedV1: true/);
    assert.match(background, /delete next\.debug/);
    assert.match(content, /data\.siteDebugSettings \|\| \{\}/);
    assert.match(content, /legacyDebug = !data\.siteDebugSettingsSeparatedV1/);
    assert.match(options, /command: "mutateSiteDebugSettings"/);
    assert.match(options, /async function renderDebugList/);
    assert.match(html, /id="debugList"/);
});

test('queued hotkeys remain bound to their originating tab', () => {
    const shared = readFileSync(join(root, 'shared.js'), 'utf8');
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    assert.match(shared, /function tabsGet\(tabId\)/);
    assert.match(background, /await tabsGet\(commandTab\.id\)/);
    assert.match(background, /const originTab = commandTab && Number\.isInteger\(commandTab\.id\)/);
    assert.match(background, /const key = originTab\.id;/);
});

test('hotkeys confirm top-frame delivery before feedback or persistence', () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    assert.match(source, /HOTKEY_DELIVERY_RETRY_MS = 120/);
    assert.match(source, /async function sendHotkeyCommandAndConfirm/);
    assert.match(source, /if \(!state\) return false/);
    assert.match(source, /await delay\(HOTKEY_DELIVERY_RETRY_MS\)/);
});

test('manual query profiles preserve query keys while popup defaults remain path based', () => {
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    assert.match(background, /includeQuery: true/);
    assert.match(options, /normalizeSiteSettingsEntryInput\(newRememberedInput\.value, \{ includeQuery: true \}\)/);
    assert.match(options, /normalizeSiteSettingsEntryInput\(newDebugSiteInput\.value, \{ includeQuery: true \}\)/);
    assert.match(popup, /const defaultSettingsKey = normalizeSiteSettingsEntryInput\(url\)/);
});

test('empty explicit whitelist stays empty after mode toggles', () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    assert.doesNotMatch(source, /if \(!whitelist\.length\) \{[\s\S]*Object\.keys\(data\.siteSettings/);
    assert.match(source, /intentionally empty whitelist must stay empty/);
});

test('Options synchronizes whitelist checkbox and heading across windows', () => {
    const source = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(source, /changes\.whitelistMode && whitelistModeCheckbox/);
    assert.match(source, /whitelistModeCheckbox\.checked = enabled/);
    assert.match(source, /updateAccessListLabels\(enabled\)/);
});

test('access-list changes clear stale toolbar feedback', () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    assert.match(source, /async function clearAllTabFeedback\(\)/);
    assert.match(source, /changes\.fqdns \|\| changes\.whitelist \|\| changes\.whitelistMode/);
    assert.match(source, /actionSetBadgeText\(\{ tabId, text: "" \}\)/);
});


test('isolated fallback mute uses zero native volume without changing site mute state', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function applyFallbackVolume(element, reason = "") {');
    const end = source.indexOf('function clearFallbackVolume(element) {', start);
    const cleanupEnd = source.indexOf('// Track the last state sent to the page-audio hook', end);
    assert.ok(start >= 0 && end > start && cleanupEnd > end);
    const vars = { muted: true, dB: -12 };
    const sandbox = {
        tc: { vars, settings: { debugMode: false } },
        getGainValue: dB => 10 ** (dB / 20),
        isProbablyProtectedMedia: () => false,
        invalidateBoostLimitCache: () => {},
        log: () => {}
    };
    const funcs = runInNewContext('(function () {\n' +
        source.slice(start, cleanupEnd) +
        '\nreturn { applyFallbackVolume, clearFallbackVolume };\n})()', sandbox);
    const media = siteMuted => ({
        muted: siteMuted, volume: .8, dataset: {}, style: {}
    });
    const originalSiteMute = media(true);
    funcs.applyFallbackVolume(originalSiteMute);
    assert.equal(originalSiteMute.muted, true);
    assert.equal(originalSiteMute.volume, 0, 'extension mute silences native media');
    assert.equal(originalSiteMute.dataset.vcNativeMuted, undefined,
        'extension must not claim native mute ownership');

    // Native player mute can change independently while the extension is
    // muted; releasing extension mute must preserve the site's last choice.
    const player = media(false);
    funcs.applyFallbackVolume(player);
    assert.equal(player.muted, false);
    assert.equal(player.volume, 0);
    player.muted = true;   // site mutes while extension remains muted
    funcs.applyFallbackVolume(player);
    vars.muted = false;
    funcs.applyFallbackVolume(player);
    assert.equal(player.muted, true, 'extension unmute must preserve site mute');
    assert.ok(Math.abs(player.volume - .8 * 10 ** (-12/20)) < 1e-6);
    player.muted = false;
    funcs.applyFallbackVolume(player);
    assert.equal(player.muted, false, 'site can unmute freely');
    vars.muted = true;
    funcs.applyFallbackVolume(player);
    player.muted = true;
    funcs.clearFallbackVolume(player);
    assert.equal(player.muted, true, 'cleanup must not unmute the site');
    assert.equal(player.volume, .8);
    assert.equal(player.dataset.vcFallback, undefined);
});

test('Chromium smoke retries only an actual startup timeout with separate profiles', () => {
    const source = readFileSync(join(root, 'scripts/browser-smoke.mjs'), 'utf8');
    assert.match(source, /attempt <= 2/);
    assert.match(source, /chrome-profile-.*attempt/);
    assert.match(source, /run\.error && run\.error\.code === 'ETIMEDOUT' && attempt === 1/);
    assert.match(source, /if \(run\.error\) throw run\.error/);
    assert.match(source, /run\.status !== 0 \|\| !output\.includes\('VC_BROWSER_SMOKE_PASS'\)/);
});

test('Firefox audio smoke waits for state transitions instead of fixed 60ms timing', () => {
    const source = readFileSync(join(root, 'scripts/firefox-smoke.mjs'), 'utf8');
    assert.match(source, /const waitFor = async/);
    assert.match(source, /disabledRestored = await waitFor/);
    assert.match(source, /reenabledPatched = await waitFor/);
    assert.doesNotMatch(source, /await sleep\(60\)/);
});

test('Firefox hook smoke requires real MP3 PCM decode, native controls and honest sink status', () => {
    const source = readFileSync(join(root, 'scripts/firefox-smoke.mjs'), 'utf8');
    assert.match(source, /t-rex-roar\.mp3/);
    assert.match(source, /recordedMp3\.length < 1000/);
    assert.match(source, /'Content-Type': 'audio\/mpeg'/);
    assert.match(source, /OfflineAudioContext\(1, 8192, 44100\)/);
    assert.match(source, /offline\.decodeAudioData\(payload\)/);
    assert.match(source, /pcmPeak > \.001/);
    assert.match(source, /audio\.readyState >= 2/);
    assert.match(source, /audio\.currentTime > \.08/);
    assert.match(source, /window\.__vcNativeVolume\.set\.call\(audio, \.5\)/);
    assert.match(source, /preservedSiteMute = audio\.muted === true/);
    assert.match(source, /changedSource = await waitFor/);
    assert.match(source, /OnMediaSinkAudioError/);
    assert.match(source, /'pcmDecoded','loaded','scaled','nativeSlider'/);
    assert.match(source, /const pass = preflightPatched && preflightMuted/);
});

test('Firefox audio hook smoke uses an HTTP origin for bridge messages', () => {
    const source = readFileSync(join(root, 'scripts/firefox-smoke.mjs'), 'utf8');
    assert.match(source, /res\.end\(html\)/);
    assert.match(source, /`http:\/\/127\.0\.0\.1:\$\{port\}\/`/);
    assert.doesNotMatch(source, /pathToFileURL/);
});


test('experimental true-peak is off by default and runs only after explicit opt-in', () => {
    const source = readFileSync(join(root, 'shared.js'), 'utf8');
    const context = { URL };
    runInNewContext(source, context);
    const shared = context.VolumeControlShared;
    assert.equal(shared.DEFAULT_NORMALIZER_CONFIG.experimentalTruePeak, false);
    assert.equal(shared.normalizeNormalizerConfig({}).experimentalTruePeak, false);
    assert.equal(shared.normalizeNormalizerConfig({ experimentalTruePeak: 'true' }).experimentalTruePeak, false);
    assert.equal(shared.normalizeNormalizerConfig({ experimentalTruePeak: true }).experimentalTruePeak, true);
    const options = readFileSync(join(root, 'options.html'), 'utf8');
    assert.match(options, /id="normalizerTruePeakExperimental"/);
    assert.match(options, /opt-in; isolated fallback route/);
    const src = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.doesNotMatch(src, /new AudioWorkletNode\(/, 'MAIN routes must keep compressor behavior');
});

test('isolated opt-in switches only its output edge and recovers failed worklet routing', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function routeIsolatedOutput() {');
    const end = source.indexOf('function applyState() {', start);
    const node = id => ({
        id, edges: [], port: { messages: [], postMessage(msg) { this.messages.push(msg); } },
        connect(to) { if (this.fail) throw Error('connect refused'); this.edges.push(to); },
        disconnect() { this.edges = []; }
    });
    const gainNode = node('gain'), limiterNode = node('compressor');
    const analyserNode = node('analyser'), truePeakNode = node('worklet');
    const destination = {};
    gainNode.gain = { value: 1, cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; } };
    const tc = { vars: { audioCtx: { destination, currentTime: 3 },
        gainNode, limiterNode, analyserNode, truePeakNode, truePeakStatus: 'idle',
        normalizerEnabled: true, muted: false, isBlocked: false, dB: 8,
        isolatedOutputUsesLimiter: null, isolatedOutputRouteKind: null
    }, settings: { debugMode: false,
        normalizerConfig: { experimentalTruePeak: true, ceilingDb: -1 } } };
    const wire = runInNewContext('(' + source.slice(start, end).trim() + ')', {
        tc, configureIsolatedLimiter: () => {}, getGainValue: dB => 10 ** (dB / 20),
        log: () => {}
    });
    wire();
    assert.equal(tc.vars.isolatedOutputRouteKind, 'compressor',
        'not-yet-loaded worklet cannot displace safe compressor');
    assert.equal(gainNode.edges[0], limiterNode);
    tc.vars.truePeakStatus = 'ready';
    wire();
    assert.equal(tc.vars.isolatedOutputRouteKind, 'worklet');
    assert.equal(tc.vars.isolatedOutputUsesLimiter, true);
    assert.equal(gainNode.edges[0], truePeakNode);
    assert.equal(truePeakNode.edges[0], analyserNode);
    assert.equal(analyserNode.edges[0], destination);
    assert.ok(truePeakNode.port.messages.some(x => x.type === 'reset'));
    assert.ok(truePeakNode.port.messages.some(x => x.type === 'set-ceiling' && x.ceilingDb === -1));
    tc.vars.normalizerGainDb = 12;
    truePeakNode.fail = true;
    tc.vars.isolatedOutputRouteKind = null;
    wire();
    assert.equal(tc.vars.truePeakStatus, 'failed');
    assert.equal(tc.vars.isolatedOutputRouteKind, 'compressor',
        'failed experimental worklet must recover via compressor before direct');
    assert.equal(tc.vars.isolatedOutputUsesLimiter, true);
    assert.equal(gainNode.edges[0], limiterNode);
    assert.equal(limiterNode.edges[0], analyserNode);
    tc.settings.normalizerConfig.experimentalTruePeak = false;
    wire();
    assert.equal(tc.vars.isolatedOutputRouteKind, 'compressor');
});

test('isolated worklet load waits for user opt-in and fails back without stale events', async () => {
    const src = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = src.indexOf('function disableIsolatedTruePeak(reason) {');
    const end = src.indexOf('function routeIsolatedOutput() {', start);
    assert.ok(start >= 0 && end > start);
    const urls = [];
    const fakeContext = { state: 'running', audioWorklet: {
        async addModule(url) { urls.push(url); }
    } };
    const state = { experimentalTruePeak: false, ceilingDb: -1 };
    const tc = { vars: { audioCtx: fakeContext, limiterNode: {},
        normalizerEnabled: true, dB: 0, muted: false, isBlocked: false,
        isolatedOutputRouteKind: 'compressor', truePeakStatus: 'idle',
        truePeakNode: undefined }, settings: { debugMode: false, normalizerConfig: state } };
    let applies = 0, recoveries = 0;
    class AudioWorkletNode {
        constructor(context, name, options) {
            assert.equal(context, fakeContext);
            assert.equal(name, 'volume-control-true-peak');
            assert.equal(options.outputChannelCount[0], 2);
            this.port = { postMessage() {}, onmessage: null };
        }
        disconnect() {}
    }
    const fn = runInNewContext('(() => {' + src.slice(start, end) +
        ';return { prepareIsolatedTruePeak, disableIsolatedTruePeak };})()', {
            tc, AudioWorkletNode, normalizeNormalizerConfig: value => value,
            browserAPI: { runtime: { getURL: path => 'moz-extension://abc/' + path } },
            applyState: () => { applies++; },
            routeIsolatedOutput: () => { recoveries++; },
            log: () => {}
        });
    fn.prepareIsolatedTruePeak();
    assert.equal(urls.length, 0, 'disabled experiment cannot initialize module');
    state.experimentalTruePeak = true;
    fn.prepareIsolatedTruePeak();
    fn.prepareIsolatedTruePeak();
    await tc.vars.truePeakLoadPromise;
    assert.equal(urls.length, 1, 'only one module load per context');
    assert.equal(tc.vars.truePeakStatus, 'ready');
    assert.equal(applies, 1);
    const oldNode = tc.vars.truePeakNode;
    tc.vars.isolatedOutputRouteKind = 'worklet';
    oldNode.port.onmessage({ data: { type: 'limiter-error', message: 'DSP failed' } });
    assert.equal(tc.vars.truePeakStatus, 'failed');
    assert.equal(recoveries, 1);
    assert.equal(applies, 2);
    tc.vars.truePeakStatus = 'ready';
    oldNode.onprocessorerror();
    assert.equal(recoveries, 1, 'stale node cannot disable a replacement');
});

test('isolated audio restores a gain-limited direct path after limiter route failures', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function routeIsolatedOutput() {');
    const end = source.indexOf('function applyState() {', start);
    assert.ok(start >= 0 && end > start);
    let failLimiter = true;
    const makeNode = (id) => ({
        id, edges: [],
        connect(dest) {
            if (id === 'limiter' && failLimiter) throw new Error('connection refused');
            this.edges.push(dest);
        },
        disconnect() { this.edges = []; }
    });
    const gainNode = makeNode('gain');
    gainNode.gain = {
        value: 10,
        cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; }
    };
    const limiterNode = makeNode('limiter');
    const analyserNode = makeNode('analyser');
    const destination = {};
    const tc = {
        vars: { audioCtx: { destination, currentTime: 3 }, gainNode, limiterNode, analyserNode,
            isBlocked: false, normalizerEnabled: true, muted: false, dB: 20,
            normalizerGainDb: 9, normalizerPeakDb: -5,
            isolatedOutputUsesLimiter: null },
        settings: { debugMode: false }
    };
    const wire = runInNewContext('(' + source.slice(start, end).trim() + ')', {
        tc, configureIsolatedLimiter: () => {}, log: () => {}
    });
    wire();
    assert.equal(tc.vars.isolatedOutputUsesLimiter, false);
    assert.equal(tc.vars.normalizerGainDb, 0, 'discard accumulated AGC on limiter failure');
    assert.equal(tc.vars.normalizerPeakDb, -Infinity);
    assert.equal(gainNode.gain.value, 1, 'gain must be clamped before unprotected output reconnects');
    assert.equal(gainNode.edges.length, 1);
    assert.equal(gainNode.edges[0], destination);
    assert.equal(limiterNode.edges.length, 0, 'partial edges must be removed');

    // If a later settings change retries after a transient failure, the
    // limiter can be connected without stacking paths to the destination.
    failLimiter = false;
    wire();
    assert.equal(tc.vars.isolatedOutputUsesLimiter, true);
    assert.equal(gainNode.edges.length, 1);
    assert.equal(gainNode.edges[0], limiterNode);
    assert.equal(limiterNode.edges[0], analyserNode);
    assert.equal(analyserNode.edges[0], destination);

    // Also check the two writer paths: state updates and 100ms AGC sampling
    // must not reapply a positive gain after unprotected fallback.
    assert.match(source, /const unprotected = wantsLimiter && tc\.vars\.isolatedOutputUsesLimiter !== true/);
    assert.match(source, /manualGain \* \(unprotected \? 1 : autoGain\)/);
    assert.match(source, /const protectedOutput = tc\.vars\.isolatedOutputUsesLimiter === true/);
    assert.match(source, /tc\.vars\.normalizerEnabled && !tc\.vars\.muted && !tc\.vars\.isBlocked &&\s*tc\.vars\.isolatedOutputUsesLimiter === true/);
    assert.match(source, /: Math\.min\(1, manualGain\)/);
});


test('limiter-to-direct transitions clamp boosted MAIN-world page output before reconnect', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function clampUnprotectedOutput(processor) {');
    const end = source.indexOf('    function ensureGraph(context) {', start);
    assert.ok(start >= 0 && end > start);
    const output = { label: 'destination' };
    const nodes = Object.fromEntries(['gain','splitter','leftGain','rightGain','merger','limiter','analyser'].map(name => [name, {
        label: name, edges: []
    }]));
    const gain = { value: 8, cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; },
        linearRampToValueAtTime(value) { this.value = value; } };
    nodes.gain.gain = gain;
    const graph = { ...nodes, context: { state: 'running', currentTime: 2, destination: output },
        currentMode: 'stereo-limited', limiterFallbackActive: false, normalizerGainDb: 12 };
    const oldLimited = [nodes.limiter];
    nodes.gain.edges = oldLimited.slice();
    nodes.limiter.edges = [nodes.analyser];
    nodes.analyser.edges = [output];
    let safeAtConnection = null;
    const state = { extensionActive: true, enabled: true, normalizerEnabled: false,
        mono: false, muted: false, dB: -10 };
    const wireGraph = runInNewContext('(() => {\n' + source.slice(start,end) + '\nreturn wireGraph;})()', {
        state, mediaSourceGain: () => 1, log: () => {}, configureLimiter: () => {},
        effectiveGain: () => 10 ** (-10 / 20),
        dbToGain: v => 10 ** (v/20),
        connectNative: (a,b) => {
            if (a === nodes.gain && b === output) safeAtConnection = gain.value <= 1;
            a.edges.push(b);
        },
        safeDisconnect: n => { n.edges = []; }
    });
    wireGraph(graph);
    assert.equal(safeAtConnection, true, 'direct connection must never receive old boosted gain');
    assert.equal(graph.currentMode, 'stereo-direct');
    assert.equal(graph.gain.edges[0], output);
    assert.ok(gain.value < 1);
    // A failed clamp must preserve the existing compressor instead of
    // disconnecting it and opening an unsafe direct connection.
    graph.currentMode = 'stereo-limited';
    nodes.gain.edges = oldLimited.slice();
    gain.value = 9;
    gain.cancelScheduledValues = () => { throw Error('closed AudioParam'); };
    wireGraph(graph);
    assert.equal(graph.currentMode, 'stereo-limited');
    assert.equal(nodes.gain.edges[0], nodes.limiter);
});

test('MAIN-world media route clamps before bypassing limiter on Normalize off', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function setMediaGainValue(route) {');
    const end = source.indexOf('    function ensureMediaRoute(element) {', start);
    assert.ok(start >= 0 && end > start);
    const destination = {};
    const nodes = Object.fromEntries(['gain','splitter','leftGain','rightGain','merger','limiter','analyser'].map(n=>[n,{ edges: [] }]));
    const param = { value: 7, cancelScheduledValues() {},
        setValueAtTime(v) { this.value = v; }, linearRampToValueAtTime(v) { this.value = v; } };
    nodes.gain.gain = param;
    const route = { ...nodes, context: { state: 'running', currentTime: 1, destination },
        currentMode: 'stereo-limited', outputConnected: true, limiterFallbackActive: false, normalizerGainDb: 10 };
    let safeAtConnection = null;
    const wire = runInNewContext('(() => {\n' + source.slice(start,end) + '\nreturn wireMediaRoute;})()', {
        state: { extensionActive: true, enabled: true, normalizerEnabled: false, muted: false, mono: false, dB: -10 },
        log: () => {}, configureLimiter: () => {}, safetyLimiterRequired: () => false,
        syncNormalizerMeterTimer: () => {},
        currentRoutingMode: () => 'stereo-direct',
        mediaSourceGain: () => 1, dbToGain: v => 10 ** (v/20), effectiveGain: () => 10 ** (-10/20),
        connectNative: (a,b) => {
            if (a === nodes.gain && b === destination) safeAtConnection = param.value <= 1;
            a.edges.push(b);
        },
        clampUnprotectedOutput: () => true,
        clampDirectOutputGain: processor => {
            const p=processor.gain.gain; p.cancelScheduledValues(1);
            p.setValueAtTime(10 ** (-10/20), 1); return true;
        },
        disconnectMediaRouteOutput: processor => {
            for (const n of Object.values(nodes)) n.edges = [];
            processor.outputConnected = false;
        }
    });
    wire(route);
    assert.equal(safeAtConnection, true);
    assert.equal(route.currentMode, 'stereo-direct');
    assert.equal(route.outputConnected, true);
    assert.equal(route.gain.edges[0], destination);
    assert.match(source, /if \(!safetyLimiterRequired\(\) && !clampDirectOutputGain\(route\)\) return;/);
});

test('isolated Normalize off clamps output before bypassing its compressor', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function routeIsolatedOutput() {');
    const end = source.indexOf('function applyState() {', start);
    assert.ok(start >= 0 && end > start);
    const destination = {};
    const gainNode = { edges: [], connect(to) {
        if (to === destination) this.safeAtConnect = this.gain.value <= 1;
        this.edges.push(to);
    }, disconnect() { this.edges = []; } };
    const limiterNode = { edges: [], connect(to) { this.edges.push(to); },
        disconnect() { this.edges = []; } };
    const analyserNode = { edges: [], connect(to) { this.edges.push(to); },
        disconnect() { this.edges = []; } };
    gainNode.gain = { value: 8, cancelScheduledValues() {},
        setValueAtTime(v) { this.value = v; } };
    const tc = { vars: { audioCtx: { destination, currentTime: 2 }, gainNode, limiterNode,
        analyserNode, isolatedOutputUsesLimiter: true, isBlocked: false,
        normalizerEnabled: false, muted: false, dB: -10 },
        settings: { debugMode: false } };
    const wire = runInNewContext('(' + source.slice(start,end).trim() + ')', {
        tc, getGainValue: db => 10**(db/20), configureIsolatedLimiter: () => {}, log: () => {}
    });
    wire();
    assert.equal(gainNode.safeAtConnect, true);
    assert.equal(tc.vars.isolatedOutputUsesLimiter, false);
    assert.equal(gainNode.edges[0], destination);
    assert.ok(gainNode.gain.value < 1);

    tc.vars.isolatedOutputUsesLimiter = true;
    gainNode.gain.value = 8;
    gainNode.gain.cancelScheduledValues = () => { throw Error('AudioParam closed'); };
    gainNode.edges = [limiterNode];
    wire();
    assert.equal(tc.vars.isolatedOutputUsesLimiter, true);
    assert.equal(gainNode.edges[0], limiterNode);
});


test('site-block toggles discard stale automatic gain before audio can be re-enabled', () => {
    const src = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = src.indexOf('        if (tc.vars.isBlocked !== blocked) {');
    const end = src.indexOf('        controlProfileReady = true;', start);
    assert.ok(start >= 0 && end > start, 'block transition reset must exist');
    const apply = runInNewContext('(function(tc, blocked) {\n' +
        'let lastSyncedPageAudioState = "cached";\n' +
        src.slice(start, end) +
        '\nreturn lastSyncedPageAudioState;\n})');
    const tc = { vars: { isBlocked: false, normalizerGainDb: 12, normalizerPeakDb: -3 } };
    assert.equal(apply(tc, true), null);
    assert.equal(tc.vars.isBlocked, true);
    assert.equal(tc.vars.normalizerGainDb, 0);
    assert.equal(tc.vars.normalizerPeakDb, -Infinity);

    tc.vars.normalizerGainDb = 15;
    tc.vars.normalizerPeakDb = -2;
    assert.equal(apply(tc, false), null);
    assert.equal(tc.vars.isBlocked, false);
    assert.equal(tc.vars.normalizerGainDb, 0, 're-enable must not replay stale +15 dB');
    assert.equal(tc.vars.normalizerPeakDb, -Infinity);

    tc.vars.normalizerGainDb = 3;
    assert.equal(apply(tc, false), 'cached', 'unchanged blocking must not reset active normalizer');
    assert.equal(tc.vars.normalizerGainDb, 3);
});

test('MAIN-world meter messages treat null and missing peaks as silence', () => {
    const src = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = src.indexOf('    if (data.command === "meterUpdate") {');
    const end = src.indexOf('    if (data.command !== "requestState") return;', start);
    assert.ok(start >= 0 && end > start, 'meter bridge listener must exist');
    const handle = runInNewContext('(function(tc, data) {\n' + src.slice(start, end) + '\n})');
    const tc = { vars: { normalizerEnabled: true, isBlocked: false,
        normalizerPeakDb: -5, normalizerGainDb: 4 } };
    for (const peakDb of [null, undefined, '0', NaN, -Infinity]) {
        handle(tc, { command: 'meterUpdate', peakDb, normalizerGainDb: null });
        assert.equal(tc.vars.normalizerPeakDb, -Infinity, 'invalid/nonfinite peak must not appear as 0 dBFS');
        assert.equal(tc.vars.normalizerGainDb, 0);
    }
    handle(tc, { command: 'meterUpdate', peakDb: -18.7, normalizerGainDb: 2.3 });
    assert.equal(tc.vars.normalizerPeakDb, -18.7);
    assert.equal(tc.vars.normalizerGainDb, 2.3);
    handle(tc, { command: 'meterUpdate', peakDb: 0, normalizerGainDb: -4 });
    assert.equal(tc.vars.normalizerPeakDb, 0, 'valid full-scale reading remains valid');
    assert.equal(tc.vars.normalizerGainDb, -4);

    tc.vars.normalizerEnabled = false;
    handle(tc, { command: 'meterUpdate', peakDb: -1, normalizerGainDb: 15 });
    assert.equal(tc.vars.normalizerGainDb, -4, 'disabled normalizer must ignore in-flight meter tick');
    tc.vars.normalizerEnabled = true;
    tc.vars.isBlocked = true;
    handle(tc, { command: 'meterUpdate', peakDb: -1, normalizerGainDb: 15 });
    assert.equal(tc.vars.normalizerGainDb, -4, 'blocked site must ignore in-flight meter tick');
});

test('normalizer popup preserves saved preference while disabling unsupported DRM/CORS controls', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = source.indexOf('function applyNormalizerState(state = {}) {');
    const end = source.indexOf('function applyAudioControlState(state = {}) {', start);
    assert.ok(start >= 0 && end > start);
    const toggles = [];
    const attributes = {};
    const label = { title: '' };
    const classList = { toggle(name, enabled) { toggles.push({ name, enabled }); } };
    const panel = { classList, querySelector: () => label };
    const checkbox = { checked: true, disabled: false,
        closest: () => panel, setAttribute: (name, val) => { attributes[name] = val; } };
    const details = { hidden: false };
    const warningTransitions = [];
    const peakWarning = { classList: { toggle(name, hidden) {
        warningTransitions.push({ name, hidden });
    } } };
    const note = { textContent: '', classList };
    const cached = {
        normalizerCheckbox: checkbox, normalizerNote: note,
        normalizerAvailable: true, normalizerUnavailableReason: '', normalizerPending: true
    };
    const apply = runInNewContext('(' + source.slice(start, end).trim() + ')', {
        cached,
        document: { querySelector: () => null,
            getElementById: id => id === 'normalizer-details' ? details
                : id === 'peak-safety-warning' ? peakWarning : null },
        formatMeterDb: () => '−∞ dBFS'
    });

    apply({ normalizerEnabled: false, normalizerAvailable: false, normalizerUnavailableReason: 'restricted' });
    assert.equal(checkbox.checked, true, 'an in-flight preference must not be overwritten by old replies');
    assert.equal(checkbox.disabled, true, 'unavailable Normalize must be disabled');
    assert.equal(attributes['aria-disabled'], 'true');
    assert.equal(attributes['aria-describedby'], 'normalizer-note');
    assert.equal(details.hidden, true, 'inaccessible gain/meter must fold even when enabled');
    assert.match(note.textContent, /DRM/);
    assert.match(note.textContent, /saved Normalize preference will resume/);
    assert.ok(toggles.some(x => x.name === 'hidden' && x.enabled === false));
    assert.ok(toggles.some(x => x.name === 'is-unavailable' && x.enabled === true));

    cached.normalizerPending = false;
    apply({ normalizerEnabled: false, normalizerAvailable: false, normalizerUnavailableReason: 'cross-origin' });
    assert.equal(checkbox.checked, false, 'actual disabled preference is retained separately');
    assert.equal(checkbox.disabled, true);
    assert.equal(details.hidden, true);
    assert.match(note.textContent, /cross-origin/);
    assert.doesNotMatch(note.textContent, /saved Normalize preference will resume/);
    assert.ok(toggles.some(x => x.name === 'hidden' && x.enabled === false),
        'restriction note must stay visible with Normalize OFF');

    apply({ normalizerAvailable: false, normalizerUnavailableReason: 'native-route' });
    assert.match(note.textContent, /Force native/);

    // Meter-only frames do not send the restriction reason. Keep the last
    // known reason so polling cannot replace it with a generic warning.
    apply({ peakDb: -20 });
    assert.match(note.textContent, /Force native/);

    apply({ normalizerEnabled: true, normalizerAvailable: true, normalizerUnavailableReason: '' });
    assert.equal(checkbox.checked, true);
    assert.equal(checkbox.disabled, false, 'compatible audio restores the control');
    assert.equal(attributes['aria-disabled'], 'false');
    assert.equal(details.hidden, false, 'saved enabled preference resumes with the meter');
    assert.ok(toggles.some(x => x.name === 'hidden' && x.enabled === true));
    apply({ peakDb: -0.2 });
    assert.deepEqual(warningTransitions.at(-1), { name: 'hidden', hidden: false },
        'warn about near-full-scale observed sample peaks');
    apply({ peakDb: -1.2 });
    assert.deepEqual(warningTransitions.at(-1), { name: 'hidden', hidden: true },
        'hide warning with output headroom');
    apply({ peakDb: -0.1, normalizerAvailable: false });
    assert.deepEqual(warningTransitions.at(-1), { name: 'hidden', hidden: true },
        'unroutable audio must not imply clipping');
    apply({ peakDb: null, normalizerAvailable: true });
    assert.deepEqual(warningTransitions.at(-1), { name: 'hidden', hidden: true },
        'unknown peaks cannot imply clipping');
});

test('positive manual boost warning works independently of Normalize', () => {
    const src = readFileSync(join(root, 'popup.js'), 'utf8');
    const html = readFileSync(join(root, 'popup.html'), 'utf8');
    const start = src.indexOf('function setDisplayedVolume(dB) {');
    const end = src.indexOf('function shortcutToAria(shortcut) {', start);
    assert.ok(start > 0 && end > start);
    const slider = { value: '0' };
    const text = { value: '0' };
    let warningHidden = true;
    const warning = { classList: { toggle(key, hide) {
        assert.equal(key, 'hidden'); warningHidden = hide;
    } } };
    const cached = { slider, volumeText: text, maxDb: 32 };
    const setDisplayed = runInNewContext('(' + src.slice(start, end).trim() + ')', {
        cached,
        normalizeControlDb: v => Math.max(-32, Math.min(32, Math.round(v))),
        document: { querySelector: id => id === '#volume-boost-warning' ? warning : null }
    });
    setDisplayed(0);
    assert.equal(warningHidden, true);
    setDisplayed(5);
    assert.equal(warningHidden, true);
    setDisplayed(6);
    assert.equal(warningHidden, false);
    setDisplayed(24);
    assert.equal(warningHidden, false);
    assert.equal(slider.value, '24');
    setDisplayed(-6);
    assert.equal(warningHidden, true);
    assert.match(html, /id="volume-boost-warning"/);
    assert.match(html, /volume-limit-note volume-boost-warning/);
});

test('peak safety labels do not promise a hard compressor ceiling', () => {
    const html = readFileSync(join(root, 'popup.html'), 'utf8');
    const options = readFileSync(join(root, 'options.html'), 'utf8');
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const docs = readFileSync(join(root, 'README.md'), 'utf8');
    assert.match(html, /id="peak-safety-warning"/);
    assert.match(html, /reference mark, not a hard ceiling/);
    assert.match(options, /Compressor threshold/);
    assert.doesNotMatch(options, /<span>Limiter ceiling<\/span>/);
    assert.match(popup, /peakDb < -0\.3/);
    assert.match(docs, /not\*\* a certified BS\.1770 true-peak meter/);
});

test('Normalize warning stays outside the folded meter and DRM fallback note mentions it', () => {
    const html = readFileSync(join(root, 'popup.html'), 'utf8');
    const css = readFileSync(join(root, 'popup.css'), 'utf8');
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const note = html.indexOf('id="normalizer-note"');
    const details = html.indexOf('id="normalizer-details"');
    assert.ok(note >= 0 && details > note,
        'Normalize availability warning must be outside the meter/details hidden section');
    assert.match(css, /\.normalizer-panel\.is-unavailable \.normalizer-switch\s*\{[^}]*opacity:\s*0\.[0-9]+/);
    assert.match(popup, /checkbox\.disabled = !available/);
    assert.match(popup, /Normalize is also unavailable until compatible WebAudio playback resumes/);
    assert.match(popup, /!cached\.normalizerAvailable\) return null;/);
});

test('normalizer route availability distinguishes DRM/CORS and forced native', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function getNormalizerAvailability(limit = getBoostLimitInfo()) {');
    const end = content.indexOf('function getAudioControlState() {', begin);
    assert.ok(begin >= 0 && end > begin);
    const ctx = { tc: { settings: { debugRouteMode: 'auto' } } };
    const fn = runInNewContext('(' + content.slice(begin, end).trim() + ')', ctx);
    assert.equal(fn({ boostLimited: true, reason: 'restricted' }).available, false);
    assert.equal(fn({ boostLimited: true, reason: 'restricted' }).reason, 'restricted');
    assert.equal(fn({ boostLimited: true, reason: 'cross-origin' }).available, false);
    ctx.tc.settings.debugRouteMode = 'native';
    assert.equal(fn({ boostLimited: false }).reason, 'native-route');
    ctx.tc.settings.debugRouteMode = 'auto';
    assert.equal(fn({ boostLimited: false, reason: '' }).available, true);
});

test('confirmed unavailable Normalize ignores toggle requests without altering saved preference', async () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const begin = source.indexOf('async function toggleNormalizer(tab) {');
    const end = source.indexOf('async function toggleMute(tab, muted) {', begin);
    assert.ok(begin > 0 && end > begin);
    const checkbox = { checked: true, disabled: true };
    const writes = [];
    const fn = runInNewContext('(' + source.slice(begin, end).trim() + ')', {
        cached: { normalizerCheckbox: checkbox, normalizerAvailable: false },
        document: { querySelector: () => checkbox },
        mutateSiteNormalizerSettings: mutation => { writes.push(mutation); }
    });
    await fn({ id: 1, url: 'https://example.com/watch' });
    assert.equal(checkbox.checked, true, 'saved Normalize-on preference remains checked while unavailable');
    assert.equal(writes.length, 0, 'disabled Normalize must never save a new preference');
});

test('normalizer preference saves even without an active audio route or tab receiver', async () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = source.indexOf('async function toggleNormalizer(tab) {');
    const end = source.indexOf('async function toggleMute(tab, muted) {', start);
    assert.ok(start >= 0 && end > start, 'popup normalizer toggle must be present');
    const method = source.slice(start, end).trim();

    const checkbox = { checked: true, disabled: false };
    const saved = [];
    const errors = [];
    let refreshed = 0;
    const sandbox = {
        cached: { normalizerCheckbox: checkbox, normalizerAvailable: false },
        normalizerRequestGeneration: 0,
        normalizerDeliveryChain: Promise.resolve(),
        document: { querySelector: () => checkbox },
        applyNormalizerState: ({ normalizerEnabled }) => { checkbox.checked = Boolean(normalizerEnabled); },
        currentTabUrl: async tab => tab.url,
        normalizeSiteSettingsEntryInput: () => 'example.com/video',
        mutateSiteNormalizerSettings: async (mutation) => { saved.push(mutation); return { ok: true }; },
        tabsSendMessage: async () => { throw new Error('No receiving content script'); },
        TOP_FRAME_OPTIONS: { frameId: 0 },
        handleError: (error) => { errors.push(error); },
        refreshAudioControlState: async () => { refreshed++; }
    };
    const toggle = runInNewContext('(' + method + ')', sandbox);
    await toggle({ id: 1, url: 'https://example.com/video' });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].enabled, true);
    assert.equal(checkbox.checked, true);
    assert.equal(errors.length, 0);
    assert.equal(refreshed, 1);

    sandbox.mutateSiteNormalizerSettings = async () => ({ ok: false, reason: 'storage-error' });
    checkbox.checked = false;
    await toggle({ id: 1, url: 'https://example.com/video' });
    assert.equal(checkbox.checked, true, 'failed storage write must restore previous visual switch state');
    assert.equal(errors.length, 1);
    assert.equal(refreshed, 1);
});

test('graph reconnect failure remains retryable after the first failed connect', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function wireGraph(graph) {');
    const end = source.indexOf('    function ensureGraph(context) {', start);
    assert.ok(start >= 0 && end > start);
    const body = source.slice(start, end);
    assert.match(body, /graph\.currentMode = wantMode;\s*graph\.limiterFallbackActive = false;\s*\} catch/);
    assert.match(body, /catch \(e\) \{\s*graph\.currentMode = null;/);
    assert.match(body, /clampUnprotectedOutput\(graph\)/);
    assert.doesNotMatch(body, /if \(graph\.currentMode === wantMode\) return;\s*graph\.currentMode = wantMode/);
});

test('normalizer Options does not save a field twice on blur', () => {
    const source = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(source, /input\.addEventListener\('change', saveNormalizerConfig\)/);
    assert.doesNotMatch(source, /input\.addEventListener\('blur', saveNormalizerConfig\)/);
});

test('invalid stored normalizer configuration cannot disable audio controls', () => {
    const shared = readFileSync(join(root, 'shared.js'), 'utf8');
    const context = { globalThis: {} };
    runInNewContext(shared, context);
    const normalize = context.globalThis.VolumeControlShared.normalizeNormalizerConfig;
    assert.equal(normalize(null).targetDb, -16);
    assert.equal(normalize(false).ceilingDb, -1);
    assert.equal(normalize('invalid').responseMs, 600);

    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = page.indexOf('    function normalizeNormalizerConfig(value = {}) {');
    const end = page.indexOf('    function configureLimiter(processor) {', start);
    assert.ok(start >= 0 && end > start);
    const normalizePage = runInNewContext(page.slice(start, end) + '\nnormalizeNormalizerConfig', {});
    assert.equal(normalizePage(null).targetDb, -16);
    assert.equal(normalizePage({ targetDb: '', ceilingDb: null }).ceilingDb, -1);
    assert.equal(normalizePage({ targetDb: '' }).targetDb, -16);
});

test('cleared or absent normalizer config numbers restore defaults, not louder targets', () => {
    const shared = readFileSync(join(root, 'shared.js'), 'utf8');
    const context = { globalThis: {} };
    runInNewContext(shared, context);
    const { normalizeNormalizerConfig, DEFAULT_NORMALIZER_CONFIG } = context.globalThis.VolumeControlShared;
    assert.equal(normalizeNormalizerConfig({ targetDb: '', ceilingDb: '', responseMs: '', maxBoostDb: '' }).targetDb, DEFAULT_NORMALIZER_CONFIG.targetDb);
    assert.equal(normalizeNormalizerConfig({ targetDb: null, ceilingDb: null }).ceilingDb, DEFAULT_NORMALIZER_CONFIG.ceilingDb);
    assert.equal(normalizeNormalizerConfig({ targetDb: '   ' }).targetDb, DEFAULT_NORMALIZER_CONFIG.targetDb);
    assert.equal(normalizeNormalizerConfig({ targetDb: '-20' }).targetDb, -20);
});

test('limiter ceiling updates without reconnecting an unchanged audio route', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(page, /function wireGraph\(graph\) \{[\s\S]*?configureLimiter\(graph\);/);
    assert.match(page, /graph\.currentMode === wantMode[\s\S]*?setGainValue\(graph\)/);
    assert.match(page, /function wireMediaRoute\(route\) \{[\s\S]*?configureLimiter\(route\);[\s\S]*?route\.currentMode === wantMode && route\.outputConnected/);
    assert.match(isolated, /if \(tc\.vars\.isolatedOutputUsesLimiter\) configureIsolatedLimiter\(\);\s*prepareIsolatedTruePeak\(\);\s*routeIsolatedOutput\(\);/);
});

test('normalization off bypasses compressor but positive boosts retain limiting', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = page.indexOf('    function safetyLimiterRequired() {');
    const end = page.indexOf('    // Connect a mono down-mix chain:', start);
    assert.ok(start >= 0 && end > start);
    const state = { extensionActive: true, enabled: true, normalizerEnabled: false, muted: false, dB: 0, mono: false };
    const routing = runInNewContext(page.slice(start, end) +
        '\n({ safetyLimiterRequired, currentRoutingMode })', { state });
    assert.equal(routing.safetyLimiterRequired(), false);
    assert.equal(routing.currentRoutingMode(), 'stereo-direct');

    state.dB = 6;
    assert.equal(routing.safetyLimiterRequired(), true);
    assert.equal(routing.currentRoutingMode(), 'stereo-limited');
    state.dB = 0;
    state.normalizerEnabled = true;
    assert.equal(routing.currentRoutingMode(), 'stereo-limited');
    state.normalizerEnabled = false;
    state.mono = true;
    assert.equal(routing.currentRoutingMode(), 'mono-direct');
    state.enabled = false;
    assert.equal(routing.safetyLimiterRequired(), false);
    assert.equal(routing.currentRoutingMode(), 'bypass');
    assert.match(page, /const output = useLimiter \? graph\.limiter : graph\.context\.destination/);
    assert.match(page, /const output = useLimiter \? route\.limiter : route\.context\.destination/);

    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    const fStart = isolated.indexOf('function routeIsolatedOutput() {');
    const fEnd = isolated.indexOf('function applyState() {', fStart);
    assert.ok(fStart >= 0 && fEnd > fStart);
    const node = () => ({
        edges: [],
        connect(destination) { this.edges.push(destination); },
        disconnect() { this.edges = []; }
    });
    const gainNode = node(), limiterNode = node(), analyserNode = node(), destination = {};
    gainNode.gain = {
        value: 1,
        cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; }
    };
    const tc = {
        vars: { audioCtx: { destination, currentTime: 1 }, gainNode, limiterNode, analyserNode,
            normalizerEnabled: false, muted: false, dB: 0, isBlocked: false, isolatedOutputUsesLimiter: null },
        settings: { debugMode: false }
    };
    const wire = runInNewContext('(' + isolated.slice(fStart, fEnd).trim() + ')', {
        tc, configureIsolatedLimiter: () => {}, getGainValue: dB => 10 ** (dB / 20), log: () => {}
    });
    wire();
    assert.equal(gainNode.edges[0], destination);
    assert.equal(limiterNode.edges.length, 0);

    tc.vars.normalizerEnabled = true;
    wire();
    assert.equal(gainNode.edges[0], limiterNode);
    assert.equal(limiterNode.edges[0], analyserNode);
    assert.equal(analyserNode.edges[0], destination);

    tc.vars.normalizerEnabled = false;
    tc.vars.dB = 3;
    wire();
    assert.equal(gainNode.edges[0], limiterNode);

    tc.vars.dB = 0;
    wire();
    assert.equal(gainNode.edges[0], destination);
    assert.equal(limiterNode.edges.length, 0);
});


test('Howler cleanup never double-restores native audio and rolls back reconnect failures', () => {
    const src = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = src.indexOf('    function unrouteHowlerGlobal() {');
    const end = src.indexOf('    function routeKnownAudioLibraries() {', start);
    assert.ok(start >= 0 && end > start);

    const exercise = ({ nativeRestored = false, failNative = false, failDisconnect = false } = {}) => {
        const masterGain = {};
        const destination = {};
        const graph = { inputAnalyser: {} };
        const context = { destination };
        const route = { graph, context };
        const routes = new Map([[masterGain, route]]);
        const entry = { routed: !nativeRestored };
        const entries = new Set([entry]);
        const calls = [];
        const test = runInNewContext('(' + src.slice(start, end).trim() + ')', {
            window: { Howler: { ctx: context, masterGain } },
            pageAudioNeedsRoute: () => false,
            howlerRoutes: routes,
            findDestinationConnection: () => entry,
            destinationConnections: entries,
            disconnectNative: (_node, target) => {
                calls.push(['disconnect', target]);
                if (failDisconnect) throw new Error('disconnect rejected');
            },
            connectNative: (_node, target) => {
                calls.push(['connect', target]);
                if (failNative && target === destination) throw new Error('native reconnect rejected');
            },
            log: () => {}
        });
        test();
        return { routes, entries, calls, entry, masterGain, graph, destination };
    };

    const already = exercise({ nativeRestored: true });
    assert.equal(already.routes.size, 0);
    assert.equal(already.entries.size, 0);
    assert.equal(already.calls.length, 0, 'a previously restored path must not be connected twice');

    const success = exercise();
    assert.equal(success.routes.size, 0);
    assert.equal(success.entries.size, 0);
    assert.equal(success.calls.filter(x => x[0] === 'connect' && x[1] === success.destination).length, 1);
    assert.deepEqual(success.calls.map(x => x[0]), ['disconnect', 'connect']);

    const failedNative = exercise({ failNative: true });
    assert.equal(failedNative.routes.size, 1, 'keep routing state for a later retry');
    assert.equal(failedNative.entries.size, 1);
    assert.equal(failedNative.entry.routed, true);
    assert.equal(failedNative.calls[2][1], failedNative.graph.inputAnalyser,
        'failed native reconnect must restore the graph path');

    const failedDisconnect = exercise({ failDisconnect: true });
    assert.equal(failedDisconnect.routes.size, 1);
    assert.equal(failedDisconnect.calls.length, 1,
        'do not connect a new destination after the original graph disconnect failed');
});

test('normalizer source peak detector windows overlap 100ms updates in both worlds', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    const docs = readFileSync(join(root, 'README.md'), 'utf8');
    const inputFft = 8192;
    const frameDurationMs = inputFft / 48000 * 1000;
    assert.ok(frameDurationMs > 100,
        'sample-peak buffer must span longer than successive 100ms AGC updates');
    assert.equal((page.match(/inputAnalyser\.fftSize = 8192/g) || []).length, 2);
    assert.match(isolated, /input\.fftSize = 8192/);
    assert.match(docs, /8,192 samples/);
});

test('reused media source resets stale automatic gain before next track and fails closed', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = page.indexOf('    function resetMediaBoundaryGain(route) {');
    const end = page.indexOf('\n    function ', start + 1);
    assert.ok(start >= 0 && end > start);
    let manual = 1;
    let disconnected = false;
    const reset = runInNewContext('(' + page.slice(start, end).trim() + ')', {
        effectiveGain: () => manual, mediaSourceGain: () => 1,
        dbToGain: db => 10 ** (db / 20),
        state: { normalizerEnabled: true },
        disconnectMediaRouteOutput: route => { disconnected = true; route.outputConnected = false; },
        log: () => {}
    });
    const param = {
        value: 12,
        cancelScheduledValues() {},
        setValueAtTime(value) { this.value = value; }
    };
    const route = {
        gain: { gain: param },
        context: { currentTime: 3 },
        currentMode: 'stereo-limited',
        outputConnected: true,
        limiterFallbackActive: false,
        normalizerGainDb: 12
    };
    assert.equal(reset(route), true);
    assert.equal(param.value, 1, 'old +12 dB automatic boost cannot leak into next track');
    manual = 3;
    param.value = 9;
    route.currentMode = 'stereo-direct';
    assert.equal(reset(route), true);
    assert.equal(param.value, 1, 'unlimited positive gain cannot play on a direct route');
    param.value = 15;
    param.cancelScheduledValues = () => { throw Error('AudioParam error'); };
    assert.equal(reset(route), false);
    assert.equal(disconnected, true, 'failed gain clamp disconnects output');
    assert.equal(route.outputConnected, false);
    assert.match(page, /route\.sourceGainResetPending = true/);
    assert.match(page, /if \(route\.sourceGainResetPending\) \{\s*if \(!resetMediaBoundaryGain\(route\)\) return;\s*route\.sourceGainResetPending = false/);
});

test('normalizer resets accumulated automatic gain on toggles and media changes', () => {
    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(isolated, /case "setNormalizer":[\s\S]*?tc\.vars\.normalizerGainDb = 0/);
    assert.match(isolated, /resolvedNormalizerEnabled[\s\S]*?tc\.vars\.normalizerGainDb = 0/);
    assert.match(page, /wasNormalizing !== nowNormalizing/);
    assert.match(page, /route\.normalizerGainDb = 0/);
    assert.match(page, /const sourceBoundary = \(\) => \{[\s\S]*?route\.normalizerGainDb = 0/);
});

test('normalizer defaults off and per-site preferences override the default', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(content, /normalizerDefaultEnabled: false/);
    assert.match(content, /normalizerSettingsKey\s*\?/);
    assert.match(content, /:\s*Boolean\(data\.normalizerDefaultEnabled\)/);
    assert.match(content, /changes\.normalizerDefaultEnabled/);
    assert.match(options, /storageSet\(\{ normalizerDefaultEnabled: enabled \}\)/);
});

test('desktop 420px action popup does not inherit Android-only fluid width', () => {
    const popupCss = readFileSync(join(root, 'popup.css'), 'utf8');
    assert.match(popupCss, /^html, body \{\s*width:\s*420px;/m);
    const android = popupCss.match(/@media\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(android, 'Android touch rules must be behind a touch-specific media query');
    assert.match(android[1], /html, body\s*\{\s*width:\s*100%/);
    assert.doesNotMatch(popupCss, /@media\s*\(max-width:\s*480px\)/);
});

test('normalizer off state folds popup meter and Options settings', () => {
    const popupHtml = readFileSync(join(root, 'popup.html'), 'utf8');
    const optionsHtml = readFileSync(join(root, 'options.html'), 'utf8');
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(popupHtml, /id="normalizer-details"[^>]*hidden/);
    assert.match(optionsHtml, /id="normalizer-options-details" hidden/);
    assert.match(optionsHtml, /id="normalizerDefaultEnabled"/);
    assert.match(popup, /details\.hidden = !enabled \|\| !available/);
    assert.match(options, /normalizerOptionsDetails\.hidden = !active/);
    assert.match(popup, /!cached\.normalizerCheckbox\?\.checked/);
});

test('disabled normalization does not keep 100ms timers alive in every tab', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const isolated = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(page, /function syncNormalizerMeterTimer\(\)/);
    assert.match(page, /if \(normalizerMeterTimerId !== null\) clearInterval\(normalizerMeterTimerId\)/);
    assert.match(page, /normalizerMeterTimerId = setInterval\(updateNormalizerAndMeter, 100\)/);
    assert.doesNotMatch(page, /maintenanceTimerIds = \[\s*setInterval\(updateNormalizerAndMeter, 100\)/);
    assert.match(isolated, /const shouldRun = !tc\.vars\.isBlocked && tc\.vars\.normalizerEnabled/);
    assert.match(isolated, /if \(tc\.vars\.normalizerTimer !== null\) clearInterval\(tc\.vars\.normalizerTimer\)/);
    assert.match(isolated, /if \(gainNode && audioCtx\) \{\s*ensureIsolatedNormalizerTimer\(\);/);
});

test('normalizer sampling returns early when switched off', () => {
    const hook = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    assert.match(hook, /function updateNormalizerAndMeter\(\) \{\s*if \(!state\.normalizerEnabled \|\| !hasAnalyzableAudioRoute\(\)\) \{/);
    assert.match(content, /function sampleIsolatedNormalizer\(\) \{\s*if \(!tc\.vars\.normalizerEnabled\) return;/);
});

test('multi-route normalizer meter averages linear gain instead of dB values', () => {
    const hook = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = hook.indexOf('    function updateNormalizerAndMeter() {');
    const end = hook.indexOf('    function hasAnalyzableAudioRoute() {', start);
    assert.ok(start >= 0 && end > start, 'meter update function must exist');
    const graph = { id: 'graph' };
    const route = { id: 'route', outputConnected: true };
    const posted = [];
    const samples = new Map([
        [graph, { peakDb: -10, gainDb: -12 }],
        [route, { peakDb: -4, gainDb: 6 }]
    ]);
    const media = {};
    const update = runInNewContext('(() => {\n' + hook.slice(start, end) +
        '\nreturn updateNormalizerAndMeter;\n})()', {
        state: { normalizerEnabled: true },
        syncNormalizerMeterTimer: () => {},
        hasAnalyzableAudioRoute: () => true,
        eachTrackedContext: fn => fn('graph-context'),
        graphs: new Map([['graph-context', graph]]),
        sampleProcessor: processor => samples.get(processor),
        mediaElements: new Set([media]),
        mediaRoutes: new Map([[media, route]]),
        postToContentScript: (command, data) => posted.push({ command, data }),
        dbToGain: dB => 10 ** (dB / 20)
    });

    update();
    assert.equal(posted.length, 1);
    assert.equal(posted[0].command, 'meterUpdate');
    assert.equal(posted[0].data.peakDb, -4, 'peak remains the maximum across routes');
    const expectedGain = 20 * Math.log10(((10 ** (-12 / 20)) + (10 ** (6 / 20))) / 2);
    assert.ok(Math.abs(posted[0].data.normalizerGainDb - expectedGain) < 1e-9,
        'displayed gain must be mean of linear gains, not mean of dB');
    assert.ok(posted[0].data.normalizerGainDb > 0,
        'mixed -12 dB and +6 dB routes average to positive linear boost, not -3 dB');
});

test('Firefox installed-extension smoke uses Firefox headless environment, not unsupported web-ext flag', () => {
    const source = readFileSync(join(root, 'scripts/firefox-extension-smoke.mjs'), 'utf8');
    assert.doesNotMatch(source, /^\s*'--headless',/m);
    assert.match(source, /MOZ_HEADLESS: '1'/);
});

test('CI requires both Chromium and Firefox runtime smoke tests', () => {
    const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const chromium = readFileSync(join(root, 'scripts/browser-smoke.mjs'), 'utf8');
    const firefox = readFileSync(join(root, 'scripts/firefox-smoke.mjs'), 'utf8');
    assert.match(workflow, /REQUIRE_BROWSER_SMOKE: "1"/);
    assert.match(workflow, /node scripts\/firefox-smoke\.mjs/);
    assert.match(workflow, /dist\/smoke\/chrome/);
    assert.match(workflow, /dist\/smoke\/firefox/);
    assert.match(chromium, /process\.env\.VC_EXTENSION_DIR/);
    assert.match(firefox, /process\.env\.VC_EXTENSION_DIR/);
    assert.match(chromium, /throw new Error\(message\)/);
    assert.match(firefox, /Firefox smoke passed/);
});

test('AMO publishing is stable-tag bound and duplicate-safe', () => {
    const source = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8');
    assert.doesNotMatch(source, /workflow_dispatch:[\s\S]*?inputs:[\s\S]*?release_tag:/);
    assert.match(source, /RELEASE_TAG: \$\{\{ github\.event\.release\.tag_name \|\| '' \}\}/);
    assert.match(source, /\$tag = "V\$\(\$manifest\.version\)"/);
    assert.match(source, /git fetch --force --depth=1 origin "refs\/tags\/\$tag"/);
    assert.match(source, /publish_stores:/);
    assert.match(source, /PUBLISH_STORES/);
    assert.match(source, /git fetch --force --depth=1 origin "refs\/tags\/\$tag"/);
    assert.match(source, /does not match manifest version/);
    assert.match(source, /filter=all_without_unlisted/);
    assert.match(source, /Expand-Archive/);
    assert.match(source, /VC_EXTENSION_DIR: dist\/smoke\/firefox/);
    assert.match(source, /node scripts\/firefox-extension-smoke\.mjs/);
    assert.match(source, /needs\.build\.outputs\.publish_stores == 'true'/);
    assert.doesNotMatch(source, /git fetch --force --no-tags --depth=1 origin "\$env:GITHUB_SHA"/);
});

test('browser smoke covers startup mute restoration and page wrapper ownership', () => {
    const source = readFileSync(join(root, 'scripts/browser-smoke.mjs'), 'utf8');
    assert.match(source, /preflightMuted/);
    assert.match(source, /preflightRestored/);
    assert.match(source, /siteWrapperPreservedOnDisable/);
    assert.match(source, /siteWrapperPreservedOnReenable/);
});


test('media route source capture is recoverable and rescue path never boosts without limiter', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = source.indexOf('    function ensureMediaRoute(element) {');
    const end = source.indexOf('    // Rate-limited fallback write shared', begin);
    assert.ok(begin > 0 && end > begin);
    const setup = source.slice(begin, end);
    assert.ok(setup.indexOf('connectNative(inputAnalyser, gain)') < setup.indexOf('createMediaRouteSource(context, element)'));
    assert.match(setup, /mediaRoutes\.set\(element, route\);[\s\S]*?mediaSourceGain\(route\);[\s\S]*?connectNative\(route\.source, inputAnalyser\)/);
    assert.match(setup, /route\.fallbackDirectOnly = true/);
    assert.match(source, /if \(route\.fallbackDirectOnly\) \{/);
    assert.match(source, /\(route\.limiterFallbackActive \|\| route\.fallbackDirectOnly\)/);
    assert.match(source, /clampUnprotectedOutput\(route\)/);
});

test('remembered profile rename preserves exact URL query and closed hotkeys never retarget tabs', () => {
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    const background = readFileSync(join(root, 'background.js'), 'utf8');
    assert.match(options, /normalizeSiteSettingsEntryInput\(newDomain, \{ includeQuery: true \}\)/);
    const start = background.indexOf('async function getActiveTab(commandTab) {');
    const end = background.indexOf('async function getDomainState(tab)', start);
    assert.ok(start >= 0 && end > start);
    const fn = background.slice(start, end);
    assert.match(fn, /return null;/);
    assert.doesNotMatch(fn, /return commandTab/);
});

test('options rename failures restore the domain input and missing entries refresh the list', async () => {
    const options = readFileSync(join(root, 'options.js'), 'utf8');
    const makeNode = (tagName) => {
        const listeners = Object.create(null);
        return {
            tagName: String(tagName).toUpperCase(),
            className: '', textContent: '', title: '', type: '', value: '',
            checked: false, dataset: {}, children: [],
            setAttribute(name, value) { this[name] = value; },
            addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
            appendChild(child) { this.children.push(child); return child; },
            focus() {}, select() {},
            async dispatch(type, event = {}) {
                for (const fn of listeners[type] || []) await fn(event);
            }
        };
    };
    const normalizeEntry = (value) => String(value == null ? '' : value).trim();
    const normalizeDebug = (value = {}) => ({
        debugMode: !!value.debugMode,
        forceDrmCapture: !!value.forceDrmCapture,
        forceCorsCapture: !!value.forceCorsCapture,
        debugRouteMode: value.debugRouteMode === 'webaudio' || value.debugRouteMode === 'native'
            ? value.debugRouteMode : 'auto'
    });

    const factoryStart = options.indexOf('function createMemoryEntry(');
    const factoryEnd = options.indexOf('let memoryListRendering = false;', factoryStart);
    assert.ok(factoryStart >= 0 && factoryEnd > factoryStart);
    const factoryContext = {
        document: { createElement: makeNode },
        normalizeSiteSettingsEntryInput: normalizeEntry,
        normalizeDb: value => Number(value) || 0,
        formatDb: value => `${value} dB`,
        normalizeSiteDebugOverrides: normalizeDebug,
        alert: () => {}
    };
    runInNewContext(options.slice(factoryStart, factoryEnd) +
        '\nthis.createMemoryEntry = createMemoryEntry; this.createDebugEntry = createDebugEntry;', factoryContext);

    for (const factoryName of ['createMemoryEntry', 'createDebugEntry']) {
        const calls = [];
        const entry = factoryContext[factoryName]('example.com', {}, () => {}, () => {}, async (from, to) => {
            calls.push([from, to]);
            return { ok: false, reason: 'exists' };
        });
        const info = entry.children[0];
        assert.equal(info.value, 'example.com');
        info.value = 'other.com';
        await info.dispatch('blur');
        assert.deepEqual(calls, [['example.com', 'other.com']]);
        assert.equal(info.value, 'example.com', `${factoryName} must restore the rejected rename input`);

        const accepted = factoryContext[factoryName]('example.com', {}, () => {}, () => {}, async () => ({ ok: true }));
        accepted.children[0].value = 'other.com';
        await accepted.children[0].dispatch('blur');
        assert.equal(accepted.children[0].value, 'other.com', `${factoryName} keeps an accepted rename input`);
    }

    const listStart = options.indexOf('let memoryListRendering = false;');
    const listEnd = options.indexOf('async function renderFqdnList()', listStart);
    assert.ok(listStart >= 0 && listEnd > listStart);
    const alerts = [];
    const containers = { memoryList: makeNode('div'), debugList: makeNode('div') };
    const captured = {};
    let storageReads = { memory: 0, debug: 0 };
    let renameResult = { memory: { ok: false, reason: 'exists' }, debug: { ok: false, reason: 'exists' } };
    const listContext = {
        document: {
            createElement: makeNode,
            getElementById: id => containers[id] || null
        },
        storageGet: async (defaults) => {
            if ('siteSettings' in defaults && Object.keys(defaults).length === 1) {
                storageReads.memory++;
                return { siteSettings: { 'example.com': { volume: 0 } } };
            }
            storageReads.debug++;
            return {
                siteDebugSettings: { 'debug.example': { debugMode: true } },
                siteDebugSettingsSeparatedV1: true,
                siteSettings: {}
            };
        },
        mutateSiteSettings: async () => renameResult.memory,
        mutateSiteDebugSettings: async () => renameResult.debug,
        createMemoryEntry: (_domain, _settings, _onRemove, _onUpdate, onRename) => {
            captured.memory = onRename;
            return makeNode('div');
        },
        createDebugEntry: (_domain, _settings, _onRemove, _onUpdate, onRename) => {
            captured.debug = onRename;
            return makeNode('div');
        },
        normalizeSiteSettingsEntryInput: normalizeEntry,
        normalizeSiteDebugOverrides: normalizeDebug,
        normalizeDb: value => Number(value) || 0,
        alert: message => alerts.push(message),
        queueMicrotask: fn => Promise.resolve().then(fn)
    };
    runInNewContext(options.slice(listStart, listEnd) +
        '\nthis.renderMemoryList = renderMemoryList; this.renderDebugList = renderDebugList;', listContext);

    await listContext.renderMemoryList();
    await listContext.renderDebugList();
    assert.equal(storageReads.memory, 1);
    assert.equal(storageReads.debug, 1);

    const memoryResult = await captured.memory('example.com', 'other.com');
    assert.deepEqual(memoryResult, { ok: false, reason: 'exists' });
    assert.match(alerts.at(-1), /remembered entry .* already exists/);

    renameResult.memory = { ok: false, reason: 'missing' };
    const memoryMissing = await captured.memory('example.com', 'other.com');
    assert.deepEqual(memoryMissing, { ok: false, reason: 'missing' });
    await new Promise(resolve => setImmediate(resolve));
    assert.match(alerts.at(-1), /changed elsewhere; refreshing list/);
    assert.equal(storageReads.memory, 2, 'missing memory entry must re-render from storage');

    const debugResult = await captured.debug('debug.example', 'other.example');
    assert.deepEqual(debugResult, { ok: false, reason: 'exists' });
    assert.match(alerts.at(-1), /debug override .* already exists/);

    renameResult.debug = { ok: false, reason: 'missing' };
    const debugMissing = await captured.debug('debug.example', 'other.example');
    assert.deepEqual(debugMissing, { ok: false, reason: 'missing' });
    await new Promise(resolve => setImmediate(resolve));
    assert.match(alerts.at(-1), /changed elsewhere; refreshing list/);
    assert.equal(storageReads.debug, 2, 'missing debug entry must re-render from storage');
});

test('real-site probes trigger on engine changes and pull requests', () => {
    const workflow = readFileSync(join(root, '.github/workflows/real-sites.yml'), 'utf8');
    assert.match(workflow, /pull_request:/);
    assert.match(workflow, /- 'page-audio-hook.js'/);
    assert.match(workflow, /- 'cs.js'/);
});

test('page bridge rejects incompatible and malformed control states', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(page, /data\.version !== BRIDGE_VERSION - 1/);
    assert.match(page, /Number\.isFinite\(data\.dB\)/);
});


test('popup serializes in-flight volume commands and applies the latest request last', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function setVolume(dB, tab, options = {}) {');
    const end = popup.indexOf('async function toggleMono(tab)', start);
    assert.ok(start >= 0 && end > start);
    assert.match(popup, /let volumeDeliveryChain = Promise\.resolve\(\)/);
    const sends = [];
    let currentVolume = 0;
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const context = {
        volumeRequestGeneration: 0,
        volumeDeliveryChain: Promise.resolve(),
        setDisplayedVolume: v => v,
        normalizeDb: Number,
        tabsSendMessage: async (id, message) => {
            if (message.command === 'setVolume') {
                if (message.dB === -10) await delay(30);
                currentVolume = message.dB;
                sends.push(message.dB);
            }
            return { response: { volume: currentVolume, muted: false } };
        },
        TOP_FRAME_OPTIONS: { frameId: 0 },
        handleError: () => {},
        applyAudioControlState: () => {},
        cached: { muteBtn: null },
        runtimeSendMessage: async () => ({}),
        saveSiteSettings: async () => {}
    };
    const setVolume = runInNewContext('(' + popup.slice(start, end).trim() + ')', context);
    const first = setVolume(-10, { id: 1 }, { showFeedback: false });
    await delay(5);
    const last = setVolume(-20, { id: 1 }, { showFeedback: false });
    await Promise.all([first, last]);
    assert.equal(currentVolume, -20, 'late earlier message must not override latest slider input');
    assert.deepEqual(sends, [-10, -20]);
});


test('Remember writes use the currently navigated tab URL instead of popup open snapshot', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function currentTabUrl(tab) {');
    const end = popup.indexOf('function saveSiteSettings(tab)', start);
    assert.ok(start >= 0 && end > start);
    const changes = [];
    const ctx = {
        tabsGet: async id => ({ id, url: 'https://example.com/watch?track=next' }),
        document: { getElementById: id => id === 'remember-checkbox' ? { checked: true } : null },
        cached: {
            slider: { value: '-13' },
            monoCheckbox: { checked: false },
            muteBtn: { classList: { contains: () => false } }
        },
        normalizeSiteSettingsEntryInput: url => new URL(url).hostname + new URL(url).pathname,
        normalizeControlDb: value => Number(value),
        mutateSiteSettings: async mutation => { changes.push(mutation); },
        handleError: error => { throw error; }
    };
    runInNewContext(popup.slice(start, end) + '\nthis.saveCurrent = saveSiteSettingsNow;', ctx);
    await ctx.saveCurrent({ id: 4, url: 'https://example.com/watch?track=previous' });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].url, 'https://example.com/watch?track=next');
    assert.equal(changes[0].patch.volume, -13);
    assert.match(popup, /type: "setForUrl",\s*url,/);
    assert.match(popup, /type: "removeForUrl", url \}/);
});

test('cross-input debounce and invalid text edits cancel obsolete volume commits', () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const sliderInput = popup.indexOf('volumeSlider.addEventListener("input"');
    const textInput = popup.indexOf('volumeText.addEventListener("input"');
    assert.ok(sliderInput >= 0 && textInput >= 0);
    assert.match(popup.slice(sliderInput, sliderInput + 175), /cancelPendingTextCommit\(\)/);
    const section = popup.slice(textInput, textInput + 650);
    assert.match(section, /cancelPendingVolumeCommit\(\)/);
    assert.ok(section.indexOf('cancelPendingTextCommit()') < section.indexOf('if (parsed === null) return'),
        'clearing the input must cancel its old pending valid dB write');
});


test('failed first MediaElementSource connection keeps its source and restores a safe rescue route', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const ensureStart = page.indexOf('    function ensureMediaRoute(element) {');
    const ensureEnd = page.indexOf('    // Rate-limited fallback write shared', ensureStart);
    const wireStart = page.indexOf('    function wireMediaRoute(route) {');
    const wireEnd = page.indexOf('    function scheduleMediaRouteRecovery(element, route) {', wireStart);
    assert.ok(ensureStart > 0 && ensureEnd > ensureStart && wireStart > 0 && wireEnd > wireStart);

    const nodes = [];
    let inputAnalyser = null;
    const sourceNode = { tag: 'source' };
    const destination = { tag: 'destination' };
    const context = {
        destination,
        currentTime: 0,
        state: 'running',
        createGain: () => ({ gain: { value: 1 } }),
        createAnalyser: () => {
            const node = {};
            if (!inputAnalyser) inputAnalyser = node;
            return node;
        },
        createChannelSplitter: () => ({}),
        createChannelMerger: () => ({}),
        createDynamicsCompressor: () => ({})
    };
    const mediaRoutes = new Map();
    let captures = 0;
    let throwOnce = true;
    const connections = [];
    const connectNative = (from, to) => {
        if (from === sourceNode && to === inputAnalyser && throwOnce) {
            throwOnce = false;
            throw new Error('injected first connect failure');
        }
        connections.push([from, to]);
    };
    let fallbackInvoked = false;
    const ensure = runInNewContext('(' + page.slice(ensureStart, ensureEnd).trim() + ')', {
        mediaNeedsAudioRoute: () => true,
        isAudibleMediaElement: () => true,
        isLikelyDrmMedia: () => false,
        isLikelyCrossOriginMedia: () => false,
        mediaRoutes,
        getMediaContext: () => context,
        markNode: node => { nodes.push(node); return node; },
        createMediaRouteSource: () => {
            captures++;
            return { source: sourceNode, kind: 'mediaElement', muteNative: false };
        },
        connectNative,
        mediaSourceGain: () => 1, effectiveGain: () => 5,
        safeDisconnect: () => {},
        wireMediaRoute: () => { fallbackInvoked = true; },
        scheduleMediaRouteRecovery: () => {},
        log: () => {},
        getMediaSourceUrl: () => ''
    });
    const element = { tagName: 'AUDIO', currentSrc: 'sound.mp3' };
    const route = ensure(element);
    assert.ok(route);
    assert.equal(captures, 1);
    assert.equal(route.fallbackDirectOnly, true);
    assert.equal(fallbackInvoked, true);
    assert.equal(mediaRoutes.get(element), route);
    assert.equal(ensure(element), route);
    assert.equal(captures, 1, 'captured media element must never be captured twice');

    const wire = runInNewContext('(' + page.slice(wireStart, wireEnd).trim() + ')', {
        connectNative,
        clampUnprotectedOutput: r => {
            r.limiterFallbackActive = true;
            r.gain.gain.value = 1;
            return true;
        },
        resetMediaBoundaryGain: () => true,
        log: () => {}
    });
    // Earlier independent failures may have used up the retry budget.
    // Any eventual connection, including rescue-direct, must reset it.
    route.recoveryAttempts = 6;
    wire(route);
    assert.equal(route.outputConnected, true);
    assert.equal(route.sourceConnected, true);
    assert.equal(route.recoveryAttempts, 0, 'successful rescue replenishes the retry budget');
    assert.equal(route.gain.gain.value, 1, 'rescue output must not expose boost');
    assert.ok(connections.some(([from, to]) => from === sourceNode && to === route.gain));
    assert.ok(connections.some(([from, to]) => from === route.gain && to === destination));
});


test('rapid mute toggles keep final state and suppress older async UI replies', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function toggleMute(tab, muted) {');
    const end = popup.indexOf('async function toggleRemember(tab) {', start);
    assert.ok(start >= 0 && end > start);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const states = [];
    const deliveries = [];
    const saved = [];
    let activeMute = false;
    const context = {
        muteRequestGeneration: 0,
        muteDeliveryChain: Promise.resolve(),
        applyMuteButtonState: muted => states.push(Boolean(muted)),
        tabsSendMessage: async (_tabId, message) => {
            if (message.command === 'setMute') {
                if (message.muted) await delay(30);
                activeMute = message.muted;
                deliveries.push(activeMute);
            }
            return { response: { muted: activeMute, volume: -12 } };
        },
        TOP_FRAME_OPTIONS: { frameId: 0 },
        handleError: e => { throw e; },
        applyAudioControlState: () => {},
        cached: { slider: { value: -12 } },
        runtimeSendMessage: () => Promise.resolve(),
        saveSiteSettings: async () => { saved.push(activeMute); }
    };
    const fn = runInNewContext('(' + popup.slice(start, end).trim() + ')', context);
    const first = fn({ id: 3 }, true);
    await delay(3);
    const second = fn({ id: 3 }, false);
    await Promise.all([first, second]);
    assert.equal(activeMute, false);
    assert.equal(states.at(-1), false);
    assert.deepEqual(deliveries, [true, false]);
    assert.deepEqual(saved, [false]);
});

test('rapid mono toggles deliver in order and do not save stale state', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function toggleMono(tab) {');
    const end = popup.indexOf('async function toggleNormalizer(tab) {', start);
    assert.ok(start >= 0 && end > start);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const checkbox = { checked: true, disabled: false };
    const delivered = [];
    let currentMono = false;
    const saved = [];
    const context = {
        monoRequestGeneration: 0,
        monoDeliveryChain: Promise.resolve(),
        cached: { monoCheckbox: checkbox, monoAvailable: true },
        document: { querySelector: () => checkbox },
        tabsSendMessage: async (_tabId, message) => {
            if (message.mono) await delay(30);
            currentMono = message.mono;
            delivered.push(currentMono);
        },
        handleError: e => { throw e; },
        saveSiteSettings: async () => { saved.push(currentMono); }
    };
    const fn = runInNewContext('(' + popup.slice(start, end).trim() + ')', context);
    const first = fn({ id: 3 });
    await delay(3);
    checkbox.checked = false;
    const second = fn({ id: 3 });
    await Promise.all([first, second]);
    assert.equal(currentMono, false);
    assert.deepEqual(delivered, [true, false]);
    assert.deepEqual(saved, [false]);
});


test('rapid Normalize toggles serialize storage and cannot leave stale enabled state', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function toggleNormalizer(tab) {');
    const end = popup.indexOf('async function toggleMute(tab, muted) {', start);
    assert.ok(start >= 0 && end > start);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const checkbox = { checked: true, disabled: false };
    const delivered = [];
    const saved = [];
    let effective = false;
    const sandbox = {
        cached: { normalizerCheckbox: checkbox, normalizerPending: false },
        normalizerRequestGeneration: 0,
        normalizerDeliveryChain: Promise.resolve(),
        document: { querySelector: () => checkbox },
        applyNormalizerState: ({ normalizerEnabled }) => { checkbox.checked = Boolean(normalizerEnabled); },
        currentTabUrl: async tab => tab.url,
        normalizeSiteSettingsEntryInput: () => 'example.com/video',
        mutateSiteNormalizerSettings: async mutation => {
            if (mutation.enabled) await delay(30);
            effective = mutation.enabled;
            saved.push(effective);
            return { ok: true };
        },
        tabsSendMessage: async (_id, msg) => { delivered.push(msg.enabled); },
        TOP_FRAME_OPTIONS: { frameId: 0 },
        refreshAudioControlState: async () => {},
        handleError: e => { throw e; }
    };
    const fn = runInNewContext('(' + popup.slice(start, end).trim() + ')', sandbox);
    const first = fn({ id: 1, url: 'https://example.com/video' });
    await delay(3);
    checkbox.checked = false;
    const second = fn({ id: 1, url: 'https://example.com/video' });
    await Promise.all([first, second]);
    assert.equal(effective, false, 'latest preference must persist');
    assert.deepEqual(saved, [true, false]);
    assert.deepEqual(delivered, [false], 'obsolete ON message must not follow OFF');
    assert.equal(checkbox.checked, false);
    assert.equal(sandbox.cached.normalizerPending, false);
});


test('Remember-off waits for an in-flight profile write so it cannot be recreated', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function toggleRemember(tab) {');
    const end = popup.indexOf('function showError(error) {', start);
    assert.ok(start >= 0 && end > start);
    let resolveOldSave;
    const oldSave = new Promise(resolve => { resolveOldSave = resolve; });
    const checkbox = { checked: false };
    const removed = [];
    const context = {
        rememberRequestGeneration: 0,
        rememberDeliveryChain: Promise.resolve(),
        siteSettingsSaveChain: oldSave,
        cached: { rememberUrl: 'https://example.com/watch?track=two' },
        document: { getElementById: () => checkbox },
        currentTabUrl: async () => 'https://example.com/watch?track=two',
        normalizeSiteSettingsEntryInput: () => 'example.com/watch',
        saveSiteSettings: async () => {},
        mutateSiteSettings: async mutation => { removed.push(mutation); },
        handleError: e => { throw e; }
    };
    const toggle = runInNewContext('(' + popup.slice(start, end).trim() + ')', context);
    const removing = toggle({ id: 4 });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(removed.length, 0, 'remove must wait for earlier pending save');
    resolveOldSave();
    await removing;
    assert.equal(removed.length, 1);
    assert.equal(removed[0].type, 'removeForUrl');
    assert.equal(removed[0].url, 'https://example.com/watch?track=two');
});

test('rapid Remember on-off preserves the most recent choice despite slow saving', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function toggleRemember(tab) {');
    const end = popup.indexOf('function showError(error) {', start);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const checkbox = { checked: true };
    const mutations = [];
    const context = {
        rememberRequestGeneration: 0,
        rememberDeliveryChain: Promise.resolve(),
        siteSettingsSaveChain: Promise.resolve(),
        cached: { rememberUrl: 'https://example.com/watch' },
        document: { getElementById: () => checkbox },
        currentTabUrl: async () => 'https://example.com/watch',
        normalizeSiteSettingsEntryInput: () => 'example.com/watch',
        saveSiteSettings: async () => { await delay(30); mutations.push('enable'); },
        mutateSiteSettings: async mutation => { mutations.push(mutation.type); },
        handleError: e => { throw e; }
    };
    const toggle = runInNewContext('(' + popup.slice(start, end).trim() + ')', context);
    const on = toggle({ id: 4 });
    await delay(5);
    checkbox.checked = false;
    const off = toggle({ id: 4 });
    await Promise.all([on, off]);
    assert.deepEqual(mutations, ['enable', 'removeForUrl']);
});


test('cross-origin media rejection does not allocate an unnecessary AudioContext', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = page.indexOf('    function ensureMediaRoute(element) {');
    const end = page.indexOf('    // Rate-limited fallback write shared', begin);
    assert.ok(begin > 0 && end > begin);
    let allocations = 0;
    const ensure = runInNewContext('(' + page.slice(begin, end).trim() + ')', {
        mediaNeedsAudioRoute: () => true,
        isAudibleMediaElement: () => true,
        isLikelyDrmMedia: () => false,
        isLikelyCrossOriginMedia: () => true,
        mediaRoutes: new Map(),
        getMediaContext: () => { allocations++; return {}; },
        log: () => {}
    });
    assert.equal(ensure({ tagName: 'AUDIO', src: 'https://other.example/audio.mp3' }), null);
    assert.equal(allocations, 0, 'unsupported media must not start a WebAudio context');
});


test('isolated captured media source recovers from analyser connect failure without unsafe gain', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function reconnectIsolatedCapturedSource(element) {');
    const end = content.indexOf('function scheduleIsolatedCapturedSourceRetry(element) {', begin);
    assert.ok(begin >= 0 && end > begin);
    const calls = [];
    const element = { dataset: { vcFallback: 'true' } };
    const analyser = { kind: 'analyser' };
    const gainParam = {
        value: 11,
        cancelScheduledValues(now) { calls.push(['cancel', now]); },
        setValueAtTime(value, now) { this.value = value; calls.push(['clamp', value, now]); }
    };
    const gain = { gain: gainParam };
    const source = {
        connect(to) {
            if (to === analyser) throw new Error('Injected input analyser failure');
            calls.push(['connect', to, gainParam.value]);
        }
    };
    const captured = { source, connected: false, bypassInputAnalyser: false };
    const sandbox = {
        tc: { vars: {
            capturedMediaSources: new WeakMap([[element, captured]]),
            audioCtx: { currentTime: 5, state: 'running' },
            inputAnalyserNode: analyser,
            gainNode: gain, dB: 24, muted: false, isBlocked: false
        }, settings: { debugMode: false } },
        getGainValue: db => 10 ** (db / 20),
        invalidateBoostLimitCache: () => {},
        clearFallbackVolume: () => { calls.push(['clearFallback']); },
        log: () => {}
    };
    const reconnect = runInNewContext('(' + content.slice(begin, end).trim() + ')', sandbox);
    assert.equal(reconnect(element), true);
    assert.equal(captured.connected, true);
    assert.equal(captured.bypassInputAnalyser, true);
    assert.equal(gainParam.value, 1);
    assert.equal(calls.filter(c => c[0] === 'connect').length, 1);
    assert.equal(calls.find(c => c[0] === 'connect')[2], 1, 'never expose +24 dB on bypass before gain clamp');
    assert.equal(reconnect(element), true);
    assert.equal(calls.filter(c => c[0] === 'connect').length, 1, 'successful source must not reconnect twice');
});

test('isolated captured source retries original node after both initial connect routes fail', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function reconnectIsolatedCapturedSource(element) {');
    const end = content.indexOf('function scheduleIsolatedCapturedSourceRetry(element) {', begin);
    const element = { dataset: {} };
    let attempts = 0;
    let failures = 2;
    const source = { connect: () => { attempts++; if (failures-- > 0) throw Error('temporary node failure'); } };
    const captured = { source, connected: false };
    const sandbox = {
        tc: { vars: {
            capturedMediaSources: new WeakMap([[element, captured]]),
            audioCtx: { currentTime: 5, state: 'running' },
            inputAnalyserNode: {},
            gainNode: { gain: { cancelScheduledValues: () => {}, setValueAtTime: () => {} } },
            dB: -12, muted: false, isBlocked: false
        }, settings: { debugMode: false } },
        getGainValue: db => 10 ** (db / 20),
        invalidateBoostLimitCache: () => {},
        clearFallbackVolume: () => {},
        log: () => {}
    };
    const reconnect = runInNewContext('(' + content.slice(begin, end).trim() + ')', sandbox);
    assert.equal(reconnect(element), false);
    assert.equal(captured.connected, false);
    assert.equal(element.dataset.vcFallbackReason, 'route-failed');
    assert.equal(reconnect(element), true);
    assert.equal(attempts, 3);
    assert.equal(captured.connected, true);
    assert.equal(element.dataset.vcFallbackReason, undefined);
    assert.match(content, /capturedMediaSources\.set\(element,\s*\{/);
    assert.match(content, /element\.dataset\.vcHooked = "true";\s*tc\.vars\.mediaElements\.add\(element\);[\s\S]*?guardConcurrentIsolatedNormalizer\(element\);\s*const sourceConnected = reconnectIsolatedCapturedSource\(element\)/);
});


test('isolated captured source retries a bounded number of times without a new play event', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function scheduleIsolatedCapturedSourceRetry(element) {');
    const end = content.indexOf('function connectOutput(element) {', begin);
    assert.ok(begin > 0 && end > begin);
    const element = { dataset: {}, paused: false, ended: false };
    const captured = { connected: false, retryCount: 0, retryTimer: null };
    const tasks = [];
    let success = false;
    let applied = 0;
    let resumed = 0;
    const ctx = {
        tc: { vars: {
            capturedMediaSources: new WeakMap([[element, captured]]),
            audioCtx: { state: 'suspended' }
        } },
        setTimeout: cb => { tasks.push(cb); return tasks.length; },
        reconnectIsolatedCapturedSource: () => {
            if (!success) return false;
            captured.connected = true;
            return true;
        },
        resumeAudioContext: () => { resumed++; },
        applyState: () => { applied++; },
        isMediaPlaying: element => !element.paused && !element.ended
    };
    const schedule = runInNewContext('(' + content.slice(begin, end).trim() + ')', ctx);
    schedule(element);
    schedule(element);
    assert.equal(tasks.length, 1, 'a repeated event must not duplicate a scheduled retry');
    tasks.shift()();
    assert.equal(captured.retryCount, 1);
    assert.equal(tasks.length, 1);
    success = true;
    tasks.shift()();
    assert.equal(captured.connected, true);
    assert.equal(applied, 1);
    assert.equal(resumed, 1);
    assert.equal(tasks.length, 0);
    schedule(element);
    assert.equal(tasks.length, 0, 'recovered elements need no more retries');
    assert.match(content, /if \(!sourceConnected\) scheduleIsolatedCapturedSourceRetry\(element\)/);
});


test('popup startup fallback cannot overwrite live edits or create an extra volume request', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    assert.match(source, /let volumeEditGeneration = 0/);
    assert.match(source, /volumeGenerationAtRequest === volumeRequestGeneration &&\s*volumeEditGenerationAtRequest === volumeEditGeneration/);
    const init = source.slice(source.indexOf('async function initializeControls(tab) {'));
    assert.match(init, /const initialEditGeneration = volumeEditGeneration/);
    assert.match(init, /volumeSlider\.addEventListener\("input", \(\) => \{\s*volumeEditGeneration\+\+/);
    assert.match(init, /volumeText\.addEventListener\("input", \(\) => \{\s*volumeEditGeneration\+\+/);
    const fallbackBegin = init.indexOf('tabsSendMessage(tab.id, { command: "getVolume" }');
    const fallbackEnd = init.indexOf('tabsSendMessage(tab.id, { command: "getMono" }', fallbackBegin);
    assert.ok(fallbackBegin >= 0 && fallbackEnd > fallbackBegin);
    const fallback = init.slice(fallbackBegin, fallbackEnd);
    assert.match(fallback, /editGeneration === volumeEditGeneration/);
    assert.match(fallback, /volumeGeneration === volumeRequestGeneration/);
    assert.match(fallback, /setDisplayedVolume\(response.response\)/);
    assert.doesNotMatch(fallback, /setVolume\(response.response, null\)/);
});

test('popup startup ignores stale Remember mono and mute snapshots', () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const init = source.slice(source.indexOf('async function initializeControls(tab) {'));
    assert.match(init, /initialRememberGeneration === rememberRequestGeneration/);
    assert.match(init, /initialMonoGeneration === monoRequestGeneration && !cached\.monoPending/);
    assert.match(init, /initialMuteGeneration === muteRequestGeneration && !cached\.mutePending/);
    assert.match(init, /monoGeneration === monoRequestGeneration && !cached\.monoPending/);
    assert.match(init, /muteGeneration === muteRequestGeneration && !cached\.mutePending/);
});


test('closed AudioContext invalidates even previously connected isolated captured sources', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = content.indexOf('function reconnectIsolatedCapturedSource(element) {');
    const end = content.indexOf('function scheduleIsolatedCapturedSourceRetry(element) {', start);
    assert.ok(start >= 0 && end > start);
    const element = { dataset: {} };
    const captured = { connected: true, source: {} };
    let invalidations = 0;
    const reconnect = runInNewContext('(' + content.slice(start, end).trim() + ')', {
        tc: { vars: {
            capturedMediaSources: new WeakMap([[element, captured]]),
            audioCtx: { state: 'closed' }
        } },
        invalidateBoostLimitCache: () => { invalidations++; }
    });
    assert.equal(reconnect(element), false);
    assert.equal(element.dataset.vcFallbackReason, 'route-failed');
    assert.equal(invalidations, 1);
});


test('queued hotkeys without an event tab keep their original tab through a tab switch', async () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    const begin = source.indexOf('async function enqueueCommand(command, commandTab) {');
    const end = source.indexOf('async function getActiveTab(commandTab) {', begin);
    assert.ok(begin >= 0 && end > begin);
    const seen = [];
    let active = { id: 1 };
    const ctx = {
        commandChains: new Map(),
        getActiveTab: async () => ({ ...active }),
        handleCommand: async (command, tab) => {
            seen.push([command, tab.id]);
            if (command === 'first') await new Promise(resolve => setTimeout(resolve, 15));
        }
    };
    const enqueue = runInNewContext('(' + source.slice(begin, end).trim() + ')', ctx);
    const first = enqueue('first');
    const second = enqueue('second');
    // Resolve both command-event tab snapshots before the simulated switch.
    // The first command still remains in flight while the second is queued.
    await Promise.resolve();
    await Promise.resolve();
    active = { id: 2 };
    const third = enqueue('third');
    await Promise.all([first, second, third]);
    assert.deepEqual(seen.filter(x => x[0] !== 'third').map(x => x[1]), [1, 1]);
    assert.equal(seen.find(x => x[0] === 'third')[1], 2);
});


test('isolated gain chain construction is transactional and retries after an allocator failure', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = source.indexOf('function createGainNode() {');
    const end = source.indexOf('function isMediaPlaying(element) {', begin);
    assert.ok(begin >= 0 && end > begin);
    const nodes = [];
    let failCompressor = true;
    const create = kind => {
        const node = {
            kind,
            disconnectCount: 0,
            disconnect() { this.disconnectCount++; },
            connect() {}
        };
        nodes.push(node);
        return node;
    };
    let applyCalls = 0;
    let meterCalls = 0;
    const sandbox = {
        tc: {
            vars: {
                audioCtx: {
                    state: 'running',
                    createGain: () => create('gain'),
                    createAnalyser: () => create('analyser'),
                    createDynamicsCompressor: () => {
                        if (failCompressor) throw Error('injected compressor allocation failure');
                        return create('limiter');
                    }
                }
            },
            settings: { debugMode: false }
        },
        applyState: () => { applyCalls++; },
        ensureIsolatedNormalizerTimer: () => { meterCalls++; },
        log: () => {}
    };
    const createGainNode = runInNewContext('(' + source.slice(begin, end).trim() + ')', sandbox);
    assert.equal(createGainNode(), false);
    assert.equal(sandbox.tc.vars.gainNode, undefined,
        'failed intermediate allocation must not publish an incomplete gain graph');
    assert.equal(applyCalls, 0);
    assert.equal(nodes[0].disconnectCount, 1);
    assert.equal(nodes[1].disconnectCount, 1);

    failCompressor = false;
    assert.equal(createGainNode(), true);
    assert.ok(sandbox.tc.vars.gainNode);
    assert.ok(sandbox.tc.vars.inputAnalyserNode);
    assert.ok(sandbox.tc.vars.limiterNode);
    assert.ok(sandbox.tc.vars.analyserNode);
    assert.equal(applyCalls, 1);
    assert.equal(meterCalls, 1);
    assert.equal(createGainNode(), true);
    assert.equal(applyCalls, 2);
    assert.equal(meterCalls, 1, 'successful creation is not repeated');

    assert.match(source, /if \(!tc\.vars\.gainNode && !createGainNode\(\)\) \{\s*[\s\S]*?applyFallbackVolume\(element, "route-failed"\);\s*return;/);
});


test('page-world captured source retries connection failures without a new media event', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = source.indexOf('    function scheduleMediaRouteRecovery(element, route) {');
    const end = source.indexOf('    function ensureMediaRoute(element) {', begin);
    assert.ok(begin >= 0 && end > begin);

    const element = { tagName: 'AUDIO' };
    const route = { context: { state: 'running' }, outputConnected: false };
    const routes = new Map([[element, route]]);
    const tasks = [];
    let reconnectCalls = 0;
    let resumed = 0;
    const schedule = runInNewContext('(' + source.slice(begin, end).trim() + ')', {
        mediaRoutes: routes,
        setTimeout: (callback, ms) => {
            assert.equal(ms, 250);
            tasks.push(callback);
            return tasks.length;
        },
        wireMediaRoute: current => {
            reconnectCalls++;
            if (reconnectCalls === 2) current.outputConnected = true;
        },
        resumeContext: () => { resumed++; },
        isMediaPlaying: () => true
    });
    schedule(element, route);
    schedule(element, route);
    assert.equal(tasks.length, 1, 'one retry timer per captured source');
    tasks.shift()();
    assert.equal(reconnectCalls, 1);
    assert.equal(tasks.length, 1, 'retry after the first transient failure');
    tasks.shift()();
    assert.equal(reconnectCalls, 2);
    assert.equal(route.outputConnected, true);
    assert.equal(resumed, 1);
    assert.equal(tasks.length, 0);
    assert.equal(route.recoveryAttempts, 0);
});

test('page-world media route retries stop when the capture is released or retry limit is reached', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = source.indexOf('    function scheduleMediaRouteRecovery(element, route) {');
    const end = source.indexOf('    function ensureMediaRoute(element) {', begin);
    const element = {};
    const route = { context: { state: 'running' }, outputConnected: false };
    const routes = new Map([[element, route]]);
    const pending = [];
    let attempts = 0;
    const schedule = runInNewContext('(' + source.slice(begin, end).trim() + ')', {
        mediaRoutes: routes,
        setTimeout: fn => { pending.push(fn); return pending.length; },
        wireMediaRoute: () => { attempts++; },
        resumeContext: () => {},
        isMediaPlaying: () => false
    });
    schedule(element, route);
    for (let i = 0; i < 6; i++) {
        assert.equal(pending.length, 1);
        pending.shift()();
    }
    assert.equal(attempts, 6);
    assert.equal(pending.length, 0, 'bounded recovery must not run forever');

    route.recoveryAttempts = 0;
    schedule(element, route);
    assert.equal(pending.length, 1);
    routes.delete(element);
    pending.shift()();
    assert.equal(attempts, 6, 'released sources must not reconnect');
    assert.match(source, /cancelMediaRouteRecovery\(route\);\s*disconnectMediaRouteOutput\(route\)/);
});


test('page-world route recovery does not wake AudioContext for paused media', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = source.indexOf('    function scheduleMediaRouteRecovery(element, route) {');
    const end = source.indexOf('    function ensureMediaRoute(element) {', begin);
    const element = { paused: true };
    const route = { context: { state: 'suspended' }, outputConnected: false };
    const timers = [];
    let resumes = 0;
    const schedule = runInNewContext('(' + source.slice(begin, end).trim() + ')', {
        mediaRoutes: new Map([[element, route]]),
        setTimeout: fn => { timers.push(fn); return timers.length; },
        wireMediaRoute: current => { current.outputConnected = true; },
        resumeContext: () => { resumes++; },
        isMediaPlaying: () => false
    });
    schedule(element, route);
    timers.shift()();
    assert.equal(route.outputConnected, true);
    assert.equal(resumes, 0, 'paused media must not reactivate its audio device');
});


test('isolated captured-source retry does not resume the audio device when playback paused', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function scheduleIsolatedCapturedSourceRetry(element) {');
    const end = content.indexOf('function connectOutput(element) {', begin);
    assert.ok(begin > 0 && end > begin);
    const element = { paused: true, ended: false };
    const captured = { connected: false, retryCount: 0, retryTimer: null };
    let task;
    let resumes = 0;
    let updates = 0;
    const schedule = runInNewContext('(' + content.slice(begin, end).trim() + ')', {
        tc: { vars: { capturedMediaSources: new WeakMap([[element, captured]]),
            audioCtx: { state: 'suspended' } } },
        setTimeout: callback => { task = callback; return 1; },
        reconnectIsolatedCapturedSource: () => { captured.connected = true; return true; },
        isMediaPlaying: current => !current.paused && !current.ended,
        resumeAudioContext: () => { resumes++; },
        applyState: () => { updates++; }
    });
    schedule(element);
    task();
    assert.equal(captured.connected, true);
    assert.equal(resumes, 0, 'a paused element must not wake Bluetooth or OS output');
    assert.equal(updates, 1);
});


test('hotkey retries and remembered writes do not cross SPA/tab navigation', async () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    const start = source.indexOf('async function isOriginalTabPage(tab) {');
    const end = source.indexOf('async function setVolume(tab, domainState, dB) {', start);
    assert.ok(start >= 0 && end > start);

    const originalUrl = 'https://example.com/watch?id=one';
    const nextUrl = 'https://example.com/watch?id=two';
    let liveUrl = originalUrl;
    const delivered = [];
    const saved = [];
    const sandbox = {
        tabsGet: async () => ({ id: 42, url: liveUrl }),
        tabsSendMessage: async (_id, message) => {
            delivered.push(message.command);
            if (message.command === 'getAudioControlState') {
                liveUrl = nextUrl; // playlist advanced while hotkey was waiting
                return { response: { volume: 8, muted: false } };
            }
            return {};
        },
        TOP_FRAME_OPTIONS: { frameId: 0 },
        HOTKEY_DELIVERY_RETRY_MS: 5,
        normalizeDb: v => Number(v),
        mutateSiteSettings: async mutation => { saved.push(mutation); },
        handleError: error => { throw error; }
    };
    runInNewContext(source.slice(start, end) +
        '\nthis.helpers = {isOriginalTabPage, sendHotkeyCommandAndConfirm, saveRememberedSettings};', sandbox);
    const tab = { id: 42, url: originalUrl };
    const response = await sandbox.helpers.sendHotkeyCommandAndConfirm(tab,
        { command: 'setVolume', dB: 8 });
    assert.equal(response, null, 'navigation must invalidate the confirmation');
    assert.deepEqual(delivered, ['setVolume', 'getAudioControlState'],
        'new page must not receive another stale hotkey attempt');

    const domainState = { settingsKey: 'example.com/watch', siteSettings: {} };
    await sandbox.helpers.saveRememberedSettings(tab, domainState, { volume: 8 });
    assert.equal(saved.length, 0, 'old page profile cannot be saved after navigation');

    liveUrl = originalUrl;
    await sandbox.helpers.saveRememberedSettings(tab, domainState, { volume: 8 });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].key, domainState.settingsKey);
    assert.equal(saved[0].patch.volume, 8);
});


test('rejected srcObject replacement preserves the existing MediaStream audio route', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const match = source.match(/set: (function patchedSrcObjectSetter\(value\) \{[\s\S]*?\r?\n                \})\r?\n            \}\);/);
    assert.ok(match, 'MAIN-world patched srcObject setter must be present');
    const oldStream = { id: 'old' };
    const nextStream = { id: 'next' };
    const element = { stream: oldStream };
    let routesReset = 0;
    let listenersUpdated = 0;
    let elementsRegistered = 0;
    const nativeSrcObjectDescriptor = {
        set(value) {
            if (value === 'not a MediaStream') throw new TypeError('Invalid srcObject');
            this.stream = value;
        }
    };
    const setter = runInNewContext('(' + match[1] + ')', {
        nativeSrcObjectDescriptor,
        readMediaSrcObject: current => current.stream,
        resetDirectMediaStreamRoute: () => { routesReset++; },
        bindMediaStreamLifecycle: () => { listenersUpdated++; },
        registerMediaElement: () => { elementsRegistered++; },
        isMediaStreamLike: value => typeof value === 'object' && value !== null,
        log: () => {}
    });
    assert.throws(() => setter.call(element, 'not a MediaStream'), /Invalid srcObject/);
    assert.equal(element.stream, oldStream);
    assert.equal(routesReset, 0, 'failed setter must preserve the already audible route');
    assert.equal(listenersUpdated, 0);

    setter.call(element, oldStream);
    assert.equal(routesReset, 0, 'reassigning the same stream must not interrupt playback');

    setter.call(element, nextStream);
    assert.equal(element.stream, nextStream);
    assert.equal(routesReset, 1, 'successful source switch invalidates old capture once');
    assert.equal(listenersUpdated, 2);
    assert.equal(elementsRegistered, 2);
});


test('high resolution trackpad wheel deltas accumulate without multiplying normal wheel steps', () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const begin = popup.indexOf('  let wheelRemainder = 0;');
    const end = popup.indexOf('  refreshShortcutHints()', begin);
    assert.ok(begin > 0 && end > begin);
    const calls = [];
    const eventHandlers = {};
    const cached = { activeTab: { id: 1 }, slider: { value: '0' }, maxDb: 2 };
    const document = {
        activeElement: { id: '' },
        addEventListener: (name, fn) => { eventHandlers[name] = fn; }
    };
    runInNewContext(popup.slice(begin, end), {
        document, cached,
        WHEEL_STEP_DB: 1,
        normalizeControlDb: value => Math.max(-32, Math.min(cached.maxDb, value)),
        setVolume: (value, tab) => {
            calls.push({ value, id: tab.id });
            cached.slider.value = String(value);
        }
    });
    const wheel = (deltaY, deltaMode = 0) => {
        let prevented = false;
        eventHandlers.wheel({
            deltaY, deltaMode,
            preventDefault: () => { prevented = true; }
        });
        return prevented;
    };
    assert.equal(wheel(5), false);
    assert.equal(wheel(5), false);
    assert.equal(wheel(5), true, 'three 5px trackpad deltas should make one step');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].value, -1);
    assert.equal(wheel(120), true);
    assert.equal(calls.length, 2, 'one ordinary wheel event still makes only one step');
    assert.equal(calls[1].value, -2);
    assert.equal(wheel(1, 1), true, 'line-mode wheel deltas must count as notches');
    assert.equal(calls[2].value, -3);
    document.activeElement.id = 'volume-text';
    assert.equal(wheel(-120), false);
    assert.equal(calls.length, 3);
    document.activeElement.id = '';
    cached.slider.value = '2';
    assert.equal(wheel(-120), false, 'wheel up at the site boost cap must not issue a no-op setVolume');
    assert.equal(calls.length, 3);
});


test('remembered-site volume editor preserves cleared values and commits change/blur once', () => {
    const source = readFileSync(join(root, 'options.js'), 'utf8');
    const begin = source.indexOf("    volInput.addEventListener('input', () => {");
    const end = source.indexOf("    volInput.addEventListener('blur', commitVol);", begin);
    assert.ok(begin > 0 && end > begin);
    const listeners = {};
    const updates = [];
    const volumeField = {
        value: '12',
        dataset: { numericValue: '12' },
        addEventListener: (name, cb) => { listeners[name] = cb; }
    };
    const sandbox = {
        volInput: volumeField,
        initialVol: 12,
        normalizeDb: n => Math.max(-32, Math.min(32, Number(n))),
        formatDb: n => (n >= 0 ? '+' : '') + n + ' dB',
        monoCheckbox: { checked: false },
        muteCheckbox: { checked: false },
        onUpdate: (key, patch) => { updates.push({ key, patch }); },
        domain: 'example.com/watch'
    };
    const commit = runInNewContext(
        '(function() {\n' + source.slice(begin, end) + '\nreturn commitVol; })()', sandbox
    );
    volumeField.value = '';
    listeners.input();
    assert.equal(volumeField.dataset.numericValue, '12',
        'clearing the text field must not convert empty input to 0 dB');
    commit();
    assert.equal(volumeField.value, '+12 dB');
    assert.equal(updates.length, 0);

    // A half-written number must not become the fallback after it is erased.
    volumeField.value = '19';
    listeners.input();
    volumeField.value = '';
    listeners.input();
    commit();
    assert.equal(volumeField.value, '+12 dB');
    assert.equal(updates.length, 0);

    volumeField.value = '5';
    listeners.input();
    commit();
    commit();
    assert.equal(updates.length, 1);
    assert.equal(updates[0].patch.volume, 5);
    volumeField.value = '-';
    listeners.input();
    commit();
    assert.equal(updates.length, 1, 'an incomplete negative number must preserve the last valid volume');
    assert.equal(volumeField.value, '+5 dB');
});


test('closed direct MediaStream routes rebuild on a fresh AudioContext without recapturing element', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = page.indexOf('    function ensureMediaRoute(element) {');
    const end = page.indexOf('    // Rate-limited fallback write shared', start);
    assert.ok(start >= 0 && end > start);
    const setup = page.slice(start, end);
    const element = { tagName: 'AUDIO', src: '' };
    const oldRoute = { sourceKind: 'mediaStream', context: { state: 'closed' }, outputConnected: false };
    const mediaRoutes = new Map([[element, oldRoute]]);
    let resetCount = 0;
    let newSources = 0;
    let contexts = 0;
    const context = {
        state: 'running', currentTime: 0,
        createGain: () => ({ gain: { value: 1 } }),
        createAnalyser: () => ({}),
        createChannelSplitter: () => ({}),
        createChannelMerger: () => ({}),
        createDynamicsCompressor: () => ({})
    };
    const sandbox = {
        mediaRoutes,
        mediaNeedsAudioRoute: () => true,
        isAudibleMediaElement: () => true,
        isLikelyDrmMedia: () => false,
        isLikelyCrossOriginMedia: () => false,
        resetDirectMediaStreamRoute: media => {
            assert.equal(media, element);
            resetCount++;
            mediaRoutes.delete(media);
        },
        getMediaContext: () => { contexts++; return context; },
        markNode: n => n,
        createMediaRouteSource: () => {
            newSources++;
            return { source: {}, kind: 'mediaStream', muteNative: true, stream: {} };
        },
        connectNative: () => {},
        mediaSourceGain: () => 1, effectiveGain: () => 2,
        getMediaSourceUrl: () => '',
        log: () => {}
    };
    const ensure = runInNewContext('(' + setup.trim() + ')', sandbox);
    const fresh = ensure(element);
    assert.notEqual(fresh, oldRoute);
    assert.equal(mediaRoutes.get(element), fresh);
    assert.equal(fresh.sourceKind, 'mediaStream');
    assert.equal(resetCount, 1);
    assert.equal(contexts, 1);
    assert.equal(newSources, 1);

    mediaRoutes.set(element, { sourceKind: 'mediaElement', context: { state: 'closed' } });
    assert.equal(ensure(element), mediaRoutes.get(element),
        'an irreversible MediaElementSource must remain owned, even if its context died');
    assert.equal(resetCount, 1);
    assert.equal(newSources, 1);
    const applyBegin = page.indexOf('    function applyMediaElementState(element, options = {}) {');
    const applyEnd = page.indexOf('    function detachMediaElementListeners(element) {', applyBegin);
    const apply = page.slice(applyBegin, applyEnd);
    assert.match(apply, /previousRoute.sourceKind === "mediaStream"[\s\S]*?resetDirectMediaStreamRoute\(element\);[\s\S]*?const existingRoute = mediaRoutes.get\(element\)/);
});


test('detached paused captured media wakes without a strong tracking-set reference', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const start = source.indexOf('    function cleanupTrackedMediaElement(element) {');
    const end = source.indexOf('    // Returns true if an element that was removed', start);
    assert.ok(start >= 0 && end > start);
    const callbacks = {};
    let registered = 0;
    let disconnected = 0;
    const element = {
        isConnected: false, paused: true,
        addEventListener: (name, fn) => { callbacks[name] = fn; },
        removeEventListener: (name, fn) => {
            if (callbacks[name] === fn) delete callbacks[name];
        }
    };
    const entry = { listenersInstalled: true, fallbackCorrectionTimer: null };
    const route = { outputConnected: true };
    const tracking = new Set([element]);
    const context = {
        mediaState: new WeakMap([[element, entry]]),
        mediaRoutes: new WeakMap([[element, route]]),
        mediaElements: tracking,
        detachMediaElementListeners: () => { entry.listenersInstalled = false; },
        cancelMediaRouteRecovery: () => {},
        disconnectMediaRouteOutput: r => { disconnected++; r.outputConnected = false; },
        registerMediaElement: () => { registered++; },
        clearTimeout: () => {}
    };
    const cleanup = runInNewContext('(' + source.slice(start, end).trim() + ')', context);
    cleanup(element);
    assert.equal(tracking.has(element), false, 'idle detached elements must not stay strongly tracked');
    assert.equal(typeof callbacks.play, 'function', 'captured elements retain a one-shot play wake');
    assert.equal(disconnected, 1);
    cleanup(element);
    assert.equal(typeof callbacks.play, 'function');
    callbacks.play();
    assert.equal(registered, 1);
    assert.equal(entry.detachedPlayWake, null);
    assert.equal(callbacks.play, undefined);
    const registerStart = source.indexOf('    function registerMediaElement(element, options = {}) {');
    const registerEnd = source.indexOf('    function scanMediaElements(root) {', registerStart);
    assert.match(source.slice(registerStart, registerEnd),
        /if \(entry\.detachedPlayWake\) \{[\s\S]*?removeEventListener\("play", entry\.detachedPlayWake\)/);
});


test('queued hotkeys cannot switch to a newly navigated URL in the same tab', async () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    const start = source.indexOf('async function getActiveTab(commandTab) {');
    const end = source.indexOf('async function getDomainState(tab) {', start);
    assert.ok(start >= 0 && end > start);
    let liveUrl = 'https://example.com/watch?v=old';
    const fn = runInNewContext('(' + source.slice(start, end).trim() + ')', {
        tabsGet: async id => ({ id, url: liveUrl }),
        tabsQuery: async () => [{ id: 4, url: liveUrl }]
    });
    const initial = { id: 4, url: liveUrl };
    assert.equal((await fn(initial)).url, initial.url);
    liveUrl = 'https://example.com/watch?v=new';
    assert.equal(await fn(initial), null, 'a queued hotkey must not target a later playlist item');
    assert.equal((await fn(null)).url, liveUrl, 'a new command without an origin may resolve the current tab');
    assert.equal(await fn({ id: 4, url: 'https://example.com/unrelated' }), null);
});


test('temporary route restrictions clamp effective gain without forgetting the requested boost', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = source.indexOf('function enforceBoostLimit(options = {}) {');
    const end = source.indexOf('function applyFallbackVolume(element, reason = "") {', begin);
    assert.ok(begin >= 0 && end > begin);
    let ceiling = 0;
    let bridgeSyncs = 0;
    const ctx = {
        tc: { vars: { dB: 12, requestedDb: 12 } },
        normalizeDbForCurrentMedia: requested => Math.min(requested, ceiling),
        syncPageAudioHook: () => { bridgeSyncs++; }
    };
    const enforce = runInNewContext('(' + source.slice(begin, end).trim() + ')', ctx);
    assert.equal(enforce({ sync: true }), true);
    assert.equal(ctx.tc.vars.dB, 0, 'temporary cross-origin route cannot boost');
    assert.equal(ctx.tc.vars.requestedDb, 12, 'requested volume must survive restriction');
    assert.equal(bridgeSyncs, 1);
    ceiling = 32;
    assert.equal(enforce({ sync: true }), true);
    assert.equal(ctx.tc.vars.dB, 12, 'requested boost restores when the route becomes safe');
    assert.equal(enforce({ sync: true }), false);
    assert.equal(bridgeSyncs, 2);

    ctx.tc.vars.requestedDb = -9;
    ceiling = 0;
    assert.equal(enforce(), true);
    assert.equal(ctx.tc.vars.dB, -9, 'attenuation still works on fallback-only audio');
    assert.equal(ctx.tc.vars.requestedDb, -9);

    assert.match(source, /tc\.vars\.requestedDb = normalizeDb\(msg\.dB\)/);
    assert.match(source, /tc\.vars\.requestedDb = normalizeDb\(s\.volume\)/);
    assert.match(source, /if \(enforceBoostLimit\(\)\) applyState\(\)/);
});


test('Remember saves requested boost rather than DRM-clamped displayed slider dB', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function currentTabUrl(tab) {');
    const end = popup.indexOf('function saveSiteSettings(tab)', start);
    assert.ok(start > 0 && end > start);
    const saved = [];
    const ctx = {
        cached: {
            requestedDb: 12,
            slider: { value: '0' },
            monoCheckbox: { checked: false },
            muteBtn: { classList: { contains: () => false } }
        },
        tabsGet: async id => ({ id, url: 'https://example.com/watch?v=next' }),
        document: { getElementById: id => id === 'remember-checkbox' ? { checked: true } : null },
        normalizeSiteSettingsEntryInput: () => 'example.com/watch',
        normalizeControlDb: db => Math.min(0, Number(db)),
        normalizeDb: Number,
        mutateSiteSettings: async mutation => { saved.push(mutation); },
        handleError: error => { throw error; }
    };
    runInNewContext(popup.slice(start, end) + '\nthis.saveNow = saveSiteSettingsNow;', ctx);
    await ctx.saveNow({ id: 12, url: 'https://example.com/watch?v=previous' });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].patch.volume, 12, 'storage must retain requested boost, not applied 0 dB');
    assert.equal(saved[0].url, 'https://example.com/watch?v=next');

    ctx.cached.requestedDb = -9;
    ctx.cached.slider.value = '-9';
    await ctx.saveNow({ id: 12 });
    assert.equal(saved[1].patch.volume, -9, 'explicit attenuation must overwrite pending boost');
});

test('hotkey persists requested gain while native feedback reports actual limited volume', async () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    const start = source.indexOf('async function setVolume(tab, domainState, dB) {');
    const end = source.indexOf('async function setMono(tab, domainState, mono) {', start);
    assert.ok(start >= 0 && end > start);
    const feedback = [];
    const saved = [];
    const ctx = {
        normalizeDb: value => Number(value),
        sendHotkeyCommandAndConfirm: async () => ({
            volume: 0,
            requestedVolume: 12,
            muted: false
        }),
        showNativeVolumeFeedback: async (tabId, applied, muted) => {
            feedback.push({ tabId, applied, muted });
        },
        saveRememberedSettings: async (_tab, _state, updates) => { saved.push(updates); }
    };
    const fn = runInNewContext('(' + source.slice(start, end).trim() + ')', ctx);
    assert.equal(await fn({ id: 4 }, { settingsKey: 'example.com/watch' }, 12), true);
    assert.equal(feedback[0].applied, 0);
    assert.equal(saved[0].volume, 12);
});

test('content state exposes both requested and applied volume during temporary restrictions', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function getAudioControlState() {');
    const end = content.indexOf('function enforceBoostLimit(options = {}) {', begin);
    assert.ok(begin > 0 && end > begin);
    const vars = { dB: 0, requestedDb: 12, mono: false, muted: false, normalizerEnabled: false };
    const ctx = {
        tc: { vars },
        enforceBoostLimit: () => false,
        getBoostLimitInfo: () => ({ maxDb: 0, boostLimited: true, reason: 'cross-origin' }),
        getMonoAvailability: () => ({ available: false }),
        getNormalizerAvailability: () => ({ available: false }),
        normalizeDb: Number
    };
    const getState = runInNewContext('(' + content.slice(begin, end).trim() + ')', ctx);
    const state = getState();
    assert.equal(state.volume, 0);
    assert.equal(state.requestedVolume, 12);
    assert.equal(state.boostLimited, true);
});


test('boost limit invalidation automatically restores preserved gain with one reconciliation per event batch', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = content.indexOf('function invalidateBoostLimitCache() {');
    const end = content.indexOf('function getBoostLimitInfo() {', start);
    assert.ok(start > 0 && end > start);
    const events = [];
    let ceiling = 0;
    let applied = 0;
    const ctx = {
        boostLimitCache: {},
        boostReconcileScheduled: false,
        controlProfileReady: true,
        tc: { vars: { requestedDb: 12, dB: 0, isBlocked: false } },
        queueMicrotask: fn => { events.push(fn); },
        scheduleFrameBoostLimitReport: () => {},
        normalizeDbForCurrentMedia: value => Math.min(ceiling, value),
        applyState: () => {
            applied++;
            ctx.tc.vars.dB = Math.min(ctx.tc.vars.requestedDb, ceiling);
        }
    };
    const invalidate = runInNewContext('(' + content.slice(start, end).trim() + ')', ctx);
    ceiling = 32;
    invalidate();
    invalidate();
    invalidate();
    assert.equal(events.length, 1, 'multiple restriction changes schedule only one update');
    assert.equal(applied, 0, 'the state reconcile is deferred, avoiding mutation observer reentrancy');
    events.shift()();
    assert.equal(ctx.tc.vars.dB, 12);
    assert.equal(applied, 1);
    invalidate();
    events.shift()();
    assert.equal(applied, 1, 'unchanged verdict must not trigger audio rewiring');
    ceiling = 0;
    invalidate();
    events.shift()();
    assert.equal(ctx.tc.vars.dB, 0, 'new restrictions still clamp playback');
    assert.equal(ctx.tc.vars.requestedDb, 12, 'requested volume survives clamp');
    ceiling = 32;
    invalidate();
    events.shift()();
    assert.equal(ctx.tc.vars.dB, 12, 'restriction removal restores boost without opening popup');
});


test('Volume Up at a DRM/CORS ceiling never overwrites a preserved requested boost', async () => {
    const source = readFileSync(join(root, 'background.js'), 'utf8');
    const begin = source.indexOf('async function handleCommand(command, commandTab) {');
    const end = source.indexOf('async function showNativeVolumeFeedback(', begin);
    assert.ok(begin >= 0 && end > begin);
    let applied = 0;
    let ceiling = 0;
    let restricted = true;
    const changes = [];
    const ctx = {
        getActiveTab: async tab => tab,
        getDomainState: async () => ({ blocked: false, settingsKey: 'example.com/watch' }),
        getContentState: async () => ({
            volume: applied,
            mono: false,
            muted: false,
            monoAvailable: true,
            maxDb: ceiling,
            boostLimited: restricted
        }),
        getFallbackState: async () => ({ volume: 0, mono: false, muted: false }),
        setVolume: async (_tab, _domain, value) => {
            changes.push(value);
            applied = Math.min(value, ceiling);
        },
        setMono: async () => {},
        setMute: async () => {},
        HOTKEY_STEP_DB: 1
    };
    const handle = runInNewContext('(' + source.slice(begin, end).trim() + ')', ctx);
    const tab = { id: 5, url: 'https://example.com/watch?v=1' };
    await handle('volume-up', tab);
    assert.equal(changes.length, 0,
        'restricted volume-up at 0 dB must not replace a previously saved +12 dB request');
    await handle('volume-down', tab);
    assert.deepEqual(changes, [-1], 'volume-down must remain usable for safe attenuation');
    restricted = false;
    ceiling = 32;
    applied = 12;
    await handle('volume-up', tab);
    assert.deepEqual(changes, [-1, 13], 'normal volume-up works after restriction clears');
});


test('media src/CORS and page restriction attribute changes refresh boost verdicts', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = content.indexOf('function setupBoostLimitObserver() {');
    const end = content.indexOf('function stopBoostLimitObserver() {', begin);
    assert.ok(begin >= 0 && end > begin);
    let observerCallback;
    let observerOptions;
    let invalidations = 0;
    const rootElement = { nodeName: 'HTML' };
    const ctx = {
        boostLimitObserver: null,
        knownMediaSweepInterval: null,
        KNOWN_MEDIA_SWEEP_MS: 30000,
        document: { documentElement: rootElement },
        MutationObserver: function (callback) {
            observerCallback = callback;
            return { observe: (_root, options) => { observerOptions = options; } };
        },
        setInterval: () => 1,
        sweepKnownMediaElements: () => {},
        invalidateBoostLimitCache: () => { invalidations++; }
    };
    const install = runInNewContext('(' + content.slice(begin, end).trim() + ')', ctx);
    install();
    assert.equal(observerOptions.attributes, true);
    assert.ok(observerOptions.attributeFilter.includes('src'));
    assert.ok(observerOptions.attributeFilter.includes('crossorigin'));
    assert.ok(observerOptions.attributeFilter.includes('data-vc-page-media-restriction'));

    observerCallback([{ type: 'attributes', target: { nodeName: 'VIDEO' }, attributeName: 'src' }]);
    assert.equal(invalidations, 1);
    observerCallback([{ type: 'attributes', target: { nodeName: 'AUDIO' }, attributeName: 'crossorigin' }]);
    assert.equal(invalidations, 2);
    observerCallback([{ type: 'attributes', target: rootElement, attributeName: 'data-vc-page-media-restriction' }]);
    assert.equal(invalidations, 3);
    observerCallback([{ type: 'attributes', target: { nodeName: 'DIV' }, attributeName: 'src' }]);
    assert.equal(invalidations, 3, 'unrelated DOM changes must not trigger a scan');
    observerCallback([{ type: 'childList', addedNodes: [{ nodeName: 'VIDEO' }], removedNodes: [] }]);
    assert.equal(invalidations, 4, 'existing media insertion detection remains active');
});


test('isolated normalization sampler pauses on unrouteable DRM/CORS and resumes on clear media', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function ensureIsolatedNormalizerTimer() {');
    const end = source.indexOf('function createGainNode() {', start);
    assert.ok(start > 0 && end > start);
    let available = true;
    let scheduled = 0;
    const cleared = [];
    const ctx = {
        tc: { vars: {
            isBlocked: false, normalizerEnabled: true, gainNode: {},
            audioCtx: { state: 'running' }, normalizerTimer: null
        } },
        getNormalizerAvailability: () => ({ available }),
        setInterval: (_fn, delay) => {
            assert.equal(delay, 100);
            return ++scheduled;
        },
        clearInterval: id => { cleared.push(id); },
        sampleIsolatedNormalizer: () => {}
    };
    const ensure = runInNewContext('(' + source.slice(start, end).trim() + ')', ctx);
    ensure();
    assert.equal(ctx.tc.vars.normalizerTimer, 1);
    ensure();
    assert.equal(scheduled, 1, 'a running route needs only one sample timer');
    available = false;
    ensure();
    assert.equal(ctx.tc.vars.normalizerTimer, null);
    assert.deepEqual(cleared, [1]);
    ensure();
    assert.equal(scheduled, 1, 'restricted audio must not restart its sampler');
    available = true;
    ensure();
    assert.equal(ctx.tc.vars.normalizerTimer, 2, 'the same saved preference resumes on clear audio');
    ctx.tc.vars.audioCtx.state = 'suspended';
    ensure();
    assert.equal(ctx.tc.vars.normalizerTimer, null, 'paused media must not keep a sampler alive');
    ctx.tc.vars.audioCtx.state = 'running';
    ensure();
    assert.equal(ctx.tc.vars.normalizerTimer, 3, 'playback resume restarts analysis');
    ctx.tc.vars.audioCtx.state = 'closed';
    ensure();
    assert.equal(ctx.tc.vars.normalizerTimer, null, 'closed AudioContexts cannot analyze');
    assert.match(source, /context\.suspend\(\)[\s\S]*?ensureIsolatedNormalizerTimer\(\)/);
});

test('a DRM transition stops stale automatic boost even when manual dB remains zero', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function invalidateBoostLimitCache() {');
    const end = source.indexOf('function getBoostLimitInfo() {', start);
    assert.ok(start > 0 && end > start);
    const microtasks = [];
    let availability = true;
    let stateApplies = 0;
    let timerChecks = 0;
    const context = {
        boostLimitCache: {},
        boostReconcileScheduled: false,
        controlProfileReady: true,
        tc: { vars: {
            isBlocked: false, normalizerEnabled: true,
            requestedDb: 0, dB: 0, normalizerGainDb: 9, normalizerPeakDb: -8,
            gainNode: {}
        } },
        queueMicrotask: fn => { microtasks.push(fn); },
        scheduleFrameBoostLimitReport: () => {},
        normalizeDbForCurrentMedia: value => value,
        getNormalizerAvailability: () => ({ available: availability }),
        ensureIsolatedNormalizerTimer: () => { timerChecks++; },
        applyState: () => { stateApplies++; }
    };
    const invalidate = runInNewContext('(' + source.slice(start, end).trim() + ')', context);
    availability = false;
    invalidate();
    assert.equal(microtasks.length, 1);
    microtasks.shift()();
    assert.equal(context.tc.vars.normalizerGainDb, 0, 'unrouteable output must not keep old +9 dB normalization');
    assert.equal(context.tc.vars.normalizerPeakDb, -Infinity);
    assert.equal(stateApplies, 1);
    availability = true;
    invalidate();
    microtasks.shift()();
    assert.equal(timerChecks, 1, 'clear audio restarts checking even with unchanged manual gain');
});


test('expired iframe DRM/CORS reports invalidate the parent boost and Normalize verdict', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = source.indexOf('function getAggregatedFrameLimit() {');
    const end = source.indexOf('function ensureFrameReportPurge() {', begin);
    assert.ok(begin >= 0 && end > begin);
    let invalidated = 0;
    const cleared = [];
    let now = 20000;
    const ctx = {
        frameLimitReports: new Map([
            [1, { reason: 'restricted', ts: 1000 }],
            [2, { reason: 'cross-origin', ts: 18000 }]
        ]),
        frameReportPurgeInterval: 17,
        FRAME_REPORT_TTL_MS: 15000,
        isTopFrame: () => true,
        Date: { now: () => now },
        clearInterval: id => { cleared.push(id); },
        reasonSeverity: reason => reason === 'restricted' ? 3 : reason === 'cross-origin' ? 2 : 0,
        invalidateBoostLimitCache: () => { invalidated++; }
    };
    const aggregate = runInNewContext('(' + source.slice(begin, end).trim() + ')', ctx);
    assert.equal(aggregate().reason, 'cross-origin');
    assert.equal(invalidated, 1, 'purging expired DRM must re-evaluate restricted gain and Normalize');
    assert.equal(ctx.frameLimitReports.has(1), false);
    assert.deepEqual(cleared, [], 'the purge timer stays active while another frame reports');
    assert.equal(aggregate().reason, 'cross-origin');
    assert.equal(invalidated, 1, 'fresh restriction reads do not force repeated audio rebuilds');
    now = 36000;
    assert.equal(aggregate(), null);
    assert.equal(invalidated, 2, 'last expired iframe must release its boost limit without popup interaction');
    assert.deepEqual(cleared, [17]);
    assert.equal(ctx.frameReportPurgeInterval, null);
    assert.equal(aggregate(), null);
    assert.equal(invalidated, 2);
});


test('forced native routing clamps unsupported boost even before playback, then restores available range', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const begin = source.indexOf('function getBoostLimitInfo() {');
    const end = source.indexOf('// ----- Cross-frame boost-limit aggregation', begin);
    assert.ok(begin >= 0 && end > begin);
    const ctx = {
        tc: { vars: { isBlocked: false }, settings: { debugRouteMode: 'native' } },
        MAX_DB: 32,
        boostLimitCache: null,
        boostLimitCacheTime: 0,
        BOOST_LIMIT_CACHE_TTL_MS: 1000,
        document: { querySelectorAll: () => [] },
        getHookPageRestriction: () => '',
        getAggregatedFrameLimit: () => null,
        reasonSeverity: (reason) => reason === 'restricted' ? 3 : reason ? 2 : 0,
        isBoostLimitReasonBypassed: () => false,
        makeBoostLimitedResult: (reason) => ({ boostLimited: true, reason, maxDb: 0, note: reason })
    };
    const getLimit = runInNewContext(source.slice(begin, end) + '\ngetBoostLimitInfo', ctx);

    assert.equal(getLimit().maxDb, 0, 'forced native media cannot amplify above 0 dB');
    assert.equal(getLimit().reason, 'native-route');
    ctx.getHookPageRestriction = () => 'restricted';
    ctx.boostLimitCache = null;
    assert.equal(getLimit().reason, 'restricted', 'do not conceal actual protected media');
    ctx.getHookPageRestriction = () => 'cross-origin';
    ctx.boostLimitCache = null;
    assert.equal(getLimit().reason, 'cross-origin', 'retain actionable CORS restriction');
    ctx.getHookPageRestriction = () => '';
    ctx.tc.settings.debugRouteMode = 'auto';
    ctx.boostLimitCache = null;
    assert.equal(getLimit().maxDb, 32, 'switching back to auto must restore the available range');
    ctx.tc.vars.isBlocked = true;
    ctx.tc.settings.debugRouteMode = 'native';
    ctx.boostLimitCache = null;
    assert.equal(getLimit().maxDb, 32, 'disabled extension must not claim to control tab gain');
    assert.match(source, /"native-route": "Force native fallback is selected/);
    assert.match(source, /reason === "native-route"/);
});


test('isolated audio statechange stops sampling on external suspension and ignores stale contexts', () => {
    // Git's Windows checkouts may use CRLF; fragment boundaries must match
    // the same normalized newline convention on every CI runner.
    const source = readFileSync(join(root, 'cs.js'), 'utf8').replace(/\r\n/g, '\n');
    const begin = source.indexOf('const context = new (window.AudioContext || window.webkitAudioContext)();');
    const end = source.indexOf('\n    }\n\n    if (!tc.vars.gainNode', begin);
    assert.ok(begin > 0 && end > begin);
    const events = [];
    const tc = { vars: { audioCtx: null } };
    const ctx = {
        tc,
        window: { AudioContext: class AudioContext {
            constructor() { this.state = 'suspended'; }
        } },
        ensureIsolatedNormalizerTimer: () => events.push('timer-reconciled'),
        applyState: () => events.push('applied')
    };
    const instance = runInNewContext(
        '(function () {\n' + source.slice(begin, end) + '\nreturn tc.vars.audioCtx;\n})()', ctx
    );
    instance.onstatechange();
    assert.deepEqual(events, ['timer-reconciled'], 'suspended contexts must reconcile/stop sampling');
    instance.state = 'running';
    instance.onstatechange();
    assert.deepEqual(events, ['timer-reconciled', 'timer-reconciled', 'applied'],
        'running transition must restart sampling and apply the controls');
    instance.state = 'closed';
    instance.onstatechange();
    assert.deepEqual(events.slice(-1), ['timer-reconciled'], 'closed contexts must stop sampling');
    const oldLength = events.length;
    tc.vars.audioCtx = { state: 'running' };
    instance.onstatechange();
    assert.equal(events.length, oldLength, 'late events from replaced contexts are ignored');
});


test('failed captured MediaElementSource does not advertise unrestricted boost', () => {
    const source = readFileSync(join(root, 'cs.js'), 'utf8');
    const start = source.indexOf('function isBoostLimitReasonBypassed(reason) {');
    const end = source.indexOf('// Boost limit cache:', start);
    assert.ok(start >= 0 && end > start);
    let crossOrigin = false;
    const tc = { vars: { audioCtx: { state: 'running' } }, settings: {} };
    const reason = runInNewContext(
        source.slice(start, end) + '\ngetBoostLimitReason',
        {
            tc,
            isProbablyProtectedMedia: () => false,
            isLikelyCrossOriginMedia: () => crossOrigin,
            isPageAudioManaged: () => false
        }
    );
    const element = { dataset: { vcHooked: 'true', vcFallbackReason: 'route-failed' } };
    assert.equal(reason(element), 'route-failed',
        'a captured but disconnected source must be reported as unrouteable');
    delete element.dataset.vcFallbackReason;
    assert.equal(reason(element), '',
        'successful reconnection must clear the restriction');
    tc.vars.audioCtx.state = 'closed';
    assert.equal(reason(element), 'route-failed',
        'a closed context must be reported even if the failure flag has not arrived');
    tc.vars.audioCtx = { state: 'running' };

    // A reused captured element can switch to cross-origin/restricted media
    // after hooking; it must not advertise boost when its route is silent.
    crossOrigin = true;
    assert.equal(reason(element), 'cross-origin',
        'hooked cross-origin media must report a restriction');
    tc.settings.forceCorsCapture = true;
    assert.equal(reason(element), '',
        'forceCorsCapture debug override must bypass the cross-origin verdict');
    tc.settings.forceCorsCapture = false;
    crossOrigin = false;
    element.dataset.vcFallbackReason = 'cross-origin';
    assert.equal(reason(element), 'cross-origin',
        'hooked elements must still honor a non-route-failed fallback reason');
    tc.settings.forceCorsCapture = true;
    assert.equal(reason(element), '');
    tc.settings.forceCorsCapture = false;
    delete element.dataset.vcFallbackReason;

    element.dataset.vcHooked = 'false';
    element.dataset.vcFallbackReason = 'route-failed';
    assert.equal(reason(element), 'route-failed',
        'uncaptured failed routes must still use their existing fallback warning');
    assert.match(source, /already-captured element with a closed audio context may stay silent until reload/);
});

test('paused DRM and CORS players cannot limit a separately playing clear element', () => {
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const hook = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    assert.match(content, /for \(const el of document\.querySelectorAll\('audio, video'\)\) \{\s*if \(!isMediaPlaying\(el\)\) continue;/);
    assert.match(hook, /for \(const element of mediaElements\) \{[\s\S]*?if \(!isMediaPlaying\(element\)\) continue;/);
    assert.match(hook, /if \(isLikelyDrmMedia\(element\)\) \{[\s\S]*?return null;/);
});

test('MAIN normalizer sampler requires live routable audio and stops after pause', () => {
    const source = readFileSync(join(root, 'page-audio-hook.js'), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf('    function hasAnalyzableAudioRoute() {');
    const end = source.indexOf('    function startMaintenanceTimers() {', start);
    assert.ok(start > 0 && end > start);
    const active = new Set();
    const media = { paused: false, ended: false };
    const routes = new Map();
    const ctx = {
        state: { enabled: true, extensionActive: true, normalizerEnabled: true, debugRouteMode: 'auto' },
        mediaElements: new Set([media]), mediaRoutes: routes,
        destinationConnections: new Set(), graphs: new WeakMap(),
        nodeFromRef: value => value, isMediaPlaying: el => !el.paused && !el.ended,
        normalizerMeterTimerId: null,
        setInterval: () => { active.add(1); return 1; },
        clearInterval: id => active.delete(id),
        updateNormalizerAndMeter: () => {}
    };
    const sync = runInNewContext(source.slice(start, end) + '\nsyncNormalizerMeterTimer', ctx);
    sync();
    assert.equal(active.size, 0, 'no decoded audio route: no timer');
    routes.set(media, { context: { state: 'running' }, outputConnected: true });
    sync();
    assert.equal(active.size, 1);
    media.paused = true;
    sync();
    assert.equal(active.size, 0, 'paused route: timer stopped');
    media.paused = false;
    routes.get(media).context.state = 'suspended';
    sync();
    assert.equal(active.size, 0, 'suspended route: timer stopped');
    routes.get(media).context.state = 'running';
    ctx.state.debugRouteMode = 'native';
    sync();
    assert.equal(active.size, 0, 'native: timer stopped');
    ctx.state.debugRouteMode = 'auto';
    sync();
    assert.equal(active.size, 1, 'active WebAudio: sampler recovered');
});

test('Remember profile isolation follows SPA changes without writing to next URL', async () => {
    const source = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = source.indexOf('async function currentTabUrl(tab) {');
    const end = source.indexOf('function saveSiteSettings(tab)', start);
    assert.ok(start > 0 && end > start);
    let url = 'https://example.com/old';
    const checkbox = { checked: true };
    const writes = [];
    const cached = { rememberUrl: url, rememberCheckbox: checkbox,
        requestedDb: -12, monoCheckbox: {checked:false},
        muteBtn: {classList:{contains:()=>false}}, slider:{value:-12} };
    const ctx = {
        tabsGet: async () => ({url}), cached, rememberRequestGeneration:0,
        document:{getElementById:()=>checkbox},
        storageGet:async()=>({siteSettings:{}}),
        getSiteSettingsKey:()=>null,
        normalizeSiteSettingsEntryInput:value=>new URL(value).pathname,
        normalizeDb:value=>Number(value),
        normalizeControlDb:value=>Number(value),
        mutateSiteSettings:async value=>writes.push(value),
        handleError:error=>{throw error}
    };
    runInNewContext(source.slice(start,end)+'\nthis.saveNow=saveSiteSettingsNow;',ctx);
    url='https://example.com/new';
    await ctx.saveNow({id:2});
    assert.equal(writes.length,0,'old Remember selection must not write a new path');
    assert.equal(cached.rememberUrl,url);
    assert.equal(checkbox.checked,false,'new path without profile starts unchecked');
    checkbox.checked=true;
    await ctx.saveNow({id:2});
    assert.equal(writes.length,1);
    assert.equal(writes[0].url,url);
});

test('reused media clears DRM evidence only on a real source swap without keys', () => {
    for (const file of ['cs.js','page-audio-hook.js']) {
        const source = readFileSync(join(root, file), 'utf8');
        const begin = source.indexOf('function elementDrmEvidence(element) {');
        const end = source.indexOf(file === 'cs.js'
            ? '// Gecko keys-attached marker:' : '    // Gecko keys-attached marker:', begin);
        assert.ok(begin >= 0 && end > begin, file + ': evidence function not found');
        const check = runInNewContext('(' + source.slice(begin,end).trim() + ')', {
            getMediaSourceUrl: el => el.src
        });
        const element = { src:'blob:new', dataset: {
            vcRestrictedMedia:'true', vcRestrictedMediaSource:'blob:old'
        }, mediaKeys: null, webkitKeys: null };
        assert.equal(check(element), false, file + ': clear the previous source marker');
        assert.equal(element.dataset.vcRestrictedMedia, undefined);
        element.dataset.vcRestrictedMedia = 'true';
        element.dataset.vcRestrictedMediaSource = 'blob:old';
        element.mediaKeys = {};
        assert.equal(check(element), true, file + ': attached keys still block capture');
        element.mediaKeys = null;
        element.src='blob:old';
        assert.equal(check(element), true, file + ': unchanged source stays marked DRM');
        element.src='';
        assert.equal(check(element), true, file + ': empty transient source cannot remove evidence');
    }
});

test('only extension-owned media AudioContext may be suspended', () => {
    const hook = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const section = hook.slice(hook.indexOf('function suspendMediaContextIfIdle() {'),
        hook.indexOf('function eachTrackedContext(', hook.indexOf('function suspendMediaContextIfIdle() {')));
    assert.match(section, /suspendContext\(mediaAudioContext/);
    assert.doesNotMatch(hook, /function suspendIdleContexts\(/,
        'a missing tracked destination does not prove a site-owned context is inactive');
    assert.doesNotMatch(hook, /trackSelf:\s*true/,
        'extension must not suspend arbitrary page contexts');
});

test('new MAIN-world media routes wake normalizer sampling after initial page state', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = page.indexOf('    function wireMediaRoute(route) {');
    const end = page.indexOf('    function scheduleMediaRouteRecovery(element, route) {', begin);
    assert.ok(begin >= 0 && end > begin);
    const code = page.slice(begin, end);
    assert.match(code, /if \(route\.outputConnected\) syncNormalizerMeterTimer\(\);/,
        'new media graph must start polling once its audio output connects');
    assert.match(code, /route\.currentMode === wantMode && route\.outputConnected[\s\S]*?syncNormalizerMeterTimer\(\);/,
        'existing connected route can recover sampling after a previous suspension');
});

test('MAIN sampler reconciles when an AudioContext resumes without a new play event', () => {
    const src = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const begin = src.indexOf('    function resumeContext(context) {');
    const end = src.indexOf('    function readNativeMuted(element) {', begin);
    assert.ok(begin > 0 && end > begin);
    const events = [];
    const env = {
        pendingContextSuspends: new WeakMap(),
        syncNormalizerMeterTimer: () => events.push('sample'),
        log: () => {}
    };
    const ops = runInNewContext(src.slice(begin,end) + '\n({resumeContext,suspendContext})', env);
    const context = {state:'suspended',
        resume: async function(){this.state='running'; events.push('resume');},
        suspend: async function(){this.state='suspended'; events.push('suspend');}
    };
    return ops.resumeContext(context).then(async () => {
        assert.deepEqual(events, ['resume','sample']);
        await ops.suspendContext(context);
        assert.deepEqual(events, ['resume','sample','suspend','sample']);
        await ops.resumeContext(context);
        assert.deepEqual(events.slice(-2), ['resume','sample']);
    });
});


test('Chromium probes identify the packaged worker by its runtime manifest', () => {
    for (const file of ['scripts/chromium-functional-smoke.mjs', 'scripts/chromium-real-sites.mjs']) {
        const source = readFileSync(join(root, file), 'utf8');
        assert.match(source, /const extensionTargets = targetInfos\.filter/,
            file + ' must consider every extension service worker');
        assert.match(source, /for \(const candidate of extensionTargets\)/,
            file + ' must not assume the first extension worker is Volume Control');
        assert.match(source, /chrome\.runtime\.getManifest\(\)/,
            file + ' must inspect the runtime manifest');
        assert.match(source, /manifest\?\.name === 'Volume Control'/,
            file + ' must select only the extension under test');
    }
});


test('streaming workflow fails closed when required decoded-media coverage disappears', () => {
    const probe = readFileSync(join(root, 'scripts/chromium-real-sites.mjs'), 'utf8');
    const workflow = readFileSync(join(root, '.github/workflows/real-sites.yml'), 'utf8');
    const release = readFileSync(join(root, '.github/workflows/daily-prerelease.yml'), 'utf8');
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    assert.match(probe, /const missingRequired = required\.filter/);
    for (const scenario of ['Downloaded real audio', 'Downloaded real video',
        'Concurrent decoded MP3 and MP4', 'Real MP4 same-element playlist transition']) {
        assert.ok(probe.includes(scenario), scenario + ' must be a required scenario');
    }
    assert.match(probe, /missingRequired\.length\) \{/);
    assert.match(probe, /GITHUB_STEP_SUMMARY/);
    assert.match(probe, /Number\.isFinite\(meter\?\.peakDb\)/);
    for (const name of ['manifest.json', 'popup.html', 'popup.css',
        'options.html', 'options.css', 'scripts/build.ps1', 'scripts/minify.mjs']) {
        assert.equal(workflow.split("'" + name + "'").length, 3,
            name + ' must trigger both push and pull-request streaming probes');
    }
    assert.match(release, /node scripts\/chromium-functional-smoke\.mjs/);
    assert.match(release, /node scripts\/firefox-extension-smoke\.mjs/);
    assert.match(release, /Create SHA-256 checksums/);
    assert.match(ci, /cancel-in-progress:.*github\.ref/);
});


test('music normalizer peak protection never adds attenuation and recovers between sections', () => {
    const page = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');
    const content = readFileSync(join(root, 'cs.js'), 'utf8');
    const config = { mode: 'music', targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 };
    function loadController(source, endMarker) {
        const start = source.indexOf('function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {');
        const end = source.indexOf(endMarker, start);
        assert.ok(start >= 0 && end > start);
        const messages = [];
        const fakeDate = class extends Date {
            static now() { fakeDate.tick += 100; return fakeDate.tick; }
        };
        fakeDate.tick = 1000;
        const fn = runInNewContext('(' + source.slice(start, end).trim() + ')', {
            console: { debug: (...args) => messages.push(args) },
            Date: fakeDate
        });
        return { fn, messages };
    }

    for (const [source, endMarker] of [
        [page, 'function sampleProcessor(processor) {'],
        [content, 'function activeIsolatedMediaCount(pendingElement = null) {']
    ]) {
        const { fn, messages } = loadController(source, endMarker);
        const historyHighPeak = {};
        const historyLowerPeak = {};
        let highPeakGain = 0;
        let lowerPeakGain = 0;
        for (let i = 0; i < 30; i++) {
            highPeakGain = fn(highPeakGain, -8, -0.2, config, historyHighPeak, true, 'test');
            lowerPeakGain = fn(lowerPeakGain, -8, -8, config, historyLowerPeak, true, 'test');
        }
        assert.ok(highPeakGain < 0, 'loud RMS can request attenuation to meet the configured target');
        assert.ok(Math.abs(highPeakGain - lowerPeakGain) < 0.001,
            'peak headroom must not independently make a negative loudness target more negative');

        // A loud opening is followed by a quiet passage. Once the RMS target permits
        // unity gain, old attenuation should recover quickly; positive boost stays slow.
        let gain = highPeakGain;
        for (let i = 0; i < 35; i++) gain = fn(gain, -25, -15, config, historyHighPeak, true, 'test');
        assert.ok(gain > -1, 'quiet section should recover previous attenuation toward unity promptly');
        assert.ok(messages.some(args => args[0] === '[Volume Control][Normalizer]'),
            'debug mode should emit gain diagnostics');
        const diagnostic = messages.find(args => args[0] === '[Volume Control][Normalizer]')[1];
        assert.ok('inputRmsDb' in diagnostic);
        assert.ok('inputPeakDb' in diagnostic);
        assert.ok('peakEnvelopeDb' in diagnostic);
        assert.ok('desiredGainDb' in diagnostic);
        assert.ok('appliedGainDb' in diagnostic);
    }
});

test('Tampermonkey drag implementation, published copies, and update revision stay synchronized', () => {
    const template = readFileSync(join(root, 'tampermonkey/userscript-template.js'), 'utf8');
    const userscript = readFileSync(join(root, 'tampermonkey/volume-control.user.js'), 'utf8');
    const websiteCopy = readFileSync(join(root, 'website/public/tampermonkey/volume-control.user.js'), 'utf8');
    const builder = readFileSync(join(root, 'scripts/build-userscript.mjs'), 'utf8');
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    const engine = readFileSync(join(root, 'page-audio-hook.js'), 'utf8');

    const dragSection = source => {
        const start = source.indexOf('// ---- drag (button)');
        const end = source.indexOf('// restore position', start);
        assert.ok(start >= 0 && end > start, 'drag section must have stable boundaries');
        return source.slice(start, end);
    };

    assert.equal(dragSection(userscript), dragSection(template),
        'generated userscript must contain the canonical template drag implementation');
    assert.equal(websiteCopy, userscript,
        'the GitHub Pages download must exactly match the canonical userscript');

    const moveStart = userscript.indexOf("window.addEventListener('pointermove'");
    const moveEnd = userscript.indexOf("window.addEventListener('pointerup'", moveStart);
    assert.ok(moveStart >= 0 && moveEnd > moveStart);
    assert.doesNotMatch(userscript.slice(moveStart, moveEnd), /store\.set\(/,
        'drag movement must not perform persistent storage writes');
    assert.match(userscript, /store\.set\('vc-btn-pos', \{ right: completed\.right, bottom: completed\.bottom \}\)/,
        'final drag position must be persisted once at drag completion');
    assert.match(userscript, /\.vc-tm-dragging \.vc-tm-btn[^']*transition:none;transform:none;/,
        'hover scaling must be disabled while dragging');

    const revisionMatch = builder.match(/const USERSCRIPT_REVISION = (\d+);/);
    assert.ok(revisionMatch, 'builder must declare the userscript-only update revision');
    const publishedVersion = userscript.match(/^\/\/ @version\s+(.+)$/m)?.[1];
    const generatedVersion = manifest.version + '.' + revisionMatch[1];
    assert.ok(publishedVersion, 'published userscript must declare an update version');
    const versionParts = value => String(value).split('.').map(part => Number.parseInt(part, 10));
    const publishedParts = versionParts(publishedVersion);
    const generatedParts = versionParts(generatedVersion);
    let versionOrder = 0;
    for (let i = 0; i < Math.max(publishedParts.length, generatedParts.length); i++) {
        const publishedPart = publishedParts[i] || 0;
        const generatedPart = generatedParts[i] || 0;
        if (publishedPart !== generatedPart) {
            versionOrder = publishedPart > generatedPart ? 1 : -1;
            break;
        }
    }
    assert.ok(versionOrder >= 0,
        `canonical userscript version (${publishedVersion}) must not be older than the template-generated version (${generatedVersion})`);
    const embeddedEngineMatch = userscript.match(/var ENGINE_SOURCE = (\[(?:\\.|[^\\])*?\])\.join\("\\n"\);/);
    assert.ok(embeddedEngineMatch, 'generated userscript must contain a serialized audio engine');
    const embeddedEngine = eval(embeddedEngineMatch[1]).join("\n");
    // Windows checkouts may convert repository LF files to CRLF while the
    // generated JSON string retains the builder's original line endings.
    // Compare source content with checkout-only newline conversion removed.
    assert.equal(embeddedEngine.replace(/\r\n/g, "\n"), engine.replace(/\r\n/g, "\n"),
        'userscript must embed the exact current page-audio-hook engine');
});

test('invalid dB text is rejected and reformatted from the displayed volume on change', () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('volumeText.addEventListener("change", () => {');
    const end = popup.indexOf('// Suppress the global keydown-to-slider-focus', start);
    assert.ok(start >= 0 && end > start);
    const handlerSource = popup.slice(start, end);
    assert.match(handlerSource, /setDisplayedVolume\(fallbackDb\)/);
    const handlers = {};
    const volumeText = {
        value: '3.5',
        addEventListener(type, fn) { handlers[type] = fn; }
    };
    const volumeSlider = { value: '-7' };
    const context = {
        tab: { id: 1 },
        volumeText,
        volumeSlider,
        cached: { requestedDb: null },
        parseDbText: value => /^[+-]?\d+$/.test(String(value).trim()) ? Number(value) : null,
        volumeEditGeneration: 0,
        cancelPendingVolumeCommit: () => {},
        textCommitTimer: null,
        clearTimeout: () => {},
        setVolume: value => {
            context.committed = value;
            context.setDisplayedVolume(value);
        },
        setDisplayedVolume: value => {
            context.displayed = value;
            volumeText.value = (value >= 0 ? '+' : '') + value;
        }
    };
    runInNewContext(handlerSource, context);
    handlers.change();
    assert.equal(context.committed, undefined, 'invalid text must not be committed');
    assert.equal(context.displayed, -7);
    assert.equal(volumeText.value, '-7');

    volumeText.value = '12';
    context.displayed = null;
    handlers.change();
    assert.equal(context.committed, 12);
    assert.equal(context.displayed, 12);

    volumeSlider.value = 'not-a-number';
    volumeText.value = 'garbage';
    context.cached.requestedDb = -4;
    context.committed = undefined;
    context.displayed = null;
    handlers.change();
    assert.equal(context.committed, undefined);
    assert.equal(context.displayed, -4, 'missing slider value falls back to cached requested dB');
});

test('popup checkExclusion falls back to storage unless the content script reports active', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const helperStart = popup.indexOf('async function checkExclusionFromStorage(tab) {');
    const handleStart = popup.indexOf('function handleTabs(tabs) {', helperStart);
    const end = popup.indexOf('async function updateEnableSwitch(tab) {', handleStart);
    assert.ok(helperStart >= 0 && handleStart > helperStart && end > handleStart);

    const errors = [];
    let liveUrl = null;
    let storageData = { whitelistMode: false, fqdns: ['example.com'] };
    const helperContext = {
        extractRootDomain: url => { try { return new URL(url).hostname; } catch (e) { return null; } },
        showError: error => { errors.push(error); },
        storageGet: async () => storageData,
        currentTabUrl: async () => liveUrl,
        isUrlRememberedByEntry: (url, entry) => url.includes(entry),
        getSiteSettingsKey: () => null,
        exclusionOverlayDetail: (data, url) => (data.fqdns || []).some(entry => url.includes(entry))
            ? 'This page is blocked by example.com'
            : null
    };
    runInNewContext(popup.slice(helperStart, handleStart) + '\nthis.checkExclusion = checkExclusionFromStorage;', helperContext);
    await helperContext.checkExclusion({ url: 'https://example.com/page' });
    assert.equal(errors.length, 1);
    assert.deepEqual({ ...errors[0] }, { type: 'exclusion', detail: 'This page is blocked by example.com' });
    storageData = { whitelistMode: false, fqdns: [] };
    await helperContext.checkExclusion({ url: 'https://example.com/page' });
    assert.equal(errors.length, 1, 'allowed page must not show an exclusion');

    liveUrl = 'https://example.com/new';
    storageData = { whitelistMode: false, fqdns: ['example.com/new'] };
    await helperContext.checkExclusion({ url: 'https://example.com/old' });
    assert.equal(errors.length, 2, 'fallback verdict must use the live URL after SPA navigation');
    assert.match(errors.at(-1).detail, /example\.com/);
    storageData = { whitelistMode: false, fqdns: ['example.com/old'] };
    await helperContext.checkExclusion({ url: 'https://example.com/old' });
    assert.equal(errors.length, 2, 'stale tab snapshot must not override an allowed live URL');

    helperContext.storageGet = async () => { throw new Error('storage unavailable'); };
    await helperContext.checkExclusion({ url: 'https://example.com/page' });
    assert.equal(errors.length, 3, 'storage failure must fail closed with the exclusion overlay');

    let fallbackCalls = 0;
    let messageOutcome = { value: { status: 'active' } };
    const tabContext = {
        document: { querySelector: () => null },
        showError: () => {},
        isRestrictedUrl: () => false,
        updateEnableSwitch: () => {},
        initializeControls: () => {},
        tabsSendMessage: async () => {
            if (messageOutcome.reject) throw messageOutcome.reject;
            return messageOutcome.value;
        },
        TOP_FRAME_OPTIONS: { frameId: 0 },
        checkExclusionFromStorage: async () => { fallbackCalls++; }
    };
    runInNewContext(popup.slice(handleStart, end) + '\nthis.handleTabs = handleTabs;', tabContext);
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    for (const outcome of [
        { value: { status: 'active' } },
        { value: undefined },
        { value: { status: 'excluded' } },
        { reject: new Error('Receiving end does not exist') }
    ]) {
        messageOutcome = outcome;
        fallbackCalls = 0;
        tabContext.handleTabs([{ id: 7, url: 'https://example.com/' }]);
        await flush();
        await flush();
        const expected = outcome.value && outcome.value.status === 'active' ? 0 : 1;
        assert.equal(fallbackCalls, expected, `unexpected fallback count for ${JSON.stringify(outcome)}`);
    }
});

test('Active switch verdict uses the live URL and resolves URL/domain again at click time', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function updateEnableSwitch(tab) {');
    const end = popup.indexOf('function setDisplayedVolume(dB) {', start);
    assert.ok(start >= 0 && end > start);
    let liveUrl = 'https://example.com/new';
    const checkbox = { checked: true, onchange: null };
    const label = { style: { display: '' }, title: '' };
    const errors = [];
    const mutations = [];
    const reloads = [];
    let closed = 0;
    const context = {
        document: {
            getElementById: id => id === 'enable-checkbox' ? checkbox : null,
            querySelector: selector => selector === 'label[for="enable-checkbox"]' ? label : null
        },
        currentTabUrl: async () => liveUrl,
        extractRootDomain: url => { try { return new URL(url).hostname; } catch (e) { return null; } },
        storageGet: async () => ({ whitelistMode: false, fqdns: ['example.com/new'], whitelist: [], siteSettings: {} }),
        isUrlRememberedByEntry: (url, entry) => url.includes(entry),
        getSiteSettingsKey: () => null,
        isUrlBlockedByEntries: (url, entries) => entries.some(entry => url.includes(entry)),
        exclusionOverlayDetail: (data, url) => (data.fqdns || []).some(entry => url.includes(entry))
            ? 'blocked by ' + data.fqdns[0]
            : null,
        showError: error => { errors.push(error); },
        handleError: error => { errors.push({ handled: error }); },
        mutateAccessLists: async mutation => { mutations.push(mutation); return { ok: true }; },
        tabsReload: async id => { reloads.push(id); },
        window: { close: () => { closed++; } }
    };
    runInNewContext(popup.slice(start, end) + '\nthis.updateEnableSwitch = updateEnableSwitch;', context);
    await context.updateEnableSwitch({ id: 9, url: 'https://example.com/old' });
    assert.equal(checkbox.checked, false, 'blocked verdict must follow the live URL, not the popup snapshot');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].detail, 'blocked by example.com/new');
    assert.match(label.title, /blocklist/);

    liveUrl = 'https://other.test/route';
    checkbox.checked = true;
    checkbox.onchange({ target: { checked: true } });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(mutations.length, 1);
    assert.deepEqual({ ...mutations[0] }, {
        type: 'setSiteActive',
        url: 'https://other.test/route',
        entry: 'other.test',
        active: true
    });
    assert.deepEqual(Array.from(reloads), [9]);
    assert.equal(closed, 1);
});

test('Remember click applies to the live URL after SPA navigation and updates the save guard', async () => {
    const popup = readFileSync(join(root, 'popup.js'), 'utf8');
    const start = popup.indexOf('async function toggleRemember(tab) {');
    const end = popup.indexOf('function showError(error) {', start);
    assert.ok(start >= 0 && end > start);
    const oldUrl = 'https://example.com/watch?track=old';
    const newUrl = 'https://example.com/watch?track=new';
    const checkbox = { checked: true };
    const saved = [];
    const removed = [];
    let liveUrl = newUrl;
    const context = {
        rememberRequestGeneration: 0,
        rememberDeliveryChain: Promise.resolve(),
        siteSettingsSaveChain: Promise.resolve(),
        cached: { rememberUrl: oldUrl },
        document: { getElementById: () => checkbox },
        currentTabUrl: async () => liveUrl,
        normalizeSiteSettingsEntryInput: url => new URL(url).hostname + new URL(url).pathname,
        saveSiteSettings: async () => { saved.push(context.cached.rememberUrl); },
        mutateSiteSettings: async mutation => { removed.push(mutation); },
        handleError: error => { throw error; }
    };
    const toggle = runInNewContext('(' + popup.slice(start, end).trim() + ')', context);
    await toggle({ id: 4 });
    assert.deepEqual(saved, [newUrl], 'Remember-on must save the live URL and update cached.rememberUrl first');
    assert.equal(context.cached.rememberUrl, newUrl);

    checkbox.checked = false;
    const laterUrl = 'https://example.com/watch?track=later';
    liveUrl = laterUrl;
    await toggle({ id: 4 });
    assert.deepEqual(removed.map(item => ({ ...item })), [{ type: 'removeForUrl', url: laterUrl }]);
    assert.equal(context.cached.rememberUrl, laterUrl);
});

test('options shortcut keys handle a literal plus and reset requires confirmation', async () => {
    const source = readFileSync(join(root, 'options.js'), 'utf8');
    assert.match(source, /function splitShortcutKeys\(shortcut\)/);
    assert.match(source, /splitShortcutKeys\(cmd\.shortcut\)/);
    const splitStart = source.indexOf('function splitShortcutKeys(shortcut) {');
    const splitEnd = source.indexOf('// Render the list of keyboard shortcuts', splitStart);
    assert.ok(splitStart >= 0 && splitEnd > splitStart);
    const split = runInNewContext('(' + source.slice(splitStart, splitEnd).trim() + ')', {});
    assert.deepEqual(Array.from(split('Alt+Shift+Up')), ['Alt', 'Shift', 'Up']);
    assert.deepEqual(Array.from(split('Ctrl++')), ['Ctrl', '+']);
    assert.deepEqual(Array.from(split('Ctrl+Shift++')), ['Ctrl', 'Shift', '+']);
    assert.deepEqual(Array.from(split('+')), ['+']);
    assert.deepEqual(Array.from(split('')), []);

    const resetStart = source.indexOf('async function restoreShortcutDefaults() {');
    const resetEnd = source.indexOf('async function initOptions() {', resetStart);
    assert.ok(resetStart >= 0 && resetEnd > resetStart);
    const resetCalls = [];
    let renderCalls = 0;
    let confirmResult = false;
    const button = { disabled: false, textContent: '' };
    const context = {
        isFirefoxBrowser: () => true,
        browserApi: {
            commands: {
                getAll: () => [{ name: 'volume-up' }, { name: 'toggle-mute' }],
                reset: name => { resetCalls.push(name); }
            }
        },
        callApi: (method, args) => Promise.resolve(method(...args)),
        window: { confirm: () => confirmResult },
        document: { getElementById: id => id === 'restoreShortcutDefaults' ? button : null },
        renderShortcuts: async () => { renderCalls++; },
        alert: message => { context.alerted = message; }
    };
    const restore = runInNewContext('(' + source.slice(resetStart, resetEnd).trim() + ')', context);
    await restore();
    assert.deepEqual(resetCalls, [], 'cancelled confirmation must not reset shortcuts');
    assert.equal(renderCalls, 0);
    assert.equal(button.disabled, false);

    confirmResult = true;
    await restore();
    assert.deepEqual(resetCalls, ['volume-up', 'toggle-mute']);
    assert.equal(renderCalls, 1);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Restore Default Shortcuts');
});
