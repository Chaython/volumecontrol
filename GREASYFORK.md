# Volume Control — Per-Site Volume Booster

**Volume Control** gives you per-site volume control for HTML5 audio and video. Lower quiet audio, boost media beyond the browser's normal volume range, toggle mono, mute, and optionally normalize loudness — on any site, with no browser extension required.

Homepage and live demo: https://chaython.github.io/volumecontrol/

Source and issues: https://github.com/Chaython/volumecontrol

**Install this userscript:** https://chaython.github.io/volumecontrol/tampermonkey/volume-control.user.js

Install it in Tampermonkey (recommended), Violentmonkey, or Greasemonkey. The copy above is rebuilt from the current engine on every release and is always the newest version; every GitHub release and daily prerelease also carries the same file as a release asset.

---

## What it does

- **Volume boost from −32 dB to +32 dB.** The floating popup has a slider for the current site, with a live badge on the button showing the current setting (for example `+12`, `−8`, or `MUTE`).
- **Per-site memory.** Volume, mute, mono, and normalization choices are remembered by site or URL path, so a quiet podcast site and a loud video site can keep different settings.
- **Mono down-mix.** Collapse stereo audio to a single channel for speakers, headphones, or accessibility.
- **Mute and restore.** Mute instantly, and restore the previous volume when you unmute.
- **Optional loudness normalization.** Automatic gain that levels quiet and loud passages, in Music or Adaptive style, with a live gain readout and output peak meter.
- **Site access lists.** Blacklist or whitelist whole domains, subdomains, or specific URL paths — including wildcard patterns such as `*.example.com` and `www.twitch.tv/*/clip/*`.
- **Hotkeys.** Change volume, reset to 0 dB, toggle mono, mute, or open the popup from anywhere on the page.
- **Dark mode.** The popup follows the page's dark theme.

## The floating button and popup

Userscripts cannot add toolbar icons, so Volume Control adds a round speaker button fixed to the bottom-right corner of every page. Drag it anywhere; its position is remembered for the install. Clicking it opens the full extension popup above the button.

The popup contains the volume slider, mute button, Normalize switch with live peak meter and gain, Mono and Active switches, a Remember checkbox, and the extension's restriction notes. The **Settings** button opens an Advanced view with the normalizer configuration, site access lists, debug overrides, remembered-settings management, keyboard shortcuts, an About footer, and a Reset all data option.

On first run after install or update, the popup opens itself once and the button pulses, so the interface is impossible to miss. When a page enters fullscreen, the button and popup move into the fullscreen element and stay usable while watching; they return to the page when fullscreen exits. A heartbeat re-attaches the interface if a player rebuilds its DOM.

## Hotkeys

| Shortcut | Action |
|---|---|
| `Alt+Shift+Up` | Increase volume by 1 dB |
| `Alt+Shift+Down` | Decrease volume by 1 dB |
| `Alt+Shift+0` | Reset volume to 0 dB |
| `Alt+Shift+M` | Toggle mono audio |
| `Alt+Shift+U` | Toggle mute |
| `Alt+Shift+P` | Open the popup |

## Normalization

Normalize is **opt-in and off by default**. Turn it on for the current site or path with the Normalize switch in the popup. The live gain readout and output peak meter expand only when that site's switch is on and WebAudio analysis is available.

Both styles analyze the source before the manual slider, target **−16 dBFS RMS** by default, respect the configured maximum automatic boost, and use measured sample-peak headroom to constrain unsafe positive boost. They differ in reaction speed and in how they handle a loud passage followed by a quiet one.

| Behavior | Music (default) | Adaptive (legacy) |
|---|---|---|
| Best suited for | Songs, albums, continuous music | Speech, videos, streams, and uneven mixed content |
| Reaction | Smoothed RMS envelope: about 350 ms attack when a section gets louder and 900 ms release when it gets quieter | Direct, fast RMS/peak decisions |
| Positive auto gain | Gradual, about 6 seconds, after roughly 2.5 seconds of warm-up | Faster, governed by the configured response speed (about 600 ms by default) |
| Peak handling | Holds transient peak history for 4 seconds, then releases at about 1.5 dB/s. Peak headroom caps positive boost only; it cannot independently force extra negative gain on otherwise unboosted music | Peak headroom is part of the direct target calculation and can request negative gain |
| Trade-off | Smoother musical dynamics and less unnecessary attenuation, but cannot anticipate a sudden loud section | More immediate leveling, but peak changes affect the requested gain more directly |

