# YT Live Danmaku CC

[简体中文](./README.md) | **English**

A browser extension that renders YouTube Live Chat & Replay messages as scrolling danmaku over the video player. Powered by a dual rendering engine (**CSS Compositor** + **Canvas 2D**), with direct chat fetching, live translation, duplicate spam merging, right-click pause/mute, and Document Picture-in-Picture support.

## Features

- **Dual Rendering Engines**: Defaults to **CSS Compositor** (GPU-interpolated for smooth playback on high-refresh / mixed-refresh multi-monitor setups) and switches cleanly to **Canvas 2D** for ultra-dense chat spam.
- **Direct Live & Replay Fetching**: Streams chat directly via InnerTube so danmaku works even when YouTube's chat panel is collapsed or in fullscreen; also supports following the native chat iframe.
- **Rich Message Types & Filtering**: Per-role toggles & colors (Normal, Member, Moderator, Owner, Verified), SuperChat / SuperSticker / Membership / Gift / Poll cards, custom emoji images, smart duplicate merging (`×N`), muted words, and regex filtering.
- **Live Previews & Interaction**: Real-time appearance, lane layout, and translation previews inside the settings panel; right-click any danmaku to pause it or quickly mute its text/author.
- **Live Translation**: Supports Google free translate endpoint and custom OpenAI-compatible APIs.
- **Multi-language UI**: Built-in Simplified Chinese, English, Japanese, Korean, and Russian (auto-detects browser language, switchable live in settings).

## Build

Prerequisites: Node.js 20+ and [pnpm](https://pnpm.io/).

```bash
# Install dependencies
pnpm install

# Development mode (hot reload)
pnpm dev             # Chrome / Chromium
pnpm dev:firefox     # Firefox

# Production build
pnpm build           # Output to .output/chrome-mv3
pnpm build:firefox   # Output to .output/firefox-mv2

# Package release zip
pnpm zip             # Chrome
pnpm zip:firefox     # Firefox

# Typecheck, lint & tests
pnpm compile         # TypeScript check
pnpm lint            # Biome check
pnpm test            # Vitest unit tests
```

## Usage

### Load the Extension

Download the pre-built archive from the GitHub **Releases** page, or build locally with `pnpm build` / `pnpm build:firefox`:

- **Chrome / Edge / Brave (Chromium)**:
  1. Download and unzip `yt-live-danmaku-cc-<version>-chrome.zip` from Releases (or run `pnpm build` and use `.output/chrome-mv3`).
  2. Open `chrome://extensions/` and enable **Developer mode**.
  3. Click **Load unpacked** and select the extracted folder.
- **Firefox**:
  1. Download and unzip `yt-live-danmaku-cc-<version>-firefox.zip` from Releases (or run `pnpm build:firefox`).
  2. Open `about:debugging#/runtime/this-firefox` and click **Load Temporary Add-on**.
  3. Select `manifest.json`.

### Controls

Open any YouTube livestream or VOD with live chat replay. Three buttons are added to the player's bottom-right control bar:

| Action | Control / Shortcut | Description |
| --- | --- | --- |
| Toggle Danmaku | Danmaku icon / `Alt+D` | Enable or disable the danmaku overlay |
| Open Settings | Gear icon / `Alt+S` | Configure appearance, motion, filters, translation, and language |
| Picture-in-Picture | PiP icon / `Alt+P` | Open a floating player with danmaku (Document PiP supported browsers) |
| Right-Click Danmaku | Right mouse button | Pause an individual danmaku and mute its text or sender |

## Directory Structure

```text
.
├── public/
│   ├── _locales/              # Manifest localization (en / zh_CN / ja / ko / ru)
│   └── icon/                  # Extension icons
├── src/
│   ├── core/                  # Core engines & logic
│   │   ├── cssEngine.ts       # CSS Compositor engine
│   │   ├── canvasEngine.ts    # Canvas 2D engine
│   │   ├── engineTypes.ts     # Shared engine interface
│   │   ├── configStore.ts     # Config persistence & subscriptions
│   │   ├── filter.ts          # Muted words, regex & author filtering
│   │   ├── parser.ts          # YouTube chat item parser
│   │   └── lruCache.ts        # LRU cache for translations
│   ├── entrypoints/           # WXT extension entrypoints
│   │   ├── background.ts      # Background script (translation, cache, frame nonce)
│   │   ├── youtube.content.tsx# Main YouTube watch page content script
│   │   └── chatframe.content.ts # Native chat iframe forwarder (dependent mode)
│   ├── i18n/                  # Runtime i18n module & 5 locale dictionaries
│   ├── types/                 # TypeScript types (config / danmaku / YouTube API)
│   ├── ui/                    # Preact UI components (isolated via Shadow DOM)
│   │   ├── SettingsPanel.tsx  # Settings modal
│   │   ├── SettingsPreviews.tsx # Live appearance / layout / translation previews
│   │   ├── ContextMenu.tsx    # Right-click context menu
│   │   ├── StatusToast.tsx    # Connection status & retry toast
│   │   └── DevBenchHud.tsx    # Dev-only stress test & FPS HUD
│   └── youtube/               # YouTube API & player integration
│       ├── innertube.ts       # InnerTube request wrapper
│       ├── chatFetcher.ts     # Live & replay stream fetcher with auto-retry
│       ├── replayBuffer.ts    # Replay timeline action buffer
│       └── pip.ts             # Document Picture-in-Picture controller
├── tests/                     # Vitest unit tests
├── wxt.config.ts              # WXT config & manifest definition
└── package.json
```

## License

Licensed under the [MIT License](./LICENSE).
