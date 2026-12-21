# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.9] - 2026-12-21

### Changed
- Optimized `TextMeasurer` to measure danmaku widths via a bounded per-font glyph and script class table instead of passing every unique chat sentence to `CanvasRenderingContext2D.measureText()`, preventing unbounded Chromium `CanvasTextNG` (`blink::PlainTextNode`) shaping cache growth during multi-hour streams and replays.

## [0.1.8] - 2026-12-20

### Changed
- Added micro-batching for OpenAI-compatible LLM translation in the background service worker: coalesces concurrent messages per endpoint/model/target language into keyed JSON batches (up to 8 messages or 1600 chars per request) with adaptive idle/busy windows, slot-aware draining, reasoning/code-fence response sanitization, and per-tab cancellation to boost throughput and cut prompt token usage.
- Redesigned the Settings panel, live previews, context menu, status toast, and Document PiP button with a unified cinema-dark theme tailored to YouTube's player chrome: switched to neutral charcoal surfaces, WCAG AA crimson accents, a 3-step type scale, underline navigation tabs, divider-based sections without nested card borders, a sticky status/actions footer, custom sliders/color swatches/role toggles, responsive narrow-viewport layouts, and full `prefers-reduced-motion` / keyboard focus support (with zero `backdrop-filter`).
- Polished UI copy across all 5 locales: localized the SuperChat preview card header, shortened long fetch-mode dropdown options with inline hints, rendered bold text in the About changelog viewer, and standardized English labels to sentence case.
- Optimized both rendering engines and chat ingestion hot paths: moved shared CSS engine styles to Shadow DOM CSS variables with `Set`-backed O(1) eviction/merging, eliminated double `shadowBlur` passes and per-frame sorting in Canvas 2D, added cached text measurement and tail-checked zero-allocation lane picking, merged plain muted words into combined regular expressions with a zero-allocation fast path, replaced periodic layout polling and per-message pacing timers with event-driven `ResizeObserver` tracking and a single coalesced queue, debounced settings storage writes, and added fast `liveChatRenderer` extraction plus non-translatable message pre-filtering.

### Fixed
- Fixed long-running memory and resource leaks across livestream and SPA sessions: removed lingering `AbortSignal` listeners on normal `sleep` completion, bounded and deduplicated background translation queues with stale-entry eviction and per-tab cleanup, properly unmounted Preact roots and `<video>` listeners on player swaps, explicitly released `OffscreenCanvas` / Canvas backing stores on item eviction and engine switching, deduplicated overlapping replay buffer entries on repeated seeks, hardened `deepMerge` against prototype-chain keys, and added ReDoS runtime protection for custom regex filters.

## [0.1.7] - 2026-12-17

### Added
- Added an **Anti-overlap (Drop Excess)** overflow strategy (`motion.overlap = 'drop'`) that drops excess normal text danmaku when all lanes are full, while automatically exempting priority messages (channel owner, moderators, your own messages, and SuperChat / Membership / Gift / Poll cards) with a graceful fade fallback.

### Changed
- Changed the default overflow strategy (`motion.overlap`) from `fade-stagger` to `fade` (Fade Only) for cleaner lane alignment and better video visibility during busy chat bursts.
- Upgraded replay VOD seeking across both native chat and direct fetch modes: in-window messages are now positioned directly at their timestamp-accurate coordinates on screen (with calibrated sub-second precision in native replay and instant buffer hydration on short seeks) instead of bursting at the right edge or leaving the screen blank.
- Live streams now keep scrolling continuously with the real-time chat window when scrubbing DVR progress bars, without clearing or shifting active danmaku.

### Fixed
- Fixed a Chromium `seeking` / `timeupdate` event ordering race where `timeupdate` updated the tracked playback time right before `seeked`, causing `engine.seekBy()` to compute a zero delta and leave stale danmaku on screen after seeking.

## [0.1.6] - 2026-12-14

### Fixed
- Fixed a CORS error in the background update checker when falling back from the GitHub Releases API: replaced the non-CORS `github.com/.../releases/latest` redirect fallback with a CORS-enabled `gh-proxy.com` GitHub API mirror and tightened release URL validation to the repository's Releases path.

## [0.1.5] - 2026-12-13

### Changed
- Improved progress bar seeking experience across both CSS and Canvas engines: short forward/backward seeks now reposition surviving on-screen danmaku to their exact elapsed positions while pruning out-of-range items and deduplicating overlapping messages, and large seeks clear the screen naturally.

### Fixed
- Fixed danmaku piling up in the top-left corner and high memory usage after watching in Picture-in-Picture with the YouTube tab in the background: prevented unbounded `#pendingMount` leaks, purged foreign-document pooled DOM nodes and PiP listeners on window close, added offscreen fallback transforms and periodic expiry sweeps, and guarded native Video PiP / hidden document visibility transitions.

## [0.1.4] - 2026-12-06

### Added
- Added an **Adaptive Window Scaling** toggle (`motion.adaptiveScale`, enabled by default) that smoothly scales font size and travel speed across mini Document PiP, normal/theater, and fullscreen player sizes based on your configured baseline.

