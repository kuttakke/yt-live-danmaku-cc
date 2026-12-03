# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
