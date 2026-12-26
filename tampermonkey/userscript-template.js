// ==UserScript==
// @name         Volume Control — Per-Site Volume Booster
// @namespace    https://github.com/Chaython/volumecontrol
// @version      __VERSION__
// @description  Real per-site volume control from the Volume Control browser extension: ±32 dB boost, music/adaptive normalizer, mono down-mix and a safety limiter — running the extension's actual page-audio-hook engine on any site.
// @author       Chaython
// @license      ISC
// @match        http://*/*
// @match        https://*/*
// @run-at       document-start
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_addElement
// @grant        unsafeWindow
// @sandbox      JavaScript
// @icon         https://chaython.github.io/volumecontrol/vc/ico.svg
// @homepageURL  https://chaython.github.io/volumecontrol/
// @supportURL   https://github.com/Chaython/volumecontrol/issues
// @downloadURL  https://chaython.github.io/volumecontrol/tampermonkey/volume-control.user.js
// @updateURL    https://chaython.github.io/volumecontrol/tampermonkey/volume-control.user.js
// ==/UserScript==

/*
 * Tampermonkey edition of Volume Control (https://github.com/Chaython/volumecontrol)
 *
 * This is NOT a re-implementation. The audio engine below is the extension's
 * real page-audio-hook.js (MAIN-world content script), embedded verbatim and
 * injected into the page exactly the way the extension injects it. This
 * userscript replaces only the surrounding machinery:
 *
 *   extension content script (cs.js)  →  this controller (bridge + settings)
 *   chrome.storage per-site settings   →  GM storage keyed by hostname
 *   browser-action popup               →  floating popup (same popup.css)
 *   toolbar badge                      →  badge on the floating button
 *   browser commands (hotkeys)         →  Alt+Shift+… page keybindings
 *
 * Bridge protocol (window.postMessage, token-guarded, v3) is identical to the
 * extension's: setState / heartbeat / requestState / meterUpdate /
 * pageRestrictionChanged / locationChanged.
 *
 * Canonical home: tampermonkey/ at the repository root. Rebuilt by
 * `node scripts/build-userscript.mjs` (also runs in CI on every engine
 * change and on every release), served from the website at
 * /tampermonkey/volume-control.user.js and attached to GitHub releases.
 */

