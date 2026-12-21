# 长时性能与内存监控指南（Soak Testing）

本文档说明本仓库用于 30–60 分钟连续性能与内存审查的白盒探针、CDP 监控脚本、离线报告工具、已验证基线，以及后续扩展到其他场景（Canvas 2D、直播间、翻译、SPA 切页）的方法。

---

## 一、架构与文件清单

### 1. 扩展内置白盒探针（零后台开销，按需只读）
所有探针仅暴露只读快照函数，不启动额外定时器，且位于扩展隔离世界（YouTube 页面脚本不可见）：

- **引擎诊断**：`DanmakuEngine.getDiagnostics()`（定义于 `src/core/engineTypes.ts`，已在 `src/core/cssEngine.ts` 与 `src/core/canvasEngine.ts` 双引擎同步实现）
  - 公共字段：`engine`、`activeCount`、`itemsByIdSize`、`mergeIndexSize`、`laneCount`、`laneItemsTotal`、`expectedLaneSlots`（多行卡片跨轨道槽位总和）、`measureCacheSize`、`paused`、`width`、`height`
  - CSS 专有：`stageChildCount`、`elPoolSize`（上限 64）、`pendingMountSize`、`pruneTimerActive`
  - Canvas 专有：`imageCacheSize`、`imagePendingSize`、`drawScratchLength`、`rafRunning`、`dpr`
- **录播缓冲诊断**：`ReplayActionBuffer.getDiagnostics()`（`src/youtube/replayBuffer.ts`）
  - 字段：`timestampBuckets`、`sortedTimesLength`、`bucketKeySets`、`totalDedupKeys`、`actionCount`、`lastOffsetMs`、`minTimestampMs`、`maxTimestampMs`
- **内容脚本入口**：`globalThis.__YTCD_DIAG__.snapshot()`（`src/entrypoints/youtube.content.tsx`，v2）
  - 汇总视频播放状态、`engineMode`、`activeSource`（`direct` / `native`）、`translateProvider` / `translateTiming`、`pip` 状态（`active`、`width`、`height`、`visibilityState`、`domNodes`、`fitBtnCount`）、`engine`、`replayBuffer`、去重 LRU（`recentMsgIdsSize`）、直播平滑队列（`livePaceQueueLength`、`hasLivePaceTimer`）、Observer/Timer 标志及跨主文档 + PiP 文档的 Shadow DOM 单例计数（`uiHostCount` / `modalHostCount` / `cssLayerCount` / `canvasLayerCount`）。
- **Service Worker 入口**：`globalThis.__YTCD_BG_DIAG__.snapshot()`（`src/entrypoints/background.ts`）
  - 汇总 `translationCacheSize`、`inflightTranslationsSize`、`tabNoncesSize`、`pendingNoncesSize`、`activeTranslations`、`pendingQueueUnsettled`，以及 `openai: OpenAIBatchTranslator.getDiagnostics()`（`activeRequests`、`pendingCount`、`bucketCount`、`activeTimers`、`totalDispatchedBatches`、`totalTranslatedItems`、`totalFailedBatches`、`totalEvictedItems`、`totalExpiredItems`）。

