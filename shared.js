(function initVolumeControlShared(global) {
    const browserApi = (typeof browser !== 'undefined') ? browser : (typeof chrome !== 'undefined' ? chrome : null);
    const MIN_DB = -32;
    const MAX_DB = 32;
    const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
    // Public suffixes that must never become a bare, "www.X"-canonicalized,
    // or wildcard entry on their own: "www.github.io" canonicalizes to
    // "github.io", and a bare "github.io" entry would then silently match
    // EVERY site hosted under the suffix (the issue #69 class of bug).
    // MULTI-LABEL ONLY — single-label hosts like "dev", "app", or
    // "localhost" are legitimate intranet hostnames and stay blockable.
    // A user who truly wants an entire platform silenced can list concrete
    // hosts instead ("owner.github.io").
    const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
        // ccTLD second-level suffixes
        'ac.uk', 'co.in', 'co.jp', 'co.kr', 'co.nz', 'co.uk', 'co.za',
        'com.au', 'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.sg',
        'com.tr', 'com.tw', 'edu.au', 'gov.au', 'gov.uk', 'net.au',
        'net.uk', 'org.au', 'org.uk',
        // static-hosting platforms (PSL entries)
        'github.io', 'gitlab.io', 'bitbucket.io', 'sourceforge.io',
        'pages.dev', 'vercel.app', 'netlify.app', 'web.app',
        'workers.dev', 'herokuapp.com', 'firebaseapp.com', 'appspot.com',
        'azurewebsites.net', 'azurestaticapps.net', 'cloudfront.net',
        'glitch.me', 'repl.co'
    ]);

    function normalizeDb(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return 0;
        return Math.max(MIN_DB, Math.min(MAX_DB, Math.round(n)));
    }

    function getGainValue(dB) {
        return Math.pow(10, normalizeDb(dB) / 20);
    }

    function formatDb(value) {
        const n = normalizeDb(value);
        return `${n >= 0 ? '+' : ''}${n} dB`;
    }

    function formatBadgeText(value) {
        const n = normalizeDb(value);
        return n > 0 ? `+${n}` : String(n);
    }

    function getRuntimeLastError() {
        return browserApi && browserApi.runtime ? browserApi.runtime.lastError : null;
    }

    const BRIDGE_VERSION = 3;
    const DEFAULT_NORMALIZER_CONFIG = Object.freeze({
        mode: "music",
        targetDb: -16,
        maxBoostDb: 12,
        ceilingDb: -1,
        responseMs: 600,
        experimentalTruePeak: false
    });

    function normalizeNormalizerConfig(value = {}) {
        // Corrupt/legacy storage can contain null instead of an object.
        // A TypeError here would block all audio controls during start().
        if (!value || typeof value !== "object") value = {};
        const numberOr = (candidate, fallback) => {
            // Number('') and Number(null) equal zero. For normalizer inputs,
            // that silently turns a cleared Target field into -6 dBFS (the
            // loudest allowed target) instead of restoring the safe default.
            if (candidate == null || (typeof candidate === "string" && !candidate.trim())) return fallback;
            const n = Number(candidate);
            return Number.isFinite(n) ? n : fallback;
        };
        return {
            mode: value.mode === "music" ? "music" : "adaptive", // Legacy saved configs without a mode remain Adaptive.
            targetDb: Math.max(-30, Math.min(-6, numberOr(value.targetDb, DEFAULT_NORMALIZER_CONFIG.targetDb))),
            maxBoostDb: Math.max(0, Math.min(24, numberOr(value.maxBoostDb, DEFAULT_NORMALIZER_CONFIG.maxBoostDb))),
            ceilingDb: Math.max(-6, Math.min(-0.1, numberOr(value.ceilingDb, DEFAULT_NORMALIZER_CONFIG.ceilingDb))),
            responseMs: Math.max(100, Math.min(3000, Math.round(numberOr(value.responseMs, DEFAULT_NORMALIZER_CONFIG.responseMs)))),
            experimentalTruePeak: value.experimentalTruePeak === true
        };
    }

    function callApi(method, args = []) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve(value);
            };
            const callback = (value) => {
                finish(getRuntimeLastError(), value);
            };

            try {
                if (typeof browser !== 'undefined' && browserApi === browser) {
                    const result = method(...args);
                    if (result && typeof result.then === 'function') {
                        result.then((value) => finish(null, value), (error) => finish(error));
                    } else {
                        finish(null, result);
                    }
                    return;
                }
                const result = method(...args, callback);
                if (result && typeof result.then === 'function') {
                    result.then((value) => finish(null, value), (error) => finish(error));
                }
            } catch (error) {
                finish(error);
            }
        });
    }

    function storageGet(keys) {
        return callApi(browserApi.storage.local.get.bind(browserApi.storage.local), [keys]);
    }

    function storageSet(obj) {
        return callApi(browserApi.storage.local.set.bind(browserApi.storage.local), [obj]).then(() => undefined);
    }

    function tabsQuery(queryInfo) {
        return callApi(browserApi.tabs.query.bind(browserApi.tabs), [queryInfo]);
    }

    function tabsGet(tabId) {
        return callApi(browserApi.tabs.get.bind(browserApi.tabs), [tabId]);
    }

    // options may carry { frameId } to target a specific frame. Without it the
    // message is delivered to EVERY frame in the tab and the promise resolves
    // with whichever frame responds FIRST — a race between the top frame (where
    // the user's media and the boost-limit verdict live) and any embedded
    // iframes (ads, captcha, payment frames) that run their own content script
    // instance. Callers that need a trustworthy response must pass
    // TOP_FRAME_OPTIONS ({ frameId: 0 }) and callers that only need the command
    // APPLIED everywhere (e.g. setVolume for embedded players) should broadcast
    // without a frameId and ignore the racy response.
    const TOP_FRAME_OPTIONS = { frameId: 0 };

    function tabsSendMessage(tabId, message, options) {
        const args = options === undefined ? [tabId, message] : [tabId, message, options];
        return callApi(browserApi.tabs.sendMessage.bind(browserApi.tabs), args);
    }

    function runtimeSendMessage(message) {
        return callApi(browserApi.runtime.sendMessage.bind(browserApi.runtime), [message]);
    }

    function tabsReload(tabId) {
        return callApi(browserApi.tabs.reload.bind(browserApi.tabs), [tabId]).then(() => undefined);
    }

    function openOptionsPage() {
        return callApi(browserApi.runtime.openOptionsPage.bind(browserApi.runtime)).then(() => undefined);
    }

    function actionSetBadgeText(details) {
        return callApi(browserApi.action.setBadgeText.bind(browserApi.action), [details]).then(() => undefined);
    }

    function actionSetBadgeBackgroundColor(details) {
        return callApi(browserApi.action.setBadgeBackgroundColor.bind(browserApi.action), [details]).then(() => undefined);
    }

    function actionSetTitle(details) {
        return callApi(browserApi.action.setTitle.bind(browserApi.action), [details]).then(() => undefined);
    }

    function canonicalizeHostname(hostname) {
        let host = String(hostname == null ? "" : hostname).trim();
        if (!host) return "";
        try {
            // URL.hostname canonicalizes Unicode IDNs to ASCII/punycode and
            // preserves bracketed IPv6 literals instead of truncating on ':'.
            host = new URL(`http://${host}`).hostname;
        } catch (e) {
            host = host.toLowerCase();
        }
        host = host.toLowerCase().replace(/\.$/, "");
        if (host.startsWith("www.") && host.slice(4).includes(".")) host = host.slice(4);
        return host;
    }

    function parseSiteLikeInput(value) {
        const raw = String(value == null ? "" : value).trim();
        if (!raw) return null;
        if (/^(?:local file|file)$/i.test(raw) || /^file:/i.test(raw)) {
            return { file: true, domain: "file", path: "", query: "" };
        }

        const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
        try {
            const parsed = new URL(candidate);
            if (!parsed.hostname) return null;
            let path = parsed.pathname || "";
            while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
            if (path === "/") path = "";
            return {
                file: false,
                domain: canonicalizeHostname(parsed.hostname),
                port: parsed.port,
                path,
                query: parsed.search ? parsed.search.slice(1) : ""
            };
        } catch (e) {
            return null;
        }
    }

    function normalizeDomainInput(value) {
        const parsed = parseSiteLikeInput(value);
        return parsed && !parsed.file ? formatHostAndPort(parsed.domain, parsed.port) : "";
    }

    function formatHostAndPort(host, port) {
        return host + (port ? `:${port}` : "");
    }

    function hostMatchesSaved(currentHost, currentPort, savedHost, savedPort) {
        if (savedPort && currentPort !== savedPort) return false;
        if (savedHost.startsWith("*.")) {
            const suffix = savedHost.slice(2);
            if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix)) return false;
            return currentHost !== suffix && currentHost.endsWith(`.${suffix}`);
        }
        if (MULTI_LABEL_PUBLIC_SUFFIXES.has(savedHost)) return false;
        return currentHost === savedHost || currentHost.endsWith(`.${savedHost}`);
    }

    function isPublicSuffixDomain(value) {
        const parsed = parseSiteLikeInput(value);
        if (!parsed || parsed.file) return false;
        const host = parsed.domain.startsWith("*.") ? parsed.domain.slice(2) : parsed.domain;
        return MULTI_LABEL_PUBLIC_SUFFIXES.has(host);
    }

    function extractRootDomain(url, options = {}) {
        const invalidValue = options.nullForInvalid ? null : "";
        if (!url) return invalidValue;
        if (url.startsWith('file:')) return options.fileValue !== undefined ? options.fileValue : 'file';

        if (isRestrictedUrl(url)) return invalidValue;
        return normalizeDomainInput(url);
    }

    function domainMatchesSaved(domain, savedDomain) {
        const current = parseSiteLikeInput(domain);
        const saved = parseSiteLikeInput(savedDomain);
        return Boolean(current && saved && !current.file && !saved.file &&
            hostMatchesSaved(current.domain, current.port, saved.domain, saved.port));
    }

    // Remembered settings are path-scoped by default. A caller that represents
    // explicit/manual profile input can opt into query preservation, allowing
    // entries such as "youtube.com/watch?v=dQw4w9WgXcQ" without changing the
    // popup's normal per-site/per-directory Remember behavior.
    function normalizeSiteSettingsEntryInput(value, options = {}) {
        const parsed = parseSiteLikeInput(value);
        if (!parsed) return "";
        if (parsed.file) return "file";
        const query = options.includeQuery && parsed.query ? `?${parsed.query}` : "";
        return formatHostAndPort(parsed.domain, parsed.port) + parsed.path + query;
    }

    function splitSiteSettingsEntry(entry) {
        const normalized = normalizeSiteSettingsEntryInput(entry, { includeQuery: true });
        if (!normalized) return null;
        if (normalized === "file") return { file: true, domain: "file", path: "", query: "" };

        const queryIndex = normalized.indexOf("?");
        const withoutQuery = queryIndex === -1 ? normalized : normalized.slice(0, queryIndex);
        const query = queryIndex === -1 ? "" : normalized.slice(queryIndex + 1);
        const slash = withoutQuery.indexOf("/");
        return {
            file: false,
            domain: slash === -1 ? withoutQuery : withoutQuery.slice(0, slash),
            path: slash === -1 ? "" : withoutQuery.slice(slash),
            query
        };
    }

    function isUrlRememberedByEntry(url, savedEntry) {
        const saved = splitSiteSettingsEntry(savedEntry);
        if (!saved) return false;

        const rawUrl = String(url == null ? "" : url).trim();
        if (!rawUrl) return false;
        if (saved.file) {
            return /^file:/i.test(rawUrl) || /^(?:local file|file)$/i.test(rawUrl);
        }

        let current = null;
        try {
            if (/^[a-z][a-z0-9+.-]*:[/]{2}/i.test(rawUrl)) {
                const parsed = new URL(rawUrl);
                if (!/^https?:$/.test(parsed.protocol)) return false;
                current = {
                    domain: canonicalizeHostname(parsed.hostname),
                    port: parsed.port,
                    path: parsed.pathname || "/",
                    query: parsed.search ? parsed.search.slice(1) : ""
                };
            }
        } catch (e) {
            current = null;
        }

        if (!current) {
            const normalizedCurrent = normalizeSiteSettingsEntryInput(rawUrl, { includeQuery: true });
            if (!normalizedCurrent || normalizedCurrent === "file") return false;
            const split = splitSiteSettingsEntry(normalizedCurrent);
            if (!split) return false;
            const currentHost = parseSiteLikeInput(split.domain);
            if (!currentHost || currentHost.file) return false;
            current = {
                domain: currentHost.domain,
                port: currentHost.port,
                path: split.path || "/",
                query: split.query || ""
            };
        }

        const savedHost = parseSiteLikeInput(saved.domain);
        if (!savedHost || savedHost.file ||
            !hostMatchesSaved(current.domain, current.port, savedHost.domain, savedHost.port)) {
            return false;
        }
        let pathMatches = true;
        if (saved.path) {
            if (saved.path.includes("*")) {
                pathMatches = pathGlobMatches(saved.path, current.path);
            } else {
                // A remembered path applies to that path and descendants.
                pathMatches = current.path === saved.path || current.path.startsWith(saved.path + "/");
            }
        }
        if (!pathMatches) return false;

        // Query matching is opt-in: legacy/default profiles have no saved.query
        // and therefore continue to ignore transient query parameters.
        if (!saved.query) return true;
        if (saved.query.includes("*")) {
            return globMatches(saved.query, current.query || "");
        }
        return (current.query || "") === saved.query;
    }

    // ---- Path-aware blocklist matching (issue #69) --------------------------
    //
    // Legacy V4 builds seeded default blocklist entries WITH PATHS into
    // users' storage, e.g. "www.twitch.tv/*/clip/*" (twitch clips once broke
    // the player). normalizeDomainInput strips the path, so that entry
    // normalizes to "twitch.tv" and — since v6.11 also strips the leading
    // "www." — it began matching the MAIN twitch.tv site, deactivating the
    // extension everywhere on twitch. Path-carrying entries are matched
    // against the full URL with wildcards: "twitch.tv/*/clip/*" blocks clip
    // pages only, never the main site. Bare-domain entries keep the old
    // domain/subdomain match. Since v6.14 the options page ALSO accepts
    // user-typed paths (see normalizeBlocklistEntryInput), so this is a
    // first-class feature, not just legacy-entry compatibility.
    const LEGACY_DEFAULT_BLOCKLIST_ENTRIES = [
        "www.twitch.tv/*/clip/*",
        "twitch.tv/*/clip/*",
        "twitch.tv/*/clip",
        "clips.twitch.tv"
    ];

    // ---- Linear-time wildcard matching ---------------------------------------
    //
    // Path and query wildcards used to compile to backtracking regexes
    // (segments joined with ".*"). A page controls its own URL — an SPA can
    // pushState an arbitrarily deep same-origin path — so a saved entry like
    // "example.com/*/*/*/*/*x" turned every navigation into an exponential
    // scan: ~2 s of main-thread stall per entry per match attempt at 160
    // path segments (vs. flat ~0.05 ms before spanning wildcards shipped).
    // This iterative glob match is greedy `*` matching with a single
    // backtrack point — O(pattern * text) worst case, no exponential
    // blowup. `*` matches any run INCLUDING "/", preserving the v6.14
    // spanning semantics; the caller applies the trailing-"/*"
    // includes-base rule.
    function globMatches(pattern, text) {
        let p = 0;
        let t = 0;
        let starP = -1;
        let starT = 0;
        while (t < text.length) {
            if (p < pattern.length && pattern[p] === "*") {
                starP = p;
                starT = t;
                p++;
                continue;
            }
            if (p < pattern.length && pattern[p] === text[t]) {
                p++;
                t++;
                continue;
            }
            if (starP === -1) return false;
            starT++;
            t = starT;
            p = starP + 1;
        }
        while (p < pattern.length && pattern[p] === "*") p++;
        return p === pattern.length;
    }

    function pathGlobMatches(pattern, pathname) {
        // A trailing "/*" matches the base path itself plus all descendants.
        if (pattern.endsWith("/*")) {
            if (globMatches(pattern.slice(0, -2), pathname)) return true;
        }
        return globMatches(pattern, pathname);
    }

    function splitBlocklistEntry(entry) {
        const normalized = normalizeBlocklistEntryInput(entry);
        if (!normalized) return null;
        const slash = normalized.indexOf('/');
        return {
            domain: slash === -1 ? normalized : normalized.slice(0, slash),
            path: slash === -1 ? "" : normalized.slice(slash)
        };
    }

    // Normalize user-typed BLOCKLIST input for storage (v6.14). Unlike
    // normalizeDomainInput, this PRESERVES a path so options-page users can
    // create path-scoped entries:
    //   "twitch.tv/clips"        blocks only /clips on twitch (+ subdomains
    //                            of twitch.tv, consistent with bare entries)
    //   "*.example.com"          matches subdomains, but not the apex domain
    //   "twitch.tv/*/clip/*"     path wildcard: * spans segments
    // Pathless input canonicalizes identically to normalizeDomainInput, so
    // domain-style entries ignore the protocol and preserve explicit ports.
    // A trailing "/" is meaningless for
    // matching (the matcher anchors the pattern against the pathname, and
    // sites request "/clips", not "/clips/"), so it is trimmed; a lone "/"
    // degrades to the bare-domain entry.
    function normalizeBlocklistEntryInput(value) {
        const parsed = parseSiteLikeInput(value);
        if (!parsed || parsed.file) return "";
        return formatHostAndPort(parsed.domain, parsed.port) + parsed.path;
    }

    function isUrlBlockedByEntry(url, savedEntry) {
        if (!url || savedEntry == null) return false;
        const parts = splitBlocklistEntry(savedEntry);
        if (!parts) return false;

        // Bare-domain entry: keep the historical domain/subdomain semantics.
        if (!parts.path) {
            return domainMatchesSaved(normalizeDomainInput(url), savedEntry);
        }

        // Path wildcards can span segments; a trailing "/*" includes the
        // base path as well as all of its descendants.
        let parsed = null;
        try { parsed = new URL(String(url)); } catch (e) { parsed = null; }
        if (!parsed || !/^https?:$/.test(parsed.protocol)) return false;
        const host = canonicalizeHostname(parsed.hostname);
        const savedHost = parseSiteLikeInput(parts.domain);
        if (!savedHost || savedHost.file ||
            !hostMatchesSaved(host, parsed.port, savedHost.domain, savedHost.port)) return false;
        if (!parts.path.includes("*")) {
            return parsed.pathname === parts.path || parsed.pathname.startsWith(parts.path + "/");
        }

        try {
            if (pathGlobMatches(parts.path, parsed.pathname)) return true;
            // Older Twitch entries expected a channel segment before /clip/,
            // but current clip URLs use /clip/<id> directly.
            return parts.domain === "twitch.tv" && parts.path === "/*/clip/*" &&
                /^\/clip\/[^/]+$/.test(parsed.pathname);
        } catch (e) {
            return false;
        }
    }

    function isUrlBlockedByEntries(url, savedEntries) {
        if (!url || !Array.isArray(savedEntries)) return false;
        return savedEntries.some(entry => isUrlBlockedByEntry(url, entry));
    }

    // Returns the subset of `savedEntries` that block `url`. Used by the
    // popup's Active toggle to remove EVERY entry that keeps the site
    // inactive — including legacy raw entries like "www.twitch.tv/*/clip/*"
    // that an exact-string indexOf(domain) could never find (the second half
    // of issue #69: toggling Active reloaded the page but stayed off).
    function entriesBlockingUrl(url, savedEntries) {
        if (!url || !Array.isArray(savedEntries)) return [];
        return savedEntries.filter(entry => isUrlBlockedByEntry(url, entry));
    }

    // One-time migration: remove the V4-era seeded twitch defaults from the
    // stored blocklist. The maintainer confirmed these are obsolete ("I'll
    // remove it in a future version"); they are also the direct cause of
    // issue #69. Users who genuinely want twitch blocked can re-add the bare
    // domain from the options page.
    function purgeLegacyDefaultBlocklist(fqdns) {
        if (!Array.isArray(fqdns)) return { list: fqdns || [], changed: false };
        const legacy = new Set(LEGACY_DEFAULT_BLOCKLIST_ENTRIES);
        const filtered = fqdns.filter(entry => !legacy.has(String(entry == null ? "" : entry).trim().toLowerCase()));
        return { list: filtered, changed: filtered.length !== fqdns.length };
    }

    function getSiteSettingsMatchRank(url, savedEntry) {
        const saved = splitSiteSettingsEntry(savedEntry);
        if (!saved) return [0, 0, 0, 0, 0, 0];

        const currentDomain = normalizeDomainInput(url);

        const wildcardCount = ((saved.path || "").match(/\*/g) || []).length +
            ((saved.query || "").match(/\*/g) || []).length;
        const literalLength = (saved.path || "").replace(/\*/g, "").length +
            (saved.query || "").replace(/\*/g, "").length;
        return [
            saved.query ? 1 : 0,
            saved.path ? 1 : 0,
            currentDomain === saved.domain ? 1 : 0,
            literalLength,
            -wildcardCount,
            saved.domain.split(".").length,
            saved.domain.length
        ];
    }

    function compareSiteSettingsMatches(url, a, b) {
        const ar = getSiteSettingsMatchRank(url, a);
        const br = getSiteSettingsMatchRank(url, b);
        for (let i = 0; i < ar.length; i++) {
            if (ar[i] !== br[i]) return br[i] - ar[i];
        }
        return String(a).localeCompare(String(b));
    }

    function getSiteSettingsKey(siteSettings, url) {
        if (!siteSettings || !url) return null;

        const normalizedWithQuery = normalizeSiteSettingsEntryInput(url, { includeQuery: true });
        if (normalizedWithQuery &&
            Object.prototype.hasOwnProperty.call(siteSettings, normalizedWithQuery) &&
            siteSettings[normalizedWithQuery]) return normalizedWithQuery;

        const normalized = normalizeSiteSettingsEntryInput(url);

        // Backward compatibility for versions that saved local files under
        // "Local File" while the content script looked for "file".
        if (normalized === "file" && siteSettings["Local File"]) return "Local File";

        // Do not return a generic exact-path key before ranking matches. A
        // manually entered query wildcard (e.g. watch?v=*) is intentionally
        // more specific than the default path-only watch profile.
        return Object.keys(siteSettings)
            .filter(savedEntry => isUrlRememberedByEntry(url, savedEntry))
            .sort((a, b) => compareSiteSettingsMatches(url, a, b))[0] || null;
    }

    function isRestrictedUrl(url) {
        if (!url) return false;
        try {
            return !SUPPORTED_PROTOCOLS.has(new URL(String(url)).protocol.toLowerCase());
        } catch (e) {
            return true;
        }
    }

    // Returns true for messaging errors that are safe to ignore (content script
    // not yet injected, tab navigated away, etc.). Used by background.js and
    // popup.js to suppress noise from expected race conditions.
    const HARMLESS_MESSAGE_ERRORS = [
        "Receiving end does not exist",
        "Could not establish connection",
        "message channel closed"
    ];
    function isHarmlessMessageError(error) {
        const msg = error && (error.message || error);
        if (typeof msg !== 'string') return false;
        return HARMLESS_MESSAGE_ERRORS.some(fragment => msg.includes(fragment));
    }

    const BOOST_LIMIT_NOTE = "Boosting, mono, and normalization may be unavailable on this media because the browser only allows fallback volume control. You can still lower volume.";

    // Shared error handler: suppresses harmless messaging errors (content
    // script not yet injected, tab navigated away, etc.) and logs the rest.
    // Used by popup.js and background.js to avoid duplicating the same logic.
    function handleError(error, context) {
        if (isHarmlessMessageError(error)) return;
        const msg = error && (error.message || error);
        const prefix = context ? `Volume Control (${context})` : "Volume Control";
        console.error(`${prefix}: ${msg}`);
    }

    global.VolumeControlShared = {
        browserApi,
        MIN_DB,
        MAX_DB,
        BRIDGE_VERSION,
        DEFAULT_NORMALIZER_CONFIG,
        normalizeNormalizerConfig,
        normalizeDb,
        getGainValue,
        formatDb,
        formatBadgeText,
        callApi,
        storageGet,
        storageSet,
        tabsQuery,
        tabsGet,
        tabsSendMessage,
        TOP_FRAME_OPTIONS,
        runtimeSendMessage,
        tabsReload,
        openOptionsPage,
        actionSetBadgeText,
        actionSetBadgeBackgroundColor,
        actionSetTitle,
        normalizeDomainInput,
        canonicalizeHostname,
        normalizeSiteSettingsEntryInput,
        normalizeBlocklistEntryInput,
        extractRootDomain,
        domainMatchesSaved,
        isUrlRememberedByEntry,
        isUrlBlockedByEntry,
        isUrlBlockedByEntries,
        entriesBlockingUrl,
        isPublicSuffixDomain,
        purgeLegacyDefaultBlocklist,
        getSiteSettingsKey,
        isRestrictedUrl,
        isHarmlessMessageError,
        BOOST_LIMIT_NOTE,
        handleError
    };
})(globalThis);
