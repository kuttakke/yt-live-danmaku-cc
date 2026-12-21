#!/usr/bin/env node
/**
 * Offline analyzer and single-file HTML report generator for soak-monitor.mjs outputs.
 *
 * Usage:
 *   node scripts/soak-report.mjs .output/soak-runs/replay-css-20261220-200000
 *   node scripts/soak-report.mjs .output/soak-runs/.../metrics.jsonl --warmup-min 5
 */

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
	const args = { input: '', warmupMin: null };
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (token === '--warmup-min') {
			args.warmupMin = Number(argv[++i]);
		} else if (!token.startsWith('-') && !args.input) {
			args.input = token;
		}
	}
	if (!args.input) {
		throw new Error(
			'Usage: node scripts/soak-report.mjs <run-dir-or-metrics.jsonl> [--warmup-min N]',
		);
	}
	return args;
}

function round(val, digits = 2) {
	if (typeof val !== 'number' || !Number.isFinite(val)) return null;
	const p = 10 ** digits;
	return Math.round(val * p) / p;
}

function readJsonl(filePath) {
	if (!fs.existsSync(filePath)) return [];
	const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
	const out = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed));
		} catch {
			// Skip partial trailing line if monitor was hard-killed
		}
	}
	return out;
}

function olsRegression(points) {
	// points: Array<{ xMin: number, y: number }>
	const n = points.length;
	if (n === 0) return null;
	let sumX = 0;
	let sumY = 0;
	let minY = Infinity;
	let maxY = -Infinity;
	for (const p of points) {
		sumX += p.xMin;
		sumY += p.y;
		if (p.y < minY) minY = p.y;
		if (p.y > maxY) maxY = p.y;
	}
	const meanX = sumX / n;
	const meanY = sumY / n;
	if (n < 2) {
		return {
			count: n,
			start: round(points[0].y, 3),
			end: round(points[0].y, 3),
			netDelta: 0,
			min: round(minY, 3),
			max: round(maxY, 3),
			mean: round(meanY, 3),
			slopePerMin: 0,
			r2: 0,
		};
	}

	let sxx = 0;
	let sxy = 0;
	let syy = 0;
	for (const p of points) {
		const dx = p.xMin - meanX;
		const dy = p.y - meanY;
		sxx += dx * dx;
		sxy += dx * dy;
		syy += dy * dy;
	}
	const slope = sxx > 0 ? sxy / sxx : 0;
	const r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
	const start = points[0].y;
	const end = points[n - 1].y;

	return {
		count: n,
		start: round(start, 3),
		end: round(end, 3),
		netDelta: round(end - start, 3),
		min: round(minY, 3),
		max: round(maxY, 3),
		mean: round(meanY, 3),
		slopePerMin: round(slope, 4),
		r2: round(r2, 3),
	};
}

function extractPoints(records, getter) {
	const pts = [];
	for (const r of records) {
		const y = getter(r);
		if (typeof y === 'number' && Number.isFinite(y) && typeof r.elapsedSec === 'number') {
			pts.push({ xMin: r.elapsedSec / 60, y });
		}
	}
	return pts;
}

function meanOf(records, getter) {
	let sum = 0;
	let count = 0;
	for (const r of records) {
		const v = getter(r);
		if (typeof v === 'number' && Number.isFinite(v)) {
			sum += v;
			count++;
		}
	}
	return count > 0 ? round(sum / count, 3) : null;
}

function maxOf(records, getter) {
	let max = -Infinity;
	let found = false;
	for (const r of records) {
		const v = getter(r);
		if (typeof v === 'number' && Number.isFinite(v)) {
			if (v > max) max = v;
			found = true;
		}
	}
	return found ? round(max, 3) : null;
}