Normalization uses RMS and sample peaks; it is not LUFS/ReplayGain scanning or a guaranteed true-peak brick-wall limiter. The safety compressor is not a hard ceiling either — sudden attacks, inter-sample peaks, and large manual boosts can still clip. Start at a low volume, especially with the +24 dB maximum auto boost, and reduce manual boost or disable Normalize if you hear level jumps, pumping, or distortion.

When the live meter is active, the popup warns when the measured post-compressor sample peak is within 0.3 dB of full scale. The popup also shows a separate caution whenever the manual slider is set to +6 dB or above, even when Normalize is off. The −1 dBFS marker is a fixed visual reference, not a guaranteed ceiling.

## Per-site settings and site access

- **Remember** controls whether settings persist across browser sessions. With it off, each tab keeps its own unsaved volume, mono, and mute state through playlists and single-page-app navigation; a new tab or full reload starts from defaults.
- Remembered profiles are path/query-scoped like the extension's: a `site/watch` profile outranks the bare host, and a plain path covers descendants. SPA navigation re-evaluates profiles live.
- The per-site Normalize preference is saved **separately** from Remember and does not overwrite remembered volume, mute, or mono. A site-specific choice overrides the global "Normalize by default" switch.
- Exclusion entries can match a whole domain, subdomains, or a URL path. For example, `*.example.com` matches subdomains of `example.com` (not the apex), while `www.twitch.tv/*/clip/*` excludes matching clip pages without blocking all of Twitch. A trailing `/*` also matches the path without the final slash — `example.com/videos/*` matches `/videos`, `/videos/a`, and `/videos/a/b`. Explicit ports are preserved, so `localhost:3000` only matches that port. A curated set of common public suffixes, including `co.uk` and `github.io`, is rejected as site entries.
- The popup's **Active** toggle removes every exclusion entry that currently blocks the page, and the popup explains when the current page is blocklisted.
- Blacklist mode skips listed sites entirely (native volume only); whitelist mode runs only on listed sites. The Site access section in the Advanced view manages both.

## Restricted media: DRM and cross-origin

Some media cannot be routed through WebAudio, and whether that applies depends on both the media and the browser engine:

- **DRM-protected streams (EME / Widevine / PlayReady / ClearKey) on Chromium:** `createMediaElementSource()` succeeds but the browser feeds the WebAudio graph silence for protected content — a one-way trip to permanent mute. Volume Control detects this and refuses to route; lowering volume still works through the native fallback.
- **DRM-protected streams on Firefox:** Gecko allows capturing EME media audio through WebAudio, so Volume Control routes DRM media normally on Firefox — boosting, mono, and mute all work on sites like Netflix or Spotify web.
- **Cross-origin media without CORS** (detached CDN players with no `crossOrigin` attribute): the WebAudio spec makes routed no-CORS media output silence in every engine, so the guard stays enforced everywhere — native fallback for attenuation and mute only.

When media is restricted, the popup shows a "restricted by DRM" note (or a cross-origin restriction note) and the slider clamps at 0 dB. The extension remembers your requested gain separately from the applied gain: +12 dB requested on a clear song is temporarily applied as 0 dB maximum when the next song is DRM/CORS-limited, and can be restored automatically if the route becomes safe again. Lowering volume still works through the element's native volume, and mono mixing is unavailable on such media.

## Userscript vs. browser extension

**This userscript is the complete engine, not a wrapper.** It embeds the extension's real `page-audio-hook.js` **verbatim** and injects it exactly the way the extension does, then adds a draggable floating button with the same badge semantics, the full popup, per-site memory, and the same hotkeys. Setting changes propagate live across tabs.

| | Browser extension | This userscript |
|---|---|---|
| Install | Firefox or Chromium add-on store | One click in Tampermonkey / Violentmonkey / Greasemonkey |
| GUI | Toolbar icon and popup | Draggable floating button and popup |
| Storage | `chrome.storage` | GM storage keyed by hostname, with a localStorage fallback |
| Updates | Store auto-updates | Tampermonkey update check on the download URL |
| Advanced settings | Options page | Advanced view behind the popup's Settings button |
| Best for | Native toolbar integration | Zero-install, store-free use |

The browser extension remains the recommended install — it has the options page, native toolbar integration, and store auto-updates. The userscript is the zero-install alternative.

## Privacy

Volume Control does not collect, transmit, sell, share, or store any personal information outside your browser. There is no analytics, telemetry, tracking pixel, remote logging, account, or advertising ID, and no external server for data collection. Your volume settings, mono setting, excluded sites, remembered sites, whitelist or blacklist mode, and debug preference are stored only in your browser's local storage.

