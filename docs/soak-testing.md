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
- **内容脚本入口**：`globalThis.__YTCD_DIAG__.snapshot()`（`src/entrypoints/youtube.content.tsx`）
  - 汇总视频播放状态、`engineMode`、`activeSource`（`direct` / `native`）、`engine`、`replayBuffer`、去重 LRU（`recentMsgIdsSize`）、直播平滑队列（`livePaceQueueLength`）、Observer/Timer 标志及 Shadow DOM 单例计数（`uiHostCount` / `modalHostCount` / `cssLayerCount` / `canvasLayerCount`）。
- **Service Worker 入口**：`globalThis.__YTCD_BG_DIAG__.snapshot()`（`src/entrypoints/background.ts`）
  - 汇总 `translationCacheSize`、`inflightTranslationsSize`、`tabNoncesSize`、`pendingNoncesSize`、`activeTranslations`、`pendingQueueUnsettled`。

### 2. 外部监控与分析脚本（Node 22 原生 `fetch` / `WebSocket`，零依赖）
- `scripts/soak-monitor.mjs`：连接独立测试 Edge 的 CDP（默认 `127.0.0.1:9222`），周期采集 Watch 页 CDP `Performance.getMetrics`、轻量 `rAF`/`longtask` 探针、`__YTCD_DIAG__`、`chatframe`、Service Worker 及 Windows 进程树内存/CPU（Browser / GPU / Renderer）；每 5 分钟强制 GC 采基线，按计划点流式落盘 `.heapsnapshot`；所有数据默认写入 `.output/soak-runs/<run-id>/`（已在 `.gitignore` 忽略）。
- `scripts/soak-report.mjs`：读取 `metrics.jsonl` / `events.jsonl` / `meta.json`，做稳态 OLS 回归分析、前后 25% 性能劣化对比与白盒不变量校验，输出终端摘要、`summary.json` 及零外链单文件 HTML 报告 `report.html`。
- `scripts/soak-diff-snapshots.mjs`：流式解析并对比同一次运行内的多份 V8 `.heapsnapshot`（跳过庞大的 `"edges"` 段，低内存快速运行），按自占用大小和数量变化列出增长 Top 对象及扩展/DOM/动画相关构造器。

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

### 4. 离线重跑报告与快照 Diff
```powershell
# 重新生成终端摘要 + report.html + summary.json
node scripts/soak-report.mjs .output/soak-runs/<run-dir>

# 流式对比首/中/尾三份 .heapsnapshot
node scripts/soak-diff-snapshots.mjs .output/soak-runs/<run-dir> --top 30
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

---

## 四、后续场景扩展清单（给新对话的接力指引）

下一次继续审查时，可直接按以下优先级扩展覆盖：

1. **录播 / 直播 + Canvas 2D 引擎**
   - 切换设置中的渲染引擎为 `Canvas 2D`，复跑 `node scripts/soak-monitor.mjs --duration 30 --snapshots 5,18,30`。
   - 重点关注：
     - `engine.imageCacheSize`（是否稳定在容量上限内）与 `engine.imagePendingSize`（是否始终回落至 0）；
     - `OS GPU 进程私有内存` 与 `OS Renderer 私有内存`（`OffscreenCanvas` 离屏位图与贴图是否稳定回收）；
     - 可以在 `scripts/soak-report.mjs` 中为 `engine === 'canvas'` 补充专用图表与 `imageCacheSize` / `imagePendingSize` / `drawScratchLength` 审查项。
2. **真实高活跃直播间（Live Stream）**
   - 打开高弹幕实时直播间（建议分别测 `direct` 折叠聊天窗与 `native` 展开聊天窗）。
   - 重点关注：`content.livePaceQueueLength` 是否存在积压、长期运行中 `fetchLiveChatStream` 续传与隐藏标签页恢复（`visibilitychange`）是否泄漏定时器或消息。
3. **翻译链路（Google / OpenAI 批量翻译）**
   - 开启翻译后长跑 30 分钟，重点观察 `sw.diag` 中的 `translationCacheSize`（上限 1000）、`inflightTranslationsSize`、`pendingQueueUnsettled` 以及 Service Worker `jsHeapUsedMB`。
   - 如需更细粒度的 OpenAI 批次队列观测，可在 `src/core/llmBatchTranslator.ts` 新增 `getDiagnostics()` 并接入 `src/entrypoints/background.ts` 的 `__YTCD_BG_DIAG__`。
4. **SPA 切视频与窗口尺寸扰动**
   - 可在 `scripts/soak-monitor.mjs` 的 `--perturb` 中增加剧场模式切换（触发 `ResizeObserver` / Canvas 重建）或 SPA 导航切视频再返回（验证 `yt-navigate-start` / `yt-navigate-finish` 是否导致监听器或 Shadow DOM 残留）。

---

## 五、解读数据时的已知注意事项

- **首次 Heap Snapshot 会抬高 OS Renderer 私有内存约 100–150 MB**：这是 V8 序列化堆图在 PartitionAlloc 留下的常驻提交页，属于一次性台阶而非泄漏；`soak-report.mjs` 已默认从首快照之后的 Post-GC 基线计算 OS 内存斜率。若想看最纯净的 OS 原生内存曲线，请使用 `--no-snapshots`。
- **YouTube 原生聊天窗开销显著**：开启右侧原生聊天窗（`native` 模式）时，YouTube 自身会额外带来约 40,000+ DOM 节点、+400 MB Renderer 内存与高频 Layout；验证扩展自身开销时优先折叠原生聊天窗（`direct` 模式）做基准，再叠加 `native` 模式对照。
- **多行卡片的轨道数**：SuperChat / Sticker 等卡片单条会占 2–3 条轨道，因此账本校验必须比较 `laneItemsTotal === expectedLaneSlots` 而非 `activeCount`。