function analyzeRun(records, events, meta, warmupMinOverride) {
	if (records.length === 0) {
		throw new Error('metrics.jsonl contains no valid samples.');
	}

	const totalDurationSec = records[records.length - 1].elapsedSec ?? 0;
	const totalDurationMin = totalDurationSec / 60;
	const warmupMin =
		warmupMinOverride !== null && Number.isFinite(warmupMinOverride)
			? warmupMinOverride
			: totalDurationMin >= 15
				? 5
				: round(totalDurationMin * 0.15, 2);

	const steady = records.filter((r) => (r.elapsedSec ?? 0) >= warmupMin * 60);
	const effectiveSteady = steady.length >= 2 ? steady : records;
	const steadyRegular = effectiveSteady.filter((r) => !r.postGc);
	const steadyPostGc = effectiveSteady.filter((r) => r.postGc);
	const steadyPostGcClean = steadyPostGc.filter((r) => !r.afterSnapshot);

	// Split steady-state into early vs late quarters for degradation checks
	const regSrc = steadyRegular.length >= 4 ? steadyRegular : effectiveSteady;
	const qLen = Math.max(1, Math.floor(regSrc.length / 4));
	const earlySlice = regSrc.slice(0, qLen);
	const lateSlice = regSrc.slice(-qLen);

	const heapSource = steadyPostGc.length >= 2 ? steadyPostGc : effectiveSteady;
	// Prefer non-snapshot Post-GC samples for DOM/Listeners so 25s snapshot freezes don't skew trends.
	const domBaselineSource =
		steadyPostGcClean.length >= 2
			? steadyPostGcClean
			: steadyRegular.length >= 2
				? steadyRegular
				: effectiveSteady;
	const domBaselineMode =
		steadyPostGcClean.length >= 2 ? 'postGc' : steadyRegular.length >= 2 ? 'regular' : 'allSamples';

	// Taking the first V8 heap snapshot commits ~100-150 MB of native C++ serialization buffers in
	// PartitionAlloc. When snapshots are enabled, measure OS memory steady-state from the first
	// post-snapshot Post-GC baseline onward so that one-time snapshot step does not skew the slope.
	const firstSnapIdx = effectiveSteady.findIndex((r) => r.afterSnapshot);
	const osPostGcAfterSnap =
		firstSnapIdx >= 0 ? effectiveSteady.slice(firstSnapIdx).filter((r) => r.postGc) : [];
	const osBaselineSource =
		osPostGcAfterSnap.length >= 2
			? osPostGcAfterSnap
			: steadyPostGc.length >= 2
				? steadyPostGc
				: effectiveSteady;
	const osBaselineMode =
		osPostGcAfterSnap.length >= 2
			? 'postSnapGc'
			: steadyPostGc.length >= 2
				? 'postGc'
				: 'allSamples';

	const trends = {
		jsHeapPostGcMB: olsRegression(extractPoints(heapSource, (r) => r.cdp?.jsHeapUsedMB)),
		jsHeapPostGcMode: steadyPostGc.length >= 2 ? 'postGc' : 'allSamples',
		jsHeapAllMB: olsRegression(extractPoints(effectiveSteady, (r) => r.cdp?.jsHeapUsedMB)),
		domNodes: olsRegression(extractPoints(domBaselineSource, (r) => r.cdp?.nodes)),
		domNodesMode: domBaselineMode,
		eventListeners: olsRegression(extractPoints(domBaselineSource, (r) => r.cdp?.listeners)),
		osBaselineMode,
		osRendererMaxMB: olsRegression(
			extractPoints(osBaselineSource, (r) => r.os?.rendererMaxPrivateMB),
		),
		osRendererPeakMB: maxOf(effectiveSteady, (r) => r.os?.rendererMaxPrivateMB),
		osGpuPrivateMB: olsRegression(extractPoints(osBaselineSource, (r) => r.os?.gpuPrivateMB)),
		osGpuPeakMB: maxOf(effectiveSteady, (r) => r.os?.gpuPrivateMB),
		osTotalPrivateMB: olsRegression(extractPoints(osBaselineSource, (r) => r.os?.totalPrivateMB)),
		osHandles: olsRegression(extractPoints(osBaselineSource, (r) => r.os?.totalHandles)),
		replayActions: olsRegression(
			extractPoints(effectiveSteady, (r) => r.ext?.replayBuffer?.actionCount),
		),
		replayBuckets: olsRegression(
			extractPoints(effectiveSteady, (r) => r.ext?.replayBuffer?.timestampBuckets),
		),
		cssMeasureCache: olsRegression(
			extractPoints(effectiveSteady, (r) => r.ext?.engine?.measureCacheSize),
		),
	};

	const perfCompare = {
		fps: {
			early: meanOf(earlySlice, (r) => r.frame?.fps),
			late: meanOf(lateSlice, (r) => r.frame?.fps),
		},
		frameP95Ms: {
			early: meanOf(earlySlice, (r) => r.frame?.p95Ms),
			late: meanOf(lateSlice, (r) => r.frame?.p95Ms),
			max: maxOf(effectiveSteady, (r) => r.frame?.p95Ms),
		},
		dropped33Pct: {
			early: meanOf(earlySlice, (r) => r.frame?.dropped33Pct),
			late: meanOf(lateSlice, (r) => r.frame?.dropped33Pct),
			max: maxOf(effectiveSteady, (r) => r.frame?.dropped33Pct),
		},
		longTasksPerSample: {
			early: meanOf(earlySlice, (r) => r.frame?.longTaskCount),
			late: meanOf(lateSlice, (r) => r.frame?.longTaskCount),
			total: effectiveSteady.reduce((acc, r) => acc + (r.frame?.longTaskCount ?? 0), 0),
			maxDurationMs: maxOf(effectiveSteady, (r) => r.frame?.longTaskMaxMs),
		},
		scriptMsPerSec: {
			early: meanOf(earlySlice, (r) => r.cdp?.scriptMsPerSec),
			late: meanOf(lateSlice, (r) => r.cdp?.scriptMsPerSec),
		},
		rendererCpuPct: {
			early: meanOf(earlySlice, (r) => r.os?.rendererCpuPct),
			late: meanOf(lateSlice, (r) => r.os?.rendererCpuPct),
		},
		gpuCpuPct: {
			early: meanOf(earlySlice, (r) => r.os?.gpuCpuPct),
			late: meanOf(lateSlice, (r) => r.os?.gpuCpuPct),
		},
	};

	// White-box invariants across ALL samples
	const extSamples = records.filter((r) => r.ext);
	const invariants = {
		extSamplesCount: extSamples.length,
		maxItemsByIdDiff: maxOf(extSamples, (r) =>
			typeof r.ext?.engine?.itemsByIdSize === 'number' &&
			typeof r.ext?.engine?.activeCount === 'number'
				? Math.abs(r.ext.engine.itemsByIdSize - r.ext.engine.activeCount)
				: null,
		),
		maxLaneItemsDiff: maxOf(extSamples, (r) => {
			const eng = r.ext?.engine;
			if (!eng || typeof eng.laneItemsTotal !== 'number') return null;
			const expected =
				typeof eng.expectedLaneSlots === 'number' ? eng.expectedLaneSlots : eng.activeCount;
			return typeof expected === 'number' ? Math.abs(eng.laneItemsTotal - expected) : null;
		}),
		maxOrphanStageChildren: maxOf(extSamples, (r) =>
			typeof r.ext?.engine?.stageChildCount === 'number' &&
			typeof r.ext?.engine?.activeCount === 'number'
				? r.ext.engine.stageChildCount - r.ext.engine.activeCount
				: null,
		),
		maxElPoolSize: maxOf(extSamples, (r) => r.ext?.engine?.elPoolSize),
		maxPendingMount: maxOf(extSamples, (r) => r.ext?.engine?.pendingMountSize),
		maxActiveCount: maxOf(extSamples, (r) => r.ext?.engine?.activeCount),
		maxReplayBucketMismatch: maxOf(extSamples, (r) => {
			const b = r.ext?.replayBuffer;
			if (!b) return null;
			return Math.max(
				Math.abs((b.timestampBuckets ?? 0) - (b.sortedTimesLength ?? 0)),
				Math.abs((b.timestampBuckets ?? 0) - (b.bucketKeySets ?? 0)),
			);
		}),
		maxReplayEvictLagSec: maxOf(extSamples, (r) => {
			const b = r.ext?.replayBuffer;
			if (!b || b.minTimestampMs === null || b.minTimestampMs === undefined) return null;
			return (b.lastOffsetMs - b.minTimestampMs) / 1000;
		}),
		maxUiHostCount: maxOf(extSamples, (r) => r.ext?.content?.uiHostCount),
		maxModalHostCount: maxOf(extSamples, (r) => r.ext?.content?.modalHostCount),
		maxCssLayerCount: maxOf(extSamples, (r) => r.ext?.content?.cssLayerCount),
		maxRecentMsgIds: maxOf(extSamples, (r) => r.ext?.content?.recentMsgIdsSize),
		maxSwInflight: maxOf(records, (r) => r.sw?.diag?.inflightTranslationsSize),
		maxSwPendingUnsettled: maxOf(records, (r) => r.sw?.diag?.pendingQueueUnsettled),
	};

	const rawErr = records[records.length - 1].errors ?? {};
	const lastErr = {
		consoleErrors: rawErr.consoleErrors ?? 0,
		ourExtErrors: rawErr.ourExtErrors ?? rawErr.extConsoleErrors ?? 0,
		otherExtErrors: rawErr.otherExtErrors ?? 0,
		pageUncaughtExceptions:
			rawErr.pageUncaughtExceptions ??
			Math.max(0, (rawErr.uncaughtExceptions ?? 0) - (rawErr.extConsoleErrors ?? 0)),
		extConsoleErrors: rawErr.ourExtErrors ?? rawErr.extConsoleErrors ?? 0,
		uncaughtExceptions: rawErr.uncaughtExceptions ?? 0,
	};

	// Build PASS / WARN / FAIL audit checks
	const checks = [];
	const pushCheck = (name, status, detail, value) => {
		checks.push({ name, status, detail, value });
	};

	// 1. JS Heap trend
	if (trends.jsHeapPostGcMB) {
		const t = trends.jsHeapPostGcMB;
		const status =
			t.slopePerMin > 0.5 && t.netDelta > 15
				? 'FAIL'
				: t.slopePerMin > 0.2 && t.netDelta > 8
					? 'WARN'
					: 'PASS';
		pushCheck(
			`JS Heap 稳态趋势 (${trends.jsHeapPostGcMode === 'postGc' ? 'Post-GC' : '全样本'})`,
			status,
			`斜率 ${t.slopePerMin} MB/min，净变化 ${t.netDelta >= 0 ? '+' : ''}${t.netDelta} MB (R²=${t.r2})`,
			`${t.start} -> ${t.end} MB`,
		);
	}

	// 2. OS Renderer & GPU Private Memory
	const osModeLabel =
		trends.osBaselineMode === 'postSnapGc'
			? '首快照后 Post-GC'
			: trends.osBaselineMode === 'postGc'
				? 'Post-GC'
				: '全样本';
	if (trends.osRendererMaxMB) {
		const t = trends.osRendererMaxMB;
		const status =
			t.slopePerMin > 2.5 && t.netDelta > 80
				? 'FAIL'
				: t.slopePerMin > 1.2 && t.netDelta > 45
					? 'WARN'
					: 'PASS';
		pushCheck(
			`OS Renderer 私有内存 (${osModeLabel})`,
			status,
			`斜率 ${t.slopePerMin} MB/min，净变化 ${t.netDelta >= 0 ? '+' : ''}${t.netDelta} MB，稳态总峰值 ${trends.osRendererPeakMB ?? t.max} MB`,
			`${t.start} -> ${t.end} MB`,
		);
	}
	if (trends.osGpuPrivateMB) {
		const t = trends.osGpuPrivateMB;
		const status =
			t.slopePerMin > 1.0 && t.netDelta > 30
				? 'FAIL'
				: t.slopePerMin > 0.4 && t.netDelta > 15
					? 'WARN'
					: 'PASS';
		pushCheck(
			`OS GPU 进程私有内存 (${osModeLabel})`,
			status,
			`斜率 ${t.slopePerMin} MB/min，净变化 ${t.netDelta >= 0 ? '+' : ''}${t.netDelta} MB，稳态总峰值 ${trends.osGpuPeakMB ?? t.max} MB`,
			`${t.start} -> ${t.end} MB`,
		);
	}

	// 3. DOM Nodes & Event Listeners
	if (trends.domNodes) {
		const t = trends.domNodes;
		const status =
			t.slopePerMin > 80 && t.netDelta > 1500
				? 'FAIL'
				: t.slopePerMin > 25 && t.netDelta > 500
					? 'WARN'
					: 'PASS';
		pushCheck(
			`页面 DOM Nodes 趋势 (${trends.domNodesMode === 'postGc' ? 'Post-GC' : '稳态'})`,
			status,
			`斜率 ${t.slopePerMin} nodes/min，净变化 ${t.netDelta >= 0 ? '+' : ''}${t.netDelta}`,
			`${t.start} -> ${t.end}`,
		);
	}
	if (trends.eventListeners) {
		const t = trends.eventListeners;
		const status =
			t.slopePerMin > 20 && t.netDelta > 300
				? 'FAIL'
				: t.slopePerMin > 5 && t.netDelta > 100
					? 'WARN'
					: 'PASS';
		pushCheck(
			'JS EventListeners 趋势',
			status,
			`斜率 ${t.slopePerMin} /min，净变化 ${t.netDelta >= 0 ? '+' : ''}${t.netDelta}`,
			`${t.start} -> ${t.end}`,
		);
	}

	// 4. White-box CSS engine & ReplayBuffer invariants
	if (invariants.extSamplesCount > 0) {
		const bookMismatch = Math.max(
			invariants.maxItemsByIdDiff ?? 0,
			invariants.maxLaneItemsDiff ?? 0,
		);
		pushCheck(
			'CSS 引擎内部账本一致性',
			bookMismatch === 0 ? 'PASS' : 'FAIL',
			`max(|itemsById-active|)=${invariants.maxItemsByIdDiff ?? 0}, max(|lanes-expectedSlots|)=${invariants.maxLaneItemsDiff ?? 0}`,
			bookMismatch === 0 ? 'OK' : `diff=${bookMismatch}`,
		);

		const orphanMax = invariants.maxOrphanStageChildren ?? 0;
		pushCheck(
			'CSS Stage 孤儿节点检查',
			orphanMax <= 0 ? 'PASS' : 'FAIL',
			`max(stageChildren - activeCount) = ${orphanMax}，elPool 峰值 = ${invariants.maxElPoolSize ?? 0} (上限 64)`,
			orphanMax <= 0 ? '0 orphans' : `+${orphanMax} orphans`,
		);

		const hostMax = Math.max(
			invariants.maxUiHostCount ?? 0,
			invariants.maxModalHostCount ?? 0,
			invariants.maxCssLayerCount ?? 0,
		);
		pushCheck(
			'扩展 Shadow DOM 单例隔离',
			hostMax <= 1 ? 'PASS' : 'FAIL',
			`uiHost<=${invariants.maxUiHostCount}, modalHost<=${invariants.maxModalHostCount}, cssLayer<=${invariants.maxCssLayerCount}`,
			`max=${hostMax}`,
		);

		const bufMismatch = invariants.maxReplayBucketMismatch ?? 0;
		const lagSec = invariants.maxReplayEvictLagSec;
		const bufStatus = bufMismatch > 0 ? 'FAIL' : lagSec !== null && lagSec > 90 ? 'WARN' : 'PASS';
		pushCheck(
			'ReplayBuffer 结构与淘汰水位',
			bufStatus,
			`桶结构差=${bufMismatch}, 最大历史滞留=${lagSec !== null ? `${round(lagSec, 1)}s` : 'N/A'} (正常<=65s), 峰值 actions=${trends.replayActions?.max ?? 0}`,
			bufStatus,
		);
	} else {
		pushCheck(
			'白盒探针 (__YTCD_DIAG__)',
			'WARN',
			'未采集到扩展白盒样本，请确认已用最新代码 pnpm build 并重载扩展',
			'0 samples',
		);
	}

	// 5. Frame & CPU degradation
	if (perfCompare.frameP95Ms.early !== null && perfCompare.frameP95Ms.late !== null) {
		const ratio =
			perfCompare.frameP95Ms.early > 0
				? perfCompare.frameP95Ms.late / perfCompare.frameP95Ms.early
				: 1;
		const status =
			perfCompare.frameP95Ms.late > 33.4 || ratio > 1.5
				? 'FAIL'
				: perfCompare.frameP95Ms.late > 22 || ratio > 1.25
					? 'WARN'
					: 'PASS';
		pushCheck(
			'帧耗时 P95 劣化对比 (前25% vs 后25%)',
			status,
			`P95: ${perfCompare.frameP95Ms.early}ms -> ${perfCompare.frameP95Ms.late}ms (x${round(ratio, 2)})，LongTask 总计 ${perfCompare.longTasksPerSample.total} 次 (最大 ${perfCompare.longTasksPerSample.maxDurationMs ?? 0}ms)`,
			`${perfCompare.frameP95Ms.late}ms`,
		);
	}

	// 6. Errors
	const errStatus =
		lastErr.ourExtErrors > 0 || lastErr.pageUncaughtExceptions > 0
			? 'FAIL'
			: lastErr.consoleErrors > 0
				? 'WARN'
				: 'PASS';
	pushCheck(
		'运行时错误与未捕获异常',
		errStatus,
		`本扩展错误=${lastErr.ourExtErrors}, 页面未捕获异常=${lastErr.pageUncaughtExceptions}, 其他扩展异常=${lastErr.otherExtErrors}, 页面 console.error=${lastErr.consoleErrors}`,
		`ourExt=${lastErr.ourExtErrors} / pageExc=${lastErr.pageUncaughtExceptions}`,
	);

	const overall = checks.some((c) => c.status === 'FAIL')
		? 'FAIL'
		: checks.some((c) => c.status === 'WARN')
			? 'WARN'
			: 'PASS';

	return {
		overall,
		totalSamples: records.length,
		postGcSamples: records.filter((r) => r.postGc).length,
		totalDurationSec: round(totalDurationSec, 1),
		totalDurationMin: round(totalDurationMin, 2),
		warmupMin,
		meta: meta ?? null,
		trends,
		perfCompare,
		invariants,
		errors: lastErr,
		checks,
		eventCount: events.length,
	};
}

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function buildHtmlReport(summary, records, events) {
	// Downsample chart points slightly only if extremely large (>1500 pts)
	const step = Math.max(1, Math.floor(records.length / 1500));
	const chartData = records
		.filter((_, i) => i % step === 0 || i === records.length - 1 || records[i].postGc)
		.map((r) => ({
			t: round((r.elapsedSec ?? 0) / 60, 2),
			postGc: Boolean(r.postGc),
			heap: r.cdp?.jsHeapUsedMB ?? null,
			nodes: r.cdp?.nodes ?? null,
			listeners: r.cdp?.listeners ?? null,
			scriptMs: r.cdp?.scriptMsPerSec ?? null,
			fps: round(r.frame?.fps, 1),
			p95: round(r.frame?.p95Ms, 2),
			lt: r.frame?.longTaskCount ?? null,
			rMem: r.os?.rendererMaxPrivateMB ?? null,
			gMem: r.os?.gpuPrivateMB ?? null,
			tMem: r.os?.totalPrivateMB ?? null,
			rCpu: r.os?.rendererCpuPct ?? null,
			gCpu: r.os?.gpuCpuPct ?? null,
			act: r.ext?.engine?.activeCount ?? null,
			stg: r.ext?.engine?.stageChildCount ?? null,
			pool: r.ext?.engine?.elPoolSize ?? null,
			bufA: r.ext?.replayBuffer?.actionCount ?? null,
			bufB: r.ext?.replayBuffer?.timestampBuckets ?? null,
			lagS:
				r.ext?.replayBuffer && r.ext.replayBuffer.minTimestampMs !== null
					? round((r.ext.replayBuffer.lastOffsetMs - r.ext.replayBuffer.minTimestampMs) / 1000, 1)
					: null,
		}));

	const badgeColor =
		summary.overall === 'PASS' ? '#16a34a' : summary.overall === 'WARN' ? '#d97706' : '#dc2626';

	const checkRows = summary.checks
		.map((c) => {
			const cls = c.status.toLowerCase();
			return `<tr>
				<td><strong>${escapeHtml(c.name)}</strong></td>
				<td><span class="badge ${cls}">${escapeHtml(c.status)}</span></td>
				<td class="mono">${escapeHtml(c.value)}</td>
				<td>${escapeHtml(c.detail)}</td>
			</tr>`;
		})
		.join('\n');

	const interestingEvents = events
		.filter((e) => e.type !== 'run_start' && e.type !== 'run_end')
		.slice(-100)
		.map(
			(e) =>
				`<tr><td class="mono">${escapeHtml(e.iso ?? '')}</td><td class="mono">${escapeHtml(e.type)}</td><td class="mono">${escapeHtml(JSON.stringify(e).slice(0, 260))}</td></tr>`,
		)
		.join('\n');

	const snaps = summary.meta?.snapshots ?? [];
	const snapHtml =
		snaps.length > 0
			? snaps
					.map(
						(s) =>
							`<li><span class="mono">${escapeHtml(s.file)}</span> — T=${s.targetMin}m (${s.sizeMB} MB, ${s.durationMs}ms)</li>`,
					)
					.join('')
			: '<li class="muted">本次运行未生成 Heap Snapshot（可用 --snapshots 5,25,45 开启）。</li>';

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>YT Live Danmaku CC — Soak Test Report (${escapeHtml(summary.overall)})</title>
<style>
	:root {
		--bg: #0f1117;
		--card: #171a23;
		--border: #2a2f3d;
		--text: #e5e7eb;
		--muted: #9ca3af;
		--pass: #22c55e;
		--warn: #f59e0b;
		--fail: #ef4444;
	}
	* { box-sizing: border-box; }
	body {
		margin: 0;
		padding: 24px;
		font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
		background: var(--bg);
		color: var(--text);
		line-height: 1.5;
	}
	.wrap { max-width: 1280px; margin: 0 auto; }
	header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		flex-wrap: wrap;
		gap: 12px;
		padding-bottom: 16px;
		border-bottom: 1px solid var(--border);
		margin-bottom: 20px;
	}
	h1 { margin: 0; font-size: 22px; }
	h2 { margin: 24px 0 12px; font-size: 16px; color: #f3f4f6; }
	.muted { color: var(--muted); font-size: 13px; }
	.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
	.overall {
		padding: 6px 14px;
		border-radius: 999px;
		font-weight: 700;
		background: ${badgeColor};
		color: #fff;
		letter-spacing: 0.04em;
	}
	.cards {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
		gap: 12px;
		margin-bottom: 20px;
	}
	.card {
		background: var(--card);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 12px 14px;
	}
	.card .k { font-size: 12px; color: var(--muted); }
	.card .v { font-size: 20px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
	.card .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
	table {
		width: 100%;
		border-collapse: collapse;
		background: var(--card);
		border: 1px solid var(--border);
		border-radius: 10px;
		overflow: hidden;
		font-size: 13px;
	}
	th, td { padding: 9px 12px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
	th { background: #1e2230; color: #cbd5e1; font-weight: 600; }
	tr:last-child td { border-bottom: none; }
	.badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
	.badge.pass { background: rgba(34,197,94,0.18); color: #4ade80; }
	.badge.warn { background: rgba(245,158,11,0.18); color: #fbbf24; }
	.badge.fail { background: rgba(239,68,68,0.18); color: #f87171; }
	.charts {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(560px, 1fr));
		gap: 16px;
		margin-top: 12px;
	}
	.chart-card {
		background: var(--card);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 14px;
	}
	.chart-title { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
	.chart-title strong { font-size: 14px; }
	.legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
	.legend span::before {
		content: "";
		display: inline-block;
		width: 10px;
		height: 3px;
		margin-right: 5px;
		vertical-align: middle;
		background: var(--c);
	}
	svg.plot { width: 100%; height: 220px; display: block; background: #12151d; border-radius: 6px; }
</style>
</head>
<body>
<div class="wrap">
	<header>
		<div>
			<h1>YT Live Danmaku CC — 长时性能与内存审查报告</h1>
			<div class="muted">
				场景: ${escapeHtml(summary.meta?.initialDiag?.engineMode ?? 'css')} /
				${summary.meta?.initialDiag?.isReplay ? 'VOD Replay' : 'Watch Page'} |
				时长: ${summary.totalDurationMin} min (稳态起算: ${summary.warmupMin} min) |
				样本: ${summary.totalSamples} (Post-GC: ${summary.postGcSamples})
			</div>
			<div class="muted mono">${escapeHtml(summary.meta?.watchUrl ?? '')}</div>
		</div>
		<div class="overall">${escapeHtml(summary.overall)}</div>
	</header>

	<div class="cards">
		<div class="card">
			<div class="k">JS Heap (Post-GC 斜率)</div>
			<div class="v">${summary.trends.jsHeapPostGcMB ? `${summary.trends.jsHeapPostGcMB.slopePerMin} MB/m` : 'N/A'}</div>
			<div class="sub">${summary.trends.jsHeapPostGcMB ? `${summary.trends.jsHeapPostGcMB.start} -> ${summary.trends.jsHeapPostGcMB.end} MB` : ''}</div>
		</div>
		<div class="card">
			<div class="k">OS Renderer 私有内存</div>
			<div class="v">${summary.trends.osRendererMaxMB ? `${summary.trends.osRendererMaxMB.end} MB` : 'N/A'}</div>
			<div class="sub">${summary.trends.osRendererMaxMB ? `斜率 ${summary.trends.osRendererMaxMB.slopePerMin} MB/m | 峰 ${summary.trends.osRendererMaxMB.max} MB` : ''}</div>
		</div>
		<div class="card">
			<div class="k">OS GPU 私有内存</div>
			<div class="v">${summary.trends.osGpuPrivateMB ? `${summary.trends.osGpuPrivateMB.end} MB` : 'N/A'}</div>
			<div class="sub">${summary.trends.osGpuPrivateMB ? `斜率 ${summary.trends.osGpuPrivateMB.slopePerMin} MB/m | 峰 ${summary.trends.osGpuPrivateMB.max} MB` : ''}</div>
		</div>
		<div class="card">
			<div class="k">帧耗时 P95 (前25% -> 后25%)</div>
			<div class="v">${summary.perfCompare.frameP95Ms.early ?? '?'} -> ${summary.perfCompare.frameP95Ms.late ?? '?'} ms</div>
			<div class="sub">LongTask: ${summary.perfCompare.longTasksPerSample.total} 次 (max ${summary.perfCompare.longTasksPerSample.maxDurationMs ?? 0}ms)</div>
		</div>
		<div class="card">
			<div class="k">CSS 孤儿节点 / 账本差</div>
			<div class="v">${summary.invariants.maxOrphanStageChildren ?? '?'} / ${Math.max(summary.invariants.maxItemsByIdDiff ?? 0, summary.invariants.maxLaneItemsDiff ?? 0)}</div>
			<div class="sub">elPool 峰 ${summary.invariants.maxElPoolSize ?? '?'} | 同屏弹幕峰 ${summary.invariants.maxActiveCount ?? '?'}</div>
		</div>
		<div class="card">
			<div class="k">本扩展错误 / 页面异常</div>
			<div class="v">${summary.errors.ourExtErrors} / ${summary.errors.pageUncaughtExceptions}</div>
			<div class="sub">其他扩展: ${summary.errors.otherExtErrors} | console.error: ${summary.errors.consoleErrors}</div>
		</div>
	</div>

	<h2>自动化审查结论</h2>
	<table>
		<thead><tr><th>检查项</th><th>状态</th><th>指标</th><th>详细说明</th></tr></thead>
		<tbody>${checkRows}</tbody>
	</table>

	<h2>趋势图表（横轴：运行分钟）</h2>
	<div class="charts" id="charts"></div>

	<h2>Heap Snapshots</h2>
	<div class="card"><ul>${snapHtml}</ul></div>

	<h2>异常与关键事件 (${events.length} 条记录，展示最近 100 条)</h2>
	<table>
		<thead><tr><th>时间</th><th>类型</th><th>详情</th></tr></thead>
		<tbody>${interestingEvents || '<tr><td colspan="3" class="muted">无异常或扰动事件</td></tr>'}</tbody>
	</table>
</div>

<script>
const DATA = ${JSON.stringify(chartData)};
const WARMUP_MIN = ${JSON.stringify(summary.warmupMin)};

function renderChart(container, title, subtitle, seriesList, yUnit = '') {
	const card = document.createElement('div');
	card.className = 'chart-card';
	const legendHtml = seriesList.map(s => '<span style="--c:' + s.color + '">' + s.label + '</span>').join('');
	card.innerHTML =
		'<div class="chart-title"><strong>' + title + '</strong><span class="muted">' + subtitle + '</span></div>' +
		'<div class="legend">' + legendHtml + '</div>';

	const W = 560, H = 220, padL = 50, padR = 14, padT = 12, padB = 26;
	const maxT = Math.max(0.1, ...DATA.map(d => d.t));
	let minY = Infinity, maxY = -Infinity;
	for (const s of seriesList) {
		for (const d of DATA) {
			const v = s.get(d);
			if (typeof v === 'number' && Number.isFinite(v)) {
				if (v < minY) minY = v;
				if (v > maxY) maxY = v;
			}
		}
	}
	if (!Number.isFinite(minY)) { minY = 0; maxY = 1; }
	if (minY === maxY) { minY = Math.max(0, minY - 1); maxY = maxY + 1; }
	else {
		const span = maxY - minY;
		minY = Math.max(0, minY - span * 0.08);
		maxY = maxY + span * 0.1;
	}

	const sx = (t) => padL + (t / maxT) * (W - padL - padR);
	const sy = (v) => padT + (1 - (v - minY) / (maxY - minY)) * (H - padT - padB);

	let svg = '<svg class="plot" viewBox="0 0 ' + W + ' ' + H + '">';
	// Grid lines
	for (let i = 0; i <= 4; i++) {
		const y = padT + (i / 4) * (H - padT - padB);
		const val = maxY - (i / 4) * (maxY - minY);
		svg += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="#222838" stroke-width="1"/>';
		svg += '<text x="' + (padL - 6) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" fill="#8b95a7" font-size="10">' + val.toFixed(val >= 100 ? 0 : 1) + yUnit + '</text>';
	}
	// Warmup marker
	if (WARMUP_MIN > 0 && WARMUP_MIN < maxT) {
		const wx = sx(WARMUP_MIN);
		svg += '<line x1="' + wx.toFixed(1) + '" y1="' + padT + '" x2="' + wx.toFixed(1) + '" y2="' + (H - padB) + '" stroke="#475569" stroke-dasharray="4 3" stroke-width="1"/>';
	}
	// X ticks
	for (let i = 0; i <= 5; i++) {
		const t = (i / 5) * maxT;
		const x = sx(t);
		svg += '<text x="' + x.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="#8b95a7" font-size="10">' + t.toFixed(1) + 'm</text>';
	}
	// Series paths
	for (const s of seriesList) {
		let dPath = '';
		let started = false;
		for (const row of DATA) {
			const v = s.get(row);
			if (typeof v !== 'number' || !Number.isFinite(v)) { started = false; continue; }
			const x = sx(row.t).toFixed(1);
			const y = sy(v).toFixed(1);
			dPath += (started ? 'L' : 'M') + x + ',' + y;
			started = true;
		}
		if (dPath) {
			svg += '<path d="' + dPath + '" fill="none" stroke="' + s.color + '" stroke-width="' + (s.width || 1.8) + '"/>';
		}
		if (s.dots) {
			for (const row of DATA) {
				if (!row.postGc) continue;
				const v = s.get(row);
				if (typeof v !== 'number' || !Number.isFinite(v)) continue;
				svg += '<circle cx="' + sx(row.t).toFixed(1) + '" cy="' + sy(v).toFixed(1) + '" r="3.2" fill="' + s.color + '" stroke="#0f1117" stroke-width="1"/>';
			}
		}
	}
	svg += '</svg>';
	card.insertAdjacentHTML('beforeend', svg);
	container.appendChild(card);
}

const chartsEl = document.getElementById('charts');
renderChart(chartsEl, '内存趋势 (JS Heap & OS 进程)', '圆点为 Post-GC 基线', [
	{ label: 'JS Heap (MB)', color: '#38bdf8', get: d => d.heap, dots: true },
	{ label: 'OS Renderer Priv (MB)', color: '#a78bfa', get: d => d.rMem },
	{ label: 'OS GPU Priv (MB)', color: '#f97316', get: d => d.gMem },
], '');

renderChart(chartsEl, 'DOM 节点与事件监听器', '稳态下应围绕均值收敛', [
	{ label: 'DOM Nodes', color: '#34d399', get: d => d.nodes },
	{ label: 'Event Listeners', color: '#fbbf24', get: d => d.listeners },
]);

renderChart(chartsEl, 'CSS 引擎白盒水位', 'stageChildren 应 <= activeCount', [
	{ label: 'activeCount', color: '#60a5fa', get: d => d.act },
	{ label: 'stageChildren', color: '#f43f5e', get: d => d.stg },
	{ label: 'elPoolSize', color: '#a3e635', get: d => d.pool },
]);

renderChart(chartsEl, 'ReplayBuffer 缓冲与淘汰', 'lagSec 正常应 <= 65s', [
	{ label: 'bufferedActions', color: '#c084fc', get: d => d.bufA },
	{ label: 'timestampBuckets', color: '#2dd4bf', get: d => d.bufB },
	{ label: 'evictLagSec (x10)', color: '#fb923c', get: d => d.lagS !== null ? d.lagS * 10 : null },
]);

renderChart(chartsEl, '主线程流畅度 (FPS & P95 & LongTasks)', '监控是否越看越卡', [
	{ label: 'FPS', color: '#4ade80', get: d => d.fps },
	{ label: 'Frame P95 (ms)', color: '#f87171', get: d => d.p95 },
	{ label: 'LongTasks/sample', color: '#facc15', get: d => d.lt },
]);

renderChart(chartsEl, 'CPU 与脚本耗时', 'Script ms/s 与 OS 进程 CPU%', [
	{ label: 'Script ms/s', color: '#38bdf8', get: d => d.scriptMs },
	{ label: 'Renderer CPU%', color: '#c084fc', get: d => d.rCpu },
	{ label: 'GPU CPU%', color: '#fb923c', get: d => d.gCpu },
]);
</script>
</body>
</html>`;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const resolved = path.resolve(args.input);
	const isFile = fs.existsSync(resolved) && fs.statSync(resolved).isFile();
	const runDir = isFile ? path.dirname(resolved) : resolved;
	const metricsPath = isFile ? resolved : path.join(runDir, 'metrics.jsonl');
	const eventsPath = path.join(runDir, 'events.jsonl');
	const metaPath = path.join(runDir, 'meta.json');

	if (!fs.existsSync(metricsPath)) {
		throw new Error(`metrics.jsonl not found: ${metricsPath}`);
	}

	const records = readJsonl(metricsPath);
	const events = readJsonl(eventsPath);
	const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : null;

	const summary = analyzeRun(records, events, meta, args.warmupMin);
	const summaryPath = path.join(runDir, 'summary.json');
	const reportPath = path.join(runDir, 'report.html');

	fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
	fs.writeFileSync(reportPath, buildHtmlReport(summary, records, events));

	console.log('\n==================== SOAK TEST AUDIT SUMMARY ====================');
	console.log(
		`Overall: ${summary.overall} | Duration: ${summary.totalDurationMin} min | Warmup: ${summary.warmupMin} min | Samples: ${summary.totalSamples} (Post-GC: ${summary.postGcSamples})`,
	);
	console.log('-----------------------------------------------------------------');
	for (const c of summary.checks) {
		console.log(`[${c.status.padEnd(4)}] ${c.name}: ${c.value} — ${c.detail}`);
	}
	console.log('=================================================================');
	console.log(`HTML Report : ${reportPath}`);
	console.log(`JSON Summary: ${summaryPath}`);
}

main();
