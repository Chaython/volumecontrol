# Changelog

## V7.1 — Matching, privacy, and release hardening (December 2026)

> 🎄 **Merry Christmas!** Thank you to everyone who used, reported bugs in, starred, or contributed to Volume Control this year — every report, test, and pull request made this release possible. Wishing you a happy holiday and a louder, cleaner-sounding new year. — Chaython

- Made path wildcards recursive in both the extension and userscript; a trailing `/*` also matches its base path.
- Skip both content scripts in Cloudflare Turnstile's `challenges.cloudflare.com` frame so the page-world audio hooks cannot interfere with the challenge widget.
- Reject common public suffix roots in access lists and avoid treating prototype-named hosts as inherited object properties.
- Removed the persistent page-world hook marker, dropped periodic page-state resyncs, and start heavy maintenance timers (meter, sweeps, restriction audit, Howler poll) only after audio or WebAudio activity.
- Restrict host permissions to HTTP(S) and local files, validate top-frame SPA URL updates, and choose Promise- versus callback-style browser APIs by browser namespace.
- Pin workflow actions to commit SHAs, scope write permissions to release jobs, and add release environments that can be configured with reviewer/branch protections.
- Make this file the canonical release history; the README links here instead of duplicating old patch notes.
- The Tampermonkey userscript's "Reset all data" now deletes only the extension's own GM storage keys — the `vc-site:`, `vc-normalizer:`, `vc-debug:`, and `vc-excluded:` prefixes plus an allowlisted set of exact keys — instead of every GM key on the domain, which could destroy other userscripts' data.
- Added a CI gate (scripts/validate-built-manifest.mjs) that validates each built Chrome and Firefox manifest carries a schema-valid background section for its target browser (chrome: service_worker only; firefox: non-empty scripts array), with a built-in self-test, catching an invalid background declaration before it can ship.
- Hardened the background service worker's runtime.onMessage listener to reject messages from other extensions via sender authorization, closing a cross-extension privilege-escalation path that could mutate per-site volume/normalizer/debug settings and access lists; added VM-harness regression tests for foreign, own, and absent sender cases.
- The options page now re-syncs the remembered-sites list when a rename targets an entry another writer already renamed or removed (the background's "missing" result), instead of leaving a phantom rename that silently reverts on the next refresh.
- The action popup's periodic state poll now repaints the volume slider and dB readout — guarded by the existing mid-drag generation counters — so an out-of-band volume change (hotkey, another UI) no longer leaves a stale display that the next drag or wheel would commit and silently revert.
- The page-audio hook now registers media inside shadow roots via `Element.prototype.attachShadow` hooking and one-time install scanning (without a 1s full-DOM scan), disconnecting shadow observers on teardown so DRM players built with `innerHTML`/`attachShadow` are caught even on otherwise idle pages; the hook also re-publishes its verdict on `setState` when it was published before the bridge token was adopted, and the Tampermonkey popup re-reads the published verdict from the DOM on refresh, so the slider clamps to 0 dB on DRM sites instead of showing the full range.
- Access-list removal now matches both the raw and normalized entry values while still rejecting empty input, so both non-normalized variants and legacy stored entries can be removed cleanly.
- Hardened the content-script to page-script audio bridge against token hijacking: the page hook adopts its shared token only via a valid handshake (`setState` + `handshake: true` + `token`) and rejects mismatched handshakes while active; protection flags such as `forceDrmCapture` are honored only after authentication; `setState` continues posting with `"*"` so `about:blank`, `srcdoc`, and sandboxed frames (where `location.origin` is `"null"`) still receive settings.
- The Tampermonkey userscript now retries engine injection after a definitive dual failure (both inline and sandbox injection failed): a bounded, deferred retry (up to 3 attempts, triggered by a user gesture, a page visibility/focus change, or a backoff timer) re-runs bootEngine, relying on the engine's install guard so a retry can never install a second live engine.
- The content script's applyState sweep now schedules the existing bounded reconnect retry when reconnecting an isolated captured source fails, so hooked media that drops after an AudioContext close or a transient connect failure is recovered instead of staying stranded until an unrelated event resyncs it.
- The page-audio hook keeps `mediaRoutes` entries intact during `cleanupTrackedMediaElement` (since `createMediaElementSource` can only be called once per element and `mediaRoutes` is a `WeakMap`), preventing silent replay after a detached element is swept and played again.
- The page-audio hook now patches HTMLMediaElement.clearMediaKeys alongside setMediaKeys (and restores it on teardown): on Gecko (Firefox), detaching keys now clears the stale keys-attached marker so a reused element can't misroute keyless DRM, while on Chromium the wrapper purely delegates to the native method (keeping DRM restriction sticky by design).
- The page-audio hook now purges destination-routing entries whose AudioContext has died during the route and unroute passes, instead of leaving them to the 30-second backstop sweep; this stops stale entries from keeping the audio-activity check true and blocking the maintenance/watchdog timers from idle-stopping, and avoids touching dead contexts.
- Heavy maintenance timers (meter, sweeps, restriction audit, Howler poll) run only during audio or WebAudio activity, while the lightweight `hookReady` heartbeat and watchdog remain active on connected tabs (stopping on disable/blocklist) so an idle tab recovers cleanly if the extension reloads without locking out the new bridge token.
- CI: the real-site playback probes now also re-run on Tampermonkey userscript-edition (`tampermonkey/**`) and builder (`scripts/build-userscript.mjs`) changes, not just the extension sources.

### True-peak limiter (opt-in)

- Exposed the experimental true-peak limiter as an explicit opt-in setting; it remains disabled by default and applies only to the isolated compatibility audio route.
- Route through the AudioWorklet only after the module and processor initialize successfully. If module loading, processor creation, or runtime processing fails, mark the experiment failed and recover through the existing compressor-protected route rather than leaving the route disconnected or sending boosted audio unprotected.
- Keep the MAIN-world/page-managed route on the existing compressor path; the experimental limiter is not advertised as globally active or as certified BS.1770 true-peak protection.
- Preserve the existing lookahead DSP and regression tests for opt-in defaults, AudioWorklet routing, ceiling updates, and failure fallback.

### Tampermonkey edition

- Added the Tampermonkey userscript edition in the root `tampermonkey/` folder, generated from the real `page-audio-hook.js` engine and popup CSS by `scripts/build-userscript.mjs`, with a build-freshness check and a dedicated userscript CI workflow so the published copies can never silently go stale.
- Fixed the floating GUI (visible popup, corner margins, first-run intro) and fixed floating-button drag tracking, including a drag-sync regression test for the line-array `ENGINE_SOURCE` embed.
- Fixed CSP injection and resilient floating UI on Edge, including a fallback popup that stays interactive when page styles are blocked, and made the overlay Trusted Types-safe on strict sites.
- Added an overlay visibility (hide) toggle with a floating close ball on the popup's top-right corner, plus `Alt+Shift+H` to show or hide the overlay; the hide control lives outside the switch rows so it no longer pushes them around.
- Fixed SPA `History` receiver binding in the userscript so navigation hooks keep working on single-page sites.
- Added a minified release asset (`volume-control.min.user.js`) and a latest-release README link; the userscript now embeds its engine and CSS as line arrays rather than single-line JSON, so Greasy Fork does not flag it as minified code.
- Documented the edition in `tampermonkey/README.md` (including Edge injection troubleshooting), with a Greasy Fork-compatible description in `GREASYFORK.md`.

### Website and stats

- Replaced the stats dashboard with a live-preview website and refreshed the demo playground, samples, and dev workspace; the homepage now embeds the real extension popup with isolated interactions.
- Hardened statistics data loading with source fallback and a source-fallback parse fix; the static export now defaults to localStorage stats mode.

### CI and release

- Expanded CI across supported Node versions with scheduled browser checks, and added a userscript freshness gate plus EME/DRM playback simulation tests (including a Gecko key-detach lifecycle test).
- Restored daily prereleases with the userscript asset and pinned the build toolchain; fixed the Chromium extension-worker discovery and functional-smoke options-page launch.
- Revived the stale managed-attr regression suite (scripts/test-managed-attr-race.mjs): re-derived its harness tests against the current fixed-name design (cs.js and the hook share the vcManaged attribute, hostile managedAttrName values are never adopted, DRM elements stay unrouted) and wired it back into npm test.

## V7.0 — First stable release with audio normalization (October 2026)

**Release status:** V7.0 is the first non-prerelease published build to include audio-normalization functionality. Normalization was developed and refined in earlier prerelease builds; the V6.16–V6.23 notes below describe that development history, not earlier stable releases with normalization.

- Changed Music-mode RMS tracking from multi-second lag to a 350 ms attack for louder sections and a 900 ms release for quieter sections, while keeping positive automatic boost gradual.
- Made the peak-headroom rule explicitly limit positive boost only; the peak envelope cannot independently request negative gain.
- Added a faster, smooth return from existing attenuation toward unity after the initial 2.5-second warm-up, while preserving protective attenuation across dramatic pauses and retaining immediate reduction of unsafe positive boost after a fresh peak.
- Added per-route, debug-mode diagnostics at approximately 100 ms intervals for input RMS, input sample peak, peak envelope, desired gain, and applied gain in both the MAIN-world and isolated fallback controllers.
- Added regression coverage for peak independence, quiet-section recovery, diagnostic fields, and preserving attenuation during warm-up and silence.

This changelog summarizes the first stable release containing normalization (V7.0), plus the prerelease development history from **V6.16 through V6.23**. Those earlier entries document prerelease work and should not be read as stable published releases containing normalization. Individual commits provide implementation detail.

## V6.16–V6.23 — Changes through October 2026

### Audio engine and normalization
- Added opt-in per-site audio normalization with a global default and independent site overrides.
- Decoupled normalization's source-loudness analysis from the manual volume slider, so manual adjustments no longer distort the normalizer's input measurement.
- Added and refined output peak metering, gain reporting, configurable normalization response, and safety-limiter behavior.
- Hardened gain-routing recovery: clamp previously boosted gain before fallback reconnection, avoid reconnecting unprotected audio when gain clamps fail, and keep failed routes retryable.
- Improved fallback attenuation and cleanup, including live exclusion cleanup and Bluetooth/audio-context lifecycle handling.

### Media controls and compatibility
- Fixed native HTML media volume sliders when isolated fallback attenuation is active.
- Preserve native volume changes made while media is paused and process mute-only `volumechange` events.
- Preserve website-owned mute state separately from extension-controlled mute.
- Preserve startup mute intent and native volume/mute controls for direct WebRTC MediaStream players.
- Continue updating detached isolated media where required and safely restore inactive fallback volume.
- Keep volume, mono, and mute through playlist and SPA transitions when Remember is disabled; a full reload or new tab still starts with defaults.
- Added mouse-wheel volume adjustment and fixed pause/play behavior.
- Improved DRM/cross-origin restriction handling and conservative fallback behavior.

### Settings, UX, and persistence
- Improved per-site and per-path settings isolation and remembered-site behavior.
- Improved blocklist path matching, legacy exclusion migration/cleanup, and popup feedback for blocked pages.
- Refined popup/options controls, normalization preferences, keyboard shortcuts, accessibility, and state synchronization.

### Testing, CI, and releases
- Added broad automated regression coverage for audio graph routing, gain safety, mute transitions, native player sliders, paused media, WebAudio, WebRTC, and fallback recovery.
- Added real decoded MP3/MP4 playback tests and playlist-like source-transition checks; test results distinguish verified playback from inconclusive public-site/headless playback.
- Added Chromium and Firefox smoke tests, including temporary-installed-extension checks and tests against the actual minified package output.
- Added clean Chrome/Firefox packaging, daily prerelease automation, release validation, and Firefox AMO submission workflow safeguards.
- Improved CI summaries and avoided redundant browser CI runs on feature-branch pushes.

### Earlier changes since V6.16
- Added browser volume hotkeys and toolbar-badge feedback, with remembered-setting updates where applicable.
- Improved hotkey interaction and popup/options state handling.
- Expanded browser compatibility and strengthened handling of pages with restrictive CSP, cross-origin media, and protected streams.

