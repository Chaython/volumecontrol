**Homepage & live demo:** https://chaython.github.io/volumecontrol/ | [Statistics dashboard](https://chaython.github.io/volumecontrol/stats.html)

***

<p align="center">
<a href="https://addons.mozilla.org/en-US/firefox/addon/volume-control-boost-volume/"><img src="https://raw.githubusercontent.com/Chaython/volumecontrol/master/docs/FireFox.svg" alt="Get Volume Control for Firefox"></a>
<a href="https://microsoftedge.microsoft.com/addons/detail/ipbghdjdmefdioebhaneohmkidjakfbc"><img src="https://raw.githubusercontent.com/Chaython/volumecontrol/master/docs/MSFT.svg" alt="Get Volume Control for Microsoft Edge"></a>
<a href="https://chaython.github.io/volumecontrol/tampermonkey/volume-control.user.js"><img src="https://raw.githubusercontent.com/Chaython/volumecontrol/master/docs/USERJS.svg" alt="Install Volume Control userscript"></a>
</p>

***



## 🎧 What is Volume Control?

**Volume Control** gives you per-site volume control for HTML5 audio and video in Firefox and Chromium-based browsers. Lower quiet audio, boost media beyond the browser's normal volume range, toggle mono, mute, and optionally normalize loudness.

<table>
<tr><th>✨ Feature</th><th>What it does</th></tr>
<tr><td>🔊 Volume boost</td><td>Adjust media from −32 dB to +32 dB where the browser permits WebAudio routing.</td></tr>
<tr><td>🎚️ Per-site settings</td><td>Remember volume, mute, mono, and normalization choices by site or URL path.</td></tr>
<tr><td>🎵 Normalization</td><td>Optional automatic loudness adjustment, with Music and Adaptive modes.</td></tr>
<tr><td>🚫 Site exclusions</td><td>Exclude domains or path-specific URLs, including wildcard patterns.</td></tr>
</table>

### 🌐 Compatibility

- **Firefox 128+**
- **Chromium 121+** — Chrome, Edge, Brave, Opera, and Vivaldi

> [!NOTE]
> Volume Control supports HTML5 audio/video, not Flash. Browser-protected pages such as `chrome://` and extension pages cannot be controlled.

## 🧩 Tampermonkey (userscript) edition

No store, no extension install — the complete engine as a single userscript. It embeds the extension's real `page-audio-hook.js` **verbatim** and injects it exactly the way the extension does, then adds a draggable floating button with the same badge semantics, the full popup (slider, normalizer with live peak meter and gain, mono, mute, dark mode), per-site memory, and the same hotkeys (`Alt+Shift+↑/↓` volume, `Alt+Shift+0` reset, `Alt+Shift+M` mono, `Alt+Shift+U` mute, `Alt+Shift+P` popup). The popup shows the same restriction verdicts and notes as the extension (DRM-protected, cross-origin, forced-native fallback), the GUI follows the page into fullscreen and survives players that rebuild their DOM, a CSP-proof fallback keeps the engine working on strict sites, and setting changes propagate live across tabs.