(function () {
    'use strict';

    // ============================================================= constants
    // (mirror shared.js / manifest.json)
    var MIN_DB = -32;
    var MAX_DB = 32;
    var BRIDGE_VERSION = 3;
    var BRIDGE_SOURCE = 'volume-control-extension';
    var BRIDGE_TARGET = 'volume-control-page-audio';
    var HEARTBEAT_MS = 3000;          // cs.js PAGE_BRIDGE_HEARTBEAT_MS

    // cs.js BOOST_LIMIT_NOTES (verbatim) — the popup's boost-limit verdict
    // layer. 'fallback' is shared.js BOOST_LIMIT_NOTE, used for unknown
    // reasons (and by the mono/normalizer unavailability texts).
    var BOOST_LIMIT_NOTES = {
        'cross-origin': 'Limited by cross-origin media. Browser security only allows fallback volume control here, so you can lower volume but boosting and mono may be unavailable.',
        'restricted': 'Limited by DRM-protected or otherwise restricted media. Browser security only allows fallback volume control here, so you can lower volume but boosting and mono may be unavailable.',
        'route-failed': 'WebAudio routing failed or is unavailable. Native media may allow attenuation, but boosting and mono are unavailable; an already-captured element with a closed audio context may stay silent until reload.',
        'native-route': 'Force native fallback is selected. Native HTML media volume can attenuate or mute, but boosting, mono, and Normalize require WebAudio.',
        'fallback': 'Boosting, mono, and normalization may be unavailable on this media because the browser only allows fallback volume control. You can still lower volume.'
    };

    var IS_TOP_FRAME = (function () {
        try { return window.self === window.top; } catch (e) { return false; }
    })();

    // The real page-audio-hook.js, embedded verbatim by the build script.
    var ENGINE_SOURCE = "__ENGINE_SOURCE__";
    // The extension's popup.css — the .vc-popup-scoped port (the real popup.css
    // targets html/body, which cannot match inside the shadow root below).
    var POPUP_CSS = "__POPUP_CSS__";

    // ============================================================= storage
    // GM storage (global, shared across sites) with a localStorage fallback so
    // the script also runs under Violentmonkey/Greasemonkey or bare <script>.
    var store = {
        get: function (key, fallback) {
            try {
                if (typeof GM_getValue === 'function') {
                    var v = GM_getValue(key);
                    return v === undefined ? fallback : v;
                }
                var raw = localStorage.getItem('vc-tm:' + key);
                return raw === null ? fallback : JSON.parse(raw);
            } catch (e) { return fallback; }
        },
        set: function (key, value) {
            try {
                if (typeof GM_setValue === 'function') { GM_setValue(key, value); return true; }
                localStorage.setItem('vc-tm:' + key, JSON.stringify(value));
                return true;
            } catch (e) { /* storage full / blocked */ return false; }
        },
        del: function (key) {
            try {
                if (typeof GM_deleteValue === 'function') { GM_deleteValue(key); return; }
                localStorage.removeItem('vc-tm:' + key);
            } catch (e) { /* ignore */ }
        }
    };

    // ============================================================= helpers
    function normalizeDb(value) {
        var n = Number(value);
        if (!Number.isFinite(n)) return 0;
        return Math.max(MIN_DB, Math.min(MAX_DB, Math.round(n)));
    }
    function formatMeterDb(value) {
        var n = Number(value);
        if (!Number.isFinite(n) || n <= -90) return '\u2212\u221E dBFS';
        return n.toFixed(1) + ' dBFS';
    }
    function makeToken() {
        var s = '';
        try {
            if (unsafeWindow.crypto && unsafeWindow.crypto.getRandomValues) {
                var a = new Uint8Array(16);
                unsafeWindow.crypto.getRandomValues(a);
                for (var i = 0; i < a.length; i++) s += a[i].toString(16).padStart(2, '0');
                return s;
            }
        } catch (e) { /* fall through */ }
        for (var j = 0; j < 32; j++) s += Math.floor(Math.random() * 16).toString(16);
        return s;
    }

    // YouTube enforces Trusted Types for HTML injection sinks. The two markup
    // strings used by the floating UI are static, developer-owned constants;
    // never pass page or user-controlled data through this policy. A unique
    // name avoids collisions if a page loads more than one copy of the script.
    var trustedHTMLPolicy = null;
    var trustedHTMLPolicyAttempted = false;
    var trustedHTMLPolicyName = 'volume-control-' + makeToken();
    function trustedHTML(html) {
        var tt = null;
        try { tt = window.trustedTypes; } catch (e) { /* unsupported/blocked */ }
        if (!tt || typeof tt.createPolicy !== 'function') return html;
        if (!trustedHTMLPolicyAttempted) {
            trustedHTMLPolicyAttempted = true;
            try {
                trustedHTMLPolicy = tt.createPolicy(trustedHTMLPolicyName, {
                    createHTML: function (value) { return value; }
                });
            } catch (e) {
                // If policy creation is disallowed, returning the string below
                // preserves the browser's normal default-policy/CSP behavior.
            }
        }
        return trustedHTMLPolicy ? trustedHTMLPolicy.createHTML(html) : html;
    }

    // ============================================================= settings
    // Same per-site shape the extension persists (volume/mono/mute/normalize),
    // plus the site's "Active" (exclusion) flag and the global normalizer
    // configuration (options-page defaults).
    var DEFAULT_NORMALIZER_CONFIG = { mode: 'music', targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600, experimentalTruePeak: false };

    function hostname() { return location.hostname || location.host || 'localhost'; }
    var HOST = hostname();
    var PAGE_URL = location.href;
    // Remembered profiles live under vc-site:<key> where <key> can be a bare
    // domain, a path ("example.com/videos") or — for manually created or
    // renamed profiles — a query ("youtube.com/watch?v=abc"). Legacy
    // host-only vc-site:<host> keys keep working: the ranked matcher treats
    // them as domain-only entries (canonicalized).
    var SITE_PREFIX = 'vc-site:';
    // The per-site Normalize preference is persisted SEPARATELY from
    // Remembered Audio (extension siteNormalizerSettings — README: "does not
    // require Remember"), with its own global default.
    var NORMALIZER_PREFIX = 'vc-normalizer:';
    var NORMALIZER_DEFAULT_KEY = 'vc-normalizer-default';
    var EXCLUDED_KEY = 'vc-excluded:' + HOST;

    // ---- site access lists (options.html "Blocked Sites"/"Allowed Sites") --
    var LISTS_KEY = 'vc-lists';
    // Public suffixes that must never become a bare, "www.X"-canonicalized,
    // or wildcard entry on their own: "www.github.io" canonicalizes to
    // "github.io", and a bare "github.io" entry would then silently match
    // EVERY site hosted under the suffix. MULTI-LABEL ONLY — single-label
    // hosts like "dev" or "app" are legitimate intranet hostnames and stay
    // blockable.
    var MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
        'ac.uk', 'co.in', 'co.jp', 'co.kr', 'co.nz', 'co.uk', 'co.za',
        'com.au', 'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.sg',
        'com.tr', 'com.tw', 'edu.au', 'gov.au', 'gov.uk', 'net.au',
        'net.uk', 'org.au', 'org.uk',
        'github.io', 'gitlab.io', 'bitbucket.io', 'sourceforge.io',
        'pages.dev', 'vercel.app', 'netlify.app', 'web.app',
        'workers.dev', 'herokuapp.com', 'firebaseapp.com', 'appspot.com',
        'azurewebsites.net', 'azurestaticapps.net', 'cloudfront.net',
        'glitch.me', 'repl.co'
    ]);
    function loadLists() {
        var raw = store.get(LISTS_KEY, null);
        var merged = { blocklist: [], whitelist: [], whitelistMode: false };
        if (raw && typeof raw === 'object') {
            if (Array.isArray(raw.blocklist)) merged.blocklist = raw.blocklist.map(String);
            if (Array.isArray(raw.whitelist)) merged.whitelist = raw.whitelist.map(String);
            merged.whitelistMode = !!raw.whitelistMode;
        }
        return merged;
    }
    var lists = loadLists();
    function persistLists() {
        try { return store.set(LISTS_KEY, lists) !== false; } catch (e) { return false; }
    }

    // shared.js canonicalizeHostname(): lowercased, trailing dot and a
    // leading "www." stripped except when it is the only label before a
    // public suffix (for example www.tv). Entries AND the current host are compared
    // through it, so "www.youtube.com" and "youtube.com" are one site —
    // the Active toggle and the Add-site input therefore write the same
    // entry for the same site (extension parity).
    function canonicalHost(host) {
        var h = String(host == null ? '' : host).trim().toLowerCase();
        if (!h) return '';
        h = h.replace(/\.$/, '');
        if (h.indexOf('www.') === 0 && h.slice(4).indexOf('.') !== -1) h = h.slice(4);
        return h;
    }
    var CANON_HOST = canonicalHost(HOST);
    function hostMatchesSaved(currentHost, currentPort, savedHost, savedPort) {
        if (savedPort && currentPort !== savedPort) return false;
        if (savedHost.indexOf('*.') === 0) {
            var suffix = savedHost.slice(2);
            if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix)) return false;
            return currentHost !== suffix && currentHost.endsWith('.' + suffix);
        }
        if (MULTI_LABEL_PUBLIC_SUFFIXES.has(savedHost)) return false;
        return currentHost === savedHost || currentHost.endsWith('.' + savedHost);
    }
    function isPublicSuffixDomain(value) {
        var parsed = parseSiteLikeInput(value);
        if (!parsed || parsed.file) return false;
        var host = parsed.domain.indexOf('*.') === 0 ? parsed.domain.slice(2) : parsed.domain;
        return MULTI_LABEL_PUBLIC_SUFFIXES.has(host);
    }

    // shared.js splitBlocklistEntry(): "domain[/path][?query]" → parts, the
    // domain canonicalized. Paths are NOT informational (extension issue
    // #69): "twitch.tv/*/clip/*" must scope the entry to clip pages, never
    // the whole site.
    function splitEntry(entry) {
        var v = String(entry == null ? '' : entry).trim().toLowerCase();
        if (!v) return null;
        v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');   // scheme, if stored raw
        v = v.replace(/^[^/@]+@/, '');                   // credentials
        var query = '';
        var qi = v.indexOf('?');
        if (qi !== -1) { query = v.slice(qi + 1); v = v.slice(0, qi); }
        var si = v.indexOf('/');
        var domainPart = si === -1 ? v : v.slice(0, si);
        var parsedDomain = null;
        try { parsedDomain = new URL('http://' + domainPart); } catch (e) { parsedDomain = null; }
        var domain = canonicalHost(parsedDomain ? parsedDomain.hostname : domainPart);
        var port = parsedDomain ? parsedDomain.port : '';
        var path = si === -1 ? '' : v.slice(si);
        while (path.length > 1 && path.charAt(path.length - 1) === '/') path = path.slice(0, -1);
        if (path === '/') path = '';
        if (!domain) return null;
        return { domain: domain, port: port, path: path, query: query };
    }
    // Iterative greedy glob match — O(pattern * text) worst case, no
    // exponential backtracking. Replaces the regex compiler: a page
    // controls its own URL depth (an SPA can pushState hundreds of path
    // segments), and multi-wildcard entries compiled to ".*"-joined
    // regexes stalled the main thread for seconds on long paths.
    // `*` matches any run, INCLUDING "/", preserving the spanning
    // semantics; the caller applies the trailing-"/*" includes-base rule.
    function globMatches(pattern, text) {
        var p = 0, t = 0, starP = -1, starT = 0;
        while (t < text.length) {
            if (p < pattern.length && pattern.charAt(p) === '*') {
                starP = p; starT = t; p++;
                continue;
            }
            if (p < pattern.length && pattern.charAt(p) === text.charAt(t)) {
                p++; t++;
                continue;
            }
            if (starP === -1) return false;
            starT++; t = starT; p = starP + 1;
        }
        while (p < pattern.length && pattern.charAt(p) === '*') p++;
        return p === pattern.length;
    }
    function pathGlobMatches(pattern, path) {
        // A trailing "/*" matches the base path itself plus all descendants.
        if (pattern.slice(-2) === '/*' && globMatches(pattern.slice(0, -2), path)) return true;
        return globMatches(pattern, path);
    }
    // shared.js isUrlBlockedByEntry() + saved-entry query semantics: a bare
    // domain matches the host and its subdomains; a path scopes the entry
    // ("*" spans path segments; a trailing "/*" also matches its base path);
    // a query, when saved, must match exactly or via wildcards.
    function entryMatchesUrl(entry, url) {
        var parts = splitEntry(entry);
        if (!parts) return false;
        var parsed = null;
        try { parsed = new URL(String(url)); } catch (e) { parsed = null; }
        if (!parsed) return false;
        var host = canonicalHost(parsed.hostname);
        if (!hostMatchesSaved(host, parsed.port, parts.domain, parts.port)) return false;
        var path = parsed.pathname || '/';
        if (parts.path) {
            try {
                if (parts.path.indexOf('*') !== -1) {
                    if (!pathGlobMatches(parts.path, path)) {
                        // Current Twitch clip pages use /clip/<id>; this also
                        // preserves the intent of the legacy channel/clip pattern.
                        if (!(parts.domain === 'twitch.tv' && parts.path === '/*/clip/*' &&
                            /^\/clip\/[^/]+$/.test(path))) return false;
                    }
                } else if (path !== parts.path && !path.startsWith(parts.path + '/')) {
                    return false;
                }
            } catch (e) { return false; }
        }
        if (parts.query) {
            var q = parsed.search ? parsed.search.slice(1) : '';
            try {
                if (parts.query.indexOf('*') !== -1) {
                    if (!globMatches(parts.query, q)) return false;
                } else if (q !== parts.query) return false;
            } catch (e) { return false; }
        }
        return true;
    }
    function entriesMatchingUrl(list, url) {
        var out = [];
        for (var i = 0; i < list.length; i++) {
            if (entryMatchesUrl(list[i], url)) out.push(list[i]);
        }
        return out;
    }
    function listsBlockUrl(ls, url) {
        if (ls.whitelistMode) {
            // whitelist mode: only LISTED sites run (a path-scoped entry
            // allows exactly those paths, like the extension's allow list)
            return entriesMatchingUrl(ls.whitelist, url).length === 0;
        }
        return entriesMatchingUrl(ls.blocklist, url).length > 0;
    }
    function siteBlockedByLists() { return listsBlockUrl(lists, PAGE_URL); }
    // ---- remembered-profile keys (shared.js ranked settings matching) ----
    // Remembered profiles — and, since 7.1.6, the per-site Normalize
    // preference — are keyed by ENTRY, not just host:
    //   "youtube.com"               whole site (legacy vc-site:<host> keys
    //                               have this shape; the matcher canonicalizes)
    //   "youtube.com/music"         path + descendants
    //   "youtube.com/watch?v=abc"   exact query (manually created/renamed)
    //   "youtube.com/watch?v=*"     query wildcard
    // Loading picks the best-ranked match (shared.js getSiteSettingsKey);
    // saving updates the best-matching entry or creates a path key
    // (background.js mergeForUrl). Ported from shared.js:176-231, 233-318,
    // 428-484.
    function parseSiteLikeInput(value) {
        // shared.js parseSiteLikeInput
        var raw = String(value == null ? '' : value).trim();
        if (!raw) return null;
        if (/^(?:local file|file)$/i.test(raw) || /^file:/i.test(raw)) {
            return { file: true, domain: 'file', path: '', query: '' };
        }
        var candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw;
        var parsed = null;
        try { parsed = new URL(candidate); } catch (e) { parsed = null; }
        if (!parsed || !parsed.hostname) return null;
        var path = parsed.pathname || '';
        while (path.length > 1 && path.charAt(path.length - 1) === '/') path = path.slice(0, -1);
        if (path === '/') path = '';
        return {
            file: false,
            domain: canonicalHost(parsed.hostname),
            port: parsed.port,
            path: path,
            query: parsed.search ? parsed.search.slice(1) : ''
        };
    }
    function normalizeSiteEntryInput(value, includeQuery) {
        // shared.js normalizeSiteSettingsEntryInput: query preservation is
        // opt-in (manual profile input); the popup's Remember/save path
        // drops it.
        var parsed = parseSiteLikeInput(value);
        if (!parsed) return '';
        if (parsed.file) return 'file';
        return parsed.domain + (parsed.port ? ':' + parsed.port : '') + parsed.path +
            (includeQuery && parsed.query ? '?' + parsed.query : '');
    }
    function splitSiteEntry(entry) {
        // shared.js splitSiteSettingsEntry
        var normalized = normalizeSiteEntryInput(entry, true);
        if (!normalized) return null;
        if (normalized === 'file') return { file: true, domain: 'file', path: '', query: '' };
        var qi = normalized.indexOf('?');
        var withoutQuery = qi === -1 ? normalized : normalized.slice(0, qi);
        var query = qi === -1 ? '' : normalized.slice(qi + 1);
        var si = withoutQuery.indexOf('/');
        return {
            file: false,
            domain: si === -1 ? withoutQuery : withoutQuery.slice(0, si),
            path: si === -1 ? '' : withoutQuery.slice(si),
            query: query
        };
    }
    function isUrlRememberedByEntry(url, savedEntry) {
        // shared.js isUrlRememberedByEntry: bare domain matches the host and
        // its subdomains; a path scopes the entry ("*" per segment, plain
        // paths cover descendants); a SAVED query must match exactly or via
        // wildcards — default profiles ignore the query entirely.
        var saved = splitSiteEntry(savedEntry);
        if (!saved) return false;
        var rawUrl = String(url == null ? '' : url).trim();
        if (!rawUrl) return false;
        if (saved.file) return /^file:/i.test(rawUrl) || /^(?:local file|file)$/i.test(rawUrl);
        var current = null;
        try {
            if (/^[a-z][a-z0-9+.-]*:[/]{2}/i.test(rawUrl)) {
                var parsed = new URL(rawUrl);
                if (!/^https?:$/.test(parsed.protocol)) return false;
                current = {
                    domain: canonicalHost(parsed.hostname),
                    port: parsed.port,
                    path: parsed.pathname || '/',
                    query: parsed.search ? parsed.search.slice(1) : ''
                };
            }
        } catch (e) { current = null; }
        if (!current) {
            var normalizedCurrent = normalizeSiteEntryInput(rawUrl, true);
            if (!normalizedCurrent || normalizedCurrent === 'file') return false;
            var split = splitSiteEntry(normalizedCurrent);
            if (!split) return false;
            var currentHost = parseSiteLikeInput(split.domain);
            if (!currentHost || currentHost.file) return false;
            current = {
                domain: currentHost.domain,
                port: currentHost.port,
                path: split.path || '/',
                query: split.query || ''
            };
        }
        var savedHost = parseSiteLikeInput(saved.domain);
        if (!savedHost || savedHost.file ||
            !hostMatchesSaved(current.domain, current.port, savedHost.domain, savedHost.port)) return false;
        if (saved.path) {
            try {
                if (saved.path.indexOf('*') !== -1) {
                    if (!pathGlobMatches(saved.path, current.path)) return false;
                } else if (current.path !== saved.path && !current.path.startsWith(saved.path + '/')) {
                    return false;
                }
            } catch (e) { return false; }
        }
        if (!saved.query) return true;
        try {
            if (saved.query.indexOf('*') !== -1) {
                return globMatches(saved.query, current.query || '');
            }
            return (current.query || '') === saved.query;
        } catch (e) { return false; }
    }
    function siteMatchRank(url, savedEntry) {
        // shared.js getSiteSettingsMatchRank: query beats path beats bare
        // domain, then literal length, then fewer wildcards, then deeper and
        // longer domain labels.
        var saved = splitSiteEntry(savedEntry);
        if (!saved) return [0, 0, 0, 0, 0, 0, 0];
        var current = parseSiteLikeInput(url);
        var currentDomain = current && !current.file
            ? current.domain + (current.port ? ':' + current.port : '')
            : '';
        var wildcardCount = ((saved.path || '').match(/\*/g) || []).length +
            ((saved.query || '').match(/\*/g) || []).length;
        var literalLength = (saved.path || '').replace(/\*/g, '').length +
            (saved.query || '').replace(/\*/g, '').length;
        return [
            saved.query ? 1 : 0,
            saved.path ? 1 : 0,
            currentDomain === saved.domain ? 1 : 0,
            literalLength,
            -wildcardCount,
            saved.domain.split('.').length,
            saved.domain.length
        ];
    }
    function compareSiteMatches(url, a, b) {
        // shared.js compareSiteSettingsMatches: descending by rank, ties by
        // localeCompare — matches[0] is the most specific profile.
        var ar = siteMatchRank(url, a);
        var br = siteMatchRank(url, b);
        for (var i = 0; i < ar.length; i++) {
            if (ar[i] !== br[i]) return br[i] - ar[i];
        }
        return String(a).localeCompare(String(b));
    }
    function getSiteSettingsKey(entries, url) {
        // shared.js getSiteSettingsKey: exact normalized key (query kept)
        // first, then the best-ranked remembered match.
        if (!entries || !url) return null;
        var normalizedWithQuery = normalizeSiteEntryInput(url, true);
        if (normalizedWithQuery &&
            Object.prototype.hasOwnProperty.call(entries, normalizedWithQuery) &&
            entries[normalizedWithQuery]) return normalizedWithQuery;
        var normalized = normalizeSiteEntryInput(url);
        if (normalized === 'file' && entries['Local File']) return 'Local File';
        var matches = [];
        for (var key in entries) {
            if (Object.prototype.hasOwnProperty.call(entries, key) && isUrlRememberedByEntry(url, key)) {
                matches.push(key);
            }
        }
        matches.sort(function (a, b) { return compareSiteMatches(url, a, b); });
        return matches.length ? matches[0] : null;
    }
    function gmKeys() {
        try {
            if (typeof GM_listValues === 'function') return GM_listValues().map(String);
        } catch (e) { /* fall through to the localStorage fallback */ }
        var out = [];
        try {
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (k && k.indexOf('vc-tm:') === 0) out.push(k.slice(6));
            }
        } catch (e) { /* storage blocked */ }
        return out;
    }
    function readPrefixedMap(prefix) {
        var out = {};
        gmKeys().forEach(function (k) {
            if (k.indexOf(prefix) !== 0) return;
            var v = store.get(k, null);
            if (v && typeof v === 'object') {
                Object.defineProperty(out, k.slice(prefix.length), {
                    value: v, configurable: true, enumerable: true, writable: true
                });
            }
        });
        return out;
    }
    function resolveSiteSettings(url) {
        var map = readPrefixedMap(SITE_PREFIX);
        var key = getSiteSettingsKey(map, url);
        return { key: key || '', entry: key ? map[key] : null };
    }
    function normalizerDefaultOn() {
        return !!store.get(NORMALIZER_DEFAULT_KEY, false);
    }
    function resolveNormalizerEnabled(url) {
        // cs.js:2347-2350 — per-site entry (ranked match) → global default
        var map = readPrefixedMap(NORMALIZER_PREFIX);
        var key = getSiteSettingsKey(map, url);
        if (key) return !!map[key].enabled;
        return normalizerDefaultOn();
    }
    function bestSaveKey(prefix, url) {
        // background.js mergeForUrl / popup.js setForUrl: update the
        // best-matching existing entry, else create under the page's path
        // key (query dropped — normalizeSiteSettingsEntryInput(url)).
        var map = readPrefixedMap(prefix);
        return getSiteSettingsKey(map, url) || normalizeSiteEntryInput(url);
    }

    // one-time migration: the pre-7.1.4 per-site "Active off" flag becomes a
    // blocklist entry (the extension migrated its legacy allow list likewise)
    (function migrateExcludedFlag() {
        if (store.get(EXCLUDED_KEY, false)) {
            if (!lists.blocklist.some(function (e) { return entryMatchesUrl(e, PAGE_URL); })) {
                lists.blocklist.push(CANON_HOST);
            }
            persistLists();
        }
        store.del(EXCLUDED_KEY);
    })();

    // ---- debug defaults + per-site overrides (options.html Debug section) --
    var DEBUG_DEFAULTS_KEY = 'vc-debug-defaults';
    var DEBUG_PREFIX = 'vc-debug:';
    var DEBUG_SITE_KEY = DEBUG_PREFIX + HOST;
    function normalizeDebugConfig(raw) {
        var out = { debugMode: false, forceDrmCapture: false, forceCorsCapture: false, debugRouteMode: 'auto' };
        if (raw && typeof raw === 'object') {
            out.debugMode = !!raw.debugMode;
            out.forceDrmCapture = !!raw.forceDrmCapture;
            out.forceCorsCapture = !!raw.forceCorsCapture;
            out.debugRouteMode = raw.debugRouteMode === 'webaudio' || raw.debugRouteMode === 'native'
                ? raw.debugRouteMode : 'auto';
        }
        return out;
    }
    var debugDefaults = normalizeDebugConfig(store.get(DEBUG_DEFAULTS_KEY, null));
    var siteDebug = (function () {
        var raw = store.get(DEBUG_SITE_KEY, null);
        return raw ? normalizeDebugConfig(raw) : null;   // null = no override
    })();
    function effectiveDebugConfig() {
        // options.html semantics: per-site overrides persist independently;
        // DRM/CORS force when either the global default or the site override
        // is on; the route prefers the site override, then the global default.
        return {
            debugMode: debugDefaults.debugMode || !!(siteDebug && siteDebug.debugMode),
            forceDrmCapture: debugDefaults.forceDrmCapture || !!(siteDebug && siteDebug.forceDrmCapture),
            forceCorsCapture: debugDefaults.forceCorsCapture || !!(siteDebug && siteDebug.forceCorsCapture),
            debugRouteMode: (siteDebug && siteDebug.debugRouteMode !== 'auto') ? siteDebug.debugRouteMode
                : debugDefaults.debugRouteMode
        };
    }
    function applyDebugHighlight(on) {
        // "Show Debug Highlight" — the options-page debug border around hooked
        // <video> elements (same rule as the demo site's globals.css), applied
        // at page level because the media lives outside the shadow root.
        try {
            document.documentElement.classList.toggle('vc-debug-highlight', !!on);
            if (on && !document.getElementById('vc-debug-highlight-style')) {
                var st = document.createElement('style');
                st.id = 'vc-debug-highlight-style';
                st.textContent = 'html.vc-debug-highlight video{outline:2px solid #2e7d32;outline-offset:2px;}';
                (document.head || document.documentElement).appendChild(st);
            }
        } catch (e) { /* page blocks styling */ }
    }
    applyDebugHighlight(effectiveDebugConfig().debugMode);

    // one-time normalize migration: ≤7.1.5 stored the Normalize preference
    // INSIDE the Remembered Audio entry, so it was lost whenever Remember was
    // off. Move it to the independent vc-normalizer: store (same profile
    // key, canonicalized) — the field's removal makes this run only once.
    (function migrateNormalizerPrefs() {
        var map = readPrefixedMap(SITE_PREFIX);
        var normMap = readPrefixedMap(NORMALIZER_PREFIX);
        for (var key in map) {
            if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
            var entry = map[key];
            if (!entry || typeof entry.normalizer !== 'boolean') continue;
            var normKey = normalizeSiteEntryInput(key, true) || key;
            if (!normMap[normKey]) store.set(NORMALIZER_PREFIX + normKey, { enabled: !!entry.normalizer });
            delete entry.normalizer;
            var hasRemainingFields = false;
            for (var field in entry) {
                if (Object.prototype.hasOwnProperty.call(entry, field)) { hasRemainingFields = true; break; }
            }
            if (hasRemainingFields) store.set(SITE_PREFIX + key, entry);
            else store.del(SITE_PREFIX + key);
        }
    })();

    var resolvedSite = resolveSiteSettings(PAGE_URL);
    var siteSettingsKey = resolvedSite.key;         // '' when nothing matches
    var siteSettings = resolvedSite.entry;           // {remember, volume, mono, muted}
    var excluded = siteBlockedByLists();
    function normalizerNumber(value, fallback) {
        // Preserve explicit zeros (maxBoostDb: 0 is valid); only empty/NaN use the default.
        if (value == null || (typeof value === 'string' && !value.trim())) return fallback;
        var n = Number(value);
        return Number.isFinite(n) ? n : fallback;
    }
    function loadNormalizerConfig() {
        var cfg = store.get('vc-normalizer-config', null);
        if (!cfg || typeof cfg !== 'object') return DEFAULT_NORMALIZER_CONFIG;
        var merged = {};
        for (var k in DEFAULT_NORMALIZER_CONFIG) merged[k] = DEFAULT_NORMALIZER_CONFIG[k];
        for (var k2 in cfg) if (k2 in merged) merged[k2] = cfg[k2];
        if (merged.mode !== 'music' && merged.mode !== 'adaptive') merged.mode = 'music';
        merged.targetDb = Math.max(-30, Math.min(-6, normalizerNumber(merged.targetDb, -16)));
        merged.maxBoostDb = Math.max(0, Math.min(24, normalizerNumber(merged.maxBoostDb, 12)));
        merged.ceilingDb = Math.max(-6, Math.min(-0.1, normalizerNumber(merged.ceilingDb, -1)));
        merged.responseMs = Math.max(100, Math.min(3000, normalizerNumber(merged.responseMs, 600)));
        return merged;
    }
    var normalizerConfig = loadNormalizerConfig();

    // Live state (what the engine receives). dB is the REQUESTED value —
    // media limits clamp only the applied gain (cs.js requestedDb vs dB),
    // so a preserved +12 dB request survives a temporary DRM fallback.
    var state = {
        enabled: !excluded,
        dB: siteSettings && siteSettings.remember ? normalizeDb(siteSettings.volume) : 0,
        mono: !!(siteSettings && siteSettings.remember && siteSettings.mono),
        muted: !!(siteSettings && siteSettings.remember && siteSettings.muted),
        // cs.js:2347-2356: the Normalize preference resolves independently of
        // Remembered Audio (per-site entry → global default).
        normalizerEnabled: resolveNormalizerEnabled(PAGE_URL)
    };
    var remembered = !!(siteSettings && siteSettings.remember);
    var localEngineRestriction = ''; // this frame's hook verdict: '' | 'restricted' | 'cross-origin'
    var restrictionFromBridge = false;
    var engineRestriction = '';      // aggregate (local + active child frames)
    var childFrameRestrictions = []; // [{ source: Window, restriction: 'restricted' | 'cross-origin' }]
    var meter = { peakDb: -Infinity, normalizerGainDb: 0 };
    var meterListeners = [];

    function persistSite() {
        // background.js mergeForUrl / popup.js removeForUrl: Remember off
        // deletes the profile governing this URL; Remember on updates the
        // best-matching entry, or creates one under the page's path key.
        if (!remembered) {
            if (siteSettingsKey) store.del(SITE_PREFIX + siteSettingsKey);
            return;
        }
        var key = siteSettingsKey || bestSaveKey(SITE_PREFIX, PAGE_URL);
        siteSettingsKey = key;
        store.set(SITE_PREFIX + key, {
            remember: true,
            volume: state.dB,        // requested dB (background.js saves requestedVolume)
            mono: state.mono,
            muted: state.muted
        });
    }
    function persistNormalizerPref() {
        // popup.js toggleNormalizer → setForUrl: the per-site preference is
        // saved independently from Remembered Audio (README: "does not
        // require Remember"), updating the best-matching entry or creating
        // one under the page's path key.
        store.set(NORMALIZER_PREFIX + bestSaveKey(NORMALIZER_PREFIX, PAGE_URL), {
            enabled: state.normalizerEnabled
        });
    }

    // ---- boost-limit verdicts (cs.js getBoostLimitInfo + popup.js texts) --
    function isLimitReasonBypassed(reason) {
        // cs.js isBoostLimitReasonBypassed: the dangerous debug overrides
        // lift the matching verdict, so a stale clamp cannot survive them.
        if (reason === 'restricted' && effectiveDebugConfig().forceDrmCapture) return true;
        if (reason === 'cross-origin' && effectiveDebugConfig().forceCorsCapture) return true;
        return false;
    }
    function normalizeRestriction(value) {
        return value === 'restricted' ? 'restricted'
            : value === 'cross-origin' ? 'cross-origin' : '';
    }
    function restrictionRank(reason) {
        return reason === 'restricted' ? 2 : reason === 'cross-origin' ? 1 : 0;
    }
    function strictestRestriction(a, b) {
        return restrictionRank(b) > restrictionRank(a) ? b : a;
    }
    function readLocalRestrictionFromDataset() {
        if (restrictionFromBridge) return false;
        try {
            var dsRestriction = document.documentElement && document.documentElement.dataset
                ? (document.documentElement.dataset.vcPageMediaRestriction || '')
                : '';
            var normalized = normalizeRestriction(dsRestriction);
            if (normalized !== localEngineRestriction) {
                localEngineRestriction = normalized;
                engineRestriction = getAggregateRestriction();
                return true;
            }
        } catch (e) { /* dataset unreadable — keep last verdict */ }
        return false;
    }
    function pruneAndStrictestChildRestriction() {
        var strictest = '';
        var kept = [];
        for (var i = 0; i < childFrameRestrictions.length; i++) {
            var entry = childFrameRestrictions[i];
            var alive = false;
            try {
                alive = !!(entry && entry.source && !entry.source.closed && isDirectChildFrame(entry.source));
            } catch (e) {
                alive = false;
            }
            if (!alive) continue;
            var r = normalizeRestriction(entry.restriction);
            if (!r) continue;
            kept.push({ source: entry.source, restriction: r });
            strictest = strictestRestriction(strictest, r);
        }
        childFrameRestrictions = kept;
        return strictest;
    }
    function getAggregateRestriction() {
        var localReason = isLimitReasonBypassed(localEngineRestriction) ? '' : localEngineRestriction;
        return strictestRestriction(localReason, pruneAndStrictestChildRestriction());
    }
    function limitationForReason(reason) {
        // Force native is a route POLICY, not a capability verdict: it clamps
        // maxDb to 0, but a more informative DRM/CORS verdict outranks it.
        // Unknown reasons fall back to BOOST_LIMIT_NOTES.fallback.
        var r = reason || '';
        if (!r && effectiveDebugConfig().debugRouteMode === 'native') r = 'native-route';
        if (!r) return { reason: '', note: '', boostLimited: false, maxDb: MAX_DB };
        return {
            reason: r,
            note: BOOST_LIMIT_NOTES[r] || BOOST_LIMIT_NOTES.fallback,
            boostLimited: true,
            maxDb: 0
        };
    }
    function currentLimitation() {
        // The MAIN-world hook can report only 'restricted'/'cross-origin'
        // (route-failed is invisible from the controller). Combine local and
        // active direct/nested child-frame verdicts so the popup warns and
        // clamps even when DRM/CORS media lives inside an iframe.
        readLocalRestrictionFromDataset();
        engineRestriction = getAggregateRestriction();
        return limitationForReason(engineRestriction);
    }
    function monoAvailability() {
        // cs.js getMonoAvailability: the native-route policy first, then any
        // boost-limit verdict (reason '' degrades to the fallback note).
        if (effectiveDebugConfig().debugRouteMode === 'native') {
            return { available: false, reason: 'native-route' };
        }
        var limit = currentLimitation();
        if (limit.boostLimited) return { available: false, reason: limit.reason || 'fallback' };
        return { available: true, reason: '' };
    }
    function normalizerAvailability() {
        // cs.js getNormalizerAvailability (identical rules)
        if (effectiveDebugConfig().debugRouteMode === 'native') {
            return { available: false, reason: 'native-route' };
        }
        var limit = currentLimitation();
        if (limit.boostLimited) return { available: false, reason: limit.reason || 'fallback' };
        return { available: true, reason: '' };
    }
    // popup.js applyMonoAvailability — 5-way reason texts (verbatim)
    function monoUnavailableMessage(reason) {
        return reason === 'restricted'
            ? 'Mono unavailable while DRM/restricted media is using fallback audio.'
            : reason === 'cross-origin'
                ? 'Mono unavailable while cross-origin media is using fallback audio.'
                : reason === 'route-failed'
                    ? 'Mono unavailable because the WebAudio route could not be created.'
                    : reason === 'native-route'
                        ? 'Mono unavailable while HTML Media Route Override is Force native volume fallback.'
                        : 'Mono unavailable while WebAudio processing is unavailable.';
    }
    // popup.js applyNormalizerState — 4-way reason texts (verbatim)
    function normalizerUnavailableMessage(reason) {
        return reason === 'restricted'
            ? 'Normalize cannot process DRM-protected audio in this browser.'
            : reason === 'cross-origin'
                ? 'Normalize cannot analyze cross-origin audio without WebAudio access.'
                : reason === 'native-route'
                    ? 'Normalize requires WebAudio; Force native routing is selected.'
                    : 'Normalize needs a supported WebAudio route and cannot process this media.';
    }
    function appliedDb() {
        // The gain actually applied: the effective requested value (parent
        // relay state in child frames) clamped by the current limitation.
        return Math.min(pickRelayAudioState().dB, currentLimitation().maxDb);
    }

    // ============================================================= bridge
    var PAGE_BRIDGE_TOKEN = makeToken();
    var engineReady = false;
    var engineReadyPoll = null;
    var TM_FRAME_SOURCE = 'volume-control-tm-frame-relay';
    var parentFrameState = null;
    var parentSyncReceived = false;
    var parentSyncRetryTimer = null;
    var parentSyncRetryCount = 0;
    // Keep asking until the parent replies — YouTube/Bing embeds can take
    // several seconds to load, and giving up after 3 tries (~3 s) left the
    // child frame permanently unsynced. First two retries are fast, then
    // every 2 s indefinitely until parentSyncReceived.
    var PARENT_SYNC_RETRY_DELAYS = [250, 750];
    var PARENT_SYNC_RETRY_DELAY = 2000;
    var lastBroadcastRelayKey = '';
    var lastReportedParentRestriction = null;

    function pickRelayAudioState() {
        var src = (!IS_TOP_FRAME && parentFrameState) ? parentFrameState : state;
        return {
            enabled: Boolean(src.enabled),
            dB: normalizeDb(src.dB),
            mono: Boolean(src.mono),
            muted: Boolean(src.muted),
            normalizerEnabled: Boolean(src.normalizerEnabled)
        };
    }

    function relayStateKey(audio) {
        if (!audio) return '';
        return (audio.enabled ? '1' : '0') + '|' +
            normalizeDb(audio.dB) + '|' +
            (audio.mono ? '1' : '0') + '|' +
            (audio.muted ? '1' : '0') + '|' +
            (audio.normalizerEnabled ? '1' : '0');
    }

    function parseRelayAudioState(data) {
        if (!data || typeof data !== 'object') return null;
        if (typeof data.enabled !== 'boolean') return null;
        if (typeof data.dB !== 'number' || !Number.isFinite(data.dB)) return null;
        if (typeof data.mono !== 'boolean') return null;
        if (typeof data.muted !== 'boolean') return null;
        if (typeof data.normalizerEnabled !== 'boolean') return null;
        return {
            enabled: data.enabled,
            dB: normalizeDb(data.dB),
            mono: data.mono,
            muted: data.muted,
            normalizerEnabled: data.normalizerEnabled
        };
    }

    function isDirectChildFrame(win) {
        if (!win) return false;
        try {
            for (var i = 0; i < window.frames.length; i++) {
                if (window.frames[i] === win) return true;
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    function broadcastStateToChildFrames(force) {
        var payload = pickRelayAudioState();
        var key = relayStateKey(payload);
        if (!force && key === lastBroadcastRelayKey) return;
        lastBroadcastRelayKey = key;
        var frameCount = 0;
        try { frameCount = window.frames.length; } catch (e) { frameCount = 0; }
        if (frameCount <= 0) return;
        payload.source = TM_FRAME_SOURCE;
        payload.command = 'syncState';
        try {
            for (var i = 0; i < frameCount; i++) {
                try { window.frames[i].postMessage(payload, '*'); } catch (e) { /* detached/blocked */ }
            }
        } catch (e) { /* ignore */ }
    }

    function clearParentSyncRetry() {
        if (parentSyncRetryTimer !== null) {
            clearTimeout(parentSyncRetryTimer);
            parentSyncRetryTimer = null;
        }
    }

    function requestParentFrameState(resetRetries) {
        if (IS_TOP_FRAME) return;
        if (resetRetries) {
            parentSyncRetryCount = 0;
            clearParentSyncRetry();
        }
        try {
            window.parent.postMessage({
                source: TM_FRAME_SOURCE,
                command: 'requestState'
            }, '*');
        } catch (e) { /* ignore */ }
        if (!parentSyncReceived && parentSyncRetryTimer === null) {
            var delay = parentSyncRetryCount < PARENT_SYNC_RETRY_DELAYS.length
                ? PARENT_SYNC_RETRY_DELAYS[parentSyncRetryCount++]
                : PARENT_SYNC_RETRY_DELAY;
            parentSyncRetryTimer = setTimeout(function () {
                parentSyncRetryTimer = null;
                if (!parentSyncReceived) requestParentFrameState(false);
            }, delay);
        }
    }

    function reportRestrictionToParent(force) {
        if (IS_TOP_FRAME || !parentSyncReceived) return;
        readLocalRestrictionFromDataset();
        var aggregate = getAggregateRestriction();
        engineRestriction = aggregate;
        if (!force && aggregate === lastReportedParentRestriction) return;
        lastReportedParentRestriction = aggregate;
        try {
            window.parent.postMessage({
                source: TM_FRAME_SOURCE,
                command: 'reportRestriction',
                restriction: aggregate
            }, '*');
        } catch (e) { /* ignore */ }
    }

    function sendActionToParent(action, value) {
        if (IS_TOP_FRAME || !parentFrameState) return false;
        var payload = {
            source: TM_FRAME_SOURCE,
            command: 'frameAction',
            action: action
        };
        if (action === 'bumpVolume') {
            var delta = Number(value);
            if (!Number.isFinite(delta)) return false;
            payload.delta = Math.max(-32, Math.min(32, Math.round(delta)));
        } else if (action === 'setVolume') {
            var db = Number(value);
            if (!Number.isFinite(db)) return false;
            payload.dB = normalizeDb(db);
        }
        try {
            window.parent.postMessage(payload, '*');
            return true;
        } catch (e) {
            return false;
        }
    }

    function handleRelayedFrameAction(data) {
        if (!data || typeof data.action !== 'string') return;
        var action = data.action;
        if (action === 'bumpVolume') {
            var delta = Number(data.delta);
            if (!Number.isFinite(delta)) return;
            delta = Math.max(-32, Math.min(32, Math.round(delta)));
            if (delta === 0) return;
            if (!IS_TOP_FRAME) { sendActionToParent('bumpVolume', delta); return; }
            bumpVolume(delta);
        } else if (action === 'setVolume') {
            var db = Number(data.dB);
            if (!Number.isFinite(db)) return;
            db = normalizeDb(db);
            if (!IS_TOP_FRAME) { sendActionToParent('setVolume', db); return; }
            setVolume(db);
        } else if (action === 'toggleMute') {
            if (!IS_TOP_FRAME) { sendActionToParent('toggleMute'); return; }
            toggleMute();
        } else if (action === 'toggleMono') {
            if (!IS_TOP_FRAME) { sendActionToParent('toggleMono'); return; }
            toggleMono();
        } else if (action === 'toggleNormalizer') {
            if (!IS_TOP_FRAME) { sendActionToParent('toggleNormalizer'); return; }
            toggleNormalizer();
        }
    }

    function setChildFrameRestriction(source, rawRestriction) {
        var next = normalizeRestriction(rawRestriction);
        var previousAggregate = engineRestriction;
        var found = false;
        var kept = [];
        for (var i = 0; i < childFrameRestrictions.length; i++) {
            var entry = childFrameRestrictions[i];
            if (entry.source === source) {
                found = true;
                if (next) kept.push({ source: source, restriction: next });
            } else {
                kept.push(entry);
            }
        }
        if (!found && next) kept.push({ source: source, restriction: next });
        childFrameRestrictions = kept;
        var nextAggregate = getAggregateRestriction();
        engineRestriction = nextAggregate;
        if (nextAggregate !== previousAggregate) {
            // Keep this frame's hook gain aligned with the displayed aggregate
            // clamp (requested dB stays preserved in state / parentFrameState
            // and restores automatically once the restricted frame clears).
            sendState();
            if (!IS_TOP_FRAME) reportRestrictionToParent(false);
            notifyUI();
        }
    }

    function currentState() {
        var audio = pickRelayAudioState();
        var clampedDb = Math.min(audio.dB, currentLimitation().maxDb);
        return {
            enabled: audio.enabled,
            dB: clampedDb,          // hook matches the popup's effective clamp
            mono: audio.mono,
            muted: audio.muted,
            normalizerEnabled: audio.normalizerEnabled,
            normalizerConfig: normalizerConfig,
            debugMode: effectiveDebugConfig().debugMode,
            forceDrmCapture: effectiveDebugConfig().forceDrmCapture,
            forceCorsCapture: effectiveDebugConfig().forceCorsCapture,
            debugRouteMode: effectiveDebugConfig().debugRouteMode
        };
    }

    function sendState(options) {
        try {
            var s = currentState();
            var msg = {
                source: BRIDGE_SOURCE,
                target: BRIDGE_TARGET,
                token: PAGE_BRIDGE_TOKEN,
                command: 'setState',
                version: BRIDGE_VERSION,
                handshake: true
            };
            for (var k in s) msg[k] = s[k];
            window.postMessage(msg, '*');
        } catch (e) { /* page tearing down */ }
        broadcastStateToChildFrames(!!(options && options.forceBroadcast));
    }

    function sendHeartbeat() {
        try {
            window.postMessage({
                source: BRIDGE_SOURCE,
                target: BRIDGE_TARGET,
                token: PAGE_BRIDGE_TOKEN,
                command: 'heartbeat',
                version: BRIDGE_VERSION
            }, '*');
        } catch (e) { /* ignore */ }
    }

    window.addEventListener('message', function (event) {
        var data = event.data;
        if (data && data.source === TM_FRAME_SOURCE) {
            // Note: Tampermonkey has no cross-origin runtime messaging channel,
            // so frame relay uses window.postMessage('*') with strict source
            // validation and allowlisted non-privileged fields only.
            if (data.command === 'syncState' && !IS_TOP_FRAME && event.source === window.parent) {
                var nextAudio = parseRelayAudioState(data);
                if (!nextAudio) return;
                var wasReceived = parentSyncReceived;
                parentSyncReceived = true;
                clearParentSyncRetry();
                if (!wasReceived) {
                    // Flush current restriction only after verifying the parent
                    // runs this userscript (no pre-sync leakage to other pages).
                    reportRestrictionToParent(true);
                }
                if (wasReceived && parentFrameState && relayStateKey(parentFrameState) === relayStateKey(nextAudio)) {
                    return;
                }
                parentFrameState = nextAudio;
                sendState();
                return;
            }
            if (data.command === 'requestState' && event.source && isDirectChildFrame(event.source)) {
                var reply = pickRelayAudioState();
                reply.source = TM_FRAME_SOURCE;
                reply.command = 'syncState';
                try { event.source.postMessage(reply, '*'); } catch (e) { /* detached/blocked */ }
                return;
            }
            if (data.command === 'reportRestriction' && event.source && isDirectChildFrame(event.source)) {
                setChildFrameRestriction(event.source, data.restriction);
                return;
            }
            if (data.command === 'frameAction' && event.source && isDirectChildFrame(event.source)) {
                handleRelayedFrameAction(data);
                return;
            }
            return;
        }
        if (event.source !== window) return;
        if (!data || data.source !== BRIDGE_TARGET || data.target !== BRIDGE_SOURCE) return;
        if (data.token !== PAGE_BRIDGE_TOKEN) return;

        if (data.command === 'hookReady') {
            engineReady = true;
            if (engineReadyPoll !== null) clearInterval(engineReadyPoll);
            engineReadyPoll = null;
            // Keep the hook's heartbeat watchdog alive on idle pages too;
            // without this it restores native audio after its 10s timeout.
            startHeartbeat();
            if (!IS_TOP_FRAME) {
                if (!parentSyncReceived) requestParentFrameState(true);
                else reportRestrictionToParent(true);
            }
        } else if (data.command === 'hookReset') {
            // The hook watchdog reset its bridge token. Re-handshake with
            // current state immediately so controls resume without waiting
            // for the next user action or storage change.
            engineReady = false;
            sendState();
            startHeartbeat();
        } else if (data.command === 'requestState') {
            sendState();
            startHeartbeat();
        } else if (data.command === 'pageActivity') {
            startHeartbeat();
        } else if (data.command === 'locationChanged') {
            // SPA navigation: the URL feeds the access-list verdict, the
            // ranked settings key and the Normalize preference — re-run all
            // of them like cs.js start() does (path-scoped entries may now
            // match differently). The hook's href payload is untrusted page
            // data; location.href is authoritative (cs.js:2455-2458).
            reevaluateForLocation();
        } else if (data.command === 'pageRestrictionChanged') {
            restrictionFromBridge = true;
            localEngineRestriction = normalizeRestriction(data.restriction);
            engineRestriction = getAggregateRestriction();
            sendState();       // the applied gain may need re-clamping
            if (!IS_TOP_FRAME) reportRestrictionToParent(false);
            notifyUI();
        } else if (data.command === 'meterUpdate') {
            var peak = Number(data.peakDb);
            var gain = Number(data.normalizerGainDb);
            meter.peakDb = Number.isFinite(peak) ? peak : -Infinity;
            meter.normalizerGainDb = Number.isFinite(gain) ? gain : 0;
            for (var i = 0; i < meterListeners.length; i++) {
                try { meterListeners[i](meter); } catch (e) { /* listener died */ }
            }
        }
    });

    // ============================================================= engine
    function injectEngineInline() {
        // Prefer Tampermonkey's CSP-aware page-element API. Unlike appending a
        // script created in the userscript sandbox, GM_addElement is explicitly
        // designed to inject script elements on pages with restrictive CSP.
        try {
            if (typeof GM_addElement === 'function') {
                var injected = GM_addElement('script', {
                    type: 'text/javascript',
                    textContent: ENGINE_SOURCE
                });
                if (injected) {
                    // Dynamically inserted scripts execute asynchronously —
                    // removing the element immediately cancels execution, so
                    // the engine never installs (first attempt breaks the
                    // audio pipe; only the 2 s sandbox fallback worked).
                    injected.onload = function () { injected.remove(); };
                    return true;
                }
            }
        } catch (e) {
            console.warn('[VolumeControl/Tampermonkey] GM_addElement engine injection failed:', e);
        }
        // Compatibility fallback for other userscript managers / test harness.
        try {
            var s = document.createElement('script');
            s.textContent = ENGINE_SOURCE;
            s.onload = function () { s.remove(); };
            (document.head || document.documentElement).appendChild(s);
            return true;
        } catch (e) {
            console.warn('[VolumeControl/Tampermonkey] inline engine injection failed:', e);
            return false;
        }
    }

    function injectEngineSandbox() {
        // CSP-proof fallback: run the engine in this sandbox but hand it the
        // *page* window, so its prototype patches and history patches apply to
        // the real page (identical observable behavior).
        try {
            var w = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
            var fn = new Function('window', 'self', 'globalThis', ENGINE_SOURCE);
            fn(w, w, w);
            return true;
        } catch (e) {
            console.warn('[VolumeControl/Tampermonkey] unsafeWindow engine fallback failed:', e);
            return false;
        }
    }

    // If BOTH engine-injection paths fail, the engine stays dead until the
    // page reloads — unless we retry. A retry re-runs bootEngine() itself
    // (inline first, then the sandbox fallback), so the engine's own
    // Symbol.for("vc-page-audio-hook") guard makes a re-execution
    // early-return: a retry can never install a second live engine.
    // The retry is deferred to a user gesture (click/keydown) or a
    // visibilitychange/focus event, with a bounded timer backstop, max
    // MAX_RETRY_ATTEMPTS attempts — no tight loop, no infinite retry.
    var retryAttempts = 0;
    var MAX_RETRY_ATTEMPTS = 3;
    var RETRY_BASE_MS = 6000;
    var retryTimer = null;
    var retryHandler = null;

    function disarmRetry() {
        if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (retryHandler !== null) {
            try {
                document.removeEventListener('click', retryHandler);
                document.removeEventListener('keydown', retryHandler);
                document.removeEventListener('visibilitychange', retryHandler);
                window.removeEventListener('focus', retryHandler);
            } catch (e) { /* ignore */ }
            retryHandler = null;
        }
    }

    function attemptRetry() {
        if (engineReady || retryAttempts >= MAX_RETRY_ATTEMPTS) {
            disarmRetry();
            return;
        }
        retryAttempts++;
        bootEngine();
    }

    function armRetry() {
        if (retryHandler !== null) return;
        var attempt = function () {
            disarmRetry();
            attemptRetry();
        };
        retryHandler = attempt;
        document.addEventListener('click', attempt, { once: true, passive: true });
        document.addEventListener('keydown', attempt, { once: true, passive: true });
        document.addEventListener('visibilitychange', attempt, { once: true });
        window.addEventListener('focus', attempt, { once: true });
        retryTimer = setTimeout(function () {
            retryTimer = null;
            if (!engineReady) attemptRetry();
        }, RETRY_BASE_MS * (retryAttempts + 1));
    }

    function bootEngine() {
        if (engineReady) { sendState(); return; }
        if (injectEngineInline()) sendState();
        var tries = 0;
        engineReadyPoll = setInterval(function () {
            tries++;
            if (engineReady) {
                clearInterval(engineReadyPoll);
                engineReadyPoll = null;
            } else if (tries >= 20) {          // ~2s: CSP blocked the inline tag
                clearInterval(engineReadyPoll);
                engineReadyPoll = null;
                injectEngineSandbox();
                sendState();
                if (!engineReady) armRetry();   // definitive dual failure: bounded deferred retry
            }
        }, 100);
    }

    var heartbeatTimer = null;
    function startHeartbeat() {
        if (heartbeatTimer) return;
        sendHeartbeat();
        heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
    }

    // ============================================================= actions
    function setVolume(db) {
        if (!IS_TOP_FRAME && parentFrameState) { sendActionToParent('setVolume', db); return; }
        // background.js setVolume: the REQUESTED value is kept (and
        // remembered) even while media limits clamp the applied gain.
        state.dB = normalizeDb(db);
        persistSite();
        sendState();
        notifyUI();
    }
    function bumpVolume(delta) {
        if (!IS_TOP_FRAME && parentFrameState) { sendActionToParent('bumpVolume', delta); return; }
        // background.js volume-up ceiling guard: at a boost-limited ceiling
        // a press must not replace the preserved request with an invisible
        // +1 dB change that only takes effect on later, routable media.
        if (delta > 0) {
            var limit = currentLimitation();
            if (limit.boostLimited && appliedDb() >= limit.maxDb) return;
        }
        setVolume(state.dB + delta);
    }
    function toggleMute() {
        if (!IS_TOP_FRAME && parentFrameState) { sendActionToParent('toggleMute'); return; }
        state.muted = !state.muted;
        persistSite();
        sendState();
        notifyUI();
    }
    function toggleMono() {
        if (!IS_TOP_FRAME && parentFrameState) { sendActionToParent('toggleMono'); return; }
        // popup.js guards the disabled switch (mono is unavailable while a
        // boost-limit verdict or the native-route policy is active)
        if (!monoAvailability().available) return;
        state.mono = !state.mono;
        persistSite();
        sendState();
        notifyUI();
    }
    function toggleNormalizer() {
        if (!IS_TOP_FRAME && parentFrameState) { sendActionToParent('toggleNormalizer'); return; }
        // The preference stays valid even while unavailable (popup.js keeps
        // it stored/checked); only changes are blocked.
        if (!normalizerAvailability().available) return;
        state.normalizerEnabled = !state.normalizerEnabled;
        persistNormalizerPref();     // independent of Remember (FIX parity)
        sendState();
        notifyUI();
    }
    function toggleRemember() {
        remembered = !remembered;
        persistSite();          // writes the profile, or deletes it (removeForUrl)
        sendState();
        notifyUI();
    }
    function toggleActive() {
        // popup.js/options.js semantics: Active edits the access list that
        // governs this site — the blocklist entry in Blacklist mode, the
        // whitelist entry in Whitelist mode. Like background.js
        // setSiteActive, flipping Active ON removes EVERY entry that keeps
        // this page inactive (path-scoped ones included) and new entries are
        // stored canonicalized ("www." stripped).
        if (lists.whitelistMode) {
            var allowed = entriesMatchingUrl(lists.whitelist, PAGE_URL).length > 0;
            lists.whitelist = allowed
                ? lists.whitelist.filter(function (e) { return !entryMatchesUrl(e, PAGE_URL); })
                : lists.whitelist.concat([CANON_HOST]);
        } else {
            var blocked = entriesMatchingUrl(lists.blocklist, PAGE_URL).length > 0;
            lists.blocklist = blocked
                ? lists.blocklist.filter(function (e) { return !entryMatchesUrl(e, PAGE_URL); })
                : lists.blocklist.concat([CANON_HOST]);
        }
        persistLists();
        excluded = siteBlockedByLists();
        state.enabled = !excluded;
        sendState();
        notifyUI();
    }
    function deleteMatchingStoredProfiles(prefix, url) {
        // Delete every stored profile in this prefix that can govern the page:
        // all matching entries (broad domain entries plus narrower path/query
        // ones), the ranked best match, the canonicalized page key, and any
        // legacy raw-host key actually present. Scan the stored keys directly
        // so malformed or legacy primitive values are cleaned up too.
        var map = readPrefixedMap(prefix);
        var keys = Object.create(null);
        gmKeys().forEach(function (storedKey) {
            if (storedKey.indexOf(prefix) !== 0) return;
            var key = storedKey.slice(prefix.length);
            if (key && isUrlRememberedByEntry(url, key)) keys[key] = true;
        });
        var best = getSiteSettingsKey(map, url);
        if (best) keys[best] = true;
        var normalized = normalizeSiteEntryInput(url);
        if (normalized && Object.prototype.hasOwnProperty.call(map, normalized)) keys[normalized] = true;
        if (Object.prototype.hasOwnProperty.call(map, HOST)) keys[HOST] = true;
        var canonical = canonicalHost(HOST);
        if (Object.prototype.hasOwnProperty.call(map, canonical)) keys[canonical] = true;
        for (var target in keys) {
            if (Object.prototype.hasOwnProperty.call(keys, target)) store.del(prefix + target);
        }
    }
    function resetSiteSettings() {
        // remove every profile that governs this page: remembered audio,
        // the Normalize preference and per-site debug overrides, then unblock
        // the URL in the lists.
        deleteMatchingStoredProfiles(SITE_PREFIX, PAGE_URL);
        deleteMatchingStoredProfiles(NORMALIZER_PREFIX, PAGE_URL);
        deleteMatchingStoredProfiles(DEBUG_PREFIX, PAGE_URL);
        store.del(EXCLUDED_KEY);
        lists.blocklist = lists.blocklist.filter(function (e) { return !entryMatchesUrl(e, PAGE_URL); });
        persistLists();
        remembered = false;
        siteSettingsKey = '';
        siteSettings = null;
        siteDebug = null;
        excluded = siteBlockedByLists();
        state.enabled = !excluded; state.dB = 0; state.mono = false;
        state.muted = false;
        state.normalizerEnabled = resolveNormalizerEnabled(PAGE_URL);
        sendState();
        notifyUI();
    }

    // ---- re-resolution (SPA navigation + cross-tab storage changes) -------
    function reevaluateForLocation() {
        // cs.js start() on locationChanged: re-run everything the URL feeds.
        PAGE_URL = location.href;
        var resolved = resolveSiteSettings(PAGE_URL);
        siteSettingsKey = resolved.key;
        siteSettings = resolved.entry;
        // A matching remembered profile replaces the controls; without one,
        // unsaved in-tab values survive the navigation (cs.js:2410-2421).
        remembered = !!(siteSettings && siteSettings.remember);
        if (remembered) {
            if (siteSettings.volume !== undefined) state.dB = normalizeDb(siteSettings.volume);
            if (siteSettings.mono !== undefined) state.mono = !!siteSettings.mono;
            if (siteSettings.muted !== undefined) state.muted = !!siteSettings.muted;
        }
        state.normalizerEnabled = resolveNormalizerEnabled(PAGE_URL);
        excluded = listsBlockUrl(lists, PAGE_URL);
        state.enabled = !excluded;
        sendState();
        notifyUI();      // the popup shows any new exclusion status live
    }

    function reapplySettingsFromStorage() {
        // Mirrors cs.js storage.onChanged → start(): re-resolve lists, the
        // ranked settings key, the Normalize preference, the normalizer
        // config and the debug settings from storage, then apply only what
        // actually changed. Identical resolved state → return (the writer
        // tab's echo events stop here, so no feedback loop).
        var nextLists = loadLists();
        var resolved = resolveSiteSettings(PAGE_URL);
        var entry = resolved.entry;
        var rememberedNow = !!(entry && entry.remember);
        var next = {
            excluded: listsBlockUrl(nextLists, PAGE_URL),
            dB: rememberedNow && entry.volume !== undefined ? normalizeDb(entry.volume) : state.dB,
            mono: rememberedNow && entry.mono !== undefined ? !!entry.mono : state.mono,
            muted: rememberedNow && entry.muted !== undefined ? !!entry.muted : state.muted,
            normalizerEnabled: resolveNormalizerEnabled(PAGE_URL),
            config: loadNormalizerConfig(),
            debugDefaults: normalizeDebugConfig(store.get(DEBUG_DEFAULTS_KEY, null)),
            siteDebug: (function () {
                var raw = store.get(DEBUG_SITE_KEY, null);
                return raw ? normalizeDebugConfig(raw) : null;
            })()
        };
        var unchanged =
            JSON.stringify(lists) === JSON.stringify(nextLists) &&
            excluded === next.excluded &&
            siteSettingsKey === resolved.key &&
            remembered === rememberedNow &&
            state.dB === next.dB && state.mono === next.mono && state.muted === next.muted &&
            state.normalizerEnabled === next.normalizerEnabled &&
            JSON.stringify(normalizerConfig) === JSON.stringify(next.config) &&
            JSON.stringify(debugDefaults) === JSON.stringify(next.debugDefaults) &&
            JSON.stringify(siteDebug) === JSON.stringify(next.siteDebug);
        if (unchanged) return;
        var policyChanged =
            JSON.stringify(lists) !== JSON.stringify(nextLists) ||
            excluded !== next.excluded ||
            JSON.stringify(normalizerConfig) !== JSON.stringify(next.config) ||
            JSON.stringify(debugDefaults) !== JSON.stringify(next.debugDefaults) ||
            JSON.stringify(siteDebug) !== JSON.stringify(next.siteDebug);
        lists = nextLists;
        siteSettingsKey = resolved.key;
        siteSettings = entry;
        remembered = rememberedNow;
        excluded = next.excluded;
        state.enabled = !excluded;
        state.dB = next.dB; state.mono = next.mono; state.muted = next.muted;
        state.normalizerEnabled = next.normalizerEnabled;
        normalizerConfig = next.config;
        debugDefaults = next.debugDefaults;
        siteDebug = next.siteDebug;
        applyDebugHighlight(effectiveDebugConfig().debugMode);
        if (IS_TOP_FRAME || !parentFrameState || policyChanged) sendState();
        notifyUI();
    }

    // ---- cross-tab live sync (cs.js storage.onChanged) --------------------
    // GM storage writes from this script's instances in OTHER tabs (or this
    // tab's echo — TM may deliver the event to the writer too) re-resolve
    // and re-apply here. Registration is per key, so re-scan periodically
    // and after every event to pick up vc-site:/vc-normalizer:/vc-debug:
    // keys that did not exist when the watchers were last registered.
    var storageWatchKeys = [];
    function watchedStorageKeys() {
        var keys = [LISTS_KEY, 'vc-normalizer-config', NORMALIZER_DEFAULT_KEY, DEBUG_DEFAULTS_KEY];
        gmKeys().forEach(function (k) {
            if (k.indexOf(SITE_PREFIX) === 0 || k.indexOf(NORMALIZER_PREFIX) === 0 ||
                k.indexOf(DEBUG_PREFIX) === 0) keys.push(k);
        });
        return keys;
    }
    var storageResyncTimer = null;
    function onStorageKeyChanged() {
        if (storageResyncTimer) return;       // coalesce bursts (Reset-all)
        storageResyncTimer = setTimeout(function () {
            storageResyncTimer = null;
            watchStorage();
            reapplySettingsFromStorage();
        }, 60);
    }
    function watchStorage() {
        if (typeof GM_addValueChangeListener !== 'function') return;
        watchedStorageKeys().forEach(function (k) {
            if (storageWatchKeys.indexOf(k) !== -1) return;
            storageWatchKeys.push(k);
            try { GM_addValueChangeListener(k, onStorageKeyChanged); } catch (e) { /* rejected */ }
        });
    }

    // ============================================================= UI (top frame)
    var ui = null;

    function notifyUI() {
        if (!ui) return;
        ui.refresh();
        // keep an open Advanced view in step (cross-tab storage changes,
        // SPA re-evaluation) — cheap while the volume view is showing
        if (ui.syncIfVisible) ui.syncIfVisible();
    }

    function buildUI() {
        var host = document.createElement('div');
        host.id = 'volume-control-tm-host';
        // A real 42x42 box (not a 0x0 point): it is the positioning context
        // for the absolute button (inset 0) and the popup anchor (52px above
        // its bottom edge). Dragging rewrites right/bottom on this host.
        // visibility:hidden until guardStyle() confirms the shadow stylesheet is
        // in effect (see "style guard" below) — never show unstyled markup.
        host.style.cssText = 'position:fixed;z-index:2147483647;right:18px;bottom:18px;width:42px;height:42px;visibility:hidden;';
        var shadow = host.attachShadow({ mode: 'open' });

        var style = null;
        var combinedCss = POPUP_CSS + FLOATING_CSS + ADVANCED_CSS;
        // Use Tampermonkey's DOM insertion helper for Shadow DOM styles too.
        // It avoids the page's style-src restrictions where the manager can
        // safely create the element on our behalf.
        try {
            if (typeof GM_addElement === 'function') {
                style = GM_addElement(shadow, 'style', { textContent: combinedCss });
            }
        } catch (e) {
            console.warn('[VolumeControl/Tampermonkey] GM_addElement stylesheet insertion failed:', e);
        }
        if (!style) {
            style = document.createElement('style');
            style.textContent = combinedCss;
            shadow.appendChild(style);
        }

        // ---- floating button (the "toolbar icon") ---------------------------
        var btn = document.createElement('button');
        btn.className = 'vc-tm-btn';
        btn.type = 'button';
        btn.title = 'Volume Control (Alt+Shift+P)';
        btn.setAttribute('aria-label', 'Volume Control');
        btn.innerHTML = trustedHTML(
            '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
            '<path d="M3 9v6h4l5 5V4L7 9H3z" fill="currentColor"/>' +
            '<path d="M14 8a5 5 0 0 1 0 8M16.5 5.5a9 9 0 0 1 0 13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' +
            '</svg><span class="vc-tm-badge" aria-hidden="true"></span>');
        shadow.appendChild(btn);

        var badge = btn.querySelector('.vc-tm-badge');

        // ---- style guard --------------------------------------------------------
        // The button's position and the popup's hidden state (opacity:0) come ONLY
        // from the shadow-root stylesheet. If that sheet is not in effect — a strict
        // page CSP blocking the inline <style>, or the page still churning its DOM
        // while it initialises — the raw popup markup renders as loose text over the
        // page. So the host stays visibility:hidden until the sheet is verified
        // (computed style of the button), falls back to a constructable stylesheet
        // (not subject to CSP style-src), and is re-verified whenever the host is
        // (re)attached and on the 2 s heartbeat.
        function styleInEffect() {
            try {
                return host.isConnected && getComputedStyle(btn).position === 'absolute'
                    && getComputedStyle(popupWrap).position === 'absolute';
            } catch (e) { return false; }
        }
        var sheetAdopted = false;
        var styleTimer = 0;
        var styleTries = 0;
        var styleFailureReported = false;
        function guardStyle() {
            clearTimeout(styleTimer);
            var ok = styleInEffect();
            if (!ok && !sheetAdopted && host.isConnected) {
                sheetAdopted = true;
                try {
                    var sheet = new CSSStyleSheet();
                    sheet.replaceSync(POPUP_CSS + FLOATING_CSS + ADVANCED_CSS);
                    shadow.adoptedStyleSheets = [sheet];
                } catch (e) { /* constructable sheets unsupported — keep waiting */ }
                ok = styleInEffect();
            }
            // Never hide the only entry point to the feature. If both style
            // mechanisms fail, the button remains usable with a compact inline
            // fallback instead of silently disappearing on every page.
            host.style.visibility = 'visible';
            if (!ok) {
                btn.style.cssText = 'position:absolute;right:0;bottom:0;width:42px;height:42px;z-index:1;' +
                    'display:flex;align-items:center;justify-content:center;padding:0;border:1px solid #888;' +
                    'border-radius:50%;background:#202124;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.35);cursor:pointer;';
                popupWrap.style.cssText = 'position:absolute;right:0;bottom:52px;width:420px;max-width:calc(100vw - 24px);' +
                    'pointer-events:none;opacity:0;z-index:2;';
                if (!styleFailureReported) {
                    styleFailureReported = true;
                    console.warn('[VolumeControl/Tampermonkey] Popup stylesheet could not be applied; using the visible-button fallback.');
                }
                if (styleTries++ < 12) styleTimer = setTimeout(guardStyle, Math.min(100 * styleTries, 1000));
            } else {
                styleTries = 0;
            }
            return ok;
        }

        // ---- popup (popup.html structure, popup.css classes) ----------------
        var popupWrap = document.createElement('div');
        popupWrap.className = 'vc-popup-anchor';
        // Hide ball lives on the ANCHOR (not in .vc-popup), so it can straddle
        // the popup's top-right corner without .vc-popup's overflow:hidden
        // clipping it, and without entering any layout flow.
        popupWrap.innerHTML = trustedHTML(HIDE_OVERLAY_HTML + POPUP_HTML + ADVANCED_HTML);
        shadow.appendChild(popupWrap);
        var root = popupWrap.querySelector('.vc-popup.vc-main');
        var advRoot = popupWrap.querySelector('.vc-advanced');
        var content = root.querySelector('#popup-content');

        var slider = root.querySelector('#volume-slider');
        var volumeText = root.querySelector('#volume-text');
        var muteBtn = root.querySelector('#mute-btn');
        var muteLabel = root.querySelector('.mute-label');
        var limitNote = root.querySelector('#volume-limit-note');
        var boostWarning = root.querySelector('#volume-boost-warning');
        var normCheckbox = root.querySelector('#normalizer-checkbox');
        var normNote = root.querySelector('#normalizer-note');
        var normDetails = root.querySelector('#normalizer-details');
        var normGain = root.querySelector('#normalizer-gain');
        var meterFill = root.querySelector('#peak-meter-fill');
        var meterText = root.querySelector('#peak-meter-text');
        var meterEl = root.querySelector('.peak-meter');
        var peakWarn = root.querySelector('#peak-safety-warning');
        var monoCheckbox = root.querySelector('#mono-checkbox');
        var rememberCheckbox = root.querySelector('#remember-checkbox');
        var activeCheckbox = root.querySelector('#enable-checkbox');
        var settingsBtn = root.querySelector('#settings');
        var hideOverlayBtn = popupWrap.querySelector('#hide-overlay');
        var exclusionMsg = root.querySelector('.exclusion-message');
        var exclusionDetail = root.querySelector('.exclusion-detail');

        // ---- advanced view elements ------------------------------------------
        var advBack = advRoot.querySelector('.vc-adv-back');
        var advMode = advRoot.querySelector('#adv-mode');
        var advTarget = advRoot.querySelector('#adv-target');
        var advBoost = advRoot.querySelector('#adv-boost');
        var advCeiling = advRoot.querySelector('#adv-ceiling');
        var advResponse = advRoot.querySelector('#adv-response');
        var advTruePeak = advRoot.querySelector('#adv-truepeak');
        var advEngine = advRoot.querySelector('#adv-engine-status');
        var advDataNote = advRoot.querySelector('#adv-data-note');
        var advResetAll = advRoot.querySelector('#adv-reset-all');
        // site access + debug override elements (v7.1.4)
        var advListMode = advRoot.querySelector('#adv-list-mode');
        var advAccessStatus = advRoot.querySelector('#adv-access-status');
        var advSiteInput = advRoot.querySelector('#adv-site-input');
        var advSiteAdd = advRoot.querySelector('#adv-site-add');
        var advSiteStatus = advRoot.querySelector('#adv-site-status');
        var advSiteList = advRoot.querySelector('#adv-site-list');
        var advDbgHighlight = advRoot.querySelector('#adv-debug-highlight');
        var advForceDrm = advRoot.querySelector('#adv-force-drm');
        var advForceCors = advRoot.querySelector('#adv-force-cors');
        var advRoute = advRoot.querySelector('#adv-route');
        var advSiteDebug = advRoot.querySelector('#adv-site-debug');
        var advSiteDebugLabel = advRoot.querySelector('#adv-site-debug-label');
        var advSdControls = advRoot.querySelector('#adv-site-debug-controls');
        var advSdHighlight = advRoot.querySelector('#adv-sd-highlight');
        var advSdDrm = advRoot.querySelector('#adv-sd-drm');
        var advSdCors = advRoot.querySelector('#adv-sd-cors');
        var advSdRoute = advRoot.querySelector('#adv-sd-route');
        // normalizer default + management lists + about (v7.1.6)
        var advNormDefault = advRoot.querySelector('#adv-normalizer-default');
        var advMemoryList = advRoot.querySelector('#adv-memory-list');
        var advDebugList = advRoot.querySelector('#adv-debug-list');
        var normPanel = root.querySelector('.normalizer-panel');
        var normSwitchLabel = root.querySelector('.normalizer-switch');
        var monoLabel = root.querySelector('label[for="mono-checkbox"]');

        // dark mode follows the browser like the extension popup
        var darkQuery = null;
        try { darkQuery = window.matchMedia('(prefers-color-scheme: dark)'); } catch (e) {}
        function applyTheme() {
            var dark = !!(darkQuery && darkQuery.matches);
            root.classList.toggle('vc-popup-dark', dark);
            advRoot.classList.toggle('vc-popup-dark', dark);
        }
        applyTheme();
        if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', applyTheme);

        // ---- popup.js behaviors ---------------------------------------------
        var textDebounce = null;
        var wheelRemainder = 0;
        var lastMeterPaint = 0;

        // cs.js getBoostLimitInfo().maxDb: 0 for ANY limitation reason (DRM,
        // CORS, route failure, force-native), +32 otherwise.
        function maxDb() { return currentLimitation().maxDb; }
        function displayDb() { return Math.min(state.dB, maxDb()); }

        function commitText(raw) {
            var t = String(raw == null ? '' : raw).trim();
            if (!/^[+-]?\d+$/.test(t)) return;
            setVolume(Number(t));
            volumeText.value = (displayDb() >= 0 ? '+' : '') + displayDb();
        }

        slider.addEventListener('input', function () {
            setVolume(Number(slider.value));
        });
        volumeText.addEventListener('input', function () {
            if (textDebounce) clearTimeout(textDebounce);
            var raw = volumeText.value;
            textDebounce = setTimeout(function () { commitText(raw); }, 300);
        });
        volumeText.addEventListener('blur', function () {
            if (textDebounce) { clearTimeout(textDebounce); textDebounce = null; }
            commitText(volumeText.value);
            volumeText.value = (displayDb() >= 0 ? '+' : '') + displayDb();
        });
        volumeText.addEventListener('keydown', function (e) {
            e.stopPropagation();
            if (e.key === 'Enter') {
                if (textDebounce) { clearTimeout(textDebounce); textDebounce = null; }
                commitText(volumeText.value);
                volumeText.value = (displayDb() >= 0 ? '+' : '') + displayDb();
            }
        });
        root.addEventListener('wheel', function (e) {
            var active = shadow.activeElement;
            if (active && active.id === 'volume-text') return;
            var delta = Number(e.deltaY) * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1);
            if (!Number.isFinite(delta) || delta === 0) return;
            var adjustment = delta;
            if (Math.abs(delta) >= 15) {
                wheelRemainder = 0;
            } else {
                if (wheelRemainder && Math.sign(delta) !== Math.sign(wheelRemainder)) wheelRemainder = 0;
                wheelRemainder += delta;
                if (Math.abs(wheelRemainder) < 15) return;
                adjustment = wheelRemainder;
                wheelRemainder -= Math.sign(wheelRemainder) * 15;
            }
            var currentDb = Number(slider.value);
            var direction = adjustment > 0 ? -1 : 1;   // wheel down = quieter (popup.js)
            var nextDb = Math.min(normalizeDb(currentDb + direction), maxDb());
            if (nextDb === currentDb) return;
            e.preventDefault();
            setVolume(nextDb);
        }, { passive: false });

        muteBtn.addEventListener('click', toggleMute);
        normCheckbox.addEventListener('change', toggleNormalizer);
        monoCheckbox.addEventListener('change', toggleMono);
        rememberCheckbox.addEventListener('change', toggleRemember);
        activeCheckbox.addEventListener('change', toggleActive);
        hideOverlayBtn.addEventListener('click', function () { setOverlayVisible(false); });
        settingsBtn.addEventListener('click', function () {
            // Open the in-popup Advanced view (the extension's options-page
            // settings that apply to the userscript engine). The website link
            // lives inside the view.
            if (!open) setOpen(true);
            setView('advanced');
            syncAdvanced();
            try { advBack.focus({ preventScroll: true }); } catch (e) {}
        });

        // ---- advanced view --------------------------------------------------
        var view = 'main';
        function setView(v) {
            view = v;
            popupWrap.setAttribute('data-view', v);
            if (v === 'advanced') fitAdvancedPanel();
        }
        setView('main');

        // The advanced panel is capped at calc(100vh - 120px), but a button
        // dragged high on the page leaves less room than that — cap the panel
        // to the space actually available above the anchor so its top (and the
        // sticky Back header) never spills past the top of the viewport.
        function fitAdvancedPanel() {
            try {
                var hostRect = host.getBoundingClientRect();
                var spaceAbove = Math.max(220, hostRect.bottom - 60);
                var cap = Math.min(spaceAbove, window.innerHeight - 120);
                advRoot.style.maxHeight = Math.round(cap) + 'px';
            } catch (e) { /* keep the CSS cap */ }
        }
        fitAdvancedPanel();
        window.addEventListener('resize', fitAdvancedPanel);

        function safeVal(input, v) {
            // do not clobber an input the user is editing right now
            if (shadow.activeElement === input) return;
            input.value = v;
        }
        function syncAdvanced() {
            safeVal(advMode, normalizerConfig.mode);
            safeVal(advTarget, normalizerConfig.targetDb);
            safeVal(advBoost, normalizerConfig.maxBoostDb);
            safeVal(advCeiling, normalizerConfig.ceilingDb);
            safeVal(advResponse, normalizerConfig.responseMs);
            if (shadow.activeElement !== advTruePeak) advTruePeak.checked = !!normalizerConfig.experimentalTruePeak;
            if (shadow.activeElement !== advNormDefault) advNormDefault.checked = normalizerDefaultOn();
            var installed = engineReady;
            advEngine.textContent = installed
                ? 'Engine: active on this page \u2014 hook installed'
                : 'Engine: waiting (strict-CSP pages fall back within ~2 s)';
            syncAccess();
            syncDebug();
            renderMemoryList();
            renderDebugList();
        }
        advNormDefault.addEventListener('change', function () {
            // options.html "Normalize by default on sites without an override"
            // → cs.js:2347-2356 re-resolves the preference for this page
            store.set(NORMALIZER_DEFAULT_KEY, !!advNormDefault.checked);
            state.normalizerEnabled = resolveNormalizerEnabled(PAGE_URL);
            sendState();
            refresh();
        });
        function commitAdvanced() {
            var cfg = {
                mode: advMode.value === 'adaptive' ? 'adaptive' : 'music',
                targetDb: Math.max(-30, Math.min(-6, Math.round(normalizerNumber(advTarget.value, -16)))),
                maxBoostDb: Math.max(0, Math.min(24, Math.round(normalizerNumber(advBoost.value, 12)))),
                ceilingDb: Math.max(-6, Math.min(-0.1, normalizerNumber(advCeiling.value, -1))),
                responseMs: Math.max(100, Math.min(3000, Math.round(normalizerNumber(advResponse.value, 600)))),
                experimentalTruePeak: !!advTruePeak.checked
            };
            normalizerConfig = cfg;
            store.set('vc-normalizer-config', cfg);
            sendState();          // engine applies the new config live
            syncAdvanced();
        }
        [advMode, advTarget, advBoost, advCeiling, advResponse, advTruePeak].forEach(function (el) {
            el.addEventListener('change', commitAdvanced);
        });

        // ---- site access lists (options.html Blocked/Allowed Sites) ---------
        function normalizeAccessInput(raw) {
            var parsed = parseSiteLikeInput(raw);
            if (!parsed || parsed.file) return '';
            return parsed.domain + (parsed.port ? ':' + parsed.port : '') +
                parsed.path + (parsed.query ? '?' + parsed.query : '');
        }
        var accessStatusTimer = null;
        function showAccessStatus(text) {
            advSiteStatus.textContent = text;
            advSiteStatus.classList.remove('vc-empty');
            if (accessStatusTimer) clearTimeout(accessStatusTimer);
            accessStatusTimer = setTimeout(function () {
                advSiteStatus.textContent = '';
                advSiteStatus.classList.add('vc-empty');
            }, 4000);
        }
        function renderAccessList() {
            var entries = lists.whitelistMode ? lists.whitelist : lists.blocklist;
            advSiteList.replaceChildren();
            entries.forEach(function (entry) {
                var row = document.createElement('div');
                row.className = 'vc-adv-entry' + (entryMatchesUrl(entry, PAGE_URL) ? ' vc-current' : '');
                var name = document.createElement('span');
                name.textContent = entry;
                var parts = splitEntry(entry);
                name.title = parts && parts.path
                    ? 'Scoped to ' + parts.path + ' on ' + parts.domain + ' (and its subdomains)'
                    : 'Matches ' + (parts ? parts.domain : entry) + ' and its subdomains';
                var rm = document.createElement('button');
                rm.type = 'button';
                rm.className = 'vc-adv-remove';
                rm.textContent = '\u00d7';
                rm.setAttribute('aria-label', 'Remove ' + entry);
                rm.addEventListener('click', function () { removeAccessEntry(entry); });
                row.appendChild(name);
                row.appendChild(rm);
                advSiteList.appendChild(row);
            });
        }
        function syncAccess() {
            if (shadow.activeElement !== advListMode) {
                advListMode.value = lists.whitelistMode ? 'whitelist' : 'blacklist';
            }
            advAccessStatus.textContent = location.hostname + (excluded
                ? ' \u2014 blocked by the ' + (lists.whitelistMode ? 'whitelist (not listed)' : 'blocklist')
                : ' \u2014 active on this site');
            renderAccessList();
        }
        function applyAccessChange() {
            excluded = siteBlockedByLists();
            state.enabled = !excluded;
            sendState();
            syncAccess();
            refresh();
        }
        function addAccessEntry() {
            var entry = normalizeAccessInput(advSiteInput.value);
            var parts = splitEntry(entry);
            var domain = parts && parts.domain;
            var validHost = domain && domain.indexOf('*.') === 0 ? domain.slice(2) : domain;
            // parseSiteLikeInput semantics: single-label hosts (localhost,
            // intranet names) are valid — new URL("http://localhost") is.
            if (!validHost ||
                (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(validHost) &&
                    !/^\[[0-9a-f:.]+\]$/i.test(validHost))) {
                showAccessStatus('Enter a domain like example.com');
                return;
            }
            if (isPublicSuffixDomain(entry)) {
                showAccessStatus(entry + ' is a public suffix and cannot be added as a site entry.');
                return;
            }
            var target = lists.whitelistMode ? lists.whitelist : lists.blocklist;
            if (target.indexOf(entry) !== -1) {
                showAccessStatus(entry + ' is already in the list.');
                return;
            }
            target.push(entry);
            if (!persistLists()) {
                target.pop();
                applyAccessChange();
                showAccessStatus('Could not save - storage is unavailable.');
                return;
            }
            advSiteInput.value = '';
            applyAccessChange();
            showAccessStatus(entry + ' added to ' + (lists.whitelistMode ? 'allowed' : 'blocked') + ' sites.');
        }
        function removeAccessEntry(entry) {
            var previous = lists.whitelistMode ? lists.whitelist : lists.blocklist;
            if (lists.whitelistMode) {
                lists.whitelist = lists.whitelist.filter(function (e) { return e !== entry; });
            } else {
                lists.blocklist = lists.blocklist.filter(function (e) { return e !== entry; });
            }
            if (!persistLists()) {
                if (lists.whitelistMode) lists.whitelist = previous;
                else lists.blocklist = previous;
                applyAccessChange();
                showAccessStatus('Could not save - storage is unavailable.');
                return;
            }
            applyAccessChange();
        }
        advSiteAdd.addEventListener('click', addAccessEntry);
        advSiteInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); addAccessEntry(); }
        });
        advListMode.addEventListener('change', function () {
            var previousMode = lists.whitelistMode;
            lists.whitelistMode = advListMode.value === 'whitelist';
            if (!persistLists()) {
                lists.whitelistMode = previousMode;
                advListMode.value = previousMode ? 'whitelist' : 'blacklist';
                applyAccessChange();
                showAccessStatus('Could not save - storage is unavailable.');
                return;
            }
            applyAccessChange();
        });

        // ---- remembered profiles (options.html "Remembered Settings") ------
        function sortedMapKeys(map) {
            var keys = [];
            for (var k in map) {
                if (Object.prototype.hasOwnProperty.call(map, k)) keys.push(k);
            }
            keys.sort(function (a, b) { return String(a).localeCompare(String(b)); });
            return keys;
        }
        function makeChip(text, title) {
            var chip = document.createElement('span');
            chip.className = 'vc-adv-chip';
            chip.textContent = text;
            if (title) chip.title = title;
            return chip;
        }
        function makeRemoveButton(label, onRemove) {
            var rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'vc-adv-remove';
            rm.textContent = '\u00d7';
            rm.setAttribute('aria-label', label);
            rm.addEventListener('click', onRemove);
            return rm;
        }
        function renderMemoryList() {
            advMemoryList.replaceChildren();
            var map = readPrefixedMap(SITE_PREFIX);
            var keys = sortedMapKeys(map);
            if (!keys.length) {
                var empty = document.createElement('div');
                empty.className = 'vc-adv-empty';
                empty.textContent = 'No remembered settings';
                advMemoryList.appendChild(empty);
                return;
            }
            keys.forEach(function (key) {
                var entry = map[key];
                var row = document.createElement('div');
                row.className = 'vc-adv-entry' + (key === siteSettingsKey ? ' vc-current' : '');
                // rename = options.js/background.js "rename": the new key is
                // normalized with the query kept (Enter/blur commits)
                var name = document.createElement('input');
                name.type = 'text';
                name.className = 'vc-adv-rename';
                name.value = key;
                name.spellcheck = false;
                name.title = 'Rename remembered settings';
                name.setAttribute('aria-label', 'Rename remembered settings for ' + key);
                name.addEventListener('keydown', function (e) {
                    if (e.key === 'Enter') { e.preventDefault(); name.blur(); }
                });
                name.addEventListener('blur', function () {
                    var newKey = normalizeSiteEntryInput(name.value, true);
                    if (!newKey) {
                        alert('Site cannot be empty.');
                        name.value = key;
                        return;
                    }
                    if (newKey === key) { name.value = key; return; }
                    if (store.get(SITE_PREFIX + newKey, null)) {
                        alert('A remembered entry for that site/path already exists.');
                        name.value = key;
                        return;
                    }
                    var value = store.get(SITE_PREFIX + key, null);
                    if (value) {
                        store.set(SITE_PREFIX + newKey, value);
                        store.del(SITE_PREFIX + key);
                    }
                    reapplySettingsFromStorage();   // re-bind the current page
                    renderMemoryList();
                });
                var chips = document.createElement('span');
                chips.className = 'vc-adv-chips';
                var vol = entry && entry.volume !== undefined ? normalizeDb(entry.volume) : 0;
                chips.appendChild(makeChip((vol >= 0 ? '+' : '') + vol + ' dB', 'Remembered volume'));
                if (entry && entry.mono) chips.appendChild(makeChip('Mono', 'Mono down-mix remembered'));
                if (entry && entry.muted) chips.appendChild(makeChip('Muted', 'Mute remembered'));
                row.appendChild(name);
                row.appendChild(chips);
                row.appendChild(makeRemoveButton('Remove remembered settings for ' + key, function () {
                    store.del(SITE_PREFIX + key);
                    reapplySettingsFromStorage();
                    renderMemoryList();
                }));
                advMemoryList.appendChild(row);
            });
        }

        // ---- per-site debug overrides (options.html "Site Debug Overrides") -
        function renderDebugList() {
            advDebugList.replaceChildren();
            var map = readPrefixedMap(DEBUG_PREFIX);
            var keys = sortedMapKeys(map);
            if (!keys.length) {
                var empty = document.createElement('div');
                empty.className = 'vc-adv-empty';
                empty.textContent = 'No site debug overrides';
                advDebugList.appendChild(empty);
                return;
            }
            keys.forEach(function (key) {
                var cfg = normalizeDebugConfig(map[key]);
                var row = document.createElement('div');
                row.className = 'vc-adv-entry' + (key === HOST ? ' vc-current' : '');
                var name = document.createElement('span');
                name.textContent = key;
                var parts = splitSiteEntry(key);
                if (parts && !parts.file) {
                    name.title = parts.path
                        ? 'Scoped to ' + parts.path + ' on ' + parts.domain
                        : 'Applies to ' + parts.domain + ' and its subdomains';
                }
                var summary = document.createElement('span');
                summary.className = 'vc-adv-summary';
                var flags = [];
                if (cfg.debugMode) flags.push('Highlight');
                if (cfg.forceDrmCapture) flags.push('DRM');
                if (cfg.forceCorsCapture) flags.push('CORS');
                if (cfg.debugRouteMode !== 'auto') {
                    flags.push('Route: ' + (cfg.debugRouteMode === 'webaudio' ? 'WebAudio' : 'Native'));
                }
                summary.textContent = flags.length ? flags.join(', ') : 'All off';
                row.appendChild(name);
                row.appendChild(summary);
                row.appendChild(makeRemoveButton('Remove site debug override for ' + key, function () {
                    store.del(DEBUG_PREFIX + key);
                    reapplySettingsFromStorage();
                    renderDebugList();
                }));
                advDebugList.appendChild(row);
            });
        }

        // ---- debug overrides (options.html Debug section) --------------------
        function syncDebug() {
            if (shadow.activeElement !== advDbgHighlight) advDbgHighlight.checked = !!debugDefaults.debugMode;
            if (shadow.activeElement !== advForceDrm) advForceDrm.checked = !!debugDefaults.forceDrmCapture;
            if (shadow.activeElement !== advForceCors) advForceCors.checked = !!debugDefaults.forceCorsCapture;
            if (shadow.activeElement !== advRoute) advRoute.value = debugDefaults.debugRouteMode;
            advSiteDebugLabel.textContent = 'Override for this site \u2014 ' + location.hostname;
            advSiteDebug.checked = !!siteDebug;
            advSdControls.hidden = !siteDebug;
            advSdHighlight.checked = !!(siteDebug && siteDebug.debugMode);
            advSdDrm.checked = !!(siteDebug && siteDebug.forceDrmCapture);
            advSdCors.checked = !!(siteDebug && siteDebug.forceCorsCapture);
            advSdRoute.value = siteDebug ? siteDebug.debugRouteMode : 'auto';
        }
        function commitDebugDefaults() {
            debugDefaults = {
                debugMode: !!advDbgHighlight.checked,
                forceDrmCapture: !!advForceDrm.checked,
                forceCorsCapture: !!advForceCors.checked,
                debugRouteMode: (advRoute.value === 'webaudio' || advRoute.value === 'native') ? advRoute.value : 'auto'
            };
            store.set(DEBUG_DEFAULTS_KEY, debugDefaults);
            sendState();                                   // engine applies live
            applyDebugHighlight(effectiveDebugConfig().debugMode);
            syncDebug();
            refresh();      // route changes alter the boost-limit verdict
        }
        function commitSiteDebug() {
            siteDebug = {
                debugMode: !!advSdHighlight.checked,
                forceDrmCapture: !!advSdDrm.checked,
                forceCorsCapture: !!advSdCors.checked,
                debugRouteMode: (advSdRoute.value === 'webaudio' || advSdRoute.value === 'native') ? advSdRoute.value : 'auto'
            };
            store.set(DEBUG_SITE_KEY, siteDebug);
            sendState();
            applyDebugHighlight(effectiveDebugConfig().debugMode);
            syncDebug();
            renderDebugList();
            refresh();
        }
        [advDbgHighlight, advForceDrm, advForceCors, advRoute].forEach(function (el) {
            el.addEventListener('change', commitDebugDefaults);
        });
        [advSdHighlight, advSdDrm, advSdCors, advSdRoute].forEach(function (el) {
            el.addEventListener('change', commitSiteDebug);
        });
        advSiteDebug.addEventListener('change', function () {
            if (advSiteDebug.checked) {
                siteDebug = normalizeDebugConfig(null);
                store.set(DEBUG_SITE_KEY, siteDebug);
            } else {
                siteDebug = null;
                store.del(DEBUG_SITE_KEY);
            }
            sendState();
            applyDebugHighlight(effectiveDebugConfig().debugMode);
            syncDebug();
            renderDebugList();
            refresh();
        });
        advBack.addEventListener('click', function () {
            setView('main');
            try { slider.focus({ preventScroll: true }); } catch (e) {}
        });
        // engine status is async (CSP fallback) — refresh it while visible
        setInterval(function () {
            if (!open || view !== 'advanced') return;
            var installed = engineReady;
            advEngine.textContent = installed
                ? 'Engine: active on this page \u2014 hook installed'
                : 'Engine: waiting (strict-CSP pages fall back within ~2 s)';
        }, 1000);
        // Reset all data (two-click confirm; GM_listValues when available)
        var resetArmed = false, resetTimer = null;
        advResetAll.addEventListener('click', function () {
            if (!resetArmed) {
                resetArmed = true;
                advResetAll.textContent = 'Sure? Click again';
                clearTimeout(resetTimer);
                resetTimer = setTimeout(function () {
                    resetArmed = false; advResetAll.textContent = 'Reset all data';
                }, 3500);
                return;
            }
            var n = 0;
            try {
                // Reset-all deletes only this extension's own GM keys — prefixes
                // vc-site:/vc-normalizer:/vc-debug:/vc-excluded: plus the exact
                // non-prefixed keys below. Other userscripts' GM data on this
                // domain is never touched.
                gmKeys().forEach(function (k) {
                    if (k.indexOf(SITE_PREFIX) === 0 || k.indexOf(NORMALIZER_PREFIX) === 0 ||
                        k.indexOf(DEBUG_PREFIX) === 0 || k.indexOf('vc-excluded:') === 0 ||
                        k === LISTS_KEY || k === 'vc-normalizer-config' || k === NORMALIZER_DEFAULT_KEY ||
                        k === DEBUG_DEFAULTS_KEY || k === 'vc-btn-pos' || k === 'vc-first-run') {
                        store.del(k); n++;
                    }
                });
            } catch (e) {}
            // live state back to fresh-install values
            remembered = false;
            siteSettingsKey = '';
            siteSettings = null;
            lists = { blocklist: [], whitelist: [], whitelistMode: false };
            debugDefaults = normalizeDebugConfig(null);
            siteDebug = null;
            applyDebugHighlight(false);
            excluded = siteBlockedByLists();
            state.enabled = true; state.dB = 0; state.mono = false;
            state.muted = false; state.normalizerEnabled = false;
            normalizerConfig = DEFAULT_NORMALIZER_CONFIG;
            sendState();
            refresh();
            syncAdvanced();
            advDataNote.textContent = n + ' entries cleared. Reload pages to see the first-run intro again.';
            resetArmed = false;
            advResetAll.textContent = 'Reset \u2713';
            setTimeout(function () { advResetAll.textContent = 'Reset all data'; }, 2500);
        });

        // ---- open/close -------------------------------------------------------
        // The class goes on the ANCHOR (popupWrap): FLOATING_CSS raises the
        // anchor from opacity:0 — toggling a class on the child popup can
        // never make it visible (the parent would stay at opacity:0).
        var open = false;
        var overlayVisible = true;
        function setOverlayVisible(visible) {
            overlayVisible = Boolean(visible);
            host.style.display = overlayVisible ? '' : 'none';
            if (!overlayVisible) setOpen(false);
            return overlayVisible;
        }
        function toggleOverlayVisibility() { return setOverlayVisible(!overlayVisible); }
        function setOpen(v) {
            open = v;
            popupWrap.classList.toggle('vc-tm-open', open);
            // Keep the popup operable even if the page's CSP blocks both
            // injected and constructable Shadow DOM stylesheets.
            if (styleFailureReported) {
                popupWrap.style.opacity = open ? '1' : '0';
                popupWrap.style.pointerEvents = open ? 'auto' : 'none';
                popupWrap.style.transform = open ? 'none' : 'translateY(6px)';
            }
            if (open) {
                refresh();
                try { slider.focus({ preventScroll: true }); } catch (e) {}
            } else {
                setView('main');   // next open starts at the volume view
            }
        }
        btn.addEventListener('click', function (e) {
            e.stopPropagation();
            if (btn.dataset.dragged) return;   // this click just ended a drag
            setOpen(!open);
        });
        document.addEventListener('click', function (e) {
            if (!open) return;
            if (e.composedPath().indexOf(host) === -1) setOpen(false);
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && open) setOpen(false);
        });

        // ---- drag (button) ----------------------------------------------------
        // Anchor the drag to the pointer-down position. Re-measuring the
        // element and writing persistent storage on every pointermove creates
        // a feedback loop: layout/storage work can lag behind the pointer,
        // making the button appear to rubber-band or catch up in bursts.
        var drag = null;
        function finishDrag(e) {
            if (!drag || (e && e.pointerId !== drag.pointerId)) return;
            var completed = drag;
            drag = null;
            host.classList.remove('vc-tm-dragging');
            if (completed.moved) {
                btn.dataset.dragged = '1';
                // Persist once, after the final visual position is committed.
                store.set('vc-btn-pos', { right: completed.right, bottom: completed.bottom });
                setTimeout(function () { delete btn.dataset.dragged; }, 50);
            }
        }
        btn.addEventListener('pointerdown', function (e) {
            if (e.button !== 0 || drag) return;
            var rect = host.getBoundingClientRect();
            drag = {
                pointerId: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                startRight: window.innerWidth - rect.right,
                startBottom: window.innerHeight - rect.bottom,
                right: window.innerWidth - rect.right,
                bottom: window.innerHeight - rect.bottom,
                width: rect.width,
                height: rect.height,
                moved: false
            };
        });
        window.addEventListener('pointermove', function (e) {
            if (!drag || e.pointerId !== drag.pointerId) return;
            var dx = e.clientX - drag.startX;
            var dy = e.clientY - drag.startY;
            if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 6) return;
            drag.moved = true;
            host.classList.add('vc-tm-dragging');
            var maxRight = Math.max(4, window.innerWidth - drag.width - 4);
            var maxBottom = Math.max(4, window.innerHeight - drag.height - 4);
            drag.right = Math.max(4, Math.min(maxRight, drag.startRight - dx));
            drag.bottom = Math.max(4, Math.min(maxBottom, drag.startBottom - dy));
            host.style.right = drag.right + 'px';
            host.style.bottom = drag.bottom + 'px';
        });
        window.addEventListener('pointerup', finishDrag);
        window.addEventListener('pointercancel', finishDrag);
        window.addEventListener('blur', function () { finishDrag(); });


        // restore position
        var pos = store.get('vc-btn-pos', null);
        if (pos && typeof pos.right === 'number' && typeof pos.bottom === 'number') {
            host.style.right = Math.max(4, pos.right) + 'px';
            host.style.bottom = Math.max(4, pos.bottom) + 'px';
        }

        // ---- fullscreen adoption ---------------------------------------------
        // When the page enters fullscreen (YouTube player etc.) everything
        // outside the fullscreen element is hidden — including this host. Move
        // the host INTO the fullscreen element so the button and popup stay
        // usable while watching, and back to <html> when fullscreen exits.
        // Media elements cannot render children, so those are skipped.
        function adoptFullscreen() {
            try {
                var fs = document.fullscreenElement || document.webkitFullscreenElement;
                if (fs && fs.appendChild) {
                    var tag = (fs.tagName || '').toLowerCase();
                    var canHoldChildren = tag !== 'video' && tag !== 'audio' && tag !== 'canvas'
                        && tag !== 'img' && tag !== 'picture' && tag !== 'iframe' && tag !== 'object';
                    if (canHoldChildren && fs !== host.parentNode) fs.appendChild(host);
                } else if (!fs && host.parentNode !== document.documentElement) {
                    document.documentElement.appendChild(host);
                }
                guardStyle();
            } catch (e) { /* page blocked the move — stay put */ }
        }
        document.addEventListener('fullscreenchange', adoptFullscreen);
        document.addEventListener('webkitfullscreenchange', adoptFullscreen);
        adoptFullscreen();   // in case the UI was built while already fullscreen
        // The fullscreen element can be REPLACED while the host lives inside
        // it (SPA players rebuild their DOM on navigation in fullscreen) —
        // the host would be dropped with the old subtree and the GUI would
        // vanish for the rest of the page's life. Heartbeat re-attach.
        setInterval(function () {
            try {
                if (!document.contains(host)) {
                    var target = document.documentElement || document.body;
                    if (target) target.appendChild(host);
                }
                guardStyle();
            } catch (e) { /* page blocked the move — retry next tick */ }
        }, 2000);

        // ---- one-time attention pulse (first run after install/update) -----
        function pulseButton() {
            btn.classList.remove('vc-tm-pulse');
            void btn.offsetWidth;            // restart the animation
            btn.classList.add('vc-tm-pulse');
            setTimeout(function () { btn.classList.remove('vc-tm-pulse'); }, 1700);
        }

        // ---- meter (125 ms paint throttle, like popup.js) ---------------------
        meterListeners.push(function (m) {
            var now = Date.now();
            if (now - lastMeterPaint < 125 || !open) return;
            lastMeterPaint = now;
            var peakDb = Number.isFinite(m.peakDb) ? m.peakDb : -Infinity;
            var clamped = Number.isFinite(peakDb) ? Math.max(-60, Math.min(0, peakDb)) : -60;
            meterFill.style.width = (((clamped + 60) / 60) * 100).toFixed(2) + '%';
            meterText.textContent = formatMeterDb(peakDb);
            meterEl.setAttribute('aria-valuenow', clamped.toFixed(1));
            var shown = Number.isFinite(m.normalizerGainDb) ? m.normalizerGainDb : 0;
            normGain.textContent = 'Gain ' + (shown >= 0 ? '+' : '') + shown.toFixed(1) + ' dB';
            // popup.js:548 — the peak warning needs Normalize enabled AND
            // available (any boost-limit verdict hides it)
            peakWarn.classList.toggle('hidden',
                !(state.normalizerEnabled && normalizerAvailability().available && Number.isFinite(peakDb) && peakDb >= -0.3));
        });

        // ---- refresh (badge + controls) ---------------------------------------
        function refresh() {
            // Re-read the hook's published aggregate directly without losing
            // restrictions reported upward by active child iframes.
            var prevRestriction = engineRestriction;
            readLocalRestrictionFromDataset();
            engineRestriction = getAggregateRestriction();
            if (engineRestriction !== prevRestriction) sendState();
            var active = state.enabled;
            var m = maxDb();
            var shown = displayDb();

            // badge (background.js semantics)
            if (state.muted) {
                badge.textContent = 'MUTE'; badge.className = 'vc-tm-badge vc-tm-badge-red';
            } else if (shown > 0) {
                badge.textContent = '+' + shown; badge.className = 'vc-tm-badge vc-tm-badge-green';
            } else if (shown < 0) {
                badge.textContent = String(shown); badge.className = 'vc-tm-badge vc-tm-badge-red';
            } else {
                badge.textContent = '0'; badge.className = 'vc-tm-badge vc-tm-badge-gray';
            }
            badge.style.display = (state.muted || shown !== 0) ? '' : 'none';

            content.classList.toggle('excluded-site', !active);
            content.classList.toggle('is-muted', state.muted);
            exclusionMsg.classList.toggle('hidden', active);
            if (lists.whitelistMode) {
                exclusionDetail.textContent = location.hostname + ' is not on the allowed-sites list. Toggle Active, or add it under Settings → Site access, to reactivate.';
            } else {
                // popup.js v6.15: name the entry that keeps the site off (and
                // count extras) so the user knows exactly what to remove.
                var blocking = entriesMatchingUrl(lists.blocklist, PAGE_URL);
                var entryNote = blocking.length
                    ? ' (matched your blocklist entry "' + blocking[0] + '"'
                        + (blocking.length > 1 ? ' and ' + (blocking.length - 1) + ' more' : '') + ')'
                    : '';
                exclusionDetail.textContent = location.hostname + entryNote + ' is on the blocked-sites list. Toggle Active, or remove it under Settings → Site access, to reactivate.';
            }

            slider.value = String(shown);
            slider.max = String(m);
            slider.style.setProperty('--vc-range-steps', String(Math.max(1, m - MIN_DB)));
            slider.disabled = !active;

            volumeText.value = (shown >= 0 ? '+' : '') + shown;
            volumeText.disabled = !active;

            muteBtn.classList.toggle('muted', state.muted);
            muteLabel.textContent = state.muted ? 'Unmute' : 'Mute';
            muteBtn.disabled = !active;

            // ---- boost-limit verdicts (popup.js applyAudioControlState) ----
            var limit = currentLimitation();
            // popup.js:583-588 — the note carries the verdict text plus the
            // Normalize addendum while the normalizer is also unavailable
            // (any boost-limit verdict makes it unavailable).
            limitNote.classList.toggle('hidden', !(limit.boostLimited && active));
            if (limit.boostLimited) {
                limitNote.textContent = limit.note +
                    ' Normalize is also unavailable until compatible WebAudio playback resumes.';
            }
            boostWarning.classList.toggle('hidden', !(shown >= 6 && active));

            var monoAvail = monoAvailability();
            var normAvail = normalizerAvailability();
            // popup.js applyNormalizerState: the preference stays checked but
            // changes are blocked; the explanation (4-way reason + the
            // "will resume" suffix while enabled-but-unavailable) is shown.
            normCheckbox.checked = state.normalizerEnabled;
            normCheckbox.disabled = !normAvail.available || !active;
            normCheckbox.setAttribute('aria-disabled', String(!normAvail.available));
            var normMessage = normalizerUnavailableMessage(normAvail.reason);
            var normExplanation = state.normalizerEnabled && !normAvail.available
                ? normMessage + ' Your saved Normalize preference will resume when supported audio plays.'
                : normMessage;
            normNote.classList.toggle('hidden', normAvail.available || !active);
            if (!normAvail.available) normNote.textContent = normExplanation;
            normDetails.hidden = !(state.normalizerEnabled && normAvail.available);
            if (normPanel) normPanel.classList.toggle('is-unavailable', !normAvail.available);
            if (normSwitchLabel) {
                normSwitchLabel.title = normAvail.available
                    ? 'Automatically even out loud and quiet audio'
                    : normExplanation;
            }

            // popup.js applyMonoAvailability: 5-way reason text on the label
            monoCheckbox.checked = state.mono;
            monoCheckbox.disabled = !monoAvail.available || !active;
            monoCheckbox.setAttribute('aria-disabled', String(!monoAvail.available));
            if (monoLabel) {
                monoLabel.classList.toggle('is-disabled', !monoAvail.available);
                monoLabel.title = monoAvail.available
                    ? 'Toggle Mono Audio'
                    : monoUnavailableMessage(monoAvail.reason);
            }
            rememberCheckbox.checked = remembered;
            activeCheckbox.checked = active;
        }
        refresh();

        var mountTarget = document.documentElement || document.body;
        if (!mountTarget) throw new Error('Document root is not available yet');
        mountTarget.appendChild(host);
        guardStyle();
        return {
            refresh: refresh,
            setOpen: setOpen,
            setView: setView,
            pulse: pulseButton,
            isOpen: function () { return open; },
            setOverlayVisible: setOverlayVisible,
            toggleOverlayVisibility: toggleOverlayVisibility,
            syncIfVisible: function () {
                if (open && view === 'advanced') syncAdvanced();
            },
            showAccess: function () {
                setView('advanced');
                syncAdvanced();
                try { advListMode.focus({ preventScroll: true }); } catch (e) {}
            }
        };
    }

    // Floating close ball: child of the anchor, centred on the popup's
    // top-right corner. Purely absolute — no flow, no reserved space, so
    // the volume slider and switch rows keep their normal size/centring.
    var HIDE_OVERLAY_HTML =
        '<button id="hide-overlay" class="settings" type="button" aria-label="Hide Volume Control overlay" title="Hide overlay (Alt+Shift+H)">' +
        '  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A10.8 10.8 0 0 1 12 5c5 0 9 5 9 7a9.8 9.8 0 0 1-2.1 3.1M6.2 6.2C3.8 7.8 3 10.2 3 12c0 1.2 1.4 3.2 3.6 4.7A10.6 10.6 0 0 0 12 19c1.1 0 2.2-.2 3.2-.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>';

    // popup.html markup (extension classes, popup.css-driven)
    var POPUP_HTML =
        '<div class="vc-popup vc-main" role="dialog" aria-label="Volume Control popup">' +
        '  <div id="popup-content" class="">' +
        '    <div class="exclusion-message hidden">' +
        '      <div class="exclusion-title">Volume Control is disabled for this site.</div>' +
        '      <div class="exclusion-detail"></div>' +
        '    </div>' +
        '    <div class="top-controls">' +
        '      <input type="range" id="volume-slider" min="-32" max="32" step="1" aria-label="Volume control"' +
        '        aria-describedby="volume-limit-note volume-boost-warning" title="Volume control (Alt+Shift+Up/Down to adjust)"/>' +
        '      <p id="volume-limit-note" class="volume-limit-note hidden" role="status">' +
        '        Boosting, mono, and Normalize may be unavailable on DRM/CORS-restricted media because the browser only allows fallback volume control. You can still lower volume and mute.' +
        '      </p>' +
        '      <p id="volume-boost-warning" class="volume-limit-note hidden" role="note">' +
        '        Large positive volume boosts can distort loud audio; the compressor is not a guaranteed true-peak limiter.' +
        '      </p>' +
        '      <div class="volume-row">' +
        '        <button id="mute-btn" class="mute-btn" type="button" title="Mute/Unmute" aria-label="Mute or unmute audio">' +
        '          <svg class="mute-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
        '            <path class="speaker-shape" d="M3 9v6h4l5 5V4L7 9H3z"/>' +
        '            <path class="wave-shape" d="M14 8a5 5 0 0 1 0 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
        '            <path class="wave-shape" d="M16.5 5.5a9 9 0 0 1 0 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
        '            <line class="mute-x" x1="3" y1="3" x2="21" y2="21" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' +
        '          </svg>' +
        '          <span class="mute-label">Mute</span>' +
        '        </button>' +
        '        <span class="volume-display">' +
        '          <input type="text" id="volume-text" inputmode="numeric" aria-label="Volume in decibels"/>' +
        '          <span class="volume-unit" aria-hidden="true">dB</span>' +
        '        </span>' +
        '      </div>' +
        '      <div class="normalizer-panel">' +
        '        <div class="normalizer-header">' +
        '          <label class="switch-container normalizer-switch" for="normalizer-checkbox"' +
        '            title="Automatically even out loud and quiet audio">' +
        '            <div class="switch"><input type="checkbox" id="normalizer-checkbox"/><span class="slider"></span></div>' +
        '            <span class="label-text">Normalize</span>' +
        '          </label>' +
        '        </div>' +
        '        <p id="normalizer-note" class="normalizer-note hidden" role="status"></p>' +
        '        <div id="normalizer-details" class="normalizer-details" hidden>' +
        '          <div class="normalizer-detail-header">' +
        '            <span id="normalizer-gain" class="normalizer-gain" aria-live="polite">Gain +0.0 dB</span>' +
        '          </div>' +
        '          <div class="peak-meter-row">' +
        '            <div class="peak-meter" role="meter" aria-label="Output peak level" aria-valuemin="-60" aria-valuemax="0" aria-valuenow="-60">' +
        '              <div id="peak-meter-fill" class="peak-meter-fill" style="width:0%"></div>' +
        '              <div class="peak-meter-ceiling" title="\u22121 dBFS reference mark, not a hard ceiling"></div>' +
        '            </div>' +
        '            <span id="peak-meter-text" class="peak-meter-text">\u2212\u221E dBFS</span>' +
        '          </div>' +
        '          <p id="peak-safety-warning" class="normalizer-note hidden" role="note">' +
        '            Output sample peaks are near digital full scale. Inter-sample peaks may be higher; lower manual boost if you hear distortion.' +
        '          </p>' +
        '        </div>' +
        '      </div>' +
        '    </div>' +
        '    <div class="bot-controls">' +
        '      <div class="left">' +
        '        <label class="switch-container" for="mono-checkbox" title="Toggle Mono Audio">' +
        '          <div class="switch"><input type="checkbox" id="mono-checkbox"/><span class="slider"></span></div>' +
        '          <span class="label-text">Mono</span>' +
        '        </label>' +
        '        <label class="switch-container" for="remember-checkbox" title="Remember volume for this site">' +
        '          <div class="switch"><input type="checkbox" id="remember-checkbox"/><span class="slider"></span></div>' +
        '          <span class="label-text">Remember</span>' +
        '        </label>' +
        '      </div>' +
        '      <div class="right">' +
        '        <label class="switch-container" for="enable-checkbox" title="Enable/Disable on this site">' +
        '          <div class="switch"><input type="checkbox" id="enable-checkbox"/><span class="slider"></span></div>' +
        '          <span class="label-text">Active</span>' +
        '        </label>' +
        '        <button id="settings" class="settings" type="button" aria-label="Open advanced options">Settings</button>' +
        '      </div>' +
        '    </div>' +
        '  </div>' +
        '</div>';

    // advanced-options view (the extension options.html settings that apply
    // to the userscript engine — verbatim labels, ranges and units)
    var ADVANCED_HTML =
        '<div class="vc-popup vc-advanced" role="dialog" aria-label="Advanced options">' +
        '  <div class="vc-adv-head">' +
        '    <button class="vc-adv-back" type="button" aria-label="Back to volume controls">\u2039 Back</button>' +
        '    <span class="vc-adv-title">Advanced options</span>' +
        '    <a class="vc-adv-site" href="https://chaython.github.io/volumecontrol/" target="_blank" rel="noreferrer">Website \u2197</a>' +
        '  </div>' +
        '  <div class="vc-adv-body">' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Normalizer</div>' +
        '      <label class="vc-adv-check"><input type="checkbox" id="adv-normalizer-default"/>' +
        '        <span>Normalize by default on sites without an override</span></label>' +
        '      <label class="vc-adv-row"><span>Normalization style</span>' +
        '        <select id="adv-mode">' +
        '          <option value="music">Music \u2014 preserve song dynamics (recommended)</option>' +
        '          <option value="adaptive">Adaptive \u2014 faster speech/video leveling</option>' +
        '        </select></label>' +
        '      <div class="vc-adv-grid">' +
        '        <label class="vc-adv-field"><span>Target loudness</span>' +
        '          <input type="number" id="adv-target" min="-30" max="-6" step="1" inputmode="decimal"/><em>dBFS RMS</em></label>' +
        '        <label class="vc-adv-field"><span>Maximum auto boost</span>' +
        '          <input type="number" id="adv-boost" min="0" max="24" step="1" inputmode="decimal"/><em>dB</em></label>' +
        '        <label class="vc-adv-field"><span>Compressor threshold</span>' +
        '          <input type="number" id="adv-ceiling" min="-6" max="-0.1" step="0.1" inputmode="decimal"/><em>dBFS</em></label>' +
        '        <label class="vc-adv-field"><span>Response speed (Adaptive)</span>' +
        '          <input type="number" id="adv-response" min="100" max="3000" step="50" inputmode="numeric"/><em>ms</em></label>' +
        '      </div>' +
        '      <label class="vc-adv-check"><input type="checkbox" id="adv-truepeak"/>' +
        '        <span>Experimental true-peak limiter (opt-in)</span></label>' +
        '      <div class="vc-adv-hint">Honored only by the extension\u2019s isolated fallback route (mainly Firefox); no effect on the page-engine route this script uses \u2014 identical to the extension\u2019s behavior on Chrome.</div>' +
        '      <div class="vc-adv-hint">Defaults: Music style, \u221216 dBFS RMS target, +12 dB max auto boost, \u22121 dBFS compressor threshold. Response speed applies to Adaptive style. Changes apply live to every site using Normalize.</div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Site access</div>' +
        '      <div class="vc-adv-row"><span>List mode</span>' +
        '        <select id="adv-list-mode" aria-label="List mode">' +
        '          <option value="blacklist">Blacklist — block listed sites</option>' +
        '          <option value="whitelist">Whitelist — allow only listed sites</option>' +
        '        </select></div>' +
        '      <div class="vc-adv-row"><span id="adv-access-status"></span></div>' +
        '      <div class="vc-adv-addrow">' +
        '        <input type="text" id="adv-site-input" placeholder="example.com" aria-label="Site domain to add" spellcheck="false"/>' +
        '        <button id="adv-site-add" class="vc-adv-add" type="button">Add site</button>' +
        '      </div>' +
        '      <div id="adv-site-status" class="vc-adv-status vc-empty" role="status"></div>' +
        '      <div id="adv-site-list" class="vc-adv-list"></div>' +
        '      <div class="vc-adv-hint">Blacklist: listed sites are skipped entirely (native volume only). Whitelist: only listed sites run Volume Control. Entries match subdomains; an optional path (with * wildcards, e.g. example.com/videos/*) scopes the entry, and the popup’s Active toggle edits the same list for this site.</div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Remembered settings</div>' +
        '      <div class="vc-adv-hint">Saved volume, mono and mute per site or URL path. A path such as example.com/videos applies to that path and its descendants; a renamed key may carry a query (youtube.com/watch?v=abc) for an exact query-scoped profile. Rename commits on Enter or blur.</div>' +
        '      <div id="adv-memory-list" class="vc-adv-list"></div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Debug overrides</div>' +
        '      <label class="vc-adv-check"><input type="checkbox" id="adv-debug-highlight"/>' +
        '        <span>Show Debug Highlight — green border around hooked video elements</span></label>' +
        '      <label class="vc-adv-check"><input type="checkbox" id="adv-force-drm"/>' +
        '        <span>Force DRM Audio Capture (Debug Only)</span></label>' +
        '      <div class="vc-adv-hint vc-adv-warn">Warning: disables DRM/EME safety checks and forces protected media through WebAudio. This can mute audio or break playback. Reload the tab after changing.</div>' +
        '      <label class="vc-adv-check"><input type="checkbox" id="adv-force-cors"/>' +
        '        <span>Skip CORS Media Guard (Debug Only)</span></label>' +
        '      <div class="vc-adv-hint vc-adv-warn">Warning: attempts WebAudio capture for cross-origin media; browsers may output silence for tainted media.</div>' +
        '      <div class="vc-adv-row"><span>HTML media route</span>' +
        '        <select id="adv-route" aria-label="HTML media route override">' +
        '          <option value="auto">Automatic (recommended)</option>' +
        '          <option value="webaudio">Force WebAudio / GainNode</option>' +
        '          <option value="native">Force native volume fallback</option>' +
        '        </select></div>' +
        '      <label class="vc-adv-check"><input type="checkbox" id="adv-site-debug"/>' +
        '        <span id="adv-site-debug-label">Override for this site</span></label>' +
        '      <div id="adv-site-debug-controls" class="vc-adv-sitebox" hidden>' +
        '        <label class="vc-adv-check"><input type="checkbox" id="adv-sd-highlight"/><span>Highlight</span></label>' +
        '        <label class="vc-adv-check"><input type="checkbox" id="adv-sd-drm"/><span>DRM</span></label>' +
        '        <label class="vc-adv-check"><input type="checkbox" id="adv-sd-cors"/><span>CORS</span></label>' +
        '        <select id="adv-sd-route" aria-label="Route override for this site">' +
        '          <option value="auto">Route: Auto</option>' +
        '          <option value="webaudio">Route: WebAudio</option>' +
        '          <option value="native">Route: Native</option>' +
        '        </select>' +
        '      </div>' +
        '      <div class="vc-adv-hint">Applies live to the engine on every open tab. Per-site overrides persist independently; DRM/CORS force when either the default or the site override is on.</div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Site debug overrides</div>' +
        '      <div class="vc-adv-hint">Every stored per-site override, independent from Remembered Settings. Removing one restores the global defaults for that site.</div>' +
        '      <div id="adv-debug-list" class="vc-adv-list"></div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Engine</div>' +
        '      <div class="vc-adv-row"><span id="adv-engine-status">Engine: \u2026</span></div>' +
        '      <div class="vc-adv-hint">The audio engine is the extension\u2019s real page-audio-hook.js. On strict-CSP sites the inline install is blocked and it falls back automatically \u2014 nothing to configure.</div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Keyboard shortcuts</div>' +
        '      <div class="vc-shortcut"><span>Increase volume by 1 dB</span><span class="vc-adv-keys">' +
        '<kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>\u2191</kbd></span></div>' +
        '      <div class="vc-shortcut"><span>Decrease volume by 1 dB</span><span class="vc-adv-keys">' +
        '<kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>\u2193</kbd></span></div>' +
        '      <div class="vc-shortcut"><span>Reset volume to 0 dB</span><span class="vc-adv-keys">' +
        '<kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>0</kbd></span></div>' +
        '      <div class="vc-shortcut"><span>Toggle mono audio</span><span class="vc-adv-keys">' +
        '<kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>M</kbd></span></div>' +
        '      <div class="vc-shortcut"><span>Toggle mute</span><span class="vc-adv-keys">' +
        '<kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>U</kbd></span></div>' +
        '      <div class="vc-shortcut"><span>Open volume control</span><span class="vc-adv-keys">' +
        '<kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>P</kbd></span></div>' +
        '<div class="vc-shortcut"><span>Show or hide the floating overlay</span><span class="vc-adv-keys"><kbd>Alt</kbd><i>+</i><kbd>Shift</kbd><i>+</i><kbd>H</kbd></span></div>' +
        '      <div class="vc-adv-hint">The userscript\u2019s page-level keybindings. The extension\u2019s global commands work browser-wide; a userscript can only listen on the focused page (and its toggle-mute command has no default key \u2014 U is this script\u2019s choice).</div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">Data</div>' +
        '      <div class="vc-adv-row vc-adv-data"><span id="adv-data-note">Sites, remembered volumes, positions, access lists, debug overrides.</span>' +
        '        <button id="adv-reset-all" class="vc-adv-danger" type="button">Reset all data</button></div>' +
        '    </div>' +
        '    <div class="vc-adv-section">' +
        '      <div class="vc-adv-h">About</div>' +
        '      <div class="vc-adv-row vc-adv-about"><span>About Volume Control <strong>v__VERSION__</strong></span>' +
        '        <a class="vc-adv-site" href="https://chaython.github.io/volumecontrol/" target="_blank" rel="noreferrer">chaython.github.io/volumecontrol \u2197</a></div>' +
        '      <div class="vc-adv-hint">Open Source project hosted on GitHub. Developed by Chaython.</div>' +
        '    </div>' +
        '  </div>' +
        '</div>';

    // floating-host additions (button + positioning of the popup itself).
    // The host (0x0, fixed, 18px from the corner, max z-index) is the single
    // positioning context: the button and the popup anchor are absolute
    // inside it, so the 18px margin, the saved drag position (host style) and
    // the popup offset all move together. The open state lives on the ANCHOR
    // (.vc-popup-anchor.vc-tm-open): a parent with opacity:0 hides the whole
    // subtree, so the class must raise the anchor itself, and closed-state
    // pointer-events:none inherits down (an invisible popup must not swallow
    // page clicks).
    var FLOATING_CSS = [
        '.vc-tm-btn{position:absolute;right:0;bottom:0;width:42px;height:42px;border-radius:50%;',
        'border:1px solid rgba(0,0,0,.15);background:#fff;color:#333;box-shadow:0 2px 10px rgba(0,0,0,.25);',
        'cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;',
        'transition:transform .12s ease,box-shadow .12s ease;}',
        '.vc-tm-btn:hover{transform:scale(1.06);box-shadow:0 4px 14px rgba(0,0,0,.3);}',
        '.vc-tm-dragging .vc-tm-btn,.vc-tm-dragging .vc-tm-btn:hover{transition:none;transform:none;cursor:grabbing;}',
        '.vc-tm-btn:active{transform:scale(.97);}',
        '.vc-tm-badge{position:absolute;top:-7px;right:-7px;min-width:20px;height:18px;padding:0 5px;',
        'border-radius:9px;font:bold 11px/18px "Segoe UI",Tahoma,sans-serif;color:#fff;',
        'box-shadow:0 1px 3px rgba(0,0,0,.35);letter-spacing:.2px;}',
        '.vc-tm-badge-green{background:#2e7d32;}',
        '.vc-tm-badge-red{background:#c62828;}',
        '.vc-tm-badge-gray{background:#5f6368;}',
        '.vc-popup-anchor{position:absolute;right:0;bottom:52px;width:420px;max-width:calc(100vw - 24px);',
        'pointer-events:none;opacity:0;transform:translateY(6px) scale(.98);',
        'transition:opacity .14s ease,transform .14s ease;}',
        '.vc-popup-anchor.vc-tm-open{opacity:1;transform:translateY(0) scale(1);pointer-events:auto;}',
        '.vc-popup-anchor .vc-popup{box-shadow:0 12px 40px rgba(0,0,0,.35);',
        'border-radius:8px;overflow:hidden;}',
        // Close ball centred on the anchor's top-right corner: half on the
        // popup, half floating over the page. No layout impact.
        '.vc-popup-anchor > #hide-overlay{position:absolute;top:-14px;right:-14px;z-index:3;',
        'width:28px;height:28px;min-height:0;padding:0;margin:0;border-radius:50%;',
        'display:flex;align-items:center;justify-content:center;text-decoration:none;',
        'background:#fff;color:#333;border:1px solid rgba(0,0,0,.15);',
        'box-shadow:0 2px 10px rgba(0,0,0,.25);cursor:pointer;}',
        '.vc-popup-anchor > #hide-overlay:hover{background:#f1f3f4;opacity:1;}',
        '@media (prefers-color-scheme:dark){.vc-popup-anchor > #hide-overlay{background:#202124;color:#e8eaed;border-color:rgba(255,255,255,.2);}}',
        '@media (max-width:480px){.vc-popup-anchor{width:calc(100vw - 24px);}}',
        '@media (prefers-color-scheme:dark){.vc-tm-btn{background:#202124;color:#e8eaed;border-color:rgba(255,255,255,.2);}}',
        '@keyframes vc-tm-pulse{0%{transform:scale(1);}45%{transform:scale(1.16);',
        'box-shadow:0 6px 26px rgba(0,0,0,.4);}100%{transform:scale(1);}}',
        '.vc-tm-btn.vc-tm-pulse{animation:vc-tm-pulse 1.3s ease 1;}',
        // popup.css touch block (hover:none + pointer:coarse), scoped to the
        // floating popup: the extension targets html/body/#popup-content of
        // the popup page — here the popup root and its content play those
        // roles. Same 44px targets, track/thumb sizes and touch-action.
        '@media (hover:none) and (pointer:coarse){',
        '.vc-popup-anchor .vc-popup{width:100%;min-width:0;max-width:100%;box-sizing:border-box;}',
        '.vc-popup-anchor .vc-popup #popup-content{width:100%;box-sizing:border-box;}',
        '.vc-popup-anchor .vc-popup .top-controls{padding:8px 12px 0;margin-bottom:12px;}',
        '.vc-popup-anchor .vc-popup .bot-controls{padding:0 12px 12px;gap:12px;flex-wrap:wrap;margin-bottom:0;}',
        '.vc-popup-anchor .vc-popup .left,.vc-popup-anchor .vc-popup .right{gap:12px;flex-wrap:wrap;}',
        '.vc-popup-anchor .vc-popup .right{margin-left:auto;}',
        '.vc-popup-anchor .vc-popup .switch-container,.vc-popup-anchor .vc-popup .settings,',
        '.vc-popup-anchor .vc-popup .mute-btn{min-height:44px;}',
        '.vc-popup-anchor .vc-popup .switch-container{gap:0;}',
        '.vc-popup-anchor .vc-popup .switch{width:44px;height:28px;}',
        '.vc-popup-anchor .vc-popup .slider{border-radius:28px;}',
        '.vc-popup-anchor .vc-popup .slider:before{width:20px;height:20px;}',
        '.vc-popup-anchor .vc-popup input:checked + .slider:before{transform:translateX(16px);}',
        '.vc-popup-anchor .vc-popup .settings{padding:8px;}',
        '.vc-popup-anchor .vc-popup .mute-btn{padding:6px 10px;}',
        '.vc-popup-anchor .vc-popup input[type=range]{height:44px;margin:4px 0 8px;touch-action:pan-y;}',
        '.vc-popup-anchor .vc-popup input[type=range]::-moz-range-track{height:12px;}',
        '.vc-popup-anchor .vc-popup input[type=range]::-moz-range-thumb{width:24px;height:32px;border-radius:7px;}',
        '.vc-popup-anchor .vc-popup input[type=range]::-webkit-slider-thumb{width:24px;height:32px;margin-top:-11px;border-radius:7px;}',
        '.vc-popup-anchor .vc-popup #volume-text{font-size:18px;min-height:36px;}',
        '}'
    ].join('');

    // advanced-view styles (scoped to the shadow root; light + dark like popup.css)
    var ADVANCED_CSS = [
        '.vc-popup-anchor[data-view="advanced"] .vc-main{display:none;}',
        '.vc-popup-anchor[data-view="main"] .vc-advanced{display:none;}',
        // .vc-popup-anchor .vc-popup sets overflow:hidden (corner clipping) at
        // higher specificity — override it so this panel actually scrolls.
        '.vc-popup-anchor .vc-popup.vc-advanced{max-height:calc(100vh - 120px);overflow-y:auto;}',
        '.vc-advanced::-webkit-scrollbar{width:8px;}',
        '.vc-advanced::-webkit-scrollbar-thumb{background:rgba(0,0,0,.25);border-radius:4px;}',
        '.vc-adv-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(0,0,0,.12);',
        'position:sticky;top:0;background:#fff;z-index:2;}',
        '.vc-adv-back{border:1px solid rgba(0,0,0,.2);background:#fff;color:#333;border-radius:6px;',
        'padding:4px 10px;font:600 12px/1.4 "Segoe UI",Tahoma,sans-serif;cursor:pointer;}',
        '.vc-adv-back:hover{background:#f1f3f4;}',
        '.vc-adv-title{flex:1;font:700 13px/1.4 "Segoe UI",Tahoma,sans-serif;color:#202124;}',
        '.vc-adv-site{font:600 12px/1.4 "Segoe UI",Tahoma,sans-serif;color:#5f6368;text-decoration:none;}',
        '.vc-adv-site:hover{color:#202124;}',
        '.vc-adv-body{padding:10px 12px;display:flex;flex-direction:column;gap:10px;}',
        '.vc-adv-section{border:1px solid rgba(0,0,0,.12);border-radius:8px;padding:10px;}',
        '.vc-adv-h{font:700 11px/1.4 "Segoe UI",Tahoma,sans-serif;color:#202124;text-transform:uppercase;',
        'letter-spacing:.5px;margin-bottom:8px;}',
        '.vc-adv-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font:400 12px/1.5 "Segoe UI",Tahoma,sans-serif;color:#3c4043;}',
        '.vc-adv-row select{margin-left:auto;border:1px solid rgba(0,0,0,.25);border-radius:6px;background:#fff;',
        'color:#202124;padding:4px 6px;font:500 12px/1.4 "Segoe UI",Tahoma,sans-serif;max-width:230px;}',
        '.vc-adv-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:8px 0;}',
        '.vc-adv-field{display:flex;flex-direction:column;gap:2px;font:600 11px/1.3 "Segoe UI",Tahoma,sans-serif;color:#5f6368;}',
        '.vc-adv-field input{border:1px solid rgba(0,0,0,.25);border-radius:6px;padding:5px 6px;width:100%;',
        'box-sizing:border-box;background:#fff;color:#202124;font:500 13px/1 "Segoe UI",Tahoma,sans-serif;}',
        '.vc-adv-field input:focus{outline:2px solid #9aa0a6;outline-offset:-1px;}',
        '.vc-adv-field em{font:400 10px/1.2 "Segoe UI",Tahoma,sans-serif;color:#80868b;font-style:normal;}',
        '.vc-adv-check{display:flex;gap:6px;align-items:flex-start;font:400 11px/1.4 "Segoe UI",Tahoma,sans-serif;',
        'color:#3c4043;margin-top:6px;cursor:pointer;}',
        '.vc-adv-check input{margin-top:2px;}',
        '.vc-adv-hint{font:400 11px/1.5 "Segoe UI",Tahoma,sans-serif;color:#80868b;margin-top:8px;}',
        '.vc-adv-data{justify-content:space-between;align-items:center;}',
        '.vc-adv-data span{font:400 11px/1.4 "Segoe UI",Tahoma,sans-serif;color:#5f6368;max-width:230px;}',
        '.vc-adv-danger{border:1px solid #c62828;color:#c62828;background:#fff;border-radius:6px;padding:5px 10px;',
        'font:600 12px/1.4 "Segoe UI",Tahoma,sans-serif;cursor:pointer;white-space:nowrap;}',
        '.vc-adv-danger:hover{background:#fce8e6;}',
        '.vc-adv-addrow{display:flex;gap:6px;margin-top:8px;}',
        '.vc-adv-addrow input{flex:1;min-width:0;border:1px solid rgba(0,0,0,.25);border-radius:6px;padding:5px 8px;',
        'background:#fff;color:#202124;font:500 12px/1.2 "Segoe UI",Tahoma,sans-serif;}',
        '.vc-adv-addrow input:focus{outline:2px solid #9aa0a6;outline-offset:-1px;}',
        '.vc-adv-add{border:1px solid rgba(0,0,0,.25);background:#fff;color:#3c4043;border-radius:6px;',
        'padding:5px 10px;font:600 12px/1.2 "Segoe UI",Tahoma,sans-serif;cursor:pointer;white-space:nowrap;}',
        '.vc-adv-add:hover{background:#f1f3f4;}',
        '.vc-adv-status{font:400 11px/1.4 "Segoe UI",Tahoma,sans-serif;color:#5f6368;margin-top:6px;}',
        '.vc-adv-status.vc-empty{display:none;}',
        '.vc-adv-list{display:flex;flex-direction:column;gap:4px;margin-top:6px;}',
        '.vc-adv-entry{display:flex;align-items:center;justify-content:space-between;gap:8px;',
        'border:1px solid rgba(0,0,0,.12);border-radius:6px;padding:4px 6px 4px 10px;background:#fff;',
        'font:500 12px/1.4 "Segoe UI",Tahoma,sans-serif;color:#3c4043;}',
        '.vc-adv-entry.vc-current{border-color:#2e7d32;color:#2e7d32;}',
        '.vc-adv-remove{border:none;background:transparent;color:#c62828;font:700 14px/1 "Segoe UI",Tahoma,sans-serif;',
        'cursor:pointer;padding:2px 7px;border-radius:4px;}',
        '.vc-adv-remove:hover{background:#fce8e6;}',
        '.vc-adv-warn{color:#c62828;}',
        // remembered/debug management rows (options.html list entries)
        '.vc-adv-empty{font:italic 400 11px/1.6 "Segoe UI",Tahoma,sans-serif;color:#80868b;padding:0 2px;}',
        '.vc-adv-rename{flex:1;min-width:0;border:1px solid transparent;border-radius:6px;background:transparent;',
        'color:inherit;font:500 12px/1.4 "Segoe UI",Tahoma,sans-serif;padding:2px 6px;}',
        '.vc-adv-rename:hover{border-color:rgba(0,0,0,.2);}',
        '.vc-adv-rename:focus{outline:2px solid #9aa0a6;outline-offset:-1px;border-color:transparent;background:#fff;}',
        '.vc-adv-chips{display:flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end;}',
        '.vc-adv-chip{border:1px solid rgba(0,0,0,.15);border-radius:9px;padding:1px 7px;white-space:nowrap;',
        'font:600 10px/1.4 "Segoe UI",Tahoma,sans-serif;color:#5f6368;}',
        '.vc-adv-summary{font:400 10px/1.4 "Segoe UI",Tahoma,sans-serif;color:#80868b;white-space:nowrap;}',
        // keyboard shortcuts (options.css .shortcut-entry/.keycap look)
        '.vc-shortcut{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 2px;',
        'font:400 12px/1.5 "Segoe UI",Tahoma,sans-serif;color:#3c4043;}',
        '.vc-adv-keys{display:flex;align-items:center;gap:4px;flex-shrink:0;}',
        '.vc-adv-keys kbd{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:20px;',
        'padding:1px 5px;background:#fff;border:1px solid #aaa;border-bottom-width:2px;border-radius:4px;',
        'font:600 10px/1 "Segoe UI",Tahoma,sans-serif;color:#444;box-shadow:0 1px 0 #ddd;}',
        '.vc-adv-keys i{font:700 10px/1 "Segoe UI",Tahoma,sans-serif;color:#80868b;font-style:normal;user-select:none;}',
        '.vc-adv-about{justify-content:space-between;align-items:center;flex-wrap:wrap;}',
        '.vc-adv-about strong{font-weight:600;}',
        '.vc-adv-sitebox{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px;',
        'border-top:1px dashed rgba(0,0,0,.15);padding-top:8px;}',
        '.vc-adv-sitebox select{border:1px solid rgba(0,0,0,.25);border-radius:6px;background:#fff;color:#202124;',
        'padding:4px 6px;font:500 12px/1.4 "Segoe UI",Tahoma,sans-serif;margin-left:auto;}',
        '.vc-popup-dark .vc-adv-head{border-color:rgba(255,255,255,.15);background:#202124;}',
        '.vc-popup-dark .vc-adv-back{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.25);}',
        '.vc-popup-dark .vc-adv-back:hover{background:#3c4043;}',
        '.vc-popup-dark .vc-adv-title{color:#e8eaed;}',
        '.vc-popup-dark .vc-adv-site{color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-site:hover{color:#e8eaed;}',
        '.vc-popup-dark .vc-adv-section{border-color:rgba(255,255,255,.15);}',
        '.vc-popup-dark .vc-adv-h{color:#e8eaed;}',
        '.vc-popup-dark .vc-adv-row{color:#bdc1c6;}',
        '.vc-popup-dark .vc-adv-row select{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.25);}',
        '.vc-popup-dark .vc-adv-field{color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-field input{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.25);}',
        '.vc-popup-dark .vc-adv-check{color:#bdc1c6;}',
        '.vc-popup-dark .vc-adv-hint{color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-data span{color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-danger{background:transparent;}',
        '.vc-popup-dark .vc-adv-danger:hover{background:rgba(198,40,40,.2);}',
        '.vc-popup-dark .vc-adv-addrow input{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.25);}',
        '.vc-popup-dark .vc-adv-add{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.25);}',
        '.vc-popup-dark .vc-adv-add:hover{background:#3c4043;}',
        '.vc-popup-dark .vc-adv-status{color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-entry{background:#292a2d;color:#bdc1c6;border-color:rgba(255,255,255,.15);}',
        '.vc-popup-dark .vc-adv-entry.vc-current{border-color:#81c995;color:#81c995;}',
        '.vc-popup-dark .vc-adv-remove:hover{background:rgba(198,40,40,.2);}',
        '.vc-popup-dark .vc-adv-sitebox{border-color:rgba(255,255,255,.15);}',
        '.vc-popup-dark .vc-adv-sitebox select{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.25);}',
        '.vc-popup-dark .vc-advanced::-webkit-scrollbar-thumb{background:rgba(255,255,255,.3);}',
        '.vc-popup-dark .vc-adv-empty{color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-rename{color:#e8eaed;}',
        '.vc-popup-dark .vc-adv-rename:focus{background:#292a2d;}',
        '.vc-popup-dark .vc-adv-chip{border-color:rgba(255,255,255,.2);color:#9aa0a6;}',
        '.vc-popup-dark .vc-adv-summary{color:#9aa0a6;}',
        '.vc-popup-dark .vc-shortcut{color:#bdc1c6;}',
        '.vc-popup-dark .vc-adv-keys kbd{background:#292a2d;color:#e8eaed;border-color:rgba(255,255,255,.3);',
        'box-shadow:0 1px 0 rgba(0,0,0,.5);}',
        '.vc-popup-dark .vc-adv-keys i{color:#9aa0a6;}'
    ].join('');

    // ============================================================= hotkeys
    function hotkeyTargetOk(event) {
        var target = event && event.target;
        // Events from inputs inside the floating UI's open shadow root are
        // retargeted to the host div for document-level listeners. Inspect
        // the composed path so typing in shadow controls still counts as an
        // editable target and never triggers global hotkeys.
        var path = event && typeof event.composedPath === 'function' ? event.composedPath() : null;
        if (!path || !path.length) path = target ? [target] : [];
        for (var i = 0; i < path.length; i++) {
            var t = path[i];
            if (!t) continue;
            var tag = String(t.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select') return false;
            if (t.isContentEditable) return false;
        }
        return true;
    }

    document.addEventListener('keydown', function (e) {
        if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
        var key = e.key;
        if (key === 'ArrowUp') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            bumpVolume(1);        // background.js volume-up (+ ceiling guard)
        } else if (key === 'ArrowDown') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            bumpVolume(-1);
        } else if (key === '0') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            setVolume(0);
        } else if (key === 'm' || key === 'M') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            toggleMono();
        } else if (key === 'u' || key === 'U') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            toggleMute();
        } else if (key === 'h' || key === 'H') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            if (ui && ui.toggleOverlayVisibility) ui.toggleOverlayVisibility();
        } else if (key === 'p' || key === 'P') {
            if (!hotkeyTargetOk(e)) return;
            e.preventDefault(); e.stopPropagation();
            // toggle via the controller's own open state — the previous DOM
            // query could not see into the shadow root, so P could only open
            if (ui && ui.isOpen) uiOpenToggle(!ui.isOpen());
        }
    }, true);

    function uiOpenToggle(open) {
        if (ui && ui.setOpen) ui.setOpen(open);
    }

    // ============================================================= menu
    if (IS_TOP_FRAME && typeof GM_registerMenuCommand === 'function') {
        try {
            GM_registerMenuCommand('Open Volume Control', function () { if (ui && ui.setOverlayVisible) ui.setOverlayVisible(true); uiOpenToggle(true); });
            GM_registerMenuCommand('Toggle Volume Control overlay visibility', function () { if (ui && ui.toggleOverlayVisibility) ui.toggleOverlayVisibility(); });
            GM_registerMenuCommand('Volume +1 dB', function () { bumpVolume(1); });
            GM_registerMenuCommand('Volume −1 dB', function () { bumpVolume(-1); });
            GM_registerMenuCommand('Reset volume (0 dB)', function () { setVolume(0); });
            GM_registerMenuCommand('Toggle mute', toggleMute);
            GM_registerMenuCommand('Toggle mono', toggleMono);
            GM_registerMenuCommand('Toggle Active on this site', toggleActive);
            GM_registerMenuCommand('Site access lists (block/allow)', function () {
                uiOpenToggle(true);
                if (ui && ui.showAccess) ui.showAccess();
            });
            GM_registerMenuCommand('Reset settings for this site', resetSiteSettings);
        } catch (e) { /* menu not available */ }
    }

    // ============================================================= boot
    bootEngine();
    requestParentFrameState();
    // cross-tab live sync: register the storage watchers now and re-scan
    // periodically — GM_addValueChangeListener registers per key, and
    // vc-site:/vc-normalizer:/vc-debug: keys created in other tabs after
    // this page loaded need a listener too.
    watchStorage();
    if (IS_TOP_FRAME) setInterval(watchStorage, 5000);

    if (IS_TOP_FRAME) {
        var uiRetryTimer = null;
        var uiRetryCount = 0;
        var startUI = function () {
            if (ui) {
                if (uiRetryTimer) clearInterval(uiRetryTimer);
                uiRetryTimer = null;
                return;
            }
            if (!document.documentElement && !document.body) return;
            try {
                ui = buildUI();
            } catch (e) {
                console.warn('[VolumeControl/Tampermonkey] Floating UI initialization failed; will retry:', e);
                return;
            }
            if (uiRetryTimer) clearInterval(uiRetryTimer);
            uiRetryTimer = null;
            // First run after install or update: open the popup once and
            // pulse the button, so the GUI is impossible to miss.
            if (store.get('vc-first-run', true)) {
                store.set('vc-first-run', false);
                setTimeout(function () {
                    try { ui.pulse(); ui.setOpen(true); }
                    catch (e) { console.warn('[VolumeControl/Tampermonkey] First-run popup could not open:', e); }
                }, 650);
            }
        };
        // document-start scripts can run before <html> exists, and some pages
        // replace their initial document during navigation. Retry until the UI
        // mounts instead of permanently losing the button after one failure.
        startUI();
        if (!ui) {
            uiRetryTimer = setInterval(function () {
                if (ui || ++uiRetryCount > 120) {
                    clearInterval(uiRetryTimer);
                    uiRetryTimer = null;
                    if (!ui) console.error('[VolumeControl/Tampermonkey] Could not mount the floating UI after 60 seconds.');
                    return;
                }
                startUI();
            }, 500);
        }
    }
})();
