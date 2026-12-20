// ==UserScript==
// @name         Volume Control — Per-Site Volume Booster
// @namespace    https://github.com/Chaython/volumecontrol
// @version      7.1.14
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
    var ENGINE_SOURCE = "(() => {\r\n    const BRIDGE_SOURCE = \"volume-control-extension\";\r\n    const BRIDGE_TARGET = \"volume-control-page-audio\";\r\n    const MEDIA_MANAGED_ATTR = \"vcPageAudioManaged\";\r\n    const MIN_DB = -32;\r\n    const MAX_DB = 32;\r\n    const BRIDGE_VERSION = 3;\r\n    const HEARTBEAT_TIMEOUT_MS = 10000;\r\n    const supportsWeakRef = typeof WeakRef !== \"undefined\";\r\n\r\n    const state = {\r\n        enabled: true,\r\n        dB: 0,\r\n        mono: false,\r\n        muted: false,\r\n        normalizerEnabled: false,\r\n        normalizerConfig: { mode: \"music\", targetDb: -16, maxBoostDb: 12, ceilingDb: -1, responseMs: 600 },\r\n        debugMode: false,\r\n        forceDrmCapture: false,\r\n        forceCorsCapture: false,\r\n        debugRouteMode: \"auto\",\r\n        extensionActive: false\r\n    };\r\n    function effectiveGain() {\r\n        // When the extension is inactive (disabled, blocked, or heartbeat lost),\r\n        // pass audio through at unity so page audio behaves natively.\r\n        if (!state.extensionActive || !state.enabled) return 1.0;\r\n        if (state.muted) return 0;\r\n        return getGainValue(state.dB);\r\n    }\r\n\r\n    let lastHeartbeat = Date.now();\r\n    let bridgeToken = null;\r\n    let pageActivityAnnounced = false;\r\n    let hookReadyAnnounced = false;\r\n    let hooksInstalled = false;\r\n    let mediaObserver = null;\r\n    let maintenanceTimerIds = [];\r\n    let normalizerMeterTimerId = null;\r\n    let howlerPollId = null;\r\n    let gestureListenersInstalled = false;\r\n    let authorizationResolved = false;\r\n    let preflightReleaseTimer = null;\r\n    const PREFLIGHT_FAILSAFE_MS = 3000;\r\n    const preflightMutedElements = new Set();\r\n    const preflightOriginalMuted = new WeakMap();\r\n    const preflightDesiredMuted = new WeakMap();\r\n    const pendingContextSuspends = new WeakMap();\r\n\r\n    const graphs = new WeakMap();\r\n    const contexts = new Set();\r\n    const vcNodes = new WeakSet();\r\n    const destinationConnections = new Set();\r\n    const howlerRoutes = new WeakMap();\r\n    const mediaElements = new Set();\r\n    const mediaState = new WeakMap();\r\n    const mediaRoutes = new WeakMap();\r\n    let mediaAudioContext = null;\r\n\r\n    const AudioNodePrototype = window.AudioNode && window.AudioNode.prototype;\r\n    const nativeConnect = AudioNodePrototype && AudioNodePrototype.connect;\r\n    const nativeDisconnect = AudioNodePrototype && AudioNodePrototype.disconnect;\r\n    const nativeAudioConstructor = window.Audio;\r\n    const nativePlay = window.HTMLMediaElement && window.HTMLMediaElement.prototype && window.HTMLMediaElement.prototype.play;\r\n    const nativeVolumeDescriptor = window.HTMLMediaElement && window.HTMLMediaElement.prototype\r\n        ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, \"volume\")\r\n        : null;\r\n    const nativeMutedDescriptor = window.HTMLMediaElement && window.HTMLMediaElement.prototype\r\n        ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, \"muted\")\r\n        : null;\r\n    const nativeSrcObjectDescriptor = window.HTMLMediaElement && window.HTMLMediaElement.prototype\r\n        ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, \"srcObject\")\r\n        : null;\r\n    const DocumentPrototype = window.Document && window.Document.prototype;\r\n    const nativeCreateElement = DocumentPrototype && DocumentPrototype.createElement;\r\n    const nativeCreateElementNS = DocumentPrototype && DocumentPrototype.createElementNS;\r\n    const nativeSetMediaKeys = window.HTMLMediaElement && window.HTMLMediaElement.prototype\r\n        ? window.HTMLMediaElement.prototype.setMediaKeys\r\n        : null;\r\n    const nativeWebkitSetMediaKeys = window.HTMLMediaElement && window.HTMLMediaElement.prototype\r\n        ? window.HTMLMediaElement.prototype.webkitSetMediaKeys\r\n        : null;\r\n    const NavigatorPrototype = window.Navigator && window.Navigator.prototype;\r\n    const nativeRequestMediaKeySystemAccess = NavigatorPrototype && NavigatorPrototype.requestMediaKeySystemAccess;\r\n    const MediaKeySystemAccessPrototype = window.MediaKeySystemAccess && window.MediaKeySystemAccess.prototype;\r\n    const nativeCreateMediaKeys = MediaKeySystemAccessPrototype && MediaKeySystemAccessPrototype.createMediaKeys;\r\n    const nativeHistoryPushState = window.history && window.history.pushState;\r\n    const nativeHistoryReplaceState = window.history && window.history.replaceState;\r\n    let spaNavigationNotify = null;\r\n\r\n    function log(msg) {\r\n        if (state.debugMode) console.log(`[VolumeControl/PageAudio] ${msg}`);\r\n    }\r\n\r\n    function normalizeDb(value) {\r\n        const n = Number(value);\r\n        if (!Number.isFinite(n)) return 0;\r\n        return Math.max(MIN_DB, Math.min(MAX_DB, Math.round(n)));\r\n    }\r\n\r\n    function getGainValue(dB) {\r\n        const n = normalizeDb(dB);\r\n        return Math.pow(10, n / 20);\r\n    }\r\n\r\n    function dbToGain(dB) {\r\n        const n = Number(dB);\r\n        return Number.isFinite(n) ? Math.pow(10, n / 20) : 1;\r\n    }\r\n\r\n    function normalizeNormalizerConfig(value = {}) {\r\n        if (!value || typeof value !== \"object\") value = {};\r\n        const finiteOr = (candidate, fallback) => {\r\n            if (candidate == null || (typeof candidate === \"string\" && !candidate.trim())) return fallback;\r\n            const n = Number(candidate);\r\n            return Number.isFinite(n) ? n : fallback;\r\n        };\r\n        return {\r\n            mode: value.mode === \"music\" ? \"music\" : \"adaptive\",\r\n            targetDb: Math.max(-30, Math.min(-6, finiteOr(value.targetDb, -16))),\r\n            maxBoostDb: Math.max(0, Math.min(24, finiteOr(value.maxBoostDb, 12))),\r\n            ceilingDb: Math.max(-6, Math.min(-0.1, finiteOr(value.ceilingDb, -1))),\r\n            responseMs: Math.max(100, Math.min(3000, Math.round(finiteOr(value.responseMs, 600))))\r\n        };\r\n    }\r\n\r\n    function configureLimiter(processor) {\r\n        if (!processor || !processor.limiter) return;\r\n        const config = normalizeNormalizerConfig(state.normalizerConfig);\r\n        try {\r\n            // At unity/attenuation, music needs no added peak compression.\r\n            // Keep the limiter node connected to avoid route clicks/latency\r\n            // changes, but move its threshold to 0 dBFS until boosted.\r\n            // Never do this for manual positive boost or adaptive mode.\r\n            const transparentMusic = state.normalizerEnabled && config.mode === \"music\" &&\r\n                state.dB <= 0 && (!Number.isFinite(processor.normalizerGainDb) ||\r\n                    processor.normalizerGainDb <= 0);\r\n            processor.limiter.threshold.value = transparentMusic ? 0 : config.ceilingDb;\r\n            processor.limiter.knee.value = 0;\r\n            processor.limiter.ratio.value = 20;\r\n            processor.limiter.attack.value = 0.003;\r\n            processor.limiter.release.value = 0.12;\r\n        } catch (e) {\r\n            log(`limiter configure failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    function markNode(node) {\r\n        if (node) vcNodes.add(node);\r\n        return node;\r\n    }\r\n\r\n    function isOfflineContext(context) {\r\n        if (!context) return false;\r\n        if (typeof OfflineAudioContext !== \"undefined\" && context instanceof OfflineAudioContext) return true;\r\n        if (typeof webkitOfflineAudioContext !== \"undefined\" && context instanceof webkitOfflineAudioContext) return true;\r\n        return false;\r\n    }\r\n\r\n    function isContextDestination(node) {\r\n        return Boolean(node && node.context && node === node.context.destination && !isOfflineContext(node.context));\r\n    }\r\n\r\n    function isMediaElement(value) {\r\n        return Boolean(\r\n            value &&\r\n            window.HTMLMediaElement &&\r\n            value instanceof window.HTMLMediaElement\r\n        );\r\n    }\r\n\r\n    function getAudioContextConstructor() {\r\n        return window.AudioContext || window.webkitAudioContext || null;\r\n    }\r\n\r\n    function safeDisconnect(node) {\r\n        try {\r\n            node.disconnect();\r\n        } catch (e) {\r\n            // disconnect() throws when a node has no outgoing connections in some browsers.\r\n        }\r\n    }\r\n\r\n    function connectNative(source, destination, outputIndex, inputIndex) {\r\n        if (!nativeConnect) return;\r\n        if (outputIndex === undefined) return nativeConnect.call(source, destination);\r\n        if (inputIndex === undefined) return nativeConnect.call(source, destination, outputIndex);\r\n        return nativeConnect.call(source, destination, outputIndex, inputIndex);\r\n    }\r\n\r\n    function disconnectNative(source, destination, outputIndex, inputIndex) {\r\n        if (!nativeDisconnect) return;\r\n        if (destination === undefined) return nativeDisconnect.call(source);\r\n        if (outputIndex === undefined) return nativeDisconnect.call(source, destination);\r\n        if (inputIndex === undefined) return nativeDisconnect.call(source, destination, outputIndex);\r\n        return nativeDisconnect.call(source, destination, outputIndex, inputIndex);\r\n    }\r\n\r\n    function makeNodeRef(node) {\r\n        // Use WeakRef when available so GC'd nodes don't keep entries alive.\r\n        // Fall back to a deref-passthrough wrapper on older engines.\r\n        return supportsWeakRef ? new WeakRef(node) : { deref: () => node };\r\n    }\r\n\r\n    function nodeFromRef(ref) {\r\n        // Both WeakRef and the fallback wrapper expose .deref()\r\n        return ref ? ref.deref() : undefined;\r\n    }\r\n\r\n    function findDestinationConnection(source, destination, outputIndex, inputIndex) {\r\n        for (const entry of destinationConnections) {\r\n            const entrySource = nodeFromRef(entry.sourceRef);\r\n            const entryDest = nodeFromRef(entry.destinationRef);\r\n            if (\r\n                entrySource === source &&\r\n                entryDest === destination &&\r\n                entry.outputIndex === outputIndex &&\r\n                entry.inputIndex === inputIndex\r\n            ) {\r\n                return entry;\r\n            }\r\n        }\r\n        return null;\r\n    }\r\n\r\n    function trackDestinationConnection(source, destination, outputIndex, inputIndex, routed) {\r\n        const existing = findDestinationConnection(source, destination, outputIndex, inputIndex);\r\n        if (existing) {\r\n            existing.routed = routed;\r\n            return existing;\r\n        }\r\n\r\n        const entry = {\r\n            sourceRef: makeNodeRef(source),\r\n            destinationRef: makeNodeRef(destination),\r\n            contextRef: makeNodeRef(source.context || destination.context),\r\n            outputIndex,\r\n            inputIndex,\r\n            routed\r\n        };\r\n        destinationConnections.add(entry);\r\n        if (state.extensionActive && state.enabled) {\r\n            notifyPageActivity();\r\n            startMaintenanceTimers();\r\n        }\r\n        return entry;\r\n    }\r\n\r\n    function removeDestinationConnection(source, destination, outputIndex, inputIndex) {\r\n        const entry = findDestinationConnection(source, destination, outputIndex, inputIndex);\r\n        if (entry) {\r\n            destinationConnections.delete(entry);\r\n            if (!hasAudioActivity()) stopPeriodicMaintenanceTimers();\r\n        }\r\n        return entry;\r\n    }\r\n\r\n    function removeDestinationConnectionsForSource(source) {\r\n        for (const entry of Array.from(destinationConnections)) {\r\n            if (nodeFromRef(entry.sourceRef) === source) destinationConnections.delete(entry);\r\n        }\r\n    }\r\n\r\n    function takeDestinationConnections(source, predicate) {\r\n        const matches = [];\r\n        for (const entry of Array.from(destinationConnections)) {\r\n            if (nodeFromRef(entry.sourceRef) !== source) continue;\r\n            if (!predicate(entry)) continue;\r\n            destinationConnections.delete(entry);\r\n            matches.push(entry);\r\n        }\r\n        return matches;\r\n    }\r\n\r\n    function disconnectTrackedRouteEntry(source, entry) {\r\n        if (!entry || !entry.routed) return false;\r\n        const graph = graphs.get(nodeFromRef(entry.contextRef));\r\n        if (!graph) return false;\r\n        try {\r\n            disconnectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\r\n            return true;\r\n        } catch (e) {\r\n            log(`tracked route disconnect failed: ${e && e.message}`);\r\n            return false;\r\n        }\r\n    }\r\n\r\n    function sweepDeadDestinationConnections() {\r\n        // Periodically remove entries whose source or destination has been GC'd.\r\n        // This prevents the Set from growing unboundedly on pages that create\r\n        // many short-lived audio nodes.\r\n        for (const entry of Array.from(destinationConnections)) {\r\n            const source = nodeFromRef(entry.sourceRef);\r\n            const dest = nodeFromRef(entry.destinationRef);\r\n            const ctx = nodeFromRef(entry.contextRef);\r\n            if (!source || !dest || !ctx) {\r\n                destinationConnections.delete(entry);\r\n                continue;\r\n            }\r\n            // Also remove if the context has closed — all its nodes are dead.\r\n            if (ctx.state === \"closed\") {\r\n                destinationConnections.delete(entry);\r\n            }\r\n        }\r\n    }\r\n\r\n    function resumeContext(context) {\r\n        if (!context || typeof context.resume !== \"function\") return Promise.resolve();\r\n        const resumeNow = async () => {\r\n            try {\r\n                if (context.state === \"suspended\") await context.resume();\r\n                // A browser/user-gesture resume can occur without a new media\r\n                // play event or graph connection. Restart sampling on resume.\r\n                syncNormalizerMeterTimer();\r\n            } catch (e) {\r\n                log(`context resume failed: ${e && e.message}`);\r\n            }\r\n        };\r\n        const pending = pendingContextSuspends.get(context);\r\n        return pending ? pending.catch(() => {}).then(resumeNow) : resumeNow();\r\n    }\r\n\r\n    function suspendContext(context, { label = \"context\" } = {}) {\r\n        if (!context || typeof context.suspend !== \"function\") return Promise.resolve();\r\n        const existing = pendingContextSuspends.get(context);\r\n        if (existing) return existing;\r\n        if (context.state !== \"running\") return Promise.resolve();\r\n\r\n        let promise;\r\n        promise = Promise.resolve()\r\n            .then(() => context.suspend())\r\n            .then(() => syncNormalizerMeterTimer())\r\n            .catch((e) => {\r\n                log(`${label} suspend failed: ${e && e.message}`);\r\n            })\r\n            .finally(() => {\r\n                if (pendingContextSuspends.get(context) === promise) pendingContextSuspends.delete(context);\r\n            });\r\n        pendingContextSuspends.set(context, promise);\r\n        return promise;\r\n    }\r\n\r\n    function readNativeMuted(element) {\r\n        try {\r\n            if (nativeMutedDescriptor && nativeMutedDescriptor.get) {\r\n                return Boolean(nativeMutedDescriptor.get.call(element));\r\n            }\r\n            return Boolean(element && element.muted);\r\n        } catch (e) {\r\n            return false;\r\n        }\r\n    }\r\n\r\n    function writeNativeMuted(element, value) {\r\n        try {\r\n            if (nativeMutedDescriptor && nativeMutedDescriptor.set) {\r\n                nativeMutedDescriptor.set.call(element, Boolean(value));\r\n            } else if (element) {\r\n                element.muted = Boolean(value);\r\n            }\r\n        } catch (e) {}\r\n    }\r\n\r\n    // Keep the protective native mute invisible to page-owned UI/state.\r\n    function getRequestedMediaMuted(element) {\r\n        if (!authorizationResolved && preflightMutedElements.has(element)) {\r\n            return Boolean(preflightDesiredMuted.get(element));\r\n        }\r\n        return readNativeMuted(element);\r\n    }\r\n\r\n    function patchPreflightMuted() {\r\n        if (!nativeMutedDescriptor || !nativeMutedDescriptor.get || !nativeMutedDescriptor.set ||\r\n            !window.HTMLMediaElement || !window.HTMLMediaElement.prototype) return;\r\n\r\n        const proto = window.HTMLMediaElement.prototype;\r\n        const current = Object.getOwnPropertyDescriptor(proto, \"muted\");\r\n        if (!current || !current.configurable || (current.set && current.set.name === \"patchedPreflightMutedSetter\")) return;\r\n\r\n        try {\r\n            Object.defineProperty(proto, \"muted\", {\r\n                configurable: true,\r\n                enumerable: nativeMutedDescriptor.enumerable,\r\n                get: function patchedPreflightMutedGetter() {\r\n                    return getRequestedMediaMuted(this);\r\n                },\r\n                set: function patchedPreflightMutedSetter(value) {\r\n                    const desired = Boolean(value);\r\n                    if (!authorizationResolved && preflightMutedElements.has(this)) {\r\n                        // Preserve the site's newest intent but keep native audio\r\n                        // muted until authorization resolves. This avoids both a\r\n                        // loud startup burst and clobbering a site's mute/unmute.\r\n                        preflightDesiredMuted.set(this, desired);\r\n                        nativeMutedDescriptor.set.call(this, true);\r\n                        return;\r\n                    }\r\n                    nativeMutedDescriptor.set.call(this, desired);\r\n                }\r\n            });\r\n        } catch (e) {}\r\n    }\r\n\r\n    function restorePreflightMutedPatch() {\r\n        if (!nativeMutedDescriptor || !window.HTMLMediaElement || !window.HTMLMediaElement.prototype) return;\r\n        try {\r\n            const proto = window.HTMLMediaElement.prototype;\r\n            const current = Object.getOwnPropertyDescriptor(proto, \"muted\");\r\n            if (current && current.set && current.set.name === \"patchedPreflightMutedSetter\") {\r\n                Object.defineProperty(proto, \"muted\", nativeMutedDescriptor);\r\n            }\r\n        } catch (e) {}\r\n    }\r\n\r\n    function preflightMuteMedia(element) {\r\n        if (authorizationResolved || !isMediaElement(element) || preflightMutedElements.has(element)) return;\r\n        try {\r\n            const originalMuted = readNativeMuted(element);\r\n            preflightOriginalMuted.set(element, originalMuted);\r\n            preflightDesiredMuted.set(element, originalMuted);\r\n            preflightMutedElements.add(element);\r\n            writeNativeMuted(element, true);\r\n        } catch (e) {}\r\n    }\r\n\r\n    function releasePreflightMediaMute() {\r\n        authorizationResolved = true;\r\n        if (preflightReleaseTimer !== null) {\r\n            clearTimeout(preflightReleaseTimer);\r\n            preflightReleaseTimer = null;\r\n        }\r\n        for (const element of Array.from(preflightMutedElements)) {\r\n            const desiredMuted = preflightDesiredMuted.has(element)\r\n                ? Boolean(preflightDesiredMuted.get(element))\r\n                : Boolean(preflightOriginalMuted.get(element));\r\n            writeNativeMuted(element, desiredMuted);\r\n            preflightMutedElements.delete(element);\r\n        }\r\n        restorePreflightMutedPatch();\r\n    }\r\n\r\n    function preflightPlaybackCapture(event) {\r\n        if (!authorizationResolved) preflightMuteMedia(event && event.target);\r\n    }\r\n\r\n    patchPreflightMuted();\r\n    document.addEventListener(\"play\", preflightPlaybackCapture, true);\r\n    document.addEventListener(\"playing\", preflightPlaybackCapture, true);\r\n    // Do not drop the protective mute on an arbitrary 250 ms timer: service\r\n    // worker/content-script startup can legitimately take longer. setState()\r\n    // releases it as soon as authorization is known; this is only a last-resort\r\n    // escape hatch if the extension handshake never arrives.\r\n    preflightReleaseTimer = setTimeout(releasePreflightMediaMute, PREFLIGHT_FAILSAFE_MS);\r\n\r\n    function isMediaPlaying(element) {\r\n        return Boolean(element && !element.paused && !element.ended);\r\n    }\r\n\r\n    function isAudibleMediaElement(element) {\r\n        if (!isMediaElement(element)) return false;\r\n        // Startup's temporary physical mute is not the site's own mute:\r\n        // preflight must not prevent attaching a safe route before unmuting.\r\n        if (getRequestedMediaMuted(element)) return false;\r\n        return getMediaState(element).baseVolume > 0;\r\n    }\r\n\r\n    // Returns true if any media element has an active (playing + audible + connected)\r\n    // route on the given context. If context is omitted, checks the mediaAudioContext.\r\n    function hasActiveMediaRoute(context) {\r\n        for (const element of mediaElements) {\r\n            const route = mediaRoutes.get(element);\r\n            if (route && route.outputConnected &&\r\n                (!context || route.context === context) &&\r\n                isMediaPlaying(element) && isAudibleMediaElement(element)) {\r\n                return true;\r\n            }\r\n        }\r\n        return false;\r\n    }\r\n\r\n    // Disconnect the output side of all media routes on the given context.\r\n    // If context is omitted, disconnects all routes.\r\n    function disconnectAllMediaRouteOutputs(context) {\r\n        for (const element of Array.from(mediaElements)) {\r\n            const route = mediaRoutes.get(element);\r\n            if (route && (!context || route.context === context)) {\r\n                disconnectMediaRouteOutput(route);\r\n            }\r\n        }\r\n    }\r\n\r\n    function suspendMediaContextIfIdle() {\r\n        // Page-created AudioContexts are owned by the site. Missing tracked\r\n        // connections does not prove they are silent; never suspend those.\r\n        if (!mediaAudioContext || mediaAudioContext.state === \"closed\") return;\r\n        if (mediaAudioContext.state !== \"running\") return;\r\n\r\n        if (hasActiveMediaRoute(mediaAudioContext)) return;\r\n\r\n        disconnectAllMediaRouteOutputs(mediaAudioContext);\r\n\r\n        // Check if any media routes remain after disconnecting idle ones.\r\n        let hasAnyRoute = false;\r\n        for (const element of mediaElements) {\r\n            if (mediaRoutes.has(element)) { hasAnyRoute = true; break; }\r\n        }\r\n\r\n        // Suspend the context to release the OS audio device handle. This is\r\n        // critical for Bluetooth devices that stay active while a running\r\n        // AudioContext holds the output stream open. Per the WebAudio spec,\r\n        // a suspended context releases the audio device in all major browsers\r\n        // (Chrome, Firefox, Safari), so suspend() is sufficient for Bluetooth\r\n        // idle without the irrecoverable state that close() creates.\r\n        //\r\n        // We deliberately do NOT close() even when no routes remain. close()\r\n        // would destroy any MediaElementSource routes still held in mediaRoutes,\r\n        // and those routes can only be created ONCE per element per context.\r\n        // If the page later reuses the same <video> element (YouTube/Twitch\r\n        // auto-next, replay after ended, etc.), close() would permanently kill\r\n        // audio for that element until the page is reloaded. suspend() preserves\r\n        // the routes so they can be rewired on resume.\r\n        //\r\n        // hasAnyRoute is preserved here as documentation; suspend() works for\r\n        // both branches (with routes -> keep routes alive but idle; without\r\n        // routes -> just release the device handle).\r\n        suspendContext(mediaAudioContext, { label: \"media context\" }).then(() => {\r\n            log(hasAnyRoute\r\n                ? \"media context suspended (idle routes kept) — device handle released\"\r\n                : \"media context suspended (no routes) — device handle released\");\r\n        });\r\n    }\r\n\r\n    // Iterate every tracked page context, pruning dead/closed entries.\r\n    // Entries are WeakRefs when available: a strong Set would pin contexts\r\n    // the page abandoned without close() (games, per-interaction contexts)\r\n    // for the tab's lifetime — each retained context counts against Chrome's\r\n    // per-tab AudioContext quota, eventually breaking the SITE's own audio.\r\n    function eachTrackedContext(fn) {\r\n        for (const entry of Array.from(contexts)) {\r\n            const ctx = (supportsWeakRef && entry instanceof WeakRef)\r\n                ? (typeof entry.deref === \"function\" ? entry.deref() : null)\r\n                : entry;\r\n            if (!ctx || ctx.state === \"closed\") {\r\n                contexts.delete(entry);\r\n                continue;\r\n            }\r\n            fn(ctx);\r\n        }\r\n    }\r\n\r\n    function addTrackedContext(context) {\r\n        contexts.add(supportsWeakRef ? new WeakRef(context) : context);\r\n    }\r\n\r\n    // Never resume page-created AudioContexts suspended by the site itself.\r\n    // Only an in-flight extension-owned suspension can be reversed here.\r\n    function resumeIfSelfSuspended(context) {\r\n        try {\r\n            if (context && pendingContextSuspends.has(context)) {\r\n                resumeContext(context);\r\n            }\r\n        } catch (e) {}\r\n    }\r\n\r\n    function disconnectMediaRouteOutput(route) {\r\n        if (!route) return;\r\n\r\n        safeDisconnect(route.gain);\r\n        safeDisconnect(route.splitter);\r\n        safeDisconnect(route.leftGain);\r\n        safeDisconnect(route.rightGain);\r\n        safeDisconnect(route.merger);\r\n        safeDisconnect(route.limiter);\r\n        safeDisconnect(route.analyser);\r\n        route.outputConnected = false;\r\n    }\r\n\r\n    function cancelMediaRouteRecovery(route) {\r\n        if (!route || !route.recoveryTimer) return;\r\n        clearTimeout(route.recoveryTimer);\r\n        route.recoveryTimer = null;\r\n    }\r\n\r\n    function releaseMediaRoute(element) {\r\n        const route = mediaRoutes.get(element);\r\n        if (!route) return;\r\n\r\n        cancelMediaRouteRecovery(route);\r\n        disconnectMediaRouteOutput(route);\r\n\r\n        // Do NOT disconnect route.source from route.inputAnalyser, and do NOT delete the\r\n        // route from mediaRoutes. The MediaElementSourceNode can only be created\r\n        // once per element per context, so we must keep the existing source node\r\n        // alive so it can be reconnected when playback resumes (e.g., after\r\n        // 'ended' the user clicks replay). disconnectMediaRouteOutput already\r\n        // disconnected gain→destination, so no audio flows while idle.\r\n        //\r\n        // The WeakMap entry is automatically collected when the element itself\r\n        // is GC'd (WeakMap keys are weak), so there is no memory leak.\r\n\r\n        try {\r\n            setNativeVolume(element, getMediaState(element).baseVolume);\r\n        } catch (e) {\r\n            log(`media release volume restore failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    // Direct MediaStreamSource capture bypasses the HTML player's volume/mute.\r\n    // Preserve the site's requested controls independently of extension gain.\r\n    function mediaSourceGain(processor) {\r\n        if (!processor || processor.sourceKind !== \"mediaStream\" || !processor.element) return 1;\r\n        const element = processor.element;\r\n        if (getRequestedMediaMuted(element)) return 0;\r\n        const base = Number(getMediaState(element).baseVolume);\r\n        return Number.isFinite(base) ? Math.max(0, Math.min(1, base)) : 1;\r\n    }\r\n\r\n    function clampUnprotectedOutput(processor) {\r\n        // The native MediaElementSource has already been captured and cannot\r\n        // be restored by reconnecting the HTML element. If a limited route\r\n        // fails, connect directly but never allow stale boost to reach it.\r\n        processor.limiterFallbackActive = true;\r\n        processor.normalizerGainDb = 0;\r\n        processor.musicLevelState = null;\r\n        processor.meterPeakDb = -Infinity;\r\n        try {\r\n            const param = processor.gain.gain;\r\n            const now = processor.context.currentTime;\r\n            const safeGain = Math.max(0, Math.min(1, effectiveGain())) * mediaSourceGain(processor);\r\n            param.cancelScheduledValues(now);\r\n            param.setValueAtTime(safeGain, now);\r\n            return true;\r\n        } catch (e) {\r\n            log(`safe output gain clamp failed: ${e && e.message}`);\r\n            // Do not connect an unprotected output if its AudioParam may\r\n            // still hold +20 dB (or a scheduled ramp back to that gain).\r\n            return false;\r\n        }\r\n    }\r\n\r\n    function clampDirectOutputGain(processor) {\r\n        // Do not expose the previous (possibly >1) auto/manual gain on the\r\n        // first audio block after a limited -> direct route transition.\r\n        // Reconnecting before the ordinary 15 ms ramp would bypass the\r\n        // compressor while that old boost is still audible.\r\n        try {\r\n            const param = processor.gain.gain;\r\n            const now = processor.context.currentTime;\r\n            const safeGain = Math.max(0, Math.min(1, effectiveGain())) * mediaSourceGain(processor);\r\n            param.cancelScheduledValues(now);\r\n            param.setValueAtTime(safeGain, now);\r\n            return true;\r\n        } catch (e) {\r\n            log(`direct output safety clamp failed: ${e && e.message}`);\r\n            // Keep the old limited route connected and retry on a future\r\n            // state sync; never open a direct path with an unknown AudioParam.\r\n            return false;\r\n        }\r\n    }\r\n\r\n    function setGainValue(graph) {\r\n        const autoGain = state.normalizerEnabled ? dbToGain(graph.normalizerGainDb || 0) : 1;\r\n        const targetGain = graph.limiterFallbackActive\r\n            ? Math.min(1, effectiveGain()) : effectiveGain() * autoGain;\r\n        try {\r\n            const now = graph.context.currentTime;\r\n            if (graph.context.state === \"running\") {\r\n                // Smooth ramp to avoid audible clicks/spikes when the user drags\r\n                // the slider rapidly. 15ms is short enough to feel responsive but\r\n                // long enough to prevent zipper noise.\r\n                graph.gain.gain.cancelScheduledValues(now);\r\n                graph.gain.gain.setValueAtTime(graph.gain.gain.value, now);\r\n                graph.gain.gain.linearRampToValueAtTime(targetGain, now + 0.015);\r\n            } else {\r\n                graph.gain.gain.value = targetGain;\r\n            }\r\n        } catch (e) {\r\n            log(`gain update failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    // Compute the current routing mode string from state. Used by wireGraph and\r\n    // wireMediaRoute to skip redundant disconnect/reconnect cycles.\r\n    function safetyLimiterRequired() {\r\n        // Keep clipping protection for manual positive boosts. At unity or\r\n        // attenuation with Normalize off, bypass the compressor entirely:\r\n        // even a nominal -1 dBFS compressor introduces processing/latency.\r\n        return state.extensionActive && state.enabled &&\r\n            (state.normalizerEnabled || (!state.muted && state.dB > 0));\r\n    }\r\n\r\n    function currentRoutingMode() {\r\n        if (!state.extensionActive || !state.enabled) return \"bypass\";\r\n        return (state.mono ? \"mono\" : \"stereo\") +\r\n            (safetyLimiterRequired() ? \"-limited\" : \"-direct\");\r\n    }\r\n\r\n    // Connect a mono down-mix chain: gain → splitter → L/R gains → merger → destination.\r\n    // Used by wireGraph (page-level contexts) and wireMediaRoute (media element routes).\r\n    function connectMonoChain(gain, splitter, leftGain, rightGain, merger, destination) {\r\n        connectNative(gain, splitter);\r\n        connectNative(splitter, leftGain, 0);\r\n        connectNative(splitter, rightGain, 1);\r\n        connectNative(leftGain, merger, 0, 0);\r\n        connectNative(rightGain, merger, 0, 0);\r\n        connectNative(leftGain, merger, 0, 1);\r\n        connectNative(rightGain, merger, 0, 1);\r\n        connectNative(merger, destination);\r\n    }\r\n\r\n    function wireGraph(graph) {\r\n        // Configure first, but do not raise the gain until the destination is\r\n        // routed through the limiter. Reversed ordering can briefly expose\r\n        // an amplified, unprotected direct path on unmute/enable.\r\n        configureLimiter(graph);\r\n        const wantMode = currentRoutingMode();\r\n        if (graph.currentMode === wantMode && !graph.limiterFallbackActive) {\r\n            setGainValue(graph);\r\n            return;\r\n        }\r\n        if (!safetyLimiterRequired() && !clampDirectOutputGain(graph)) return;\r\n\r\n        safeDisconnect(graph.gain);\r\n        safeDisconnect(graph.splitter);\r\n        safeDisconnect(graph.leftGain);\r\n        safeDisconnect(graph.rightGain);\r\n        safeDisconnect(graph.merger);\r\n        safeDisconnect(graph.limiter);\r\n        safeDisconnect(graph.analyser);\r\n\r\n        try {\r\n            const useLimiter = safetyLimiterRequired();\r\n            const output = useLimiter ? graph.limiter : graph.context.destination;\r\n            if (state.extensionActive && state.enabled && state.mono) {\r\n                connectMonoChain(graph.gain, graph.splitter, graph.leftGain, graph.rightGain, graph.merger, output);\r\n            } else {\r\n                connectNative(graph.gain, output);\r\n            }\r\n            if (useLimiter) {\r\n                configureLimiter(graph);\r\n                connectNative(graph.limiter, graph.analyser);\r\n                connectNative(graph.analyser, graph.context.destination);\r\n            }\r\n            // A failed graph rebuild must be retryable on the next state sync.\r\n            graph.currentMode = wantMode;\r\n            graph.limiterFallbackActive = false;\r\n        } catch (e) {\r\n            graph.currentMode = null;\r\n            safeDisconnect(graph.gain);\r\n            safeDisconnect(graph.splitter);\r\n            safeDisconnect(graph.leftGain);\r\n            safeDisconnect(graph.rightGain);\r\n            safeDisconnect(graph.merger);\r\n            safeDisconnect(graph.limiter);\r\n            safeDisconnect(graph.analyser);\r\n            if (clampUnprotectedOutput(graph)) {\r\n                try {\r\n                    connectNative(graph.gain, graph.context.destination);\r\n                } catch (fallbackError) {\r\n                    log(`graph fallback failed: ${fallbackError && fallbackError.message}`);\r\n                }\r\n            }\r\n            log(`graph wire failed: ${e && e.message}`);\r\n        }\r\n        setGainValue(graph);\r\n    }\r\n\r\n    function ensureGraph(context) {\r\n        if (!context || isOfflineContext(context)) return null;\r\n        if (graphs.has(context)) return graphs.get(context);\r\n\r\n        try {\r\n            const gain = markNode(context.createGain());\r\n            // Measure source RMS before the slider and automatic gain.\r\n            const inputAnalyser = markNode(context.createAnalyser());\r\n            const splitter = markNode(context.createChannelSplitter(2));\r\n            const leftGain = markNode(context.createGain());\r\n            const rightGain = markNode(context.createGain());\r\n            const merger = markNode(context.createChannelMerger(2));\r\n            const limiter = markNode(context.createDynamicsCompressor());\r\n            const analyser = markNode(context.createAnalyser());\r\n\r\n            gain.channelInterpretation = \"speakers\";\r\n            leftGain.gain.value = 0.5;\r\n            rightGain.gain.value = 0.5;\r\n            analyser.fftSize = 1024;\r\n            analyser.smoothingTimeConstant = 0.35;\r\n            // 8192 frames span ~171ms at 48kHz, overlapping adjacent\r\n            // 100ms AGC samples rather than leaving ~15ms peak blind spots.\r\n            inputAnalyser.fftSize = 8192;\r\n            inputAnalyser.smoothingTimeConstant = 0.35;\r\n\r\n            const graph = {\r\n                context, gain, inputAnalyser, splitter, leftGain, rightGain, merger, limiter, analyser,\r\n                currentMode: null,\r\n                limiterFallbackActive: false,\r\n                normalizerGainDb: 0,\r\n                meterPeakDb: -Infinity,\r\n                meterBuffer: new Float32Array(analyser.fftSize),\r\n                inputBuffer: new Float32Array(inputAnalyser.fftSize)\r\n            };\r\n            connectNative(inputAnalyser, gain);\r\n            graphs.set(context, graph);\r\n            addTrackedContext(context);\r\n            wireGraph(graph);\r\n            return graph;\r\n        } catch (e) {\r\n            log(`graph create failed: ${e && e.message}`);\r\n            return null;\r\n        }\r\n    }\r\n\r\n    function applyStateToGraphs() {\r\n        eachTrackedContext((context) => {\r\n            const graph = graphs.get(context);\r\n            if (graph) wireGraph(graph);\r\n        });\r\n    }\r\n\r\n    function getMediaContext() {\r\n        if (mediaAudioContext && mediaAudioContext.state !== \"closed\") return mediaAudioContext;\r\n\r\n        const AudioContextConstructor = getAudioContextConstructor();\r\n        if (!AudioContextConstructor) return null;\r\n\r\n        try {\r\n            mediaAudioContext = new AudioContextConstructor();\r\n            return mediaAudioContext;\r\n        } catch (e) {\r\n            log(`media context create failed: ${e && e.message}`);\r\n            return null;\r\n        }\r\n    }\r\n\r\n    function getMediaSourceUrl(element) {\r\n        const directSrc = element.currentSrc || element.src;\r\n        if (directSrc) return directSrc;\r\n\r\n        try {\r\n            const source = element.querySelector && element.querySelector(\"source[src]\");\r\n            return source ? source.src : \"\";\r\n        } catch (e) {\r\n            return \"\";\r\n        }\r\n    }\r\n\r\n    function isLikelyCrossOriginMedia(element) {\r\n        // Dangerous debug override: attempt WebAudio capture even when the\r\n        // media URL is cross-origin. Browsers may output silence for tainted\r\n        // media; this exists only for troubleshooting/compatibility testing.\r\n        if (state.forceCorsCapture) return false;\r\n\r\n        const src = getMediaSourceUrl(element);\r\n        if (!src || element.crossOrigin) return false;\r\n\r\n        try {\r\n            const url = new URL(src, document.baseURI);\r\n            if (url.protocol.indexOf(\"http\") !== 0) return false;\r\n            // In inherited-origin about:blank frames, location.origin\r\n            // serializes as \"null\" while the document's effective origin is\r\n            // the creator's. Prefer document.origin (the effective origin);\r\n            // an actually-opaque origin (data:, sandboxed without\r\n            // allow-same-origin) is \"unknown\" rather than cross-origin, so\r\n            // same-origin media inside such frames is not falsely limited.\r\n            const pageOrigin = (typeof globalThis.origin === \"string\" && globalThis.origin) || window.location.origin;\r\n            if (!pageOrigin || pageOrigin === \"null\") return false;\r\n            return url.origin !== pageOrigin;\r\n        } catch (e) {\r\n            return false;\r\n        }\r\n    }\r\n\r\n    // Sticky per-element DRM flag. Written to a data-* attribute so the\r\n    // ISOLATED-world content script (which shares DOM attributes but not JS\r\n    // state) sees it too, for both its routing decisions and its boost-limit\r\n    // verdict.\r\n    function markElementRestricted(element) {\r\n        try {\r\n            if (element && element.dataset) {\r\n                element.dataset.vcRestrictedMedia = \"true\";\r\n                const source = getMediaSourceUrl(element);\r\n                if (source) element.dataset.vcRestrictedMediaSource = source;\r\n            }\r\n        } catch (e) {}\r\n        // The aggregate page restriction may have just appeared (this element\r\n        // is now DRM-restricted even if it is detached or in shadow DOM).\r\n        updatePageMediaRestriction();\r\n    }\r\n\r\n    function pageUsesEme() {\r\n        try {\r\n            return document.documentElement.dataset.vcPageUsesEme === \"true\";\r\n        } catch (e) {\r\n            return false;\r\n        }\r\n    }\r\n\r\n    // Engine-aware EME policy (v6.12). Chromium-family browsers (Chrome, Edge,\r\n    // Brave, Opera, Vivaldi) silence MediaElementAudioSourceNode output for\r\n    // encrypted/protected content: createMediaElementSource() detaches the\r\n    // element's native output and feeds the graph zeros, permanently muting\r\n    // the stream. Gecko (Firefox) is different — it explicitly SUPPORTS\r\n    // capturing EME media audio through WebAudio (Mozilla bug 1331763, shipped\r\n    // in Firefox 55: \"creating a MediaElementSource on a media element should\r\n    // always succeed (no matter it's restricted content or not)\" — Mozilla\r\n    // blocks only video capture via captureStream, never audio). Verified by\r\n    // reverse-engineering a competitor booster that boosts Netflix/Widevine on\r\n    // Firefox with a plain createMediaElementSource + GainNode chain.\r\n    // So on Gecko, DRM signals do NOT block routing and do NOT clamp the boost\r\n    // limit. Cross-origin taint, by contrast, silences routed audio in EVERY\r\n    // engine (spec-mandated) and stays enforced everywhere.\r\n    //\r\n    // Detection: navigator.userAgentData exists only in Chromium-family\r\n    // browsers; a UA containing \"Firefox/\" identifies Gecko. Anything else\r\n    // (Safari/WebKit, unknown, privacy-hardened UA stripping) keeps the\r\n    // conservative guard — the default is always \"refuse to route DRM\".\r\n    function isGeckoRuntime() {\r\n        try {\r\n            const ua = (typeof navigator !== \"undefined\" && navigator.userAgent) || \"\";\r\n            // Firefox-first: a UA that says Firefox proves Gecko even if a\r\n            // future Firefox release grows a userAgentData shim (which the\r\n            // old check would have misread as proof of Chromium).\r\n            if (ua.indexOf(\"Firefox/\") !== -1) return true;\r\n            if (typeof navigator !== \"undefined\" && navigator.userAgentData) return false;\r\n            return false;\r\n        } catch (e) {\r\n            return false;\r\n        }\r\n    }\r\n    const EME_AUDIO_SILENCED_WHEN_ROUTED = !isGeckoRuntime();\r\n\r\n    // Per-element DRM evidence (sticky): `encrypted` fired, or MediaKeys were\r\n    // attached. Shared with the ISOLATED world (dataset flags +\r\n    // element.mediaKeys).\r\n    function elementDrmEvidence(element) {\r\n        if (!element) return false;\r\n        try {\r\n            const keys = element.mediaKeys || element.webkitKeys;\r\n            if (element.dataset && element.dataset.vcRestrictedMedia === \"true\") {\r\n                const previous = element.dataset.vcRestrictedMediaSource;\r\n                const current = getMediaSourceUrl(element);\r\n                if (previous && current && previous !== current && !keys) {\r\n                    delete element.dataset.vcRestrictedMedia;\r\n                    delete element.dataset.vcRestrictedMediaSource;\r\n                } else {\r\n                    return true;\r\n                }\r\n            }\r\n            if (keys) return true;\r\n        } catch (e) {\r\n            // An uninspectable DRM state is not proof of a clear stream.\r\n            return true;\r\n        }\r\n        return false;\r\n    }\r\n\r\n    // Gecko keys-attached marker: Gecko's setMediaKeys() throws\r\n    // NotSupportedError when the element is already audio-captured\r\n    // (MozAudioCaptured), so EME elements become routable only AFTER keys\r\n    // attach. The setMediaKeys patch below writes vcEmeKeysAttached on\r\n    // native success.\r\n    function updateEmeKeysAttachedMarker(element, mediaKeys) {\r\n        if (!element || !element.dataset) return;\r\n        if (mediaKeys) element.dataset.vcEmeKeysAttached = \"true\";\r\n        else delete element.dataset.vcEmeKeysAttached;\r\n    }\r\n\r\n    function elementEmeKeysAttached(element) {\r\n        if (!element) return false;\r\n        try {\r\n            if (element.mediaKeys) return true;\r\n            if (element.dataset && element.dataset.vcEmeKeysAttached === \"true\") return true;\r\n        } catch (e) {\r\n            return false;\r\n        }\r\n        return false;\r\n    }\r\n\r\n    // Pending EME suspect: the page was granted EME access (probe) and the\r\n    // element has a blob: (MSE) source without per-element DRM evidence.\r\n    // Routing is refused while the element is under suspicion; if no\r\n    // evidence lands, the element is clear media and may be routed (Plex\r\n    // probes DRM at startup while playing clear direct-play content —\r\n    // issue #70).\r\n    //\r\n    // v6.14: suspicion is no longer cleared by a blind 3-second timer (v6.13\r\n    // — 3s of un-boosted playback on every probed-but-clear page). It is\r\n    // cleared by DECRYPTION PROOF: the element's currentTime actually\r\n    // advancing. EME content cannot decode a single frame without MediaKeys\r\n    // attached to that element, and every key-attachment path is visible to\r\n    // us (patched setMediaKeys/webkitSetMediaKeys — MAIN-world patches\r\n    // installed at document_start, before any page script runs; the\r\n    // element.mediaKeys / webkitKeys properties; the 'encrypted' init-data\r\n    // event). Therefore:\r\n    //   * progress + zero evidence  ⇒  clear media  ⇒  safe to route\r\n    //   * no progress (currentTime frozen while \"playing\" — playback blocked\r\n    //     waiting on a license) ⇒ keep refusing; the evidence race cannot\r\n    //     be lost because encrypted content cannot produce progress.\r\n    // Progress is observed at timeupdate cadence (spec: 15-250ms, ~4Hz in\r\n    // Chromium) via the per-element timeupdate listener, plus the 1s sweep\r\n    // as a backup, so clear MSE content routes within a couple hundred\r\n    // milliseconds of actually playing. When the page constructs MediaKeys\r\n    // (setMediaKeys imminent), earned proof is RESET (see the createMediaKeys\r\n    // patch) — routing then waits for post-restart progress or the evidence\r\n    // itself.\r\n    const EME_PENDING_MIN_PROGRESS_S = 0.01; // epsilon: supports playbackRate >= 0.04\r\n\r\n    function isPendingEmeSuspect(element) {\r\n        // Probe-level gate (v6.9 semantics): a page that was GRANTED key\r\n        // system access may attach keys to this blob: element at any moment.\r\n        // Refuse routing until decryption proof or DRM evidence arrives\r\n        // (Plex plays clear direct-play MSE on pages that probe DRM at\r\n        // startup).\r\n        if (!pageUsesEme()) return false;\r\n        const src = getMediaSourceUrl(element);\r\n        return Boolean(src) && src.indexOf(\"blob:\") === 0;\r\n    }\r\n\r\n    function resetEmePending(element) {\r\n        const entry = mediaState.get(element);\r\n        if (!entry) return;\r\n        entry.emePendingProgress = false;\r\n        entry.emePendingLastTime = undefined;\r\n    }\r\n\r\n    function emePendingCleared(element) {\r\n        // Decryption-proof gate. Observes currentTime on every evaluation\r\n        // (each evaluation also refreshes the baseline, so scripted seeks —\r\n        // a page setting currentTime — are recorded as baseline moves, not\r\n        // progress; genuine decode progress is a positive delta while not\r\n        // seeking).\r\n        const entry = getMediaState(element);\r\n        if (entry.emePendingProgress) return true;\r\n        let now = 0;\r\n        let seeking = false;\r\n        try {\r\n            now = Number(element.currentTime);\r\n            if (typeof element.seeking === \"boolean\") seeking = element.seeking;\r\n        } catch (e) {\r\n            return false;\r\n        }\r\n        if (!Number.isFinite(now)) return false;\r\n        const last = entry.emePendingLastTime;\r\n        entry.emePendingLastTime = now;\r\n        if (last !== undefined && !seeking && now > last + EME_PENDING_MIN_PROGRESS_S) {\r\n            entry.emePendingProgress = true;\r\n            log(`EME pending cleared by playback progress (clear media): ${getMediaSourceUrl(element)}`);\r\n            return true;\r\n        }\r\n        return false;\r\n    }\r\n\r\n    // DRM pipelines always use MSE, and MSE playback surfaces as a blob: URL.\r\n    // EME init data (encrypted event) and setMediaKeys can land AFTER playback\r\n    // starts when license setup is slow, so while a page is known to use EME we\r\n    // conservatively treat blob-sourced media as protected too. This closes the\r\n    // window where an element gets routed through WebAudio a few ms before its\r\n    // DRM flags appear — a one-way trip to permanent silence (on engines that\r\n    // silence protected audio; see EME_AUDIO_SILENCED_WHEN_ROUTED).\r\n    function isLikelyDrmMedia(element) {\r\n        // Debug override: deliberately bypass every DRM/EME routing guard and\r\n        // attempt MediaElementAudioSource capture even when it may break the\r\n        // site's protected-media pipeline. Cross-origin checks remain separate.\r\n        if (state.forceDrmCapture) return false;\r\n\r\n        // ROUTING gate. Returns true when the element must NOT be captured\r\n        // into WebAudio right now:\r\n        //  * Chromium (EME_AUDIO_SILENCED_WHEN_ROUTED): any per-element DRM\r\n        //    evidence, plus pending EME suspects (probe granted + blob: MSE\r\n        //    source) until decryption proof or evidence arrives.\r\n        //  * Gecko: EME audio IS routable (bug 1331763), but only once keys\r\n        //    are attached — capturing first makes the site's setMediaKeys()\r\n        //    throw NotSupportedError and breaks playback. Evidence without\r\n        //    keys, and pending suspects without proof, still refuse routing.\r\n        // Probe-only pages (Plex) never restrict the verdict: probing must\r\n        // not produce a false \"restricted\" note or a permanent routing\r\n        // refusal for clear MSE content (issue #70).\r\n        if (!element) return false;\r\n        if (EME_AUDIO_SILENCED_WHEN_ROUTED) {\r\n            if (elementDrmEvidence(element)) return true;\r\n            if (!isPendingEmeSuspect(element)) return false;\r\n            return !emePendingCleared(element);\r\n        }\r\n        if (elementEmeKeysAttached(element)) return false;\r\n        if (elementDrmEvidence(element)) return true;\r\n        if (!isPendingEmeSuspect(element)) return false;\r\n        return !emePendingCleared(element);\r\n    }\r\n\r\n    // Aggregate, DOM-visible summary of every tracked media element's boost\r\n    // limitation (DRM-restricted or cross-origin). The ISOLATED-world content\r\n    // script derives its popup verdict from document.querySelectorAll, which\r\n    // can only see elements attached to this document's light DOM — it is\r\n    // blind to the detached players many sites use (treblo.com and suno.com\r\n    // create <audio> via createElement/new Audio and never append it) and to\r\n    // elements hidden inside shadow DOM. This hook tracks ALL of those\r\n    // (claimed at creation/first play/first volume write), so publishing the\r\n    // aggregate on the documentElement lets the content script's boost-limit\r\n    // verdict include them.\r\n    let lastPublishedPageRestriction = null;\r\n    let pendingRelaxation = null; // { restriction, since } — surviving the hysteresis window\r\n    const RESTRICTION_RELAX_DELAY_MS = 500;\r\n\r\n    function restrictionSeverity(value) {\r\n        return value === \"restricted\" ? 2 : (value === \"cross-origin\" ? 1 : 0);\r\n    }\r\n\r\n    function publishPageMediaRestriction(restriction) {\r\n        lastPublishedPageRestriction = restriction;\r\n        try {\r\n            const ds = document.documentElement.dataset;\r\n            if (restriction) ds.vcPageMediaRestriction = restriction;\r\n            else delete ds.vcPageMediaRestriction;\r\n            log(`page media restriction: ${restriction || \"none\"}`);\r\n        } catch (e) {\r\n            log(`page media restriction publish failed: ${e && e.message}`);\r\n        }\r\n        // Tell the content script immediately: its boost-limit verdict caches\r\n        // for a second, and without this nudge a freshly-restricted page (DRM\r\n        // handshake completing, cross-origin src appearing) would keep serving\r\n        // the stale unrestricted verdict until the cache expires.\r\n        postToContentScript(\"pageRestrictionChanged\", { restriction });\r\n    }\r\n\r\n    function updatePageMediaRestriction() {\r\n        let restriction = \"\";\r\n        for (const element of mediaElements) {\r\n            // A paused/ended DRM player must not cap a separate clear player;\r\n            // routing guards remain active when playback begins.\r\n            if (!isMediaPlaying(element)) continue;\r\n            // VERDICT (the popup note + slider clamp) requires per-element\r\n            // DRM evidence on engines that silence routed EME audio. The\r\n            // pending window and page-level probes gate ROUTING only (see\r\n            // isLikelyDrmMedia) — a probed-but-clear page (Plex) must not\r\n            // show a restriction note (issue #70). On Gecko, DRM audio is\r\n            // routable (bug 1331763), so the verdict never restricts.\r\n            if (!state.forceDrmCapture && EME_AUDIO_SILENCED_WHEN_ROUTED && elementDrmEvidence(element)) {\r\n                restriction = \"restricted\";\r\n                break; // most severe; no need to keep scanning\r\n            }\r\n            if (!restriction && isLikelyCrossOriginMedia(element)) {\r\n                restriction = \"cross-origin\";\r\n            }\r\n        }\r\n\r\n        if (restriction === lastPublishedPageRestriction) {\r\n            // Nothing new to say; a pending relaxation that matches the\r\n            // published value is stale (transient during a src swap).\r\n            pendingRelaxation = null;\r\n            return;\r\n        }\r\n\r\n        if (lastPublishedPageRestriction === null) {\r\n            // First computation on this page — publish immediately.\r\n            pendingRelaxation = null;\r\n            publishPageMediaRestriction(restriction);\r\n            return;\r\n        }\r\n\r\n        if (restrictionSeverity(restriction) > restrictionSeverity(lastPublishedPageRestriction)) {\r\n            // Tightening (a restriction appeared or got more severe): publish\r\n            // at once — the popup must clamp its slider range BEFORE the user\r\n            // can drag into a region that cannot actually be boosted.\r\n            pendingRelaxation = null;\r\n            publishPageMediaRestriction(restriction);\r\n            return;\r\n        }\r\n\r\n        // Relaxation (\"\" while a new src loads after a track change, or\r\n        // \"cross-origin\" after \"restricted\"): src swaps make the aggregate\r\n        // transiently compute a LOWER value while the next source resolves.\r\n        // Publishing that instantly would flash the boost-limit note off and\r\n        // back on (the same visible symptom as the v6.8 cross-frame race).\r\n        // Require the relaxed value to stay stable for the hysteresis window;\r\n        // the 1s recompute interval will publish it on a later tick.\r\n        if (!pendingRelaxation || pendingRelaxation.restriction !== restriction) {\r\n            pendingRelaxation = { restriction, since: Date.now() };\r\n        } else if (Date.now() - pendingRelaxation.since >= RESTRICTION_RELAX_DELAY_MS) {\r\n            publishPageMediaRestriction(restriction);\r\n            pendingRelaxation = null;\r\n        }\r\n    }\r\n\r\n    function patchEmeApi() {\r\n        // EME awareness. On engines that silence protected audio in WebAudio\r\n        // (Chromium-family — see EME_AUDIO_SILENCED_WHEN_ROUTED),\r\n        // createMediaElementSource() on a DRM element detaches the native\r\n        // output and feeds the graph zeros, permanently muting the stream\r\n        // (there is no way back). To prevent it, we watch the EME entry\r\n        // points and flag protected elements/pages BEFORE any routing decision\r\n        // is made:\r\n        //   * setMediaKeys(keys) marks that element restricted (sticky).\r\n        //   * requestMediaKeySystemAccess() resolving marks the page as EME-using\r\n        //     (feeds isLikelyDrmMedia's conservative blob: heuristic).\r\n        // On Gecko (Firefox) the flags are still recorded for reporting, but\r\n        // they no longer gate routing or the verdict: Firefox routes EME audio\r\n        // through WebAudio audibly (bug 1331763), so DRM media is boostable\r\n        // there. The gates consult EME_AUDIO_SILENCED_WHEN_ROUTED.\r\n        if (window.HTMLMediaElement && window.HTMLMediaElement.prototype &&\r\n            !window.HTMLMediaElement.prototype.__volumeControlSetMediaKeysPatched) {\r\n            const proto = window.HTMLMediaElement.prototype;\r\n            try {\r\n                if (typeof nativeSetMediaKeys === \"function\") {\r\n                    proto.setMediaKeys = function patchedSetMediaKeys(mediaKeys) {\r\n                        if (mediaKeys) {\r\n                            if (EME_AUDIO_SILENCED_WHEN_ROUTED) {\r\n                                markElementRestricted(this);\r\n                                log(\"setMediaKeys: element marked DRM-restricted (WebAudio routing blocked)\");\r\n                            } else {\r\n                                log(\"setMediaKeys: EME keys attaching (Gecko: routable once attached)\");\r\n                            }\r\n                        }\r\n                        const setResult = nativeSetMediaKeys.apply(this, arguments);\r\n                        if (!EME_AUDIO_SILENCED_WHEN_ROUTED) {\r\n                            // Gecko: route only AFTER keys attach —\r\n                            // setMediaKeys throws NotSupportedError on an\r\n                            // already-audio-captured element. Keep the marker\r\n                            // synchronized with native success, including\r\n                            // setMediaKeys(null), so a reused element cannot\r\n                            // retain stale \"keys attached\" evidence.\r\n                            const el = this;\r\n                            Promise.resolve(setResult).then(() => {\r\n                                try {\r\n                                    updateEmeKeysAttachedMarker(el, mediaKeys);\r\n                                } catch (e) {}\r\n                                updatePageMediaRestriction();\r\n                                applyMediaElementState(el);\r\n                            }, () => {});\r\n                        }\r\n                        return setResult;\r\n                    };\r\n                }\r\n                if (typeof nativeWebkitSetMediaKeys === \"function\") {\r\n                    proto.webkitSetMediaKeys = function patchedWebkitSetMediaKeys(mediaKeys) {\r\n                        if (mediaKeys) markElementRestricted(this);\r\n                        return nativeWebkitSetMediaKeys.apply(this, arguments);\r\n                    };\r\n                }\r\n                Object.defineProperty(proto, \"__volumeControlSetMediaKeysPatched\", {\r\n                    value: true,\r\n                    configurable: true,\r\n                    enumerable: false\r\n                });\r\n            } catch (e) {\r\n                log(`setMediaKeys patch failed: ${e && e.message}`);\r\n            }\r\n        }\r\n\r\n        if (window.Navigator && window.Navigator.prototype &&\r\n            typeof window.Navigator.prototype.requestMediaKeySystemAccess === \"function\" &&\r\n            !window.Navigator.prototype.__volumeControlRmksaPatched) {\r\n            try {\r\n                window.Navigator.prototype.requestMediaKeySystemAccess = function patchedRequestMediaKeySystemAccess() {\r\n                    const result = nativeRequestMediaKeySystemAccess.apply(this, arguments);\r\n                    // Only flag the page when a CDM is actually GRANTED. Players\r\n                    // that merely probe support and fall back to clear media\r\n                    // reject here and must not trip the conservative gate.\r\n                    try {\r\n                        Promise.resolve(result).then(() => {\r\n                            try {\r\n                                document.documentElement.dataset.vcPageUsesEme = \"true\";\r\n                            } catch (e) {}\r\n                            log(\"EME key system access granted — page flagged as using DRM\");\r\n                            // The EME+blob heuristic in isLikelyDrmMedia may\r\n                            // now classify tracked elements as protected.\r\n                            updatePageMediaRestriction();\r\n                        }, () => {});\r\n                    } catch (e) {}\r\n                    return result;\r\n                };\r\n                Object.defineProperty(window.Navigator.prototype, \"__volumeControlRmksaPatched\", {\r\n                    value: true,\r\n                    configurable: true,\r\n                    enumerable: false\r\n                });\r\n            } catch (e) {\r\n                log(`requestMediaKeySystemAccess patch failed: ${e && e.message}`);\r\n            }\r\n        }\r\n\r\n        // v6.13: two-level EME page detection. requestMediaKeySystemAccess\r\n        // resolving (above) only proves the page PROBED DRM support —\r\n        // app.plex.tv probes all three key systems at startup while playing\r\n        // clear direct-play content. The blob:-heuristic pending gate\r\n        // OPENS on that probe (requestMediaKeySystemAccess granted);\r\n        // actually constructing MediaKeys is the strong signal that\r\n        // setMediaKeys is imminent, so it RESETS any earned decryption\r\n        // proof (v6.14; v6.13 restarted the grace clock): clear media\r\n        // re-proves within one timeupdate (~250ms) if the element keeps\r\n        // progressing, while a would-be-DRM element stalls until the\r\n        // evidence lands.\r\n        if (window.MediaKeySystemAccess && window.MediaKeySystemAccess.prototype &&\r\n            typeof window.MediaKeySystemAccess.prototype.createMediaKeys === \"function\" &&\r\n            !window.MediaKeySystemAccess.prototype.__volumeControlCmkPatched) {\r\n            try {\r\n                window.MediaKeySystemAccess.prototype.createMediaKeys = function patchedCreateMediaKeys() {\r\n                    const result = nativeCreateMediaKeys.apply(this, arguments);\r\n                    try {\r\n                        document.documentElement.dataset.vcPageEmeActive = \"true\";\r\n                        log(\"MediaKeys created — page flagged as EME-active\");\r\n                        // The page is about to attach keys: reset the earned\r\n                        // progress proof for every tracked element so the\r\n                        // pending gate re-verifies after this point (fresh\r\n                        // timeupdate progress, or the imminent evidence).\r\n                        // Also bump a document-level sequence counter so the\r\n                        // ISOLATED-world content script invalidates its own\r\n                        // mirror of the proof (dataset is shared DOM).\r\n                        try {\r\n                            const ds = document.documentElement.dataset;\r\n                            ds.vcEmeResetSeq = String((Number(ds.vcEmeResetSeq) || 0) + 1);\r\n                        } catch (e) {}\r\n                        for (const element of Array.from(mediaElements)) {\r\n                            resetEmePending(element);\r\n                        }\r\n                        updatePageMediaRestriction();\r\n                        applyStateToMediaElements();\r\n                    } catch (e) {}\r\n                    return result;\r\n                };\r\n                Object.defineProperty(window.MediaKeySystemAccess.prototype, \"__volumeControlCmkPatched\", {\r\n                    value: true,\r\n                    configurable: true,\r\n                    enumerable: false\r\n                });\r\n            } catch (e) {\r\n                log(`createMediaKeys patch failed: ${e && e.message}`);\r\n            }\r\n        }\r\n    }\r\n\r\n    function createMediaRouteSource(context, element) {\r\n        // DRM-protected media must NEVER be routed through WebAudio on engines\r\n        // that silence protected audio (Chromium-family): the browser outputs\r\n        // silence for protected content in the graph while the element's native\r\n        // output stays detached — permanently muting the stream. On Gecko\r\n        // (Firefox), EME audio flows through the graph (bug 1331763), so\r\n        // isLikelyDrmMedia() returns false there and DRM media routes normally.\r\n        // Cross-origin taint, in every engine, still falls back to native\r\n        // volume scaling (spec-mandated silence when routed).\r\n        if (isLikelyDrmMedia(element)) {\r\n            log(`skipping MediaElementAudioSource for DRM-restricted media: ${getMediaSourceUrl(element)}`);\r\n            return null;\r\n        }\r\n\r\n        // captureStream() adds a delayed parallel copy, so blocked media falls back to native volume.\r\n        if (isLikelyCrossOriginMedia(element)) {\r\n            log(`skipping MediaElementAudioSource for cross-origin media: ${getMediaSourceUrl(element)}`);\r\n            return null;\r\n        }\r\n\r\n        try {\r\n            return {\r\n                source: markNode(context.createMediaElementSource(element)),\r\n                kind: \"mediaElement\",\r\n                muteNative: false,\r\n                stream: null\r\n            };\r\n        } catch (e) {\r\n            log(`createMediaElementSource failed: ${e && e.message}`);\r\n\r\n            // WebRTC call audio is commonly exposed through media.srcObject.\r\n            // Some engines/pages reject MediaElementAudioSourceNode for that\r\n            // element. If this was NOT the \"element already has a source node\"\r\n            // case, capture the MediaStream directly and silence the native\r\n            // element while our graph is connected so the call is not doubled.\r\n            const stream = getAudioMediaStream(element);\r\n            const alreadyOwned = e && (e.name === \"InvalidStateError\" || /already.*MediaElement/i.test(String(e.message || \"\")));\r\n            if (stream && !alreadyOwned && typeof context.createMediaStreamSource === \"function\") {\r\n                try {\r\n                    return {\r\n                        source: markNode(context.createMediaStreamSource(stream)),\r\n                        kind: \"mediaStream\",\r\n                        muteNative: true,\r\n                        stream\r\n                    };\r\n                } catch (streamError) {\r\n                    log(`createMediaStreamSource failed: ${streamError && streamError.message}`);\r\n                }\r\n            }\r\n        }\r\n\r\n        return null;\r\n    }\r\n\r\n    function readMediaSrcObject(element) {\r\n        try {\r\n            if (nativeSrcObjectDescriptor && nativeSrcObjectDescriptor.get) {\r\n                return nativeSrcObjectDescriptor.get.call(element);\r\n            }\r\n            return element && element.srcObject;\r\n        } catch (e) {\r\n            return null;\r\n        }\r\n    }\r\n\r\n    function isMediaStreamLike(value) {\r\n        return Boolean(value && typeof value.getTracks === \"function\" && typeof value.getAudioTracks === \"function\");\r\n    }\r\n\r\n    function getAudioMediaStream(element) {\r\n        const stream = readMediaSrcObject(element);\r\n        if (!isMediaStreamLike(stream)) return null;\r\n        try {\r\n            return stream.getAudioTracks().length ? stream : null;\r\n        } catch (e) {\r\n            return null;\r\n        }\r\n    }\r\n\r\n    function readNativeVolume(element) {\r\n        try {\r\n            if (nativeVolumeDescriptor && nativeVolumeDescriptor.get) {\r\n                return nativeVolumeDescriptor.get.call(element);\r\n            }\r\n        } catch (e) {\r\n            log(`native volume read failed: ${e && e.message}`);\r\n        }\r\n        return 1;\r\n    }\r\n\r\n    function setNativeVolume(element, value) {\r\n        const entry = getMediaState(element);\r\n        // An unchanged write can fire redundant player events and occasionally\r\n        // cause third-party volume managers to fight the extension.\r\n        entry.lastNativeVolume = value; // last extension-owned native write\r\n        if (Math.abs(readNativeVolume(element) - value) <= 0.000001) return;\r\n        entry.applyingVolume = true;\r\n        try {\r\n            if (nativeVolumeDescriptor && nativeVolumeDescriptor.set) {\r\n                nativeVolumeDescriptor.set.call(element, value);\r\n            }\r\n        } catch (e) {\r\n            log(`native volume set failed: ${e && e.message}`);\r\n        } finally {\r\n            entry.applyingVolume = false;\r\n        }\r\n    }\r\n\r\n    // Browser-provided video controls and isolated-world scripts can change the\r\n    // underlying native volume WITHOUT going through patchedVolumeSetter.\r\n    // Treat that real change as the player's chosen base instead of snapping\r\n    // the slider back to an outdated extension-stored base on volumechange.\r\n    function adoptNativePlayerVolume(element, entry) {\r\n        const actual = readNativeVolume(element);\r\n        if (!Number.isFinite(actual) || actual < 0 || actual > 1) return false;\r\n        if (Number.isFinite(entry.lastNativeVolume) &&\r\n            Math.abs(actual - entry.lastNativeVolume) <= 0.000001) return false;\r\n        entry.baseVolume = actual;\r\n        return true;\r\n    }\r\n\r\n    function getMediaState(element) {\r\n        let entry = mediaState.get(element);\r\n        if (!entry) {\r\n            entry = {\r\n                baseVolume: readNativeVolume(element),\r\n                applyingVolume: false,\r\n                lastObservedNativeMuted: readNativeMuted(element),\r\n                listenersInstalled: false,\r\n                listenerCleanup: null,\r\n                streamBacked: isMediaStreamLike(readMediaSrcObject(element)),\r\n                streamCleanup: null\r\n            };\r\n            mediaState.set(element, entry);\r\n        }\r\n        return entry;\r\n    }\r\n\r\n    function mediaNeedsAudioRoute() {\r\n        if (!state.extensionActive || !state.enabled) return false;\r\n        if (state.debugRouteMode === \"native\") return false;\r\n        if (state.debugRouteMode === \"webaudio\") return true;\r\n        return state.muted || state.mono || state.normalizerEnabled || getGainValue(state.dB) > 1;\r\n    }\r\n\r\n    function pageAudioNeedsRoute() {\r\n        return state.extensionActive && state.enabled && (state.muted || state.mono || state.normalizerEnabled || Number(state.dB) !== 0);\r\n    }\r\n\r\n    function routeRecordedDestinationConnections() {\r\n        if (!pageAudioNeedsRoute()) return;\r\n\r\n        for (const entry of Array.from(destinationConnections)) {\r\n            if (entry.routed) continue;\r\n            const source = nodeFromRef(entry.sourceRef);\r\n            const dest = nodeFromRef(entry.destinationRef);\r\n            if (!source || !dest) {\r\n                destinationConnections.delete(entry);\r\n                continue;\r\n            }\r\n\r\n            const entryContext = nodeFromRef(entry.contextRef);\r\n            // Re-routing implies audio should flow; revive a context we\r\n            // idled out or these sources would play into silence.\r\n            resumeIfSelfSuspended(entryContext);\r\n\r\n            const graph = ensureGraph(entryContext);\r\n            if (!graph) continue;\r\n\r\n            try {\r\n                disconnectNative(source, dest, entry.outputIndex, entry.inputIndex);\r\n            } catch (e) {\r\n                log(`native destination disconnect failed: ${e && e.message}`);\r\n                continue;\r\n            }\r\n\r\n            try {\r\n                connectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\r\n                entry.routed = true;\r\n            } catch (e) {\r\n                log(`recorded destination route failed: ${e && e.message}`);\r\n                try {\r\n                    connectNative(source, dest, entry.outputIndex, entry.inputIndex);\r\n                    entry.routed = false;\r\n                } catch (rollbackError) {\r\n                    log(`recorded destination rollback failed: ${rollbackError && rollbackError.message}`);\r\n                }\r\n            }\r\n        }\r\n    }\r\n\r\n    function unrouteDestinationConnections() {\r\n        // When volume is at 0 dB with mono off, restore original source→destination\r\n        // connections and remove the extension's gain node from the audio path.\r\n        // This lets page-level AudioContexts go fully idle (no running gain node)\r\n        // and prevents the extension from holding Bluetooth devices active.\r\n        if (pageAudioNeedsRoute()) return;\r\n\r\n        for (const entry of Array.from(destinationConnections)) {\r\n            if (!entry.routed) continue;\r\n            const source = nodeFromRef(entry.sourceRef);\r\n            const dest = nodeFromRef(entry.destinationRef);\r\n            if (!source || !dest) {\r\n                destinationConnections.delete(entry);\r\n                continue;\r\n            }\r\n\r\n            const graph = graphs.get(nodeFromRef(entry.contextRef));\r\n            if (!graph) continue;\r\n\r\n            try {\r\n                disconnectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\r\n            } catch (e) {\r\n                log(`unroute disconnect failed: ${e && e.message}`);\r\n                continue;\r\n            }\r\n\r\n            try {\r\n                connectNative(source, dest, entry.outputIndex, entry.inputIndex);\r\n                entry.routed = false;\r\n            } catch (e) {\r\n                log(`unroute reconnect failed: ${e && e.message}`);\r\n                try {\r\n                    connectNative(source, graph.inputAnalyser, entry.outputIndex, 0);\r\n                    entry.routed = true;\r\n                } catch (rollbackError) {\r\n                    log(`unroute rollback failed: ${rollbackError && rollbackError.message}`);\r\n                }\r\n            }\r\n        }\r\n    }\r\n\r\n    function routeHowlerGlobal() {\r\n        if (!pageAudioNeedsRoute()) return;\r\n\r\n        const howler = window.Howler;\r\n        if (!howler || !howler.ctx || !howler.masterGain) return;\r\n\r\n        const masterGain = howler.masterGain;\r\n        if (howlerRoutes.has(masterGain)) return;\r\n\r\n        // Howler is about to play through this context; if we idled it out\r\n        // earlier, revive it so the site's sounds are not swallowed.\r\n        resumeIfSelfSuspended(howler.ctx);\r\n\r\n        const existingRoute = findDestinationConnection(masterGain, howler.ctx.destination, undefined, undefined);\r\n        if (existingRoute && existingRoute.routed) {\r\n            howlerRoutes.set(masterGain, { context: howler.ctx, graph: graphs.get(howler.ctx) });\r\n            return;\r\n        }\r\n\r\n        const graph = ensureGraph(howler.ctx);\r\n        if (!graph) return;\r\n\r\n        try {\r\n            disconnectNative(masterGain, howler.ctx.destination);\r\n        } catch (e) {\r\n            log(`Howler master disconnect failed: ${e && e.message}`);\r\n            return;\r\n        }\r\n\r\n        try {\r\n            connectNative(masterGain, graph.inputAnalyser);\r\n            howlerRoutes.set(masterGain, { context: howler.ctx, graph });\r\n            trackDestinationConnection(masterGain, howler.ctx.destination, undefined, undefined, true);\r\n            log(\"Howler master gain routed\");\r\n        } catch (e) {\r\n            log(`Howler master route failed: ${e && e.message}`);\r\n            try {\r\n                connectNative(masterGain, howler.ctx.destination);\r\n            } catch (rollbackError) {\r\n                log(`Howler master rollback failed: ${rollbackError && rollbackError.message}`);\r\n            }\r\n        }\r\n    }\r\n\r\n    function unrouteHowlerGlobal() {\r\n        if (pageAudioNeedsRoute()) return;\r\n\r\n        const howler = window.Howler;\r\n        if (!howler || !howler.ctx || !howler.masterGain) return;\r\n\r\n        const masterGain = howler.masterGain;\r\n        const route = howlerRoutes.get(masterGain);\r\n        if (!route) return;\r\n\r\n        const entry = findDestinationConnection(masterGain, howler.ctx.destination, undefined, undefined);\r\n        // unrouteDestinationConnections runs before this function and already\r\n        // restored masterGain -> destination when its tracked entry is no\r\n        // longer marked routed. Do not connect that native path a second time.\r\n        if (entry && !entry.routed) {\r\n            howlerRoutes.delete(masterGain);\r\n            destinationConnections.delete(entry);\r\n            return;\r\n        }\r\n\r\n        const graph = route.graph;\r\n        if (!graph) {\r\n            log(\"Howler master unroute deferred: missing routed graph\");\r\n            return;\r\n        }\r\n\r\n        try {\r\n            disconnectNative(masterGain, graph.inputAnalyser);\r\n        } catch (e) {\r\n            log(`Howler unroute disconnect failed: ${e && e.message}`);\r\n            return;\r\n        }\r\n\r\n        try {\r\n            connectNative(masterGain, howler.ctx.destination);\r\n            howlerRoutes.delete(masterGain);\r\n            if (entry) destinationConnections.delete(entry);\r\n            log(\"Howler master gain unrouted (restored native path)\");\r\n        } catch (e) {\r\n            log(`Howler unroute reconnect failed: ${e && e.message}`);\r\n            // Preserve the original audio route when reconnecting native fails.\r\n            // Otherwise the Howler master stays detached and the page goes\r\n            // silent until an unrelated playback event repairs the graph.\r\n            try {\r\n                connectNative(masterGain, graph.inputAnalyser);\r\n                if (entry) entry.routed = true;\r\n            } catch (rollbackError) {\r\n                log(`Howler unroute rollback failed: ${rollbackError && rollbackError.message}`);\r\n            }\r\n        }\r\n    }\r\n\r\n    function routeKnownAudioLibraries() {\r\n        // Route or unroute depending on current state. When volume returns to\r\n        // 0 dB with mono off, unroute so the page's audio path is native again.\r\n        if (pageAudioNeedsRoute()) {\r\n            routeHowlerGlobal();\r\n        } else {\r\n            unrouteHowlerGlobal();\r\n        }\r\n    }\r\n\r\n    function setMediaGainValue(route) {\r\n        const autoGain = state.normalizerEnabled ? dbToGain(route.normalizerGainDb || 0) : 1;\r\n        const targetGain = ((route.limiterFallbackActive || route.fallbackDirectOnly)\r\n            ? Math.max(0, Math.min(1, effectiveGain())) : effectiveGain() * autoGain) *\r\n            mediaSourceGain(route);\r\n\r\n        try {\r\n            const now = route.context.currentTime;\r\n            if (route.context.state === \"running\") {\r\n                // Smooth ramp to avoid audible clicks/spikes.\r\n                route.gain.gain.cancelScheduledValues(now);\r\n                route.gain.gain.setValueAtTime(route.gain.gain.value, now);\r\n                route.gain.gain.linearRampToValueAtTime(targetGain, now + 0.015);\r\n            } else {\r\n                route.gain.gain.value = targetGain;\r\n            }\r\n        } catch (e) {\r\n            log(`media gain update failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    function resetMediaBoundaryGain(route) {\r\n        // Reusing an HTMLMediaElement keeps its previous AudioParam. The\r\n        // normalizer may have amplified a quiet track significantly. A\r\n        // 15ms ramp after the next track starts is too late to avoid a short\r\n        // loud burst, even when the rest of the output is limiter-protected.\r\n        try {\r\n            const param = route.gain.gain;\r\n            const now = route.context.currentTime;\r\n            const limited = route.outputConnected && !route.limiterFallbackActive &&\r\n                typeof route.currentMode === \"string\" && route.currentMode.endsWith(\"-limited\");\r\n            const manual = effectiveGain() * mediaSourceGain(route);\r\n            // Seeking may preserve negative automatic gain from the preceding\r\n            // passage. Resetting straight to manual/unity briefly makes loud\r\n            // material MUCH louder than it was before the seek.\r\n            const retainedAuto = state.normalizerEnabled\r\n                ? dbToGain(Math.min(0, Number(route.normalizerGainDb) || 0)) : 1;\r\n            const combined = manual * retainedAuto;\r\n            // Never expose positive gain if this path is direct or still\r\n            // waiting for the limiter to reconnect.\r\n            const safe = limited ? combined : Math.min(1, combined);\r\n            param.cancelScheduledValues(now);\r\n            param.setValueAtTime(Math.max(0, safe), now);\r\n            return true;\r\n        } catch (e) {\r\n            // If we cannot reset a stale boosted AudioParam, disconnect the\r\n            // route until a future state sync can safely reset it. The reset\r\n            // flag stays set to guard every attempted reconnection.\r\n            disconnectMediaRouteOutput(route);\r\n            log(`source boundary gain reset failed: ${e && e.message}`);\r\n            return false;\r\n        }\r\n    }\r\n\r\n    function wireMediaRoute(route) {\r\n        if (route.fallbackDirectOnly) {\r\n            // A captured MediaElementSource cannot go back to native audio.\r\n            // Retry a minimal source -> clamped gain -> destination chain\r\n            // without ever exposing positive gain outside a limiter.\r\n            if (route.sourceGainResetPending) {\r\n                if (!resetMediaBoundaryGain(route)) return;\r\n                route.sourceGainResetPending = false;\r\n            }\r\n            if (!clampUnprotectedOutput(route)) return;\r\n            if (!route.sourceConnected) {\r\n                try {\r\n                    connectNative(route.source, route.gain);\r\n                    route.sourceConnected = true;\r\n                } catch (e) {\r\n                    log(`media rescue source reconnect failed: ${e && e.message}`);\r\n                    return;\r\n                }\r\n            }\r\n            if (!route.outputConnected) {\r\n                try {\r\n                    connectNative(route.gain, route.context.destination);\r\n                    route.outputConnected = true;\r\n                    route.recoveryAttempts = 0;\r\n                } catch (e) {\r\n                    log(`media rescue output reconnect failed: ${e && e.message}`);\r\n                    return;\r\n                }\r\n            }\r\n            // The recovery path has no limiter: later gain updates must\r\n            // also remain <= unity, including when Normalize is on.\r\n            clampUnprotectedOutput(route);\r\n            if (route.outputConnected) route.recoveryAttempts = 0;\r\n            return;\r\n        }\r\n        if (route.sourceGainResetPending) {\r\n            if (!resetMediaBoundaryGain(route)) return;\r\n            route.sourceGainResetPending = false;\r\n        }\r\n        // A ceiling change is independent of routing/mono/boost mode.\r\n        configureLimiter(route);\r\n        // Skip the disconnect/reconnect cycle if the routing mode hasn't changed\r\n        // AND the output is still connected. On resume from pause, the output\r\n        // was disconnected by disconnectMediaRouteOutput but currentMode was\r\n        // not cleared, so we must fall through and reconnect.\r\n        const wantMode = currentRoutingMode();\r\n        if (route.currentMode === wantMode && route.outputConnected && !route.limiterFallbackActive) {\r\n            setMediaGainValue(route);\r\n            syncNormalizerMeterTimer();\r\n            route.recoveryAttempts = 0;\r\n            return;\r\n        }\r\n        if (!safetyLimiterRequired() && !clampDirectOutputGain(route)) return;\r\n\r\n        disconnectMediaRouteOutput(route);\r\n\r\n        try {\r\n            const useLimiter = safetyLimiterRequired();\r\n            const output = useLimiter ? route.limiter : route.context.destination;\r\n            if (state.extensionActive && state.enabled && state.mono) {\r\n                connectMonoChain(route.gain, route.splitter, route.leftGain, route.rightGain, route.merger, output);\r\n            } else {\r\n                connectNative(route.gain, output);\r\n            }\r\n            if (useLimiter) {\r\n                configureLimiter(route);\r\n                connectNative(route.limiter, route.analyser);\r\n                connectNative(route.analyser, route.context.destination);\r\n            }\r\n            route.outputConnected = true;\r\n            route.recoveryAttempts = 0;\r\n            route.currentMode = wantMode;\r\n            route.limiterFallbackActive = false;\r\n        } catch (e) {\r\n            route.currentMode = null;\r\n            disconnectMediaRouteOutput(route);\r\n            if (clampUnprotectedOutput(route)) {\r\n                try {\r\n                    connectNative(route.gain, route.context.destination);\r\n                    route.outputConnected = true;\r\n                } catch (fallbackError) {\r\n                    log(`media route fallback failed: ${fallbackError && fallbackError.message}`);\r\n                }\r\n            }\r\n            log(`media graph wire failed: ${e && e.message}`);\r\n        }\r\n        setMediaGainValue(route);\r\n        // Playback often starts after the initial setState when no route\r\n        // existed. Start the 100ms meter as soon as a usable graph connects.\r\n        // Without this, a paused-on-load video never starts normalization.\r\n        if (route.outputConnected) syncNormalizerMeterTimer();\r\n    }\r\n\r\n    function scheduleMediaRouteRecovery(element, route) {\r\n        // Unlike an irreversible MediaElementSource, a disconnected direct\r\n        // MediaStream route has a working native output. Do not leave that\r\n        // native output stuck at volume zero while retrying a failed graph.\r\n        if (route && route.muteNative && !route.outputConnected) {\r\n            setNativeVolume(element, nativeVolumeForBase(element, getMediaState(element).baseVolume));\r\n        }\r\n        if (!route || route.outputConnected || route.recoveryTimer ||\r\n            (route.recoveryAttempts || 0) >= 6 ||\r\n            !route.context || route.context.state === \"closed\") return;\r\n\r\n        // No second createMediaElementSource is possible. A transient\r\n        // connect() failure must retry the SAME captured node even when the\r\n        // player is already playing and will not emit another play event.\r\n        route.recoveryTimer = setTimeout(() => {\r\n            route.recoveryTimer = null;\r\n            if (mediaRoutes.get(element) !== route ||\r\n                route.context.state === \"closed\" || route.outputConnected) return;\r\n            route.recoveryAttempts = (route.recoveryAttempts || 0) + 1;\r\n            wireMediaRoute(route);\r\n            if (route.outputConnected) {\r\n                route.recoveryAttempts = 0;\r\n                // Once captured audio becomes audible again, suppress the\r\n                // parallel native output to prevent duplicate/echoed playback.\r\n                if (route.muteNative) setNativeVolume(element, 0);\r\n                // A paused source may reconnect successfully while the\r\n                // context is suspended. Do not awaken the audio device until\r\n                // playback actually resumes.\r\n                if (isMediaPlaying(element)) resumeContext(route.context);\r\n            } else {\r\n                scheduleMediaRouteRecovery(element, route);\r\n            }\r\n        }, 250);\r\n    }\r\n\r\n    function ensureMediaRoute(element) {\r\n        if (!mediaNeedsAudioRoute() || !isAudibleMediaElement(element)) return null;\r\n        if (isLikelyDrmMedia(element)) return null;\r\n        if (mediaRoutes.has(element)) {\r\n            const existing = mediaRoutes.get(element);\r\n            if (existing && existing.context && existing.context.state === \"closed\") {\r\n                if (existing.sourceKind === \"mediaStream\") {\r\n                    // createMediaStreamSource(stream) is repeatable on another\r\n                    // AudioContext, unlike createMediaElementSource(element).\r\n                    // Only this kind can be discarded and safely rebuilt.\r\n                    resetDirectMediaStreamRoute(element);\r\n                } else {\r\n                    log(`media route context is closed -- element audio is dead until page reload: ${getMediaSourceUrl(element) || element.tagName}`);\r\n                    return existing;\r\n                }\r\n            } else {\r\n                return existing;\r\n            }\r\n        }\r\n\r\n        // Cross-origin media without CORS cannot enter WebAudio at all.\r\n        // Check before constructing an AudioContext and eight graph nodes:\r\n        // a blocked route must not hold an unnecessary audio-device handle.\r\n        if (isLikelyCrossOriginMedia(element)) return null;\r\n\r\n        const context = getMediaContext();\r\n        if (!context) return null;\r\n\r\n        let routeSource = null;\r\n        let route = null;\r\n        try {\r\n            // Build every fallible node and allocate the analyser buffers BEFORE\r\n            // createMediaElementSource(). Once that call succeeds, native output\r\n            // is permanently redirected; a later allocation failure must not\r\n            // strand the element without a usable WebAudio path.\r\n            const gain = markNode(context.createGain());\r\n            const inputAnalyser = markNode(context.createAnalyser());\r\n            const splitter = markNode(context.createChannelSplitter(2));\r\n            const leftGain = markNode(context.createGain());\r\n            const rightGain = markNode(context.createGain());\r\n            const merger = markNode(context.createChannelMerger(2));\r\n            const limiter = markNode(context.createDynamicsCompressor());\r\n            const analyser = markNode(context.createAnalyser());\r\n\r\n            gain.channelInterpretation = \"speakers\";\r\n            leftGain.gain.value = 0.5;\r\n            rightGain.gain.value = 0.5;\r\n            analyser.fftSize = 1024;\r\n            analyser.smoothingTimeConstant = 0.35;\r\n            inputAnalyser.fftSize = 8192;\r\n            inputAnalyser.smoothingTimeConstant = 0.35;\r\n            // No positive gain until the limiter is actually wired.\r\n            gain.gain.value = Math.max(0, Math.min(1, effectiveGain()));\r\n            const meterBuffer = new Float32Array(analyser.fftSize);\r\n            const inputBuffer = new Float32Array(inputAnalyser.fftSize);\r\n            connectNative(inputAnalyser, gain);\r\n\r\n            routeSource = createMediaRouteSource(context, element);\r\n            if (!routeSource) return null;\r\n\r\n            route = {\r\n                context,\r\n                source: routeSource.source,\r\n                gain,\r\n                inputAnalyser,\r\n                splitter,\r\n                leftGain,\r\n                rightGain,\r\n                merger,\r\n                limiter,\r\n                analyser,\r\n                normalizerGainDb: 0,\r\n                meterPeakDb: -Infinity,\r\n                meterBuffer,\r\n                inputBuffer,\r\n                sourceKind: routeSource.kind,\r\n                element, // direct MediaStream routes need the player's base volume/mute\r\n                muteNative: Boolean(routeSource.muteNative),\r\n                stream: routeSource.stream || null,\r\n                outputConnected: false,\r\n                currentMode: null,\r\n                limiterFallbackActive: false\r\n            };\r\n            // Retain ownership BEFORE connecting the irreversible source, so\r\n            // a failed connection can be recovered without constructing a\r\n            // second MediaElementAudioSourceNode for this element.\r\n            mediaRoutes.set(element, route);\r\n            // Initialize before first decoded sample, not after a timer tick.\r\n            gain.gain.value = Math.max(0, Math.min(1, effectiveGain())) * mediaSourceGain(route);\r\n            connectNative(route.source, inputAnalyser);\r\n            log(`media route attached (${route.sourceKind}): ${element.currentSrc || element.src || element.tagName}`);\r\n            return route;\r\n        } catch (e) {\r\n            log(`media route failed: ${e && e.message}`);\r\n            if (routeSource && route) {\r\n                // Source capture already happened. Retain the existing route\r\n                // and recover with a gain-clamped direct connection. If that\r\n                // also fails, keep it disconnected and retry at the next\r\n                // playback/state update rather than leaking unbounded gain.\r\n                route.fallbackDirectOnly = true;\r\n                route.currentMode = \"rescue-direct\";\r\n                route.outputConnected = false;\r\n                route.sourceConnected = false;\r\n                safeDisconnect(route.source);\r\n                safeDisconnect(route.inputAnalyser);\r\n                safeDisconnect(route.gain);\r\n                mediaRoutes.set(element, route);\r\n                wireMediaRoute(route);\r\n                if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\r\n                return route;\r\n            }\r\n            return null;\r\n        }\r\n    }\r\n\r\n    // Rate-limited fallback write shared by the paused and playing paths.\r\n    // 250ms spacing bounds the write war against site volume managers, but a\r\n    // SKIPPED correction is never dropped: sites reset element.volume on\r\n    // track changes / replays, and if no further media event fires (event\r\n    // starvation — YouTube auto-next in shuffled playlists, Facebook reels\r\n    // replays) the reset volume would stick for seconds or until the user\r\n    // manually moves the slider (issue #71). Schedule the corrective write\r\n    // for the first allowed moment instead.\r\n    function writeFallbackVolume(element, entry, wantedVolume, immediate = false) {\r\n        const now = Date.now();\r\n        if (immediate || entry.lastFallbackWriteAt === undefined || now - entry.lastFallbackWriteAt >= 250) {\r\n            entry.lastFallbackWriteAt = now;\r\n            entry.pendingFallbackVolume = null;\r\n            setNativeVolume(element, wantedVolume);\r\n            return;\r\n        }\r\n        entry.pendingFallbackVolume = wantedVolume;\r\n        if (!entry.fallbackCorrectionTimer) {\r\n            const wait = Math.max(0, 250 - (now - entry.lastFallbackWriteAt)) + 1;\r\n            entry.fallbackCorrectionTimer = setTimeout(() => {\r\n                entry.fallbackCorrectionTimer = null;\r\n                // Re-run the full apply so the CURRENT state + baseVolume win.\r\n                try { applyMediaElementState(element); } catch (e) {}\r\n            }, wait);\r\n        }\r\n    }\r\n\r\n    function applyMediaElementState(element, options = {}) {\r\n        if (!isMediaElement(element)) return;\r\n\r\n        const entry = getMediaState(element);\r\n        const gain = effectiveGain();\r\n        // Unlike MediaElementSource, a direct stream source can safely be\r\n        // constructed on a new context if the old one was closed. Clear the\r\n        // stale route before selecting the existingRoute fast-path below.\r\n        const previousRoute = mediaRoutes.get(element);\r\n        if (previousRoute && previousRoute.sourceKind === \"mediaStream\") {\r\n            if (!state.extensionActive || !state.enabled) {\r\n                // Direct capture can be undone; preserve native player controls.\r\n                resetDirectMediaStreamRoute(element);\r\n                setNativeVolume(element, entry.baseVolume);\r\n                return;\r\n            }\r\n            if (previousRoute.context && previousRoute.context.state === \"closed\") {\r\n                resetDirectMediaStreamRoute(element);\r\n            }\r\n        }\r\n        const existingRoute = mediaRoutes.get(element);\r\n        const playing = isMediaPlaying(element);\r\n        const audible = isAudibleMediaElement(element);\r\n\r\n        if (!playing || !audible) {\r\n            // Keep an existing WebAudio route associated with a reused element.\r\n            // The context can still suspend while idle, but source transitions\r\n            // no longer restore an unscaled native volume between playlist items.\r\n            if (existingRoute) {\r\n                setNativeVolume(element, existingRoute.muteNative ? 0 : entry.baseVolume);\r\n                wireMediaRoute(existingRoute);\r\n                if (existingRoute.muteNative && !existingRoute.outputConnected) {\r\n                    setNativeVolume(element, nativeVolumeForBase(element, entry.baseVolume));\r\n                }\r\n                if (!existingRoute.outputConnected) scheduleMediaRouteRecovery(element, existingRoute);\r\n                return;\r\n            }\r\n\r\n            // WebRTC/MediaStream-backed elements are captured eagerly. Remote\r\n            // call audio can begin without a normal URL-backed play() path, so\r\n            // waiting for a later media event misses the call entirely on some\r\n            // sites (Snapchat Web is one example).\r\n            const eagerRequested = state.debugRouteMode === \"webaudio\" || options.eagerRoute || entry.streamBacked;\r\n            if (eagerRequested && audible && mediaNeedsAudioRoute()) {\r\n                const eagerRoute = ensureMediaRoute(element);\r\n                if (eagerRoute) {\r\n                    setNativeVolume(element, eagerRoute.muteNative ? 0 : entry.baseVolume);\r\n                    wireMediaRoute(eagerRoute);\r\n                    if (eagerRoute.muteNative && !eagerRoute.outputConnected) {\r\n                        setNativeVolume(element, nativeVolumeForBase(element, entry.baseVolume));\r\n                    }\r\n                    return;\r\n                }\r\n            }\r\n\r\n            const nativeVolume = Math.max(0, Math.min(1, entry.baseVolume * Math.min(gain, 1)));\r\n            writeFallbackVolume(element, entry, nativeVolume, Boolean(options.immediateFallback));\r\n            return;\r\n        }\r\n\r\n        // ensureMediaRoute internally checks mediaNeedsAudioRoute(), so we\r\n        // just call it when a route might be needed. The old `forceRoute`\r\n        // parameter was a no-op (ensureMediaRoute ignored it) and has been\r\n        // removed to avoid confusion.\r\n        const route = existingRoute || (mediaNeedsAudioRoute()\r\n            ? ensureMediaRoute(element)\r\n            : null);\r\n\r\n        if (route) {\r\n            if (entry.fallbackCorrectionTimer) {\r\n                clearTimeout(entry.fallbackCorrectionTimer);\r\n                entry.fallbackCorrectionTimer = null;\r\n            }\r\n            entry.pendingFallbackVolume = null;\r\n            // Restore native volume BEFORE wiring the route so the WebAudio gain\r\n            // is the only scaling applied. If we wire first, there is a brief\r\n            // moment where effective volume = fallbackScaledVolume × gain, which\r\n            // causes an audible dip-then-snap spike.\r\n            setNativeVolume(element, route.muteNative ? 0 : entry.baseVolume);\r\n            wireMediaRoute(route);\r\n            if (route.muteNative && !route.outputConnected) {\r\n                setNativeVolume(element, nativeVolumeForBase(element, entry.baseVolume));\r\n            }\r\n            if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\r\n            // After wireMediaRoute, output should be reconnected. If the context\r\n            // was suspended (e.g. after pause), resume it so audio flows again.\r\n            if (route.outputConnected) resumeContext(route.context);\r\n            else setTimeout(suspendMediaContextIfIdle, 250);\r\n            return;\r\n        }\r\n\r\n        const fallbackVolume = Math.max(0, Math.min(1, entry.baseVolume * Math.min(gain, 1)));\r\n        // Rate-limit our own fallback writes: some sites run volume managers\r\n        // that write their own value back on every volumechange (normalizers,\r\n        // \"smart volume\" features). Without a floor between our writes that\r\n        // escalates into a write war at event-loop speed (audible flutter +\r\n        // CPU churn). 250ms bounds the war while staying imperceptible. A\r\n        // skipped write schedules a deferred correction instead of dropping\r\n        // (issue #71 — see writeFallbackVolume).\r\n        writeFallbackVolume(element, entry, fallbackVolume, Boolean(options.immediateFallback));\r\n    }\r\n\r\n    function detachMediaElementListeners(element) {\r\n        const entry = mediaState.get(element);\r\n        if (!entry) return;\r\n        if (entry.listenerCleanup) {\r\n            try { entry.listenerCleanup(); } catch (e) {}\r\n            entry.listenerCleanup = null;\r\n        }\r\n        entry.listenersInstalled = false;\r\n        if (entry.streamCleanup) {\r\n            try { entry.streamCleanup(); } catch (e) {}\r\n            entry.streamCleanup = null;\r\n        }\r\n        entry.streamBacked = false;\r\n        entry.observedStream = null;\r\n    }\r\n\r\n    function cleanupTrackedMediaElement(element) {\r\n        const entry = mediaState.get(element);\r\n        if (entry) {\r\n            detachMediaElementListeners(element);\r\n            if (entry.fallbackCorrectionTimer) {\r\n                clearTimeout(entry.fallbackCorrectionTimer);\r\n                entry.fallbackCorrectionTimer = null;\r\n            }\r\n            entry.pendingFallbackVolume = null;\r\n        }\r\n        const route = mediaRoutes.get(element);\r\n        if (route) {\r\n            cancelMediaRouteRecovery(route);\r\n            disconnectMediaRouteOutput(route);\r\n\r\n            // A detached paused element may later autoplay again without\r\n            // being reinserted in the DOM or calling the patched play().\r\n            // Retain a one-shot event wake-up on the ELEMENT, not a strong\r\n            // global Set entry. Otherwise its captured MediaElementSource\r\n            // remains disconnected forever after idle cleanup.\r\n            if (!element.isConnected && typeof element.addEventListener === \"function\" &&\r\n                entry && !entry.detachedPlayWake) {\r\n                const wake = () => {\r\n                    entry.detachedPlayWake = null;\r\n                    try { element.removeEventListener(\"play\", wake); } catch (e) {}\r\n                    registerMediaElement(element, { immediateFallback: true, eagerRoute: true });\r\n                };\r\n                entry.detachedPlayWake = wake;\r\n                element.addEventListener(\"play\", wake, { once: true, passive: true });\r\n            }\r\n        }\r\n        mediaElements.delete(element);\r\n    }\r\n\r\n    // Returns true if an element that was removed from the DOM can still be\r\n    // heard. Sites like YouTube/Twitch/Twitter detach their <video> element\r\n    // during player rebuilds and ad transitions WHILE IT KEEPS PLAYING, and\r\n    // a detached media element keeps producing audio without being in the\r\n    // DOM. If we stopped tracking such an element, its route gain would\r\n    // freeze at whatever boost was active when it was detached — a stale\r\n    // +32 dB \"earrape\" boost that ignores every later volume change.\r\n    function isDetachedButAudible(element) {\r\n        if (element.isConnected) return false;\r\n        if (!isMediaPlaying(element)) return false;\r\n        const route = mediaRoutes.get(element);\r\n        if (route && route.outputConnected) return true;   // routed and live\r\n        return isAudibleMediaElement(element);             // native output audible\r\n    }\r\n\r\n    function applyStateToMediaElements() {\r\n        for (const element of Array.from(mediaElements)) {\r\n            if (!element.isConnected) {\r\n                // Detached element: keep updating it for as long as it can\r\n                // still be heard. Only drop it once it is truly quiescent.\r\n                if (isDetachedButAudible(element)) {\r\n                    applyMediaElementState(element);\r\n                    continue;\r\n                }\r\n                cleanupTrackedMediaElement(element);\r\n                continue;\r\n            }\r\n            applyMediaElementState(element);\r\n        }\r\n        updatePageMediaRestriction();\r\n        syncNormalizerMeterTimer();\r\n    }\r\n\r\n    function registerMediaElement(element, options = {}) {\r\n        if (!isMediaElement(element)) return element;\r\n\r\n        try {\r\n            if (element.dataset) element.dataset[MEDIA_MANAGED_ATTR] = \"true\";\r\n        } catch (e) {\r\n            log(`media marker failed: ${e && e.message}`);\r\n        }\r\n\r\n        mediaElements.add(element);\r\n        if (state.extensionActive && state.enabled) {\r\n            notifyPageActivity();\r\n            startMaintenanceTimers();\r\n        }\r\n        updatePageMediaRestriction();\r\n        const entry = getMediaState(element);\r\n        // A stream can be attached before page hooks are installed or\r\n        // replaced through a saved native setter. Bind lifecycle on discovery.\r\n        const currentStream = readMediaSrcObject(element);\r\n        if (entry.observedStream !== currentStream) {\r\n            if (entry.observedStream !== undefined) resetDirectMediaStreamRoute(element);\r\n            bindMediaStreamLifecycle(element, currentStream);\r\n        }\r\n        // DOM reinsertion or patched play() can register an element before the\r\n        // detached wake fires. Remove that obsolete one-shot listener.\r\n        if (entry.detachedPlayWake) {\r\n            try { element.removeEventListener(\"play\", entry.detachedPlayWake); } catch (e) {}\r\n            entry.detachedPlayWake = null;\r\n        }\r\n        if (!entry.listenersInstalled && typeof element.addEventListener === \"function\") {\r\n            const listenerCleanup = [];\r\n            const listen = (type, handler, options) => {\r\n                element.addEventListener(type, handler, options);\r\n                listenerCleanup.push(() => element.removeEventListener(type, handler, options));\r\n            };\r\n\r\n            // DRM detection: the moment the pipeline reports encrypted init\r\n            // data, flag the element (sticky) so neither this hook nor the\r\n            // content script ever routes it through WebAudio.\r\n            listen(\"encrypted\", () => {\r\n                markElementRestricted(element);\r\n                log(\"encrypted event: element marked DRM-restricted (WebAudio routing blocked)\");\r\n            }, { passive: true });\r\n            // v6.14: re-run the routing decision at timeupdate cadence\r\n            // (~4Hz in real browsers). The EME pending gate clears on\r\n            // playback progress (decryption proof) — this is what turns a\r\n            // pending suspect into routable clear media within a couple\r\n            // hundred milliseconds instead of a blind multi-second grace\r\n            // timer (v6.13's 3s, the source of the \"boost takes 3 seconds\r\n            // to kick in on Plex\" report). Cheap guards keep this a no-op\r\n            // for routed/restricted/non-suspect elements.\r\n            listen(\"timeupdate\", () => {\r\n                if (mediaRoutes.has(element)) return;      // already routed\r\n                if (!isPendingEmeSuspect(element)) return; // cheap probe+src gate\r\n                if (!state.forceDrmCapture && elementDrmEvidence(element)) return;\r\n                applyMediaElementState(element);\r\n            }, { passive: true });\r\n            // Keep the aggregate page restriction fresh as this element's\r\n            // lifecycle (src assignment, play, pause, ended) progresses.\r\n            listen(\"loadedmetadata\", updatePageMediaRestriction, { passive: true });\r\n            listen(\"play\", updatePageMediaRestriction, { passive: true });\r\n            listen(\"emptied\", updatePageMediaRestriction, { passive: true });\r\n            const applyOnPlay = () => {\r\n                mediaElements.add(element);\r\n                applyMediaElementState(element, { immediateFallback: true, eagerRoute: true });\r\n            };\r\n            const suspendWhenIdle = () => {\r\n                // Preserve the graph across pauses/source changes. The idle sweep\r\n                // may suspend the context later, but does not restore full native\r\n                // volume during a playlist transition.\r\n                setTimeout(suspendMediaContextIfIdle, 250);\r\n            };\r\n            const applyOnVolumeChange = () => {\r\n                const currentEntry = getMediaState(element);\r\n                // volumechange also fires for media.muted transitions, even if\r\n                // media.volume did not change. Handle mute/unmute independently\r\n                // or a player's native mute button can leave route state stale.\r\n                const nativeMuted = readNativeMuted(element);\r\n                const muteChanged = nativeMuted !== currentEntry.lastObservedNativeMuted;\r\n                currentEntry.lastObservedNativeMuted = nativeMuted;\r\n                // Ignore our own queued volume writes, but allow native player\r\n                // volume and mute changes even immediately after our writes.\r\n                const volumeChanged = adoptNativePlayerVolume(element, currentEntry);\r\n                if (!volumeChanged && !muteChanged) return;\r\n                applyMediaElementState(element, { immediateFallback: true, eagerRoute: true });\r\n                setTimeout(suspendMediaContextIfIdle, 250);\r\n            };\r\n            const sourceBoundary = () => {\r\n                // Source/replay changes re-earn EME proof but keep the same\r\n                // extension route and gain attached to the reused media element.\r\n                resetEmePending(element);\r\n                const route = mediaRoutes.get(element);\r\n                if (route) {\r\n                    // A reused HTMLMediaElement keeps its WebAudio route across\r\n                    // playlist transitions. Do not carry automatic boost from\r\n                    // a quiet track into the next (potentially loud) track.\r\n                    route.normalizerGainDb = 0;\r\n                    route.musicLevelState = null;\r\n                    route.meterPeakDb = -Infinity;\r\n                    route.sourceGainResetPending = true;\r\n                    setNativeVolume(element, route.muteNative ? 0 : getMediaState(element).baseVolume);\r\n                    wireMediaRoute(route);\r\n                    if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\r\n                } else {\r\n                    applyMediaElementState(element, { immediateFallback: true, eagerRoute: true });\r\n                }\r\n                setTimeout(suspendMediaContextIfIdle, 250);\r\n            };\r\n\r\n            const resetGainOnSeek = () => {\r\n                if (!state.normalizerEnabled || !state.extensionActive || !state.enabled) return;\r\n                const route = mediaRoutes.get(element);\r\n                if (!route) return;\r\n                // A seek within the same URL can jump straight from quiet\r\n                // material into a full-volume chorus. Do not carry positive\r\n                // automatic gain through the discontinuity; the next 100 ms\r\n                // detector tick cannot protect the very first audio block.\r\n                // Seeking is NOT a media source/DRM boundary.\r\n                // Discard potentially dangerous positive auto gain, but\r\n                // retain attenuation so a seek within a loud song cannot\r\n                // briefly jump back up to full-scale volume.\r\n                route.normalizerGainDb = Math.min(0, Number(route.normalizerGainDb) || 0);\r\n                route.musicLevelState = null;\r\n                route.meterPeakDb = -Infinity;\r\n                route.sourceGainResetPending = true;\r\n                wireMediaRoute(route);\r\n                if (!route.outputConnected) scheduleMediaRouteRecovery(element, route);\r\n            };\r\n            listen(\"seeking\", resetGainOnSeek, { passive: true });\r\n            listen(\"play\", applyOnPlay, { passive: true });\r\n            listen(\"playing\", applyOnPlay, { passive: true });\r\n            listen(\"volumechange\", applyOnVolumeChange, { passive: true });\r\n            listen(\"pause\", suspendWhenIdle, { passive: true });\r\n            listen(\"ended\", sourceBoundary, { passive: true });\r\n            listen(\"emptied\", sourceBoundary, { passive: true });\r\n            listen(\"error\", sourceBoundary, { passive: true });\r\n            entry.listenerCleanup = () => {\r\n                for (const cleanup of listenerCleanup.splice(0)) {\r\n                    try { cleanup(); } catch (e) {}\r\n                }\r\n            };\r\n            entry.listenersInstalled = true;\r\n        }\r\n        applyMediaElementState(element, options);\r\n        return element;\r\n    }\r\n\r\n    function scanMediaElements(root) {\r\n        try {\r\n            const scope = root && root.querySelectorAll ? root : document;\r\n            for (const element of scope.querySelectorAll(\"audio, video\")) {\r\n                registerMediaElement(element);\r\n            }\r\n        } catch (e) {\r\n            log(`media scan failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    // Elements inserted after DOMContentLoaded via innerHTML/insertAdjacentHTML\r\n    // (template rendering, jQuery .html()) never pass through the patched\r\n    // createElement; driven only through native controls, neither the patched\r\n    // play() nor the volume setter ever runs for them — invisible to boost AND\r\n    // to the restriction aggregate. Register any audio/video the moment it\r\n    // enters the (light) DOM so our per-element listeners take over from there.\r\n    function watchForInjectedMediaElements() {\r\n        if (typeof MutationObserver === \"undefined\") return null;\r\n        const registerNode = (node) => {\r\n            if (!node || node.nodeType !== 1) return;\r\n            const tag = node.tagName;\r\n            if (tag === \"AUDIO\" || tag === \"VIDEO\") {\r\n                registerMediaElement(node);\r\n                return;\r\n            }\r\n            if (!node.querySelectorAll) return;\r\n            try {\r\n                const found = node.querySelectorAll(\"audio, video\");\r\n                for (const element of found) registerMediaElement(element);\r\n            } catch (e) {}\r\n        };\r\n        const observer = new MutationObserver((mutations) => {\r\n            for (const mutation of mutations) {\r\n                const added = mutation.addedNodes;\r\n                if (!added || !added.length) continue;\r\n                for (let i = 0; i < added.length; i++) {\r\n                    registerNode(added[i]);\r\n                }\r\n            }\r\n        });\r\n        const startObserving = () => {\r\n            try {\r\n                observer.observe(document.documentElement || document, { childList: true, subtree: true });\r\n            } catch (e) {}\r\n        };\r\n        if (document.documentElement) startObserving();\r\n        else document.addEventListener(\"DOMContentLoaded\", startObserving, { once: true });\r\n        return observer;\r\n    }\r\n\r\n    function patchAudioNodeRouting() {\r\n        if (!AudioNodePrototype || !nativeConnect || AudioNodePrototype.__volumeControlPatched) return;\r\n\r\n        AudioNodePrototype.connect = function patchedConnect(destination, outputIndex, inputIndex) {\r\n            if (isContextDestination(destination) && !vcNodes.has(this)) {\r\n                const context = this.context || destination.context;\r\n                // The page is (re)connecting something to the destination — it\r\n                // wants audio NOW. If we idled this context out (Bluetooth\r\n                // sweep), revive it before routing, otherwise the new sound\r\n                // would play into a suspended context (silent SFX bug).\r\n                resumeIfSelfSuspended(context);\r\n                const graph = (graphs.has(context) || pageAudioNeedsRoute()) ? ensureGraph(context) : null;\r\n                if (graph) {\r\n                    const entry = trackDestinationConnection(this, destination, outputIndex, inputIndex, true);\r\n                    try {\r\n                        connectNative(this, graph.inputAnalyser, outputIndex, 0);\r\n                        syncNormalizerMeterTimer();\r\n                        return destination;\r\n                    } catch (e) {\r\n                        entry.routed = false;\r\n                        log(`live destination route failed, using native path: ${e && e.message}`);\r\n                        return nativeConnect.apply(this, arguments);\r\n                    }\r\n                }\r\n\r\n                trackDestinationConnection(this, destination, outputIndex, inputIndex, false);\r\n            }\r\n\r\n            return nativeConnect.apply(this, arguments);\r\n        };\r\n\r\n        if (nativeDisconnect) {\r\n            AudioNodePrototype.disconnect = function patchedDisconnect(destination) {\r\n                if (vcNodes.has(this)) return nativeDisconnect.apply(this, arguments);\r\n\r\n                if (arguments.length === 0) {\r\n                    removeDestinationConnectionsForSource(this);\r\n                    return nativeDisconnect.apply(this, arguments);\r\n                }\r\n\r\n                // Standard overload: disconnect(outputIndex)\r\n                if (typeof destination === \"number\") {\r\n                    const outputIndex = destination;\r\n                    takeDestinationConnections(this, entry => entry.outputIndex === outputIndex);\r\n                    return nativeDisconnect.apply(this, arguments);\r\n                }\r\n\r\n                if (isContextDestination(destination)) {\r\n                    const outputIndex = arguments[1];\r\n                    const inputIndex = arguments[2];\r\n                    const matches = takeDestinationConnections(this, entry => {\r\n                        if (nodeFromRef(entry.destinationRef) !== destination) return false;\r\n                        if (arguments.length >= 2 && entry.outputIndex !== outputIndex) return false;\r\n                        if (arguments.length >= 3 && entry.inputIndex !== inputIndex) return false;\r\n                        return true;\r\n                    });\r\n\r\n                    if (matches.length) {\r\n                        let hadNative = false;\r\n                        for (const entry of matches) {\r\n                            if (entry.routed) disconnectTrackedRouteEntry(this, entry);\r\n                            else hadNative = true;\r\n                        }\r\n                        // Routed connections no longer point at the page's\r\n                        // destination, so calling native disconnect(destination)\r\n                        // for an all-routed set can throw InvalidAccessError.\r\n                        if (!hadNative) return undefined;\r\n                    }\r\n                }\r\n\r\n                return nativeDisconnect.apply(this, arguments);\r\n            };\r\n        }\r\n\r\n        Object.defineProperty(AudioNodePrototype, \"__volumeControlPatched\", {\r\n            value: true,\r\n            configurable: true,\r\n            enumerable: false\r\n        });\r\n    }\r\n\r\n    function nativeVolumeForBase(element, baseVolume) {\r\n        const base = Math.max(0, Math.min(1, Number(baseVolume) || 0));\r\n        if (!state.extensionActive || !state.enabled) return base;\r\n        const route = mediaRoutes.get(element);\r\n        if (route) {\r\n            // Do not unmute the native duplicate of an active direct stream.\r\n            if (route.muteNative && route.outputConnected) return 0;\r\n            if (route.muteNative) return Math.max(0, Math.min(1, base * Math.min(effectiveGain(), 1)));\r\n            return base;\r\n        }\r\n\r\n        // Native fallback applies only attenuation/mute. The page still reads\r\n        // baseVolume from our patched getter, so its own volume is independent\r\n        // from Volume Control's dB adjustment.\r\n        const gain = effectiveGain();\r\n        return Math.max(0, Math.min(1, base * Math.min(gain, 1)));\r\n    }\r\n\r\n    function patchMediaVolume() {\r\n        if (!nativeVolumeDescriptor || !nativeVolumeDescriptor.get || !nativeVolumeDescriptor.set) return;\r\n        if (window.HTMLMediaElement.prototype.__volumeControlVolumePatched) return;\r\n\r\n        try {\r\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"volume\", {\r\n                configurable: true,\r\n                enumerable: nativeVolumeDescriptor.enumerable,\r\n                get: function patchedVolumeGetter() {\r\n                    const entry = mediaState.get(this);\r\n                    return entry ? entry.baseVolume : nativeVolumeDescriptor.get.call(this);\r\n                },\r\n                set: function patchedVolumeSetter(value) {\r\n                    const n = Number(value);\r\n\r\n                    // Preserve native HTMLMediaElement semantics. Browsers throw\r\n                    // for NaN/Infinity and values outside 0..1; silently\r\n                    // clamping here broke sites that intentionally rely on that\r\n                    // exception behavior.\r\n                    if (!Number.isFinite(n) || n < 0 || n > 1) {\r\n                        nativeVolumeDescriptor.set.call(this, value);\r\n                        return;\r\n                    }\r\n\r\n                    const entry = getMediaState(this);\r\n                    if (entry.applyingVolume) {\r\n                        nativeVolumeDescriptor.set.call(this, n);\r\n                        return;\r\n                    }\r\n\r\n                    entry.baseVolume = n;\r\n\r\n                    // Apply the extension-adjusted native target immediately.\r\n                    // The site's requested value remains entry.baseVolume, so a\r\n                    // playlist item setting video.volume = 1 cannot briefly\r\n                    // bypass negative dB attenuation.\r\n                    const nativeTarget = nativeVolumeForBase(this, entry.baseVolume);\r\n                    setNativeVolume(this, nativeTarget);\r\n\r\n                    registerMediaElement(this);\r\n                }\r\n            });\r\n\r\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"__volumeControlVolumePatched\", {\r\n                value: true,\r\n                configurable: true,\r\n                enumerable: false\r\n            });\r\n        } catch (e) {\r\n            log(`media volume patch failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    function resetDirectMediaStreamRoute(element) {\r\n        const route = mediaRoutes.get(element);\r\n        if (!route || route.sourceKind !== \"mediaStream\") return;\r\n        cancelMediaRouteRecovery(route);\r\n        disconnectMediaRouteOutput(route);\r\n        safeDisconnect(route.source);\r\n        mediaRoutes.delete(element);\r\n    }\r\n\r\n    function bindMediaStreamLifecycle(element, stream) {\r\n        const entry = getMediaState(element);\r\n        if (entry.streamCleanup) {\r\n            try { entry.streamCleanup(); } catch (e) {}\r\n            entry.streamCleanup = null;\r\n        }\r\n\r\n        entry.observedStream = stream;\r\n        entry.streamBacked = isMediaStreamLike(stream);\r\n        if (!entry.streamBacked || typeof stream.addEventListener !== \"function\") return;\r\n\r\n        const refresh = (event) => {\r\n            // Webcam video track switches do not change the captured audio.\r\n            // Rebuilding the audio graph on every video-only add/removetrack\r\n            // causes unnecessary call-audio gaps and device wake-ups.\r\n            if (event && event.track && event.track.kind !== \"audio\") return;\r\n            resetDirectMediaStreamRoute(element);\r\n            entry.streamBacked = isMediaStreamLike(readMediaSrcObject(element));\r\n            registerMediaElement(element, { immediateFallback: true, eagerRoute: true });\r\n        };\r\n        stream.addEventListener(\"addtrack\", refresh);\r\n        stream.addEventListener(\"removetrack\", refresh);\r\n        entry.streamCleanup = () => {\r\n            stream.removeEventListener(\"addtrack\", refresh);\r\n            stream.removeEventListener(\"removetrack\", refresh);\r\n        };\r\n    }\r\n\r\n    function patchMediaSrcObject() {\r\n        if (!nativeSrcObjectDescriptor || !nativeSrcObjectDescriptor.get || !nativeSrcObjectDescriptor.set) return;\r\n        if (window.HTMLMediaElement.prototype.__volumeControlSrcObjectPatched) return;\r\n\r\n        try {\r\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"srcObject\", {\r\n                configurable: true,\r\n                enumerable: nativeSrcObjectDescriptor.enumerable,\r\n                get: function patchedSrcObjectGetter() {\r\n                    return nativeSrcObjectDescriptor.get.call(this);\r\n                },\r\n                set: function patchedSrcObjectSetter(value) {\r\n                    // The native setter can throw (invalid srcObject type).\r\n                    // Never destroy the EXISTING audible route until the\r\n                    // replacement is accepted; otherwise a rejected update\r\n                    // leaves the old stream attached with its output severed.\r\n                    const previous = readMediaSrcObject(this);\r\n                    nativeSrcObjectDescriptor.set.call(this, value);\r\n                    if (previous !== value) resetDirectMediaStreamRoute(this);\r\n                    bindMediaStreamLifecycle(this, value);\r\n                    registerMediaElement(this, { immediateFallback: true, eagerRoute: true });\r\n                    log(`srcObject assigned (${isMediaStreamLike(value) ? \"MediaStream\" : typeof value})`);\r\n                }\r\n            });\r\n\r\n            Object.defineProperty(window.HTMLMediaElement.prototype, \"__volumeControlSrcObjectPatched\", {\r\n                value: true,\r\n                configurable: true,\r\n                enumerable: false\r\n            });\r\n        } catch (e) {\r\n            log(`srcObject patch failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    function patchMediaPlayback() {\r\n        if (!window.HTMLMediaElement || !nativePlay) return;\r\n        if (window.HTMLMediaElement.prototype.__volumeControlPlayPatched) return;\r\n\r\n        window.HTMLMediaElement.prototype.play = function patchedPlay() {\r\n            registerMediaElement(this);\r\n            const route = mediaRoutes.get(this);\r\n            if (route) {\r\n                wireMediaRoute(route);\r\n                resumeContext(route.context);\r\n            }\r\n            return nativePlay.apply(this, arguments);\r\n        };\r\n\r\n        Object.defineProperty(window.HTMLMediaElement.prototype, \"__volumeControlPlayPatched\", {\r\n            value: true,\r\n            configurable: true,\r\n            enumerable: false\r\n        });\r\n    }\r\n\r\n    function patchAudioConstructor() {\r\n        if (!nativeAudioConstructor || nativeAudioConstructor.__volumeControlPatched) return;\r\n        // If the page installed its own Audio constructor wrapper while we were\r\n        // disabled, do not overwrite it on re-enable.\r\n        if (window.Audio !== nativeAudioConstructor && !(window.Audio && window.Audio.__volumeControlPatched)) return;\r\n\r\n        try {\r\n            function VolumeControlAudio(src) {\r\n                const element = arguments.length > 0\r\n                    ? new nativeAudioConstructor(src)\r\n                    : new nativeAudioConstructor();\r\n                return registerMediaElement(element);\r\n            }\r\n\r\n            Object.setPrototypeOf(VolumeControlAudio, nativeAudioConstructor);\r\n            VolumeControlAudio.prototype = nativeAudioConstructor.prototype;\r\n\r\n            Object.defineProperty(VolumeControlAudio, \"__volumeControlPatched\", {\r\n                value: true,\r\n                configurable: true,\r\n                enumerable: false\r\n            });\r\n\r\n            window.Audio = VolumeControlAudio;\r\n        } catch (e) {\r\n            log(`Audio constructor patch failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    function patchElementCreation() {\r\n        if (!window.Document || window.Document.prototype.__volumeControlCreateElementPatched) return;\r\n\r\n        try {\r\n            window.Document.prototype.createElement = function patchedCreateElement() {\r\n                const element = nativeCreateElement.apply(this, arguments);\r\n                return registerMediaElement(element);\r\n            };\r\n\r\n            if (nativeCreateElementNS) {\r\n                window.Document.prototype.createElementNS = function patchedCreateElementNS() {\r\n                    const element = nativeCreateElementNS.apply(this, arguments);\r\n                    return registerMediaElement(element);\r\n                };\r\n            }\r\n\r\n            Object.defineProperty(window.Document.prototype, \"__volumeControlCreateElementPatched\", {\r\n                value: true,\r\n                configurable: true,\r\n                enumerable: false\r\n            });\r\n        } catch (e) {\r\n            log(`createElement patch failed: ${e && e.message}`);\r\n        }\r\n    }\r\n\r\n    // Post a message from the page hook back to the content script (reverse\r\n    // direction of the normal bridge flow).\r\n    function postToContentScript(command, extra = {}) {\r\n        try {\r\n            if (!bridgeToken) return;\r\n            window.postMessage({\r\n                source: BRIDGE_TARGET,\r\n                target: BRIDGE_SOURCE,\r\n                token: bridgeToken,\r\n                command,\r\n                ...extra\r\n            }, \"*\");\r\n            return true;\r\n        } catch (e) {\r\n            log(`postToContentScript (${command}) failed: ${e && e.message}`);\r\n            return false;\r\n        }\r\n    }\r\n\r\n    function notifyPageActivity() {\r\n        if (pageActivityAnnounced || !state.extensionActive || !state.enabled) return;\r\n        if (postToContentScript(\"pageActivity\")) pageActivityAnnounced = true;\r\n    }\r\n\r\n    function hasAudioActivity() {\r\n        return mediaElements.size > 0 || destinationConnections.size > 0 || graphs.size > 0;\r\n    }\r\n\r\n    function patchSpaNavigation() {\r\n        const history = window.history;\r\n        if (!history) return;\r\n\r\n        const notify = () => {\r\n            Promise.resolve().then(() => {\r\n                postToContentScript(\"locationChanged\", { href: window.location.href });\r\n            });\r\n        };\r\n        spaNavigationNotify = notify;\r\n\r\n        for (const method of [\"pushState\", \"replaceState\"]) {\r\n            const original = method === \"pushState\" ? nativeHistoryPushState : nativeHistoryReplaceState;\r\n            if (typeof original !== \"function\") continue;\r\n            history[method] = function patchedHistoryMethod() {\r\n                // Native History methods require a History receiver. Third-party\r\n                // wrappers can invoke this function with an invalid receiver.\r\n                const result = Reflect.apply(original, history, arguments);\r\n                notify();\r\n                return result;\r\n            };\r\n        }\r\n\r\n        window.addEventListener(\"popstate\", notify, { passive: true });\r\n        window.addEventListener(\"hashchange\", notify, { passive: true });\r\n\r\n    }\r\n\r\n    function deletePatchMarker(target, key) {\r\n        if (!target) return;\r\n        try { delete target[key]; } catch (e) {}\r\n    }\r\n\r\n    function restorePatchedPageApis() {\r\n        stopMaintenanceTimers();\r\n\r\n        // Only restore a method when OUR wrapper is still installed. If the page\r\n        // replaced it after us, leave the page's newer implementation alone.\r\n        if (AudioNodePrototype) {\r\n            const ownsConnect = Boolean(AudioNodePrototype.connect && AudioNodePrototype.connect.name === \"patchedConnect\");\r\n            const ownsDisconnect = Boolean(!nativeDisconnect || (AudioNodePrototype.disconnect && AudioNodePrototype.disconnect.name === \"patchedDisconnect\"));\r\n            if (ownsConnect && nativeConnect) AudioNodePrototype.connect = nativeConnect;\r\n            if (ownsDisconnect && nativeDisconnect) AudioNodePrototype.disconnect = nativeDisconnect;\r\n            if (ownsConnect && ownsDisconnect) deletePatchMarker(AudioNodePrototype, \"__volumeControlPatched\");\r\n        }\r\n\r\n        if (window.HTMLMediaElement && window.HTMLMediaElement.prototype) {\r\n            const proto = window.HTMLMediaElement.prototype;\r\n            const volumeDescriptor = Object.getOwnPropertyDescriptor(proto, \"volume\");\r\n            const ownsVolume = Boolean(volumeDescriptor && volumeDescriptor.set && volumeDescriptor.set.name === \"patchedVolumeSetter\");\r\n            if (ownsVolume && nativeVolumeDescriptor) Object.defineProperty(proto, \"volume\", nativeVolumeDescriptor);\r\n            const srcObjectDescriptor = Object.getOwnPropertyDescriptor(proto, \"srcObject\");\r\n            const ownsSrcObject = Boolean(srcObjectDescriptor && srcObjectDescriptor.set && srcObjectDescriptor.set.name === \"patchedSrcObjectSetter\");\r\n            if (ownsSrcObject && nativeSrcObjectDescriptor) Object.defineProperty(proto, \"srcObject\", nativeSrcObjectDescriptor);\r\n            const ownsPlay = Boolean(proto.play && proto.play.name === \"patchedPlay\");\r\n            if (ownsPlay && nativePlay) proto.play = nativePlay;\r\n            const ownsSetMediaKeys = Boolean(!nativeSetMediaKeys || (proto.setMediaKeys && proto.setMediaKeys.name === \"patchedSetMediaKeys\"));\r\n            const ownsWebkitSetMediaKeys = Boolean(!nativeWebkitSetMediaKeys || (proto.webkitSetMediaKeys && proto.webkitSetMediaKeys.name === \"patchedWebkitSetMediaKeys\"));\r\n            if (ownsSetMediaKeys && nativeSetMediaKeys) proto.setMediaKeys = nativeSetMediaKeys;\r\n            if (ownsWebkitSetMediaKeys && nativeWebkitSetMediaKeys) proto.webkitSetMediaKeys = nativeWebkitSetMediaKeys;\r\n            if (ownsVolume) deletePatchMarker(proto, \"__volumeControlVolumePatched\");\r\n            if (ownsSrcObject) deletePatchMarker(proto, \"__volumeControlSrcObjectPatched\");\r\n            if (ownsPlay) deletePatchMarker(proto, \"__volumeControlPlayPatched\");\r\n            if (ownsSetMediaKeys && ownsWebkitSetMediaKeys) deletePatchMarker(proto, \"__volumeControlSetMediaKeysPatched\");\r\n        }\r\n\r\n        if (window.Audio && window.Audio.name === \"VolumeControlAudio\" && nativeAudioConstructor) {\r\n            window.Audio = nativeAudioConstructor;\r\n        }\r\n\r\n        if (DocumentPrototype) {\r\n            const ownsCreateElement = Boolean(DocumentPrototype.createElement && DocumentPrototype.createElement.name === \"patchedCreateElement\");\r\n            const ownsCreateElementNS = Boolean(!nativeCreateElementNS || (DocumentPrototype.createElementNS && DocumentPrototype.createElementNS.name === \"patchedCreateElementNS\"));\r\n            if (ownsCreateElement && nativeCreateElement) DocumentPrototype.createElement = nativeCreateElement;\r\n            if (ownsCreateElementNS && nativeCreateElementNS) DocumentPrototype.createElementNS = nativeCreateElementNS;\r\n            if (ownsCreateElement && ownsCreateElementNS) deletePatchMarker(DocumentPrototype, \"__volumeControlCreateElementPatched\");\r\n        }\r\n\r\n        if (NavigatorPrototype &&\r\n            NavigatorPrototype.requestMediaKeySystemAccess &&\r\n            NavigatorPrototype.requestMediaKeySystemAccess.name === \"patchedRequestMediaKeySystemAccess\" &&\r\n            nativeRequestMediaKeySystemAccess) {\r\n            NavigatorPrototype.requestMediaKeySystemAccess = nativeRequestMediaKeySystemAccess;\r\n            deletePatchMarker(NavigatorPrototype, \"__volumeControlRmksaPatched\");\r\n        }\r\n\r\n        if (MediaKeySystemAccessPrototype &&\r\n            MediaKeySystemAccessPrototype.createMediaKeys &&\r\n            MediaKeySystemAccessPrototype.createMediaKeys.name === \"patchedCreateMediaKeys\" &&\r\n            nativeCreateMediaKeys) {\r\n            MediaKeySystemAccessPrototype.createMediaKeys = nativeCreateMediaKeys;\r\n            deletePatchMarker(MediaKeySystemAccessPrototype, \"__volumeControlCmkPatched\");\r\n        }\r\n\r\n        if (window.history) {\r\n            const ownsPushState = Boolean(window.history.pushState && window.history.pushState.name === \"patchedHistoryMethod\");\r\n            const ownsReplaceState = Boolean(window.history.replaceState && window.history.replaceState.name === \"patchedHistoryMethod\");\r\n            if (ownsPushState && nativeHistoryPushState) window.history.pushState = nativeHistoryPushState;\r\n            if (ownsReplaceState && nativeHistoryReplaceState) window.history.replaceState = nativeHistoryReplaceState;\r\n        }\r\n        if (spaNavigationNotify) {\r\n            window.removeEventListener(\"popstate\", spaNavigationNotify);\r\n            window.removeEventListener(\"hashchange\", spaNavigationNotify);\r\n            spaNavigationNotify = null;\r\n        }\r\n\r\n        if (gestureListenersInstalled) {\r\n            document.removeEventListener(\"pointerdown\", resumeMediaContextOnGesture, true);\r\n            document.removeEventListener(\"keydown\", resumeMediaContextOnGesture, true);\r\n            gestureListenersInstalled = false;\r\n        }\r\n\r\n        for (const element of Array.from(mediaElements)) {\r\n            if (!mediaRoutes.has(element)) {\r\n                detachMediaElementListeners(element);\r\n                mediaElements.delete(element);\r\n            }\r\n        }\r\n\r\n        hooksInstalled = false;\r\n    }\r\n\r\n    function handleBridgeMessage(event) {\r\n        if (event.source !== window) return;\r\n\r\n        const data = event.data;\r\n        if (!data || data.source !== BRIDGE_SOURCE || data.target !== BRIDGE_TARGET) return;\r\n\r\n        if (!bridgeToken) {\r\n            if ((data.command !== \"setState\" && data.command !== \"heartbeat\") ||\r\n                typeof data.token !== \"string\" || data.token.length < 24) return;\r\n            bridgeToken = data.token;\r\n        } else if (data.token !== bridgeToken) {\r\n            if (!state.extensionActive &&\r\n                (data.command === \"setState\" || data.command === \"heartbeat\") &&\r\n                typeof data.token === \"string\" && data.token.length >= 24) {\r\n                bridgeToken = data.token;\r\n            } else {\r\n                return;\r\n            }\r\n        }\r\n\r\n        // Handle heartbeat from the content script. If the content script is\r\n        // unloaded (extension disabled/updated), the heartbeat stops and we\r\n        // restore native audio behavior.\r\n        if (data.command === \"heartbeat\") {\r\n            lastHeartbeat = Date.now();\r\n            if (!state.extensionActive) {\r\n                state.extensionActive = true;\r\n                log(\"Extension reconnected — requesting current state\");\r\n                // Request a fresh state sync from the content script. Our state\r\n                // was reset to defaults by restoreNativeBehavior, and the content\r\n                // script's syncPageAudioHook would skip if it thinks nothing changed.\r\n                postToContentScript(\"requestState\");\r\n            }\r\n            return;\r\n        }\r\n\r\n        if (data.command !== \"setState\") return;\r\n\r\n        // An old content script must not overwrite a newer page hook state.\r\n        // This validates protocol compatibility, not page-script authenticity:\r\n        // MAIN-world scripts can still observe window.postMessage traffic.\r\n        if (data.version !== undefined && data.version !== BRIDGE_VERSION &&\r\n            data.version !== BRIDGE_VERSION - 1) {\r\n            log(`Ignoring incompatible bridge state v${data.version}; expected v${BRIDGE_VERSION}`);\r\n            return;\r\n        }\r\n        if (typeof data.dB !== \"number\" || !Number.isFinite(data.dB) ||\r\n            typeof data.enabled !== \"boolean\" || typeof data.mono !== \"boolean\" ||\r\n            typeof data.muted !== \"boolean\" ||\r\n            (data.normalizerEnabled !== undefined && typeof data.normalizerEnabled !== \"boolean\")) {\r\n            log(\"Ignoring malformed bridge control state\");\r\n            return;\r\n        }\r\n\r\n        if (data.handshake === true && !hookReadyAnnounced) {\r\n            hookReadyAnnounced = true;\r\n            postToContentScript(\"hookReady\");\r\n        }\r\n\r\n        lastHeartbeat = Date.now();\r\n        const wasNormalizing = state.extensionActive && state.enabled && state.normalizerEnabled;\r\n        const previousNormalizerMode = state.normalizerConfig && state.normalizerConfig.mode;\r\n        state.extensionActive = true;\r\n        state.enabled = data.enabled !== false;\r\n        state.dB = normalizeDb(data.dB);\r\n        state.mono = Boolean(data.mono);\r\n        state.muted = Boolean(data.muted);\r\n        state.normalizerEnabled = Boolean(data.normalizerEnabled);\r\n        state.normalizerConfig = normalizeNormalizerConfig(data.normalizerConfig);\r\n        const nowNormalizing = state.enabled && state.normalizerEnabled;\r\n        if (wasNormalizing !== nowNormalizing ||\r\n            (nowNormalizing && previousNormalizerMode !== state.normalizerConfig.mode)) {\r\n            // Re-enable at unity gain rather than replaying stale auto gain.\r\n            // Do this before reconnecting graphs/MediaElementSource nodes.\r\n            eachTrackedContext((context) => {\r\n                const graph = graphs.get(context);\r\n                if (graph) {\r\n                    graph.normalizerGainDb = 0;\r\n                    graph.musicLevelState = null;\r\n                    graph.meterPeakDb = -Infinity;\r\n                }\r\n            });\r\n            for (const element of mediaElements) {\r\n                const route = mediaRoutes.get(element);\r\n                if (route) {\r\n                    route.normalizerGainDb = 0;\r\n                    route.musicLevelState = null;\r\n                    route.meterPeakDb = -Infinity;\r\n                }\r\n            }\r\n        }\r\n        state.debugMode = Boolean(data.debugMode);\r\n        state.forceDrmCapture = Boolean(data.forceDrmCapture);\r\n        state.forceCorsCapture = Boolean(data.forceCorsCapture);\r\n        state.debugRouteMode = data.debugRouteMode === \"webaudio\" || data.debugRouteMode === \"native\"\r\n            ? data.debugRouteMode\r\n            : \"auto\";\r\n\r\n        if (state.enabled) {\r\n            ensurePageHooksInstalled();\r\n        } else {\r\n            stopMaintenanceTimers();\r\n        }\r\n\r\n        // Route or unroute depending on whether audio processing is needed.\r\n        if (pageAudioNeedsRoute()) {\r\n            routeRecordedDestinationConnections();\r\n            routeKnownAudioLibraries();\r\n        } else {\r\n            unrouteDestinationConnections();\r\n            unrouteHowlerGlobal();\r\n        }\r\n        applyStateToGraphs();\r\n        applyStateToMediaElements();\r\n        releasePreflightMediaMute();\r\n        if (!state.enabled) restorePatchedPageApis();\r\n    }\r\n\r\n    function restoreNativeBehavior() {\r\n        // Called when the content script heartbeat times out, indicating the\r\n        // extension has been disabled or updated. We can't truly un-patch the\r\n        // prototypes (other code may hold references), but we can make all\r\n        // patched functions transparent by setting state to disabled/unity and\r\n        // unrouting everything so the audio path is native.\r\n        log(\"Extension heartbeat lost — restoring native audio behavior\");\r\n        state.enabled = false;\r\n        state.dB = 0;\r\n        state.mono = false;\r\n        state.muted = false;\r\n        state.normalizerEnabled = false;\r\n        state.normalizerConfig = normalizeNormalizerConfig({});\r\n        state.forceDrmCapture = false;\r\n        state.forceCorsCapture = false;\r\n        state.debugRouteMode = \"auto\";\r\n        state.extensionActive = false;\r\n        pageActivityAnnounced = false;\r\n        stopMaintenanceTimers();\r\n\r\n        unrouteDestinationConnections();\r\n        unrouteHowlerGlobal();\r\n\r\n        for (const element of Array.from(mediaElements)) {\r\n            const route = mediaRoutes.get(element);\r\n            if (route && route.sourceKind === \"mediaStream\") {\r\n                // Native output and native controls must work after disconnect.\r\n                resetDirectMediaStreamRoute(element);\r\n                setNativeVolume(element, getMediaState(element).baseVolume);\r\n                continue;\r\n            }\r\n            if (route && isMediaPlaying(element) && isAudibleMediaElement(element)) {\r\n                // Once createMediaElementSource() has been called, the element's\r\n                // native output is permanently detached — its ONLY remaining\r\n                // audio path is source→gain→destination. releaseMediaRoute()\r\n                // would disconnect that path and mute a PLAYING element until\r\n                // its next media event, which can be minutes away on a long\r\n                // track. effectiveGain() is already 1.0 (extensionActive=false),\r\n                // so keep the route wired and pass audio through at unity.\r\n                try {\r\n                    setNativeVolume(element, route.muteNative ? 0 : getMediaState(element).baseVolume);\r\n                } catch (e) {\r\n                    log(`native volume restore failed: ${e && e.message}`);\r\n                }\r\n                wireMediaRoute(route);\r\n                continue;\r\n            }\r\n            releaseMediaRoute(element);\r\n        }\r\n\r\n        suspendMediaContextIfIdle();\r\n        restorePatchedPageApis();\r\n        bridgeToken = null;\r\n    }\r\n\r\n    function runRestrictionAudit() {\r\n        updatePageMediaRestriction();\r\n        for (const element of Array.from(mediaElements)) {\r\n            const entry = mediaState.get(element);\r\n            if (!entry || mediaRoutes.has(element)) continue;\r\n            if (isPendingEmeSuspect(element)) {\r\n                applyMediaElementState(element);\r\n                continue;\r\n            }\r\n            if (entry.lastFallbackWriteAt === undefined) continue;\r\n            if (!isMediaPlaying(element) || !isAudibleMediaElement(element)) continue;\r\n            const gain = effectiveGain();\r\n            const expected = Math.max(0, Math.min(1, entry.baseVolume * Math.min(gain, 1)));\r\n            if (Math.abs(readNativeVolume(element) - expected) > 0.02) applyMediaElementState(element);\r\n        }\r\n    }\r\n\r\n    function sweepDetachedMediaElements() {\r\n        for (const element of Array.from(mediaElements)) {\r\n            if (!element.isConnected && !isDetachedButAudible(element)) {\r\n                cleanupTrackedMediaElement(element);\r\n            }\r\n        }\r\n        setTimeout(suspendMediaContextIfIdle, 0);\r\n        if (!hasAudioActivity()) stopPeriodicMaintenanceTimers();\r\n    }\r\n\r\n\r\n    function computeSafeNormalizerGainDb(previousDb, sourceRmsDb, sourcePeakDb, config) {\r\n        // Fifth argument: per-route history. Sixth/seventh: debug logging and route label.\r\n        const history = arguments[4];\r\n        const diagnosticsEnabled = arguments[5] === true;\r\n        const diagnosticRoute = typeof arguments[6] === \"string\" ? arguments[6] : \"unknown\";\r\n        const previous = Number.isFinite(previousDb) ? previousDb : 0;\r\n        function logDiagnostic(desiredGainDb, appliedGainDb, stage = \"active\") {\r\n            if (!diagnosticsEnabled || !history || typeof console === \"undefined\" ||\r\n                typeof console.debug !== \"function\") return;\r\n            const now = Date.now();\r\n            if (Number.isFinite(history.lastDiagnosticAt) && now - history.lastDiagnosticAt < 95) return;\r\n            history.lastDiagnosticAt = now;\r\n            const roundDb = value => Number.isFinite(value) ? Number(value.toFixed(2)) : value;\r\n            console.debug(\"[Volume Control][Normalizer]\", {\r\n                route: diagnosticRoute,\r\n                mode: config.mode,\r\n                stage,\r\n                inputRmsDb: roundDb(sourceRmsDb),\r\n                inputPeakDb: roundDb(sourcePeakDb),\r\n                peakEnvelopeDb: roundDb(history.peakDb),\r\n                desiredGainDb: roundDb(desiredGainDb),\r\n                appliedGainDb: roundDb(appliedGainDb)\r\n            });\r\n        }\r\n        if (history && history.mode !== config.mode) {\r\n            history.mode = config.mode;\r\n            history.rmsDb = null;\r\n            history.peakDb = -Infinity;\r\n            history.peakHoldSamples = 0;\r\n            history.audibleSamples = 0;\r\n            history.silentSamples = 0;\r\n            history.lastDiagnosticAt = null;\r\n        }\r\n        // Digital silence is valid analyser data. Fail closed only on invalid measurements.\r\n        if (!Number.isFinite(sourceRmsDb) || Number.isNaN(sourcePeakDb) ||\r\n            sourcePeakDb === Infinity || (sourceRmsDb > -55 && !Number.isFinite(sourcePeakDb))) {\r\n            if (history) {\r\n                history.rmsDb = null;\r\n                history.peakDb = -Infinity;\r\n                history.peakHoldSamples = 0;\r\n                history.audibleSamples = 0;\r\n                history.silentSamples = 0;\r\n            }\r\n            logDiagnostic(0, 0, \"invalid-input\");\r\n            return 0;\r\n        }\r\n        if (sourceRmsDb <= -55) {\r\n            // Don't pump up a fade or gap. Preserve attenuation briefly, then clear boost history.\r\n            if (config.mode === \"music\" && history && history.audibleSamples > 0 &&\r\n                ++history.silentSamples < 30) {\r\n                logDiagnostic(previous, previous, \"silence-hold\");\r\n                return previous;\r\n            }\r\n            if (history) {\r\n                history.rmsDb = null;\r\n                history.peakDb = -Infinity;\r\n                history.peakHoldSamples = 0;\r\n                history.audibleSamples = 0;\r\n                history.silentSamples = 0;\r\n            }\r\n            const silentGain = config.mode === \"music\" ? Math.min(0, previous) : 0;\r\n            logDiagnostic(silentGain, silentGain, \"silence\");\r\n            return silentGain;\r\n        }\r\n    \r\n        if (config.mode === \"music\" && history) {\r\n            history.silentSamples = 0;\r\n            history.audibleSamples = Math.min(1000, (history.audibleSamples || 0) + 1);\r\n            if (!Number.isFinite(history.rmsDb)) history.rmsDb = sourceRmsDb;\r\n    \r\n            // Follow section changes promptly; gain smoothing below handles audible transitions.\r\n            // Loudness envelope: 350 ms attack for louder sections, 900 ms release for quieter ones.\r\n            const rmsTimeMs = sourceRmsDb > history.rmsDb ? 350 : 900;\r\n            history.rmsDb += (sourceRmsDb - history.rmsDb) *\r\n                (1 - Math.exp(-100 / rmsTimeMs));\r\n    \r\n            // Hold transient peaks for four seconds, then release by 1.5 dB/s.\r\n            // This envelope limits positive boost only; it must never add attenuation.\r\n            if (!Number.isFinite(history.peakDb) || sourcePeakDb >= history.peakDb) {\r\n                history.peakDb = sourcePeakDb;\r\n                history.peakHoldSamples = 40;\r\n            } else if (history.peakHoldSamples > 0) {\r\n                history.peakHoldSamples--;\r\n            } else {\r\n                history.peakDb = Math.max(sourcePeakDb, history.peakDb - 0.15);\r\n            }\r\n            const safeBoostDb = Math.max(0, Math.min(\r\n                config.maxBoostDb, config.ceilingDb - 2 - history.peakDb));\r\n            const rmsTargetDb = config.targetDb - history.rmsDb;\r\n            // Apply peak headroom only when the loudness target asks for positive gain.\r\n            const desiredTargetDb = rmsTargetDb > 0\r\n                ? Math.min(rmsTargetDb, safeBoostDb)\r\n                : rmsTargetDb;\r\n            const desired = Math.max(-32, Math.min(\r\n                desiredTargetDb, history.audibleSamples < 25 ? 0 : Infinity));\r\n    \r\n            // A fresh peak sheds unsafe positive boost immediately; it never demands attenuation.\r\n            const instantaneousBoostLimit = Math.max(0, config.ceilingDb - 2 - sourcePeakDb);\r\n            if (previous > 0 && instantaneousBoostLimit < previous) {\r\n                const applied = Math.max(-32, Math.min(desired, instantaneousBoostLimit));\r\n                logDiagnostic(desired, applied);\r\n                return applied;\r\n            }\r\n    \r\n            // Recover prior attenuation smoothly, but keep actual positive boost deliberately gradual.\r\n            const timeMs = desired < previous ? 1600 : previous < 0 && desired > previous && history.audibleSamples >= 25 ? 900 : 6000;\r\n            const applied = previous + (desired - previous) * (1 - Math.exp(-100 / timeMs));\r\n            logDiagnostic(desired, applied);\r\n            return applied;\r\n        }\r\n    \r\n        // Adaptive mode retains the original fast voice/video leveling behavior.\r\n        const rmsTarget = config.targetDb - sourceRmsDb;\r\n        const peakHeadroom = config.ceilingDb - 2 - sourcePeakDb;\r\n        const desired = Math.max(-32, Math.min(config.maxBoostDb, rmsTarget, peakHeadroom));\r\n        const applied = desired <= previous\r\n            ? desired\r\n            : previous + (desired - previous) * (1 - Math.exp(-100 / Math.max(100, config.responseMs)));\r\n        logDiagnostic(desired, applied);\r\n        return applied;\r\n    }\r\n\r\n    function sampleProcessor(processor) {\r\n        if (!processor || !processor.analyser || !processor.context || processor.context.state !== \"running\") {\r\n            return { peakDb: -Infinity, gainDb: processor && Number(processor.normalizerGainDb) || 0 };\r\n        }\r\n        const analyser = processor.analyser;\r\n        if (!processor.meterBuffer || processor.meterBuffer.length !== analyser.fftSize) {\r\n            processor.meterBuffer = new Float32Array(analyser.fftSize);\r\n        }\r\n        try {\r\n            analyser.getFloatTimeDomainData(processor.meterBuffer);\r\n        } catch (e) {\r\n            return { peakDb: -Infinity, gainDb: Number(processor.normalizerGainDb) || 0 };\r\n        }\r\n\r\n        let peak = 0;\r\n        for (let i = 0; i < processor.meterBuffer.length; i++) {\r\n            const sample = processor.meterBuffer[i];\r\n            const abs = Math.abs(sample);\r\n            if (abs > peak) peak = abs;\r\n        }\r\n\r\n        const peakDb = peak > 0.000001 ? 20 * Math.log10(peak) : -Infinity;\r\n        processor.meterPeakDb = peakDb;\r\n\r\n        // The output analyser supplies peak metering only; source RMS feeds AGC.\r\n        // Otherwise moving the user's slider changes detected loudness and\r\n        // the normalizer gradually cancels their requested gain adjustment.\r\n        let sourceRmsDb = -120;\r\n        let sourcePeakDb = -Infinity;\r\n        let sourceReadValid = false;\r\n        const sourceAnalyser = processor.inputAnalyser;\r\n        if (sourceAnalyser) {\r\n            if (!processor.inputBuffer || processor.inputBuffer.length !== sourceAnalyser.fftSize) {\r\n                processor.inputBuffer = new Float32Array(sourceAnalyser.fftSize);\r\n            }\r\n            try {\r\n                sourceAnalyser.getFloatTimeDomainData(processor.inputBuffer);\r\n                let sourceSum = 0;\r\n                let sourcePeak = 0;\r\n                for (let i = 0; i < processor.inputBuffer.length; i++) {\r\n                    const sample = processor.inputBuffer[i];\r\n                    if (!Number.isFinite(sample)) throw new Error(\"invalid source sample\");\r\n                    sourceSum += sample * sample;\r\n                    sourcePeak = Math.max(sourcePeak, Math.abs(sample));\r\n                }\r\n                const sourceRms = Math.sqrt(sourceSum / Math.max(1, processor.inputBuffer.length));\r\n                sourceRmsDb = sourceRms > 0.000001 ? 20 * Math.log10(sourceRms) : -120;\r\n                sourcePeakDb = sourcePeak > 0.000001 ? 20 * Math.log10(sourcePeak) : -Infinity;\r\n                sourceReadValid = true;\r\n            } catch (e) {}\r\n        }\r\n        const config = normalizeNormalizerConfig(state.normalizerConfig);\r\n        let gainDb = Number(processor.normalizerGainDb) || 0;\r\n        const previousGainDb = gainDb;\r\n        if (state.normalizerEnabled && state.extensionActive && state.enabled && !state.muted &&\r\n            !processor.limiterFallbackActive) {\r\n            gainDb = computeSafeNormalizerGainDb(gainDb, sourceReadValid ? sourceRmsDb : NaN,\r\n                sourceReadValid ? sourcePeakDb : NaN, config,\r\n                processor.musicLevelState || (processor.musicLevelState = {}), state.debugMode, \"page-audio\");\r\n        } else {\r\n            gainDb = 0;\r\n        }\r\n\r\n        if (Math.abs(gainDb) < 0.01) gainDb = 0;\r\n        processor.normalizerGainDb = gainDb;\r\n        configureLimiter(processor);\r\n\r\n        try {\r\n            const now = processor.context.currentTime;\r\n            const target = (processor.limiterFallbackActive\r\n                ? Math.min(1, effectiveGain())\r\n                : effectiveGain() * (state.normalizerEnabled ? dbToGain(gainDb) : 1)) *\r\n                mediaSourceGain(processor);\r\n            processor.gain.gain.cancelScheduledValues(now);\r\n            processor.gain.gain.setTargetAtTime(target, now, gainDb < previousGainDb ? 0.008 : 0.035);\r\n        } catch (e) {}\r\n\r\n        return { peakDb, gainDb };\r\n    }\r\n\r\n    function updateNormalizerAndMeter() {\r\n        if (!state.normalizerEnabled || !hasAnalyzableAudioRoute()) {\r\n            syncNormalizerMeterTimer();\r\n            return;\r\n        }\r\n        let peakDb = -Infinity;\r\n        let gainDb = 0;\r\n        let gainCount = 0;\r\n\r\n        eachTrackedContext((context) => {\r\n            const graph = graphs.get(context);\r\n            if (!graph) return;\r\n            const sample = sampleProcessor(graph);\r\n            if (Number.isFinite(sample.peakDb)) peakDb = Math.max(peakDb, sample.peakDb);\r\n            if (Number.isFinite(sample.gainDb)) {\r\n                gainDb += sample.gainDb;\r\n                gainCount++;\r\n            }\r\n        });\r\n\r\n        for (const element of Array.from(mediaElements)) {\r\n            const route = mediaRoutes.get(element);\r\n            if (!route || !route.outputConnected) continue;\r\n            const sample = sampleProcessor(route);\r\n            if (Number.isFinite(sample.peakDb)) peakDb = Math.max(peakDb, sample.peakDb);\r\n            if (Number.isFinite(sample.gainDb)) {\r\n                gainDb += sample.gainDb;\r\n                gainCount++;\r\n            }\r\n        }\r\n\r\n        postToContentScript(\"meterUpdate\", {\r\n            peakDb,\r\n            normalizerGainDb: gainCount ? gainDb / gainCount : 0\r\n        });\r\n    }\r\n\r\n    function hasAnalyzableAudioRoute() {\r\n        // A saved preference is not evidence of routable decoded samples.\r\n        if (state.debugRouteMode === \"native\") return false;\r\n        for (const element of mediaElements) {\r\n            const route = mediaRoutes.get(element);\r\n            if (route && route.outputConnected &&\r\n                route.context && route.context.state === \"running\" &&\r\n                isMediaPlaying(element)) return true;\r\n        }\r\n        for (const entry of destinationConnections) {\r\n            if (!entry.routed) continue;\r\n            const context = nodeFromRef(entry.contextRef);\r\n            if (context && context.state === \"running\" && graphs.has(context)) return true;\r\n        }\r\n        return false;\r\n    }\r\n\r\n    function syncNormalizerMeterTimer() {\r\n        const shouldRun = state.extensionActive && state.enabled && state.normalizerEnabled &&\r\n            hasAnalyzableAudioRoute();\r\n        if (!shouldRun) {\r\n            if (normalizerMeterTimerId !== null) clearInterval(normalizerMeterTimerId);\r\n            normalizerMeterTimerId = null;\r\n            return;\r\n        }\r\n        if (normalizerMeterTimerId === null) {\r\n            normalizerMeterTimerId = setInterval(updateNormalizerAndMeter, 100);\r\n        }\r\n    }\r\n\r\n    function startMaintenanceTimers() {\r\n        // Called on every state sync; update the meter separately even when\r\n        // the lower-frequency maintenance timers are already installed.\r\n        syncNormalizerMeterTimer();\r\n        if (!state.extensionActive || !state.enabled || !hasAudioActivity()) {\r\n            stopPeriodicMaintenanceTimers();\r\n            return;\r\n        }\r\n        notifyPageActivity();\r\n        if (maintenanceTimerIds.length) return;\r\n\r\n        let howlerPollCount = 0;\r\n        howlerPollId = setInterval(() => {\r\n            howlerPollCount++;\r\n            if (window.Howler) {\r\n                routeKnownAudioLibraries();\r\n                clearInterval(howlerPollId);\r\n                howlerPollId = null;\r\n            } else if (howlerPollCount >= 30) {\r\n                clearInterval(howlerPollId);\r\n                howlerPollId = null;\r\n            }\r\n        }, 1000);\r\n\r\n        maintenanceTimerIds = [\r\n            setInterval(sweepDeadDestinationConnections, 30000),\r\n            setInterval(runRestrictionAudit, 1000),\r\n            setInterval(sweepDetachedMediaElements, 30000),\r\n            setInterval(() => {\r\n                if (state.extensionActive && Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {\r\n                    restoreNativeBehavior();\r\n                }\r\n            }, 2000)\r\n        ];\r\n    }\r\n\r\n    function stopPeriodicMaintenanceTimers() {\r\n        if (normalizerMeterTimerId !== null) clearInterval(normalizerMeterTimerId);\r\n        normalizerMeterTimerId = null;\r\n        for (const id of maintenanceTimerIds) clearInterval(id);\r\n        maintenanceTimerIds = [];\r\n        if (howlerPollId !== null) {\r\n            clearInterval(howlerPollId);\r\n            howlerPollId = null;\r\n        }\r\n        pageActivityAnnounced = false;\r\n    }\r\n\r\n    function stopMaintenanceTimers() {\r\n        stopPeriodicMaintenanceTimers();\r\n        if (mediaObserver) {\r\n            mediaObserver.disconnect();\r\n            mediaObserver = null;\r\n        }\r\n    }\r\n\r\n    const resumeMediaContextOnGesture = () => {\r\n        if (state.extensionActive && state.enabled && mediaAudioContext) resumeContext(mediaAudioContext);\r\n    };\r\n\r\n    function ensurePageHooksInstalled() {\r\n        if (!hooksInstalled) {\r\n            patchAudioNodeRouting();\r\n            patchMediaVolume();\r\n            patchMediaSrcObject();\r\n            patchMediaPlayback();\r\n            patchAudioConstructor();\r\n            patchElementCreation();\r\n            patchEmeApi();\r\n            patchSpaNavigation();\r\n            hooksInstalled = true;\r\n\r\n            if (!gestureListenersInstalled) {\r\n                document.addEventListener(\"pointerdown\", resumeMediaContextOnGesture, { passive: true, capture: true });\r\n                document.addEventListener(\"keydown\", resumeMediaContextOnGesture, { passive: true, capture: true });\r\n                gestureListenersInstalled = true;\r\n            }\r\n        }\r\n\r\n        if (document.documentElement) scanMediaElements(document);\r\n        else document.addEventListener(\"DOMContentLoaded\", () => {\r\n            if (state.extensionActive && state.enabled) scanMediaElements(document);\r\n        }, { once: true });\r\n\r\n        if (!mediaObserver) mediaObserver = watchForInjectedMediaElements();\r\n        startMaintenanceTimers();\r\n    }\r\n\r\n    // Install a transparent AudioNode destination interceptor immediately at\r\n    // document_start. It records graphs created before async storage/profile\r\n    // resolution but does not reroute or alter gain until an authenticated\r\n    // setState enables this document. Excluded pages restore the native methods\r\n    // as soon as their disabled state arrives.\r\n    patchAudioNodeRouting();\r\n\r\n    window.addEventListener(\"message\", handleBridgeMessage);\r\n})();\r\n";
    // The extension's popup.css — the .vc-popup-scoped port (the real popup.css
    // targets html/body, which cannot match inside the shadow root below).
    var POPUP_CSS = "/* =============================================================\n   Volume Control popup — ported from the extension's popup.css\n   (v7.1) with two adaptations for the live preview:\n   1. Scoped under .vc-popup instead of html/body (420px width kept).\n   2. Dark mode via the .vc-popup-dark class (driven by the browser\n      mockup's theme toggle) instead of prefers-color-scheme, so the\n      demo can show the extension's real light/dark popup designs.\n   Everything else — slider ticks, switches, meter, notes, states —\n   is pixel-identical to the extension.\n   ============================================================= */\n\n.vc-popup {\n  width: 420px;\n  font-size: 18px;\n  margin: 0;\n  padding: 0;\n  font-family: \"Segoe UI\", Tahoma, sans-serif;\n  background-color: #fff;\n  color: #333;\n  box-sizing: border-box;\n}\n\n.vc-popup .hidden { display: none !important; }\n\n/* --- SLIDER STYLES (Cross-Browser Fix) --- */\n\n.vc-popup input[type=\"range\"] {\n  -webkit-appearance: none;\n  appearance: none;\n  --vc-range-steps: 64;\n  width: 100%;\n  height: 24px;\n  margin: 10px 0;\n  padding: 0;\n  background: transparent;\n  display: block;\n  cursor: pointer;\n}\n\n.vc-popup input[type=\"range\"]:focus { outline: none; }\n\n.vc-popup input[type=\"range\"]::-webkit-slider-runnable-track {\n  width: 100%;\n  height: 10px;\n  background-color: #e0e0e0;\n  background-image: repeating-linear-gradient(90deg, #bdbdbd, #bdbdbd 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n  border-radius: 5px;\n  border: 1px solid #d0d0d0;\n  margin-top: 7px;\n}\n\n.vc-popup input[type=\"range\"]::-webkit-slider-thumb {\n  -webkit-appearance: none;\n  height: 24px;\n  width: 10px;\n  background: #555;\n  border-radius: 3px;\n  margin-top: -8px;\n  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);\n}\n\n.vc-popup input[type=\"range\"]::-moz-range-track {\n  width: 100%;\n  height: 10px;\n  background-color: #e0e0e0;\n  background-image: repeating-linear-gradient(90deg, #bdbdbd, #bdbdbd 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n  border-radius: 5px;\n  border: 1px solid #d0d0d0;\n}\n\n.vc-popup input[type=\"range\"]::-moz-range-thumb {\n  height: 24px;\n  width: 10px;\n  background: #555;\n  border: none;\n  border-radius: 3px;\n  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);\n}\n\n/* --- TOGGLE SWITCH --- */\n.vc-popup .switch {\n  position: relative;\n  display: inline-block;\n  width: 40px;\n  height: 24px;\n  flex-shrink: 0;\n}\n\n.vc-popup .switch input { opacity: 0; width: 0; height: 0; }\n\n.vc-popup .slider {\n  position: absolute;\n  cursor: pointer;\n  top: 0; left: 0; right: 0; bottom: 0;\n  background-color: #ccc;\n  transition: 0.4s;\n  border-radius: 24px;\n}\n\n.vc-popup .slider:before {\n  position: absolute;\n  content: \"\";\n  height: 16px; width: 16px;\n  left: 4px; bottom: 4px;\n  background-color: white;\n  transition: 0.4s;\n  border-radius: 50%;\n}\n\n.vc-popup input:checked + .slider { background-color: #4CAF50; }\n.vc-popup input:checked + .slider:before { transform: translateX(16px); }\n\n/* --- TEXT & CONTROLS --- */\n.vc-popup #volume-text {\n  width: 3.5ch;\n  border: none;\n  background-color: transparent;\n  text-align: right;\n  font-size: 18px;\n  font-weight: bold;\n  color: #555;\n  padding: 0;\n  flex-shrink: 0;\n}\n\n.vc-popup .volume-limit-note {\n  margin: 2px 0 8px;\n  font-size: 12px;\n  line-height: 1.35;\n  color: #666;\n  text-align: center;\n}\n\n.vc-popup .settings {\n  font-size: 14px;\n  font-family: inherit;\n  color: #333;\n  background: transparent;\n  border: none;\n  padding: 0;\n  cursor: pointer;\n  margin: 0;\n  font-weight: normal;\n  text-decoration: none;\n  opacity: 0.9;\n  display: flex;\n  align-items: center;\n  height: 24px;\n}\n\n.vc-popup .settings:hover {\n  opacity: 1;\n  text-decoration: underline;\n  color: #000;\n}\n\n/* --- LAYOUT --- */\n.vc-popup .top-controls {\n  flex-direction: column;\n  width: 100%;\n  padding: 0 15px;\n  box-sizing: border-box;\n  margin-bottom: 15px;\n}\n\n.vc-popup #popup-content {\n  padding-top: 12px;\n}\n\n/* --- VOLUME ROW --- */\n.vc-popup .volume-row {\n  display: flex;\n  align-items: center;\n  position: relative;\n  width: 100%;\n  min-height: 28px;\n}\n\n.vc-popup .volume-row .volume-display {\n  position: absolute;\n  left: 50%;\n  transform: translateX(-50%);\n  display: flex;\n  align-items: baseline;\n  z-index: 1;\n}\n\n.vc-popup .volume-display .volume-unit {\n  font-size: 14px;\n  font-weight: normal;\n  color: #777;\n  margin-left: 2px;\n  user-select: none;\n}\n\n/* --- MUTE BUTTON --- */\n.vc-popup .mute-btn {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  background: transparent;\n  border: 1px solid #ccc;\n  border-radius: 4px;\n  padding: 3px 10px;\n  cursor: pointer;\n  font-family: inherit;\n  font-size: 14px;\n  color: #333;\n  height: 28px;\n  flex-shrink: 0;\n  margin-left: 0;\n  margin-right: auto;\n  transition: background-color 0.2s, border-color 0.2s, color 0.2s;\n}\n\n.vc-popup .mute-btn:hover {\n  background-color: #f0f0f0;\n  border-color: #999;\n}\n\n.vc-popup .mute-icon {\n  flex-shrink: 0;\n  fill: currentColor;\n}\n\n.vc-popup .mute-icon .wave-shape { display: block; }\n.vc-popup .mute-icon .mute-x { display: none; }\n\n.vc-popup .mute-btn.muted .wave-shape { display: none; }\n.vc-popup .mute-btn.muted .mute-x { display: block; }\n.vc-popup .mute-btn.muted .speaker-shape { fill: currentColor; }\n\n.vc-popup .mute-btn.muted {\n  background-color: #c62828;\n  border-color: #c62828;\n  color: #fff;\n}\n\n.vc-popup .mute-btn.muted:hover {\n  background-color: #d32f2f;\n  border-color: #d32f2f;\n}\n\n.vc-popup .mute-btn:focus-visible {\n  outline: 2px solid #4CAF50;\n  outline-offset: 2px;\n}\n\n.vc-popup .bot-controls {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  padding: 0 15px;\n  margin-bottom: 15px;\n}\n\n.vc-popup .left {\n  display: flex;\n  gap: 20px;\n  align-items: center;\n}\n\n.vc-popup .right {\n  display: flex;\n  gap: 20px;\n  align-items: center;\n}\n\n.vc-popup .switch-container {\n  display: flex;\n  align-items: center;\n  cursor: pointer;\n}\n\n.vc-popup .switch-container.is-disabled {\n  opacity: 0.45;\n  cursor: not-allowed;\n}\n\n.vc-popup .switch-container.is-disabled .slider,\n.vc-popup .switch-container.is-disabled .label-text {\n  cursor: not-allowed;\n}\n\n.vc-popup .label-text {\n  margin-left: 8px;\n  font-size: 14px;\n  user-select: none;\n  white-space: nowrap;\n  color: #333;\n}\n\n/* --- MESSAGES --- */\n.vc-popup .exclusion-message {\n  text-align: center;\n  padding: 15px;\n  color: #666;\n  width: 100%;\n  box-sizing: border-box;\n  background-color: #f9f9f9;\n  border-bottom: 1px solid #eee;\n  margin-bottom: 10px;\n  font-size: 0.9em;\n}\n\n.vc-popup .exclusion-title {\n  font-weight: 600;\n  color: #333;\n}\n\n.vc-popup .exclusion-detail {\n  margin-top: 6px;\n  font-size: 12px;\n  line-height: 1.35;\n  color: #666;\n}\n\n/* --- MUTED STATE --- */\n.vc-popup #popup-content.is-muted #volume-slider,\n.vc-popup #popup-content.is-muted #volume-text {\n  opacity: 0.45;\n  transition: opacity 0.2s;\n}\n.vc-popup #popup-content.is-muted #volume-slider {\n  cursor: not-allowed;\n}\n\n/* --- Normalizer + live peak meter --- */\n.vc-popup .normalizer-panel {\n  margin-top: 10px;\n  padding-top: 10px;\n  border-top: 1px solid rgba(127, 127, 127, 0.28);\n}\n\n.vc-popup .normalizer-header,\n.vc-popup .peak-meter-row {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n}\n\n.vc-popup .normalizer-header {\n  justify-content: space-between;\n  margin-bottom: 7px;\n}\n\n.vc-popup .normalizer-switch {\n  margin: 0;\n}\n\n.vc-popup .normalizer-gain,\n.vc-popup .peak-meter-text {\n  font-variant-numeric: tabular-nums;\n  white-space: nowrap;\n  font-size: 12px;\n}\n\n.vc-popup .normalizer-gain {\n  opacity: 0.8;\n}\n\n.vc-popup .peak-meter-row {\n  width: 100%;\n}\n\n.vc-popup .peak-meter {\n  position: relative;\n  flex: 1 1 auto;\n  height: 9px;\n  overflow: hidden;\n  border-radius: 999px;\n  background: rgba(127, 127, 127, 0.24);\n}\n\n.vc-popup .peak-meter-fill {\n  width: 0%;\n  height: 100%;\n  border-radius: inherit;\n  background: currentColor;\n  transition: width 90ms linear;\n}\n\n.vc-popup .peak-meter-ceiling {\n  position: absolute;\n  top: 0;\n  bottom: 0;\n  left: 98.3333%;\n  width: 1px;\n  background: currentColor;\n  opacity: 0.7;\n}\n\n.vc-popup .peak-meter-text {\n  min-width: 66px;\n  text-align: right;\n}\n\n.vc-popup .normalizer-note {\n  margin: 6px 0 0;\n  font-size: 11px;\n  line-height: 1.25;\n  opacity: 0.82;\n}\n\n.vc-popup .normalizer-panel.is-unavailable .normalizer-switch {\n  opacity: 0.48;\n  cursor: not-allowed;\n}\n.vc-popup .normalizer-panel.is-unavailable .normalizer-switch .slider {\n  cursor: not-allowed;\n}\n.vc-popup .normalizer-panel.is-unavailable .peak-meter-row {\n  opacity: 0.5;\n}\n\n.vc-popup .normalizer-details[hidden] { display: none !important; }\n.vc-popup .normalizer-detail-header { display: flex; justify-content: flex-end; margin: 0 0 6px; }\n.vc-popup .normalizer-panel .normalizer-header { margin-bottom: 0; }\n.vc-popup .normalizer-panel .normalizer-details { padding-top: 8px; }\n.vc-popup .normalizer-panel.is-unavailable .normalizer-note {\n  opacity: 1;\n}\n\n/* --- DARK MODE (class-driven port of the extension's media query) --- */\n.vc-popup.vc-popup-dark {\n  background-color: #202124;\n  color: #e8eaed;\n}\n\n.vc-popup.vc-popup-dark input[type=\"range\"]::-webkit-slider-runnable-track {\n  background-color: #4a4a4a;\n  border-color: #555;\n  background-image: repeating-linear-gradient(90deg, #666, #666 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n}\n\n.vc-popup.vc-popup-dark input[type=\"range\"]::-moz-range-track {\n  background-color: #4a4a4a;\n  border-color: #555;\n  background-image: repeating-linear-gradient(90deg, #666, #666 1px, transparent 1px, transparent calc(100% / var(--vc-range-steps)));\n}\n\n.vc-popup.vc-popup-dark input[type=\"range\"]::-webkit-slider-thumb { background: #a8c7fa; }\n.vc-popup.vc-popup-dark input[type=\"range\"]::-moz-range-thumb { background: #a8c7fa; }\n\n.vc-popup.vc-popup-dark .exclusion-message { background-color: #333; color: #ccc; border-color: #444; }\n.vc-popup.vc-popup-dark .exclusion-title { color: #e8eaed; }\n.vc-popup.vc-popup-dark .exclusion-detail { color: #bdc1c6; }\n.vc-popup.vc-popup-dark .volume-limit-note { color: #bdc1c6; }\n.vc-popup.vc-popup-dark .slider { background-color: #5f6368; }\n.vc-popup.vc-popup-dark input:checked + .slider { background-color: #8ab4f8; }\n.vc-popup.vc-popup-dark #volume-text { color: #e8eaed; }\n.vc-popup.vc-popup-dark .volume-display .volume-unit { color: #9aa0a6; }\n\n.vc-popup.vc-popup-dark .label-text { color: #e8eaed; }\n.vc-popup.vc-popup-dark .settings { color: #e8eaed; }\n.vc-popup.vc-popup-dark .settings:hover { color: #fff; }\n\n.vc-popup.vc-popup-dark .mute-btn {\n  border-color: #5f6368;\n  color: #e8eaed;\n}\n.vc-popup.vc-popup-dark .mute-btn:hover {\n  background-color: #2d2e31;\n  border-color: #8ab4f8;\n}\n.vc-popup.vc-popup-dark .mute-btn.muted {\n  background-color: #c62828;\n  border-color: #c62828;\n  color: #fff;\n}\n.vc-popup.vc-popup-dark .mute-btn.muted:hover {\n  background-color: #d32f2f;\n  border-color: #d32f2f;\n}\n\n/* --- STATE CLASSES --- */\n.vc-popup .excluded-site .top-controls,\n.vc-popup .excluded-site .left {\n  display: none !important;\n}\n.vc-popup .excluded-site .exclusion-message {\n  display: block !important;\n}\n.vc-popup .excluded-site .bot-controls {\n  justify-content: flex-end;\n}\n\n/* --- TOUCH DEVICES (popup.css `@media (hover: none) and (pointer: coarse)`) --- */\n/* Action popups are typically ~420px wide on DESKTOP too. A width-only\n   breakpoint incorrectly activates the Android rules there and collapses\n   the fixed desktop popup. Restrict responsive controls to touch-first\n   devices. */\n@media (hover: none) and (pointer: coarse) {\n  .vc-popup { width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; }\n  .vc-popup #popup-content { width: 100%; box-sizing: border-box; }\n  .vc-popup .top-controls { padding: 8px 12px 0; margin-bottom: 12px; }\n  .vc-popup .bot-controls { padding: 0 12px 12px; gap: 12px; flex-wrap: wrap; margin-bottom: 0; }\n  .vc-popup .left, .vc-popup .right { gap: 12px; flex-wrap: wrap; }\n  .vc-popup .right { margin-left: auto; }\n  .vc-popup .switch-container, .vc-popup .settings, .vc-popup .mute-btn { min-height: 44px; }\n  .vc-popup .switch-container { gap: 0; }\n  .vc-popup .switch { width: 44px; height: 28px; }\n  .vc-popup .slider { border-radius: 28px; }\n  .vc-popup .slider:before { width: 20px; height: 20px; }\n  .vc-popup input:checked + .slider:before { transform: translateX(16px); }\n  .vc-popup .settings { padding: 8px; }\n  .vc-popup .mute-btn { padding: 6px 10px; }\n  .vc-popup input[type=\"range\"] { height: 44px; margin: 4px 0 8px; touch-action: pan-y; }\n  .vc-popup input[type=\"range\"]::-moz-range-track { height: 12px; }\n  .vc-popup input[type=\"range\"]::-moz-range-thumb { width: 24px; height: 32px; border-radius: 7px; }\n  .vc-popup input[type=\"range\"]::-webkit-slider-thumb { width: 24px; height: 32px; margin-top: -11px; border-radius: 7px; }\n  .vc-popup #volume-text { font-size: 18px; min-height: 36px; }\n}\n";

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
    var MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
        'app', 'biz', 'co', 'com', 'dev', 'edu', 'gov', 'info', 'int', 'io',
        'mil', 'name', 'net', 'org', 'tv', 'uk', 'xyz',
        'ac.uk', 'co.in', 'co.jp', 'co.kr', 'co.nz', 'co.uk', 'com.au', 'com.br',
        'com.cn', 'com.hk', 'com.mx', 'com.sg', 'com.tr', 'com.tw', 'edu.au',
        'gov.au', 'gov.uk', 'net.au', 'net.uk', 'org.au', 'org.uk', 'github.io'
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
    function wildcardToRegExp(pattern, seg) {
        // Query wildcard matching (path wildcards use wildcardPathToRegExp).
        var body = pattern.split('*').map(function (part) {
            return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }).join(seg);
        return new RegExp('^' + body + '$');
    }
    function wildcardPathToRegExp(pattern) {
        var includesBase = pattern.endsWith('/*');
        var source = includesBase ? pattern.slice(0, -2) : pattern;
        var body = source.split('*').map(function (part) {
            return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }).join('.*');
        return new RegExp('^' + body + (includesBase ? '(?:/.*)?' : '') + '$');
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
                    if (!wildcardPathToRegExp(parts.path).test(path)) {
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
                    if (!wildcardToRegExp(parts.query, '.*').test(q)) return false;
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
                    if (!wildcardPathToRegExp(saved.path).test(current.path)) return false;
                } else if (current.path !== saved.path && !current.path.startsWith(saved.path + '/')) {
                    return false;
                }
            } catch (e) { return false; }
        }
        if (!saved.query) return true;
        try {
            if (saved.query.indexOf('*') !== -1) {
                return wildcardToRegExp(saved.query, '.*').test(current.query || '');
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
    var engineRestriction = '';      // hook aggregate: '' | 'restricted' | 'cross-origin'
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
    function currentLimitation() {
        // The MAIN-world hook can report only 'restricted'/'cross-origin'
        // (route-failed is invisible from the controller). Force native is a
        // route POLICY, not a capability verdict (cs.js:600-605): it clamps
        // maxDb to 0, but a more informative DRM/CORS verdict outranks it.
        // Unknown reasons fall back to BOOST_LIMIT_NOTES.fallback.
        var reason = isLimitReasonBypassed(engineRestriction) ? '' : engineRestriction;
        if (!reason && effectiveDebugConfig().debugRouteMode === 'native') reason = 'native-route';
        if (!reason) return { reason: '', note: '', boostLimited: false, maxDb: MAX_DB };
        return {
            reason: reason,
            note: BOOST_LIMIT_NOTES[reason] || BOOST_LIMIT_NOTES.fallback,
            boostLimited: true,
            maxDb: 0
        };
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
        // The gain actually applied: the requested value clamped by the
        // current media limitation (cs.js normalizeDbForCurrentMedia).
        return Math.min(state.dB, currentLimitation().maxDb);
    }

    // ============================================================= bridge
    var PAGE_BRIDGE_TOKEN = makeToken();
    var engineReady = false;
    var engineReadyPoll = null;

    function currentState() {
        return {
            enabled: state.enabled,
            dB: appliedDb(),        // the hook receives the clamped value (cs.js)
            mono: state.mono,
            muted: state.muted,
            normalizerEnabled: state.normalizerEnabled,
            normalizerConfig: normalizerConfig,
            debugMode: effectiveDebugConfig().debugMode,
            forceDrmCapture: effectiveDebugConfig().forceDrmCapture,
            forceCorsCapture: effectiveDebugConfig().forceCorsCapture,
            debugRouteMode: effectiveDebugConfig().debugRouteMode
        };
    }

    function sendState() {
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
        if (event.source !== window) return;
        var data = event.data;
        if (!data || data.source !== BRIDGE_TARGET || data.target !== BRIDGE_SOURCE) return;
        if (data.token !== PAGE_BRIDGE_TOKEN) return;

        if (data.command === 'hookReady') {
            engineReady = true;
            if (engineReadyPoll !== null) clearInterval(engineReadyPoll);
            engineReadyPoll = null;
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
            engineRestriction = data.restriction === 'restricted' ? 'restricted'
                : data.restriction === 'cross-origin' ? 'cross-origin' : '';
            sendState();       // the applied gain may need re-clamping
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
        // background.js setVolume: the REQUESTED value is kept (and
        // remembered) even while media limits clamp the applied gain.
        state.dB = normalizeDb(db);
        persistSite();
        sendState();
        notifyUI();
    }
    function bumpVolume(delta) {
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
        state.muted = !state.muted;
        persistSite();
        sendState();
        notifyUI();
    }
    function toggleMono() {
        // popup.js guards the disabled switch (mono is unavailable while a
        // boost-limit verdict or the native-route policy is active)
        if (!monoAvailability().available) return;
        state.mono = !state.mono;
        persistSite();
        sendState();
        notifyUI();
    }
    function toggleNormalizer() {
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
        sendState();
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
                gmKeys().forEach(function (k) { store.del(k); n++; });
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
        '      <div class="vc-adv-row vc-adv-about"><span>About Volume Control <strong>v7.1.14</strong></span>' +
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