### 2. 外部监控与分析脚本（Node 22 原生 `fetch` / `WebSocket`，零依赖）
- `scripts/soak-monitor.mjs`：连接独立测试 Edge 的 CDP（默认 `127.0.0.1:9222`），支持 `/watch` 与 `/live/` 页面，按场景自动命名输出目录（如 `live-canvas-pip-...`），周期采集 Watch 页 CDP `Performance.getMetrics`、PiP 自适应 `rAF`/`longtask` 探针、`__YTCD_DIAG__`、`chatframe`、Service Worker 及 Windows 进程树内存/CPU（Browser / GPU / Renderer）；每 5 分钟强制 GC 采基线，按计划点流式落盘 `.heapsnapshot`；支持 `--open-pip` 与 `--perturb-mode auto|replay|resize|pip-resize|pip-toggle|all`（其中 `pip-resize` 通过 Browser CDP `Browser.setWindowBounds` + 可信点击 `#yt-cd-pip-fit` 触发真实缩放与自适应）。所有数据默认写入 `.output/soak-runs/<scenario>-<timestamp>/`（已在 `.gitignore` 忽略）。
- `scripts/soak-report.mjs`：读取 `metrics.jsonl` / `events.jsonl` / `meta.json`，做稳态 OLS 回归分析、前后 25% 性能劣化对比与场景自适应白盒不变量校验（CSS / Canvas 2D、Replay / Live、Document PiP、翻译与 SW 队列），输出终端摘要、`summary.json` 及零外链单文件 HTML 报告 `report.html`。
- `scripts/soak-diff-snapshots.mjs`：流式解析并对比同一次运行内的多份 V8 `.heapsnapshot`（跳过庞大的 `"edges"` 段，低内存快速运行），输出增长 Top 对象、扩展/DOM/动画/Canvas/PiP 相关构造器，以及 **YouTube 已知页面噪声（`ytAttributedStringLink`）vs 本扩展对象归属拆分**；支持 `--json` / `--json-out` 供套件汇总消费。
- `scripts/mock-openai-server.mjs`：零依赖本地 OpenAI Chat Completions 模拟服务（默认 `http://127.0.0.1:18787/v1/chat/completions`，含 CORS 预检支持），兼容单条与批量 JSON 翻译格式，支持 `--latency`、`--jitter`、`--error-rate`（模拟 429 限流）与 `/stats` 统计端点，用于零费用长测真实 MV3 Service Worker + `OpenAIBatchTranslator` 链路。
- `scripts/soak-suite.mjs`：**过夜无人值守多场景编排器**。自动备份并在结束/中断时恢复扩展原始配置、通过 `chrome.storage.local` 自动切换引擎/翻译开关、按需启停 `mock-openai-server.mjs`、场景间自动 `Page.reload` 清空前一个视频残留 DOM/快照缓冲、每轮跑完自动执行快照 Diff（可选 `--prune-snapshots` 释放磁盘）并增量刷新单文件晨检总览仪表盘 `suite-report.html`。

---

## 二、标准运行步骤

### 1. 构建并准备独立测试 Edge
```powershell
pnpm build
```

若尚未启动独立测试浏览器，在用户 PowerShell 中执行（勿附加到日常 Edge 配置）：
```powershell
& "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222 --user-data-dir="C:\Users\kutta\AppData\Local\yt-canvas-danmaku-edge-test" --load-extension="e:\work\jsProject\yt-canvas-danmaku\.output\chrome-mv3" --no-first-run --no-default-browser-check https://www.youtube.com
```
如果测试浏览器已打开，每次 `pnpm build` 后在 `edge://extensions` 刷新扩展，再刷新目标 YouTube 视频标签页。

### 2. 1 分钟链路冒烟（推荐每次换场景前先跑）
```powershell
node scripts/soak-monitor.mjs --duration-sec 60 --interval 5 --gc-every 25 --no-snapshots
```
确认启动横幅里 `Extension: engine=... | isReplay=... | source=...` 正常输出且有有效数值。

### 3. 正式 30–60 分钟长测
```powershell
# 稳态 30 分钟 + 3 点 Heap Snapshot（T=5/18/30m）
node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30

# 30 分钟 + 每 10 分钟自动暂停/快进/回退扰动
node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30 --perturb

# 60 分钟 + 扰动 + 播完自动重播（适合较短录播）
node scripts/soak-monitor.mjs --duration 60 --snapshots 5,30,60 --perturb --loop-video

# 纯性能/原生内存长测（不采快照，彻底排除快照自身约 120MB PartitionAlloc 台阶）
node scripts/soak-monitor.mjs --duration 45 --no-snapshots
```

### 4. 过夜无人值守多场景自动化套件（推荐）
无需人工切设置、手动刷新或手启 Mock 服务，睡前一条命令依次跑完多个场景，醒来直接看 `.output/soak-runs/suite-*/suite-report.html`：

