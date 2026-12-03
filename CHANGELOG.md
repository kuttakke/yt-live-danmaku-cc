# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Default duplicate spam handling (`filter.simultaneous`) changed from `merge` to `all` (show all messages).
- Default text outline width (`appearance.strokeWidth`) changed from `2px` to `1.5px`.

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
