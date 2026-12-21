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
		scenario: '',
		perturb: false,
		perturbEveryMin: 10,
		perturbMode: 'auto',
		openPip: false,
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
			case '--scenario':
				args.scenario = String(next()).replace(/[^a-zA-Z0-9_-]/g, '-');
				break;
			case '--perturb':
				args.perturb = true;
				break;
			case '--perturb-every':
				args.perturbEveryMin = Number(next());
				break;
			case '--perturb-mode':
				args.perturbMode = String(next()).toLowerCase();
				break;
			case '--open-pip':
				args.openPip = true;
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
  --perturb              Enable periodic perturbations (default mode: auto)
  --perturb-every <min>  Perturbation interval in minutes (default: 10)
  --perturb-mode <mode>  Perturbation mode: auto | replay | resize | pip-resize | pip-toggle | all
  --open-pip             Click #yt-cd-btn-pip via trusted CDP input before starting run
  --loop-video           Auto-restart VOD from t=0 if video reaches ended state
  --scenario <name>      Explicit scenario prefix for output dir (default: auto-detected)
  --out <dir>            Output directory (default: .output/soak-runs/<scenario>-<timestamp>)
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

	const getActiveWin = () => {
		const pw = window.documentPictureInPicture?.window;
		if (pw && !pw.closed && typeof pw.requestAnimationFrame === 'function') {
			return { win: pw, source: 'pip' };
		}
		return { win: window, source: 'main' };
	};

	const state = {
		active: true,
		rafId: 0,
		rafWin: null,
		rafSource: 'main',
		lastRaf: 0,
		frameDeltas: [],
		longTaskCount: 0,
		longTaskTotalMs: 0,
		longTaskMaxMs: 0,
		observer: null,
		cancelCurrentRaf() {
			if (this.rafId) {
				try {
					(this.rafWin?.cancelAnimationFrame ?? cancelAnimationFrame)(this.rafId);
				} catch {}
				this.rafId = 0;
			}
		},
		scheduleLoop() {
			if (!this.active) return;
			const target = getActiveWin();
			if (this.rafWin !== target.win) {
				this.cancelCurrentRaf();
				this.rafWin = target.win;
				this.rafSource = target.source;
				this.lastRaf = 0;
			}
			if (!this.rafId) {
				try {
					this.rafId = this.rafWin.requestAnimationFrame(loop);
				} catch {
					this.rafWin = window;
					this.rafSource = 'main';
					this.lastRaf = 0;
					this.rafId = window.requestAnimationFrame(loop);
				}
			}
		},
		stop() {
			this.active = false;
			this.cancelCurrentRaf();
			this.rafWin = null;
			try { this.observer?.disconnect(); } catch {}
			this.observer = null;
			this.frameDeltas.length = 0;
		},
		flush() {
			// Re-align rAF target if PiP opened or closed since the last frame
			this.scheduleLoop();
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
				rafSource: this.rafSource,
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
		state.rafId = 0;
		if (!state.active) return;
		const target = getActiveWin();
		if (target.win !== state.rafWin) {
			state.rafWin = target.win;
			state.rafSource = target.source;
			state.lastRaf = 0;
		} else {
			if (state.lastRaf > 0) {
				const dt = now - state.lastRaf;
				if (dt > 0 && dt < 2000) {
					state.frameDeltas.push(dt);
					if (state.frameDeltas.length > 4000) state.frameDeltas.shift();
				}
			}
			state.lastRaf = now;
		}
		state.scheduleLoop();
	};
	state.scheduleLoop();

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

async function getBrowserWsUrl(host, port) {
	const res = await fetch(`http://${host}:${port}/json/version`);
	if (!res.ok) throw new Error(`Failed to fetch /json/version: HTTP ${res.status}`);
	const data = await res.json();
	return data.webSocketDebuggerUrl ?? null;
}

function getEvalException(res) {
	const det = res?.exceptionDetails;
	if (!det) return null;
	return det.exception?.description ?? det.text ?? 'Runtime.evaluate exception';
}

async function clickElementTrusted(pageCdp, selector) {
	const rectRes = await pageCdp.send('Runtime.evaluate', {
		expression: `(() => {
			const player = document.querySelector('#movie_player');
			if (player) {
				player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 200, clientY: 200 }));
			}
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return null;
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) return null;
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`,
		returnByValue: true,
	});
	const pt = rectRes.result?.value;
	if (!pt) return false;
	await pageCdp.send('Input.dispatchMouseEvent', {
		type: 'mouseMoved',
		x: pt.x,
		y: pt.y,
	});
	await sleep(60);
	await pageCdp.send('Input.dispatchMouseEvent', {
		type: 'mousePressed',
		x: pt.x,
		y: pt.y,
		button: 'left',
		clickCount: 1,
	});
	await pageCdp.send('Input.dispatchMouseEvent', {
		type: 'mouseReleased',
		x: pt.x,
		y: pt.y,
		button: 'left',
		clickCount: 1,
	});
	return true;
}

async function runReplayPerturbation(pageCdp, logEvent) {
	logEvent('perturbation_start', { kind: 'replay_pause_seek' });
	try {
		const res = await pageCdp.send('Runtime.evaluate', {
			expression: `(async () => {
				const v =
					document.querySelector('#movie_player video') ||
					window.documentPictureInPicture?.window?.document?.querySelector('#movie_player video');
				if (!v || !Number.isFinite(v.duration) || v.duration < 60) {
					return { skipped: true, reason: 'video_unavailable_or_live' };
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
		const evalErr = getEvalException(res);
		if (evalErr) {
			logEvent('perturbation_error', { kind: 'replay_pause_seek', message: evalErr });
		} else {
			logEvent('perturbation_done', { kind: 'replay_pause_seek', ...(res.result?.value ?? {}) });
		}
	} catch (err) {
		logEvent('perturbation_error', {
			kind: 'replay_pause_seek',
			message: String(err?.message ?? err),
		});
	}
}

async function resizePipViaBrowserCdp(host, port, watchTargetId, pageCdp) {
	const browserWsUrl = await getBrowserWsUrl(host, port);
	if (!browserWsUrl) return null;

	const targets = await listTargets(host, port);
	// Document PiP window appears as a page target whose URL is about:blank (often with parentId/title)
	const pipTarget = targets.find(
		(t) =>
			t.type === 'page' &&
			t.id !== watchTargetId &&
			t.webSocketDebuggerUrl &&
			(t.url === 'about:blank' || t.url === ''),
	);
	if (!pipTarget) return null;

	const browserCdp = new CdpClient(browserWsUrl);
	const pipCdp = new CdpClient(pipTarget.webSocketDebuggerUrl);
	try {
		await browserCdp.connect(5000);
		await pipCdp.connect(5000);
		const { windowId, bounds } = await browserCdp.send('Browser.getWindowForTarget', {
			targetId: pipTarget.id,
		});
		if (!windowId || !bounds) return null;

		const origW = bounds.width ?? 640;
		const origH = bounds.height ?? 360;
		const testW = Math.max(420, Math.round(origW * 0.8));
		const testH = Math.max(320, Math.round(origH * 1.25));

		await browserCdp.send('Browser.setWindowBounds', {
			windowId,
			bounds: { width: testW, height: testH },
		});
		await sleep(2000);

		// Check if #yt-cd-pip-fit became visible and click it with trusted CDP input
		const fitStateRes = await pageCdp.send('Runtime.evaluate', {
			expression: `(() => {
				const pw = window.documentPictureInPicture?.window;
				const btn = pw?.document?.querySelector('#yt-cd-pip-fit');
				if (!btn) return { shown: false };
				return { shown: getComputedStyle(btn).display !== 'none', innerW: pw.innerWidth, innerH: pw.innerHeight };
			})()`,
			returnByValue: true,
		});
		const fitShown = Boolean(fitStateRes.result?.value?.shown);
		let fitClicked = false;
		if (fitShown) {
			// Hover body first so :hover reveals opacity/pointer-events, then click #yt-cd-pip-fit
			const btnRectRes = await pipCdp.send('Runtime.evaluate', {
				expression: `(() => {
					const btn = document.querySelector('#yt-cd-pip-fit');
					if (!btn) return null;
					const r = btn.getBoundingClientRect();
					return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
				})()`,
				returnByValue: true,
			});
			const pt = btnRectRes.result?.value;
			if (pt) {
				await pipCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
				await sleep(150);
				await pipCdp.send('Input.dispatchMouseEvent', {
					type: 'mousePressed',
					x: pt.x,
					y: pt.y,
					button: 'left',
					clickCount: 1,
				});
				await pipCdp.send('Input.dispatchMouseEvent', {
					type: 'mouseReleased',
					x: pt.x,
					y: pt.y,
					button: 'left',
					clickCount: 1,
				});
				fitClicked = true;
				await sleep(1500);
			}
		}

		await browserCdp.send('Browser.setWindowBounds', {
			windowId,
			bounds: { width: origW, height: origH },
		});
		await sleep(1200);

		const finalRes = await pageCdp.send('Runtime.evaluate', {
			expression: `(() => {
				const pw = window.documentPictureInPicture?.window;
				return pw ? { finalW: pw.innerWidth, finalH: pw.innerHeight } : {};
			})()`,
			returnByValue: true,
		});
		return {
			skipped: false,
			mode: 'pip_resize_cdp',
			origW,
			origH,
			testW,
			testH,
			fitShown,
			fitClicked,
			...(finalRes.result?.value ?? {}),
		};
	} finally {
		pipCdp.close();
		browserCdp.close();
	}
}

async function runResizePerturbation(pageCdp, host, port, watchTargetId, logEvent) {
	logEvent('perturbation_start', { kind: 'resize' });
	try {
		const pipCheck = await pageCdp.send('Runtime.evaluate', {
			expression: `Boolean(window.documentPictureInPicture?.window && !window.documentPictureInPicture.window.closed)`,
			returnByValue: true,
		});
		if (pipCheck.result?.value) {
			const cdpResult = await resizePipViaBrowserCdp(host, port, watchTargetId, pageCdp);
			if (cdpResult) {
				logEvent('perturbation_done', { kind: 'resize', ...cdpResult });
				return;
			}
		}

		const res = await pageCdp.send('Runtime.evaluate', {
			expression: `(async () => {
				const sizeBtn = document.querySelector('.ytp-size-button');
				if (!sizeBtn) return { skipped: true, reason: 'size_button_unavailable' };
				sizeBtn.click();
				await new Promise((r) => setTimeout(r, 3000));
				sizeBtn.click();
				await new Promise((r) => setTimeout(r, 2000));
				return { skipped: false, mode: 'theater_toggle' };
			})()`,
			awaitPromise: true,
			returnByValue: true,
		});
		const evalErr = getEvalException(res);
		if (evalErr) {
			logEvent('perturbation_error', { kind: 'resize', message: evalErr });
		} else {
			logEvent('perturbation_done', { kind: 'resize', ...(res.result?.value ?? {}) });
		}
	} catch (err) {
		logEvent('perturbation_error', { kind: 'resize', message: String(err?.message ?? err) });
	}
}

async function runPipTogglePerturbation(pageCdp, host, port, watchTargetId, logEvent) {
	logEvent('perturbation_start', { kind: 'pip_toggle' });
	try {
		const checkRes = await pageCdp.send('Runtime.evaluate', {
			expression: `Boolean(window.documentPictureInPicture?.window && !window.documentPictureInPicture.window.closed)`,
			returnByValue: true,
		});
		const wasActive = Boolean(checkRes.result?.value);
		if (wasActive) {
			await pageCdp.send('Runtime.evaluate', {
				expression: `window.documentPictureInPicture?.window?.close()`,
			});
			await sleep(2500);
			const reopened = await clickElementTrusted(pageCdp, '#yt-cd-btn-pip');
			await sleep(2000);
			logEvent('perturbation_done', { kind: 'pip_toggle', cycle: 'close_then_reopen', reopened });
			return;
		}
		const opened = await clickElementTrusted(pageCdp, '#yt-cd-btn-pip');
		if (!opened) {
			logEvent('perturbation_done', {
				kind: 'pip_toggle',
				skipped: true,
				reason: 'pip_button_not_found',
			});
			return;
		}
		await sleep(3500);
		const resizeInfo = await resizePipViaBrowserCdp(host, port, watchTargetId, pageCdp).catch(
			() => null,
		);
		await sleep(1500);
		const closedRes = await pageCdp.send('Runtime.evaluate', {
			expression: `(() => {
				const pw = window.documentPictureInPicture?.window;
				if (!pw || pw.closed) return { openedOk: false };
				const size = { w: pw.innerWidth, h: pw.innerHeight };
				pw.close();
				return { openedOk: true, ...size };
			})()`,
			returnByValue: true,
		});
		await sleep(2000);
		logEvent('perturbation_done', {
			kind: 'pip_toggle',
			cycle: 'open_resize_close',
			resized: Boolean(resizeInfo),
			...(closedRes.result?.value ?? {}),
		});
	} catch (err) {
		logEvent('perturbation_error', { kind: 'pip_toggle', message: String(err?.message ?? err) });
	}
}

function buildScenarioSlug(diag, explicit) {
	if (explicit) return explicit;
	const stream = diag?.isReplay === true ? 'replay' : diag?.isReplay === false ? 'live' : 'watch';
	const engine = diag?.engineMode || 'css';
	const tags = [stream, engine];
	if (diag?.pip?.active) tags.push('pip');
	if (diag?.translateEnabled) {
		tags.push(diag.translateProvider === 'openai' ? 'tl-openai' : 'tl-google');
	}
	return tags.join('-');
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		printHelp();
		return;
	}

	console.log(`[soak] Connecting to CDP at http://${args.host}:${args.port} ...`);
	const targets = await listTargets(args.host, args.port);
	const watchTarget = targets.find(
		(t) =>
			t.type === 'page' &&
			typeof t.url === 'string' &&
			(t.url.includes('youtube.com/watch') || t.url.includes('youtube.com/live/')) &&
			(!args.targetFilter || t.url.includes(args.targetFilter)),
	);

	if (!watchTarget?.webSocketDebuggerUrl) {
		const pageUrls = targets.filter((t) => t.type === 'page').map((t) => t.url);
		throw new Error(
			`No YouTube watch/live page target found on port ${args.port}. Open a YouTube video or live stream first.\nOpen pages:\n  - ${pageUrls.join('\n  - ')}`,
		);
	}

	const bufferedEvents = [];
	let eventsStream = null;
	const logEvent = (type, data = {}) => {
		const record = { ts: Date.now(), iso: new Date().toISOString(), type, ...data };
		if (eventsStream) {
			eventsStream.write(`${JSON.stringify(record)}\n`);
		} else {
			bufferedEvents.push(record);
		}
	};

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

	// Optional: open Document PiP before starting measurements
	if (args.openPip) {
		const preDiag = await queryExtDiag();
		if (!preDiag?.pip?.active) {
			console.log('[soak] Opening Document PiP via trusted click on #yt-cd-btn-pip ...');
			const clicked = await clickElementTrusted(pageCdp, '#yt-cd-btn-pip');
			if (clicked) {
				await sleep(1500);
			} else {
				console.warn('[soak] WARN: #yt-cd-btn-pip not found; continuing without auto-opening PiP.');
			}
		}
	}

	// Install lightweight rAF + LongTask probe (PiP-aware)
	await pageCdp.send('Runtime.evaluate', {
		expression: INJECT_PERF_PROBE_EXPR,
		returnByValue: true,
	});

	// Preflight diagnostic check (populates diagOrigin before live error counting begins)
	const initialDiag = await queryExtDiag();
	const scenarioSlug = buildScenarioSlug(initialDiag, args.scenario);
	const outDir =
		args.outDir ||
		path.join(ROOT_DIR, '.output', 'soak-runs', `${scenarioSlug}-${formatTimestampForDir()}`);
	fs.mkdirSync(outDir, { recursive: true });

	const metricsPath = path.join(outDir, 'metrics.jsonl');
	const eventsPath = path.join(outDir, 'events.jsonl');
	const metaPath = path.join(outDir, 'meta.json');
	const metricsStream = fs.createWriteStream(metricsPath, { flags: 'a' });
	eventsStream = fs.createWriteStream(eventsPath, { flags: 'a' });
	for (const ev of bufferedEvents.splice(0, bufferedEvents.length)) {
		eventsStream.write(`${JSON.stringify(ev)}\n`);
	}

	const startedAt = Date.now();
	runStarted = true;
	const snapshotsCaptured = [];

	console.log('========================================================================');
	console.log(`[soak] Scenario   : ${scenarioSlug}`);
	console.log(`[soak] Watch Page : ${watchTarget.url}`);
	console.log(`[soak] Output Dir : ${outDir}`);
	console.log(
		`[soak] Plan       : ${formatDuration(args.totalSec)} total | every ${args.intervalSec}s | GC every ${args.gcEverySec}s | snapshots @ [${args.snapshotsMin.join(', ')}]m${args.perturb ? ` | perturb=${args.perturbMode}/${args.perturbEveryMin}m` : ''}`,
	);
	if (initialDiag) {
		console.log(
			`[soak] Extension  : engine=${initialDiag.engineMode} | stream=${initialDiag.isReplay ? 'replay' : 'live'} | source=${initialDiag.activeSource} | enabled=${initialDiag.enabled} | pip=${initialDiag.pip?.active ? `${initialDiag.pip.width}x${initialDiag.pip.height}` : 'off'} | translate=${initialDiag.translateEnabled ? `${initialDiag.translateProvider ?? 'on'}/${initialDiag.translateTiming ?? '?'}` : 'off'}`,
		);
		if (!initialDiag.enabled) {
			console.warn('[soak] WARN: Danmaku is currently disabled in extension settings.');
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
		scenario: scenarioSlug,
		watchUrl: watchTarget.url,
		extensionOrigin: diagOrigin,
		config: {
			totalSec: args.totalSec,
			intervalSec: args.intervalSec,
			gcEverySec: args.gcEverySec,
			snapshotsMin: args.snapshotsMin,
			perturb: args.perturb,
			perturbEveryMin: args.perturbEveryMin,
			perturbMode: args.perturbMode,
			openPip: args.openPip,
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
	let perturbStep = 0;
	let lastKnownTranslate = Boolean(initialDiag?.translateEnabled);
	let lastKnownIsReplay = initialDiag?.isReplay ?? null;
	const pendingSnapshotMins = [...args.snapshotsMin].sort((a, b) => a - b);
	let sampleIndex = 0;

	async function collectSample(isPostGc = false, afterSnapshot = false) {
		const now = Date.now();
		const elapsedSec = (now - startedAt) / 1000;
		const dtSec = Math.max(0.1, (now - lastSampleTs) / 1000);
		const swStride = lastKnownTranslate ? 2 : 4;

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
			// Query SW more frequently when translation is active
			isPostGc || sampleIndex % swStride === 0 ? queryServiceWorkerDiag() : Promise.resolve(null),
			isPostGc || sampleIndex % 4 === 0 ? queryChatframeMetrics() : Promise.resolve(null),
		]);
		if (extDiag) {
			lastKnownTranslate = Boolean(extDiag.translateEnabled);
			if (typeof extDiag.isReplay === 'boolean') lastKnownIsReplay = extDiag.isReplay;
		}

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
		const engLabel = !eng
			? 'Ext=?'
			: eng.engine === 'canvas'
				? `Canvas(act=${eng.activeCount} img=${eng.imageCacheSize ?? '?'} pend=${eng.imagePendingSize ?? '?'} scr=${eng.drawScratchLength ?? '?'} map=${eng.itemsByIdSize})`
				: `CSS(act=${eng.activeCount} stg=${eng.stageChildCount} pool=${eng.elPoolSize} map=${eng.itemsByIdSize})`;
		const streamLabel =
			extDiag?.isReplay === false
				? `Pace=${extDiag.content?.livePaceQueueLength ?? 0}`
				: buf
					? `Buf(${buf.timestampBuckets}b/${buf.actionCount}a)`
					: '';
		const pipLabel = extDiag?.pip?.active ? `PiP(${extDiag.pip.width}x${extDiag.pip.height})` : '';
		const tlLabel =
			extDiag?.translateEnabled && swMetrics?.diag
				? `TL(c=${swMetrics.diag.translationCacheSize} inf=${swMetrics.diag.inflightTranslationsSize} llm=${swMetrics.diag.openai?.activeRequests ?? 0}/${swMetrics.diag.openai?.pendingCount ?? 0})`
				: '';
		const line = [
			`[${formatDuration(elapsedSec)}] ${tag}`,
			`Heap=${record.cdp.jsHeapUsedMB ?? '?'}MB`,
			`Nodes=${record.cdp.nodes ?? '?'}`,
			`Lsn=${record.cdp.listeners ?? '?'}`,
			frame?.fps
				? `FPS=${round(frame.fps, 1)} P95=${round(frame.p95Ms, 1)}ms${frame.rafSource === 'pip' ? '(pip)' : ''}`
				: 'FPS=?',
			frame ? `LT=${frame.longTaskCount}` : '',
			engLabel,
			streamLabel,
			pipLabel,
			tlLabel,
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
					expression: `(() => { const v = document.querySelector('#movie_player video') || window.documentPictureInPicture?.window?.document?.querySelector('#movie_player video'); if (v) { v.currentTime = 0; v.play().catch(() => {}); } })()`,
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

			// Optional periodic perturbations (replay / resize / pip-resize / pip-toggle)
			if (
				args.perturb &&
				!abortCtrl.signal.aborted &&
				(now - lastPerturbAt) / 1000 >= args.perturbEveryMin * 60
			) {
				lastPerturbAt = now;
				const mode = args.perturbMode;
				const step = perturbStep++;
				if (mode === 'replay') {
					await runReplayPerturbation(pageCdp, logEvent);
				} else if (mode === 'resize' || mode === 'pip-resize') {
					await runResizePerturbation(pageCdp, args.host, args.port, watchTarget.id, logEvent);
				} else if (mode === 'pip-toggle') {
					await runPipTogglePerturbation(pageCdp, args.host, args.port, watchTarget.id, logEvent);
				} else if (mode === 'all') {
					const seq = lastKnownIsReplay
						? ['replay', 'resize', 'pip-toggle']
						: ['resize', 'pip-toggle'];
					const pick = seq[step % seq.length];
					if (pick === 'replay') await runReplayPerturbation(pageCdp, logEvent);
					else if (pick === 'resize')
						await runResizePerturbation(pageCdp, args.host, args.port, watchTarget.id, logEvent);
					else
						await runPipTogglePerturbation(pageCdp, args.host, args.port, watchTarget.id, logEvent);
				} else {
					// auto: replay alternates replay_pause_seek & resize; live runs resize (pip_resize if in PiP, theater_toggle otherwise)
					if (lastKnownIsReplay && step % 2 === 0) {
						await runReplayPerturbation(pageCdp, logEvent);
					} else {
						await runResizePerturbation(pageCdp, args.host, args.port, watchTarget.id, logEvent);
					}
				}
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