```powershell
# 睡前推荐（基于当前打开的长录播，自动循环播放）：4 场景 x 30m ≈ 2 小时
# 依次跑：vod-canvas -> vod-css-pip(缩放) -> vod-canvas-pip(反复开关) -> vod-css-tl(Mock翻译)
node scripts/soak-suite.mjs --preset overnight --mute --prune-snapshots

# 同时覆盖 24h 直播间 + 长录播（先跑直播再跑录播，6 场景 x 30m ≈ 3 小时）
node scripts/soak-suite.mjs --preset overnight --mute --prune-snapshots `
  --live-url "https://www.youtube.com/watch?v=<LIVE_ID>" `
  --vod-url "https://www.youtube.com/watch?v=<VOD_ID>"

# 日常快速回归（每场景 5 分钟，快照 @ 1,5m）
node scripts/soak-suite.mjs --preset quick --scenarios vod-canvas,vod-css-pip,vod-css-tl --mute

# 纯原生内存曲线深测（无快照，每场景 45 分钟）
node scripts/soak-suite.mjs --preset deep --mute
```
> 套件启动时会自动把原始配置备份到 `original-config-backup.json`，每个场景刷新后默认自动折叠右侧 YouTube 原生聊天框（走 `direct` 干净基准，可通过 `--chat native` 或 `--chat keep` 覆写）；无论正常完成还是 `Ctrl+C` 中断都会自动关闭 PiP、停掉 Mock 服务并恢复原始设置；每个场景结束后都会增量更新 `suite-report.html`。

### 5. 离线重跑报告与快照 Diff
```powershell
# 重新生成单场景终端摘要 + report.html + summary.json
node scripts/soak-report.mjs .output/soak-runs/<run-dir>

# 流式对比首/中/尾三份 .heapsnapshot（含 YouTube 噪声 vs 扩展对象归属拆分）
node scripts/soak-diff-snapshots.mjs .output/soak-runs/<run-dir> --top 30

# 离线重绘套件总览仪表盘
node scripts/soak-suite.mjs --render-report .output/soak-runs/suite-<timestamp>
```

---

## 三、已验证基线与历史发现

### 场景 1：录播（VOD Replay）+ CSS 引擎（已验证通过）
- **历史问题与修复**：
  - 首轮 45 分钟快照 Diff 发现 `blink::PlainTextNode` 呈纯线性增长（`1,409 -> 4,304 -> 7,280`，`+5,871` 个 / `+7.11 MB` Oilpan + HarfBuzz 原生缓冲），根因是 `TextMeasurer` 对每条唯一弹幕调用 `OffscreenCanvas.measureText()` 触发 Chromium `CanvasTextNG`（`PlainTextPainter::FrameShapeCache`）持续缓存。
  - 已在 `src/core/engineCommon.ts` 将 `TextMeasurer` 改为按字体维护有界字符/脚本宽度表（单元测试见 `tests/textMeasurer.test.ts`）。
- **修复后双 30 分钟验证结果（折叠原生聊天窗，走 `direct` 模式，165Hz 显示器）**：
  - `blink::PlainTextNode`：`80 -> 126 -> 138`（稳态轮）与 `105 -> 164 -> 173`（扰动轮），增长降幅 ~99% 且后半程完全收敛。
  - `Detached DOM`：`6,493 -> 6,494`（稳态）与 `6,737 -> 6,741`（扰动），托管堆总大小基本持平。
  - `JS Heap (Post-GC)`：30 分钟净变化 `+1.6 ~ +2.2 MB`；`DOM Nodes`：`+12 ~ +21`；`EventListeners`：`-3 ~ +18`。
  - `ReplayBuffer`：桶结构差 `0`，最大历史滞留 `60s`（阈值 `<= 65s`），峰值 `456 ~ 657` actions，经多轮快进/回退扰动无异常。
  - `CSS Engine`：账本差 `0`、孤儿节点 `0`、`elPool <= 64`、Shadow DOM 单例 `<= 1`、扩展错误 `0`。
  - 流畅度：P95 稳定在 **`6.25 ~ 6.31 ms`**（跑满 165Hz），稳态 30 分钟仅 2 次 LongTask（最大 59ms）。

### 场景 2：真实高活跃直播间 + Canvas 2D 引擎（已验证通过，`live-canvas-20261221-173242`）
- **配置**：实时直播间（`direct` 模式折叠原生聊天窗）、`Canvas 2D` 引擎、30 分钟 + 3 点快照（T=5/18/30m）。
- **验证结果（扩展自身全部零泄漏、零误差）**：
  - `Canvas 2D`：账本差 `0`，同屏峰值 **`99`** 条弹幕，`imageCache = 87/512`，`imagePending = 0/0`，`drawScratch = 99`，`dpr = 1.5`。
  - `直播队列与去重`：`livePaceQueue` 峰值 `15`（稳态均值 `3.4`），`recentMsgIds = 300/300`（LRU 满载收敛），Shadow DOM 单例 `1`，扩展错误 `0`。
  - `流畅度与 GPU`：P95 **`6.255 -> 6.268 ms`**（跑满 165Hz），**LongTask 0 次**；`OS GPU 私有内存` `388.7 -> 380.5 MB`（`-8.18 MB`）。
  - `快照 Diff 归属`：本扩展（`chrome-extension://...`）对象增长 **`+0`**，`OffscreenCanvas`（`12 -> 7 -> 52`）仅对应快照瞬间的同屏弹幕数（`16 -> 28 -> 99`），`PlainTextNode` 仅 `85 -> 117 -> 184`。
