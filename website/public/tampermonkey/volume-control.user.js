// ==UserScript==
// @name         Volume Control — Per-Site Volume Booster
// @namespace    https://github.com/Chaython/volumecontrol
// @version      7.1.20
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
    var ENGINE_SOURCE = "(() => {\n    // Double-injection guard. Duplicate execution (userscript CSP-fallback\n    // race, extension + userscript together) would register duplicate\n    // top-level listeners (preflight mute, bridge message) and patch APIs\n    // twice. A Symbol key avoids enumerable own-key scans; note that any page\n    // can still probe Symbol.for(\"vc-page-audio-hook\") directly.\n    const INSTALL_GUARD = Symbol.for(\"vc-page-audio-hook\");\n    try {\n        if (window[INSTALL_GUARD]) return;\n        Object.defineProperty(window, INSTALL_GUARD, { value: true });\n    } catch (e) { /* frozen realm: fall through and install once */ }\n\n    const BRIDGE_SOURCE = \"volume-control-extension\";\n    const BRIDGE_TARGET = \"volume-control-page-audio\";\n    const MIN_DB = -32;\n    const MAX_DB = 32;\n    const BRIDGE_VERSION = 3;\n    const HEARTBEAT_TIMEOUT_MS = 10000;\n    const supportsWeakRef = typeof WeakRef !== \"undefined\";\n\n    const state = {\n        enabled: true,\n        dB: 0,\n        mono: false,\n        muted: false,\n        normalizerEnabled: false,\n        normalizerConfig: { mode: \"music\", targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 },\n        debugMode: false,\n        forceDrmCapture: false,\n        forceCorsCapture: false,\n        debugRouteMode: \"auto\",\n        extensionActive: false\n    };\n    function effectiveGain() {\n        // When the extension is inactive (disabled, blocked, or heartbeat lost),\n        // pass audio through at unity so page audio behaves natively.\n        if (!state.extensionActive || !state.enabled) return 1.0;\n        if (state.muted) return 0;\n        return getGainValue(state.dB);\n    }\n\n    let lastHeartbeat = Date.now();\n    let bridgeToken = null;\n    // Dataset key used to mark media elements this hook manages. Shared as a\n    // fixed name with cs.js so the isolated-world race check stays simple.\n    const MANAGED_ATTR_NAME = \"vcManaged\";\n    let pageActivityAnnounced = false;\n    let hookReadyAnnounced = false;\n    let hooksInstalled = false;\n    let mediaObserver = null;\n    let maintenanceTimerIds = [];\n    let normalizerMeterTimerId = null;\n    let howlerPollId = null;\n    let heartbeatWatchdogId = null;\n    let gestureListenersInstalled = false;\n    let authorizationResolved = false;\n    let preflightReleaseTimer = null;\n    const PREFLIGHT_FAILSAFE_MS = 3000;\n    const preflightMutedElements = new Set();\n    const preflightOriginalMuted = new WeakMap();\n    const preflightDesiredMuted = new WeakMap();\n    const pendingContextSuspends = new WeakMap();\n\n    const graphs = new WeakMap();\n    const contexts = new Set();\n    const vcNodes = new WeakSet();\n    const destinationConnections = new Set();\n    const howlerRoutes = new WeakMap();\n    const mediaElements = new Set();\n    const mediaState = new WeakMap();\n    const mediaRoutes = new WeakMap();\n    let mediaAudioContext = null;\n\n    const AudioNodePrototype = window.AudioNode && window.AudioNode.prototype;\n    const nativeConnect = AudioNodePrototype && AudioNodePrototype.connect;\n    const nativeDisconnect = AudioNodePrototype && AudioNodePrototype.disconnect;\n    const nativeAudioConstructor = window.Audio;\n    const nativePlay = window.HTMLMediaElement && window.HTMLMediaElement.prototype && window.HTMLMediaElement.prototype.play;\n    const nativeVolumeDescriptor = window.HTMLMediaElement && window.HTMLMediaElement.prototype\n        ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, \"volume\")\n        : null;\n    const nativeMutedDescriptor = window.HTMLMediaElement && window.HTMLMediaElement.prototype\n        ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, \"muted\")\n        : null;\n    const nativeSrcObjectDescriptor = window.HTMLMediaElement && window.HTMLMediaElement.prototype\n        ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, \"srcObject\")\n        : null;\n    const DocumentPrototype = window.Document && window.Document.prototype;\n    const nativeCreateElement = DocumentPrototype && DocumentPrototype.createElement;\n    const nativeCreateElementNS = DocumentPrototype && DocumentPrototype.createElementNS;\n    const ElementPrototype = window.Element && window.Element.prototype;\n    const nativeAttachShadow = ElementPrototype && ElementPrototype.attachShadow;\n    const nativeSetMediaKeys = window.HTMLMediaElement && window.HTMLMediaElement.prototype\n        ? window.HTMLMediaElement.prototype.setMediaKeys\n        : null;\n    const nativeClearMediaKeys = window.HTMLMediaElement && window.HTMLMediaElement.prototype\n        ? window.HTMLMediaElement.prototype.clearMediaKeys\n        : null;\n    const nativeWebkitSetMediaKeys = window.HTMLMediaElement && window.HTMLMediaElement.prototype\n        ? window.HTMLMediaElement.prototype.webkitSetMediaKeys\n        : null;\n    const NavigatorPrototype = window.Navigator && window.Navigator.prototype;\n    const nativeRequestMediaKeySystemAccess = NavigatorPrototype && NavigatorPrototype.requestMediaKeySystemAccess;\n    const MediaKeySystemAccessPrototype = window.MediaKeySystemAccess && window.MediaKeySystemAccess.prototype;\n    const nativeCreateMediaKeys = MediaKeySystemAccessPrototype && MediaKeySystemAccessPrototype.createMediaKeys;\n    const nativeHistoryPushState = window.history && window.history.pushState;\n    const nativeHistoryReplaceState = window.history && window.history.replaceState;\n    let spaNavigationNotify = null;\n\n    function log(msg) {\n        if (state.debugMode) console.log(`[VolumeControl/PageAudio] ${msg}`);\n    }\n\n    function normalizeDb(value) {\n        const n = Number(value);\n        if (!Number.isFinite(n)) return 0;\n        return Math.max(MIN_DB, Math.min(MAX_DB, Math.round(n)));\n    }\n\n    function getGainValue(dB) {\n        const n = normalizeDb(dB);\n        return Math.pow(10, n / 20);\n    }\n\n    function dbToGain(dB) {\n        const n = Number(dB);\n        return Number.isFinite(n) ? Math.pow(10, n / 20) : 1;\n    }\n\n    function normalizeNormalizerConfig(value = {}) {\n        if (!value || typeof value !== \"object\") value = {};\n        const finiteOr = (candidate, fallback) => {\n            if (candidate == null || (typeof candidate === \"string\" && !candidate.trim())) return fallback;\n            const n = Number(candidate);\n            return Number.isFinite(n) ? n : fallback;\n        };\n        return {\n            mode: value.mode === \"music\" ? \"music\" : \"adaptive\",\n            targetDb: Math.max(-30, Math.min(-6, finiteOr(value.targetDb, -16))),\n            maxBoostDb: Math.max(0, Math.min(24, finiteOr(value.maxBoostDb, 12))),\n            ceilingDb: Math.max(-6, Math.min(-0.1, finiteOr(value.ceilingDb, -1))),\n            responseMs: Math.max(100, Math.min(3000, Math.round(finiteOr(value.responseMs, 600))))\n        };\n    }\n\n    function configureLimiter(processor) {\n        if (!processor || !processor.limiter) return;\n        const config = normalizeNormalizerConfig(state.normalizerConfig);\n        try {\n            // At unity/attenuation, music needs no added peak compression.\n            // Keep the limiter node connected to avoid route clicks/latency\n            // changes, but move its threshold to 0 dBFS until boosted.\n            // Never do this for manual positive boost or adaptive mode.\n            const transparentMusic = state.normalizerEnabled && config.mode === \"music\" &&\n                state.dB <= 0 && (!Number.isFinite(processor.normalizerGainDb) ||\n                    processor.normalizerGainDb <= 0);\n            processor.limiter.threshold.value = transparentMusic ? 0 : config.ceilingDb;\n            processor.limiter.knee.value = 0;\n            processor.limiter.ratio.value = 20;\n            processor.limiter.attack.value = 0.003;\n            processor.limiter.release.value = 0.12;\n        } catch (e) {\n            log(`limiter configure failed: ${e && e.message}`);\n        }\n    }\n\n    function markNode(node) {\n        if (node) vcNodes.add(node);\n        return node;\n    }\n\n    function isOfflineContext(context) {\n        if (!context) return false;\n        if (typeof OfflineAudioContext !== \"undefined\" && context instanceof OfflineAudioContext) return true;\n        if (typeof webkitOfflineAudioContext !== \"undefined\" && context instanceof webkitOfflineAudioContext) return true;\n        return false;\n    }\n\n    function isContextDestination(node) {\n        return Boolean(node && node.context && node === node.context.destination && !isOfflineContext(node.context));\n    }\n\n    function isMediaElement(value) {\n        return Boolean(\n            value &&\n            window.HTMLMediaElement &&\n            value instanceof window.HTMLMediaElement\n        );\n    }\n\n    function getAudioContextConstructor() {\n        return window.AudioContext || window.webkitAudioContext || null;\n    }\n\n    function safeDisconnect(node) {\n        try {\n            node.disconnect();\n        } catch (e) {\n            // disconnect() throws when a node has no outgoing connections in some browsers.\n        }\n    }\n\n    function connectNative(source, destination, outputIndex, inputIndex) {\n        if (!nativeConnect) return;\n        if (outputIndex === undefined) return nativeConnect.call(source, destination);\n        if (inputIndex === undefined) return nativeConnect.call(source, destination, outputIndex);\n        return nativeConnect.call(source, destination, outputIndex, inputIndex);\n    }\n\n    function disconnectNative(source, destination, outputIndex, inputIndex) {\n        if (!nativeDisconnect) return;\n        if (destination === undefined) return nativeDisconnect.call(source);\n        if (outputIndex === undefined) return nativeDisconnect.call(source, destination);\n        if (inputIndex === undefined) return nativeDisconnect.call(source, destination, outputIndex);\n        return nativeDisconnect.call(source, destination, outputIndex, inputIndex);\n    }\n\n    function makeNodeRef(node) {\n        // Use WeakRef when available so GC'd nodes don't keep entries alive.\n        // Fall back to a deref-passthrough wrapper on older engines.\n        return supportsWeakRef ? new WeakRef(node) : { deref: () => node };\n    }\n\n    function nodeFromRef(ref) {\n        // Both WeakRef and the fallback wrapper expose .deref()\n        return ref ? ref.deref() : undefined;\n    }\n\n    function findDestinationConnection(source, destination, outputIndex, inputIndex) {\n        for (const entry of destinationConnections) {\n            const entrySource = nodeFromRef(entry.sourceRef);\n            const entryDest = nodeFromRef(entry.destinationRef);\n            if (\n                entrySource === source &&\n                entryDest === destination &&\n                entry.outputIndex === outputIndex &&\n                entry.inputIndex === inputIndex\n            ) {\n                return entry;\n            }\n        }\n        return null;\n    }\n\n    function trackDestinationConnection(source, destination, outputIndex, inputIndex, routed) {\n        const existing = findDestinationConnection(source, destination, outputIndex, inputIndex);\n        if (existing) {\n            existing.routed = routed;\n            return existing;\n        }\n\n        const entry = {\n            sourceRef: makeNodeRef(source),\n            destinationRef: makeNodeRef(destination),\n            contextRef: makeNodeRef(source.context || destination.context),\n            outputIndex,\n            inputIndex,\n            routed\n        };\n        destinationConnections.add(entry);\n        if (state.extensionActive && state.enabled) {\n            notifyPageActivity();\n            startMaintenanceTimers();\n        }\n        return entry;\n    }\n\n    function removeDestinationConnection(source, destination, outputIndex, inputIndex) {\n        const entry = findDestinationConnection(source, destination, outputIndex, inputIndex);\n        if (entry) {\n            destinationConnections.delete(entry);\n            if (!hasAudioActivity()) stopPeriodicMaintenanceTimers();\n        }\n        return entry;\n    }\n\n    function removeDestinationConnectionsForSource(source) {\n        for (const entry of Array.from(destinationConnections)) {\n            if (nodeFromRef(entry.sourceRef) === source) destinationConnections.delete(entry);\n        }\n    }\n\n    function takeDestinationConnections(source, predicate) {\n        const matches = [];\n        for (const entry of Array.from(destinationConnections)) {\n            if (nodeFromRef(entry.sourceRef) !== source) continue;\n            if (!predicate(entry)) continue;\n            destinationConnections.delete(entry);\n            matches.push(entry);\n        }\n        return matches;\n    }\n\n    function disconnectTrackedRouteEntry(source, entry) {\n        if (!entry || !entry.routed) return false;\n        const graph = graphs.get(nodeFromRef(entry.contextRef));\n        if (!graph) return false;\n        try {\n            disconnectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\n            return true;\n        } catch (e) {\n            log(`tracked route disconnect failed: ${e && e.message}`);\n            return false;\n        }\n    }\n\n    function sweepDeadDestinationConnections() {\n        // Periodically remove entries whose source or destination has been GC'd.\n        // This prevents the Set from growing unboundedly on pages that create\n        // many short-lived audio nodes.\n        for (const entry of Array.from(destinationConnections)) {\n            const source = nodeFromRef(entry.sourceRef);\n            const dest = nodeFromRef(entry.destinationRef);\n            const ctx = nodeFromRef(entry.contextRef);\n            if (!source || !dest || !ctx) {\n                destinationConnections.delete(entry);\n                continue;\n            }\n            // Also remove if the context has closed — all its nodes are dead.\n            if (ctx.state === \"closed\") {\n                destinationConnections.delete(entry);\n            }\n        }\n    }\n\n    function resumeContext(context) {\n        if (!context || typeof context.resume !== \"function\") return Promise.resolve();\n        const resumeNow = async () => {\n            try {\n                if (context.state === \"suspended\") await context.resume();\n                // A browser/user-gesture resume can occur without a new media\n                // play event or graph connection. Restart sampling on resume.\n                syncNormalizerMeterTimer();\n            } catch (e) {\n                log(`context resume failed: ${e && e.message}`);\n            }\n        };\n        const pending = pendingContextSuspends.get(context);\n        return pending ? pending.catch(() => {}).then(resumeNow) : resumeNow();\n    }\n\n    function suspendContext(context, { label = \"context\" } = {}) {\n        if (!context || typeof context.suspend !== \"function\") return Promise.resolve();\n        const existing = pendingContextSuspends.get(context);\n        if (existing) return existing;\n        if (context.state !== \"running\") return Promise.resolve();\n\n        let promise;\n        promise = Promise.resolve()\n            .then(() => context.suspend())\n            .then(() => syncNormalizerMeterTimer())\n            .catch((e) => {\n                log(`${label} suspend failed: ${e && e.message}`);\n            })\n            .finally(() => {\n                if (pendingContextSuspends.get(context) === promise) pendingContextSuspends.delete(context);\n            });\n        pendingContextSuspends.set(context, promise);\n        return promise;\n    }\n\n    function readNativeMuted(element) {\n        try {\n            if (nativeMutedDescriptor && nativeMutedDescriptor.get) {\n                return Boolean(nativeMutedDescriptor.get.call(element));\n            }\n            return Boolean(element && element.muted);\n        } catch (e) {\n            return false;\n        }\n    }\n\n    function writeNativeMuted(element, value) {\n        try {\n            if (nativeMutedDescriptor && nativeMutedDescriptor.set) {\n                nativeMutedDescriptor.set.call(element, Boolean(value));\n            } else if (element) {\n                element.muted = Boolean(value);\n            }\n        } catch (e) {}\n    }\n\n    // Keep the protective native mute invisible to page-owned UI/state.\n    function getRequestedMediaMuted(element) {\n        if (!authorizationResolved && preflightMutedElements.has(element)) {\n            return Boolean(preflightDesiredMuted.get(element));\n        }\n        return readNativeMuted(element);\n    }\n\n    function patchPreflightMuted() {\n        if (!nativeMutedDescriptor || !nativeMutedDescriptor.get || !nativeMutedDescriptor.set ||\n            !window.HTMLMediaElement || !window.HTMLMediaElement.prototype) return;\n\n        const proto = window.HTMLMediaElement.prototype;\n        const current = Object.getOwnPropertyDescriptor(proto, \"muted\");\n        if (!current || !current.configurable || (current.set && current.set.name === \"patchedPreflightMutedSetter\")) return;\n\n        try {\n            Object.defineProperty(proto, \"muted\", {\n                configurable: true,\n                enumerable: nativeMutedDescriptor.enumerable,\n                get: function patchedPreflightMutedGetter() {\n                    return getRequestedMediaMuted(this);\n                },\n                set: function patchedPreflightMutedSetter(value) {\n                    const desired = Boolean(value);\n                    if (!authorizationResolved && preflightMutedElements.has(this)) {\n                        // Preserve the site's newest intent but keep native audio\n                        // muted until authorization resolves. This avoids both a\n                        // loud startup burst and clobbering a site's mute/unmute.\n                        preflightDesiredMuted.set(this, desired);\n                        nativeMutedDescriptor.set.call(this, true);\n                        return;\n                    }\n                    nativeMutedDescriptor.set.call(this, desired);\n                }\n            });\n        } catch (e) {}\n    }\n\n    function restorePreflightMutedPatch() {\n        if (!nativeMutedDescriptor || !window.HTMLMediaElement || !window.HTMLMediaElement.prototype) return;\n        try {\n            const proto = window.HTMLMediaElement.prototype;\n            const current = Object.getOwnPropertyDescriptor(proto, \"muted\");\n            if (current && current.set && current.set.name === \"patchedPreflightMutedSetter\") {\n                Object.defineProperty(proto, \"muted\", nativeMutedDescriptor);\n            }\n        } catch (e) {}\n    }\n\n    function preflightMuteMedia(element) {\n        if (authorizationResolved || !isMediaElement(element) || preflightMutedElements.has(element)) return;\n        try {\n            const originalMuted = readNativeMuted(element);\n            preflightOriginalMuted.set(element, originalMuted);\n            preflightDesiredMuted.set(element, originalMuted);\n            preflightMutedElements.add(element);\n            writeNativeMuted(element, true);\n        } catch (e) {}\n    }\n\n    function releasePreflightMediaMute() {\n        authorizationResolved = true;\n        if (preflightReleaseTimer !== null) {\n            clearTimeout(preflightReleaseTimer);\n            preflightReleaseTimer = null;\n        }\n        for (const element of Array.from(preflightMutedElements)) {\n            const desiredMuted = preflightDesiredMuted.has(element)\n                ? Boolean(preflightDesiredMuted.get(element))\n                : Boolean(preflightOriginalMuted.get(element));\n            writeNativeMuted(element, desiredMuted);\n            preflightMutedElements.delete(element);\n        }\n        restorePreflightMutedPatch();\n    }\n\n    function preflightPlaybackCapture(event) {\n        if (!authorizationResolved) preflightMuteMedia(event && event.target);\n    }\n\n    patchPreflightMuted();\n    document.addEventListener(\"play\", preflightPlaybackCapture, true);\n    document.addEventListener(\"playing\", preflightPlaybackCapture, true);\n    // Do not drop the protective mute on an arbitrary 250 ms timer: service\n    // worker/content-script startup can legitimately take longer. setState()\n    // releases it as soon as authorization is known; this is only a last-resort\n    // escape hatch if the extension handshake never arrives.\n    preflightReleaseTimer = setTimeout(releasePreflightMediaMute, PREFLIGHT_FAILSAFE_MS);\n\n    function isMediaPlaying(element) {\n        return Boolean(element && !element.paused && !element.ended);\n    }\n\n    function isAudibleMediaElement(element) {\n        if (!isMediaElement(element)) return false;\n        // Startup's temporary physical mute is not the site's own mute:\n        // preflight must not prevent attaching a safe route before unmuting.\n        if (getRequestedMediaMuted(element)) return false;\n        return getMediaState(element).baseVolume > 0;\n    }\n\n    // Returns true if any media element has an active (playing + audible + connected)\n    // route on the given context. If context is omitted, checks the mediaAudioContext.\n    function hasActiveMediaRoute(context) {\n        for (const element of mediaElements) {\n            const route = mediaRoutes.get(element);\n            if (route && route.outputConnected &&\n                (!context || route.context === context) &&\n                isMediaPlaying(element) && isAudibleMediaElement(element)) {\n                return true;\n            }\n        }\n        return false;\n    }\n\n    // Disconnect the output side of all media routes on the given context.\n    // If context is omitted, disconnects all routes.\n    function disconnectAllMediaRouteOutputs(context) {\n        for (const element of Array.from(mediaElements)) {\n            const route = mediaRoutes.get(element);\n            if (route && (!context || route.context === context)) {\n                disconnectMediaRouteOutput(route);\n            }\n        }\n    }\n\n    function suspendMediaContextIfIdle() {\n        // Page-created AudioContexts are owned by the site. Missing tracked\n        // connections does not prove they are silent; never suspend those.\n        if (!mediaAudioContext || mediaAudioContext.state === \"closed\") return;\n        if (mediaAudioContext.state !== \"running\") return;\n\n        if (hasActiveMediaRoute(mediaAudioContext)) return;\n\n        disconnectAllMediaRouteOutputs(mediaAudioContext);\n\n        // Check if any media routes remain after disconnecting idle ones.\n        let hasAnyRoute = false;\n        for (const element of mediaElements) {\n            if (mediaRoutes.has(element)) { hasAnyRoute = true; break; }\n        }\n\n        // Suspend the context to release the OS audio device handle. This is\n        // critical for Bluetooth devices that stay active while a running\n        // AudioContext holds the output stream open. Per the WebAudio spec,\n        // a suspended context releases the audio device in all major browsers\n        // (Chrome, Firefox, Safari), so suspend() is sufficient for Bluetooth\n        // idle without the irrecoverable state that close() creates.\n        //\n        // We deliberately do NOT close() even when no routes remain. close()\n        // would destroy any MediaElementSource routes still held in mediaRoutes,\n        // and those routes can only be created ONCE per element per context.\n        // If the page later reuses the same <video> element (YouTube/Twitch\n        // auto-next, replay after ended, etc.), close() would permanently kill\n        // audio for that element until the page is reloaded. suspend() preserves\n        // the routes so they can be rewired on resume.\n        //\n        // hasAnyRoute is preserved here as documentation; suspend() works for\n        // both branches (with routes -> keep routes alive but idle; without\n        // routes -> just release the device handle).\n        suspendContext(mediaAudioContext, { label: \"media context\" }).then(() => {\n            log(hasAnyRoute\n                ? \"media context suspended (idle routes kept) — device handle released\"\n                : \"media context suspended (no routes) — device handle released\");\n        });\n    }\n\n    // Iterate every tracked page context, pruning dead/closed entries.\n    // Entries are WeakRefs when available: a strong Set would pin contexts\n    // the page abandoned without close() (games, per-interaction contexts)\n    // for the tab's lifetime — each retained context counts against Chrome's\n    // per-tab AudioContext quota, eventually breaking the SITE's own audio.\n    function eachTrackedContext(fn) {\n        for (const entry of Array.from(contexts)) {\n            const ctx = (supportsWeakRef && entry instanceof WeakRef)\n                ? (typeof entry.deref === \"function\" ? entry.deref() : null)\n                : entry;\n            if (!ctx || ctx.state === \"closed\") {\n                contexts.delete(entry);\n                continue;\n            }\n            fn(ctx);\n        }\n    }\n\n    function addTrackedContext(context) {\n        contexts.add(supportsWeakRef ? new WeakRef(context) : context);\n    }\n\n    // Never resume page-created AudioContexts suspended by the site itself.\n    // Only an in-flight extension-owned suspension can be reversed here.\n    function resumeIfSelfSuspended(context) {\n        try {\n            if (context && pendingContextSuspends.has(context)) {\n                resumeContext(context);\n            }\n        } catch (e) {}\n    }\n\n    function disconnectMediaRouteOutput(route) {\n        if (!route) return;\n\n        safeDisconnect(route.gain);\n        safeDisconnect(route.splitter);\n        safeDisconnect(route.leftGain);\n        safeDisconnect(route.rightGain);\n        safeDisconnect(route.merger);\n        safeDisconnect(route.limiter);\n        safeDisconnect(route.analyser);\n        route.outputConnected = false;\n    }\n\n    function cancelMediaRouteRecovery(route) {\n        if (!route || !route.recoveryTimer) return;\n        clearTimeout(route.recoveryTimer);\n        route.recoveryTimer = null;\n    }\n\n    function releaseMediaRoute(element) {\n        const route = mediaRoutes.get(element);\n        if (!route) return;\n\n        cancelMediaRouteRecovery(route);\n        disconnectMediaRouteOutput(route);\n\n        // Do NOT disconnect route.source from route.inputAnalyser, and do NOT delete the\n        // route from mediaRoutes. The MediaElementSourceNode can only be created\n        // once per element per context, so we must keep the existing source node\n        // alive so it can be reconnected when playback resumes (e.g., after\n        // 'ended' the user clicks replay). disconnectMediaRouteOutput already\n        // disconnected gain→destination, so no audio flows while idle.\n        //\n        // The WeakMap entry is automatically collected when the element itself\n        // is GC'd (WeakMap keys are weak), so there is no memory leak.\n\n        try {\n            setNativeVolume(element, getMediaState(element).baseVolume);\n        } catch (e) {\n            log(`media release volume restore failed: ${e && e.message}`);\n        }\n    }\n\n    // Direct MediaStreamSource capture bypasses the HTML player's volume/mute.\n    // Preserve the site's requested controls independently of extension gain.\n    function mediaSourceGain(processor) {\n        if (!processor || processor.sourceKind !== \"mediaStream\" || !processor.element) return 1;\n        const element = processor.element;\n        if (getRequestedMediaMuted(element)) return 0;\n        const base = Number(getMediaState(element).baseVolume);\n        return Number.isFinite(base) ? Math.max(0, Math.min(1, base)) : 1;\n    }\n\n    function clampUnprotectedOutput(processor) {\n        // The native MediaElementSource has already been captured and cannot\n        // be restored by reconnecting the HTML element. If a limited route\n        // fails, connect directly but never allow stale boost to reach it.\n        processor.limiterFallbackActive = true;\n        processor.normalizerGainDb = 0;\n        processor.musicLevelState = null;\n        processor.meterPeakDb = -Infinity;\n        try {\n            const param = processor.gain.gain;\n            const now = processor.context.currentTime;\n            const safeGain = Math.max(0, Math.min(1, effectiveGain())) * mediaSourceGain(processor);\n            param.cancelScheduledValues(now);\n            param.setValueAtTime(safeGain, now);\n            return true;\n        } catch (e) {\n            log(`safe output gain clamp failed: ${e && e.message}`);\n            // Do not connect an unprotected output if its AudioParam may\n            // still hold +20 dB (or a scheduled ramp back to that gain).\n            return false;\n        }\n    }\n\n    function clampDirectOutputGain(processor) {\n        // Do not expose the previous (possibly >1) auto/manual gain on the\n        // first audio block after a limited -> direct route transition.\n        // Reconnecting before the ordinary 15 ms ramp would bypass the\n        // compressor while that old boost is still audible.\n        try {\n            const param = processor.gain.gain;\n            const now = processor.context.currentTime;\n            const safeGain = Math.max(0, Math.min(1, effectiveGain())) * mediaSourceGain(processor);\n            param.cancelScheduledValues(now);\n            param.setValueAtTime(safeGain, now);\n            return true;\n        } catch (e) {\n            log(`direct output safety clamp failed: ${e && e.message}`);\n            // Keep the old limited route connected and retry on a future\n            // state sync; never open a direct path with an unknown AudioParam.\n            return false;\n        }\n    }\n\n    function setGainValue(graph) {\n        const autoGain = state.normalizerEnabled ? dbToGain(graph.normalizerGainDb || 0) : 1;\n        const targetGain = graph.limiterFallbackActive\n            ? Math.min(1, effectiveGain()) : effectiveGain() * autoGain;\n        try {\n            const now = graph.context.currentTime;\n            if (graph.context.state === \"running\") {\n                // Smooth ramp to avoid audible clicks/spikes when the user drags\n                // the slider rapidly. 15ms is short enough to feel responsive but\n                // long enough to prevent zipper noise.\n                graph.gain.gain.cancelScheduledValues(now);\n                graph.gain.gain.setValueAtTime(graph.gain.gain.value, now);\n                graph.gain.gain.linearRampToValueAtTime(targetGain, now + 0.015);\n            } else {\n                graph.gain.gain.value = targetGain;\n            }\n        } catch (e) {\n            log(`gain update failed: ${e && e.message}`);\n        }\n    }\n\n    // Compute the current routing mode string from state. Used by wireGraph and\n    // wireMediaRoute to skip redundant disconnect/reconnect cycles.\n    function safetyLimiterRequired() {\n        // Keep clipping protection for manual positive boosts. At unity or\n        // attenuation with Normalize off, bypass the compressor entirely:\n        // even a nominal -1 dBFS compressor introduces processing/latency.\n        return state.extensionActive && state.enabled &&\n            (state.normalizerEnabled || (!state.muted && state.dB > 0));\n    }\n\n    function currentRoutingMode() {\n        if (!state.extensionActive || !state.enabled) return \"bypass\";\n        return (state.mono ? \"mono\" : \"stereo\") +\n            (safetyLimiterRequired() ? \"-limited\" : \"-direct\");\n    }\n\n    // Connect a mono down-mix chain: gain → splitter → L/R gains → merger → destination.\n    // Used by wireGraph (page-level contexts) and wireMediaRoute (media element routes).\n    function connectMonoChain(gain, splitter, leftGain, rightGain, merger, destination) {\n        connectNative(gain, splitter);\n        connectNative(splitter, leftGain, 0);\n        connectNative(splitter, rightGain, 1);\n        connectNative(leftGain, merger, 0, 0);\n        connectNative(rightGain, merger, 0, 0);\n        connectNative(leftGain, merger, 0, 1);\n        connectNative(rightGain, merger, 0, 1);\n        connectNative(merger, destination);\n    }\n\n    function wireGraph(graph) {\n        // Configure first, but do not raise the gain until the destination is\n        // routed through the limiter. Reversed ordering can briefly expose\n        // an amplified, unprotected direct path on unmute/enable.\n        configureLimiter(graph);\n        const wantMode = currentRoutingMode();\n        if (graph.currentMode === wantMode && !graph.limiterFallbackActive) {\n            setGainValue(graph);\n            return;\n        }\n        if (!safetyLimiterRequired() && !clampDirectOutputGain(graph)) return;\n\n        safeDisconnect(graph.gain);\n        safeDisconnect(graph.splitter);\n        safeDisconnect(graph.leftGain);\n        safeDisconnect(graph.rightGain);\n        safeDisconnect(graph.merger);\n        safeDisconnect(graph.limiter);\n        safeDisconnect(graph.analyser);\n\n        try {\n            const useLimiter = safetyLimiterRequired();\n            const output = useLimiter ? graph.limiter : graph.context.destination;\n            if (state.extensionActive && state.enabled && state.mono) {\n                connectMonoChain(graph.gain, graph.splitter, graph.leftGain, graph.rightGain, graph.merger, output);\n            } else {\n                connectNative(graph.gain, output);\n            }\n            if (useLimiter) {\n                configureLimiter(graph);\n                connectNative(graph.limiter, graph.analyser);\n                connectNative(graph.analyser, graph.context.destination);\n            }\n            // A failed graph rebuild must be retryable on the next state sync.\n            graph.currentMode = wantMode;\n            graph.limiterFallbackActive = false;\n        } catch (e) {\n            graph.currentMode = null;\n            safeDisconnect(graph.gain);\n            safeDisconnect(graph.splitter);\n            safeDisconnect(graph.leftGain);\n            safeDisconnect(graph.rightGain);\n            safeDisconnect(graph.merger);\n            safeDisconnect(graph.limiter);\n            safeDisconnect(graph.analyser);\n            if (clampUnprotectedOutput(graph)) {\n                try {\n                    connectNative(graph.gain, graph.context.destination);\n                } catch (fallbackError) {\n                    log(`graph fallback failed: ${fallbackError && fallbackError.message}`);\n                }\n            }\n            log(`graph wire failed: ${e && e.message}`);\n        }\n        setGainValue(graph);\n    }\n\n    function ensureGraph(context) {\n        if (!context || isOfflineContext(context)) return null;\n        if (graphs.has(context)) return graphs.get(context);\n\n        try {\n            const gain = markNode(context.createGain());\n            // Measure source RMS before the slider and automatic gain.\n            const inputAnalyser = markNode(context.createAnalyser());\n            const splitter = markNode(context.createChannelSplitter(2));\n            const leftGain = markNode(context.createGain());\n            const rightGain = markNode(context.createGain());\n            const merger = markNode(context.createChannelMerger(2));\n            const limiter = markNode(context.createDynamicsCompressor());\n            const analyser = markNode(context.createAnalyser());\n\n            gain.channelInterpretation = \"speakers\";\n            leftGain.gain.value = 0.5;\n            rightGain.gain.value = 0.5;\n            analyser.fftSize = 1024;\n            analyser.smoothingTimeConstant = 0.35;\n            // 8192 frames span ~171ms at 48kHz, overlapping adjacent\n            // 100ms AGC samples rather than leaving ~15ms peak blind spots.\n            inputAnalyser.fftSize = 8192;\n            inputAnalyser.smoothingTimeConstant = 0.35;\n\n            const graph = {\n                context, gain, inputAnalyser, splitter, leftGain, rightGain, merger, limiter, analyser,\n                currentMode: null,\n                limiterFallbackActive: false,\n                normalizerGainDb: 0,\n                meterPeakDb: -Infinity,\n                meterBuffer: new Float32Array(analyser.fftSize),\n                inputBuffer: new Float32Array(inputAnalyser.fftSize)\n            };\n            connectNative(inputAnalyser, gain);\n            graphs.set(context, graph);\n            addTrackedContext(context);\n            wireGraph(graph);\n            return graph;\n        } catch (e) {\n            log(`graph create failed: ${e && e.message}`);\n            return null;\n        }\n    }\n\n    function applyStateToGraphs() {\n        eachTrackedContext((context) => {\n            const graph = graphs.get(context);\n            if (graph) wireGraph(graph);\n        });\n    }\n\n    function getMediaContext() {\n        if (mediaAudioContext && mediaAudioContext.state !== \"closed\") return mediaAudioContext;\n\n        const AudioContextConstructor = getAudioContextConstructor();\n        if (!AudioContextConstructor) return null;\n\n        try {\n            mediaAudioContext = new AudioContextConstructor();\n            return mediaAudioContext;\n        } catch (e) {\n            log(`media context create failed: ${e && e.message}`);\n            return null;\n        }\n    }\n\n    function getMediaSourceUrl(element) {\n        const directSrc = element.currentSrc || element.src;\n        if (directSrc) return directSrc;\n\n        try {\n            const source = element.querySelector && element.querySelector(\"source[src]\");\n            return source ? source.src : \"\";\n        } catch (e) {\n            return \"\";\n        }\n    }\n\n    function isLikelyCrossOriginMedia(element) {\n        // Dangerous debug override: attempt WebAudio capture even when the\n        // media URL is cross-origin. Browsers may output silence for tainted\n        // media; this exists only for troubleshooting/compatibility testing.\n        if (state.forceCorsCapture) return false;\n\n        const src = getMediaSourceUrl(element);\n        if (!src || element.crossOrigin) return false;\n\n        try {\n            const url = new URL(src, document.baseURI);\n            if (url.protocol.indexOf(\"http\") !== 0) return false;\n            // In inherited-origin about:blank frames, location.origin\n            // serializes as \"null\" while the document's effective origin is\n            // the creator's. Prefer document.origin (the effective origin);\n            // an actually-opaque origin (data:, sandboxed without\n            // allow-same-origin) is \"unknown\" rather than cross-origin, so\n            // same-origin media inside such frames is not falsely limited.\n            const pageOrigin = (typeof globalThis.origin === \"string\" && globalThis.origin) || window.location.origin;\n            if (!pageOrigin || pageOrigin === \"null\") return false;\n            return url.origin !== pageOrigin;\n        } catch (e) {\n            return false;\n        }\n    }\n\n    // Sticky per-element DRM flag. Written to a data-* attribute so the\n    // ISOLATED-world content script (which shares DOM attributes but not JS\n    // state) sees it too, for both its routing decisions and its boost-limit\n    // verdict.\n    function markElementRestricted(element) {\n        try {\n            if (element && element.dataset) {\n                element.dataset.vcRestrictedMedia = \"true\";\n                const source = getMediaSourceUrl(element);\n                if (source) element.dataset.vcRestrictedMediaSource = source;\n            }\n        } catch (e) {}\n        // The aggregate page restriction may have just appeared (this element\n        // is now DRM-restricted even if it is detached or in shadow DOM).\n        updatePageMediaRestriction();\n    }\n\n    function pageUsesEme() {\n        try {\n            return document.documentElement.dataset.vcPageUsesEme === \"true\";\n        } catch (e) {\n            return false;\n        }\n    }\n\n    // Engine-aware EME policy (v6.12). Chromium-family browsers (Chrome, Edge,\n    // Brave, Opera, Vivaldi) silence MediaElementAudioSourceNode output for\n    // encrypted/protected content: createMediaElementSource() detaches the\n    // element's native output and feeds the graph zeros, permanently muting\n    // the stream. Gecko (Firefox) is different — it explicitly SUPPORTS\n    // capturing EME media audio through WebAudio (Mozilla bug 1331763, shipped\n    // in Firefox 55: \"creating a MediaElementSource on a media element should\n    // always succeed (no matter it's restricted content or not)\" — Mozilla\n    // blocks only video capture via captureStream, never audio). Verified by\n    // reverse-engineering a competitor booster that boosts Netflix/Widevine on\n    // Firefox with a plain createMediaElementSource + GainNode chain.\n    // So on Gecko, DRM signals do NOT block routing and do NOT clamp the boost\n    // limit. Cross-origin taint, by contrast, silences routed audio in EVERY\n    // engine (spec-mandated) and stays enforced everywhere.\n    //\n    // Detection: navigator.userAgentData exists only in Chromium-family\n    // browsers; a UA containing \"Firefox/\" identifies Gecko. Anything else\n    // (Safari/WebKit, unknown, privacy-hardened UA stripping) keeps the\n    // conservative guard — the default is always \"refuse to route DRM\".\n    function isGeckoRuntime() {\n        try {\n            const ua = (typeof navigator !== \"undefined\" && navigator.userAgent) || \"\";\n            // Firefox-first: a UA that says Firefox proves Gecko even if a\n            // future Firefox release grows a userAgentData shim (which the\n            // old check would have misread as proof of Chromium).\n            if (ua.indexOf(\"Firefox/\") !== -1) return true;\n            if (typeof navigator !== \"undefined\" && navigator.userAgentData) return false;\n            return false;\n        } catch (e) {\n            return false;\n        }\n    }\n    const EME_AUDIO_SILENCED_WHEN_ROUTED = !isGeckoRuntime();\n\n    // Per-element DRM evidence (sticky): `encrypted` fired, or MediaKeys were\n    // attached. Shared with the ISOLATED world (dataset flags +\n    // element.mediaKeys).\n    function elementDrmEvidence(element) {\n        if (!element) return false;\n        try {\n            const keys = element.mediaKeys || element.webkitKeys;\n            if (element.dataset && element.dataset.vcRestrictedMedia === \"true\") {\n                const previous = element.dataset.vcRestrictedMediaSource;\n                const current = getMediaSourceUrl(element);\n                if (previous && current && previous !== current && !keys) {\n                    delete element.dataset.vcRestrictedMedia;\n                    delete element.dataset.vcRestrictedMediaSource;\n                } else {\n                    return true;\n                }\n            }\n            if (keys) return true;\n        } catch (e) {\n            // An uninspectable DRM state is not proof of a clear stream.\n            return true;\n        }\n        return false;\n    }\n\n    // Gecko keys-attached marker: Gecko's setMediaKeys() throws\n    // NotSupportedError when the element is already audio-captured\n    // (MozAudioCaptured), so EME elements become routable only AFTER keys\n    // attach. The setMediaKeys patch below writes vcEmeKeysAttached on\n    // native success.\n    function updateEmeKeysAttachedMarker(element, mediaKeys) {\n        if (!element || !element.dataset) return;\n        if (mediaKeys) element.dataset.vcEmeKeysAttached = \"true\";\n        else delete element.dataset.vcEmeKeysAttached;\n    }\n\n    function elementEmeKeysAttached(element) {\n        if (!element) return false;\n        try {\n            if (element.mediaKeys) return true;\n            if (element.dataset && element.dataset.vcEmeKeysAttached === \"true\") return true;\n        } catch (e) {\n            return false;\n        }\n        return false;\n    }\n\n    // Pending EME suspect: the page was granted EME access (probe) and the\n    // element has a blob: (MSE) source without per-element DRM evidence.\n    // Routing is refused while the element is under suspicion; if no\n    // evidence lands, the element is clear media and may be routed (Plex\n    // probes DRM at startup while playing clear direct-play content —\n    // issue #70).\n    //\n    // v6.14: suspicion is no longer cleared by a blind 3-second timer (v6.13\n    // — 3s of un-boosted playback on every probed-but-clear page). It is\n    // cleared by DECRYPTION PROOF: the element's currentTime actually\n    // advancing. EME content cannot decode a single frame without MediaKeys\n    // attached to that element, and every key-attachment path is visible to\n    // us (patched setMediaKeys/webkitSetMediaKeys — MAIN-world patches\n    // installed at document_start, before any page script runs; the\n    // element.mediaKeys / webkitKeys properties; the 'encrypted' init-data\n    // event). Therefore:\n    //   * progress + zero evidence  ⇒  clear media  ⇒  safe to route\n    //   * no progress (currentTime frozen while \"playing\" — playback blocked\n    //     waiting on a license) ⇒ keep refusing; the evidence race cannot\n    //     be lost because encrypted content cannot produce progress.\n    // Progress is observed at timeupdate cadence (spec: 15-250ms, ~4Hz in\n    // Chromium) via the per-element timeupdate listener, plus the 1s sweep\n    // as a backup, so clear MSE content routes within a couple hundred\n    // milliseconds of actually playing. When the page constructs MediaKeys\n    // (setMediaKeys imminent), earned proof is RESET (see the createMediaKeys\n    // patch) — routing then waits for post-restart progress or the evidence\n    // itself.\n    const EME_PENDING_MIN_PROGRESS_S = 0.01; // epsilon: supports playbackRate >= 0.04\n\n    function isPendingEmeSuspect(element) {\n        // Probe-level gate (v6.9 semantics): a page that was GRANTED key\n        // system access may attach keys to this blob: element at any moment.\n        // Refuse routing until decryption proof or DRM evidence arrives\n        // (Plex plays clear direct-play MSE on pages that probe DRM at\n        // startup).\n        if (!pageUsesEme()) return false;\n        const src = getMediaSourceUrl(element);\n        return Boolean(src) && src.indexOf(\"blob:\") === 0;\n    }\n\n    function resetEmePending(element) {\n        const entry = mediaState.get(element);\n        if (!entry) return;\n        entry.emePendingProgress = false;\n        entry.emePendingLastTime = undefined;\n    }\n\n    function emePendingCleared(element) {\n        // Decryption-proof gate. Observes currentTime on every evaluation\n        // (each evaluation also refreshes the baseline, so scripted seeks —\n        // a page setting currentTime — are recorded as baseline moves, not\n        // progress; genuine decode progress is a positive delta while not\n        // seeking).\n        const entry = getMediaState(element);\n        if (entry.emePendingProgress) return true;\n        let now = 0;\n        let seeking = false;\n        try {\n            now = Number(element.currentTime);\n            if (typeof element.seeking === \"boolean\") seeking = element.seeking;\n        } catch (e) {\n            return false;\n        }\n        if (!Number.isFinite(now)) return false;\n        const last = entry.emePendingLastTime;\n        entry.emePendingLastTime = now;\n        if (last !== undefined && !seeking && now > last + EME_PENDING_MIN_PROGRESS_S) {\n            entry.emePendingProgress = true;\n            log(`EME pending cleared by playback progress (clear media): ${getMediaSourceUrl(element)}`);\n            return true;\n        }\n        return false;\n    }\n\n    // DRM pipelines always use MSE, and MSE playback surfaces as a blob: URL.\n    // EME init data (encrypted event) and setMediaKeys can land AFTER playback\n    // starts when license setup is slow, so while a page is known to use EME we\n    // conservatively treat blob-sourced media as protected too. This closes the\n    // window where an element gets routed through WebAudio a few ms before its\n    // DRM flags appear — a one-way trip to permanent silence (on engines that\n    // silence protected audio; see EME_AUDIO_SILENCED_WHEN_ROUTED).\n    function isLikelyDrmMedia(element) {\n        // Debug override: deliberately bypass every DRM/EME routing guard and\n        // attempt MediaElementAudioSource capture even when it may break the\n        // site's protected-media pipeline. Cross-origin checks remain separate.\n        if (state.forceDrmCapture) return false;\n\n        // ROUTING gate. Returns true when the element must NOT be captured\n        // into WebAudio right now:\n        //  * Chromium (EME_AUDIO_SILENCED_WHEN_ROUTED): any per-element DRM\n        //    evidence, plus pending EME suspects (probe granted + blob: MSE\n        //    source) until decryption proof or evidence arrives.\n        //  * Gecko: EME audio IS routable (bug 1331763), but only once keys\n        //    are attached — capturing first makes the site's setMediaKeys()\n        //    throw NotSupportedError and breaks playback. Evidence without\n        //    keys, and pending suspects without proof, still refuse routing.\n        // Probe-only pages (Plex) never restrict the verdict: probing must\n        // not produce a false \"restricted\" note or a permanent routing\n        // refusal for clear MSE content (issue #70).\n        if (!element) return false;\n        if (EME_AUDIO_SILENCED_WHEN_ROUTED) {\n            if (elementDrmEvidence(element)) return true;\n            if (!isPendingEmeSuspect(element)) return false;\n            return !emePendingCleared(element);\n        }\n        if (elementEmeKeysAttached(element)) return false;\n        if (elementDrmEvidence(element)) return true;\n        if (!isPendingEmeSuspect(element)) return false;\n        return !emePendingCleared(element);\n    }\n\n    // Aggregate, DOM-visible summary of every tracked media element's boost\n    // limitation (DRM-restricted or cross-origin). The ISOLATED-world content\n    // script derives its popup verdict from document.querySelectorAll, which\n    // can only see elements attached to this document's light DOM — it is\n    // blind to the detached players many sites use (treblo.com and suno.com\n    // create <audio> via createElement/new Audio and never append it) and to\n    // elements hidden inside shadow DOM. This hook tracks ALL of those\n    // (claimed at creation/first play/first volume write), so publishing the\n    // aggregate on the documentElement lets the content script's boost-limit\n    // verdict include them.\n    let lastPublishedPageRestriction = null;\n    // True once a publish reached the controller with a live bridge token.\n    // A publish made before the first setState handshake is lost (postToContentScript\n    // no-ops without a token), and the play/encrypted dedupe below would then\n    // never re-send it — so setState re-publishes until this flips (issue: the\n    // userscript edition never clamped its slider on DRM sites).\n    let restrictionPublishedWithToken = false;\n    let pendingRelaxation = null; // { restriction, since } — surviving the hysteresis window\n    const RESTRICTION_RELAX_DELAY_MS = 500;\n\n    function restrictionSeverity(value) {\n        return value === \"restricted\" ? 2 : (value === \"cross-origin\" ? 1 : 0);\n    }\n\n    function publishPageMediaRestriction(restriction) {\n        lastPublishedPageRestriction = restriction;\n        restrictionPublishedWithToken = Boolean(bridgeToken);\n        try {\n            const ds = document.documentElement.dataset;\n            if (restriction) ds.vcPageMediaRestriction = restriction;\n            else delete ds.vcPageMediaRestriction;\n            log(`page media restriction: ${restriction || \"none\"}`);\n        } catch (e) {\n            log(`page media restriction publish failed: ${e && e.message}`);\n        }\n        // Tell the content script immediately: its boost-limit verdict caches\n        // for a second, and without this nudge a freshly-restricted page (DRM\n        // handshake completing, cross-origin src appearing) would keep serving\n        // the stale unrestricted verdict until the cache expires.\n        postToContentScript(\"pageRestrictionChanged\", { restriction });\n    }\n\n    function updatePageMediaRestriction(forcePublish) {\n        let restriction = \"\";\n        for (const element of mediaElements) {\n            // A paused/ended DRM player must not cap a separate clear player;\n            // routing guards remain active when playback begins.\n            if (!isMediaPlaying(element)) continue;\n            // VERDICT (the popup note + slider clamp) requires per-element\n            // DRM evidence on engines that silence routed EME audio. The\n            // pending window and page-level probes gate ROUTING only (see\n            // isLikelyDrmMedia) — a probed-but-clear page (Plex) must not\n            // show a restriction note (issue #70). On Gecko, DRM audio is\n            // routable (bug 1331763), so the verdict never restricts.\n            if (!state.forceDrmCapture && EME_AUDIO_SILENCED_WHEN_ROUTED && elementDrmEvidence(element)) {\n                restriction = \"restricted\";\n                break; // most severe; no need to keep scanning\n            }\n            if (!restriction && isLikelyCrossOriginMedia(element)) {\n                restriction = \"cross-origin\";\n            }\n        }\n\n        if (restriction === lastPublishedPageRestriction && !forcePublish) {\n            // Nothing new to say; a pending relaxation that matches the\n            // published value is stale (transient during a src swap).\n            pendingRelaxation = null;\n            return;\n        }\n\n        if (lastPublishedPageRestriction === null || forcePublish) {\n            // First computation on this page — publish immediately. A forced\n            // re-publish (setState token adoption) re-sends the current\n            // aggregate even if unchanged: it may have been lost pre-token.\n            pendingRelaxation = null;\n            publishPageMediaRestriction(restriction);\n            return;\n        }\n\n        if (restrictionSeverity(restriction) > restrictionSeverity(lastPublishedPageRestriction)) {\n            // Tightening (a restriction appeared or got more severe): publish\n            // at once — the popup must clamp its slider range BEFORE the user\n            // can drag into a region that cannot actually be boosted.\n            pendingRelaxation = null;\n            publishPageMediaRestriction(restriction);\n            return;\n        }\n\n        // Relaxation (\"\" while a new src loads after a track change, or\n        // \"cross-origin\" after \"restricted\"): src swaps make the aggregate\n        // transiently compute a LOWER value while the next source resolves.\n        // Publishing that instantly would flash the boost-limit note off and\n        // back on (the same visible symptom as the v6.8 cross-frame race).\n        // Require the relaxed value to stay stable for the hysteresis window;\n        // the 1s recompute interval will publish it on a later tick.\n        if (!pendingRelaxation || pendingRelaxation.restriction !== restriction) {\n            pendingRelaxation = { restriction, since: Date.now() };\n        } else if (Date.now() - pendingRelaxation.since >= RESTRICTION_RELAX_DELAY_MS) {\n            publishPageMediaRestriction(restriction);\n            pendingRelaxation = null;\n        }\n    }\n\n    function patchEmeApi() {\n        // EME awareness. On engines that silence protected audio in WebAudio\n        // (Chromium-family — see EME_AUDIO_SILENCED_WHEN_ROUTED),\n        // createMediaElementSource() on a DRM element detaches the native\n        // output and feeds the graph zeros, permanently muting the stream\n        // (there is no way back). To prevent it, we watch the EME entry\n        // points and flag protected elements/pages BEFORE any routing decision\n        // is made:\n        //   * setMediaKeys(keys) marks that element restricted (sticky).\n        //   * requestMediaKeySystemAccess() resolving marks the page as EME-using\n        //     (feeds isLikelyDrmMedia's conservative blob: heuristic).\n        // On Gecko (Firefox) the flags are still recorded for reporting, but\n        // they no longer gate routing or the verdict: Firefox routes EME audio\n        // through WebAudio audibly (bug 1331763), so DRM media is boostable\n        // there. The gates consult EME_AUDIO_SILENCED_WHEN_ROUTED.\n        if (window.HTMLMediaElement && window.HTMLMediaElement.prototype &&\n            !window.HTMLMediaElement.prototype.__volumeControlSetMediaKeysPatched) {\n            const proto = window.HTMLMediaElement.prototype;\n            try {\n                if (typeof nativeSetMediaKeys === \"function\") {\n                    proto.setMediaKeys = function patchedSetMediaKeys(mediaKeys) {\n                        if (mediaKeys) {\n                            if (EME_AUDIO_SILENCED_WHEN_ROUTED) {\n                                markElementRestricted(this);\n                                log(\"setMediaKeys: element marked DRM-restricted (WebAudio routing blocked)\");\n                            } else {\n                                log(\"setMediaKeys: EME keys attaching (Gecko: routable once attached)\");\n                            }\n                        }\n                        const setResult = nativeSetMediaKeys.apply(this, arguments);\n                        if (!EME_AUDIO_SILENCED_WHEN_ROUTED) {\n                            // Gecko: route only AFTER keys attach —\n                            // setMediaKeys throws NotSupportedError on an\n                            // already-audio-captured element. Keep the marker\n                            // synchronized with native success, including\n                            // setMediaKeys(null), so a reused element cannot\n                            // retain stale \"keys attached\" evidence.\n                            const el = this;\n                            Promise.resolve(setResult).then(() => {\n                                try {\n                                    updateEmeKeysAttachedMarker(el, mediaKeys);\n                                } catch (e) {}\n                                updatePageMediaRestriction();\n                                applyMediaElementState(el);\n                            }, () => {});\n                        }\n                        return setResult;\n                    };\n                }\n                if (typeof nativeClearMediaKeys === \"function\") {\n                    proto.clearMediaKeys = function patchedClearMediaKeys() {\n                        const result = nativeClearMediaKeys.apply(this, arguments);\n                        if (!EME_AUDIO_SILENCED_WHEN_ROUTED) {\n                            // Gecko: clearMediaKeys detaches keys natively - clear the\n                            // keys-attached marker so a reused element cannot retain\n                            // stale \"keys attached\" evidence (mirrors setMediaKeys).\n                            const el = this;\n                            Promise.resolve(result).then(() => {\n                                try {\n                                    updateEmeKeysAttachedMarker(el, null);\n                                } catch (e) {}\n                                updatePageMediaRestriction();\n                                applyMediaElementState(el);\n                            }, () => {});\n                        }\n                        return result;\n                    };\n                    Object.defineProperty(proto, \"__volumeControlClearMediaKeysPatched\", {\n                        value: true,\n                        configurable: true,\n                        enumerable: false\n                    });\n                }\n                if (typeof nativeWebkitSetMediaKeys === \"function\") {\n                    proto.webkitSetMediaKeys = function patchedWebkitSetMediaKeys(mediaKeys) {\n                        if (mediaKeys) markElementRestricted(this);\n                        return nativeWebkitSetMediaKeys.apply(this, arguments);\n                    };\n                }\n                Object.defineProperty(proto, \"__volumeControlSetMediaKeysPatched\", {\n                    value: true,\n                    configurable: true,\n                    enumerable: false\n                });\n            } catch (e) {\n                log(`setMediaKeys patch failed: ${e && e.message}`);\n            }\n        }\n\n        if (window.Navigator && window.Navigator.prototype &&\n            typeof window.Navigator.prototype.requestMediaKeySystemAccess === \"function\" &&\n            !window.Navigator.prototype.__volumeControlRmksaPatched) {\n            try {\n                window.Navigator.prototype.requestMediaKeySystemAccess = function patchedRequestMediaKeySystemAccess() {\n                    const result = nativeRequestMediaKeySystemAccess.apply(this, arguments);\n                    // Only flag the page when a CDM is actually GRANTED. Players\n                    // that merely probe support and fall back to clear media\n                    // reject here and must not trip the conservative gate.\n                    try {\n                        Promise.resolve(result).then(() => {\n                            try {\n                                document.documentElement.dataset.vcPageUsesEme = \"true\";\n                            } catch (e) {}\n                            log(\"EME key system access granted — page flagged as using DRM\");\n                            // The EME+blob heuristic in isLikelyDrmMedia may\n                            // now classify tracked elements as protected.\n                            updatePageMediaRestriction();\n                        }, () => {});\n                    } catch (e) {}\n                    return result;\n                };\n                Object.defineProperty(window.Navigator.prototype, \"__volumeControlRmksaPatched\", {\n                    value: true,\n                    configurable: true,\n                    enumerable: false\n                });\n            } catch (e) {\n                log(`requestMediaKeySystemAccess patch failed: ${e && e.message}`);\n            }\n        }\n\n        // v6.13: two-level EME page detection. requestMediaKeySystemAccess\n        // resolving (above) only proves the page PROBED DRM support —\n        // app.plex.tv probes all three key systems at startup while playing\n        // clear direct-play content. The blob:-heuristic pending gate\n        // OPENS on that probe (requestMediaKeySystemAccess granted);\n        // actually constructing MediaKeys is the strong signal that\n        // setMediaKeys is imminent, so it RESETS any earned decryption\n        // proof (v6.14; v6.13 restarted the grace clock): clear media\n        // re-proves within one timeupdate (~250ms) if the element keeps\n        // progressing, while a would-be-DRM element stalls until the\n        // evidence lands.\n        if (window.MediaKeySystemAccess && window.MediaKeySystemAccess.prototype &&\n            typeof window.MediaKeySystemAccess.prototype.createMediaKeys === \"function\" &&\n            !window.MediaKeySystemAccess.prototype.__volumeControlCmkPatched) {\n            try {\n                window.MediaKeySystemAccess.prototype.createMediaKeys = function patchedCreateMediaKeys() {\n                    const result = nativeCreateMediaKeys.apply(this, arguments);\n                    try {\n                        document.documentElement.dataset.vcPageEmeActive = \"true\";\n                        log(\"MediaKeys created — page flagged as EME-active\");\n                        // The page is about to attach keys: reset the earned\n                        // progress proof for every tracked element so the\n                        // pending gate re-verifies after this point (fresh\n                        // timeupdate progress, or the imminent evidence).\n                        // Also bump a document-level sequence counter so the\n                        // ISOLATED-world content script invalidates its own\n                        // mirror of the proof (dataset is shared DOM).\n                        try {\n                            const ds = document.documentElement.dataset;\n                            ds.vcEmeResetSeq = String((Number(ds.vcEmeResetSeq) || 0) + 1);\n                        } catch (e) {}\n                        for (const element of Array.from(mediaElements)) {\n                            resetEmePending(element);\n                        }\n                        updatePageMediaRestriction();\n                        applyStateToMediaElements();\n                    } catch (e) {}\n                    return result;\n                };\n                Object.defineProperty(window.MediaKeySystemAccess.prototype, \"__volumeControlCmkPatched\", {\n                    value: true,\n                    configurable: true,\n                    enumerable: false\n                });\n            } catch (e) {\n                log(`createMediaKeys patch failed: ${e && e.message}`);\n            }\n        }\n    }\n\n    function createMediaRouteSource(context, element) {\n        // DRM-protected media must NEVER be routed through WebAudio on engines\n        // that silence protected audio (Chromium-family): the browser outputs\n        // silence for protected content in the graph while the element's native\n        // output stays detached — permanently muting the stream. On Gecko\n        // (Firefox), EME audio flows through the graph (bug 1331763), so\n        // isLikelyDrmMedia() returns false there and DRM media routes normally.\n        // Cross-origin taint, in every engine, still falls back to native\n        // volume scaling (spec-mandated silence when routed).\n        if (isLikelyDrmMedia(element)) {\n            log(`skipping MediaElementAudioSource for DRM-restricted media: ${getMediaSourceUrl(element)}`);\n            return null;\n        }\n\n        // captureStream() adds a delayed parallel copy, so blocked media falls back to native volume.\n        if (isLikelyCrossOriginMedia(element)) {\n            log(`skipping MediaElementAudioSource for cross-origin media: ${getMediaSourceUrl(element)}`);\n            return null;\n        }\n\n        try {\n            return {\n                source: markNode(context.createMediaElementSource(element)),\n                kind: \"mediaElement\",\n                muteNative: false,\n                stream: null\n            };\n        } catch (e) {\n            log(`createMediaElementSource failed: ${e && e.message}`);\n\n            // WebRTC call audio is commonly exposed through media.srcObject.\n            // Some engines/pages reject MediaElementAudioSourceNode for that\n            // element. If this was NOT the \"element already has a source node\"\n            // case, capture the MediaStream directly and silence the native\n            // element while our graph is connected so the call is not doubled.\n            const stream = getAudioMediaStream(element);\n            const alreadyOwned = e && (e.name === \"InvalidStateError\" || /already.*MediaElement/i.test(String(e.message || \"\")));\n            if (stream && !alreadyOwned && typeof context.createMediaStreamSource === \"function\") {\n                try {\n                    return {\n                        source: markNode(context.createMediaStreamSource(stream)),\n                        kind: \"mediaStream\",\n                        muteNative: true,\n                        stream\n                    };\n                } catch (streamError) {\n                    log(`createMediaStreamSource failed: ${streamError && streamError.message}`);\n                }\n            }\n        }\n\n        return null;\n    }\n\n    function readMediaSrcObject(element) {\n        try {\n            if (nativeSrcObjectDescriptor && nativeSrcObjectDescriptor.get) {\n                return nativeSrcObjectDescriptor.get.call(element);\n            }\n            return element && element.srcObject;\n        } catch (e) {\n            return null;\n        }\n    }\n\n    function isMediaStreamLike(value) {\n        return Boolean(value && typeof value.getTracks === \"function\" && typeof value.getAudioTracks === \"function\");\n    }\n\n    function getAudioMediaStream(element) {\n        const stream = readMediaSrcObject(element);\n        if (!isMediaStreamLike(stream)) return null;\n        try {\n            return stream.getAudioTracks().length ? stream : null;\n        } catch (e) {\n            return null;\n        }\n    }\n\n    function readNativeVolume(element) {\n        try {\n            if (nativeVolumeDescriptor && nativeVolumeDescriptor.get) {\n                return nativeVolumeDescriptor.get.call(element);\n            }\n        } catch (e) {\n            log(`native volume read failed: ${e && e.message}`);\n        }\n        return 1;\n    }\n\n    function setNativeVolume(element, value) {\n        const entry = getMediaState(element);\n        // An unchanged write can fire redundant player events and occasionally\n        // cause third-party volume managers to fight the extension.\n        if (Math.abs(readNativeVolume(element) - value) <= 0.000001) {\n            entry.lastNativeVolume = value; // last extension-owned native write\n            return;\n        }\n        entry.applyingVolume = true;\n        try {\n            if (nativeVolumeDescriptor && nativeVolumeDescriptor.set) {\n                nativeVolumeDescriptor.set.call(element, value);\n                entry.lastNativeVolume = value; // last extension-owned native write\n            }\n        } catch (e) {\n            log(`native volume set failed: ${e && e.message}`);\n        } finally {\n            entry.applyingVolume = false;\n        }\n    }\n\n    // Browser-provided video controls and isolated-world scripts can change the\n    // underlying native volume WITHOUT going through patchedVolumeSetter.\n    // Treat that real change as the player's chosen base instead of snapping\n    // the slider back to an outdated extension-stored base on volumechange.\n    function adoptNativePlayerVolume(element, entry) {\n        const actual = readNativeVolume(element);\n        if (!Number.isFinite(actual) || actual < 0 || actual > 1) return false;\n        if (Number.isFinite(entry.lastNativeVolume) &&\n            Math.abs(actual - entry.lastNativeVolume) <= 0.000001) return false;\n        entry.baseVolume = actual;\n        return true;\n    }\n\n    function getMediaState(element) {\n        let entry = mediaState.get(element);\n        if (!entry) {\n            entry = {\n                baseVolume: readNativeVolume(element),\n                applyingVolume: false,\n                lastObservedNativeMuted: readNativeMuted(element),\n                listenersInstalled: false,\n                listenerCleanup: null,\n                streamBacked: isMediaStreamLike(readMediaSrcObject(element)),\n                streamCleanup: null\n            };\n            mediaState.set(element, entry);\n        }\n        return entry;\n    }\n\n    function mediaNeedsAudioRoute() {\n        if (!state.extensionActive || !state.enabled) return false;\n        if (state.debugRouteMode === \"native\") return false;\n        if (state.debugRouteMode === \"webaudio\") return true;\n        return state.muted || state.mono || state.normalizerEnabled || getGainValue(state.dB) > 1;\n    }\n\n    function pageAudioNeedsRoute() {\n        return state.extensionActive && state.enabled && (state.muted || state.mono || state.normalizerEnabled || Number(state.dB) !== 0);\n    }\n\n    function routeRecordedDestinationConnections() {\n        if (!pageAudioNeedsRoute()) return;\n\n        for (const entry of Array.from(destinationConnections)) {\n            if (entry.routed) continue;\n            const source = nodeFromRef(entry.sourceRef);\n            const dest = nodeFromRef(entry.destinationRef);\n            if (!source || !dest) {\n                destinationConnections.delete(entry);\n                continue;\n            }\n\n            const entryContext = nodeFromRef(entry.contextRef);\n            if (!entryContext || entryContext.state === \"closed\") {\n                // Context died/closed while its nodes stay alive: purge the\n                // stale entry instead of leaving it to the 30s sweep.\n                destinationConnections.delete(entry);\n                continue;\n            }\n\n            // Re-routing implies audio should flow; revive a context we\n            // idled out or these sources would play into silence.\n            resumeIfSelfSuspended(entryContext);\n\n            const graph = ensureGraph(entryContext);\n            if (!graph) continue;\n\n            try {\n                disconnectNative(source, dest, entry.outputIndex, entry.inputIndex);\n            } catch (e) {\n                log(`native destination disconnect failed: ${e && e.message}`);\n                continue;\n            }\n\n            try {\n                connectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\n                entry.routed = true;\n            } catch (e) {\n                log(`recorded destination route failed: ${e && e.message}`);\n                try {\n                    connectNative(source, dest, entry.outputIndex, entry.inputIndex);\n                    entry.routed = false;\n                } catch (rollbackError) {\n                    log(`recorded destination rollback failed: ${rollbackError && rollbackError.message}`);\n                }\n            }\n        }\n    }\n\n    function unrouteDestinationConnections() {\n        // When volume is at 0 dB with mono off, restore original source→destination\n        // connections and remove the extension's gain node from the audio path.\n        // This lets page-level AudioContexts go fully idle (no running gain node)\n        // and prevents the extension from holding Bluetooth devices active.\n        if (pageAudioNeedsRoute()) return;\n\n        for (const entry of Array.from(destinationConnections)) {\n            if (!entry.routed) continue;\n            const source = nodeFromRef(entry.sourceRef);\n            const dest = nodeFromRef(entry.destinationRef);\n            if (!source || !dest) {\n                destinationConnections.delete(entry);\n                continue;\n            }\n\n            const entryContext = nodeFromRef(entry.contextRef);\n            if (!entryContext || entryContext.state === \"closed\") {\n                // Context died/closed while its nodes stay alive: purge the\n                // stale entry instead of leaving it to the 30s sweep.\n                destinationConnections.delete(entry);\n                continue;\n            }\n\n            const graph = graphs.get(nodeFromRef(entry.contextRef));\n            if (!graph) continue;\n\n            try {\n                disconnectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\n            } catch (e) {\n                log(`unroute disconnect failed: ${e && e.message}`);\n                continue;\n            }\n\n            try {\n                connectNative(source, dest, entry.outputIndex, entry.inputIndex);\n                entry.routed = false;\n            } catch (e) {\n                log(`unroute reconnect failed: ${e && e.message}`);\n                try {\n                    connectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\n                    entry.routed = true;\n                } catch (rollbackError) {\n                    log(`unroute rollback failed: ${rollbackError && rollbackError.message}`);\n                }\n            }\n        }\n    }\n\n    function routeHowlerGlobal() {\n        if (!pageAudioNeedsRoute()) return;\n\n        const howler = window.Howler;\n        if (!howler || !howler.ctx || !howler.masterGain) return;\n\n        const masterGain = howler.masterGain;\n        if (howlerRoutes.has(masterGain)) return;\n\n        // Howler is about to play through this context; if we idled it out\n        // earlier, revive it so the site's sounds are not swallowed.\n        resumeIfSelfSuspended(howler.ctx);\n\n        const existingRoute = findDestinationConnection(masterGain, howler.ctx.destination, undefined, undefined);\n        if (existingRoute && existingRoute.routed) {\n            howlerRoutes.set(masterGain, { context: howler.ctx, graph: graphs.get(howler.ctx) });\n            return;\n        }\n\n        const graph = ensureGraph(howler.ctx);\n        if (!graph) return;\n\n        try {\n            disconnectNative(masterGain, howler.ctx.destination);\n        } catch (e) {\n            log(`Howler master disconnect failed: ${e && e.message}`);\n            return;\n        }\n\n        try {\n            connectNative(masterGain, graph.inputAnalyser);\n            howlerRoutes.set(masterGain, { context: howler.ctx, graph });\n            trackDestinationConnection(masterGain, howler.ctx.destination, undefined, undefined, true);\n            log(\"Howler master gain routed\");\n        } catch (e) {\n            log(`Howler master route failed: ${e && e.message}`);\n            try {\n                connectNative(masterGain, howler.ctx.destination);\n            } catch (rollbackError) {\n                log(`Howler master rollback failed: ${rollbackError && rollbackError.message}`);\n            }\n        }\n    }\n\n    function unrouteHowlerGlobal() {\n        if (pageAudioNeedsRoute()) return;\n\n        const howler = window.Howler;\n        if (!howler || !howler.ctx || !howler.masterGain) return;\n\n        const masterGain = howler.masterGain;\n        const route = howlerRoutes.get(masterGain);\n        if (!route) return;\n\n        const entry = findDestinationConnection(masterGain, howler.ctx.destination, undefined, undefined);\n        // unrouteDestinationConnections runs before this function and already\n        // restored masterGain -> destination when its tracked entry is no\n        // longer marked routed. Do not connect that native path a second time.\n        if (entry && !entry.routed) {\n            howlerRoutes.delete(masterGain);\n            destinationConnections.delete(entry);\n            return;\n        }\n\n        const graph = route.graph;\n        if (!graph) {\n            log(\"Howler master unroute deferred: missing routed graph\");\n            return;\n        }\n\n        try {\n            disconnectNative(masterGain, graph.inputAnalyser);\n        } catch (e) {\n            log(`Howler unroute disconnect failed: ${e && e.message}`);\n            return;\n        }\n\n        try {\n            connectNative(masterGain, howler.ctx.destination);\n            howlerRoutes.delete(masterGain);\n            if (entry) destinationConnections.delete(entry);\n            log(\"Howler master gain unrouted (restored native path)\");\n        } catch (e) {\n            log(`Howler unroute reconnect failed: ${e && e.message}`);\n            // Preserve the original audio route when reconnecting native fails.\n            // Otherwise the Howler master stays detached and the page goes\n            // silent until an unrelated playback event repairs the graph.\n            try {\n                connectNative(masterGain, graph.inputAnalyser);\n                if (entry) entry.routed = true;\n            } catch (rollbackError) {\n                log(`Howler unroute rollback failed: ${rollbackError && rollbackError.message}`);\n            }\n        }\n    }\n\n    function routeKnownAudioLibraries() {\n        // Route or unroute depending on current state. When volume returns to\n        // 0 dB with mono off, unroute so the page's audio path is native again.\n        if (pageAudioNeedsRoute()) {\n            routeHowlerGlobal();\n        } else {\n            unrouteHowlerGlobal();\n        }\n    }\n\n    function setMediaGainValue(route) {\n        const autoGain = state.normalizerEnabled ? dbToGain(route.normalizerGainDb || 0) : 1;\n        const targetGain = ((route.limiterFallbackActive || route.fallbackDirectOnly)\n            ? Math.max(0, Math.min(1, effectiveGain())) : effectiveGain() * autoGain) *\n            mediaSourceGain(route);\n\n        try {\n            const now = route.context.currentTime;\n            if (route.context.state === \"running\") {\n                // Smooth ramp to avoid audible clicks/spikes.\n                route.gain.gain.cancelScheduledValues(now);\n                route.gain.gain.setValueAtTime(route.gain.gain.value, now);\n                route.gain.gain.linearRampToValueAtTime(targetGain, now + 0.015);\n            } else {\n                route.gain.gain.value = targetGain;\n            }\n        } catch (e) {\n            log(`media gain update failed: ${e && e.message}`);\n        }\n    }\n\n    function resetMediaBoundaryGain(route) {\n        // Reusing an HTMLMediaElement keeps its previous AudioParam. The\n        // normalizer may have amplified a quiet track significantly. A\n        // 15ms ramp after the next track starts is too late to avoid a short\n        // loud burst, even when the rest of the output is limiter-protected.\n        try {\n            const param = route.gain.gain;\n            const now = route.context.currentTime;\n            const limited = route.outputConnected && !route.limiterFallbackActive &&\n                typeof route.currentMode === \"string\" && route.currentMode.endsWith(\"-limited\");\n            const manual = effectiveGain() * mediaSourceGain(route);\n            // Seeking may preserve negative automatic gain from the preceding\n            // passage. Resetting straight to manual/unity briefly makes loud\n            // material MUCH louder than it was before the seek.\n            const retainedAuto = state.normalizerEnabled\n                ? dbToGain(Math.min(0, Number(route.normalizerGainDb) || 0)) : 1;\n            const combined = manual * retainedAuto;\n            // Never expose positive gain if this path is direct or still\n            // waiting for the limiter to reconnect.\n            const safe = limited ? combined : Math.min(1, combined);\n            param.cancelScheduledValues(now);\n            param.setValueAtTime(Math.max(0, safe), now);\n            return true;\n        } catch (e) {\n            // If we cannot reset a stale boosted AudioParam, disconnect the\n            // route until a future state sync can safely reset it. The reset\n            // flag stays set to guard every attempted reconnection.\n            disconnectMediaRouteOutput(route);\n            log(`source boundary gain reset failed: ${e && e.message}`);\n            return false;\n        }\n    }\n\n    function wireMediaRoute(route) {\n        if (route.fallbackDirectOnly) {\n            // A captured MediaElementSource cannot go back to native audio.\n            // Retry a minimal source -> clamped gain -> destination chain\n            // without ever exposing positive gain outside a limiter.\n            if (route.sourceGainResetPending) {\n                if (!resetMediaBoundaryGain(route)) return;\n                route.sourceGainResetPending = false;\n            }\n            if (!clampUnprotectedOutput(route)) return;\n            if (!route.sourceConnected) {\n                try {\n                    connectNative(route.source, route.gain);\n                    route.sourceConnected = true;\n                } catch (e) {\n                    log(`media rescue source reconnect failed: ${e && e.message}`);\n                    return;\n                }\n            }\n            if (!route.outputConnected) {\n                try {\n                    connectNative(route.gain, route.context.destination);\n                    route.outputConnected = true;\n                    route.recoveryAttempts = 0;\n                } catch (e) {\n                    log(`media rescue output reconnect failed: ${e && e.message}`);\n                    return;\n                }\n            }\n            // The recovery path has no limiter: later gain updates must\n            // also remain <= unity, including when Normalize is on.\n            clampUnprotectedOutput(route);\n            if (route.outputConnected) route.recoveryAttempts = 0;\n            return;\n        }\n        if (route.sourceGainResetPending) {\n            if (!resetMediaBoundaryGain(route)) return;\n            route.sourceGainResetPending = false;\n        }\n        // A ceiling change is independent of routing/mono/boost mode.\n        configureLimiter(route);\n        // Skip the disconnect/reconnect cycle if the routing mode hasn't changed\n        // AND the output is still connected. On resume from pause, the output\n        // was disconnected by disconnectMediaRouteOutput but currentMode was\n        // not cleared, so we must fall through and reconnect.\n        const wantMode = currentRoutingMode();\n        if (route.currentMode === wantMode && route.outputConnected && !route.limiterFallbackActive) {\n            setMediaGainValue(route);\n            syncNormalizerMeterTimer();\n            route.recoveryAttempts = 0;\n            return;\n        }\n        if (!safetyLimiterRequired() && !clampDirectOutputGain(route)) return;\n\n        disconnectMediaRouteOutput(route);\n\n        try {\n            const useLimiter = safetyLimiterRequired();\n            const output = useLimiter ? route.limiter : route.context.destination;\n            if (state.extensionActive && state.enabled && state.mono) {\n                connectMonoChain(route.gain, route.splitter, route.leftGain, route.rightGain, route.merger, output);\n            } else {\n                connectNative(route.gain, output);\n            }\n            if (useLimiter) {\n                configureLimiter(route);\n                connectNative(route.limiter, route.analyser);\n                connectNative(route.analyser, route.context.destination);\n            }\n            route.outputConnected = true;\n            route.recoveryAttempts = 0;\n            route.currentMode = wantMode;\n            route.limiterFallbackActive = false;\n        } catch (e) {\n            route.currentMode = null;\n            disconnectMediaRouteOutput(route);\n            if (clampUnprotectedOutput(route)) {\n                try {\n                    connectNative(route.gain, route.context.destination);\n                    route.outputConnected = true;\n                } catch (fallbackError) {\n                    log(`media route fallback failed: ${fallbackError && fallbackError.message}`);\n                }\n            }\n            log(`media graph wire failed: ${e && e.message}`);\n        }\n        setMediaGainValue(route);\n        // Playback often starts after the initial setState when no route\n        // existed. Start the 100ms meter as soon as a usable graph connects.\n        // Without this, a paused-on-load video never starts normalization.\n        if (route.outputConnected) syncNormalizerMeterTimer();\n    }\n\n    function scheduleMediaRouteRecovery(element, route) {\n        // Unlike an irreversible MediaElementSource, a disconnected direct\n        // MediaStream route has a working native output. Do not leave that\n        // native output stuck at volume zero while retrying a failed graph.\n        if (route && route.muteNative && !route.outputConnected) {\n            setNativeVolume(element, nativeVolumeForBase(element, getMediaState(element).baseVolume));\n        }\n        if (!route || route.outputConnected || route.recoveryTimer ||\n            (route.recoveryAttempts || 0) >= 6 ||\n            !route.context || route.context.state === \"closed\") return;\n\n        // No second createMediaElementSource is possible. A transient\n        // connect() failure must retry the SAME captured node even when the\n        // player is already playing and will not emit another play event.\n        route.recoveryTimer = setTimeout(() => {\n            route.recoveryTimer = null;\n            if (mediaRoutes.get(element) !== route ||\n                route.context.state === \"closed\" || route.outputConnected) return;\n            route.recoveryAttempts = (route.recoveryAttempts || 0) + 1;\n            wireMediaRoute(route);\n            if (route.outputConnected) {\n                route.recoveryAttempts = 0;\n                // Once captured audio becomes audible again, suppress the\n                // parallel native output to prevent duplicate/echoed playback.\n                if (route.muteNative) setNativeVolume(element, 0);\n                // A paused source may reconnect successfully while the\n                // context is suspended. Do not awaken the audio device until\n                // playback actually resumes.\n                if (isMediaPlaying(element)) resumeContext(route.context);\n            } else {\n                scheduleMediaRouteRecovery(element, route);\n            }\n        }, 250);\n    }\n\n    function ensureMediaRoute(element) {\n        if (!mediaNeedsAudioRoute() || !isAudibleMediaElement(element)) return null;\n        if (isLikelyDrmMedia(element)) return null;\n        if (mediaRoutes.has(element)) {\n            const existing = mediaRoutes.get(element);\n            if (existing && existing.context && existing.context.state === \"closed\") {\n                if (existing.sourceKind === \"mediaStream\") {\n                    // createMediaStreamSource(stream) is repeatable on another\n                    // AudioContext, unlike createMediaElementSource(element).\n                    // Only this kind can be discarded and safely rebuilt.\n                    resetDirectMediaStreamRoute(element);\n                } else {\n                    log(`media route context is closed -- element audio is dead until page reload: ${getMediaSourceUrl(element) || element.tagName}`);\n                    return existing;\n                }\n            } else {\n                return existing;\n            }\n        }\n\n        // Cross-origin media without CORS cannot enter WebAudio at all.\n        // Check before constructing an AudioContext and eight graph nodes:\n        // a blocked route must not hold an unnecessary audio-device handle.\n        if (isLikelyCrossOriginMedia(element)) return null;\n\n        const context = getMediaContext();\n        if (!context) return null;\n\n        let routeSource = null;\n        let route = null;\n        try {\n            // Build every fallible node and allocate the analyser buffers BEFORE\n            // createMediaElementSource(). Once that call succeeds, native output\n            // is permanently redirected; a later allocation failure must not\n            // strand the element without a usable WebAudio path.\n            const gain = markNode(context.createGain());\n            const inputAnalyser = markNode(context.createAnalyser());\n            const splitter = markNode(context.createChannelSplitter(2));\n            const leftGain = markNode(context.createGain());\n            const rightGain = markNode(context.createGain());\n            const merger = markNode(context.createChannelMerger(2));\n            const limiter = markNode(context.createDynamicsCompressor());\n            const analyser = markNode(context.createAnalyser());\n\n            gain.channelInterpretation = \"speakers\";\n            leftGain.gain.value = 0.5;\n            rightGain.gain.value = 0.5;\n            analyser.fftSize = 1024;\n            analyser.smoothingTimeConstant = 0.35;\n            inputAnalyser.fftSize = 8192;\n            inputAnalyser.smoothingTimeConstant = 0.35;\n            // No positive gain until the limiter is actually wired.\n            gain.gain.value = Math.max(0, Math.min(1, effectiveGain()));\n            const meterBuffer = new Float32Array(analyser.fftSize);\n            const inputBuffer = new Float32Array(inputAnalyser.fftSize);\n            connectNative(inputAnalyser, gain);\n\n            routeSource = createMediaRouteSource(context, element);\n            if (!routeSource) return null;\n\n            route = {\n                context,\n                source: routeSource.source,\n                gain,\n                inputAnalyser,\n                splitter,\n                leftGain,\n                rightGain,\n                merger,\n                limiter,\n                analyser,\n                normalizerGainDb: 0,\n                meterPeakDb: -Infinity,\n                meterBuffer,\n                inputBuffer,\n                sourceKind: routeSource.kind,\n                element, // direct MediaStream routes need the player's base volume/mute\n                muteNative: Boolean(routeSource.muteNative),\n                stream: routeSource.stream || null,\n                outputConnected: false,\n                currentMode: null,\n                limiterFallbackActive: false\n            };\n            // Retain ownership BEFORE connecting the irreversible source, so\n            // a failed connection can be recovered without constructing a\n            // second MediaElementAudioSourceNode for this element.\n            mediaRoutes.set(element, route);\n            // Initialize before first decoded sample, not after a timer tick.\n            gain.gain.value = Math.max(0, Math.min(1, effectiveGain())) * mediaSourceGain(route);\n            connectNative(route.source, inputAnalyser);\n            log(`media route attached (${route.sourceKind}): ${element.currentSrc || element.src || element.tagName}`);\n            return route;\n        } catch (e) {\n            log(`media route failed: ${e && e.message}`);\n            if (routeSource && route) {\n                // Source capture already happened. Retain the existing route\n                // and recover with a gain-clamped direct connection. If that\n                // also fails, keep it disconnected and retry at the next\n                // playback/state update rather than leaking unbounded gain.\n                route.fallbackDirectOnly = true;\n                route.currentMode = \"rescue-direct\";\n                route.outputConnected = false;\n                route.sourceConnected = false;\n                safeDisconnect(route.source);\n                safeDisconnect(route.inputAnalyser);\n                safeDisconnect(route.gain);\n                mediaRoutes.set(element, route);\n                wireMediaRoute(route);\n                if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\n                return route;\n            }\n            return null;\n        }\n    }\n\n    // Rate-limited fallback write shared by the paused and playing paths.\n    // 250ms spacing bounds the write war against site volume managers, but a\n    // SKIPPED correction is never dropped: sites reset element.volume on\n    // track changes / replays, and if no further media event fires (event\n    // starvation — YouTube auto-next in shuffled playlists, Facebook reels\n    // replays) the reset volume would stick for seconds or until the user\n    // manually moves the slider (issue #71). Schedule the corrective write\n    // for the first allowed moment instead.\n    function writeFallbackVolume(element, entry, wantedVolume, immediate = false) {\n        const now = Date.now();\n        if (immediate || entry.lastFallbackWriteAt === undefined || now - entry.lastFallbackWriteAt >= 250) {\n            entry.lastFallbackWriteAt = now;\n            setNativeVolume(element, wantedVolume);\n            return;\n        }\n        if (!entry.fallbackCorrectionTimer) {\n            const wait = Math.max(0, 250 - (now - entry.lastFallbackWriteAt)) + 1;\n            entry.fallbackCorrectionTimer = setTimeout(() => {\n                entry.fallbackCorrectionTimer = null;\n                // Re-run the full apply so the CURRENT state + baseVolume win.\n                try { applyMediaElementState(element); } catch (e) {}\n            }, wait);\n        }\n    }\n\n    function applyMediaElementState(element, options = {}) {\n        if (!isMediaElement(element)) return;\n\n        const entry = getMediaState(element);\n        const gain = effectiveGain();\n        // Unlike MediaElementSource, a direct stream source can safely be\n        // constructed on a new context if the old one was closed. Clear the\n        // stale route before selecting the existingRoute fast-path below.\n        const previousRoute = mediaRoutes.get(element);\n        if (previousRoute && previousRoute.sourceKind === \"mediaStream\") {\n            if (!state.extensionActive || !state.enabled) {\n                // Direct capture can be undone; preserve native player controls.\n                resetDirectMediaStreamRoute(element);\n                setNativeVolume(element, entry.baseVolume);\n                return;\n            }\n            if (previousRoute.context && previousRoute.context.state === \"closed\") {\n                resetDirectMediaStreamRoute(element);\n            }\n        }\n        const existingRoute = mediaRoutes.get(element);\n        const playing = isMediaPlaying(element);\n        const audible = isAudibleMediaElement(element);\n\n        if (!playing || !audible) {\n            // Keep an existing WebAudio route associated with a reused element.\n            // The context can still suspend while idle, but source transitions\n            // no longer restore an unscaled native volume between playlist items.\n            if (existingRoute) {\n                setNativeVolume(element, existingRoute.muteNative ? 0 : entry.baseVolume);\n                wireMediaRoute(existingRoute);\n                if (existingRoute.muteNative && !existingRoute.outputConnected) {\n                    setNativeVolume(element, nativeVolumeForBase(element, entry.baseVolume));\n                }\n                if (!existingRoute.outputConnected) scheduleMediaRouteRecovery(element, existingRoute);\n                return;\n            }\n\n            // WebRTC/MediaStream-backed elements are captured eagerly. Remote\n            // call audio can begin without a normal URL-backed play() path, so\n            // waiting for a later media event misses the call entirely on some\n            // sites (Snapchat Web is one example).\n            const eagerRequested = state.debugRouteMode === \"webaudio\" || options.eagerRoute || entry.streamBacked;\n            if (eagerRequested && audible && mediaNeedsAudioRoute()) {\n                const eagerRoute = ensureMediaRoute(element);\n                if (eagerRoute) {\n                    setNativeVolume(element, eagerRoute.muteNative ? 0 : entry.baseVolume);\n                    wireMediaRoute(eagerRoute);\n                    if (eagerRoute.muteNative && !eagerRoute.outputConnected) {\n                        setNativeVolume(element, nativeVolumeForBase(element, entry.baseVolume));\n                    }\n                    return;\n                }\n            }\n\n            const nativeVolume = Math.max(0, Math.min(1, entry.baseVolume * Math.min(gain, 1)));\n            writeFallbackVolume(element, entry, nativeVolume, Boolean(options.immediateFallback));\n            return;\n        }\n\n        // ensureMediaRoute internally checks mediaNeedsAudioRoute(), so we\n        // just call it when a route might be needed. The old `forceRoute`\n        // parameter was a no-op (ensureMediaRoute ignored it) and has been\n        // removed to avoid confusion.\n        const route = existingRoute || (mediaNeedsAudioRoute()\n            ? ensureMediaRoute(element)\n            : null);\n\n        if (route) {\n            if (entry.fallbackCorrectionTimer) {\n                clearTimeout(entry.fallbackCorrectionTimer);\n                entry.fallbackCorrectionTimer = null;\n            }\n            // Restore native volume BEFORE wiring the route so the WebAudio gain\n            // is the only scaling applied. If we wire first, there is a brief\n            // moment where effective volume = fallbackScaledVolume × gain, which\n            // causes an audible dip-then-snap spike.\n            setNativeVolume(element, route.muteNative ? 0 : entry.baseVolume);\n            wireMediaRoute(route);\n            if (route.muteNative && !route.outputConnected) {\n                setNativeVolume(element, nativeVolumeForBase(element, entry.baseVolume));\n            }\n            if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\n            // After wireMediaRoute, output should be reconnected. If the context\n            // was suspended (e.g. after pause), resume it so audio flows again.\n            if (route.outputConnected) resumeContext(route.context);\n            else setTimeout(suspendMediaContextIfIdle, 250);\n            return;\n        }\n\n        const fallbackVolume = Math.max(0, Math.min(1, entry.baseVolume * Math.min(gain, 1)));\n        // Rate-limit our own fallback writes: some sites run volume managers\n        // that write their own value back on every volumechange (normalizers,\n        // \"smart volume\" features). Without a floor between our writes that\n        // escalates into a write war at event-loop speed (audible flutter +\n        // CPU churn). 250ms bounds the war while staying imperceptible. A\n        // skipped write schedules a deferred correction instead of dropping\n        // (issue #71 — see writeFallbackVolume).\n        writeFallbackVolume(element, entry, fallbackVolume, Boolean(options.immediateFallback));\n    }\n\n    function detachMediaElementListeners(element) {\n        const entry = mediaState.get(element);\n        if (!entry) return;\n        if (entry.listenerCleanup) {\n            try { entry.listenerCleanup(); } catch (e) {}\n            entry.listenerCleanup = null;\n        }\n        entry.listenersInstalled = false;\n        if (entry.streamCleanup) {\n            try { entry.streamCleanup(); } catch (e) {}\n            entry.streamCleanup = null;\n        }\n        entry.streamBacked = false;\n        entry.observedStream = null;\n    }\n\n    function cleanupTrackedMediaElement(element) {\n        const entry = mediaState.get(element);\n        if (entry) {\n            detachMediaElementListeners(element);\n            if (entry.fallbackCorrectionTimer) {\n                clearTimeout(entry.fallbackCorrectionTimer);\n                entry.fallbackCorrectionTimer = null;\n            }\n        }\n        const route = mediaRoutes.get(element);\n        if (route) {\n            cancelMediaRouteRecovery(route);\n            disconnectMediaRouteOutput(route);\n            // Do NOT delete mediaRoutes for MediaElementSource routes:\n            // createMediaElementSource() can only be called once per element,\n            // and mediaRoutes is a WeakMap so GC collects entries with the\n            // element. Only resetDirectMediaStreamRoute deletes stream routes.\n\n            // A detached paused element may later autoplay again without\n            // being reinserted in the DOM or calling the patched play().\n            // Retain a one-shot event wake-up on the ELEMENT, not a strong\n            // global Set entry. Otherwise its captured MediaElementSource\n            // remains disconnected forever after idle cleanup.\n            if (!element.isConnected && typeof element.addEventListener === \"function\" &&\n                entry && !entry.detachedPlayWake) {\n                const wake = () => {\n                    entry.detachedPlayWake = null;\n                    try { element.removeEventListener(\"play\", wake); } catch (e) {}\n                    registerMediaElement(element, { immediateFallback: true, eagerRoute: true });\n                };\n                entry.detachedPlayWake = wake;\n                element.addEventListener(\"play\", wake, { once: true, passive: true });\n            }\n        }\n        mediaElements.delete(element);\n    }\n\n    // Returns true if an element that was removed from the DOM can still be\n    // heard. Sites like YouTube/Twitch/Twitter detach their <video> element\n    // during player rebuilds and ad transitions WHILE IT KEEPS PLAYING, and\n    // a detached media element keeps producing audio without being in the\n    // DOM. If we stopped tracking such an element, its route gain would\n    // freeze at whatever boost was active when it was detached — a stale\n    // +32 dB \"earrape\" boost that ignores every later volume change.\n    function isDetachedButAudible(element) {\n        if (element.isConnected) return false;\n        if (!isMediaPlaying(element)) return false;\n        const route = mediaRoutes.get(element);\n        if (route && route.outputConnected) return true;   // routed and live\n        return isAudibleMediaElement(element);             // native output audible\n    }\n\n    function applyStateToMediaElements() {\n        for (const element of Array.from(mediaElements)) {\n            if (!element.isConnected) {\n                // Detached element: keep updating it for as long as it can\n                // still be heard. Only drop it once it is truly quiescent.\n                if (isDetachedButAudible(element)) {\n                    applyMediaElementState(element);\n                    continue;\n                }\n                cleanupTrackedMediaElement(element);\n                continue;\n            }\n            applyMediaElementState(element);\n        }\n        updatePageMediaRestriction();\n        syncNormalizerMeterTimer();\n    }\n\n    function registerMediaElement(element, options = {}) {\n        if (!isMediaElement(element)) return element;\n\n        markMediaElementManaged(element);\n\n        mediaElements.add(element);\n        if (state.extensionActive && state.enabled) {\n            notifyPageActivity();\n            startMaintenanceTimers();\n        }\n        updatePageMediaRestriction();\n        const entry = getMediaState(element);\n        // A stream can be attached before page hooks are installed or\n        // replaced through a saved native setter. Bind lifecycle on discovery.\n        const currentStream = readMediaSrcObject(element);\n        if (entry.observedStream !== currentStream) {\n            if (entry.observedStream !== undefined) resetDirectMediaStreamRoute(element);\n            bindMediaStreamLifecycle(element, currentStream);\n        }\n        // DOM reinsertion or patched play() can register an element before the\n        // detached wake fires. Remove that obsolete one-shot listener.\n        if (entry.detachedPlayWake) {\n            try { element.removeEventListener(\"play\", entry.detachedPlayWake); } catch (e) {}\n            entry.detachedPlayWake = null;\n        }\n        if (!entry.listenersInstalled && typeof element.addEventListener === \"function\") {\n            const listenerCleanup = [];\n            const listen = (type, handler, options) => {\n                element.addEventListener(type, handler, options);\n                listenerCleanup.push(() => element.removeEventListener(type, handler, options));\n            };\n\n            // DRM detection: the moment the pipeline reports encrypted init\n            // data, flag the element (sticky) so neither this hook nor the\n            // content script ever routes it through WebAudio.\n            listen(\"encrypted\", () => {\n                markElementRestricted(element);\n                log(\"encrypted event: element marked DRM-restricted (WebAudio routing blocked)\");\n            }, { passive: true });\n            // v6.14: re-run the routing decision at timeupdate cadence\n            // (~4Hz in real browsers). The EME pending gate clears on\n            // playback progress (decryption proof) — this is what turns a\n            // pending suspect into routable clear media within a couple\n            // hundred milliseconds instead of a blind multi-second grace\n            // timer (v6.13's 3s, the source of the \"boost takes 3 seconds\n            // to kick in on Plex\" report). Cheap guards keep this a no-op\n            // for routed/restricted/non-suspect elements.\n            listen(\"timeupdate\", () => {\n                if (mediaRoutes.has(element)) return;      // already routed\n                if (!isPendingEmeSuspect(element)) return; // cheap probe+src gate\n                if (!state.forceDrmCapture && elementDrmEvidence(element)) return;\n                applyMediaElementState(element);\n            }, { passive: true });\n            // Keep the aggregate page restriction fresh as this element's\n            // lifecycle (src assignment, play, pause, ended) progresses.\n            listen(\"loadedmetadata\", updatePageMediaRestriction, { passive: true });\n            listen(\"play\", updatePageMediaRestriction, { passive: true });\n            listen(\"emptied\", updatePageMediaRestriction, { passive: true });\n            const applyOnPlay = () => {\n                mediaElements.add(element);\n                applyMediaElementState(element, { immediateFallback: true, eagerRoute: true });\n            };\n            const suspendWhenIdle = () => {\n                // Preserve the graph across pauses/source changes. The idle sweep\n                // may suspend the context later, but does not restore full native\n                // volume during a playlist transition.\n                setTimeout(suspendMediaContextIfIdle, 250);\n            };\n            const applyOnVolumeChange = () => {\n                const currentEntry = getMediaState(element);\n                // volumechange also fires for media.muted transitions, even if\n                // media.volume did not change. Handle mute/unmute independently\n                // or a player's native mute button can leave route state stale.\n                const nativeMuted = readNativeMuted(element);\n                const muteChanged = nativeMuted !== currentEntry.lastObservedNativeMuted;\n                currentEntry.lastObservedNativeMuted = nativeMuted;\n                // Ignore our own queued volume writes, but allow native player\n                // volume and mute changes even immediately after our writes.\n                const volumeChanged = adoptNativePlayerVolume(element, currentEntry);\n                if (!volumeChanged && !muteChanged) return;\n                applyMediaElementState(element, { immediateFallback: true, eagerRoute: true });\n                setTimeout(suspendMediaContextIfIdle, 250);\n            };\n            const sourceBoundary = () => {\n                // Source/replay changes re-earn EME proof but keep the same\n                // extension route and gain attached to the reused media element.\n                resetEmePending(element);\n                const route = mediaRoutes.get(element);\n                if (route) {\n                    // A reused HTMLMediaElement keeps its WebAudio route across\n                    // playlist transitions. Do not carry automatic boost from\n                    // a quiet track into the next (potentially loud) track.\n                    route.normalizerGainDb = 0;\n                    route.musicLevelState = null;\n                    route.meterPeakDb = -Infinity;\n                    route.sourceGainResetPending = true;\n                    setNativeVolume(element, route.muteNative ? 0 : getMediaState(element).baseVolume);\n                    wireMediaRoute(route);\n                    if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\n                } else {\n                    applyMediaElementState(element, { immediateFallback: true, eagerRoute: true });\n                }\n                setTimeout(suspendMediaContextIfIdle, 250);\n            };\n\n            const resetGainOnSeek = () => {\n                if (!state.normalizerEnabled || !state.extensionActive || !state.enabled) return;\n                const route = mediaRoutes.get(element);\n                if (!route) return;\n                // A seek within the same URL can jump straight from quiet\n                // material into a full-volume chorus. Do not carry positive\n                // automatic gain through the discontinuity; the next 100 ms\n                // detector tick cannot protect the very first audio block.\n                // Seeking is NOT a media source/DRM boundary.\n                // Discard potentially dangerous positive auto gain, but\n                // retain attenuation so a seek within a loud song cannot\n                // briefly jump back up to full-scale volume.\n                route.normalizerGainDb = Math.min(0, Number(route.normalizerGainDb) || 0);\n                route.musicLevelState = null;\n                route.meterPeakDb = -Infinity;\n                route.sourceGainResetPending = true;\n                wireMediaRoute(route);\n                if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\n            };\n            listen(\"seeking\", resetGainOnSeek, { passive: true });\n            listen(\"play\", applyOnPlay, { passive: true });\n            listen(\"playing\", applyOnPlay, { passive: true });\n            listen(\"volumechange\", applyOnVolumeChange, { passive: true });\n            listen(\"pause\", suspendWhenIdle, { passive: true });\n            listen(\"ended\", sourceBoundary, { passive: true });\n            listen(\"emptied\", sourceBoundary, { passive: true });\n            listen(\"error\", sourceBoundary, { passive: true });\n            entry.listenerCleanup = () => {\n                for (const cleanup of listenerCleanup.splice(0)) {\n                    try { cleanup(); } catch (e) {}\n                }\n            };\n            entry.listenersInstalled = true;\n        }\n        applyMediaElementState(element, options);\n        return element;\n    }\n\n    // Mark a media element as hook-managed so the isolated world's race\n    // check (cs.js isPageAudioManaged) can see the claim.\n    function markMediaElementManaged(element) {\n        try {\n            if (!element || !element.dataset) return;\n            if (element.dataset[MANAGED_ATTR_NAME] !== \"true\") {\n                element.dataset[MANAGED_ATTR_NAME] = \"true\";\n            }\n        } catch (e) {\n            log(`media marker failed: ${e && e.message}`);\n        }\n    }\n\n    function scanMediaElements(root) {\n        try {\n            const scope = root && root.querySelectorAll ? root : document;\n            for (const element of scope.querySelectorAll(\"audio, video\")) {\n                registerMediaElement(element);\n            }\n        } catch (e) {\n            log(`media scan failed: ${e && e.message}`);\n        }\n    }\n\n    // Elements inserted after DOMContentLoaded via innerHTML/insertAdjacentHTML\n    // (template rendering, jQuery .html()) never pass through the patched\n    // createElement; driven only through native controls, neither the patched\n    // play() nor the volume setter ever runs for them — invisible to boost AND\n    // to the restriction aggregate. Register any audio/video the moment it\n    // enters the (light) DOM so our per-element listeners take over from there.\n    function watchForInjectedMediaElements() {\n        if (typeof MutationObserver === \"undefined\") return null;\n        const registerNode = (node) => {\n            if (!node || node.nodeType !== 1) return;\n            const tag = node.tagName;\n            if (tag === \"AUDIO\" || tag === \"VIDEO\") {\n                registerMediaElement(node);\n                return;\n            }\n            if (!node.querySelectorAll) return;\n            try {\n                const found = node.querySelectorAll(\"audio, video\");\n                for (const element of found) registerMediaElement(element);\n            } catch (e) {}\n        };\n        const observer = new MutationObserver((mutations) => {\n            for (const mutation of mutations) {\n                const added = mutation.addedNodes;\n                if (!added || !added.length) continue;\n                for (let i = 0; i < added.length; i++) {\n                    registerNode(added[i]);\n                }\n            }\n        });\n        const startObserving = () => {\n            try {\n                observer.observe(document.documentElement || document, { childList: true, subtree: true });\n            } catch (e) {}\n        };\n        if (document.documentElement) startObserving();\n        else document.addEventListener(\"DOMContentLoaded\", startObserving, { once: true });\n        return observer;\n    }\n\n    function patchAudioNodeRouting() {\n        if (!AudioNodePrototype || !nativeConnect || AudioNodePrototype.__volumeControlPatched) return;\n\n        AudioNodePrototype.connect = function patchedConnect(destination, outputIndex, inputIndex) {\n            if (isContextDestination(destination) && !vcNodes.has(this)) {\n                const context = this.context || destination.context;\n                // The page is (re)connecting something to the destination — it\n                // wants audio NOW. If we idled this context out (Bluetooth\n                // sweep), revive it before routing, otherwise the new sound\n                // would play into a suspended context (silent SFX bug).\n                resumeIfSelfSuspended(context);\n                const graph = (graphs.has(context) || pageAudioNeedsRoute()) ? ensureGraph(context) : null;\n                if (graph) {\n                    const entry = trackDestinationConnection(this, destination, outputIndex, inputIndex, true);\n                    try {\n                        connectNative(this, graph.inputAnalyser, outputIndex, 0);\n                        syncNormalizerMeterTimer();\n                        return destination;\n                    } catch (e) {\n                        entry.routed = false;\n                        log(`live destination route failed, using native path: ${e && e.message}`);\n                        return nativeConnect.apply(this, arguments);\n                    }\n                }\n\n                trackDestinationConnection(this, destination, outputIndex, inputIndex, false);\n            }\n\n            return nativeConnect.apply(this, arguments);\n        };\n\n        if (nativeDisconnect) {\n            AudioNodePrototype.disconnect = function patchedDisconnect(destination) {\n                if (vcNodes.has(this)) return nativeDisconnect.apply(this, arguments);\n\n                if (arguments.length === 0) {\n                    removeDestinationConnectionsForSource(this);\n                    return nativeDisconnect.apply(this, arguments);\n                }\n\n                // Standard overload: disconnect(outputIndex)\n                if (typeof destination === \"number\") {\n                    const outputIndex = destination;\n                    takeDestinationConnections(this, entry => entry.outputIndex === outputIndex);\n                    return nativeDisconnect.apply(this, arguments);\n                }\n\n                if (isContextDestination(destination)) {\n                    const outputIndex = arguments[1];\n                    const inputIndex = arguments[2];\n                    const matches = takeDestinationConnections(this, entry => {\n                        if (nodeFromRef(entry.destinationRef) !== destination) return false;\n                        if (arguments.length >= 2 && entry.outputIndex !== outputIndex) return false;\n                        if (arguments.length >= 3 && entry.inputIndex !== inputIndex) return false;\n                        return true;\n                    });\n\n                    if (matches.length) {\n                        let hadNative = false;\n                        for (const entry of matches) {\n                            if (entry.routed) disconnectTrackedRouteEntry(this, entry);\n                            else hadNative = true;\n                        }\n                        // Routed connections no longer point at the page's\n                        // destination, so calling native disconnect(destination)\n                        // for an all-routed set can throw InvalidAccessError.\n                        if (!hadNative) return undefined;\n                    }\n                }\n\n                return nativeDisconnect.apply(this, arguments);\n            };\n        }\n\n        Object.defineProperty(AudioNodePrototype, \"__volumeControlPatched\", {\n            value: true,\n            configurable: true,\n            enumerable: false\n        });\n    }\n\n    function nativeVolumeForBase(element, baseVolume) {\n        const base = Math.max(0, Math.min(1, Number(baseVolume) || 0));\n        if (!state.extensionActive || !state.enabled) return base;\n        const route = mediaRoutes.get(element);\n        if (route) {\n            // Do not unmute the native duplicate of an active direct stream.\n            if (route.muteNative && route.outputConnected) return 0;\n            if (route.muteNative) return Math.max(0, Math.min(1, base * Math.min(effectiveGain(), 1)));\n            return base;\n        }\n\n        // Native fallback applies only attenuation/mute. The page still reads\n        // baseVolume from our patched getter, so its own volume is independent\n        // from Volume Control's dB adjustment.\n        const gain = effectiveGain();\n        return Math.max(0, Math.min(1, base * Math.min(gain, 1)));\n    }\n\n    function patchMediaVolume() {\n        if (!nativeVolumeDescriptor || !nativeVolumeDescriptor.get || !nativeVolumeDescriptor.set) return;\n        if (window.HTMLMediaElement.prototype.__volumeControlVolumePatched) return;\n\n        try {\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"volume\", {\n                configurable: true,\n                enumerable: nativeVolumeDescriptor.enumerable,\n                get: function patchedVolumeGetter() {\n                    const entry = mediaState.get(this);\n                    return entry ? entry.baseVolume : nativeVolumeDescriptor.get.call(this);\n                },\n                set: function patchedVolumeSetter(value) {\n                    const n = Number(value);\n\n                    // Preserve native HTMLMediaElement semantics. Browsers throw\n                    // for NaN/Infinity and values outside 0..1; silently\n                    // clamping here broke sites that intentionally rely on that\n                    // exception behavior.\n                    if (!Number.isFinite(n) || n < 0 || n > 1) {\n                        nativeVolumeDescriptor.set.call(this, value);\n                        return;\n                    }\n\n                    const entry = getMediaState(this);\n                    if (entry.applyingVolume) {\n                        nativeVolumeDescriptor.set.call(this, n);\n                        return;\n                    }\n\n                    entry.baseVolume = n;\n\n                    // Apply the extension-adjusted native target immediately.\n                    // The site's requested value remains entry.baseVolume, so a\n                    // playlist item setting video.volume = 1 cannot briefly\n                    // bypass negative dB attenuation.\n                    const nativeTarget = nativeVolumeForBase(this, entry.baseVolume);\n                    setNativeVolume(this, nativeTarget);\n\n                    registerMediaElement(this);\n                }\n            });\n\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"__volumeControlVolumePatched\", {\n                value: true,\n                configurable: true,\n                enumerable: false\n            });\n        } catch (e) {\n            log(`media volume patch failed: ${e && e.message}`);\n        }\n    }\n\n    function resetDirectMediaStreamRoute(element) {\n        const route = mediaRoutes.get(element);\n        if (!route || route.sourceKind !== \"mediaStream\") return;\n        cancelMediaRouteRecovery(route);\n        disconnectMediaRouteOutput(route);\n        safeDisconnect(route.source);\n        mediaRoutes.delete(element);\n    }\n\n    function bindMediaStreamLifecycle(element, stream) {\n        const entry = getMediaState(element);\n        if (entry.streamCleanup) {\n            try { entry.streamCleanup(); } catch (e) {}\n            entry.streamCleanup = null;\n        }\n\n        entry.observedStream = stream;\n        entry.streamBacked = isMediaStreamLike(stream);\n        if (!entry.streamBacked || typeof stream.addEventListener !== \"function\") return;\n\n        const refresh = (event) => {\n            // Webcam video track switches do not change the captured audio.\n            // Rebuilding the audio graph on every video-only add/removetrack\n            // causes unnecessary call-audio gaps and device wake-ups.\n            if (event && event.track && event.track.kind !== \"audio\") return;\n            resetDirectMediaStreamRoute(element);\n            entry.streamBacked = isMediaStreamLike(readMediaSrcObject(element));\n            registerMediaElement(element, { immediateFallback: true, eagerRoute: true });\n        };\n        stream.addEventListener(\"addtrack\", refresh);\n        stream.addEventListener(\"removetrack\", refresh);\n        entry.streamCleanup = () => {\n            stream.removeEventListener(\"addtrack\", refresh);\n            stream.removeEventListener(\"removetrack\", refresh);\n        };\n    }\n\n    function patchMediaSrcObject() {\n        if (!nativeSrcObjectDescriptor || !nativeSrcObjectDescriptor.get || !nativeSrcObjectDescriptor.set) return;\n        if (window.HTMLMediaElement.prototype.__volumeControlSrcObjectPatched) return;\n\n        try {\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"srcObject\", {\n                configurable: true,\n                enumerable: nativeSrcObjectDescriptor.enumerable,\n                get: function patchedSrcObjectGetter() {\n                    return nativeSrcObjectDescriptor.get.call(this);\n                },\n                set: function patchedSrcObjectSetter(value) {\n                    // The native setter can throw (invalid srcObject type).\n                    // Never destroy the EXISTING audible route until the\n                    // replacement is accepted; otherwise a rejected update\n                    // leaves the old stream attached with its output severed.\n                    const previous = readMediaSrcObject(this);\n                    nativeSrcObjectDescriptor.set.call(this, value);\n                    if (previous !== value) resetDirectMediaStreamRoute(this);\n                    bindMediaStreamLifecycle(this, value);\n                    registerMediaElement(this, { immediateFallback: true, eagerRoute: true });\n                    log(`srcObject assigned (${isMediaStreamLike(value) ? \"MediaStream\" : typeof value})`);\n                }\n            });\n\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"__volumeControlSrcObjectPatched\", {\n                value: true,\n                configurable: true,\n                enumerable: false\n            });\n        } catch (e) {\n            log(`srcObject patch failed: ${e && e.message}`);\n        }\n    }\n\n    function patchMediaPlayback() {\n        if (!window.HTMLMediaElement || !nativePlay) return;\n        if (window.HTMLMediaElement.prototype.__volumeControlPlayPatched) return;\n\n        window.HTMLMediaElement.prototype.play = function patchedPlay() {\n            registerMediaElement(this);\n            const route = mediaRoutes.get(this);\n            if (route) {\n                wireMediaRoute(route);\n                resumeContext(route.context);\n            }\n            return nativePlay.apply(this, arguments);\n        };\n\n        Object.defineProperty(window.HTMLMediaElement.prototype, \"__volumeControlPlayPatched\", {\n            value: true,\n            configurable: true,\n            enumerable: false\n        });\n    }\n\n    function patchAudioConstructor() {\n        if (!nativeAudioConstructor || nativeAudioConstructor.__volumeControlPatched) return;\n        // If the page installed its own Audio constructor wrapper while we were\n        // disabled, do not overwrite it on re-enable.\n        if (window.Audio !== nativeAudioConstructor && !(window.Audio && window.Audio.__volumeControlPatched)) return;\n\n        try {\n            function VolumeControlAudio(src) {\n                const element = arguments.length > 0\n                    ? new nativeAudioConstructor(src)\n                    : new nativeAudioConstructor();\n                return registerMediaElement(element);\n            }\n\n            Object.setPrototypeOf(VolumeControlAudio, nativeAudioConstructor);\n            VolumeControlAudio.prototype = nativeAudioConstructor.prototype;\n\n            Object.defineProperty(VolumeControlAudio, \"__volumeControlPatched\", {\n                value: true,\n                configurable: true,\n                enumerable: false\n            });\n\n            window.Audio = VolumeControlAudio;\n        } catch (e) {\n            log(`Audio constructor patch failed: ${e && e.message}`);\n        }\n    }\n\n    function patchElementCreation() {\n        if (!window.Document || window.Document.prototype.__volumeControlCreateElementPatched) return;\n\n        try {\n            window.Document.prototype.createElement = function patchedCreateElement() {\n                const element = nativeCreateElement.apply(this, arguments);\n                return registerMediaElement(element);\n            };\n\n            if (nativeCreateElementNS) {\n                window.Document.prototype.createElementNS = function patchedCreateElementNS() {\n                    const element = nativeCreateElementNS.apply(this, arguments);\n                    return registerMediaElement(element);\n                };\n            }\n\n            Object.defineProperty(window.Document.prototype, \"__volumeControlCreateElementPatched\", {\n                value: true,\n                configurable: true,\n                enumerable: false\n            });\n        } catch (e) {\n            log(`createElement patch failed: ${e && e.message}`);\n        }\n    }\n\n    // Post a message from the page hook back to the content script (reverse\n    // direction of the normal bridge flow).\n    function postToContentScript(command, extra = {}) {\n        try {\n            if (!bridgeToken) return;\n            window.postMessage({\n                source: BRIDGE_TARGET,\n                target: BRIDGE_SOURCE,\n                token: bridgeToken,\n                command,\n                ...extra\n            }, \"*\");\n            return true;\n        } catch (e) {\n            log(`postToContentScript (${command}) failed: ${e && e.message}`);\n            return false;\n        }\n    }\n\n    function notifyPageActivity() {\n        if (pageActivityAnnounced || !state.extensionActive || !state.enabled) return;\n        if (postToContentScript(\"pageActivity\")) pageActivityAnnounced = true;\n    }\n\n    function hasAudioActivity() {\n        // contexts (a Set of live AudioContext refs) tracks the same thing\n        // graphs does but is actually countable — graphs is a WeakMap with\n        // no .size, so the old clause was permanently false.\n        return mediaElements.size > 0 || destinationConnections.size > 0 || contexts.size > 0;\n    }\n\n    function patchSpaNavigation() {\n        const history = window.history;\n        if (!history) return;\n\n        const notify = () => {\n            Promise.resolve().then(() => {\n                postToContentScript(\"locationChanged\", { href: window.location.href });\n            });\n        };\n        spaNavigationNotify = notify;\n\n        for (const method of [\"pushState\", \"replaceState\"]) {\n            const original = method === \"pushState\" ? nativeHistoryPushState : nativeHistoryReplaceState;\n            if (typeof original !== \"function\") continue;\n            history[method] = function patchedHistoryMethod() {\n                // Native History methods require a History receiver. Third-party\n                // wrappers can invoke this function with an invalid receiver.\n                const result = Reflect.apply(original, history, arguments);\n                notify();\n                return result;\n            };\n        }\n\n        window.addEventListener(\"popstate\", notify, { passive: true });\n        window.addEventListener(\"hashchange\", notify, { passive: true });\n\n    }\n\n    function deletePatchMarker(target, key) {\n        if (!target) return;\n        try { delete target[key]; } catch (e) {}\n    }\n\n    function restorePatchedPageApis() {\n        stopMaintenanceTimers();\n\n        // Only restore a method when OUR wrapper is still installed. If the page\n        // replaced it after us, leave the page's newer implementation alone.\n        if (AudioNodePrototype) {\n            const ownsConnect = Boolean(AudioNodePrototype.connect && AudioNodePrototype.connect.name === \"patchedConnect\");\n            const ownsDisconnect = Boolean(!nativeDisconnect || (AudioNodePrototype.disconnect && AudioNodePrototype.disconnect.name === \"patchedDisconnect\"));\n            if (ownsConnect && nativeConnect) AudioNodePrototype.connect = nativeConnect;\n            if (ownsDisconnect && nativeDisconnect) AudioNodePrototype.disconnect = nativeDisconnect;\n            if (ownsConnect && ownsDisconnect) deletePatchMarker(AudioNodePrototype, \"__volumeControlPatched\");\n        }\n\n        if (window.HTMLMediaElement && window.HTMLMediaElement.prototype) {\n            const proto = window.HTMLMediaElement.prototype;\n            const volumeDescriptor = Object.getOwnPropertyDescriptor(proto, \"volume\");\n            const ownsVolume = Boolean(volumeDescriptor && volumeDescriptor.set && volumeDescriptor.set.name === \"patchedVolumeSetter\");\n            if (ownsVolume && nativeVolumeDescriptor) Object.defineProperty(proto, \"volume\", nativeVolumeDescriptor);\n            const srcObjectDescriptor = Object.getOwnPropertyDescriptor(proto, \"srcObject\");\n            const ownsSrcObject = Boolean(srcObjectDescriptor && srcObjectDescriptor.set && srcObjectDescriptor.set.name === \"patchedSrcObjectSetter\");\n            if (ownsSrcObject && nativeSrcObjectDescriptor) Object.defineProperty(proto, \"srcObject\", nativeSrcObjectDescriptor);\n            const ownsPlay = Boolean(proto.play && proto.play.name === \"patchedPlay\");\n            if (ownsPlay && nativePlay) proto.play = nativePlay;\n            const ownsSetMediaKeys = Boolean(!nativeSetMediaKeys || (proto.setMediaKeys && proto.setMediaKeys.name === \"patchedSetMediaKeys\"));\n            const ownsClearMediaKeys = Boolean(!nativeClearMediaKeys || (proto.clearMediaKeys && proto.clearMediaKeys.name === \"patchedClearMediaKeys\"));\n            const ownsWebkitSetMediaKeys = Boolean(!nativeWebkitSetMediaKeys || (proto.webkitSetMediaKeys && proto.webkitSetMediaKeys.name === \"patchedWebkitSetMediaKeys\"));\n            if (ownsSetMediaKeys && nativeSetMediaKeys) proto.setMediaKeys = nativeSetMediaKeys;\n            if (ownsClearMediaKeys && nativeClearMediaKeys) proto.clearMediaKeys = nativeClearMediaKeys;\n            if (ownsWebkitSetMediaKeys && nativeWebkitSetMediaKeys) proto.webkitSetMediaKeys = nativeWebkitSetMediaKeys;\n            if (ownsVolume) deletePatchMarker(proto, \"__volumeControlVolumePatched\");\n            if (ownsSrcObject) deletePatchMarker(proto, \"__volumeControlSrcObjectPatched\");\n            if (ownsPlay) deletePatchMarker(proto, \"__volumeControlPlayPatched\");\n            if (ownsSetMediaKeys && ownsWebkitSetMediaKeys) deletePatchMarker(proto, \"__volumeControlSetMediaKeysPatched\");\n            if (ownsClearMediaKeys) deletePatchMarker(proto, \"__volumeControlClearMediaKeysPatched\");\n        }\n\n        if (window.Audio && window.Audio.name === \"VolumeControlAudio\" && nativeAudioConstructor) {\n            window.Audio = nativeAudioConstructor;\n        }\n\n        if (DocumentPrototype) {\n            const ownsCreateElement = Boolean(DocumentPrototype.createElement && DocumentPrototype.createElement.name === \"patchedCreateElement\");\n            const ownsCreateElementNS = Boolean(!nativeCreateElementNS || (DocumentPrototype.createElementNS && DocumentPrototype.createElementNS.name === \"patchedCreateElementNS\"));\n            if (ownsCreateElement && nativeCreateElement) DocumentPrototype.createElement = nativeCreateElement;\n            if (ownsCreateElementNS && nativeCreateElementNS) DocumentPrototype.createElementNS = nativeCreateElementNS;\n            if (ownsCreateElement && ownsCreateElementNS) deletePatchMarker(DocumentPrototype, \"__volumeControlCreateElementPatched\");\n        }\n\n        if (ElementPrototype &&\n            ElementPrototype.attachShadow &&\n            ElementPrototype.attachShadow.name === \"patchedAttachShadow\" &&\n            nativeAttachShadow) {\n            ElementPrototype.attachShadow = nativeAttachShadow;\n            deletePatchMarker(ElementPrototype, \"__volumeControlAttachShadowPatched\");\n        }\n\n        if (NavigatorPrototype &&\n            NavigatorPrototype.requestMediaKeySystemAccess &&\n            NavigatorPrototype.requestMediaKeySystemAccess.name === \"patchedRequestMediaKeySystemAccess\" &&\n            nativeRequestMediaKeySystemAccess) {\n            NavigatorPrototype.requestMediaKeySystemAccess = nativeRequestMediaKeySystemAccess;\n            deletePatchMarker(NavigatorPrototype, \"__volumeControlRmksaPatched\");\n        }\n\n        if (MediaKeySystemAccessPrototype &&\n            MediaKeySystemAccessPrototype.createMediaKeys &&\n            MediaKeySystemAccessPrototype.createMediaKeys.name === \"patchedCreateMediaKeys\" &&\n            nativeCreateMediaKeys) {\n            MediaKeySystemAccessPrototype.createMediaKeys = nativeCreateMediaKeys;\n            deletePatchMarker(MediaKeySystemAccessPrototype, \"__volumeControlCmkPatched\");\n        }\n\n        if (window.history) {\n            const ownsPushState = Boolean(window.history.pushState && window.history.pushState.name === \"patchedHistoryMethod\");\n            const ownsReplaceState = Boolean(window.history.replaceState && window.history.replaceState.name === \"patchedHistoryMethod\");\n            if (ownsPushState && nativeHistoryPushState) window.history.pushState = nativeHistoryPushState;\n            if (ownsReplaceState && nativeHistoryReplaceState) window.history.replaceState = nativeHistoryReplaceState;\n        }\n        if (spaNavigationNotify) {\n            window.removeEventListener(\"popstate\", spaNavigationNotify);\n            window.removeEventListener(\"hashchange\", spaNavigationNotify);\n            spaNavigationNotify = null;\n        }\n\n        if (gestureListenersInstalled) {\n            document.removeEventListener(\"pointerdown\", resumeMediaContextOnGesture, true);\n            document.removeEventListener(\"keydown\", resumeMediaContextOnGesture, true);\n            gestureListenersInstalled = false;\n        }\n\n        for (const element of Array.from(mediaElements)) {\n            if (!mediaRoutes.has(element)) {\n                detachMediaElementListeners(element);\n                mediaElements.delete(element);\n            }\n        }\n\n        hooksInstalled = false;\n    }\n\n    // Token adoption is gated on a valid handshake (command setState +\n    // handshake:true + token). Bare setState/heartbeat messages carrying a\n    // token are never adopted, and once the extension bridge is active a\n    // mismatched handshake cannot replace the real content script's token.\n    function isValidHandshake(data) {\n        return Boolean(data) &&\n            data.command === \"setState\" &&\n            data.handshake === true &&\n            typeof data.token === \"string\";\n    }\n\n    function handleBridgeMessage(event) {\n        if (event.source !== window) return;\n\n        const data = event.data;\n        if (!data || data.source !== BRIDGE_SOURCE || data.target !== BRIDGE_TARGET) return;\n\n        const isHandshake = isValidHandshake(data);\n\n        // Establish the bridge token only via a valid handshake. While the\n        // bridge is active, reject mismatched tokens even if handshake:true\n        // is set so a page script cannot take over the active bridge.\n        if (!bridgeToken) {\n            if (!isHandshake) return;\n            bridgeToken = data.token;\n        } else if (data.token !== bridgeToken) {\n            if (!isHandshake || state.extensionActive) return;\n            bridgeToken = data.token;\n        }\n\n        // From here the message is authenticated: its token matches the\n        // established bridgeToken, or it was a valid handshake that (re)adopted\n        // it. Protection-relevant flags (forceDrmCapture, etc.) are honored only\n        // post-handshake; unvalidated messages never reach them.\n\n        // Handle heartbeat from the content script. If the content script is\n        // unloaded (extension disabled/updated), the heartbeat stops and we\n        // restore native audio behavior.\n        if (data.command === \"heartbeat\") {\n            lastHeartbeat = Date.now();\n            if (!state.extensionActive) {\n                state.extensionActive = true;\n                log(\"Extension reconnected — requesting current state\");\n                // Request a fresh state sync from the content script. Our state\n                // was reset to defaults by restoreNativeBehavior, and the content\n                // script's syncPageAudioHook would skip if it thinks nothing changed.\n                postToContentScript(\"requestState\");\n            }\n            return;\n        }\n\n        if (data.command !== \"setState\") return;\n\n        // An old content script must not overwrite a newer page hook state.\n        // This validates protocol compatibility, not page-script authenticity:\n        // MAIN-world scripts can still observe window.postMessage traffic.\n        if (data.version !== undefined && data.version !== BRIDGE_VERSION &&\n            data.version !== BRIDGE_VERSION - 1) {\n            log(`Ignoring incompatible bridge state v${data.version}; expected v${BRIDGE_VERSION}`);\n            return;\n        }\n        if (typeof data.dB !== \"number\" || !Number.isFinite(data.dB) ||\n            typeof data.enabled !== \"boolean\" || typeof data.mono !== \"boolean\" ||\n            typeof data.muted !== \"boolean\" ||\n            (data.normalizerEnabled !== undefined && typeof data.normalizerEnabled !== \"boolean\")) {\n            log(\"Ignoring malformed bridge control state\");\n            return;\n        }\n\n        if (data.handshake === true && !hookReadyAnnounced) {\n            hookReadyAnnounced = true;\n            postToContentScript(\"hookReady\");\n        }\n\n        lastHeartbeat = Date.now();\n        const wasNormalizing = state.extensionActive && state.enabled && state.normalizerEnabled;\n        const previousNormalizerMode = state.normalizerConfig && state.normalizerConfig.mode;\n        state.extensionActive = true;\n        state.enabled = data.enabled !== false;\n        state.dB = normalizeDb(data.dB);\n        state.mono = Boolean(data.mono);\n        state.muted = Boolean(data.muted);\n        state.normalizerEnabled = Boolean(data.normalizerEnabled);\n        state.normalizerConfig = normalizeNormalizerConfig(data.normalizerConfig);\n        const nowNormalizing = state.enabled && state.normalizerEnabled;\n        if (wasNormalizing !== nowNormalizing ||\n            (nowNormalizing && previousNormalizerMode !== state.normalizerConfig.mode)) {\n            // Re-enable at unity gain rather than replaying stale auto gain.\n            // Do this before reconnecting graphs/MediaElementSource nodes.\n            eachTrackedContext((context) => {\n                const graph = graphs.get(context);\n                if (graph) {\n                    graph.normalizerGainDb = 0;\n                    graph.musicLevelState = null;\n                    graph.meterPeakDb = -Infinity;\n                }\n            });\n            for (const element of mediaElements) {\n                const route = mediaRoutes.get(element);\n                if (route) {\n                    route.normalizerGainDb = 0;\n                    route.musicLevelState = null;\n                    route.meterPeakDb = -Infinity;\n                }\n            }\n        }\n        state.debugMode = Boolean(data.debugMode);\n        state.forceDrmCapture = Boolean(data.forceDrmCapture);\n        state.forceCorsCapture = Boolean(data.forceCorsCapture);\n        state.debugRouteMode = data.debugRouteMode === \"webaudio\" || data.debugRouteMode === \"native\"\n            ? data.debugRouteMode\n            : \"auto\";\n\n        if (state.enabled) {\n            ensurePageHooksInstalled();\n        } else {\n            stopMaintenanceTimers();\n        }\n\n        // Route or unroute depending on whether audio processing is needed.\n        if (pageAudioNeedsRoute()) {\n            routeRecordedDestinationConnections();\n            routeKnownAudioLibraries();\n        } else {\n            unrouteDestinationConnections();\n            unrouteHowlerGlobal();\n        }\n        applyStateToGraphs();\n        applyStateToMediaElements();\n        releasePreflightMediaMute();\n        if (!state.enabled) restorePatchedPageApis();\n        // Re-send the aggregate if it was published before the bridge token\n        // was adopted (pre-token publishes are lost and deduped thereafter).\n        if (!restrictionPublishedWithToken) updatePageMediaRestriction(true);\n    }\n\n    function restoreNativeBehavior() {\n        // Called when the content script heartbeat times out, indicating the\n        // extension has been disabled or updated. We can't truly un-patch the\n        // prototypes (other code may hold references), but we can make all\n        // patched functions transparent by setting state to disabled/unity and\n        // unrouting everything so the audio path is native.\n        log(\"Extension heartbeat lost — restoring native audio behavior\");\n        state.enabled = false;\n        state.dB = 0;\n        state.mono = false;\n        state.muted = false;\n        state.normalizerEnabled = false;\n        state.normalizerConfig = normalizeNormalizerConfig({});\n        state.forceDrmCapture = false;\n        state.forceCorsCapture = false;\n        state.debugRouteMode = \"auto\";\n        state.extensionActive = false;\n        pageActivityAnnounced = false;\n        hookReadyAnnounced = false;\n        stopMaintenanceTimers();\n\n        unrouteDestinationConnections();\n        unrouteHowlerGlobal();\n\n        for (const element of Array.from(mediaElements)) {\n            const route = mediaRoutes.get(element);\n            if (route && route.sourceKind === \"mediaStream\") {\n                // Native output and native controls must work after disconnect.\n                resetDirectMediaStreamRoute(element);\n                setNativeVolume(element, getMediaState(element).baseVolume);\n                continue;\n            }\n            if (route && isMediaPlaying(element) && isAudibleMediaElement(element)) {\n                // Once createMediaElementSource() has been called, the element's\n                // native output is permanently detached — its ONLY remaining\n                // audio path is source→gain→destination. releaseMediaRoute()\n                // would disconnect that path and mute a PLAYING element until\n                // its next media event, which can be minutes away on a long\n                // track. effectiveGain() is already 1.0 (extensionActive=false),\n                // so keep the route wired and pass audio through at unity.\n                try {\n                    setNativeVolume(element, route.muteNative ? 0 : getMediaState(element).baseVolume);\n                } catch (e) {\n                    log(`native volume restore failed: ${e && e.message}`);\n                }\n                wireMediaRoute(route);\n                continue;\n            }\n            releaseMediaRoute(element);\n        }\n\n        suspendMediaContextIfIdle();\n        restorePatchedPageApis();\n        bridgeToken = null;\n    }\n\n    // Shadow-DOM media: innerHTML/attachShadow insertions never reach the\n    // light-DOM MutationObserver or the createElement patch, so shadow-root\n    // <audio>/<video> stay unregistered (no play listener, no restriction\n    // aggregate — the \"DRM not caught\" report on shadow-root players).\n    // Walk existing shadow roots once on install, hook Element.prototype.attachShadow\n    // to observe new shadow roots immediately (even on idle pages), and track\n    // every MutationObserver so teardown disconnects them cleanly.\n    let shadowRootsObserved = new WeakSet();\n    let shadowObservers = [];\n    let pendingShadowRoots = [];\n    function disconnectShadowObservers() {\n        for (const observer of shadowObservers) {\n            try { observer.disconnect(); } catch (e) {}\n        }\n        shadowObservers = [];\n        pendingShadowRoots = [];\n        shadowRootsObserved = new WeakSet();\n    }\n    function flushPendingShadowRoots() {\n        if (!pendingShadowRoots.length || !state.extensionActive || !state.enabled) return;\n        const queued = pendingShadowRoots;\n        pendingShadowRoots = [];\n        for (const ref of queued) {\n            const root = ref && typeof ref.deref === \"function\" ? ref.deref() : ref;\n            if (root) scanShadowRoot(root);\n        }\n    }\n    function scanShadowRoot(root) {\n        if (!root || shadowRootsObserved.has(root)) return;\n        shadowRootsObserved.add(root);\n        try {\n            for (const element of root.querySelectorAll(\"audio, video\")) {\n                registerMediaElement(element);\n            }\n            for (const host of root.querySelectorAll(\"*\")) {\n                if (host.shadowRoot) scanShadowRoot(host.shadowRoot);\n            }\n        } catch (e) {}\n        if (typeof MutationObserver === \"undefined\") return;\n        try {\n            const observer = new MutationObserver((mutations) => {\n                for (const mutation of mutations) {\n                    for (const node of mutation.addedNodes) {\n                        if (!node || node.nodeType !== 1) continue;\n                        if (node.tagName === \"AUDIO\" || node.tagName === \"VIDEO\") {\n                            registerMediaElement(node);\n                        } else if (node.querySelectorAll) {\n                            for (const el of node.querySelectorAll(\"audio, video\")) {\n                                registerMediaElement(el);\n                            }\n                        }\n                        if (node.shadowRoot) scanShadowRoot(node.shadowRoot);\n                    }\n                }\n            });\n            observer.observe(root, { childList: true, subtree: true });\n            shadowObservers.push(observer);\n        } catch (e) {}\n    }\n    function scanShadowRoots(root) {\n        try {\n            for (const host of root.querySelectorAll(\"*\")) {\n                if (host.shadowRoot) scanShadowRoot(host.shadowRoot);\n            }\n        } catch (e) {}\n    }\n    function patchAttachShadow() {\n        if (!ElementPrototype || !nativeAttachShadow || ElementPrototype.__volumeControlAttachShadowPatched) return;\n        ElementPrototype.attachShadow = function patchedAttachShadow() {\n            const shadowRoot = nativeAttachShadow.apply(this, arguments);\n            if (shadowRoot) {\n                if (state.extensionActive && state.enabled) {\n                    scanShadowRoot(shadowRoot);\n                } else if (!hooksInstalled && supportsWeakRef) {\n                    // Capture closed shadow roots created before initial setState.\n                    pendingShadowRoots.push(new WeakRef(shadowRoot));\n                }\n            }\n            return shadowRoot;\n        };\n        try {\n            Object.defineProperty(ElementPrototype, \"__volumeControlAttachShadowPatched\", {\n                value: true,\n                configurable: true,\n                enumerable: false\n            });\n        } catch (e) {}\n    }\n\n    function runRestrictionAudit() {\n        updatePageMediaRestriction();\n        for (const element of Array.from(mediaElements)) {\n            const entry = mediaState.get(element);\n            if (!entry || mediaRoutes.has(element)) continue;\n            if (isPendingEmeSuspect(element)) {\n                applyMediaElementState(element);\n                continue;\n            }\n            if (entry.lastFallbackWriteAt === undefined) continue;\n            if (!isMediaPlaying(element) || !isAudibleMediaElement(element)) continue;\n            const gain = effectiveGain();\n            const expected = Math.max(0, Math.min(1, entry.baseVolume * Math.min(gain, 1)));\n            if (Math.abs(readNativeVolume(element) - expected) > 0.02) applyMediaElementState(element);\n        }\n    }\n\n    function sweepDetachedMediaElements() {\n        for (const element of Array.from(mediaElements)) {\n            if (!element.isConnected && !isDetachedButAudible(element)) {\n                cleanupTrackedMediaElement(element);\n            }\n        }\n        setTimeout(suspendMediaContextIfIdle, 0);\n        if (!hasAudioActivity()) stopPeriodicMaintenanceTimers();\n    }\n\n\n    function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {\n        // Fifth argument: per-route history. Sixth/seventh: debug logging and route label.\n        const history = arguments[4];\n        const diagnosticsEnabled = arguments[5] === true;\n        const diagnosticRoute = typeof arguments[6] === \"string\" ? arguments[6] : \"unknown\";\n        const previous = Number.isFinite(previousDb) ? previousDb : 0;\n        function logDiagnostic(desiredGainDb, appliedGainDb, stage = \"active\") {\n            if (!diagnosticsEnabled || !history || typeof console === \"undefined\" ||\n                typeof console.debug !== \"function\") return;\n            const now = Date.now();\n            if (Number.isFinite(history.lastDiagnosticAt) && now - history.lastDiagnosticAt < 95) return;\n            history.lastDiagnosticAt = now;\n            const roundDb = value => Number.isFinite(value) ? Number(value.toFixed(2)) : value;\n            console.debug(\"[Volume Control][Normalizer]\", {\n                route: diagnosticRoute,\n                mode: config.mode,\n                stage,\n                inputRmsDb: roundDb(sourceRmsDb),\n                inputPeakDb: roundDb(sourcePeakDb),\n                peakEnvelopeDb: roundDb(history.peakDb),\n                desiredGainDb: roundDb(desiredGainDb),\n                appliedGainDb: roundDb(appliedGainDb)\n            });\n        }\n        if (history && history.mode !== config.mode) {\n            history.mode = config.mode;\n            history.rmsDb = null;\n            history.peakDb = -Infinity;\n            history.peakHoldSamples = 0;\n            history.audibleSamples = 0;\n            history.silentSamples = 0;\n            history.lastDiagnosticAt = null;\n        }\n        // Digital silence is valid analyser data. Fail closed only on invalid measurements.\n        if (!Number.isFinite(sourceRmsDb) || Number.isNaN(sourcePeakDb) ||\n            sourcePeakDb === Infinity || (sourceRmsDb > -55 && !Number.isFinite(sourcePeakDb))) {\n            if (history) {\n                history.rmsDb = null;\n                history.peakDb = -Infinity;\n                history.peakHoldSamples = 0;\n                history.audibleSamples = 0;\n                history.silentSamples = 0;\n            }\n            logDiagnostic(0, 0, \"invalid-input\");\n            return 0;\n        }\n        if (sourceRmsDb <= -55) {\n            // Don't pump up a fade or gap. Preserve attenuation briefly, then clear boost history.\n            if (config.mode === \"music\" && history && history.audibleSamples > 0 &&\n                ++history.silentSamples < 30) {\n                logDiagnostic(previous, previous, \"silence-hold\");\n                return previous;\n            }\n            if (history) {\n                history.rmsDb = null;\n                history.peakDb = -Infinity;\n                history.peakHoldSamples = 0;\n                history.audibleSamples = 0;\n                history.silentSamples = 0;\n            }\n            const silentGain = config.mode === \"music\" ? Math.min(0, previous) : 0;\n            logDiagnostic(silentGain, silentGain, \"silence\");\n            return silentGain;\n        }\n    \n        if (config.mode === \"music\" && history) {\n            history.silentSamples = 0;\n            history.audibleSamples = Math.min(1000, (history.audibleSamples || 0) + 1);\n            if (!Number.isFinite(history.rmsDb)) history.rmsDb = sourceRmsDb;\n    \n            // Follow section changes promptly; gain smoothing below handles audible transitions.\n            // Loudness envelope: 350 ms attack for louder sections, 900 ms release for quieter ones.\n            const rmsTimeMs = sourceRmsDb > history.rmsDb ? 350 : 900;\n            history.rmsDb += (sourceRmsDb - history.rmsDb) *\n                (1 - Math.exp(-100 / rmsTimeMs));\n    \n            // Hold transient peaks for four seconds, then release by 1.5 dB/s.\n            // This envelope limits positive boost only; it must never add attenuation.\n            if (!Number.isFinite(history.peakDb) || sourcePeakDb >= history.peakDb) {\n                history.peakDb = sourcePeakDb;\n                history.peakHoldSamples = 40;\n            } else if (history.peakHoldSamples > 0) {\n                history.peakHoldSamples--;\n            } else {\n                history.peakDb = Math.max(sourcePeakDb, history.peakDb - 0.15);\n            }\n            const safeBoostDb = Math.max(0, Math.min(\n                config.maxBoostDb, config.ceilingDb - 2 - history.peakDb));\n            const rmsTargetDb = config.targetDb - history.rmsDb;\n            // Apply peak headroom only when the loudness target asks for positive gain.\n            const desiredTargetDb = rmsTargetDb > 0\n                ? Math.min(rmsTargetDb, safeBoostDb)\n                : rmsTargetDb;\n            const desired = Math.max(-32, Math.min(\n                desiredTargetDb, history.audibleSamples < 25 ? 0 : Infinity));\n    \n            // A fresh peak sheds unsafe positive boost immediately; it never demands attenuation.\n            const instantaneousBoostLimit = Math.max(0, config.ceilingDb - 2 - sourcePeakDb);\n            if (previous > 0 && instantaneousBoostLimit < previous) {\n                const applied = Math.max(-32, Math.min(desired, instantaneousBoostLimit));\n                logDiagnostic(desired, applied);\n                return applied;\n            }\n    \n            // Recover prior attenuation smoothly, but keep actual positive boost deliberately gradual.\n            const timeMs = desired < previous ? 1600 : previous < 0 && desired > previous && history.audibleSamples >= 25 ? 900 : 6000;\n            const applied = previous + (desired - previous) * (1 - Math.exp(-100 / timeMs));\n            logDiagnostic(desired, applied);\n            return applied;\n        }\n    \n        // Adaptive mode retains the original fast voice/video leveling behavior.\n        const rmsTarget = config.targetDb - sourceRmsDb;\n        const peakHeadroom = config.ceilingDb - 2 - sourcePeakDb;\n        const desired = Math.max(-32, Math.min(config.maxBoostDb, rmsTarget, peakHeadroom));\n        const applied = desired <= previous\n            ? desired\n            : previous + (desired - previous) * (1 - Math.exp(-100 / Math.max(100, config.responseMs)));\n        logDiagnostic(desired, applied);\n        return applied;\n    }\n\n    function sampleProcessor(processor) {\n        if (!processor || !processor.analyser || !processor.context || processor.context.state !== \"running\") {\n            return { peakDb: -Infinity, gainDb: processor && Number(processor.normalizerGainDb) || 0 };\n        }\n        const analyser = processor.analyser;\n        if (!processor.meterBuffer || processor.meterBuffer.length !== analyser.fftSize) {\n            processor.meterBuffer = new Float32Array(analyser.fftSize);\n        }\n        try {\n            analyser.getFloatTimeDomainData(processor.meterBuffer);\n        } catch (e) {\n            return { peakDb: -Infinity, gainDb: Number(processor.normalizerGainDb) || 0 };\n        }\n\n        let peak = 0;\n        for (let i = 0; i < processor.meterBuffer.length; i++) {\n            const sample = processor.meterBuffer[i];\n            const abs = Math.abs(sample);\n            if (abs > peak) peak = abs;\n        }\n\n        const peakDb = peak > 0.000001 ? 20 * Math.log10(peak) : -Infinity;\n        processor.meterPeakDb = peakDb;\n\n        // The output analyser supplies peak metering only; source RMS feeds AGC.\n        // Otherwise moving the user's slider changes detected loudness and\n        // the normalizer gradually cancels their requested gain adjustment.\n        let sourceRmsDb = -120;\n        let sourcePeakDb = -Infinity;\n        let sourceReadValid = false;\n        const sourceAnalyser = processor.inputAnalyser;\n        if (sourceAnalyser) {\n            if (!processor.inputBuffer || processor.inputBuffer.length !== sourceAnalyser.fftSize) {\n                processor.inputBuffer = new Float32Array(sourceAnalyser.fftSize);\n            }\n            try {\n                sourceAnalyser.getFloatTimeDomainData(processor.inputBuffer);\n                let sourceSum = 0;\n                let sourcePeak = 0;\n                for (let i = 0; i < processor.inputBuffer.length; i++) {\n                    const sample = processor.inputBuffer[i];\n                    if (!Number.isFinite(sample)) throw new Error(\"invalid source sample\");\n                    sourceSum += sample * sample;\n                    sourcePeak = Math.max(sourcePeak, Math.abs(sample));\n                }\n                const sourceRms = Math.sqrt(sourceSum / Math.max(1, processor.inputBuffer.length));\n                sourceRmsDb = sourceRms > 0.000001 ? 20 * Math.log10(sourceRms) : -120;\n                sourcePeakDb = sourcePeak > 0.000001 ? 20 * Math.log10(sourcePeak) : -Infinity;\n                sourceReadValid = true;\n            } catch (e) {}\n        }\n        const config = normalizeNormalizerConfig(state.normalizerConfig);\n        let gainDb = Number(processor.normalizerGainDb) || 0;\n        const previousGainDb = gainDb;\n        if (state.normalizerEnabled && state.extensionActive && state.enabled && !state.muted &&\n            !processor.limiterFallbackActive) {\n            gainDb = computeSafeNormalizerGainDb(gainDb, sourceReadValid ? sourceRmsDb : NaN,\n                sourceReadValid ? sourcePeakDb : NaN, config,\n                processor.musicLevelState || (processor.musicLevelState = {}), state.debugMode, \"page-audio\");\n        } else {\n            gainDb = 0;\n        }\n\n        if (Math.abs(gainDb) < 0.01) gainDb = 0;\n        processor.normalizerGainDb = gainDb;\n        configureLimiter(processor);\n\n        try {\n            const now = processor.context.currentTime;\n            const target = (processor.limiterFallbackActive\n                ? Math.min(1, effectiveGain())\n                : effectiveGain() * (state.normalizerEnabled ? dbToGain(gainDb) : 1)) *\n                mediaSourceGain(processor);\n            processor.gain.gain.cancelScheduledValues(now);\n            processor.gain.gain.setTargetAtTime(target, now, gainDb < previousGainDb ? 0.008 : 0.035);\n        } catch (e) {}\n\n        return { peakDb, gainDb };\n    }\n\n    function updateNormalizerAndMeter() {\n        if (!state.normalizerEnabled || !hasAnalyzableAudioRoute()) {\n            syncNormalizerMeterTimer();\n            return;\n        }\n        let peakDb = -Infinity;\n        let gainDb = 0;\n        let gainCount = 0;\n\n        eachTrackedContext((context) => {\n            const graph = graphs.get(context);\n            if (!graph) return;\n            const sample = sampleProcessor(graph);\n            if (Number.isFinite(sample.peakDb)) peakDb = Math.max(peakDb, sample.peakDb);\n            if (Number.isFinite(sample.gainDb)) {\n                gainDb += sample.gainDb;\n                gainCount++;\n            }\n        });\n\n        for (const element of Array.from(mediaElements)) {\n            const route = mediaRoutes.get(element);\n            if (!route || !route.outputConnected) continue;\n            const sample = sampleProcessor(route);\n            if (Number.isFinite(sample.peakDb)) peakDb = Math.max(peakDb, sample.peakDb);\n            if (Number.isFinite(sample.gainDb)) {\n                gainDb += sample.gainDb;\n                gainCount++;\n            }\n        }\n\n        postToContentScript(\"meterUpdate\", {\n            peakDb,\n            normalizerGainDb: gainCount ? gainDb / gainCount : 0\n        });\n    }\n\n    function hasAnalyzableAudioRoute() {\n        // A saved preference is not evidence of routable decoded samples.\n        if (state.debugRouteMode === \"native\") return false;\n        for (const element of mediaElements) {\n            const route = mediaRoutes.get(element);\n            if (route && route.outputConnected &&\n                route.context && route.context.state === \"running\" &&\n                isMediaPlaying(element)) return true;\n        }\n        for (const entry of destinationConnections) {\n            if (!entry.routed) continue;\n            const context = nodeFromRef(entry.contextRef);\n            if (context && context.state === \"running\" && graphs.has(context)) return true;\n        }\n        return false;\n    }\n\n    function syncNormalizerMeterTimer() {\n        const shouldRun = state.extensionActive && state.enabled && state.normalizerEnabled &&\n            hasAnalyzableAudioRoute();\n        if (!shouldRun) {\n            if (normalizerMeterTimerId !== null) clearInterval(normalizerMeterTimerId);\n            normalizerMeterTimerId = null;\n            return;\n        }\n        if (normalizerMeterTimerId === null) {\n            normalizerMeterTimerId = setInterval(updateNormalizerAndMeter, 100);\n        }\n    }\n\n    function startMaintenanceTimers() {\n        // Called on every state sync; update the meter separately even when\n        // the lower-frequency maintenance timers are already installed.\n        // Heavy periodic timers (meter, sweeps, restriction audit, Howler poll)\n        // run only during audio/WebAudio activity; the lightweight heartbeat\n        // watchdog runs while connected so an idle tab recovers cleanly if the\n        // extension reloads or disconnects (otherwise a dead bridgeToken stays\n        // locked out).\n        ensureHeartbeatWatchdog();\n        syncNormalizerMeterTimer();\n        if (!state.extensionActive || !state.enabled || !hasAudioActivity()) {\n            stopPeriodicMaintenanceTimers();\n            return;\n        }\n        notifyPageActivity();\n        if (maintenanceTimerIds.length) return;\n\n        let howlerPollCount = 0;\n        howlerPollId = setInterval(() => {\n            howlerPollCount++;\n            if (window.Howler) {\n                routeKnownAudioLibraries();\n                clearInterval(howlerPollId);\n                howlerPollId = null;\n            } else if (howlerPollCount >= 30) {\n                clearInterval(howlerPollId);\n                howlerPollId = null;\n            }\n        }, 1000);\n\n        maintenanceTimerIds = [\n            setInterval(sweepDeadDestinationConnections, 30000),\n            setInterval(runRestrictionAudit, 1000),\n            setInterval(sweepDetachedMediaElements, 30000),\n        ];\n    }\n\n    function stopPeriodicMaintenanceTimers() {\n        if (normalizerMeterTimerId !== null) clearInterval(normalizerMeterTimerId);\n        normalizerMeterTimerId = null;\n        for (const id of maintenanceTimerIds) clearInterval(id);\n        maintenanceTimerIds = [];\n        if (howlerPollId !== null) {\n            clearInterval(howlerPollId);\n            howlerPollId = null;\n        }\n        pageActivityAnnounced = false;\n    }\n\n    function stopMaintenanceTimers() {\n        stopPeriodicMaintenanceTimers();\n        if (heartbeatWatchdogId !== null) {\n            clearInterval(heartbeatWatchdogId);\n            heartbeatWatchdogId = null;\n        }\n        if (mediaObserver) {\n            mediaObserver.disconnect();\n            mediaObserver = null;\n        }\n        disconnectShadowObservers();\n    }\n    function ensureHeartbeatWatchdog() {\n        if (heartbeatWatchdogId !== null || !state.extensionActive) return;\n        heartbeatWatchdogId = setInterval(() => {\n            if (state.extensionActive && Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {\n                restoreNativeBehavior();\n            }\n        }, 2000);\n    }\n\n    const resumeMediaContextOnGesture = () => {\n        if (state.extensionActive && state.enabled && mediaAudioContext) resumeContext(mediaAudioContext);\n    };\n\n    function ensurePageHooksInstalled() {\n        if (!hooksInstalled) {\n            patchAudioNodeRouting();\n            patchMediaVolume();\n            patchMediaSrcObject();\n            patchMediaPlayback();\n            patchAudioConstructor();\n            patchElementCreation();\n            patchAttachShadow();\n            patchEmeApi();\n            patchSpaNavigation();\n            hooksInstalled = true;\n\n            if (!gestureListenersInstalled) {\n                document.addEventListener(\"pointerdown\", resumeMediaContextOnGesture, { passive: true, capture: true });\n                document.addEventListener(\"keydown\", resumeMediaContextOnGesture, { passive: true, capture: true });\n                gestureListenersInstalled = true;\n            }\n        }\n\n        flushPendingShadowRoots();\n        if (document.documentElement) { scanMediaElements(document); scanShadowRoots(document); }\n        else document.addEventListener(\"DOMContentLoaded\", () => {\n            if (state.extensionActive && state.enabled) { scanMediaElements(document); scanShadowRoots(document); }\n        }, { once: true });\n\n        if (!mediaObserver) mediaObserver = watchForInjectedMediaElements();\n        startMaintenanceTimers();\n    }\n\n    // Capture shadow roots created before the initial setState (including\n    // closed roots). Restored immediately on disabled state / teardown.\n    patchAttachShadow();\n\n    // Install a transparent AudioNode destination interceptor immediately at\n    // document_start. It records graphs created before async storage/profile\n    // resolution but does not reroute or alter gain until an authenticated\n    // setState enables this document. Excluded pages restore the native methods\n    // as soon as their disabled state arrives.\n    patchAudioNodeRouting();\n\n    window.addEventListener(\"message\", handleBridgeMessage);\n})();\n";
    // The extension's popup.css — the .vc-popup-scoped port (the real popup.css
    // targets html/body, which cannot match inside the shadow root below).
    var POPUP_CSS = "/* =============================================================\n   Volume Control popup — ported from the extension's popup.css\n   (v7.1) with two adaptations for the live preview:\n   1. Scoped under .vc-popup instead of html/body (420px width kept).\n   2. Dark mode via the .vc-popup-dark class (driven by the browser\n      mockup's theme toggle) instead of prefers-color-scheme, so the\n      demo can show the extension's real light/dark popup designs.\n   Everything else — slider ticks, switches, meter, notes, states —\n   is pixel-identical to the extension.\n   ============================================================= */\n\n.vc-popup {\n  width: 420px;\n  font-size: 18px;\n  margin: 0;\n  padding: 0;\n  font-family: \"Segoe UI\", Tahoma, sans-serif;\n  background-color: #fff;\n  color: #333;\n  box-sizing: border-box;\n}\n\n.vc-popup .hidden { display: none !important; }\n\n/* --- SLIDER STYLES (Cross-Browser Fix) --- */\n\n.vc-popup input[type=\"range\"] {\n  -webkit-appearance: none;\n  appearance: none;\n  --vc-range-steps: 64;\n  width: 100%;\n  height: 24px;\n  margin: 10px 0;\n  padding: 0;\n  background: transparent;\n  display: block;\n  cursor: pointer;\n}\n\n.vc-popup input[type=\"range\"]:focus { outline: none; }\n\n.vc-popup input[type=\"range\"]::-webkit-slider-runnable-track {\n  box-sizing: content-box;\n  width: 100%;\n  height: 10px;\n  background-color: #e0e0e0;\n  background-image: repeating-linear-gradient(90deg, #bdbdbd, #bdbdbd 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n  border-radius: 5px;\n  border: 1px solid #d0d0d0;\n  margin-top: 7px;\n}\n\n.vc-popup input[type=\"range\"]::-webkit-slider-thumb {\n  -webkit-appearance: none;\n  height: 24px;\n  width: 10px;\n  background: #555;\n  border-radius: 3px;\n  margin-top: -8px;\n  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);\n}\n\n.vc-popup input[type=\"range\"]::-moz-range-track {\n  box-sizing: content-box;\n  width: 100%;\n  height: 10px;\n  background-color: #e0e0e0;\n  background-image: repeating-linear-gradient(90deg, #bdbdbd, #bdbdbd 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n  border-radius: 5px;\n  border: 1px solid #d0d0d0;\n}\n\n.vc-popup input[type=\"range\"]::-moz-range-thumb {\n  height: 24px;\n  width: 10px;\n  background: #555;\n  border: none;\n  border-radius: 3px;\n  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);\n}\n\n/* --- TOGGLE SWITCH --- */\n.vc-popup .switch {\n  position: relative;\n  display: inline-block;\n  width: 40px;\n  height: 24px;\n  flex-shrink: 0;\n}\n\n.vc-popup .switch input { opacity: 0; width: 0; height: 0; }\n\n.vc-popup .slider {\n  position: absolute;\n  cursor: pointer;\n  top: 0; left: 0; right: 0; bottom: 0;\n  background-color: #ccc;\n  transition: 0.4s;\n  border-radius: 24px;\n}\n\n.vc-popup .slider:before {\n  position: absolute;\n  content: \"\";\n  height: 16px; width: 16px;\n  left: 4px; bottom: 4px;\n  background-color: white;\n  transition: 0.4s;\n  border-radius: 50%;\n}\n\n.vc-popup input:checked + .slider { background-color: #4CAF50; }\n.vc-popup input:checked + .slider:before { transform: translateX(16px); }\n\n/* --- TEXT & CONTROLS --- */\n.vc-popup #volume-text {\n  width: 3.5ch;\n  border: none;\n  background-color: transparent;\n  text-align: right;\n  font-size: 18px;\n  font-weight: bold;\n  color: #555;\n  padding: 0;\n  flex-shrink: 0;\n}\n\n.vc-popup .volume-limit-note {\n  margin: 2px 0 8px;\n  font-size: 12px;\n  line-height: 1.35;\n  color: #666;\n  text-align: center;\n}\n\n.vc-popup .settings {\n  font-size: 14px;\n  font-family: inherit;\n  color: #333;\n  background: transparent;\n  border: none;\n  padding: 0;\n  cursor: pointer;\n  margin: 0;\n  font-weight: normal;\n  text-decoration: none;\n  opacity: 0.9;\n  display: flex;\n  align-items: center;\n  height: 24px;\n}\n\n.vc-popup .settings:hover {\n  opacity: 1;\n  text-decoration: underline;\n  color: #000;\n}\n\n/* --- LAYOUT --- */\n.vc-popup .top-controls {\n  flex-direction: column;\n  width: 100%;\n  padding: 0 15px;\n  box-sizing: border-box;\n  margin-bottom: 15px;\n}\n\n.vc-popup #popup-content {\n  padding-top: 12px;\n  padding-bottom: 15px;\n}\n\n/* --- VOLUME ROW --- */\n.vc-popup .volume-row {\n  display: flex;\n  align-items: center;\n  position: relative;\n  width: 100%;\n  min-height: 28px;\n}\n\n.vc-popup .volume-row .volume-display {\n  position: absolute;\n  left: 50%;\n  transform: translateX(-50%);\n  display: flex;\n  align-items: baseline;\n  z-index: 1;\n}\n\n.vc-popup .volume-display .volume-unit {\n  font-size: 14px;\n  font-weight: normal;\n  color: #777;\n  margin-left: 2px;\n  user-select: none;\n}\n\n/* --- MUTE BUTTON --- */\n.vc-popup .mute-btn {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  background: transparent;\n  border: 1px solid #ccc;\n  border-radius: 4px;\n  padding: 3px 10px;\n  cursor: pointer;\n  font-family: inherit;\n  font-size: 14px;\n  color: #333;\n  height: 28px;\n  flex-shrink: 0;\n  margin-left: 0;\n  margin-right: auto;\n  transition: background-color 0.2s, border-color 0.2s, color 0.2s;\n}\n\n.vc-popup .mute-btn:hover {\n  background-color: #f0f0f0;\n  border-color: #999;\n}\n\n.vc-popup .mute-icon {\n  flex-shrink: 0;\n  fill: currentColor;\n}\n\n.vc-popup .mute-icon .wave-shape { display: block; }\n.vc-popup .mute-icon .mute-x { display: none; }\n\n.vc-popup .mute-btn.muted .wave-shape { display: none; }\n.vc-popup .mute-btn.muted .mute-x { display: block; }\n.vc-popup .mute-btn.muted .speaker-shape { fill: currentColor; }\n\n.vc-popup .mute-btn.muted {\n  background-color: #c62828;\n  border-color: #c62828;\n  color: #fff;\n}\n\n.vc-popup .mute-btn.muted:hover {\n  background-color: #d32f2f;\n  border-color: #d32f2f;\n}\n\n.vc-popup .mute-btn:focus-visible {\n  outline: 2px solid #4CAF50;\n  outline-offset: 2px;\n}\n\n.vc-popup .bot-controls {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  padding: 0 15px;\n  margin-bottom: 0;\n}\n\n.vc-popup .left {\n  display: flex;\n  gap: 20px;\n  align-items: center;\n}\n\n.vc-popup .right {\n  display: flex;\n  gap: 20px;\n  align-items: center;\n}\n\n.vc-popup .switch-container {\n  display: flex;\n  align-items: center;\n  cursor: pointer;\n}\n\n.vc-popup .switch-container.is-disabled {\n  opacity: 0.45;\n  cursor: not-allowed;\n}\n\n.vc-popup .switch-container.is-disabled .slider,\n.vc-popup .switch-container.is-disabled .label-text {\n  cursor: not-allowed;\n}\n\n.vc-popup .label-text {\n  margin-left: 8px;\n  font-size: 14px;\n  user-select: none;\n  white-space: nowrap;\n  color: #333;\n}\n\n/* --- MESSAGES --- */\n.vc-popup .exclusion-message {\n  text-align: center;\n  padding: 15px;\n  color: #666;\n  width: 100%;\n  box-sizing: border-box;\n  background-color: #f9f9f9;\n  border-bottom: 1px solid #eee;\n  margin-bottom: 10px;\n  font-size: 0.9em;\n}\n\n.vc-popup .exclusion-title {\n  font-weight: 600;\n  color: #333;\n}\n\n.vc-popup .exclusion-detail {\n  margin-top: 6px;\n  font-size: 12px;\n  line-height: 1.35;\n  color: #666;\n}\n\n/* --- MUTED STATE --- */\n.vc-popup #popup-content.is-muted #volume-slider,\n.vc-popup #popup-content.is-muted #volume-text {\n  opacity: 0.45;\n  transition: opacity 0.2s;\n}\n.vc-popup #popup-content.is-muted #volume-slider {\n  cursor: not-allowed;\n}\n\n/* --- Normalizer + live peak meter --- */\n.vc-popup .normalizer-panel {\n  margin-top: 10px;\n  padding-top: 10px;\n  border-top: 1px solid rgba(127, 127, 127, 0.28);\n}\n\n.vc-popup .normalizer-header,\n.vc-popup .peak-meter-row {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n}\n\n.vc-popup .normalizer-header {\n  justify-content: space-between;\n  margin-bottom: 7px;\n}\n\n.vc-popup .normalizer-switch {\n  margin: 0;\n}\n\n.vc-popup .normalizer-gain,\n.vc-popup .peak-meter-text {\n  font-variant-numeric: tabular-nums;\n  white-space: nowrap;\n  font-size: 12px;\n}\n\n.vc-popup .normalizer-gain {\n  opacity: 0.8;\n}\n\n.vc-popup .peak-meter-row {\n  width: 100%;\n}\n\n.vc-popup .peak-meter {\n  position: relative;\n  flex: 1 1 auto;\n  height: 9px;\n  overflow: hidden;\n  border-radius: 999px;\n  background: rgba(127, 127, 127, 0.24);\n}\n\n.vc-popup .peak-meter-fill {\n  width: 0%;\n  height: 100%;\n  border-radius: inherit;\n  background: currentColor;\n  transition: width 90ms linear;\n}\n\n.vc-popup .peak-meter-ceiling {\n  position: absolute;\n  top: 0;\n  bottom: 0;\n  left: 98.3333%;\n  width: 1px;\n  background: currentColor;\n  opacity: 0.7;\n}\n\n.vc-popup .peak-meter-text {\n  min-width: 66px;\n  text-align: right;\n}\n\n.vc-popup .normalizer-note {\n  margin: 6px 0 0;\n  font-size: 11px;\n  line-height: 1.25;\n  opacity: 0.82;\n}\n\n.vc-popup .normalizer-panel.is-unavailable .normalizer-switch {\n  opacity: 0.48;\n  cursor: not-allowed;\n}\n.vc-popup .normalizer-panel.is-unavailable .normalizer-switch .slider {\n  cursor: not-allowed;\n}\n.vc-popup .normalizer-panel.is-unavailable .peak-meter-row {\n  opacity: 0.5;\n}\n\n.vc-popup .normalizer-details[hidden] { display: none !important; }\n.vc-popup .normalizer-detail-header { display: flex; justify-content: flex-end; margin: 0 0 6px; }\n.vc-popup .normalizer-panel .normalizer-header { margin-bottom: 0; }\n.vc-popup .normalizer-panel .normalizer-details { padding-top: 8px; }\n.vc-popup .normalizer-panel.is-unavailable .normalizer-note {\n  opacity: 1;\n}\n\n/* --- DARK MODE (class-driven port of the extension's media query) --- */\n.vc-popup.vc-popup-dark {\n  background-color: #202124;\n  color: #e8eaed;\n}\n\n.vc-popup.vc-popup-dark input[type=\"range\"]::-webkit-slider-runnable-track {\n  background-color: #4a4a4a;\n  border-color: #555;\n  background-image: repeating-linear-gradient(90deg, #666, #666 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n}\n\n.vc-popup.vc-popup-dark input[type=\"range\"]::-moz-range-track {\n  background-color: #4a4a4a;\n  border-color: #555;\n  background-image: repeating-linear-gradient(90deg, #666, #666 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n}\n\n.vc-popup.vc-popup-dark input[type=\"range\"]::-webkit-slider-thumb { background: #a8c7fa; }\n.vc-popup.vc-popup-dark input[type=\"range\"]::-moz-range-thumb { background: #a8c7fa; }\n\n.vc-popup.vc-popup-dark .exclusion-message { background-color: #333; color: #ccc; border-color: #444; }\n.vc-popup.vc-popup-dark .exclusion-title { color: #e8eaed; }\n.vc-popup.vc-popup-dark .exclusion-detail { color: #bdc1c6; }\n.vc-popup.vc-popup-dark .volume-limit-note { color: #bdc1c6; }\n.vc-popup.vc-popup-dark .slider { background-color: #5f6368; }\n.vc-popup.vc-popup-dark input:checked + .slider { background-color: #8ab4f8; }\n.vc-popup.vc-popup-dark #volume-text { color: #e8eaed; }\n.vc-popup.vc-popup-dark .volume-display .volume-unit { color: #9aa0a6; }\n\n.vc-popup.vc-popup-dark .label-text { color: #e8eaed; }\n.vc-popup.vc-popup-dark .settings { color: #e8eaed; }\n.vc-popup.vc-popup-dark .settings:hover { color: #fff; }\n\n.vc-popup.vc-popup-dark .mute-btn {\n  border-color: #5f6368;\n  color: #e8eaed;\n}\n.vc-popup.vc-popup-dark .mute-btn:hover {\n  background-color: #2d2e31;\n  border-color: #8ab4f8;\n}\n.vc-popup.vc-popup-dark .mute-btn.muted {\n  background-color: #c62828;\n  border-color: #c62828;\n  color: #fff;\n}\n.vc-popup.vc-popup-dark .mute-btn.muted:hover {\n  background-color: #d32f2f;\n  border-color: #d32f2f;\n}\n\n/* --- STATE CLASSES --- */\n.vc-popup .excluded-site .top-controls,\n.vc-popup .excluded-site .left {\n  display: none !important;\n}\n.vc-popup .excluded-site .exclusion-message {\n  display: block !important;\n}\n.vc-popup .excluded-site .bot-controls {\n  justify-content: flex-end;\n}\n\n/* --- TOUCH DEVICES (popup.css `@media (hover: none) and (pointer: coarse)`) --- */\n/* Action popups are typically ~420px wide on DESKTOP too. A width-only\n   breakpoint incorrectly activates the Android rules there and collapses\n   the fixed desktop popup. Restrict responsive controls to touch-first\n   devices. */\n@media (hover: none) and (pointer: coarse) {\n  .vc-popup { width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; }\n  .vc-popup #popup-content { width: 100%; box-sizing: border-box; }\n  .vc-popup .top-controls { padding: 8px 12px 0; margin-bottom: 12px; }\n  .vc-popup .bot-controls { padding: 0 12px 12px; gap: 12px; flex-wrap: wrap; margin-bottom: 0; }\n  .vc-popup .left, .vc-popup .right { gap: 12px; flex-wrap: wrap; }\n  .vc-popup .right { margin-left: auto; }\n  .vc-popup .switch-container, .vc-popup .settings, .vc-popup .mute-btn { min-height: 44px; }\n  .vc-popup .switch-container { gap: 0; }\n  .vc-popup .switch { width: 44px; height: 28px; }\n  .vc-popup .slider { border-radius: 28px; }\n  .vc-popup .slider:before { width: 20px; height: 20px; }\n  .vc-popup input:checked + .slider:before { transform: translateX(16px); }\n  .vc-popup .settings { padding: 8px; }\n  .vc-popup .mute-btn { padding: 6px 10px; }\n  .vc-popup input[type=\"range\"] { height: 44px; margin: 4px 0 8px; touch-action: pan-y; }\n  .vc-popup input[type=\"range\"]::-moz-range-track { height: 12px; }\n  .vc-popup input[type=\"range\"]::-moz-range-thumb { width: 24px; height: 32px; border-radius: 7px; }\n  .vc-popup input[type=\"range\"]::-webkit-slider-thumb { width: 24px; height: 32px; margin-top: -11px; border-radius: 7px; }\n  .vc-popup #volume-text { font-size: 18px; min-height: 36px; }\n}\n";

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
                if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; }
                localStorage.setItem('vc-tm:' + key, JSON.stringify(value));
            } catch (e) { /* storage full / blocked — ignore */ }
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
    function persistLists() { store.set(LISTS_KEY, lists); }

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
            if (entry.remember) store.set(SITE_PREFIX + key, entry);
            else store.del(SITE_PREFIX + key);
        }
    })();

    var resolvedSite = resolveSiteSettings(PAGE_URL);
    var siteSettingsKey = resolvedSite.key;         // '' when nothing matches
    var siteSettings = resolvedSite.entry;           // {remember, volume, mono, muted}
    var excluded = siteBlockedByLists();
    function loadNormalizerConfig() {
        var cfg = store.get('vc-normalizer-config', null);
        if (!cfg || typeof cfg !== 'object') return DEFAULT_NORMALIZER_CONFIG;
        var merged = {};
        for (var k in DEFAULT_NORMALIZER_CONFIG) merged[k] = DEFAULT_NORMALIZER_CONFIG[k];
        for (var k2 in cfg) if (k2 in merged) merged[k2] = cfg[k2];
        if (merged.mode !== 'music' && merged.mode !== 'adaptive') merged.mode = 'music';
        merged.targetDb = Math.max(-30, Math.min(-6, Number(merged.targetDb) || -16));
        merged.maxBoostDb = Math.max(0, Math.min(24, Number(merged.maxBoostDb) || 12));
        merged.ceilingDb = Math.max(-6, Math.min(-0.1, Number(merged.ceilingDb) || -1));
        merged.responseMs = Math.max(100, Math.min(3000, Number(merged.responseMs) || 600));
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
    var PARENT_SYNC_RETRY_DELAYS = [250, 750, 2000];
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
        if (!parentSyncReceived && parentSyncRetryTimer === null && parentSyncRetryCount < PARENT_SYNC_RETRY_DELAYS.length) {
            var delay = PARENT_SYNC_RETRY_DELAYS[parentSyncRetryCount++];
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
            if (!IS_TOP_FRAME) {
                if (!parentSyncReceived) requestParentFrameState(true);
                else reportRestrictionToParent(true);
            }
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
                    injected.remove();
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
            (document.head || document.documentElement).appendChild(s);
            s.remove();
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
    function resetSiteSettings() {
        // remove every profile that governs this page: remembered audio
        // (best match + legacy host key), the Normalize preference and the
        // per-site debug override, then unblock the URL in the lists.
        var siteKey = siteSettingsKey || normalizeSiteEntryInput(PAGE_URL);
        if (siteKey) store.del(SITE_PREFIX + siteKey);
        store.del(SITE_PREFIX + HOST);          // legacy host-only key
        store.del(NORMALIZER_PREFIX + (siteKey || HOST));
        store.del(EXCLUDED_KEY);
        store.del(DEBUG_SITE_KEY);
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
        popupWrap.innerHTML = trustedHTML(POPUP_HTML + ADVANCED_HTML);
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
        var hideOverlayBtn = root.querySelector('#hide-overlay');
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
            var installed = hookInstalled();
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
                targetDb: Math.max(-30, Math.min(-6, Math.round(Number(advTarget.value) || -16))),
                maxBoostDb: Math.max(0, Math.min(24, Math.round(Number(advBoost.value) || 12))),
                ceilingDb: Math.max(-6, Math.min(-0.1, Number(advCeiling.value) || -1)),
                responseMs: Math.max(100, Math.min(3000, Math.round(Number(advResponse.value) || 600))),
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
            persistLists();
            advSiteInput.value = '';
            applyAccessChange();
            showAccessStatus(entry + ' added to ' + (lists.whitelistMode ? 'allowed' : 'blocked') + ' sites.');
        }
        function removeAccessEntry(entry) {
            if (lists.whitelistMode) {
                lists.whitelist = lists.whitelist.filter(function (e) { return e !== entry; });
            } else {
                lists.blocklist = lists.blocklist.filter(function (e) { return e !== entry; });
            }
            persistLists();
            applyAccessChange();
        }
        advSiteAdd.addEventListener('click', addAccessEntry);
        advSiteInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); addAccessEntry(); }
        });
        advListMode.addEventListener('change', function () {
            lists.whitelistMode = advListMode.value === 'whitelist';
            persistLists();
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
            var installed = hookInstalled();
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
        '        <button id="hide-overlay" class="settings" type="button" aria-label="Hide Volume Control overlay" title="Hide overlay (Alt+Shift+H)">' +
        '          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A10.8 10.8 0 0 1 12 5c5 0 9 5 9 7a9.8 9.8 0 0 1-2.1 3.1M6.2 6.2C3.8 7.8 3 10.2 3 12c0 1.2 1.4 3.2 3.6 4.7A10.6 10.6 0 0 0 12 19c1.1 0 2.2-.2 3.2-.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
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
        '      <div class="vc-adv-row vc-adv-about"><span>About Volume Control <strong>v7.1.20</strong></span>' +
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
    function hotkeyTargetOk(target) {
        if (!target) return true;
        var t = target;
        var tag = (t.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return false;
        if (t.isContentEditable) return false;
        return true;
    }

    document.addEventListener('keydown', function (e) {
        if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
        var key = e.key;
        if (key === 'ArrowUp') {
            if (!hotkeyTargetOk(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            bumpVolume(1);        // background.js volume-up (+ ceiling guard)
        } else if (key === 'ArrowDown') {
            if (!hotkeyTargetOk(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            bumpVolume(-1);
        } else if (key === '0') {
            if (!hotkeyTargetOk(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            setVolume(0);
        } else if (key === 'm' || key === 'M') {
            if (!hotkeyTargetOk(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            toggleMono();
        } else if (key === 'u' || key === 'U') {
            if (!hotkeyTargetOk(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            toggleMute();
        } else if (key === 'h' || key === 'H') {
            if (!hotkeyTargetOk(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            if (ui && ui.toggleOverlayVisibility) ui.toggleOverlayVisibility();
        } else if (key === 'p' || key === 'P') {
            if (!hotkeyTargetOk(e.target)) return;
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
