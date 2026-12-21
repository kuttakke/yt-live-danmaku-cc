#!/usr/bin/env node
/**
 * Unattended multi-scenario soak test suite orchestrator (designed for overnight runs).
 *
 * Automatically backs up & restores extension settings, switches renderEngine / translation
 * config via chrome.storage.local, manages the local mock OpenAI server, performs clean
 * Page.reload between scenarios to eliminate cross-video DOM/snapshot carryover, runs
 * soak-monitor.mjs + soak-diff-snapshots.mjs per scenario, and generates a single-file
 * morning dashboard (`suite-report.html` + `suite-summary.json`).
 *
 * Usage:
 *   # Overnight on current open VOD (4 scenarios x 30m = ~2h)
 *   node scripts/soak-suite.mjs --preset overnight
 *
 *   # Overnight with both Live + VOD URLs (6 scenarios x 30m = ~3h), pruning raw snapshots after diff
 *   node scripts/soak-suite.mjs --preset overnight --live-url "https://www.youtube.com/watch?v=..." --vod-url "https://www.youtube.com/watch?v=..." --prune-snapshots
 *
 *   # Fast regression (5m per scenario)
 *   node scripts/soak-suite.mjs --preset quick --scenarios vod-canvas,vod-css-pip,vod-css-tl
 *
 *   # Offline re-render dashboard for an existing suite dir
 *   node scripts/soak-suite.mjs --render-report .output/soak-runs/suite-20261221-230000
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const STORAGE_KEY = 'yt_canvas_danmaku_config_v1';

const PRESETS = {
	quick: {
		durationMin: 5,
		intervalSec: 10,
		gcEverySec: 120,
		snapshots: '1,5',
		noSnapshots: false,
		perturbEveryMin: 2,
	},
	overnight: {
		durationMin: 30,
		intervalSec: 15,
		gcEverySec: 300,
		snapshots: '5,18,30',
		noSnapshots: false,
		perturbEveryMin: 10,
	},
	deep: {
		durationMin: 45,
		intervalSec: 15,
		gcEverySec: 300,
		snapshots: '',
		noSnapshots: true,
		perturbEveryMin: 15,
	},
};

const SCENARIO_CATALOG = {
	'live-canvas': {
		id: 'live-canvas',
		label: 'Live + Canvas 2D',
		streamKind: 'live',
		engine: 'canvas',
		pip: false,
		translate: false,
		perturb: true,
		perturbMode: 'resize',
		loopVideo: false,
	},
	'live-css-tl': {
		id: 'live-css-tl',
		label: 'Live + CSS + Mock Translation',
		streamKind: 'live',
		engine: 'css',
		pip: false,
		translate: true,
		translateTiming: 'lazy',
		perturb: false,
		perturbMode: 'auto',
		loopVideo: false,
	},
	'vod-css': {
		id: 'vod-css',
		label: 'VOD + CSS (Replay Baseline)',
		streamKind: 'vod',
		engine: 'css',
		pip: false,
		translate: false,
		perturb: true,
		perturbMode: 'auto',
		loopVideo: true,
	},
	'vod-canvas': {
		id: 'vod-canvas',
		label: 'VOD + Canvas 2D',
		streamKind: 'vod',
		engine: 'canvas',
		pip: false,
		translate: false,
		perturb: true,
		perturbMode: 'auto',
		loopVideo: true,
	},
	'vod-css-pip': {
		id: 'vod-css-pip',
		label: 'VOD + CSS + Document PiP (Resize)',
		streamKind: 'vod',
		engine: 'css',
		pip: true,
		openPip: true,
		translate: false,
		perturb: true,
		perturbMode: 'pip-resize',
		loopVideo: true,
	},
	'vod-canvas-pip': {
		id: 'vod-canvas-pip',
		label: 'VOD + Canvas 2D + PiP (Toggle)',
		streamKind: 'vod',
		engine: 'canvas',
		pip: true,
		openPip: false,
		translate: false,
		perturb: true,
		perturbMode: 'pip-toggle',
		loopVideo: true,
	},
	'vod-css-tl': {
		id: 'vod-css-tl',
		label: 'VOD + CSS + Mock Translation',
		streamKind: 'vod',
		engine: 'css',
		pip: false,
		translate: true,
		translateTiming: 'lazy',
		perturb: false,
		perturbMode: 'auto',
		loopVideo: true,
	},
	'vod-canvas-tl': {
		id: 'vod-canvas-tl',
		label: 'VOD + Canvas 2D + Mock Translation',
		streamKind: 'vod',
		engine: 'canvas',
		pip: false,
		translate: true,
		translateTiming: 'eager',
		perturb: false,
		perturbMode: 'auto',
		loopVideo: true,
	},
};

function parseArgs(argv) {
	const args = {
		host: '127.0.0.1',
		port: 9222,
		preset: 'overnight',
		durationMin: null,
		intervalSec: null,
		gcEverySec: null,
		snapshots: null,
		noSnapshots: false,
		perturbEveryMin: null,
		vodUrl: '',
		liveUrl: '',
		scenarios: '',
		targetFilter: '',
		profileMatch: 'yt-canvas-danmaku-edge-test',
		mockPort: 18787,
		mockLatencyMs: 120,
		mockErrorRate: 0.02,
		chatMode: 'collapsed',
		mute: false,
		pruneSnapshots: false,
		outDir: '',
		renderReportDir: '',
		help: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		const next = () => argv[++i];
		switch (token) {
			case '-h':
			case '--help':
				args.help = true;
				break;
			case '--host':
				args.host = String(next());
				break;
			case '--port':
				args.port = Number(next());
				break;
			case '--preset':
				args.preset = String(next()).toLowerCase();
				break;
			case '--duration':
				args.durationMin = Number(next());
				break;
			case '--interval':
				args.intervalSec = Number(next());
				break;
			case '--gc-every':
				args.gcEverySec = Number(next());
				break;
			case '--snapshots':
				args.snapshots = String(next());
				break;
			case '--no-snapshots':
				args.noSnapshots = true;
				break;
			case '--perturb-every':
				args.perturbEveryMin = Number(next());
				break;
			case '--vod-url':
				args.vodUrl = String(next());
				break;
			case '--live-url':
				args.liveUrl = String(next());
				break;
			case '--scenarios':
				args.scenarios = String(next());
				break;
			case '--target':
				args.targetFilter = String(next());
				break;
			case '--profile-match':
				args.profileMatch = String(next());
				break;
			case '--mock-port':
				args.mockPort = Number(next());
				break;
			case '--mock-latency':
				args.mockLatencyMs = Number(next());
				break;
			case '--mock-error-rate':
				args.mockErrorRate = Number(next());
				break;
			case '--chat':
				args.chatMode = String(next()).toLowerCase();
				break;
			case '--mute':
				args.mute = true;
				break;
			case '--prune-snapshots':
				args.pruneSnapshots = true;
				break;
			case '--out':
				args.outDir = String(next());
				break;
			case '--render-report':
				args.renderReportDir = String(next());
				break;
			default:
				throw new Error(`Unknown option: ${token}`);
		}
	}

	if (!PRESETS[args.preset]) {
		throw new Error(`Unknown preset "${args.preset}". Use: overnight | quick | deep`);
	}
	if (!['collapsed', 'native', 'keep'].includes(args.chatMode)) {
		throw new Error(`Unknown --chat mode "${args.chatMode}". Use: collapsed | native | keep`);
	}
	return args;
}

function printHelp() {
	console.log(`
yt-live-danmaku-cc Overnight Soak Test Suite Orchestrator

Usage:
  node scripts/soak-suite.mjs [options]

Presets:
  --preset overnight     30m/scenario, snapshots @ 5,18,30m, GC 300s (default)
  --preset quick         5m/scenario, snapshots @ 1,5m, GC 120s
  --preset deep          45m/scenario, --no-snapshots (pure OS native memory curves)

Target URLs & Scenarios:
  --vod-url <url>        YouTube VOD URL (with chat replay) for VOD scenarios
  --live-url <url>       YouTube Live URL for Live scenarios (runs first before VOD)
  --scenarios <list>     Comma-separated scenario IDs, or "all". Available IDs:
                         ${Object.keys(SCENARIO_CATALOG).join(', ')}
  --duration <min>       Override duration per scenario
  --snapshots <m1,m2>    Override snapshot points (e.g. 5,18,30)
  --no-snapshots         Disable heap snapshots across all scenarios
  --perturb-every <min>  Override perturbation interval

Automation & Safety:
  --port <num>           CDP port (default: 9222)
  --mock-port <num>      Local mock OpenAI port (default: 18787)
  --mock-error-rate <f>  Mock 429 error injection rate 0..1 (default: 0.02)
  --chat <mode>          Native chat panel: collapsed (default, direct mode) | native | keep
  --mute                 Mute video playback during overnight runs
  --prune-snapshots      Delete raw .heapsnapshot files after saving diff JSON/text
  --out <dir>            Suite output dir (default: .output/soak-runs/suite-<timestamp>)
  --render-report <dir>  Offline re-generate suite-report.html from an existing suite dir
`);
}

function formatTimestampForDir(date = new Date()) {
	const pad = (n) => String(n).padStart(2, '0');
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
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

	async connect(timeoutMs = 10_000) {
		await new Promise((resolve, reject) => {
			const ws = new WebSocket(this.wsUrl);
			this.#ws = ws;
			const timer = setTimeout(
				() => reject(new Error(`CDP connect timeout: ${this.wsUrl}`)),
				timeoutMs,
			);
			ws.addEventListener('open', () => {
				clearTimeout(timer);
				resolve();
			});
			ws.addEventListener('error', (err) => {
				clearTimeout(timer);
				reject(new Error(`CDP WS error: ${err?.message ?? 'unknown'}`));
			});
			ws.addEventListener('close', () => {
				this.#closed = true;
				for (const e of this.#pending.values()) {
					clearTimeout(e.timer);
					e.reject(new Error('CDP closed'));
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
						if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
						else entry.resolve(msg.result ?? {});
					}
					return;
				}
				if (msg.method) {
					const handlers = this.#listeners.get(msg.method);
					if (handlers) {
						for (const fn of handlers) {
							try {
								fn(msg.params ?? {});
							} catch {}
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
			return Promise.reject(new Error(`CDP closed before ${method}`));
		}
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`));
			}, timeoutMs);
			this.#pending.set(id, { resolve, reject, timer });
			this.#ws.send(JSON.stringify({ id, method, params }));
		});
	}

	close() {
		this.#closed = true;
		try {
			this.#ws?.close();
		} catch {}
	}
}

async function listTargets(host, port) {
	const res = await fetch(`http://${host}:${port}/json/list`);
	if (!res.ok) throw new Error(`Failed to fetch /json/list: HTTP ${res.status}`);
	return res.json();
}

async function findYouTubeTarget(host, port, filter = '') {
	const targets = await listTargets(host, port);
	const watch = targets.find(
		(t) =>
			t.type === 'page' &&
			typeof t.url === 'string' &&
			(t.url.includes('youtube.com/watch') || t.url.includes('youtube.com/live/')) &&
			(!filter || t.url.includes(filter)),
	);
	if (watch?.webSocketDebuggerUrl) return watch;
	const anyYt = targets.find(
		(t) =>
			t.type === 'page' &&
			typeof t.url === 'string' &&
			t.url.includes('youtube.com') &&
			t.webSocketDebuggerUrl,
	);
	if (anyYt) return anyYt;
	throw new Error(
		`No YouTube tab found on http://${host}:${port}. Open YouTube in the test Edge first.`,
	);
}

async function withPageSession(host, port, filter, fn) {
	const target = await findYouTubeTarget(host, port, filter);
	const cdp = new CdpClient(target.webSocketDebuggerUrl);
	const extContexts = new Map();
	cdp.on('Runtime.executionContextCreated', ({ context }) => {
		if (
			context?.auxData?.isDefault === false &&
			typeof context.origin === 'string' &&
			context.origin.startsWith('chrome-extension://')
		) {
			extContexts.set(context.id, context);
		}
	});
	cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
		extContexts.delete(executionContextId);
	});
	cdp.on('Runtime.executionContextsCleared', () => {
		extContexts.clear();
	});

	await cdp.connect();
	try {
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');
		await sleep(350);

		const findDiagContext = async () => {
			for (const ctxId of extContexts.keys()) {
				try {
					const res = await cdp.send('Runtime.evaluate', {
						contextId: ctxId,
						expression: 'Boolean(globalThis.__YTCD_DIAG__)',
						returnByValue: true,
					});
					if (res.result?.value === true) return ctxId;
				} catch {}
			}
			return null;
		};

		const evalExt = async (expression) => {
			const ctxId = await findDiagContext();
			if (ctxId === null) {
				throw new Error('Extension content script context (__YTCD_DIAG__) not found on page');
			}
			const res = await cdp.send('Runtime.evaluate', {
				contextId: ctxId,
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (res.exceptionDetails) {
				throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
			}
			return res.result?.value;
		};

		return await fn({ target, cdp, findDiagContext, evalExt });
	} finally {
		cdp.close();
	}
}

async function readExtensionConfig(host, port, filter) {
	return withPageSession(host, port, filter, async ({ evalExt }) => {
		const raw = await evalExt(`(async () => {
			const data = await chrome.storage.local.get(${JSON.stringify(STORAGE_KEY)});
			return data[${JSON.stringify(STORAGE_KEY)}] ?? null;
		})()`);
		return raw;
	});
}

async function writeExtensionConfig(host, port, filter, configObj) {
	return withPageSession(host, port, filter, async ({ evalExt }) => {
		if (configObj === null || configObj === undefined) {
			await evalExt(`chrome.storage.local.remove(${JSON.stringify(STORAGE_KEY)})`);
		} else {
			await evalExt(
				`chrome.storage.local.set({ ${JSON.stringify(STORAGE_KEY)}: ${JSON.stringify(configObj)} })`,
			);
		}
	});
}

async function applyScenarioConfig(host, port, filter, baseConfig, scenario, mockPort) {
	const next = structuredClone(baseConfig ?? {});
	next.general = {
		...(next.general ?? {}),
		enabled: true,
		renderEngine: scenario.engine,
	};
	if (scenario.translate) {
		next.translation = {
			...(next.translation ?? {}),
			enabled: true,
			provider: 'openai',
			timing: scenario.translateTiming ?? 'lazy',
			apiUrl: `http://127.0.0.1:${mockPort}/v1/chat/completions`,
			apiKey: 'mock-soak-key',
			modelName: 'mock-mini',
		};
	} else {
		next.translation = {
			...(next.translation ?? {}),
			enabled: false,
		};
	}
	await writeExtensionConfig(host, port, filter, next);
}

async function preparePageForScenario(host, port, filter, targetUrl, mute, chatMode = 'collapsed') {
	await withPageSession(host, port, filter, async ({ target, cdp, findDiagContext }) => {
		// Close any lingering Document PiP window before reload/navigation
		await cdp
			.send('Runtime.evaluate', {
				expression: `window.documentPictureInPicture?.window?.close()`,
			})
			.catch(() => {});
		await sleep(400);

		const loadPromise = new Promise((resolve) => {
			const off = cdp.on('Page.loadEventFired', () => {
				clearTimeout(timer);
				off();
				resolve('loadEvent');
			});
			const timer = setTimeout(() => {
				off();
				resolve('timeout');
			}, 25_000);
		});

		const needNavigate =
			targetUrl && normalizeYouTubeUrl(target.url) !== normalizeYouTubeUrl(targetUrl);
		if (needNavigate) {
			console.log(`[suite] Navigating to ${targetUrl} ...`);
			await cdp.send('Page.navigate', { url: targetUrl }, 25_000);
		} else {
			console.log(`[suite] Reloading ${target.url} for a clean baseline ...`);
			await cdp.send('Page.reload', { ignoreCache: false }, 25_000);
		}
		await loadPromise;

		// Poll until extension content script + video are ready (up to 25s)
		let readyDiag = null;
		for (let attempt = 0; attempt < 25; attempt++) {
			await sleep(1000);
			const ctxId = await findDiagContext();
			if (ctxId !== null) {
				try {
					const res = await cdp.send('Runtime.evaluate', {
						contextId: ctxId,
						expression: 'globalThis.__YTCD_DIAG__.snapshot()',
						returnByValue: true,
					});
					const diag = res.result?.value;
					if (diag?.video && diag.video.readyState >= 1) {
						readyDiag = diag;
						break;
					}
				} catch {}
			}
		}

		// Sync YouTube native right-hand chat frame state (default: collapsed -> direct mode)
		if (chatMode === 'collapsed' || chatMode === 'native') {
			const wantCollapsed = chatMode === 'collapsed';
			for (let retry = 0; retry < 8; retry++) {
				const chatRes = await cdp
					.send('Runtime.evaluate', {
						expression: `(() => {
							const frame = document.querySelector('ytd-live-chat-frame');
							if (!frame) return { found: false };
							const isCollapsed = frame.hasAttribute('collapsed');
							if (isCollapsed === ${JSON.stringify(wantCollapsed)}) {
								return { found: true, collapsed: isCollapsed, changed: false };
							}
							const btn = frame.querySelector('#show-hide-button button, ytd-toggle-button-renderer button');
							if (btn) {
								btn.click();
								return { found: true, collapsed: frame.hasAttribute('collapsed'), changed: true };
							}
							if (${JSON.stringify(wantCollapsed)}) {
								const closeBtn =
									frame.querySelector('#close-button button') ||
									frame.querySelector('#chatframe')?.contentDocument?.querySelector('#close-button button');
								if (closeBtn) {
									closeBtn.click();
									return { found: true, collapsed: frame.hasAttribute('collapsed'), changed: true };
								}
							}
							return { found: true, collapsed: isCollapsed, changed: false };
						})()`,
						returnByValue: true,
					})
					.catch(() => null);
				const st = chatRes?.result?.value;
				if (st?.found && st.collapsed === wantCollapsed) break;
				await sleep(750);
			}
			// Let extension switch activeSource (native <-> direct) and YouTube drop chatframe DOM
			await sleep(2500);
			const ctxId = await findDiagContext();
			if (ctxId !== null) {
				const diagRes = await cdp
					.send('Runtime.evaluate', {
						contextId: ctxId,
						expression: 'globalThis.__YTCD_DIAG__.snapshot()',
						returnByValue: true,
					})
					.catch(() => null);
				if (diagRes?.result?.value) readyDiag = diagRes.result.value;
			}
		}

		// Ensure playback is running (fallback to muted if browser blocks unmuted autoplay)
		await cdp
			.send('Runtime.evaluate', {
				expression: `(async () => {
					const v = document.querySelector('#movie_player video');
					if (!v) return { ok: false };
					if (${JSON.stringify(Boolean(mute))}) v.muted = true;
					if (v.paused) {
						try {
							await v.play();
						} catch {
							v.muted = true;
							try { await v.play(); } catch {}
						}
					}
					return { ok: true, paused: v.paused, muted: v.muted, currentTime: Math.round(v.currentTime) };
				})()`,
				awaitPromise: true,
				returnByValue: true,
			})
			.catch(() => {});

		await sleep(3000);
		if (readyDiag) {
			console.log(
				`[suite] Page ready: engine=${readyDiag.engineMode} | stream=${readyDiag.isReplay ? 'replay' : 'live'} | source=${readyDiag.activeSource} | translate=${readyDiag.translateEnabled}`,
			);
		} else {
			console.warn('[suite] WARN: Page load settled without full video readiness; proceeding.');
		}
	});
}

function normalizeYouTubeUrl(u) {
	try {
		const parsed = new URL(u);
		const v = parsed.searchParams.get('v');
		if (v) return `${parsed.origin}/watch?v=${v}`;
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		return u;
	}
}

async function startMockServer(port, latencyMs, errorRate) {
	const scriptPath = path.join(__dirname, 'mock-openai-server.mjs');
	const proc = spawn(
		process.execPath,
		[
			scriptPath,
			'--port',
			String(port),
			'--latency',
			String(latencyMs),
			'--error-rate',
			String(errorRate),
			'--quiet',
		],
		{ stdio: ['ignore', 'pipe', 'pipe'] },
	);

	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('mock-openai-server start timeout')), 5000);
		proc.stdout.on('data', (chunk) => {
			if (String(chunk).includes('Listening on')) {
				clearTimeout(timer);
				resolve();
			}
		});
		proc.on('exit', (code) => {
			clearTimeout(timer);
			reject(new Error(`mock-openai-server exited prematurely (${code})`));
		});
	});
	return proc;
}

async function fetchMockStats(port) {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/stats`);
		return res.ok ? await res.json() : null;
	} catch {
		return null;
	}
}

function runMonitorChild(monitorArgs, logFilePath) {
	return new Promise((resolve) => {
		const scriptPath = path.join(__dirname, 'soak-monitor.mjs');
		const logStream = fs.createWriteStream(logFilePath, { flags: 'a' });
		const child = spawn(process.execPath, [scriptPath, ...monitorArgs], {
			stdio: ['ignore', 'pipe', 'pipe'],
		});

		child.stdout.on('data', (chunk) => {
			process.stdout.write(chunk);
			logStream.write(chunk);
		});
		child.stderr.on('data', (chunk) => {
			process.stderr.write(chunk);
			logStream.write(chunk);
		});

		const forwardSig = (sig) => {
			try {
				child.kill(sig);
			} catch {}
		};
		process.once('SIGINT', forwardSig);
		process.once('SIGTERM', forwardSig);

		child.on('close', (code, signal) => {
			process.off('SIGINT', forwardSig);
			process.off('SIGTERM', forwardSig);
			logStream.end(() => resolve({ code: code ?? 0, signal }));
		});
	});
}

async function runSnapshotDiffForDir(runDir, pruneSnapshots) {
	const snapFiles = fs.readdirSync(runDir).filter((f) => f.endsWith('.heapsnapshot'));
	if (snapFiles.length < 2) return null;

	const diffScript = path.join(__dirname, 'soak-diff-snapshots.mjs');
	const jsonOutPath = path.join(runDir, 'snapshot-diff.json');
	const textOutPath = path.join(runDir, 'snapshot-diff.txt');

	try {
		const { stdout } = await execFileAsync(
			process.execPath,
			[diffScript, runDir, '--top', '25', '--json-out', jsonOutPath],
			{ timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
		);
		fs.writeFileSync(textOutPath, stdout);

		if (pruneSnapshots) {
			for (const f of snapFiles) {
				try {
					fs.unlinkSync(path.join(runDir, f));
				} catch {}
			}
			console.log(`[suite] Pruned ${snapFiles.length} raw .heapsnapshot files after diff.`);
		}

		if (fs.existsSync(jsonOutPath)) {
			return JSON.parse(fs.readFileSync(jsonOutPath, 'utf8'));
		}
	} catch (err) {
		console.error(`[suite] Snapshot diff failed for ${runDir}: ${err?.message ?? err}`);
	}
	return null;
}

function buildSuiteHtml(suiteData) {
	const badgeColor = (status) =>
		status === 'PASS'
			? '#16a34a'
			: status === 'WARN'
				? '#d97706'
				: status === 'ERROR'
					? '#9333ea'
					: '#dc2626';

	const rows = suiteData.results
		.map((r) => {
			const s = r.summary;
			const d = r.snapshotDiff;
			const status = r.error ? 'ERROR' : (s?.overall ?? 'ERROR');
			const heap = s?.trends?.jsHeapPostGcMB;
			const rMem = s?.trends?.osRendererMaxMB;
			const gMem = s?.trends?.osGpuPrivateMB;
			const p95 = s?.perfCompare?.frameP95Ms;
			const lt = s?.perfCompare?.longTasksPerSample;
			const failedChecks = (s?.checks ?? [])
				.filter((c) => c.status !== 'PASS')
				.map((c) => `[${c.status}] ${c.name}: ${c.value}`)
				.join('<br/>');
			const attr = d?.attribution;
			const diffCell = d
				? `self: ${d.deltas.selfSizeMB >= 0 ? '+' : ''}${d.deltas.selfSizeMB}MB<br/>` +
					`ext: ${attr.ourExtObjectDelta >= 0 ? '+' : ''}${attr.ourExtObjectDelta} obj` +
					(attr.ytAttributedDetachedDelta > 0
						? `<br/><span class="muted">YT live noise: +${attr.ytAttributedDetachedDelta} det</span>`
						: '') +
					(attr.plainTextNode
						? `<br/><span class="muted">PlainText: ${attr.plainTextNode.c1}->${attr.plainTextNode.c3}</span>`
						: '')
				: '<span class="muted">N/A</span>';
			const relReport = r.relDir ? `${r.relDir}/report.html` : '';

			return `<tr>
				<td>
					<strong>${escapeHtml(r.label)}</strong>
					<div class="muted mono">${escapeHtml(r.id)}${relReport ? ` · <a href="${escapeHtml(relReport)}">详细报告</a>` : ''}</div>
				</td>
				<td><span class="badge" style="background:${badgeColor(status)}22;color:${badgeColor(status)}">${escapeHtml(status)}</span></td>
				<td class="mono">${s ? `${s.totalDurationMin}m` : '-'}</td>
				<td class="mono">${heap ? `${heap.slopePerMin} MB/m<br/><span class="muted">${heap.start}->${heap.end}</span>` : '-'}</td>
				<td class="mono">${rMem ? `${rMem.slopePerMin} MB/m<br/><span class="muted">峰 ${s.trends.osRendererPeakMB ?? rMem.max} MB</span>` : '-'}</td>
				<td class="mono">${gMem ? `${gMem.slopePerMin} MB/m<br/><span class="muted">${gMem.start}->${gMem.end}</span>` : '-'}</td>
				<td class="mono">${p95 ? `${p95.early ?? '?'}->${p95.late ?? '?'}ms<br/><span class="muted">LT=${lt?.total ?? 0}</span>` : '-'}</td>
				<td class="mono">${s ? `${s.errors.ourExtErrors} / ${s.errors.pageUncaughtExceptions}` : '-'}</td>
				<td class="mono">${diffCell}</td>
				<td>${r.error ? `<span style="color:#f87171">${escapeHtml(r.error)}</span>` : failedChecks || '<span class="muted">全部通过</span>'}</td>
			</tr>`;
		})
		.join('\n');

	const passCount = suiteData.results.filter(
		(r) => !r.error && r.summary?.overall === 'PASS',
	).length;
	const warnCount = suiteData.results.filter(
		(r) => !r.error && r.summary?.overall === 'WARN',
	).length;
	const failCount = suiteData.results.filter(
		(r) => r.error || r.summary?.overall === 'FAIL',
	).length;

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>YT Live Danmaku CC — Overnight Soak Suite Report (${escapeHtml(suiteData.overall)})</title>
<style>
	:root { --bg:#0f1117; --card:#171a23; --border:#2a2f3d; --text:#e5e7eb; --muted:#9ca3af; }
	* { box-sizing:border-box; }
	body { margin:0; padding:24px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
	.wrap { max-width:1440px; margin:0 auto; }
	header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding-bottom:16px; border-bottom:1px solid var(--border); margin-bottom:20px; }
	h1 { margin:0; font-size:22px; }
	.muted { color:var(--muted); font-size:12px; }
	.mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; }
	a { color:#60a5fa; text-decoration:none; }
	a:hover { text-decoration:underline; }
	.overall { padding:6px 14px; border-radius:999px; font-weight:700; background:${badgeColor(suiteData.overall)}; color:#fff; }
	.cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:12px; margin-bottom:20px; }
	.card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
	.card .k { font-size:12px; color:var(--muted); }
	.card .v { font-size:22px; font-weight:700; margin-top:4px; }
	table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--border); border-radius:10px; overflow:hidden; font-size:13px; }
	th, td { padding:10px 12px; border-bottom:1px solid var(--border); text-align:left; vertical-align:top; }
	th { background:#1e2230; color:#cbd5e1; font-weight:600; }
	tr:last-child td { border-bottom:none; }
	.badge { display:inline-block; padding:2px 8px; border-radius:6px; font-size:11px; font-weight:700; }
</style>
</head>
<body>
<div class="wrap">
	<header>
		<div>
			<h1>YT Live Danmaku CC — 过夜自动化 Soak 套件总览报告</h1>
			<div class="muted">
				Preset: ${escapeHtml(suiteData.preset)} |
				开始: ${escapeHtml(suiteData.startedIso)} |
				结束: ${escapeHtml(suiteData.endedIso ?? '进行中')} |
				总耗时: ${suiteData.totalElapsedMin ?? '?'} min
			</div>
		</div>
		<div class="overall">${escapeHtml(suiteData.overall)}</div>
	</header>

	<div class="cards">
		<div class="card"><div class="k">执行场景数</div><div class="v">${suiteData.results.length}</div></div>
		<div class="card"><div class="k">PASS</div><div class="v" style="color:#4ade80">${passCount}</div></div>
		<div class="card"><div class="k">WARN</div><div class="v" style="color:#fbbf24">${warnCount}</div></div>
		<div class="card"><div class="k">FAIL / ERROR</div><div class="v" style="color:#f87171">${failCount}</div></div>
	</div>

	<table>
		<thead>
			<tr>
				<th>场景</th>
				<th>状态</th>
				<th>时长</th>
				<th>JS Heap (Post-GC)</th>
				<th>OS Renderer</th>
				<th>OS GPU</th>
				<th>帧耗时 P95 / LT</th>
				<th>扩展错 / 页异常</th>
				<th>快照 Diff 归因</th>
				<th>非 PASS 明细</th>
			</tr>
		</thead>
		<tbody>${rows}</tbody>
	</table>
</div>
</body>
</html>`;
}

function writeSuiteDashboard(suiteDir, suiteData) {
	const hasFail = suiteData.results.some((r) => r.error || r.summary?.overall === 'FAIL');
	const hasWarn = suiteData.results.some((r) => !r.error && r.summary?.overall === 'WARN');
	suiteData.overall = hasFail ? 'FAIL' : hasWarn ? 'WARN' : 'PASS';
	fs.writeFileSync(path.join(suiteDir, 'suite-summary.json'), JSON.stringify(suiteData, null, 2));
	fs.writeFileSync(path.join(suiteDir, 'suite-report.html'), buildSuiteHtml(suiteData));
}

function rerenderSuiteFromDisk(suiteDir) {
	const resolved = path.resolve(suiteDir);
	const summaryPath = path.join(resolved, 'suite-summary.json');
	if (!fs.existsSync(summaryPath)) {
		throw new Error(`suite-summary.json not found in ${resolved}`);
	}
	const suiteData = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
	// Refresh child summary/diff if regenerated offline
	for (const r of suiteData.results ?? []) {
		if (!r.relDir) continue;
		const childDir = path.join(resolved, r.relDir);
		const childSum = path.join(childDir, 'summary.json');
		const childDiff = path.join(childDir, 'snapshot-diff.json');
		if (fs.existsSync(childSum)) r.summary = JSON.parse(fs.readFileSync(childSum, 'utf8'));
		if (fs.existsSync(childDiff)) r.snapshotDiff = JSON.parse(fs.readFileSync(childDiff, 'utf8'));
	}
	writeSuiteDashboard(resolved, suiteData);
	console.log(`[suite] Regenerated: ${path.join(resolved, 'suite-report.html')}`);
}

function resolveScenarioPlan(args, currentDiag) {
	if (args.scenarios) {
		const rawIds =
			args.scenarios.toLowerCase() === 'all'
				? Object.keys(SCENARIO_CATALOG)
				: args.scenarios
						.split(',')
						.map((s) => s.trim())
						.filter(Boolean);
		return rawIds.map((id) => {
			const spec = SCENARIO_CATALOG[id];
			if (!spec) {
				throw new Error(
					`Unknown scenario "${id}". Valid IDs: ${Object.keys(SCENARIO_CATALOG).join(', ')}`,
				);
			}
			return spec;
		});
	}

	const hasLive = Boolean(args.liveUrl) || currentDiag?.isReplay === false;
	const hasVod = Boolean(args.vodUrl) || currentDiag?.isReplay === true;

	const ids = [];
	if (hasLive) ids.push('live-canvas', 'live-css-tl');
	if (hasVod || !hasLive) ids.push('vod-canvas', 'vod-css-pip', 'vod-canvas-pip', 'vod-css-tl');
	return ids.map((id) => SCENARIO_CATALOG[id]);
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		printHelp();
		return;
	}
	if (args.renderReportDir) {
		rerenderSuiteFromDisk(args.renderReportDir);
		return;
	}

	const presetCfg = PRESETS[args.preset];
	const durationMin = args.durationMin ?? presetCfg.durationMin;
	const intervalSec = args.intervalSec ?? presetCfg.intervalSec;
	const gcEverySec = args.gcEverySec ?? presetCfg.gcEverySec;
	const noSnapshots = args.noSnapshots || presetCfg.noSnapshots;
	const snapshots = noSnapshots ? '' : (args.snapshots ?? presetCfg.snapshots);
	const perturbEveryMin = args.perturbEveryMin ?? presetCfg.perturbEveryMin;

	// Discover current tab & initial extension state
	const initialState = await withPageSession(
		args.host,
		args.port,
		args.targetFilter,
		async ({ target, evalExt }) => {
			const diag = await evalExt('globalThis.__YTCD_DIAG__.snapshot()').catch(() => null);
			return { url: target.url, diag };
		},
	);

	const plan = resolveScenarioPlan(args, initialState.diag);
	const suiteDir =
		args.outDir ||
		path.join(ROOT_DIR, '.output', 'soak-runs', `suite-${args.preset}-${formatTimestampForDir()}`);
	fs.mkdirSync(suiteDir, { recursive: true });

	const backupConfig = await readExtensionConfig(args.host, args.port, args.targetFilter);
	fs.writeFileSync(
		path.join(suiteDir, 'original-config-backup.json'),
		JSON.stringify(backupConfig, null, 2),
	);

	const suiteStartedAt = Date.now();
	const suiteData = {
		preset: args.preset,
		startedAt: suiteStartedAt,
		startedIso: new Date(suiteStartedAt).toISOString(),
		endedAt: null,
		endedIso: null,
		totalElapsedMin: null,
		overall: 'RUNNING',
		options: {
			durationMin,
			intervalSec,
			gcEverySec,
			snapshots: noSnapshots ? [] : snapshots,
			perturbEveryMin,
			pruneSnapshots: args.pruneSnapshots,
			chatMode: args.chatMode,
			mute: args.mute,
		},
		results: [],
	};

	console.log('========================================================================');
	console.log(`[suite] Preset    : ${args.preset} (${durationMin}m/scenario)`);
	console.log(`[suite] Output    : ${suiteDir}`);
	console.log(`[suite] Scenarios : ${plan.map((s) => s.id).join(' -> ')}`);
	console.log(`[suite] Est. Time : ~${Math.round(plan.length * (durationMin + 1.5))} min`);
	console.log('========================================================================');

	let mockProc = null;
	let stopping = false;
	const onStop = (sig) => {
		if (stopping) return;
		stopping = true;
		console.log(`\n[suite] Received ${sig}, stopping after cleanup & restoring config...`);
	};
	process.on('SIGINT', onStop);
	process.on('SIGTERM', onStop);

	try {
		for (let i = 0; i < plan.length; i++) {
			if (stopping) break;
			const spec = plan[i];
			const idxPrefix = String(i + 1).padStart(2, '0');
			const relDir = `${idxPrefix}-${spec.id}`;
			const runDir = path.join(suiteDir, relDir);
			fs.mkdirSync(runDir, { recursive: true });

			const targetUrl =
				spec.streamKind === 'live'
					? args.liveUrl || initialState.url
					: args.vodUrl || initialState.url;

			console.log(
				`\n==================== [${i + 1}/${plan.length}] ${spec.label} (${spec.id}) ====================`,
			);
			const entry = {
				id: spec.id,
				label: spec.label,
				relDir,
				targetUrl,
				startedIso: new Date().toISOString(),
				endedIso: null,
				summary: null,
				snapshotDiff: null,
				mockStats: null,
				error: null,
			};

			try {
				if (spec.translate && !mockProc) {
					console.log(
						`[suite] Starting local mock OpenAI server on 127.0.0.1:${args.mockPort} ...`,
					);
					mockProc = await startMockServer(args.mockPort, args.mockLatencyMs, args.mockErrorRate);
				}

				await applyScenarioConfig(
					args.host,
					args.port,
					args.targetFilter,
					backupConfig,
					spec,
					args.mockPort,
				);
				await preparePageForScenario(
					args.host,
					args.port,
					args.targetFilter,
					targetUrl,
					args.mute,
					args.chatMode,
				);

				const monitorArgs = [
					'--host',
					args.host,
					'--port',
					String(args.port),
					'--duration',
					String(durationMin),
					'--interval',
					String(intervalSec),
					'--gc-every',
					String(gcEverySec),
					'--profile-match',
					args.profileMatch,
					'--scenario',
					spec.id,
					'--out',
					runDir,
				];
				if (args.targetFilter) monitorArgs.push('--target', args.targetFilter);
				if (noSnapshots || !snapshots) monitorArgs.push('--no-snapshots');
				else monitorArgs.push('--snapshots', snapshots);
				if (spec.perturb) {
					monitorArgs.push(
						'--perturb',
						'--perturb-every',
						String(perturbEveryMin),
						'--perturb-mode',
						spec.perturbMode,
					);
				}
				if (spec.openPip) monitorArgs.push('--open-pip');
				if (spec.loopVideo) monitorArgs.push('--loop-video');

				const res = await runMonitorChild(monitorArgs, path.join(runDir, 'monitor.log'));
				if (res.code !== 0 && !stopping) {
					entry.error = `soak-monitor exited with code ${res.code}`;
				}

				const summaryPath = path.join(runDir, 'summary.json');
				if (fs.existsSync(summaryPath)) {
					entry.summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
				}
				entry.snapshotDiff = await runSnapshotDiffForDir(runDir, args.pruneSnapshots);
				if (spec.translate) {
					entry.mockStats = await fetchMockStats(args.mockPort);
				}
			} catch (err) {
				entry.error = String(err?.message ?? err);
				console.error(`[suite] Scenario ${spec.id} failed: ${entry.error}`);
			} finally {
				entry.endedIso = new Date().toISOString();
				suiteData.results.push(entry);
				suiteData.totalElapsedMin = +((Date.now() - suiteStartedAt) / 60_000).toFixed(1);
				writeSuiteDashboard(suiteDir, suiteData);
			}
		}
	} finally {
		// Guaranteed cleanup: close PiP, restore user's original extension config, stop mock server
		try {
			await withPageSession(args.host, args.port, args.targetFilter, async ({ cdp }) => {
				await cdp
					.send('Runtime.evaluate', {
						expression: `window.documentPictureInPicture?.window?.close()`,
					})
					.catch(() => {});
			});
		} catch {}

		try {
			console.log('\n[suite] Restoring original extension configuration ...');
			await writeExtensionConfig(args.host, args.port, args.targetFilter, backupConfig);
		} catch (err) {
			console.error(
				`[suite] WARN: Failed to restore original config automatically (backup saved in original-config-backup.json): ${err?.message ?? err}`,
			);
		}

		if (mockProc) {
			try {
				mockProc.kill();
			} catch {}
			mockProc = null;
		}

		suiteData.endedAt = Date.now();
		suiteData.endedIso = new Date(suiteData.endedAt).toISOString();
		suiteData.totalElapsedMin = +((suiteData.endedAt - suiteStartedAt) / 60_000).toFixed(1);
		writeSuiteDashboard(suiteDir, suiteData);
	}

	console.log('\n==================== OVERNIGHT SOAK SUITE COMPLETE ====================');
	console.log(`Overall   : ${suiteData.overall}`);
	console.log(`Elapsed   : ${suiteData.totalElapsedMin} min`);
	console.log(`Dashboard : ${path.join(suiteDir, 'suite-report.html')}`);
	console.log(`Summary   : ${path.join(suiteDir, 'suite-summary.json')}`);
	console.log('=======================================================================');
}

main().catch((err) => {
	console.error(`[suite] Fatal error: ${err?.message ?? err}`);
	process.exitCode = 1;
});