- **已知页面噪声（非扩展问题）**：
  - 报告中 `DOM Nodes (+3,448)` 与 `EventListeners (+2,304)` 触发阈值告警，经快照 Diff 确认为 **YouTube 直播页自身每 ~30s 轮询 `updated_metadata` 重建简介区 `<a class="ytAttributedStringLink">` 链接时未释放旧 Detached 节点**（`+1,536` 个元素、`+3,072` 个 `RegisteredEventListener`），现已由 `soak-diff-snapshots.mjs` 自动识别归类。

### 场景 3：录播 + CSS 引擎 + Document PiP（已验证通过，`replay-css-pip-20261221-180612` & `suite-overnight-20261221-195215/02-vod-css-pip`）
- **配置**：录播回放（`direct` 模式）、`CSS` 引擎、`--open-pip` 全程 Document PiP + `pip-resize` 扰动（`Browser.setWindowBounds` 缩放 + 可信点击 `#yt-cd-pip-fit`）、30 分钟 + 3 点快照。
- **验证结果（`02-vod-css-pip` 干净重载轮）**：
  - `JS Heap (Post-GC)`：`106.28 -> 109.28 MB`（`+3.0 MB`，`R²=0.475`）；干净非快照 Post-GC `OS Renderer` `630.4 -> 665.2 MB`（`+34.8 MB` 且后程回落），`OS GPU` `341.1 -> 323.4 MB`（`-17.7 MB`）。
  - `DOM / Listeners / PiP`：`DOM Nodes` `+19`、`EventListeners` `+32`、`PiP DOM 节点` `802 -> 802`（斜率 **`0/min`**）、`pipFitBtn <= 1`；2 轮 `pip_resize_cdp` 均触发 `fitShown=true`、`fitClicked=true` 并平滑恢复。
  - `流畅度与引擎`：`PiP rAF` `117/117` 全程跑满 **`6.214 ms`**（165Hz，**0 次 LongTask**）；`CSS` 账本差 `0`、孤儿 `0`、`elPool <= 61`、`ReplayBuffer` 差 `0`、滞留 `60s`、快照本扩展对象增量 **`+0`**、扩展错误 `0`。

### 场景 4：录播 + Canvas 2D 引擎（稳态 + 扰动 + PiP 反复开关，已验证通过，`suite-overnight-20261221-195215/01 & 03`）
- **`01-vod-canvas`（录播 + Canvas 2D + 暂停快进/剧场缩放扰动）**：
  - `JS Heap (Post-GC)`：`82.86 -> 85.15 MB`（`+2.29 MB`）；干净非快照 Post-GC `OS Renderer` `760.4 -> 790.1 MB`（`+29.7 MB`）、`OS GPU` `457.4 -> 462.2 MB`（`+4.8 MB`）。
  - `Canvas 2D`：账本差 `0`，同屏峰值 `72`，`imageCache = 112/512`，`imagePending 峰/尾 = 1/0`，`dpr = 1.5`；`PlainTextNode` `116 -> 184 -> 156`，`OffscreenCanvas` `30 -> 58 -> 13`（`-17`），本扩展对象增量 **`+0`**。
  - 流畅度：P95 **`6.3 ms`**，**0 次 LongTask**，扩展错误 `0`。
- **`03-vod-canvas-pip`（录播 + Canvas 2D + 每 10m 反复开关并缩放 PiP）**：
  - `JS Heap (Post-GC)`：`103.71 -> 109.1 MB`（`+5.39 MB`）；干净非快照 Post-GC `OS Renderer` `676.3 -> 698.2 MB`（`+21.9 MB`）、`OS GPU` `472.8 -> 468.0 MB`（`-4.8 MB`）。
  - `DOM / Listeners`：`DOM Nodes` `+40`、`EventListeners` **`+2`**（反复 `open_resize_close` PiP 零监听器泄漏），`Detached DOM` **`+0`**，扩展错误 `0`。