The userscript reads page audio/video elements locally in your browser only so it can apply the volume and mono settings you choose. No browsing history, page content, audio content, media titles, URLs, or settings are sent to the developer or to any third party.

## Known limitations

- Volume Control cannot run on browser system pages such as `chrome://`, `edge://`, `about:`, extension pages, or other protected browser UI.
- DRM-protected media on Chromium browsers (Chrome, Edge, Brave, Opera, Vivaldi) can only use the native volume fallback: lowering and mute work; boosting and mono do not. On Firefox, DRM media is fully boostable.
- Cross-origin media without CORS can only use the native volume fallback in every engine: lowering and mute work; boosting and mono do not.
- Sites that create their own `createMediaElementSource` pipeline for the same element can end up double-attenuating when Volume Control also routes that element.
- Media that becomes cross-origin-tainted after it was already routed cannot be un-tainted; routing continues with the gain that was already applied.
- Sites with unusual, heavily customized, or late-changing WebAudio graphs may not be fully controllable in every playback path.
- Normalization is based on source RMS and sample peaks, **not LUFS or inter-sample true peak**. The compressor is not a brick-wall hard limiter.

## Support

- Homepage and live demo: https://chaython.github.io/volumecontrol/
- Statistics dashboard: https://chaython.github.io/volumecontrol/stats.html
- Source and issues: https://github.com/Chaython/volumecontrol
- Report a bug: https://github.com/Chaython/volumecontrol/issues
- Releases: https://github.com/Chaython/volumecontrol/releases
- Browser extension for Firefox: https://addons.mozilla.org/en-US/firefox/addon/volume-control-boost-volume/
- Browser extension for Edge: https://microsoftedge.microsoft.com/addons/detail/ipbghdjdmefdioebhaneohmkidjakfbc

<details>
<summary>Signal flow and gain stages</summary>

For supported WebAudio routes, the signal chain is:

```text
Audio source
    │-- input analyser (source RMS and sample peaks, 8192 samples)
    ┄
Extension gain (manual slider × automatic gain, independent controls)
    ┄
Optional mono mixing
    ┄
Safety compressor when Normalize is on or manual boost is positive
    ┄
Output analyser (post-compressor sampled peak) → speakers
```

- **Input analysis / automatic gain:** measures RMS *before* the extension's gain. The controller targets **−16 dBFS RMS** by default and does not adjust against the slider-adjusted output. Reducing the slider by −20 dB therefore retains approximately −20 dB of *relative* attenuation at the same source loudness, except when compression makes the output response nonlinear.
- **Manual volume:** the −32…+32 dB slider applies a separate multiplier *after* the source analysis. Normalization does not increase gain just because you lower the slider. Positive manual boost is not part of the source-only peak headroom budget and can trigger substantial compressor reduction; +20 dB does not necessarily mean +20 dB more perceived loudness.
- **Safety guards:** source RMS at or below **−55 dBFS** is treated as near-silence; automatic gain is reset to unity so background noise does not attract a large boost. Automatic gain is bounded by the **Maximum auto boost** (+12 dB default, configurable up to +24 dB) and by measured source sample-peak headroom.

</details>

<details>
<summary>How DRM and cross-origin detection works</summary>

- Per-element signals: an `encrypted` event fired, a `setMediaKeys` call (wrapped), or `element.mediaKeys` set. A page that merely probes DRM capability never trips the verdict — probing all three key systems at startup while playing clear direct-play content used to wrongly clamp boost to 0 dB on every engine.
- On EME-probed pages, `blob:` (MSE) sources without per-element evidence are not routed until the element's `currentTime` actually advances — proof that the content is decodable, i.e. clear. DRM-stalled media never proves anything and is never routed.
- The page hook computes one aggregate verdict over every element it tracks — attached to the DOM, detached (JS-created players that never touch the DOM), or inside a shadow DOM — and publishes it with immediate change notifications.
- Embedded iframes report meaningful restriction state to the top frame through extension messaging. Restricted frames refresh every 5 seconds with a 15-second expiry; unrestricted frames do not generate periodic traffic.
- Engine detection checks the UA string first — a UA containing `Firefox/` identifies Gecko (DRM media is routable, and routed only after `setMediaKeys()` succeeds) — with `navigator.userAgentData` identifying Chromium-family browsers checked second.

</details>

<details>
<summary>Changelog pointer</summary>

See the full release notes at https://github.com/Chaython/volumecontrol/blob/master/CHANGELOG.md and the release history at https://github.com/Chaython/volumecontrol/releases .

</details>
