# YT Live Danmaku CC

**简体中文** | [English](./README.en.md)

一个用于 YouTube 直播与回放（VOD Replay）的浏览器弹幕扩展，内置 **CSS 合成层** 与 **Canvas 2D** 双渲染引擎，支持独立直连聊天室、实时翻译、防刷屏合并、右键单条暂停/屏蔽以及弹幕画中画（Document Picture-in-Picture）。

## 主要特性

- **双渲染引擎切换**：默认 CSS 合成层（GPU 独立插值，高刷/混合刷新率多屏更丝滑），可一键切换至 Canvas 2D（适合超高密度刷屏场景）。
- **直播 & 回放独立直连**：直接拉取 InnerTube 聊天流，关闭右侧原生聊天框或全屏观看时也能正常显示弹幕；也支持切换为跟随原生聊天框模式。
- **丰富的消息与过滤**：支持普通/会员/房管/主播/认证配色、SuperChat / SuperSticker / 会员里程碑 / 赠送会员 / 投票卡片、自定义表情图片、同内容刷屏智能合并（`×N`）、屏蔽词与正则过滤。
- **实时预览与交互**：设置面板自带外观、轨道布局与翻译实时预览；支持右键单条弹幕暂停并快速屏蔽内容或发送者。
- **实时翻译**：支持 Google 免费接口与 OpenAI 兼容 API。
- **多语言界面**：内置简体中文、English、日本語、한국어、Русский（默认跟随浏览器语言，可在设置中手动切换）。

## 构建方法

环境要求：Node.js 20+、[pnpm](https://pnpm.io/)。

```bash
# 安装依赖
pnpm install

# 开发模式（热重载）
pnpm dev             # Chrome / Chromium
pnpm dev:firefox     # Firefox

# 生产构建
pnpm build           # 输出至 .output/chrome-mv3
pnpm build:firefox   # 输出至 .output/firefox-mv2

# 打包发布用 zip
pnpm zip             # Chrome
pnpm zip:firefox     # Firefox

# 代码检查与测试
pnpm compile         # TypeScript 类型检查
pnpm lint            # Biome 代码检查
pnpm test            # Vitest 单元测试
```

## 使用方式

### 安装到浏览器

推荐直接从 GitHub **Releases** 页面下载已打包好的扩展压缩包，也可以自行执行 `pnpm build` / `pnpm build:firefox` 本地构建：

- **Chrome / Edge / Brave（Chromium 内核）**：
  1. 从 Releases 下载 `yt-live-danmaku-cc-<版本>-chrome.zip` 并解压（或本地运行 `pnpm build` 使用 `.output/chrome-mv3`）。
  2. 打开 `chrome://extensions/`，开启右上角 **开发者模式**。
  3. 点击 **加载已解压的扩展程序**，选择解压后的目录。
- **Firefox**：
  1. 从 Releases 下载 `yt-live-danmaku-cc-<版本>-firefox.zip` 并解压（或本地运行 `pnpm build:firefox`）。
  2. 打开 `about:debugging#/runtime/this-firefox`，点击 **临时载入附加组件**。
  3. 选择其中的 `manifest.json`。

### 基本操作

打开任意带有直播聊天或聊天回放的 YouTube 视频，播放器右下角控制栏会自动出现三个按钮：

| 操作 | 按钮 / 快捷键 | 说明 |
| --- | --- | --- |
| 开关弹幕 | 弹幕图标 / `Alt+D` | 启用或关闭弹幕叠加层 |
| 打开设置 | 齿轮图标 / `Alt+S` | 调整外观、速度、轨道、过滤、翻译与语言 |
| 弹幕画中画 | 画中画图标 / `Alt+P` | 在支持 Document PiP 的浏览器中开启带弹幕的悬浮小窗 |
| 右键单条弹幕 | 鼠标右键 | 暂停该条弹幕，可一键屏蔽内容或屏蔽发送者 |

## 目录结构

```text
.
├── public/
│   ├── _locales/              # 扩展清单多语言（en / zh_CN / ja / ko / ru）
│   └── icon/                  # 扩展图标
├── src/
│   ├── core/                  # 核心引擎与逻辑
│   │   ├── cssEngine.ts       # CSS 合成层渲染引擎
│   │   ├── canvasEngine.ts    # Canvas 2D 渲染引擎
│   │   ├── engineTypes.ts     # 引擎统一接口
│   │   ├── configStore.ts     # 配置读写与订阅
│   │   ├── filter.ts          # 屏蔽词、正则与用户过滤
│   │   ├── parser.ts          # YouTube 聊天消息解析
│   │   └── lruCache.ts        # 翻译结果 LRU 缓存
│   ├── entrypoints/           # WXT 扩展入口
│   │   ├── background.ts      # 后台服务（翻译请求、缓存与跨帧 Nonce）
│   │   ├── youtube.content.tsx# YouTube 主页面内容脚本
│   │   └── chatframe.content.ts # 原生聊天 iframe 转发脚本（跟随模式）
│   ├── i18n/                  # 运行时多语言模块及 5 国语言字典
│   ├── types/                 # TypeScript 类型定义（配置 / 弹幕 / YouTube 数据）
│   ├── ui/                    # Preact 界面组件（Shadow DOM 隔离）
│   │   ├── SettingsPanel.tsx  # 设置面板
│   │   ├── SettingsPreviews.tsx # 外观 / 轨道 / 翻译实时预览
│   │   ├── ContextMenu.tsx    # 弹幕右键菜单
│   │   ├── StatusToast.tsx    # 连接状态与重试提示
│   │   └── DevBenchHud.tsx    # 开发模式压测与 FPS 监控面板
│   └── youtube/               # YouTube 数据与播放器集成
│       ├── innertube.ts       # InnerTube API 请求封装
│       ├── chatFetcher.ts     # 直播 / 回放聊天流拉取与自动重连
│       ├── replayBuffer.ts    # 回放时间轴消息缓冲
│       └── pip.ts             # Document Picture-in-Picture 控制
├── tests/                     # Vitest 单元测试
├── wxt.config.ts              # WXT 扩展配置与 Manifest 定义
└── package.json
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