**Install:** [volume-control.user.js](https://chaython.github.io/volumecontrol/tampermonkey/volume-control.user.js) · [minified latest-release build](https://github.com/Chaython/volumecontrol/releases/latest/download/volume-control.min.user.js) · [from the repo (`tampermonkey/`)](https://raw.githubusercontent.com/Chaython/volumecontrol/master/tampermonkey/volume-control.user.js) · attached to every [GitHub release](https://github.com/Chaython/volumecontrol/releases) and to every [daily prerelease](https://github.com/Chaython/volumecontrol/releases)

The popup's **Settings** button opens the userscript's Advanced view, which mirrors the extension's options page: the complete normalizer configuration (style, target loudness, max auto boost, compressor threshold, response speed), **site access lists** with blacklist/whitelist mode and the same domain, subdomain, and path scoping as the extension, **debug overrides** (highlight hooked media, force DRM/CORS capture, HTML media route) with global defaults and per-site overrides, remembered-settings management (rename and remove saved profiles), keyboard shortcuts, and a reset-all. Remembered profiles support path/query scoping with the extension's match ranking, and the per-site Normalize preference persists independently of Remember.

Sources live in the [`tampermonkey/`](tampermonkey/) folder at the repository root. The [Publish workflow](.github/workflows/publish.yml) rebuilds the script on every release and attaches it and its minified build to the release assets, the [Daily prerelease workflow](.github/workflows/daily-prerelease.yml) builds and validates a fresh copy for every prerelease, and the website workflow keeps the served copy in sync with the current engine. The browser extension remains the recommended install (options page, native toolbar integration, store auto-updates) — the userscript is the zero-install alternative.

## 📈 Live usage & repository statistics

[![Volume Control live statistics](docs/stats.svg?v=1797875973784)](https://chaython.github.io/volumecontrol/stats.html)


<details>
<summary>🧭 Settings, remembering, and site exclusions</summary>

- **Remember** controls whether settings persist across browser sessions. With it off, each tab keeps its own unsaved volume, mono, and mute state through playlists and single-page-app navigation; a new tab or full reload starts from defaults.
- Whitelist authorization is independent from remembered audio settings.
- Exclusion entries can match a whole domain, subdomains, or a URL path. For example, `*.example.com` matches subdomains of `example.com` (not the apex), while `www.twitch.tv/*/clip/*` excludes matching clip pages without blocking all of Twitch. Path `*` wildcards can span `/`; a trailing `/*` also matches the path without the final slash (for example, `example.com/videos/*` matches `/videos`, `/videos/a`, and `/videos/a/b`). Explicit ports are preserved, so `localhost:3000` only matches that port. A curated set of common public suffixes, including `co.uk` and `github.io`, is rejected as site entries.
- The options page supports adding path-scoped exclusions, including `example.com/videos`. The popup's Active toggle removes every exclusion entry that currently blocks the page, and the popup explains when the current page is blocklisted.
- Legacy Twitch exclusions are migrated so old path entries do not accidentally block the entire domain.

</details>


## 🎚️ Normalization, Manual Volume & Peak Meter

**Normalize is opt-in and OFF by default.** Enable it for the current site/path using the **Normalize** switch in the popup. The live **Gain** readout and **output peak meter** expand only when that site's switch is on and WebAudio analysis is available; they fold away when it is off or temporarily unsupported. During Chromium DRM, cross-origin no-CORS, or Force native playback, the switch is **disabled and grayed out**, with an explanation displayed under it even if Normalize is off. A saved enabled preference is not erased: the switch can stay checked-but-disabled and automatically become active again once the page uses routable media. Firefox DRM audio can be normalized when Gecko provides a usable WebAudio route. In **Options → Normalizer**, **Normalize by default on sites without an override** controls the global default, and the target/boost/ceiling/response fields are folded away when the global default is off. A site-specific choice overrides the global default and is saved **separately** in `siteNormalizerSettings`; it does not require **Remember** and does not overwrite remembered volume, mute or mono.

### 🎵 Music vs. Adaptive normalization

**Normalization style** in Options offers two modes, independent of the per-site Normalize switch. Both analyze the source before the manual slider, target **−16 dBFS RMS** by default, respect the configured maximum automatic boost, and use measured sample-peak headroom to constrain unsafe positive boost. They differ in how quickly they react and how they handle a loud passage followed by a quiet one.

| Behavior | **Music (default)** | **Adaptive (legacy)** |
|---|---|---|
| Best suited for | Songs, albums, continuous music | Speech, videos, streams, and uneven mixed content |
| Loudness detector | Smoothed RMS envelope: about **350 ms attack** when a section gets louder and **900 ms release** when it gets quieter | Direct, fast RMS/peak decisions; no separate Music-style RMS envelope |
| Response setting | Uses purpose-built Music timing; the configurable **Response speed** does not control these Music time constants | **Response speed** controls the reaction; default is about **600 ms** |
| Increasing positive auto gain | Gradual, about **6 seconds**, after roughly **2.5 seconds** of warm-up | Faster, governed by the configured response |
| Reducing gain | About **1.6 seconds** for a lower desired target; an unsafe existing positive boost can be shed immediately | Direct target updates with the configured response; no Music-style gradual release |
| Recovering after a loud section | Once warmed up, recovers from prior attenuation toward unity in about **900 ms** when the quieter section calls for it | Follows the current detector target; does not use the Music-specific recovery behavior |
| Peak handling | Holds transient peak history for **4 seconds**, then releases the envelope at about **1.5 dB/s**. Peak headroom caps **positive boost only**; it cannot independently force extra negative gain on otherwise unboosted music | Peak headroom is part of the direct target calculation and can request negative gain |
| Silence / discontinuities | Brief quiet passages retain history; after about **3 seconds** of silence, positive automatic boost is discarded while protective attenuation is retained. Source/track changes, seeks, and Normalize changes reset stale history with protective handling | No equivalent Music-specific warm-up, peak hold, or quiet-section recovery policy |
| Main trade-off | Smoother musical dynamics and less unnecessary attenuation, but it cannot anticipate a sudden loud section | More immediate leveling, but peak changes can affect the requested gain more directly |

Music mode is designed to avoid carrying the attenuation from a loud section unnecessarily into the next quiet section. Peak headroom is a **limit on positive boost**, not an independent reason to turn down audio that is already at or below unity gain. A sudden peak can immediately cancel positive automatic boost for safety; this does not mean peak history should keep pushing otherwise unboosted music farther down.

**Multiple media players (isolated fallback):** The MAIN-world route already levels separately for each captured media element. The isolated-world compatibility fallback has a single shared input analyser, so it cannot reliably distinguish two playing sources. To prevent one quiet source from automatically amplifying another loud source, it temporarily suspends **automatic positive gain** while two captured elements play, immediately shedding old positive boost and preserving existing attenuation. Manual volume remains active. Per-source normalization resumes with fresh history when only one source is playing; this is a safety fallback, not full isolated per-player loudness processing.

### 🧪 Comparison tests & diagnostics

The normalizer regression suite exercises both the MAIN-world controller in `page-audio-hook.js` and the isolated fallback in `cs.js`. It checks that peak headroom does not independently deepen negative gain in Music mode, that attenuation can recover when the detector enters a quieter section, and that debug diagnostics include the values needed to inspect controller behavior.

For an audio excerpt comparison, the useful side-by-side measurements are sampled at **100 ms intervals**:

| Measurement | What it tells you |
|---|---|
| Input RMS (dBFS) | Short-window source loudness before the extension's gain |
| Input sample peak (dBFS) | Highest observed PCM sample in the current analysis window |
| Peak envelope (dBFS) | Held/releasing peak history used by Music mode |
| Desired gain (dB) | Controller's current target before the applied-gain ramp |
| Applied gain (dB) | Automatic gain actually being applied after smoothing |

With per-site debug mode enabled, the browser console emits rate-limited (~100 ms) `[Volume Control][Normalizer]` records containing route, mode, stage, input RMS, input sample peak, peak envelope, desired gain, and applied gain. These are level measurements only; the extension does not log or store audio samples. When comparing old and revised behavior, use the **same decoded excerpt and same sampling windows** for both controllers. An offline comparison describes the gain controller's response to those samples; it is not a measurement of browser speakers, site-side processing, or perceived loudness.

<details>
<summary>🛡️ Additional normalization behavior and safety notes</summary>

- Both modes analyze audio before the manual slider, so changing manual volume does not make the controller compensate.
- When manual gain and automatic gain are both nonpositive, Music mode moves its compressor threshold to 0 dBFS to avoid unnecessary compression of unboosted audio. Positive boost restores the configured threshold without disconnecting the route.
- Normalization uses RMS and sample peaks; it is not LUFS/ReplayGain scanning or a guaranteed true-peak brick-wall limiter.
- Music mode favors preserving within-song dynamics over instantly equalizing every passage. It cannot predict a sudden loud section, so use manual positive gain conservatively.

</details>

<details>
<summary>🔬 Offline true-peak research (not active in normal playback)</summary>



`scripts/audio-peak-lab.mjs` implements an **offline 4× windowed-sinc FIR inter-sample peak estimate** for PCM fixtures. It reads each channel separately, rather than using a stereo mono-downmix, and tests signals whose PCM sample peaks are below full-scale while reconstructed peaks exceed it. This test utility is **not** a certified BS.1770 true-peak meter and is **not** connected to the live audio graph; it adds no worklet dependencies, CSP requirements, or playback latency. A production limiter needs verified per-channel real-time oversampling, lookahead, attack/release handling, continuous audio blocks, format/sample-rate coverage, and safe routing transitions. This diagnostic does not make boosted playback clip-free.

A **prototype** `scripts/true-peak-lookahead.mjs` now implements continuous stereo-linked 4× FIR peak detection, a 5 ms lookahead delay, immediate attenuation with held gain and slow release. Regression fixtures at 44.1, 48 and 96 kHz compare reconstructed peaks before and after limiting, verify anti-phase stereo integrity, and require identical results for 128-frame chunks versus one large block. The Chrome and Firefox ZIP packages now include a generated `true-peak-worklet.js` module, built from the single `scripts/true-peak-lookahead.mjs` DSP implementation. The manifest exposes **only** that module as a web-accessible resource (no additional permission). This is for a browser capability probe: an actual page-origin OfflineAudioContext attempts to load it from the extension origin and records a supported/unsupported result and error. A successful page-origin test does not guarantee other sites' CSP permits worklet loading. If blocked, the current audio graph is untouched.

The Chromium functional smoke harness also loads the candidate via a **same-origin OfflineAudioContext AudioWorklet module** and checks real audio output, channel balance and attenuation. This verifies worklet execution in that browser, not cross-origin extension module loading. The DSP still needs harsher audio fixtures, CPU/runtime-budget testing, extension-origin module-loading/CSP verification, channel-layout handling, latency alignment and fail-safe route recovery before live use. **It is not connected to playback and does not limit music in the extension.**

</details>

<details>
<summary>🧪 Experimental true-peak playback (isolated fallback only)</summary>



Options → Normalize → **Experimental true-peak limiter (isolated fallback only)** is **off by default**. On an isolated compatibility WebAudio route, after positive manual boost or Normalize activates the protection path, the extension attempts to load its own packaged `true-peak-worklet.js` module into that AudioContext. Until it loads, the existing compressor continues to protect the output. Once loaded, a 4× FIR lookahead AudioWorklet replaces the compressor on that isolated route only, adding approximately 5 ms of delay and a 0.75 dB internal safety margin below the configured ceiling.

If the module fails to load/connect or the processor reports an error, the captured media source is **not recreated**: output edges reconnect through the existing compressor first. Direct-output recovery is still clamped to at most unity when both protection paths fail. The worklet resets its buffered audio when selected, and its threshold follows the saved compressor-threshold field.

**Scope limitations:** Most supported media and WebAudio streams may be controlled by the MAIN-world hook, which **still uses the original compressor**. DRM/CORS/native-only streams remain outside the normalizer and experimental limiter. The setting is a narrow engineering preview, not a guaranteed true-peak ceiling, and has not yet been subjected to complete multi-browser acoustic/latency testing. Disabling it returns the isolated route to its previous compressor. Do not enable for time-critical audio.

When Normalize's live meter is active, the popup warns when the *measured post-compressor sample peak* is within 0.3 dB of full-scale. The popup also shows a separate caution whenever the manual slider is set to +6 dB or above, even when Normalize is off (this is a boost warning, not a detected clipping event). This is a warning, not a true-peak reading or automatic gain clamp. The thin −1 dBFS marker is a fixed visual **reference**, not the configured compressor threshold or a guaranteed ceiling. In Options, “Compressor threshold” replaces the misleading “Limiter ceiling” label without changing saved settings.

</details>

<details>
<summary>🔀 Audio signal flow and gain stages</summary>



For supported WebAudio routes the MAIN-world page/MediaElement graph and ISOLATED-world fallback follow this signal chain:

```text
Audio source
   |-- input analyser (source RMS and sample peaks, 8192 samples)
   v
Extension gain (manual slider × automatic gain, independent controls)
   v
Optional mono mixing
   v
Safety compressor when Normalize is on or manual boost is positive
   v
Output analyser (post-compressor sampled peak) → speakers
```

- **Input analysis / automatic gain:** measures RMS *before* the extension's gain. The controller targets **−16 dBFS RMS** by default and does not adjust against the slider-adjusted output. Reducing the slider by −20 dB therefore retains approximately −20 dB of *relative* attenuation at the same source loudness, except when compression/limiting makes the output response nonlinear.
- **Safety guards:** source RMS at or below **−55 dBFS** is treated as near-silence; automatic gain is reset to unity so background noise does not attract a large boost. Invalid or missing detector readings also fail to unity. When above the gate, automatic gain is bounded by the **Maximum auto boost** (+12 dB default, configurable up to +24 dB), and by measured source sample-peak headroom (approximately **2 dB below the configured compressor threshold**, *before* the manual slider's gain). Music mode follows loud sections with a 350 ms RMS attack, quieter sections with a 900 ms release, sheds unsafe positive boost immediately on a fresh peak, and builds positive gain over about six seconds after warm-up. Adaptive mode uses the configured response time (600 ms default). Input analyser windows contain 8,192 samples (roughly 171 ms at 48 kHz) and are checked about every 100 ms, reducing gaps in transient detection.
- **Manual volume:** the −32…+32 dB slider applies a separate multiplier *after the source analysis*. Normalization does not increase gain just because you lower the slider. **Positive manual boost is not part of the source-only peak headroom budget** and can trigger substantial compressor reduction; +20 dB does not necessarily mean +20 dB more perceived loudness.
- **Compressor and peaks:** the WebAudio `DynamicsCompressorNode` processes audio when Normalize is on or manual boost is positive. With Normalize off and no positive boost, the output bypasses it where possible. The default **Limiter ceiling** field sets a **−1 dBFS compressor threshold**, **not** a guaranteed hard ceiling: this is **not** a look-ahead brick-wall true-peak limiter. Sudden attacks, inter-sample peaks, compressor latency, and large manual boosts can still clip or sound distorted.
- **Output meter and lifecycle:** the live meter displays sampled post-processor **sample peaks** in dBFS, **not** true peaks, LUFS or integrated perceived loudness. The Gain number describes *automatic* gain, not the manual slider value. Normalize enable/disable and reused-media source boundaries clear prior automatic gain; the 100 ms sampling timers stop when Normalize is off. The isolated-world 100 ms sampler also pauses during known DRM/CORS or forced-native fallback **and while its AudioContext is suspended for paused media**. It resumes when compatible playback restarts; an expired iframe restriction can also release the pause automatically.

</details>

<details>
<summary>⚠️ Unsupported media and practical limits</summary>



DRM-restricted streams on Chromium, cross-origin media without suitable CORS permission, and **Force native** mode cannot use WebAudio normalization; native attenuation/mute still works. A site can have its own audio processing, and some pages combine multiple players in one graph. The input analyser cannot predict sound that has not arrived yet, so sudden loud transients can still be heard before the compressor fully reacts. **Start at a low volume**, especially if you select the +24 dB maximum auto boost; reduce manual boost or disable Normalize if you hear level jumps, pumping, or distortion.

</details>

## 🛡️ Restricted Media (DRM & Cross-Origin)

Some media cannot be routed through WebAudio, and whether that applies depends on **both** the media and the browser engine:

- **DRM-protected streams (EME / Widevine / PlayReady / ClearKey)** on **Chrome, Edge, and other Chromium browsers**: `createMediaElementSource()` succeeds but the browser feeds the WebAudio graph **silence** for protected content while the element's native output stays detached — a one-way trip to permanent mute. Volume Control detects these and refuses to route; lowering volume still works through the native fallback.
- **DRM-protected streams on Firefox**: Gecko explicitly allows capturing EME media **audio** through WebAudio (Mozilla bug 1331763, shipped in Firefox 55 — only *video* capture via `captureStream()` is blocked). Since v6.12, Volume Control detects the engine and **routes DRM media normally on Firefox — boosting, mono, and mute all work** on sites like Netflix or Spotify web. Competitor extensions have shipped this behavior for years (it is safe: Firefox's CDM hands decrypted PCM to the standard audio pipeline, which WebAudio taps). Since v6.13 the routing is **ordered after the site's own handshake**: Gecko's `setMediaKeys()` throws `NotSupportedError` on an element that is already audio-captured, so EME elements are routed only once `setMediaKeys()` has **succeeded** (a keys-attached marker — the patched `setMediaKeys` applies the pending state on success). Routing first would break the site's player (issue #68).
- **Cross-origin media without CORS** (e.g. detached CDN players with no `crossOrigin` attribute): the WebAudio spec makes routed no-CORS media output silence **in every engine**, so the guard stays enforced everywhere — "cross-origin" note, 0 dB clamp, native fallback for attenuation/mute only.
- **What about browsers with Widevine disabled (Brave ships it off by default)?** Widevine's availability is irrelevant to Volume Control's audio path — the extension never touches the CDM. Two cases:
  - **Non-DRM media** (most of the web — YouTube, podcast/radio players, detached CDN previews): boosts **identically** to Chrome. Verified live in a Widevine-disabled Chromium run: same routing, same +20 dB route gain, same measured output (3.54 RMS — the exact value Chrome and Firefox produce for the same source).
  - **DRM media**: with Widevine disabled the site cannot decrypt its streams, so nothing plays at all — there is no audio to boost (or the site serves its clear fallback, which then boosts like any other media). A rejected `requestMediaKeySystemAccess` also does **not** trip the "restricted" verdict (the EME page flag is only set when a CDM is actually granted), so no false restriction note appears on sites that merely probe for DRM support.
  - Note that Brave **with Widevine off is not equivalent to Firefox**: Firefox boosts DRM audio because Gecko's WebAudio deliberately allows EME audio capture; Brave is a Chromium engine, so the protected-audio guard stays fully active (and with Widevine *on*, routed DRM audio would be silenced by the browser — refusal remains correct there).
- **PlayReady (Windows Firefox / Edge)**: PlayReady is just another EME key system to Volume Control's detection layer — the EME wraps are **key-system-agnostic**, so PlayReady content behaves exactly like Widevine on every engine: **boostable on Firefox** (Firefox supports PlayReady on Windows and hands the decrypted audio to the same pipeline), guarded on Edge/Chromium. If Firefox's console shows `com.microsoft.playready.recommendation.3000: Internal testing is highly recommended prior to enabling PlayReady playback on Windows…`, that is **Firefox's own informational warning addressed to the site's developers** — not an error, and not produced by Volume Control (it appears with the extension disabled, too). The `setServerCertificate()`/`generateRequest()` advice concerns the *page's* license handshake, which the extension never touches: it only *observes* `setMediaKeys`/`requestMediaKeySystemAccess` and never decrypts anything. A browser without the PlayReady CDM (e.g. Linux Firefox) simply rejects the key system request — and rejected requests never trip the "restricted" verdict. Verified live on real Firefox with a PlayReady-shaped grant: the page is flagged EME-using and the element carries the sticky restricted flag, yet it still routes and boosts **audibly (3.54 RMS at +20 dB — identical to the same run's clear media)** with no "restricted" verdict published.

**What you will see when media is restricted** (Chromium + DRM, or any engine + cross-origin)

- The popup shows a "restricted by DRM" note (or a cross-origin restriction note) and the slider clamps at 0 dB — no boost is offered because none is possible on that media in that browser.
- The extension **remembers your requested gain separately from the applied gain**. For example, +12 dB requested on a clear song is temporarily applied as 0 dB maximum when the next song is DRM/CORS-limited, and can be restored automatically if the route becomes safe again. Remember and hotkeys save the requested setting, not the temporary clamp. Volume Up at the restricted ceiling does not silently overwrite that pending boost; Volume Down can still attenuate.
- Lowering volume still works: the element's native volume is used (attenuation only, exact dB math, and mute).
- Mono mixing is unavailable on such media.
- **Force native fallback** (the debug routing override) also caps the displayed/applied volume at **0 dB**, even before playback starts, because native HTML media controls cannot boost. Your higher requested volume remains saved separately, and the normal range returns when WebAudio routing is available again; Mono and Normalize remain disabled while forced native is selected.

<details>
<summary>🧩 How DRM and cross-origin detection works</summary>

**How detection works**

- Per-element signals (v6.13 — the "restricted" verdict requires **per-element DRM evidence**): an `encrypted` event fired, a `setMediaKeys` call (wrapped), or `element.mediaKeys` set. A page that merely PROBES DRM capability never trips the verdict — app.plex.tv probes all three key systems at startup (verified in its production bundle) while playing clear direct-play content, and since v6.9 that probing alone had wrongly clamped boost to 0 dB on every engine (issue #70).
- **Pending EME gate — decryption proof** (v6.14): on EME-probed pages, `blob:` (MSE) sources without per-element evidence are not routed until the element's `currentTime` actually **advances** — proof that the content is decodable, i.e. clear (EME content cannot decode a single frame without MediaKeys attached, and every attachment path is visible: patched `setMediaKeys`/`webkitSetMediaKeys`, `element.mediaKeys`, the `encrypted` event). Progress is observed at `timeupdate` cadence (~4 Hz in Chromium, 15–250 ms per spec) plus a 1 s sweep backup, so clear content routes within **~a quarter second of playback** (Plex — v6.13 waited a blind 3-second window; a mid-session boost while already playing also routes at the next timeupdate). DRM-stalled media (playback blocked on a license, `currentTime` frozen) never proves anything and is never routed — the udio.com birth-window safety is preserved by physics rather than by a timer. When the page actually constructs MediaKeys, earned proof is reset (keys are imminent — the `createMediaKeys` patch), and a source change (`emptied`) re-earns proof for the new source. On Gecko, Netflix routes immediately once keys attach.
- **Residual (documented) limitation**: an element that plays CLEAR content and later switches to encrypted media **on the same element** mid-session can already be routed when the evidence lands — on Chromium there is no way back from `createMediaElementSource()`, so the verdict flips to "restricted" and the (silenced) route cannot be unwound. This exposure existed in every prior version after its grace window expired; v6.14 just makes clear content route sooner. Real sites switch protection by reloading the source (which re-earns proof) or the player, so this is a theoretical edge.
- The MAIN-world hook computes one aggregate page verdict over **every** element it tracks — attached to the DOM, detached (JS-created players that never touch the DOM), or inside a shadow DOM — and publishes it with immediate change notifications.
- Embedded iframes report meaningful restriction state to the top frame through extension messaging. Restricted frames refresh every 5 s with a 15 s expiry; unrestricted frames do not generate periodic traffic, and a one-shot empty report on iframe navigation clears stale restrictions immediately.
- All verdicts are computed deterministically by the top frame — no cross-frame response races, which is what keeps the restriction note stable while you drag the slider.
- Cross-frame restriction reports use extension messaging rather than page `postMessage`, so page scripts cannot forge another frame's DRM/CORS report. The MAIN↔ISOLATED page bridge also carries a per-document capability token to reject accidental or stale bridge traffic; because MAIN-world code shares the page's JavaScript realm, this token is a compatibility guard rather than a security boundary against hostile page code.
- Engine detection (v6.13): the UA string is checked **FIRST** — a UA containing `Firefox/` identifies Gecko (DRM media is routable, and routed only after `setMediaKeys()` succeeds) — with `navigator.userAgentData` identifying Chromium-family browsers (protected-audio guard stays) checked second. The order matters: a future Firefox that grows a `userAgentData` shim must still classify as Gecko (issue #68). Unknown or privacy-stripped UAs keep the conservative guard.

</details>

<details>
<summary>🧪 Browser verification details and test artifacts</summary>

**Verification:** the restriction pipeline was live-tested against real Widevine playback on udio.com and against a real cross-origin CDN audio source replicating detached-player sites (treblo.com pattern), plus a ClearKey EME harness — restricted media is never routed, the verdict is stable, and fallback attenuation is exact. The engine split was confirmed empirically: on Chromium, routing an element with MediaKeys produces graph silence even for clear audio (measured 0.00 RMS through the route vs 3.53 RMS for the same route on a non-DRM element). The Firefox side was additionally verified **live on a real Firefox 155.0.1** (headless, driven via WebDriver with a locally installed real Widevine 4.10.3112.0 CDM): a genuine `com.widevine.alpha` key system access grant, MediaKeys attached to an MSE-backed element, and the element routed by the hook with **audible output measured through the WebAudio destination (2.13 RMS at +20 dB, gain exactly 10.0) — vs 0.00 RMS for the identical keys-attached setup on Chromium**. Same-origin boost, WebAudio graph insertion (exact gain math), and cross-origin refusal were all re-verified in the same Firefox run, and a Widevine-disabled Chromium run (Brave-style) confirmed clear-media boost is unaffected while a granted CDM still engages the guard. **PlayReady parity** was verified twice: deterministically (harness scenario v13 — the exact key system string `com.microsoft.playready.recommendation.3000` flags the page and element identically to Widevine on both engines: Firefox routes + boosts + unrestricted verdict; Chromium/Edge restricted + never routed; a rejected probe never flags the page), and **live on real Firefox** (`mode=firefox-playready`: the genuine native probe rejects with `NotSupportedError` *without* setting the page-EME flag; a PlayReady-shaped grant resolving through the hook's wrapper flags the page, the element gets the sticky restricted flag, and it is still routed with route gain exactly 10.0 and **audible output — 3.54 RMS, identical to the same run's clear-media control**). Since v6.12.1 the **packaged extension itself has also been install-verified on real Firefox 155** (temporary add-on via WebDriver — the v6.12 manifest was rejected at install time before the dual-key background fix): both content-script worlds run, engine detection returns Gecko, and a driven +20 dB boost routed a real element with route gain exactly 10.0. Harness: `analysis/harness/firefox-live.mjs` + `analysis/harness/firefox-playready-live.mjs` + `analysis/harness/firefox-addon-load.mjs` (+ `vc-test.html?engine-test=1`), results in `analysis/harness/firefox-live-result.json`, `analysis/harness/firefox-playready-result.json`, `analysis/harness/firefox-addon-fixed.stderr.log`, and `brave-sim-result.json`.

</details>

## ⚠️ Known Limitations

- Volume Control cannot run on browser system pages such as `chrome://`, `edge://`, `about:`, extension pages, or other protected browser UI.
- DRM-protected media on **Chromium browsers** (Chrome/Edge/Brave/Opera/Vivaldi) can only use the native volume fallback: lowering and mute work; boosting and mono do not (the browser silences WebAudio for protected audio). If Widevine is disabled on such a browser (Brave's default), DRM sites simply won't play anything — non-DRM audio is unaffected and boosts identically. On **Firefox**, DRM media is fully boostable since v6.12. See [Restricted Media](#restricted-media-drm--cross-origin).
- Cross-origin media without CORS can only use the native volume fallback in every engine: lowering and mute work; boosting and mono do not.
- Sites that create their own `createMediaElementSource` pipeline for the same element can end up double-attenuating when Volume Control also routes that element.
- Media that becomes cross-origin-tainted *after* it was already routed cannot be un-tainted; routing continues with the gain that was already applied.
- Sites with unusual, heavily customized, or late-changing WebAudio graphs may not be fully controllable in every playback path.
- Normalization is based on source RMS and sample peaks, **not LUFS or inter-sample true peak**. The compressor is not a brick-wall hard limiter. Fast transients and large manual boosts may still clip; see [Normalization, Manual Volume, and Peak Meter](#normalization-manual-volume-and-peak-meter-623).

## 📦 Release Builds (read before packaging)

`scripts/build.ps1` creates Chrome and Firefox folders and ZIPs in `dist/`. It
minifies the packaged JavaScript with [Terser](https://terser.org/), generates each
browser's manifest, and compresses the ZIP entries. Source files stay unchanged;
HTML, CSS, icons, and the license are copied byte-for-byte.

The old regex-based comment stripper could mistake parts of JavaScript regex
literals for comments, producing a **SyntaxError** that prevented the extension
from starting. It could also change template-literal whitespace and corrupt UTF-8
text on Windows PowerShell. Terser parses JavaScript correctly and reads/writes
UTF-8 explicitly. The build removes comments and unnecessary whitespace, with
compression rewrites and name mangling disabled to preserve cross-script names.

Install Node.js 18 or newer and PowerShell. From the repository root, install the
pinned build dependencies once (and again when `package-lock.json` changes), then
build and run the regression checks:

```powershell
npm ci
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1
npm test
```

Use `npm.cmd` if Windows PowerShell blocks `npm.ps1`. The build checks that Node,
`scripts/minify.mjs`, and Terser are available before replacing an existing release,
and stops if JavaScript cannot be minified.

`scripts/fixtures/` holds sample JavaScript with regression cases; these files are
test inputs and are not included in the extension. `scripts/test-build.mjs` builds
both browser variants in a temporary directory and checks minification, original
source preservation, JavaScript syntax, regexes, templates, Unicode, shared URL
helpers, and build errors. Run it through `npm test` or directly with
`node --test scripts/test-build.mjs`.

## ⌨️ Hotkeys

| Shortcut | Action |
|---|---|
| `Alt+Shift+Up` | Increase volume by 1 dB |
| `Alt+Shift+Down` | Decrease volume by 1 dB |
| `Alt+Shift+0` | Reset volume to 0 dB |
| `Alt+Shift+M` | Toggle mono audio |
| Unassigned by default | Activate the extension |
| Unassigned by default | Toggle mute |

You can assign or change shortcuts in your browser's extension shortcut settings ([Chrome](chrome://extensions/shortcuts); Firefox: open **Manage Extension Shortcuts**). Pin the extension icon to the toolbar to see native badge feedback while adjusting volume.


## 🔒 Privacy Policy

Volume Control does not collect, transmit, sell, share, or store any personal information outside your browser.

The extension does not use analytics, telemetry, tracking pixels, remote logging, accounts, advertising IDs, or any external server for data collection. Your volume settings, mono setting, excluded sites, remembered sites, whitelist or blacklist mode, and debug preference are stored only in your browser's local extension storage.

The extension reads page audio/video elements locally in your browser only so it can apply the volume and mono settings you choose. This processing happens on your device. No browsing history, page content, audio content, media titles, URLs, or settings are sent to the developer or to any third party.

## 🧩 Permissions

Volume Control asks for the browser permissions needed to control audio reliably across modern websites:

- `storage`: Saves your volume settings, mono setting, remembered site settings, exclusion list, whitelist/blacklist mode, and debug preference locally in your browser.
- `http://*/*` and `https://*/*` host permissions: Allow the content scripts to run on web pages where audio or video may exist. Access is limited to these web schemes rather than every URL scheme.
- `document_start` content script timing: Installs a transparent MAIN-world `AudioNode.connect` destination interceptor immediately, before asynchronous storage/profile resolution, so early WebAudio graphs are recorded without changing their gain. Once the site's allow/block state resolves, enabled pages install the remaining media hooks and excluded pages restore the native prototypes. Loading later can still miss browser-created frames that the engine itself does not expose at `document_start`.
- `all_frames` content script access: Lets the extension work with audio/video inside embedded frames, such as video players, social embeds, and media hosted from another domain. Without frame access, only top-level page media would be controllable.
- `file:///*` content script match: Allows the extension to work on local media files when the browser permits extension access to file URLs.

AMO/Chrome Web Store review note: host access, early `document_start` injection, and `all_frames` access are used only to detect and route page-local HTML5 media and WebAudio before playback begins. The page-world hook and its bridge are observable to scripts running in the same page; bridge traffic is limited to control/activity events and heartbeats while media or WebAudio activity is present. Volume Control does not collect browsing history, inspect page content for analytics, inject ads, or send page URLs, media metadata, audio content, or settings to a server.

<img width="472" height="182" alt="firefox_sqvsowk1NI" src="https://github.com/user-attachments/assets/7790e01c-ccb5-41c1-b24c-0ac4123b35ab" />

<img width="472" height="182" alt="firefox_6Jn4rh739p" src="https://github.com/user-attachments/assets/f368b636-ac39-4e23-b929-c6f29b34b8b9" />



## 🛠️ Technicals

<details>
<summary>Architecture, audio pipeline, and implementation notes</summary>

### Architecture

Volume Control is a browser extension built around separate execution contexts:

| Component | Responsibility |
|---|---|
| `page-audio-hook.js` | Runs in the page's **MAIN world** to observe media and WebAudio connections and apply gain where routing is supported. |
| `cs.js` | Runs in the **ISOLATED world** to handle extension APIs, settings, restriction state, and messaging between the popup and page hook. |
| `background.js` | Handles extension-wide hotkeys, badge feedback, and serialized settings updates. |
| `popup.js` / `popup.html` | Provides per-tab volume, mute, mono, Normalize, and status controls. |
| `options.js` / `options.html` | Manages global normalization defaults, site exclusions, remembered sites, and diagnostics settings. |
| `shared.js` | Shared helpers for decibels, URL/domain matching, messaging, and error handling. |

The MAIN/ISOLATED split is intentional: page-prototype interception must run in the page's JavaScript realm, while extension storage and runtime APIs belong in the isolated extension context. The contexts communicate through a message bridge.

### Audio processing

For routable media, the general signal path is:

```text
Media source → input analyser → manual × automatic gain → optional mono
             → safety compressor when needed → output analyser → speakers
```

Input analysis occurs before the extension's gain, so lowering the manual slider does not cause Normalize to compensate by increasing automatic gain. The output meter reports sampled post-processor sample peaks, not LUFS or inter-sample true peaks. The compressor is not a guaranteed brick-wall limiter.

Browser restrictions affect which path is available. Chromium DRM and cross-origin media without suitable CORS access use native attenuation/mute fallback; Firefox supports WebAudio routing for DRM audio under the conditions described in [Restricted Media](#restricted-media-drm--cross-origin). See [normalization and signal flow](#normalization-manual-volume--peak-meter) and [known limitations](#known-limitations) for details.

### Build and test

Requirements: **Node.js 18+** and **PowerShell**.

```powershell
npm ci
npm test
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1
```

The build creates separate Firefox and Chromium packages under `dist/`, using the browser-appropriate manifest and icon assets. Regression tests cover shared helpers and build/minification behavior; CI additionally runs browser audio-hook smoke tests against packaged builds. Test fixtures under `scripts/fixtures/` are test inputs, not extension payload.

</details>

## 📝 Changelog

See [CHANGELOG.md](CHANGELOG.md) for release notes and historical development notes.

<details>
<summary>📁 Complete file reference</summary>



| File | World / Context | Has `window`? | Has `chrome.*`? | Can Patch Page JS? | Purpose | Why It Must Be Separate |
|---|---|---|---|---|---|---|
| `shared.js` | Loaded into multiple contexts (content script, popup, options, background) | ✅ | ✅ (guarded) | ❌ | Pure utility library — dB conversion, media element helpers, domain parsing, bridge constants, frame-targeted messaging helpers, error helpers | The only file that appears in multiple contexts; guards all `chrome.*` calls so it doesn't crash in contexts without extension APIs |
| `page-audio-hook.js` | **MAIN world** content script | ✅ Page's `window` | ❌ | ✅ **Yes** | Patches `AudioNode.prototype.connect`, `HTMLMediaElement.prototype.volume`, `HTMLMediaElement.prototype.play`, `window.Audio`, `document.createElement`, `setMediaKeys`/`requestMediaKeySystemAccess` (EME detection) to insert gain nodes into the page's audio graph and track every media element (attached, detached, or shadow-DOM) | **Must** run in MAIN world — prototype patches only affect code in the same JS realm; extension APIs are stripped from MAIN world for security |
| `cs.js` | **ISOLATED world** content script | ✅ Clean `window` | ✅ | ❌ | Content script bridge — reads/writes `chrome.storage`, handles messages from popup/background (top-frame targeted), syncs state to `page-audio-hook.js` via `window.postMessage`, computes the boost-limit verdict (DRM/cross-origin) including the hook's aggregate flag and iframe reports, manages fallback volume for cross-origin/DRM media | **Must** run in ISOLATED world to access `chrome.storage` and `chrome.runtime` APIs; communicates with MAIN world via `postMessage` |
| `background.js` | **Background** (Chrome: service worker / Firefox: event page) | ❌ No DOM | ✅ | ❌ | Handles keyboard shortcuts (`Alt+Shift+Up`/`Down`/`0`/`M`), shows native volume feedback badge, serializes remembered-setting writes and blocklist/whitelist mutations | Runs globally (not per-tab), has no DOM access, gets killed when idle; can't be merged with page-context scripts. Loads `shared.js` via `importScripts` in the service-worker world and via the manifest's `scripts` array on Firefox (dual-key background) |
| `popup.js` | **Popup page** (`popup.html`) | ✅ Own DOM | ✅ | ❌ | Popup UI logic — volume slider, Normalize toggle and folded output meter, mono toggle, remember-site checkbox, enable/disable switch, restriction note ("restricted by DRM"), debounced storage writes, focus management for accessibility, 1 s state polling while open (never touches the slider mid-drag) | Runs in `popup.html`'s isolated DOM; separate from options page because popup logic and options logic have no overlapping DOM concerns |
| `options.js` | **Options page** (`options.html`) | ✅ Own DOM | ✅ | ❌ | Options UI logic — global normalization default and advanced settings, blocklist/whitelist management, remembered-sites editor, debug mode toggle, live storage sync | Runs in `options.html`'s isolated DOM; separate from popup because it manages different UI with different lifecycle (stays open vs. closes on action) |
| `manifest.json` | Extension manifest | — | — | — | Declares permissions, content scripts (with world specification), the dual-key background (service worker for Chrome 121+ + scripts for Firefox event pages) plus the `minimum_chrome_version: "121"` floor, action popup, options page, keyboard commands, Firefox compatibility | Defines which scripts load in which world; the only place where the MAIN/ISOLATED split and the cross-browser background shape are configured |
| `popup.html` | Popup document | ✅ | — | ❌ | Popup markup — volume slider, mono/remember/active toggles, settings button, exclusion message, restriction note, error display | Required entry point for `browser.action.default_popup` |
| `popup.css` | Popup styles | — | — | — | Popup styling — slider, switches, layout, dark mode support | Keeps presentation separate from popup logic |
| `options.html` | Options document | ✅ | — | ❌ | Options markup — whitelist mode toggle, blocklist editor, remembered-sites editor, debug mode toggle | Required entry point for `options_ui.open_in_tab` |
| `ico.svg` | Extension icon | — | — | — | Toolbar icon (96×96 SVG) | Referenced by `manifest.json` `icons` and `action.default_icon` |

</details>

<details>
<summary>🌐 MAIN vs. ISOLATED worlds — why the split matters</summary>



```
┌─────────────────────────────────────────────────────┐
│  Page's JavaScript (MAIN world)                     │
│                                                     │
│  page-audio-hook.js                                 │
│  • Patches AudioNode.prototype.connect              │
│  • Patches HTMLMediaElement.prototype.volume        │
│  • Patches HTMLMediaElement.prototype.play          │
│  • Patches EME (setMediaKeys / rmksa)               │
│  • Publishes aggregate restriction verdict          │
│  • Has NO access to chrome.* APIs                   │
│                                                     │
└──────────────────┬──────────────────────────────────┘
                   │  window.postMessage (bridge)
                   │
┌──────────────────▼──────────────────────────────────┐
│  Content Script (ISOLATED world)                    │
│                                                     │
│  cs.js                                              │
│  • Reads/writes chrome.storage                      │
│  • Handles messages from popup/background           │
│  • Syncs state to page-audio-hook.js                │
│  • Merges restriction verdicts (incl. iframes)      │
│  • CANNOT patch page prototypes                     │
│                                                     │
└─────────────────────────────────────────────────────┘
```

**This split is non-negotiable.** Chrome's MV3 security model strips `chrome.*` from MAIN world scripts, and ISOLATED world scripts can't modify page prototypes. The two scripts communicate via `window.postMessage` — the only bridge between worlds.

</details>

<details>
<summary>🧩 Why `shared.js` is shared across contexts</summary>



`shared.js` is **not a context** — it's a library loaded *into* multiple contexts:

```json
// manifest.json — the MAIN-world entry loads the hook alone; shared.js is
// only in the ISOLATED entry (but is also loaded by popup/options/background
// via <script>/importScripts-style includes in their own contexts)
{
  "js": ["page-audio-hook.js"],          // MAIN world
  "world": "MAIN"
},
{
  "js": ["shared.js", "cs.js"]                // ISOLATED world (default)
}
```

It guards all `chrome.*` calls with optional chaining (`if (!browserApi?.storage) return ...`) so it doesn't crash when loaded in MAIN world where `browser`/`chrome` are undefined.

</details>

<details>
<summary>📐 Execution contexts and file boundaries</summary>



**Current layout:** 5 execution contexts (background, page-audio-hook, cs, popup, options)
**1 shared library → shared.js** (loaded by 4 of the 5 contexts)

This describes the present architecture, not a required or minimum file count; files can be reorganized as the implementation evolves.



</details>

<details>
<summary>🔧 Audio-context ownership and DRM source transitions</summary>

A reused media element's DRM marker is discarded only when a different, nonempty media source is observed **and no EME MediaKeys remain attached**. Attached keys, unreadable DRM state, and source-less transitions retain the conservative capture guard. Page-created AudioContexts are never suspended merely because tracked output connections disappear; only the extension's own idle media AudioContext is suspended to release the audio device.

</details>

<details>
<summary>✅ CI coverage and release checks</summary>

The streaming-site workflow requires four decoded-media checks to pass before reporting success: downloaded MP3, downloaded MP4, simultaneous MP3+MP4 (including a finite normalization peak), and a reused-element MP4 playlist transition. Public websites, including YouTube, remain separately reported as **inconclusive** when headless playback is blocked; a successful navigation is not evidence that audible output was verified. Each run publishes a GitHub Actions step summary. The daily prerelease job installs and exercises both packaged extensions, builds and validates the Tampermonkey userscript (version, placeholders, embedded engine, syntax), and attaches all three to the prerelease, and streaming checks also run on packaging, manifest, and popup/options UI changes.

</details>


## 🧰 Build and release packages

Install the pinned build tools and run the regression suite before packaging:

```powershell
npm ci
npm test
```

Create Firefox and Chrome zip packages:

```powershell
.\scripts\build.ps1
```

The script writes clean packages to `dist/`, using `ico.svg` for Firefox and `chrome.png` for Chrome. Release copies are minified with **Terser 5.51.2** for JavaScript, **clean-css 5.3.3** for CSS, and **html-minifier-terser 7.2.0** for HTML. The source files are never rewritten by the build, and the bundled zips exclude repo files and `README.md`. `.github/workflows/ci.yml` runs regression tests, builds first, and then runs the real Chromium and Firefox audio-hook smoke tests against the actual minified files in `dist/chrome` and `dist/firefox`. The Tampermonkey userscript is rebuilt with `node scripts/build-userscript.mjs` (no extra dependencies). Downloadable packages — both browser ZIPs plus the Tampermonkey userscript and a combined `SHA256SUMS.txt` — are published by the daily prerelease workflow when releasable code changes are detected.

### Browser releases

Stable releases are published on GitHub. Download the package for your browser from the [latest stable release](https://github.com/Chaython/volumecontrol/releases/latest). Firefox and Chromium packages use their respective browser-specific assets and manifests.

A **rolling release** is also published as a daily prerelease when releasable code changes are detected — extension changes, the Tampermonkey userscript, and the userscript's embedded sources all count as releasable. For the newest development build, see the [GitHub releases page](https://github.com/Chaython/volumecontrol/releases) and choose the latest prerelease; Tampermonkey users can install the prerelease's `volume-control.user.js` directly over an existing install. A minified latest-release build is published at [volume-control.min.user.js](https://github.com/Chaython/volumecontrol/releases/latest/download/volume-control.min.user.js) for each stable release.

The Publish workflow references the `release-publishing` environment for GitHub release/tag and userscript-sync writes, and `browser-store-publishing` for store credentials. Configure required reviewers and deployment branch restrictions for these environments in repository settings; declaring an environment in workflow YAML alone does not enable approval protection.

***


<!-- chaython-funding:start -->
## Support development

Support this project through [GitHub Sponsors](https://github.com/sponsors/Chaython), [Patreon](https://patreon.com/Chaython), [Buy Me a Coffee](https://buymeacoffee.com/chaython), or [PayPal](https://paypal.me/ChaythonM).

Crypto donations:

- **Ethereum (ETH):** `0x201B6E0B0282BBAE1592C24f9CbD39009A70F7d7`
- **Bitcoin (BTC):** `32o7JmXgFcs4R1SbcLLVKQCRw9KHkhneJi`
- **Solana (SOL):** `BDicyUL9zizDeYBLw8oBwotv6jtHotLLQD7Bcqg2atLk`
- **USDC (Base network):** `0xBeD35dcAd9F1A32459B3C0DF004371EBE939E760`

**Send USDC only on Base.**
<!-- chaython-funding:end -->