### 场景 5：录播 + CSS + 本地 Mock OpenAI 批量翻译（已验证通过，`suite-overnight-20261221-195215/04-vod-css-tl`）
- **配置**：`mock-openai-server.mjs`（120ms 延迟 + **2% 429 限流错误注入**）、`lazy` 异步翻译刷新（覆盖 `updateMessage()` 链路）、30 分钟 + 3 点快照。
- **验证结果**：
  - **吞吐与恢复**：累计处理 **4,677 次请求（2,956 单条 + 1,631 批量）/ 6,774 条弹幕**，成功承受 **90 次 429 限流报错**，零卡死、零扩展报错。
  - **Service Worker 队列与缓存**：`translationCache = 1000/1000`（LRU 满载收敛）、`inflight <= 3`、`openai.pendingCount <= 2/64`、`openai.activeRequests <= 1/4`、`evicted = 0`、`expired = 0`；除主页面外的全部渲染/SW 进程合计私有内存全程稳定在 `376 -> 385 MB`（基本持平）。
  - **主页面指标**：`JS Heap` `82.23 -> 84.23 MB`（`+2.0 MB`）、`DOM Nodes` `+14`、`EventListeners` `+38`、`Detached DOM` `+1`、本扩展对象增量 **`+0`**、`PlainTextNode` `91 -> 154 -> 162`、P95 **`6.259 ms`**；干净 `OS Renderer` `+102 MB` 为 30 分钟连续无 seek 播放下 YouTube 自身 MSE 音视频 SourceBuffer 缓冲增长（`01`/`02`/`03` 带扰动轮仅为 `+22 ~ +35 MB`）。

---

## 四、扩展场景执行清单

以下所有场景均已接入 `soak-monitor.mjs`、`soak-report.mjs` 与 `soak-diff-snapshots.mjs` 的自动识别与专属审计项；切换场景前建议先跑一次 1 分钟冒烟验证链路：

### 场景 2：Canvas 2D 引擎（录播 / 直播）
- 在扩展设置 → 常规中将渲染引擎切换为 `Canvas 2D`。
- 运行命令：
  ```powershell
  # 1 分钟冒烟
  node scripts/soak-monitor.mjs --duration-sec 60 --interval 5 --gc-every 25 --no-snapshots

  # 30 分钟稳态 + 3 点快照（含窗口/剧场尺寸扰动可加 --perturb --perturb-mode resize）
  node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30
  ```
- 重点关注：
  - `engine.imageCacheSize`（是否稳定在容量上限 `512` 内）与 `engine.imagePendingSize`（是否回落至 0）；
  - `engine.drawScratchLength` 与 `itemsByIdSize === activeCount`、`laneItemsTotal === expectedLaneSlots`；
  - `OS GPU 进程私有内存` 与 `OS Renderer 私有内存`（`OffscreenCanvas` / `CanvasRenderingContext2D` 贴图与离屏缓冲是否稳定回收）；
  - 快照 Diff 中的 `OffscreenCanvas`、`HTMLImageElement`、`ImageBitmap`、`CanvasRenderingContext2D`。

### 场景 3：真实高活跃直播间（Live Stream）
- 打开高弹幕实时直播间（支持 `/watch?v=...` 与 `/live/...`），建议先折叠右侧原生聊天窗测 `direct` 模式，再展开测 `native` 对照。
- 运行命令：
  ```powershell
  # 30 分钟直播稳态（CSS 或 Canvas 均可，输出目录自动命名为 live-css-* / live-canvas-*）
  node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30

  # 带周期剧场尺寸扰动
  node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30 --perturb --perturb-mode resize
  ```
- 重点关注：
  - `content.livePaceQueueLength` 是否平滑回落、无持续积压；
  - `content.recentMsgIdsSize` 是否始终 `<= 300`；
  - 长期 `fetchLiveChatStream` 续传与隐藏标签页恢复（`visibilitychange`）是否泄漏定时器或消息。

