#!/usr/bin/env node
/**
 * Long-duration (30-60+ min) performance & memory soak monitor for yt-live-danmaku-cc.
 *
 * Connects to an isolated Edge/Chromium instance via native CDP (Node 22+ fetch & WebSocket),
 * records Watch Page + chatframe + Service Worker CDP metrics, white-box extension diagnostics
 * (`__YTCD_DIAG__` / `__YTCD_BG_DIAG__`), lightweight rAF/LongTask telemetry, Windows OS process
 * memory/CPU (Browser / GPU / Renderer), periodic Post-GC baselines, and 3-point Heap Snapshots.
 *
 * Usage:
 *   node scripts/soak-monitor.mjs --duration 45 --snapshots 5,25,45
 *   node scripts/soak-monitor.mjs --duration 60 --perturb --loop-video
 *   node scripts/soak-monitor.mjs --duration-sec 60 --interval 5 --gc-every 20 --no-snapshots
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
	const args = {
		port: 9222,
		host: '127.0.0.1',
		durationMin: 45,
		durationSec: null,
		intervalSec: 15,
		gcEverySec: 300,
		snapshotsMin: [5, 25, 45],
		snapshotsExplicit: false,
		noSnapshots: false,
		targetFilter: '',
		profileMatch: 'yt-canvas-danmaku-edge-test',
		outDir: '',
		perturb: false,
		perturbEveryMin: 10,
		loopVideo: false,
		autoReport: true,
		help: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		const next = () => argv[++i];
		switch (token) {
			case '--help':
			case '-h':
				args.help = true;
				break;
			case '--port':
				args.port = Number(next());
				break;
			case '--host':
				args.host = String(next());
				break;
			case '--duration':
				args.durationMin = Number(next());
				break;
			case '--duration-sec':
				args.durationSec = Number(next());
				break;
			case '--interval':
				args.intervalSec = Number(next());
				break;
			case '--gc-every':
				args.gcEverySec = Number(next());
				break;
			case '--snapshots':
				args.snapshotsMin = String(next())
					.split(',')
					.map((s) => Number(s.trim()))
					.filter((n) => Number.isFinite(n) && n > 0);
				args.snapshotsExplicit = true;
				break;
			case '--no-snapshots':
				args.noSnapshots = true;
				args.snapshotsMin = [];
				break;
			case '--target':
				args.targetFilter = String(next());
				break;
			case '--profile-match':
				args.profileMatch = String(next());
				break;
			case '--out':
				args.outDir = String(next());
				break;
			case '--perturb':
				args.perturb = true;
				break;
			case '--perturb-every':
				args.perturbEveryMin = Number(next());
				break;
			case '--loop-video':
				args.loopVideo = true;
				break;
			case '--no-report':
				args.autoReport = false;
				break;
			default:
				throw new Error(`Unknown option: ${token}`);
		}
	}

	const totalSec =
		args.durationSec !== null ? args.durationSec : Math.max(10, Math.round(args.durationMin * 60));

	if (!args.noSnapshots && !args.snapshotsExplicit) {
		if (totalSec >= 1800) {
			const totalMin = Math.round(totalSec / 60);
			const midMin = Math.round(totalMin / 2);
			args.snapshotsMin = Array.from(new Set([5, midMin, totalMin])).filter(
				(m) => m * 60 <= totalSec,
			);
		} else {
			args.snapshotsMin = [];
		}
	} else if (!args.noSnapshots) {
		args.snapshotsMin = args.snapshotsMin.filter((m) => m * 60 <= totalSec + 5);
	}

	args.totalSec = totalSec;
	args.intervalSec = Math.max(2, args.intervalSec);
	return args;
}

function printHelp() {
	console.log(`
yt-live-danmaku-cc Soak Monitor (CDP + OS + White-box Diagnostics)

Usage:
  node scripts/soak-monitor.mjs [options]

Options:
  --port <num>           CDP remote debugging port (default: 9222)
  --duration <min>       Total run duration in minutes (default: 45)
  --duration-sec <sec>   Total run duration in seconds (overrides --duration)
  --interval <sec>       Sampling interval in seconds (default: 15)
  --gc-every <sec>       Force GC + Post-GC baseline every N seconds (default: 300; 0 disables)
  --snapshots <m1,m2..>  Minutes to capture .heapsnapshot after GC (default: auto 3-point for >=30m)
  --no-snapshots         Disable heap snapshot capture
  --target <substr>      Filter watch page URL substring
  --profile-match <str>  Edge command-line substring to isolate test browser processes
  --perturb              Enable periodic replay perturbations (pause/resume/seek)
  --perturb-every <min>  Perturbation interval in minutes (default: 10)
  --loop-video           Auto-restart VOD from t=0 if video reaches ended state
  --out <dir>            Output directory (default: .output/soak-runs/replay-css-<timestamp>)
  --no-report            Skip automatic HTML report generation on exit
`);
}

function formatTimestampForDir(date = new Date()) {
	const pad = (n) => String(n).padStart(2, '0');
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatDuration(sec) {
	const s = Math.max(0, Math.round(sec));
	const m = Math.floor(s / 60);
	const rem = s % 60;
	return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function round(val, digits = 2) {
	if (typeof val !== 'number' || !Number.isFinite(val)) return null;
	const p = 10 ** digits;
	return Math.round(val * p) / p;
}

function sleep(ms, signal) {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

class CdpClient {
	#ws;
	#nextId = 1;
	#pending = new Map();
	#listeners = new Map();
	#closed = false;

	constructor(wsUrl) {
		this.wsUrl = wsUrl;
	}

	get closed() {
		return this.#closed;
	}

	async connect(timeoutMs = 10_000) {
		await new Promise((resolve, reject) => {
			const ws = new WebSocket(this.wsUrl);
			this.#ws = ws;
			const timer = setTimeout(() => {
				reject(new Error(`CDP connect timeout: ${this.wsUrl}`));
			}, timeoutMs);

			ws.addEventListener('open', () => {
				clearTimeout(timer);
				resolve();
			});
			ws.addEventListener('error', (err) => {
				clearTimeout(timer);
				reject(new Error(`CDP WebSocket error: ${err?.message ?? 'unknown'}`));
			});
			ws.addEventListener('close', () => {
				this.#closed = true;
				for (const entry of this.#pending.values()) {
					clearTimeout(entry.timer);
					entry.reject(new Error('CDP connection closed'));
				}
				this.#pending.clear();
			});
			ws.addEventListener('message', (ev) => {
				let msg;
				try {
					msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
				} catch {
					return;
				}
				if (msg.id !== undefined) {
					const entry = this.#pending.get(msg.id);
					if (entry) {
						this.#pending.delete(msg.id);
						clearTimeout(entry.timer);
						if (msg.error) {
							entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
						} else {
							entry.resolve(msg.result ?? {});
						}
					}
					return;
				}
				if (msg.method) {
					const handlers = this.#listeners.get(msg.method);
					if (handlers) {
						for (const fn of handlers) {
							try {
								fn(msg.params ?? {});
							} catch {
								// Keep event loop resilient
							}
						}
					}
				}
			});
		});
	}

	on(method, handler) {
		let set = this.#listeners.get(method);
		if (!set) {
			set = new Set();
			this.#listeners.set(method, set);
		}
		set.add(handler);
		return () => set.delete(handler);
	}

	send(method, params = {}, timeoutMs = 15_000) {
		if (this.#closed || !this.#ws) {
			return Promise.reject(new Error(`CDP client closed before ${method}`));
		}
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
			}, timeoutMs);
			this.#pending.set(id, { resolve, reject, timer });
			this.#ws.send(JSON.stringify({ id, method, params }));
		});
	}

	close() {
		this.#closed = true;
		try {
			this.#ws?.close();
		} catch {
			// ignore
		}
	}
}

async function listTargets(host, port) {
	const res = await fetch(`http://${host}:${port}/json/list`);
	if (!res.ok) throw new Error(`Failed to fetch /json/list: HTTP ${res.status}`);
	return res.json();
}

function metricsArrayToMap(metrics) {
	const out = {};
	for (const m of metrics ?? []) {
		out[m.name] = m.value;
	}
	return out;
}

const INJECT_PERF_PROBE_EXPR = `(() => {
	const existing = window.__YTCD_SOAK_PERF__;
	if (existing && existing.active) return { installed: true, reused: true };

	const state = {
		active: true,
		rafId: 0,
		lastRaf: 0,
		frameDeltas: [],
		longTaskCount: 0,
		longTaskTotalMs: 0,
		longTaskMaxMs: 0,
		observer: null,
		stop() {
			this.active = false;
			if (this.rafId) cancelAnimationFrame(this.rafId);
			this.rafId = 0;
			try { this.observer?.disconnect(); } catch {}
			this.observer = null;
			this.frameDeltas.length = 0;
		},
		flush() {
			const deltas = this.frameDeltas.splice(0, this.frameDeltas.length);
			let frames = deltas.length;
			let avgMs = null;
			let p50Ms = null;
			let p95Ms = null;
			let p99Ms = null;
			let maxMs = null;
			let dropped20 = 0;
			let dropped33 = 0;
			if (frames > 0) {
				let sum = 0;
				for (let i = 0; i < frames; i++) {
					const d = deltas[i];
					sum += d;
					if (d > 20) dropped20++;
					if (d > 33.4) dropped33++;
				}
				deltas.sort((a, b) => a - b);
				const pick = (q) => deltas[Math.min(frames - 1, Math.floor((frames - 1) * q))];
				avgMs = sum / frames;
				p50Ms = pick(0.5);
				p95Ms = pick(0.95);
				p99Ms = pick(0.99);
				maxMs = deltas[frames - 1];
			}
			const result = {
				frames,
				fps: avgMs && avgMs > 0 ? 1000 / avgMs : null,
				avgMs,
				p50Ms,
				p95Ms,
				p99Ms,
				maxMs,
				dropped20,
				dropped33,
				dropped20Pct: frames > 0 ? (dropped20 / frames) * 100 : null,
				dropped33Pct: frames > 0 ? (dropped33 / frames) * 100 : null,
				longTaskCount: this.longTaskCount,
				longTaskTotalMs: this.longTaskTotalMs,
				longTaskMaxMs: this.longTaskMaxMs,
			};
			this.longTaskCount = 0;
			this.longTaskTotalMs = 0;
			this.longTaskMaxMs = 0;
			return result;
		},
	};

	const loop = (now) => {
		if (!state.active) return;
		if (state.lastRaf > 0) {
			const dt = now - state.lastRaf;
			if (dt > 0 && dt < 2000) {
				state.frameDeltas.push(dt);
				if (state.frameDeltas.length > 4000) state.frameDeltas.shift();
			}
		}
		state.lastRaf = now;
		state.rafId = requestAnimationFrame(loop);
	};
	state.rafId = requestAnimationFrame(loop);

	if (typeof PerformanceObserver === 'function') {
		try {
			const obs = new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					state.longTaskCount++;
					state.longTaskTotalMs += entry.duration;
					if (entry.duration > state.longTaskMaxMs) {
						state.longTaskMaxMs = entry.duration;
					}
				}
			});
			obs.observe({ type: 'longtask', buffered: false });
			state.observer = obs;
		} catch {
			// longtask unsupported in some contexts
		}
	}

	window.__YTCD_SOAK_PERF__ = state;
	return { installed: true, reused: false };
})()`;

async function sampleWindowsEdgeProcesses(port, profileMatch) {
	if (process.platform !== 'win32') return null;

	const safeMatch = profileMatch.replace(/'/g, "''");
	const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$procs = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Select-Object ProcessId, ParentProcessId, CommandLine, WorkingSetSize, PrivatePageCount, HandleCount, KernelModeTime, UserModeTime)
if ($procs.Count -eq 0) { Write-Output 'null'; exit 0 }

$root = $procs | Where-Object { $_.CommandLine -and ($_.CommandLine -match '--remote-debugging-port=${port}\\b') -and ($_.CommandLine -notmatch '--type=') } | Select-Object -First 1
if (-not $root -and '${safeMatch}') {
	$root = $procs | Where-Object { $_.CommandLine -and ($_.CommandLine -like '*${safeMatch}*') -and ($_.CommandLine -notmatch '--type=') } | Select-Object -First 1
}
if (-not $root) { Write-Output 'null'; exit 0 }

$rootPid = $root.ProcessId
$selected = @($procs | Where-Object {
	$_.ProcessId -eq $rootPid -or
	$_.ParentProcessId -eq $rootPid -or
	('${safeMatch}' -and $_.CommandLine -and ($_.CommandLine -like '*${safeMatch}*'))
})

$rows = foreach ($p in $selected) {
	$cmd = [string]$p.CommandLine
	$role = 'browser'
	if ($cmd -match '--type=gpu-process') { $role = 'gpu' }
	elseif ($cmd -match '--type=renderer') { $role = 'renderer' }
	elseif ($cmd -match '--type=utility') { $role = 'utility' }
	elseif ($cmd -match '--type=crashpad-handler') { $role = 'crashpad' }
	elseif ($cmd -match '--type=([^\\s]+)') { $role = $Matches[1] }
	[PSCustomObject]@{
		pid = [int]$p.ProcessId
		role = $role
		wsBytes = [double]$p.WorkingSetSize
		privBytes = [double]$p.PrivatePageCount
		handles = [int]$p.HandleCount
		cpuSec = ([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000000.0
	}
}
$rows | ConvertTo-Json -Compress
`;

	try {
		const { stdout } = await execFileAsync(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-Command', psScript],
			{ timeout: 10_000, maxBuffer: 1024 * 1024 },
		);
		const trimmed = stdout.trim();
		if (!trimmed || trimmed === 'null') return null;
		const parsed = JSON.parse(trimmed);
		const list = Array.isArray(parsed) ? parsed : [parsed];

		const byRole = {};
		let totalWs = 0;
		let totalPriv = 0;
		let totalHandles = 0;
		let totalCpuSec = 0;
		let rendererMaxPriv = 0;

		for (const p of list) {
			totalWs += p.wsBytes || 0;
			totalPriv += p.privBytes || 0;
			totalHandles += p.handles || 0;
			totalCpuSec += p.cpuSec || 0;
			if (!byRole[p.role]) {
				byRole[p.role] = { count: 0, wsBytes: 0, privBytes: 0, handles: 0, cpuSec: 0 };
			}
			byRole[p.role].count++;
			byRole[p.role].wsBytes += p.wsBytes || 0;
			byRole[p.role].privBytes += p.privBytes || 0;
			byRole[p.role].handles += p.handles || 0;
			byRole[p.role].cpuSec += p.cpuSec || 0;
			if (p.role === 'renderer' && (p.privBytes || 0) > rendererMaxPriv) {
				rendererMaxPriv = p.privBytes || 0;
			}
		}

		const toMB = (b) => round(b / (1024 * 1024), 2);
		return {
			processCount: list.length,
			totalWorkingSetMB: toMB(totalWs),
			totalPrivateMB: toMB(totalPriv),
			totalHandles,
			totalCpuSec: round(totalCpuSec, 3),
			browserPrivateMB: toMB(byRole.browser?.privBytes ?? 0),
			browserCpuSec: round(byRole.browser?.cpuSec ?? 0, 3),
			gpuPrivateMB: toMB(byRole.gpu?.privBytes ?? 0),
			gpuWorkingSetMB: toMB(byRole.gpu?.wsBytes ?? 0),
			gpuCpuSec: round(byRole.gpu?.cpuSec ?? 0, 3),
			rendererCount: byRole.renderer?.count ?? 0,
			rendererSumPrivateMB: toMB(byRole.renderer?.privBytes ?? 0),
			rendererMaxPrivateMB: toMB(rendererMaxPriv),
			rendererCpuSec: round(byRole.renderer?.cpuSec ?? 0, 3),
			utilityPrivateMB: toMB(byRole.utility?.privBytes ?? 0),
		};
	} catch {
		return null;
	}
}

async function captureHeapSnapshot(cdp, filePath) {
	const startedAt = Date.now();
	await cdp.send('HeapProfiler.enable');
	await cdp.send('HeapProfiler.collectGarbage');
	await sleep(250);

	const stream = fs.createWriteStream(filePath, { encoding: 'utf8' });
	let bytes = 0;
	const off = cdp.on('HeapProfiler.addHeapSnapshotChunk', (params) => {
		if (typeof params.chunk === 'string') {
			bytes += Buffer.byteLength(params.chunk, 'utf8');
			stream.write(params.chunk);
		}
	});

	try {
		await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, 180_000);
	} finally {
		off();
		await new Promise((resolve) => stream.end(resolve));
	}

	return {
		file: path.basename(filePath),
		sizeMB: round(bytes / (1024 * 1024), 2),
		durationMs: Date.now() - startedAt,
	};
}

async function runReplayPerturbation(pageCdp, logEvent) {
	logEvent('perturbation_start', { kind: 'replay_pause_seek' });
	try {
		const res = await pageCdp.send('Runtime.evaluate', {
			expression: `(async () => {
				const v = document.querySelector('#movie_player video');
				if (!v || !Number.isFinite(v.duration) || v.duration < 60) {
					return { skipped: true, reason: 'video_unavailable_or_too_short' };
				}
				const before = v.currentTime;
				const wasPaused = v.paused;
				v.pause();
				await new Promise((r) => setTimeout(r, 2500));
				const forwardTarget = Math.min(v.duration - 15, before + 30);
				v.currentTime = forwardTarget;
				await new Promise((r) => setTimeout(r, 2000));
				if (!wasPaused) {
					try { await v.play(); } catch {}
				}
				await new Promise((r) => setTimeout(r, 2500));
				const backTarget = Math.max(5, before + 5);
				v.currentTime = backTarget;
				await new Promise((r) => setTimeout(r, 1500));
				return {
					skipped: false,
					before: Math.round(before),
					forwardTarget: Math.round(forwardTarget),
					backTarget: Math.round(backTarget),
					after: Math.round(v.currentTime),
				};
			})()`,
			awaitPromise: true,
			returnByValue: true,
		});
		logEvent('perturbation_done', res.result?.value ?? {});
	} catch (err) {
		logEvent('perturbation_error', { message: String(err?.message ?? err) });
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		printHelp();
		return;
	}

	const outDir =
		args.outDir ||
		path.join(ROOT_DIR, '.output', 'soak-runs', `replay-css-${formatTimestampForDir()}`);
	fs.mkdirSync(outDir, { recursive: true });

	const metricsPath = path.join(outDir, 'metrics.jsonl');
	const eventsPath = path.join(outDir, 'events.jsonl');
	const metaPath = path.join(outDir, 'meta.json');

	const metricsStream = fs.createWriteStream(metricsPath, { flags: 'a' });
	const eventsStream = fs.createWriteStream(eventsPath, { flags: 'a' });

	const logEvent = (type, data = {}) => {
		const record = { ts: Date.now(), iso: new Date().toISOString(), type, ...data };
		eventsStream.write(`${JSON.stringify(record)}\n`);
	};

	console.log(`[soak] Connecting to CDP at http://${args.host}:${args.port} ...`);
	const targets = await listTargets(args.host, args.port);
	const watchTarget = targets.find(
		(t) =>
			t.type === 'page' &&
			typeof t.url === 'string' &&
			t.url.includes('youtube.com/watch') &&
			(!args.targetFilter || t.url.includes(args.targetFilter)),
	);

	if (!watchTarget?.webSocketDebuggerUrl) {
		const pageUrls = targets.filter((t) => t.type === 'page').map((t) => t.url);
		throw new Error(
			`No YouTube /watch page target found on port ${args.port}. Open a YouTube VOD first.\nOpen pages:\n  - ${pageUrls.join('\n  - ')}`,
		);
	}

	const pageCdp = new CdpClient(watchTarget.webSocketDebuggerUrl);
	await pageCdp.connect();

	const extensionContexts = new Map();
	let diagContextId = null;
	let diagOrigin = null;

	pageCdp.on('Runtime.executionContextCreated', ({ context }) => {
		if (!context) return;
		if (
			context.auxData?.isDefault === false &&
			typeof context.origin === 'string' &&
			context.origin.startsWith('chrome-extension://')
		) {
			extensionContexts.set(context.id, context);
		}
	});
	pageCdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
		extensionContexts.delete(executionContextId);
		if (diagContextId === executionContextId) diagContextId = null;
	});
	pageCdp.on('Runtime.executionContextsCleared', () => {
		extensionContexts.clear();
		diagContextId = null;
	});

	let runStarted = false;
	let consoleErrorCount = 0;
	let ourExtErrorCount = 0;
	let otherExtErrorCount = 0;
	let pageUncaughtExceptionCount = 0;

	const classifyUrl = (url, text = '') => {
		const isAnyExt = typeof url === 'string' && url.startsWith('chrome-extension://');
		if (diagOrigin && typeof url === 'string' && url.startsWith(diagOrigin)) {
			return 'our_ext';
		}
		if (isAnyExt) {
			if (
				!diagOrigin &&
				(url.includes('/content-scripts/youtube.js') ||
					url.includes('/content-scripts/chatframe.js') ||
					text.includes('yt-cd') ||
					text.toLowerCase().includes('danmaku'))
			) {
				return 'our_ext';
			}
			return 'other_ext';
		}
		if (text.includes('yt-cd') || text.toLowerCase().includes('danmaku')) {
			return 'our_ext';
		}
		return 'page';
	};

	pageCdp.on('Runtime.consoleAPICalled', (params) => {
		if (params.type !== 'error') return;
		const text = (params.args ?? [])
			.map((a) => a.value ?? a.description ?? a.type)
			.join(' ')
			.slice(0, 400);
		const stackUrl = params.stackTrace?.callFrames?.[0]?.url ?? '';
		const source = classifyUrl(stackUrl, text);
		if (!runStarted) {
			logEvent('console_error_preexisting', { source, text, stackUrl });
			return;
		}
		consoleErrorCount++;
		if (source === 'our_ext') ourExtErrorCount++;
		else if (source === 'other_ext') otherExtErrorCount++;
		logEvent('console_error', { source, text, stackUrl });
	});

	pageCdp.on('Runtime.exceptionThrown', (params) => {
		const det = params.exceptionDetails ?? {};
		const text = det.exception?.description ?? det.text ?? 'Uncaught exception';
		const url = det.url ?? det.stackTrace?.callFrames?.[0]?.url ?? '';
		const source = classifyUrl(url, String(text));
		if (!runStarted) {
			logEvent('exception_preexisting', { source, text: String(text).slice(0, 400), url });
			return;
		}
		if (source === 'our_ext') ourExtErrorCount++;
		else if (source === 'other_ext') otherExtErrorCount++;
		else pageUncaughtExceptionCount++;
		logEvent('exception_thrown', { source, text: String(text).slice(0, 400), url });
	});

	await pageCdp.send('Runtime.enable');
	await pageCdp.send('Performance.enable');
	await pageCdp.send('HeapProfiler.enable');
	await sleep(300);

	async function queryExtDiag() {
		const tryCtx = async (ctxId) => {
			const res = await pageCdp.send('Runtime.evaluate', {
				contextId: ctxId,
				expression: 'globalThis.__YTCD_DIAG__ ? globalThis.__YTCD_DIAG__.snapshot() : null',
				returnByValue: true,
			});
			return res.result?.value ?? null;
		};

		if (diagContextId !== null) {
			try {
				const val = await tryCtx(diagContextId);
				if (val) return val;
			} catch {
				diagContextId = null;
			}
		}
		for (const [ctxId, ctx] of extensionContexts.entries()) {
			try {
				const val = await tryCtx(ctxId);
				if (val) {
					diagContextId = ctxId;
					if (typeof ctx.origin === 'string') diagOrigin = ctx.origin;
					return val;
				}
			} catch {
				// ignore other extension contexts
			}
		}
		return null;
	}

	async function queryServiceWorkerDiag() {
		try {
			const curTargets = await listTargets(args.host, args.port);
			const swTargets = curTargets.filter(
				(t) =>
					t.type === 'service_worker' &&
					typeof t.url === 'string' &&
					t.url.startsWith('chrome-extension://') &&
					t.webSocketDebuggerUrl,
			);
			for (const sw of swTargets) {
				const client = new CdpClient(sw.webSocketDebuggerUrl);
				try {
					await client.connect(3000);
					const res = await client.send(
						'Runtime.evaluate',
						{
							expression:
								'globalThis.__YTCD_BG_DIAG__ ? globalThis.__YTCD_BG_DIAG__.snapshot() : null',
							returnByValue: true,
						},
						3000,
					);
					if (res.result?.value) {
						await client.send('Performance.enable', {}, 3000).catch(() => {});
						const perf = await client.send('Performance.getMetrics', {}, 3000).catch(() => null);
						const m = metricsArrayToMap(perf?.metrics);
						return {
							diag: res.result.value,
							jsHeapUsedMB:
								typeof m.JSHeapUsedSize === 'number'
									? round(m.JSHeapUsedSize / (1024 * 1024), 2)
									: null,
						};
					}
				} catch {
					// ignore unrelated or sleeping SW
				} finally {
					client.close();
				}
			}
		} catch {
			// ignore
		}
		return null;
	}

	async function queryChatframeMetrics() {
		try {
			const curTargets = await listTargets(args.host, args.port);
			const chatTarget = curTargets.find(
				(t) =>
					typeof t.url === 'string' &&
					(t.url.includes('youtube.com/live_chat') ||
						t.url.includes('youtube.com/live_chat_replay')) &&
					t.webSocketDebuggerUrl,
			);
			if (!chatTarget) return null;
			const client = new CdpClient(chatTarget.webSocketDebuggerUrl);
			try {
				await client.connect(3000);
				await client.send('Performance.enable', {}, 3000);
				const perf = await client.send('Performance.getMetrics', {}, 3000);
				const m = metricsArrayToMap(perf.metrics);
				return {
					url: chatTarget.url.slice(0, 120),
					jsHeapUsedMB: round((m.JSHeapUsedSize ?? 0) / (1024 * 1024), 2),
					nodes: m.Nodes ?? null,
					listeners: m.JSEventListeners ?? null,
				};
			} finally {
				client.close();
			}
		} catch {
			return null;
		}
	}

	// Install lightweight rAF + LongTask probe
	await pageCdp.send('Runtime.evaluate', {
		expression: INJECT_PERF_PROBE_EXPR,
		returnByValue: true,
	});

	// Preflight diagnostic check (populates diagOrigin before live error counting begins)
	const initialDiag = await queryExtDiag();
	const startedAt = Date.now();
	runStarted = true;
	const snapshotsCaptured = [];

	console.log('========================================================================');
	console.log(`[soak] Watch Page : ${watchTarget.url}`);
	console.log(`[soak] Output Dir : ${outDir}`);
	console.log(
		`[soak] Plan       : ${formatDuration(args.totalSec)} total | every ${args.intervalSec}s | GC every ${args.gcEverySec}s | snapshots @ [${args.snapshotsMin.join(', ')}]m`,
	);
	if (initialDiag) {
		console.log(
			`[soak] Extension  : engine=${initialDiag.engineMode} | isReplay=${initialDiag.isReplay} | source=${initialDiag.activeSource} | enabled=${initialDiag.enabled} | translate=${initialDiag.translateEnabled}`,
		);
		if (initialDiag.isReplay !== true) {
			console.warn(
				'[soak] WARN: Current video does not report isReplay=true. Make sure you opened a YouTube VOD with chat replay!',
			);
		}
		if (initialDiag.engineMode !== 'css') {
			console.warn(
				`[soak] WARN: Current renderEngine is "${initialDiag.engineMode}" (expected "css" for replay+css scenario).`,
			);
		}
		if (initialDiag.video?.paused) {
			console.warn('[soak] WARN: Video is currently paused. Press Play in the test browser.');
		}
	} else {
		console.warn(
			'[soak] WARN: __YTCD_DIAG__ not found yet. Ensure you rebuilt (`pnpm build`) and reloaded the extension + tab!',
		);
	}
	console.log('========================================================================');

	const meta = {
		startedAt,
		startedIso: new Date(startedAt).toISOString(),
		watchUrl: watchTarget.url,
		extensionOrigin: diagOrigin,
		config: {
			totalSec: args.totalSec,
			intervalSec: args.intervalSec,
			gcEverySec: args.gcEverySec,
			snapshotsMin: args.snapshotsMin,
			perturb: args.perturb,
			perturbEveryMin: args.perturbEveryMin,
			loopVideo: args.loopVideo,
		},
		initialDiag,
		snapshots: snapshotsCaptured,
	};
	fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
	logEvent('run_start', { watchUrl: watchTarget.url, config: meta.config });

	const abortCtrl = new AbortController();
	let stopping = false;
	const onSignal = (sig) => {
		if (stopping) return;
		stopping = true;
		console.log(`\n[soak] Received ${sig}, finishing cleanly and generating report...`);
		logEvent('signal_stop', { signal: sig });
		abortCtrl.abort();
	};
	process.on('SIGINT', () => onSignal('SIGINT'));
	process.on('SIGTERM', () => onSignal('SIGTERM'));

	let lastSampleTs = startedAt;
	let lastPerfMetrics = null;
	let lastOsMetrics = null;
	let lastGcAt = startedAt;
	let lastPerturbAt = startedAt;
	const pendingSnapshotMins = [...args.snapshotsMin].sort((a, b) => a - b);
	let sampleIndex = 0;

	async function collectSample(isPostGc = false, afterSnapshot = false) {
		const now = Date.now();
		const elapsedSec = (now - startedAt) / 1000;
		const dtSec = Math.max(0.1, (now - lastSampleTs) / 1000);

		const [perfRes, pageProbeRes, extDiag, osMetrics, swMetrics, chatMetrics] = await Promise.all([
			pageCdp.send('Performance.getMetrics').catch(() => null),
			pageCdp
				.send('Runtime.evaluate', {
					expression: 'window.__YTCD_SOAK_PERF__ ? window.__YTCD_SOAK_PERF__.flush() : null',
					returnByValue: true,
				})
				.catch(() => null),
			queryExtDiag(),
			sampleWindowsEdgeProcesses(args.port, args.profileMatch),
			// Query SW & chatframe every 4th sample or on Post-GC to avoid waking/churning unnecessarily
			isPostGc || sampleIndex % 4 === 0 ? queryServiceWorkerDiag() : Promise.resolve(null),
			isPostGc || sampleIndex % 4 === 0 ? queryChatframeMetrics() : Promise.resolve(null),
		]);

		const m = metricsArrayToMap(perfRes?.metrics);
		const prev = lastPerfMetrics;

		const rate = (key) => {
			if (!prev || typeof m[key] !== 'number' || typeof prev[key] !== 'number') return null;
			const delta = m[key] - prev[key];
			return delta >= 0 ? round(delta / dtSec, 3) : null;
		};

		const cpuPct = (curVal, prevVal) => {
			if (typeof curVal !== 'number' || typeof prevVal !== 'number') return null;
			const delta = curVal - prevVal;
			return delta >= 0 ? round((delta / dtSec) * 100, 1) : null;
		};

		const osWithCpu = osMetrics
			? {
					...osMetrics,
					totalCpuPct: cpuPct(osMetrics.totalCpuSec, lastOsMetrics?.totalCpuSec),
					browserCpuPct: cpuPct(osMetrics.browserCpuSec, lastOsMetrics?.browserCpuSec),
					gpuCpuPct: cpuPct(osMetrics.gpuCpuSec, lastOsMetrics?.gpuCpuSec),
					rendererCpuPct: cpuPct(osMetrics.rendererCpuSec, lastOsMetrics?.rendererCpuSec),
				}
			: null;

		const record = {
			idx: sampleIndex++,
			ts: now,
			elapsedSec: round(elapsedSec, 1),
			postGc: isPostGc,
			afterSnapshot,
			cdp: {
				jsHeapUsedMB: round((m.JSHeapUsedSize ?? 0) / (1024 * 1024), 2),
				jsHeapTotalMB: round((m.JSHeapTotalSize ?? 0) / (1024 * 1024), 2),
				nodes: m.Nodes ?? null,
				listeners: m.JSEventListeners ?? null,
				documents: m.Documents ?? null,
				frames: m.Frames ?? null,
				layoutPerSec: rate('LayoutCount'),
				recalcStylePerSec: rate('RecalcStyleCount'),
				scriptMsPerSec:
					rate('ScriptDuration') !== null ? round(rate('ScriptDuration') * 1000, 1) : null,
				taskMsPerSec: rate('TaskDuration') !== null ? round(rate('TaskDuration') * 1000, 1) : null,
			},
			frame: pageProbeRes?.result?.value ?? null,
			ext: extDiag,
			sw: swMetrics,
			chatframe: chatMetrics,
			os: osWithCpu,
			errors: {
				consoleErrors: consoleErrorCount,
				ourExtErrors: ourExtErrorCount,
				otherExtErrors: otherExtErrorCount,
				pageUncaughtExceptions: pageUncaughtExceptionCount,
				extConsoleErrors: ourExtErrorCount,
				uncaughtExceptions: ourExtErrorCount + pageUncaughtExceptionCount,
			},
		};

		if (!isPostGc) {
			lastPerfMetrics = m;
			lastOsMetrics = osMetrics;
			lastSampleTs = now;
		}

		metricsStream.write(`${JSON.stringify(record)}\n`);

		// Compact terminal status line
		const eng = extDiag?.engine;
		const buf = extDiag?.replayBuffer;
		const frame = record.frame;
		const tag = afterSnapshot ? 'SNAP-GC' : isPostGc ? 'POST-GC' : 'SAMPLE ';
		const line = [
			`[${formatDuration(elapsedSec)}] ${tag}`,
			`Heap=${record.cdp.jsHeapUsedMB ?? '?'}MB`,
			`Nodes=${record.cdp.nodes ?? '?'}`,
			`Lsn=${record.cdp.listeners ?? '?'}`,
			frame?.fps ? `FPS=${round(frame.fps, 1)} P95=${round(frame.p95Ms, 1)}ms` : 'FPS=?',
			frame ? `LT=${frame.longTaskCount}` : '',
			eng
				? `CSS(act=${eng.activeCount} stg=${eng.stageChildCount} pool=${eng.elPoolSize} map=${eng.itemsByIdSize})`
				: 'Ext=?',
			buf ? `Buf(${buf.timestampBuckets}b/${buf.actionCount}a)` : '',
			osWithCpu
				? `OS(R=${osWithCpu.rendererMaxPrivateMB}MB GPU=${osWithCpu.gpuPrivateMB}MB CPU=${osWithCpu.totalCpuPct ?? '?'}%)`
				: '',
			ourExtErrorCount > 0 || pageUncaughtExceptionCount > 0
				? `ERR(ext=${ourExtErrorCount},pageExc=${pageUncaughtExceptionCount})`
				: '',
		]
			.filter(Boolean)
			.join(' | ');
		console.log(line);

		// Optional auto-loop if VOD ended
		if (args.loopVideo && extDiag?.video?.ended) {
			logEvent('video_loop_restart', { elapsedSec });
			console.log('[soak] VOD reached end (--loop-video enabled): restarting from t=0...');
			await pageCdp
				.send('Runtime.evaluate', {
					expression: `(() => { const v = document.querySelector('#movie_player video'); if (v) { v.currentTime = 0; v.play().catch(() => {}); } })()`,
				})
				.catch(() => {});
		}

		return record;
	}

	try {
		// Initial baseline sample
		await collectSample(false);

		while (!abortCtrl.signal.aborted) {
			const elapsedSec = (Date.now() - startedAt) / 1000;
			if (elapsedSec >= args.totalSec) break;

			const sleepMs = Math.min(args.intervalSec * 1000, (args.totalSec - elapsedSec) * 1000);
			if (sleepMs > 0) await sleep(sleepMs, abortCtrl.signal);
			if (abortCtrl.signal.aborted) break;

			await collectSample(false);

			const now = Date.now();
			const curElapsedSec = (now - startedAt) / 1000;

			// Scheduled heap snapshots
			if (pendingSnapshotMins.length > 0 && curElapsedSec >= pendingSnapshotMins[0] * 60) {
				const targetMin = pendingSnapshotMins.shift();
				const snapFile = path.join(outDir, `snapshot-t${targetMin}m.heapsnapshot`);
				console.log(`[soak] Capturing Heap Snapshot @ T=${targetMin}m -> ${snapFile} ...`);
				try {
					const info = await captureHeapSnapshot(pageCdp, snapFile);
					snapshotsCaptured.push({ targetMin, elapsedSec: round(curElapsedSec, 1), ...info });
					logEvent('heap_snapshot', { targetMin, ...info });
					console.log(
						`[soak] Snapshot saved: ${info.file} (${info.sizeMB} MB in ${info.durationMs}ms)`,
					);
					await collectSample(true, true);
					lastGcAt = Date.now();
				} catch (err) {
					console.error(`[soak] Snapshot failed: ${err?.message ?? err}`);
					logEvent('heap_snapshot_error', { targetMin, message: String(err?.message ?? err) });
				}
			} else if (args.gcEverySec > 0 && (now - lastGcAt) / 1000 >= args.gcEverySec) {
				try {
					await pageCdp.send('HeapProfiler.collectGarbage');
					await sleep(250, abortCtrl.signal);
					if (!abortCtrl.signal.aborted) {
						await collectSample(true);
					}
					lastGcAt = Date.now();
				} catch (err) {
					logEvent('gc_error', { message: String(err?.message ?? err) });
				}
			}

			// Optional periodic replay perturbations
			if (
				args.perturb &&
				!abortCtrl.signal.aborted &&
				(now - lastPerturbAt) / 1000 >= args.perturbEveryMin * 60
			) {
				lastPerturbAt = now;
				await runReplayPerturbation(pageCdp, logEvent);
			}
		}
	} finally {
		// Clean up injected in-page rAF/LongTask probe
		await pageCdp
			.send('Runtime.evaluate', {
				expression: 'window.__YTCD_SOAK_PERF__?.stop(); delete window.__YTCD_SOAK_PERF__;',
			})
			.catch(() => {});
		pageCdp.close();

		meta.endedAt = Date.now();
		meta.endedIso = new Date(meta.endedAt).toISOString();
		meta.actualDurationSec = round((meta.endedAt - startedAt) / 1000, 1);
		meta.snapshots = snapshotsCaptured;
		meta.summaryErrors = {
			consoleErrors: consoleErrorCount,
			ourExtErrors: ourExtErrorCount,
			otherExtErrors: otherExtErrorCount,
			pageUncaughtExceptions: pageUncaughtExceptionCount,
		};
		fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
		logEvent('run_end', { actualDurationSec: meta.actualDurationSec });

		await Promise.all([
			new Promise((r) => metricsStream.end(r)),
			new Promise((r) => eventsStream.end(r)),
		]);
	}

	console.log(`\n[soak] Completed (${formatDuration(meta.actualDurationSec)}). Data saved to:`);
	console.log(`       ${metricsPath}`);

	if (args.autoReport) {
		const reportScript = path.join(__dirname, 'soak-report.mjs');
		if (fs.existsSync(reportScript)) {
			console.log('[soak] Generating analysis report...');
			try {
				const { stdout, stderr } = await execFileAsync(process.execPath, [reportScript, outDir], {
					timeout: 30_000,
				});
				if (stdout) process.stdout.write(stdout);
				if (stderr) process.stderr.write(stderr);
			} catch (err) {
				console.error(`[soak] Report generation failed: ${err?.message ?? err}`);
			}
		}
	}
}

main().catch((err) => {
	console.error(`[soak] Fatal error: ${err?.message ?? err}`);
	process.exitCode = 1;
});