### Changed
- Optimized CSS rendering smoothness on mixed-refresh-rate multi-monitor setups: moved opacity from the full-player container to per-item elements (avoiding full-viewport intermediate RenderSurfaces), batched DOM mounts per `requestAnimationFrame` with integer pixel alignment, added DOM element pooling, and switched subtle text outlines (`<= 1px`) to lightweight 4-way `text-shadow`.
- Aligned Canvas engine frame stepping to VSync `requestAnimationFrame` timestamps to reduce main-thread scheduling jitter while preserving Document PiP clock compatibility.
- Adjusted default scrolling duration from `8s` to `11s`, default outline width from `1.5px` to `1px`, and default outline blur from `2px` to `1px` for smoother motion and cleaner readability out of the box.

## [0.1.3] - 2026-12-04

### Added
- Added an **About** tab in Settings with project links, recent changelog viewer (with inline code formatting), and one-click GitHub release update checker.
- Added a "Fit to video" button in Document Picture-in-Picture (PiP) mode to snap the PiP window back to the video's aspect ratio.

### Fixed
- Fixed cross-document Picture-in-Picture rendering and engine reattachment when moving the player into and out of a Document PiP window.
- Fixed danmaku pausing or misaligning when switching tabs while Document PiP is active, and centered the video cleanly inside the PiP window.
- Fixed the "Live Preview" badge in the Appearance settings tab overlapping the first preview danmaku line on narrower viewports.
- Fixed segmented control buttons (such as the Render Engine toggle in General settings) wrapping onto two lines when paired with longer descriptions.

## [0.1.2] - 2026-12-03

### Added
- Smart Hybrid (`auto`) fetch mode as the new default for both Live and Replay: automatically syncs 1:1 with YouTube's native chat panel when visible, seamlessly switches to direct InnerTube fetching when the chat panel is collapsed, in fullscreen, or in Picture-in-Picture, and deduplicates messages across handoffs.

### Fixed
- Fixed live chat falsely reporting "Live chat has ended" after network stutter or expired continuation tokens by supporting `reloadContinuationData` and automatically refreshing fresh continuations via `/youtubei/v1/next`.
- Fixed live chat messages arriving in bursts/waves after reconnect or network jitter by subtracting request RTT from poll sleep intervals and pacing batches smoothly across the observed polling cycle using `timestampUsec`.

## [0.1.1] - 2026-12-03

### Added
- Muted authors management UI in Settings (view, remove individual muted authors, or clear all).
- Two-step confirmation on the "Reset to Defaults" button to prevent accidental resets.
- Cross-tab configuration synchronization via `browser.storage.onChanged`.

### Changed
- Default duplicate spam handling (`filter.simultaneous`) changed from `merge` to `all` (show all messages).
- Default text outline width (`appearance.strokeWidth`) changed from `2px` to `1.5px`.
- Translation now automatically skips messages whose detected source language matches the target language instead of hardcoding Chinese exclusions.
- Removed unused `scripting` permission and unadapted `m.youtube.com` host match; added Firefox `data_collection_permissions` declaration.
- Live chat polling pauses while the tab is hidden or danmaku is disabled; replay buffer now evicts old entries behind the playback cursor.

### Fixed
- Fixed duplicate messages and status overwrite when YouTube's native chat panel was open during direct fetch (`independent`) mode.
- Fixed muted words textarea swallowing Enter newlines and spaces while editing.
- Fixed Document Picture-in-Picture right-click context menu clicks being intercepted as play/pause and overflowing the PiP viewport.
- Fixed video player staying shrunk in the top-left corner for 5–10 seconds after closing Document Picture-in-Picture.
- Fixed `fromBottom` lane calculation overflowing for multi-line cards (SuperChat / SuperSticker).
- Fixed Canvas 2D clipping merged (`×N`) or lazily translated text, missing concurrent emoji loads, and clearing paused frames on resize.
- Fixed CSS engine animation desynchronization after fullscreen / theater mode resize.
- Fixed `Escape` key not closing the Settings panel and toggle button / fetch mode changes not syncing immediately.

### Security
- Added sender verification, OpenAI API URL protocol validation, request timeouts, and concurrency limiting (max 4) for background translation requests.

## [0.1.0] - 2026-12-03

### Added
- Dual rendering engines: CSS Compositor (default) and Canvas 2D, switchable live in settings.
- Direct InnerTube chat stream fetching for both YouTube Live and VOD Replay (works even when the native chat panel is collapsed), plus native chat iframe fallback mode.
- Rich message support: per-role colors, SuperChat, SuperSticker, Membership / Milestone, Gifted Membership, Poll cards, and custom emoji images.
- Filtering and spam controls: smart duplicate merging (`×N`), muted words, regex filtering, and right-click pause / quick mute menu.
- Real-time translation via Google free translate endpoint or custom OpenAI-compatible APIs.
- Document Picture-in-Picture (PiP) support with danmaku overlay (`Alt+P`).
- Live appearance, motion/layout, and translation previews inside the settings panel.
- Multi-language UI and manifest localization: Simplified Chinese, English, Japanese, Korean, and Russian.
- Automated GitHub Actions CI and Release pipeline (Chrome MV3 & Firefox MV2 zip packages).