### 场景 4：Document PiP 画中画场景
- 既可手动点击播放器右下角 PiP 按钮后启动监控，也可直接传 `--open-pip` 让监控脚本通过可信 CDP 点击自动打开 PiP。
- `soak-monitor.mjs` 的 rAF 探针会在 PiP 开启时自动切换到 `documentPictureInPicture.window.requestAnimationFrame`（终端显示 `P95=...ms(pip)`），即使主标签页最小化或切到后台也能真实测量 PiP 帧率。
- 运行命令：
  ```powershell
  # 稳态 PiP 长测（自动打开 PiP 并持续 30 分钟）
  node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30 --open-pip

  # PiP 窗口缩放 + 自适应按钮扰动（验证 ResizeObserver、Canvas 重建、#yt-cd-pip-fit）
  node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30 --open-pip --perturb --perturb-mode pip-resize

  # 反复开关 PiP 生命周期压力测（验证 AbortController、事件监听器、Shadow DOM 迁移回收）
  node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30 --perturb --perturb-every 5 --perturb-mode pip-toggle
  ```
- 重点关注：
  - 跨主文档 + PiP 文档单例计数：`uiHostCount <= 1`、`modalHostCount <= 1`、`cssLayerCount <= 1`、`canvasLayerCount <= 1`、`pip.fitBtnCount <= 1`；
  - `pip.domNodes` 是否收敛、`JSEventListeners` 在反复 `pip-toggle` 后是否回落；
  - 快照 Diff 中的 `PictureInPicture`、`AbortController`、`AbortSignal`、`ResizeObserver`。

### 场景 5：翻译链路（本地 Mock OpenAI API，零费用）
- 因为 `src/core/llmBatchTranslator.ts` 的 `isAllowedApiUrl()` 已放行 `http://127.0.0.1`，可用仓库内置的 `mock-openai-server.mjs` 完整压测 MV3 Service Worker + `OpenAIBatchTranslator` + `updateMessage` 链路：
  1. 在新终端启动本地 Mock 服务：
     ```powershell
     # 默认 120ms (+/-40ms) 延迟，零报错；加 --error-rate 0.05 可注入 5% 的 429 限流恢复测试
     node scripts/mock-openai-server.mjs --port 18787 --latency 120 --jitter 40
     ```
  2. 在扩展设置 → 翻译中开启翻译：
     - 服务商：`OpenAI 兼容接口`
     - API 地址：`http://127.0.0.1:18787/v1/chat/completions`
     - API Key：`mock-soak-key`（任意非空字符串）
     - 模型名：`mock-mini`
  3. 启动监控：
     ```powershell
     node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30
     ```
- 重点关注：
  - `sw.diag.translationCacheSize`（上限 `1000`）、`inflightTranslationsSize` 是否回落、无悬空 Promise；
  - `sw.diag.openai` 中的 `activeRequests <= 4`、`pendingCount <= 64`、`bucketCount` 与 `activeTimers` 是否收敛；
  - `sw.jsHeapUsedMB` 稳态斜率，以及 `http://127.0.0.1:18787/stats` 展示的批合并效率与并发峰值。

### 场景 6：SPA 切视频（后续可选）
- 可在监控结束后对比单次或多次 SPA 切视频前后的 `yt-navigate-start` / `yt-navigate-finish` 监听器与 Shadow DOM 单例状态。

---

## 五、解读数据时的已知注意事项

- **首次 Heap Snapshot 会抬高 OS Renderer 私有内存约 100–150 MB**：这是 V8 序列化堆图在 PartitionAlloc 留下的常驻提交页，属于一次性台阶而非泄漏；`soak-report.mjs` 已默认从首快照之后的 Post-GC 基线计算 OS 内存斜率。若想看最纯净的 OS 原生内存曲线，请使用 `--no-snapshots`。
- **YouTube 原生聊天窗开销显著**：开启右侧原生聊天窗（`native` 模式）时，YouTube 自身会额外带来约 40,000+ DOM 节点、+400 MB Renderer 内存与高频 Layout；验证扩展自身开销时优先折叠原生聊天窗（`direct` 模式）做基准，再叠加 `native` 模式对照。
- **多行卡片的轨道数**：SuperChat / Sticker 等卡片单条会占 2–3 条轨道，因此账本校验必须比较 `laneItemsTotal === expectedLaneSlots` 而非 `activeCount`。
