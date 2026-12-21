import { describe, expect, it } from 'vitest';
import { CanvasDanmakuEngine } from '../src/core/canvasEngine';
import { DEFAULT_CONFIG } from '../src/types/config';
import type { DanmakuMessage } from '../src/types/danmaku';

function makeMockCanvas() {
	const calls: Array<{ op: string; args: unknown[] }> = [];
	const ctx = {
		font: '',
		fillStyle: '',
		strokeStyle: '',
		lineWidth: 1,
		lineJoin: 'miter',
		miterLimit: 10,
		textBaseline: 'alphabetic',
		shadowColor: '',
		shadowBlur: 0,
		globalAlpha: 1,
		save() {},
		restore() {},
		beginPath() {},
		moveTo() {},
		lineTo() {},
		quadraticCurveTo() {},
		closePath() {},
		clip() {},
		fillRect(...args: unknown[]) {
			calls.push({ op: 'fillRect', args });
		},
		setTransform() {},
		clearRect(...args: unknown[]) {
			calls.push({ op: 'clearRect', args });
		},
		fillText(...args: unknown[]) {
			calls.push({ op: 'fillText', args });
		},
		strokeText(...args: unknown[]) {
			calls.push({ op: 'strokeText', args });
		},
		drawImage(...args: unknown[]) {
			calls.push({ op: 'drawImage', args });
		},
		measureText(text: string) {
			return { width: text.length * 14 };
		},
	};
	return {
		id: '',
		width: 0,
		height: 0,
		style: { opacity: '1' },
		calls,
		getContext() {
			return ctx;
		},
	} as unknown as HTMLCanvasElement & { calls: typeof calls };
}

function makeTextMsg(id: string, text: string, authorId = 'UC_1'): DanmakuMessage {
	return {
		id,
		kind: 'text',
		role: 'normal',
		authorId,
		authorName: 'Tester',
		runs: [{ kind: 'text', text }],
		plainText: text,
	};
}

describe('CanvasDanmakuEngine', () => {
	it('places text & SuperChat cards without collision and evicts after duration', () => {
		let now = 1000;
		const canvas = makeMockCanvas();
		const engine = new CanvasDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1280, 720, 1);

		expect(engine.add(makeTextMsg('m1', 'hello world'))).toBe(true);
		expect(
			engine.add({
				id: 'sc1',
				kind: 'paid_message',
				role: 'normal',
				authorId: 'UC_2',
				authorName: 'Supporter',
				runs: [{ kind: 'text', text: 'Great stream!' }],
				plainText: 'Great stream!',
				badgeText: '¥100',
				headerBg: '#1565c0',
				bodyBg: '#1e88e5',
			}),
		).toBe(true);
		expect(engine.count).toBe(2);

		now = 3000;
		canvas.calls.length = 0;
		engine.renderFrame(now);
		const draws = canvas.calls.filter((c) => c.op === 'drawImage');
		expect(draws.length).toBe(2);
		expect(draws[0]?.args[2]).not.toBe(draws[1]?.args[2]);

		now = 12000;
		engine.renderFrame(now);
		expect(engine.count).toBe(0);
	});

	it('merges duplicate messages and supports hitTest + single-item pause', () => {
		let now = 1000;
		const engine = new CanvasDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			canvas: makeMockCanvas(),
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);
		engine.add(makeTextMsg('dup1', '66666'));

		now = 1200;
		expect(engine.tryMergeDuplicate(makeTextMsg('dup2', '66666'))).toBe(true);
		expect(engine.count).toBe(1);

		now = 6500;
		const hit = engine.hitTest(500, 12);
		expect(hit).not.toBeNull();
		if (hit) {
			const xBefore = engine.getItemX(hit, now);
			engine.setItemPaused(hit, true);
			engine.setItemPaused(hit, true); // idempotent
			now = 8000;
			expect(engine.getItemX(hit, now)).toBe(xBefore);
			engine.setItemPaused(hit, false);
			expect(engine.getItemX(hit, now)).toBe(xBefore);
			now = 9000;
			expect(engine.getItemX(hit, now)).toBeLessThan(xBefore);
		}
	});

	it('places multi-line cards inside bounds when fromBottom is enabled and expands width on merge', () => {
		let now = 1000;
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.fromBottom = true;
		const canvas = makeMockCanvas();
		const engine = new CanvasDanmakuEngine(cfg, {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);

		expect(
			engine.add({
				id: 'sc-bottom',
				kind: 'paid_message',
				role: 'normal',
				authorId: 'UC_SC',
				authorName: 'Supporter',
				runs: [{ kind: 'text', text: 'Bottom card' }],
				plainText: 'Bottom card',
				badgeText: '¥100',
				headerBg: '#1565c0',
				bodyBg: '#1e88e5',
			}),
		).toBe(true);
		const hitCard = engine.hitTest(1000, 460);
		expect(hitCard).not.toBeNull();
		if (hitCard) {
			expect(hitCard.y).toBeGreaterThanOrEqual(0);
			expect(hitCard.y + hitCard.height).toBeLessThanOrEqual(500);
		}

		// Merging a duplicate should expand item width so " ×2" is not clipped
		engine.clear();
		engine.add(makeTextMsg('m-merge', 'hi'));
		const before = engine.hitTest(1000, 490);
		expect(before).not.toBeNull();
		const widthBefore = before?.width ?? 0;
		now = 1100;
		expect(engine.tryMergeDuplicate(makeTextMsg('m-merge-2', 'hi'))).toBe(true);
		expect(before?.width ?? 0).toBeGreaterThan(widthBefore);
	});

	it('migrates requestAnimationFrame loop to ownerDocument.defaultView on reattach()', () => {
		let now = 1000;
		const mainCancelled: number[] = [];
		const mainCallbacks = new Map<number, FrameRequestCallback>();
		let nextId = 1;
		const mainView = {
			requestAnimationFrame(cb: FrameRequestCallback) {
				const id = nextId++;
				mainCallbacks.set(id, cb);
				return id;
			},
			cancelAnimationFrame(id: number) {
				mainCancelled.push(id);
				mainCallbacks.delete(id);
			},
		};
		const pipCallbacks = new Map<number, FrameRequestCallback>();
		const pipView = {
			requestAnimationFrame(cb: FrameRequestCallback) {
				const id = nextId++;
				pipCallbacks.set(id, cb);
				return id;
			},
			cancelAnimationFrame(id: number) {
				pipCallbacks.delete(id);
			},
		};

		const canvas = makeMockCanvas();
		Object.defineProperty(canvas, 'ownerDocument', {
			value: { defaultView: mainView },
			writable: true,
			configurable: true,
		});

		const engine = new CanvasDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1280, 720, 1);
		engine.add(makeTextMsg('pip1', 'hello pip'));
		expect(mainCallbacks.size).toBe(1);
		expect(pipCallbacks.size).toBe(0);

		// Simulate moving canvas into Document PiP window
		Object.defineProperty(canvas, 'ownerDocument', {
			value: { defaultView: pipView },
			writable: true,
			configurable: true,
		});
		engine.reattach();
		expect(mainCancelled).toHaveLength(1);
		expect(mainCallbacks.size).toBe(0);
		expect(pipCallbacks.size).toBe(1);

		// Stepping PiP rAF uses engine clock (this.#now()), not PiP window's different timeOrigin
		now = 2500;
		const pipTick = [...pipCallbacks.values()][0];
		pipCallbacks.clear();
		pipTick?.(16);
		expect(engine.count).toBe(1);
		expect(pipCallbacks.size).toBe(1);
	});

	it('uses VSync-aligned rAF deltas to smooth out main-thread wakeup jitter', () => {
		let now = 1000;
		const pendingCbs: FrameRequestCallback[] = [];
		const mockView = {
			requestAnimationFrame(cb: FrameRequestCallback) {
				pendingCbs.push(cb);
				return pendingCbs.length;
			},
			cancelAnimationFrame() {
				pendingCbs.length = 0;
			},
		};
		const canvas = makeMockCanvas();
		Object.defineProperty(canvas, 'ownerDocument', {
			value: { defaultView: mockView },
			writable: true,
			configurable: true,
		});

		const engine = new CanvasDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);
		engine.add(makeTextMsg('vsync1', 'smooth'));

		const getLastDrawX = () => {
			const draws = canvas.calls.filter((c) => c.op === 'drawImage');
			return draws.at(-1)?.args[1] as number;
		};

		// Frame 1: anchor at rafTs=100, wallNow=1000
		canvas.calls.length = 0;
		pendingCbs.shift()?.(100);
		const x1 = getLastDrawX();

		// Frame 2: VSync +16ms, but main thread woke up +6ms late (wallNow=1022)
		now = 1022;
		canvas.calls.length = 0;
		pendingCbs.shift()?.(116);
		const x2 = getLastDrawX();

		// Frame 3: VSync +16ms, main thread woke up on time (wallNow=1032)
		now = 1032;
		canvas.calls.length = 0;
		pendingCbs.shift()?.(132);
		const x3 = getLastDrawX();

		const dx1 = x1 - x2;
		const dx2 = x2 - x3;
		// Without VSync alignment, dx1/dx2 would be 22ms vs 10ms (>2x difference);
		// with VSync alignment, both steps are ~16ms (within 5% of each other).
		expect(dx1).toBeGreaterThan(0);
		expect(Math.abs(dx1 - dx2) / dx1).toBeLessThan(0.05);
	});

	it('skips hidden documents and prunes expired items on reattach', () => {
		let now = 1000;
		const canvas = makeMockCanvas();
		const doc: { visibilityState: DocumentVisibilityState } = { visibilityState: 'hidden' };
		Object.defineProperty(canvas, 'ownerDocument', {
			value: doc,
			writable: true,
			configurable: true,
		});

		const engine = new CanvasDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);

		expect(engine.add(makeTextMsg('hidden1', 'should skip'))).toBe(false);
		expect(engine.count).toBe(0);

		doc.visibilityState = 'visible';
		expect(engine.add(makeTextMsg('vis1', 'active'))).toBe(true);
		expect(engine.count).toBe(1);

		now = 30000;
		engine.reattach();
		expect(engine.count).toBe(0);
	});

	it('advances or rewinds active items on seekBy and removes out-of-range items', () => {
		let now = 1000;
		const canvas = makeMockCanvas();
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;

		const engine = new CanvasDanmakuEngine(cfg, {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);

		// Add item A at t=1000, item B at t=7000
		engine.add(makeTextMsg('a', 'older item'));
		now = 7000;
		engine.add(makeTextMsg('b', 'newer item'));

		// At t=9000: A elapsed 8s, B elapsed 2s -> forward seek +3s drops A and keeps B
		now = 9000;
		engine.seekBy(3000);
		expect(engine.has('a')).toBe(false);
		expect(engine.has('b')).toBe(true);

		// Add item C at t=9000, advance to t=10000 -> backward seek -3s drops C and keeps B
		engine.add(makeTextMsg('c', 'just arrived'));
		now = 10000;
		engine.seekBy(-3000);
		expect(engine.has('c')).toBe(false);
		expect(engine.has('b')).toBe(true);

		// Large backward seek clears everything
		engine.seekBy(-20000);
		expect(engine.count).toBe(0);
	});

	it('places backfilled items at initialElapsedMs, rejects expired ones, and avoids lane overlap', () => {
		const now = 5000;
		const canvas = makeMockCanvas();
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;
		cfg.motion.layoutMode = 'dense';

		const engine = new CanvasDanmakuEngine(cfg, {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);

		expect(engine.add(makeTextMsg('expired', 'too old'), { initialElapsedMs: 10000 })).toBe(false);
		expect(engine.count).toBe(0);

		expect(engine.add(makeTextMsg('mid1', 'hello world'), { initialElapsedMs: 5000 })).toBe(true);
		expect(engine.add(makeTextMsg('mid2', 'hello again'), { initialElapsedMs: 5000 })).toBe(true);
		expect(engine.add(makeTextMsg('right1', 'fresh'), { initialElapsedMs: 500 })).toBe(true);

		const hitMid1 = engine.hitTest(460, 10);
		const hitMid2 = engine.hitTest(460, 45);
		const hitRight1 = engine.hitTest(950, 10);
		expect(hitMid1?.message.id).toBe('mid1');
		expect(hitMid2?.message.id).toBe('mid2');
		expect(hitRight1?.message.id).toBe('right1');
	});

	it('drops excess normal danmaku under overlap="drop" while exempting priority messages', () => {
		const now = 1000;
		const canvas = makeMockCanvas();
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;
		cfg.motion.maxLines = 2;
		cfg.motion.overlap = 'drop';

		const engine = new CanvasDanmakuEngine(cfg, {
			canvas,
			surfaceFactory: () => makeMockCanvas(),
			now: () => now,
		});
		engine.resize(1000, 500, 1);

		expect(engine.add(makeTextMsg('n1', 'first'))).toBe(true);
		expect(engine.add(makeTextMsg('n2', 'second'))).toBe(true);
		expect(engine.add(makeTextMsg('n3', 'dropped'))).toBe(false);
		expect(engine.count).toBe(2);

		expect(engine.add({ ...makeTextMsg('mod1', 'moderator'), role: 'moderator' })).toBe(true);
		expect(engine.add({ ...makeTextMsg('you1', 'self'), role: 'you' })).toBe(true);
		expect(engine.count).toBe(4);
	});

	it('disables shadowBlur before fillText, zeros surfaces on clear/destroy, and applies opacity via globalAlpha', () => {
		const now = 1000;
		const mainCanvas = makeMockCanvas();
		const createdSurfaces: Array<ReturnType<typeof makeMockCanvas> & { shadowAtFill?: number }> =
			[];
		const surfaceFactory = (w: number, h: number) => {
			const s = makeMockCanvas() as ReturnType<typeof makeMockCanvas> & { shadowAtFill?: number };
			s.width = w;
			s.height = h;
			const ctx = s.getContext('2d') as unknown as {
				shadowBlur: number;
				fillText: (...args: unknown[]) => void;
			};
			const origFill = ctx.fillText.bind(ctx);
			ctx.fillText = (...args: unknown[]) => {
				s.shadowAtFill = ctx.shadowBlur;
				origFill(...args);
			};
			createdSurfaces.push(s);
			return s;
		};

		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.appearance.opacity = 0.75;
		cfg.appearance.strokeWidth = 1;
		cfg.appearance.strokeBlur = 2;

		const engine = new CanvasDanmakuEngine(cfg, {
			canvas: mainCanvas,
			surfaceFactory,
			now: () => now,
		});
		engine.resize(1000, 500, 1);
		engine.updateConfig(cfg);
		expect(mainCanvas.style.opacity).toBe('');

		expect(engine.add(makeTextMsg('s1', 'shadow test'))).toBe(true);
		const itemSurface = createdSurfaces.at(-1);
		// Stroke cast the blur; fillText must run with shadowBlur === 0 to avoid double Gaussian blur.
		expect(itemSurface?.shadowAtFill).toBe(0);
		expect(itemSurface?.width).toBeGreaterThan(0);

		// Clear shrinks active item backing store to 0x0 immediately.
		engine.clear();
		expect(itemSurface?.width).toBe(0);
		expect(itemSurface?.height).toBe(0);

		// Destroy releases main canvas and measure surface backing stores.
		engine.destroy();
		expect(mainCanvas.width).toBe(0);
		expect(mainCanvas.height).toBe(0);
		expect(engine.add(makeTextMsg('after-destroy', 'ignored'))).toBe(false);
	});

	it('reports accurate white-box diagnostics for active items and cache sizes', () => {
		const now = 1000;
		const mainCanvas = makeMockCanvas();
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;

		const engine = new CanvasDanmakuEngine(cfg, {
			canvas: mainCanvas,
			surfaceFactory: (w, h) => {
				const s = makeMockCanvas();
				s.width = w;
				s.height = h;
				return s;
			},
			now: () => now,
		});
		engine.resize(1280, 720, 2);

		expect(engine.add(makeTextMsg('c1', 'alpha'))).toBe(true);
		expect(
			engine.add({
				...makeTextMsg('sc1', 'superchat'),
				kind: 'paid_sticker',
				stickerUrl: 'https://example.com/s.png',
				badgeText: '¥100',
			}),
		).toBe(true);
		const diag = engine.getDiagnostics();
		expect(diag.engine).toBe('canvas');
		expect(diag.activeCount).toBe(2);
		expect(diag.itemsByIdSize).toBe(2);
		expect(diag.expectedLaneSlots).toBeGreaterThan(diag.activeCount);
		expect(diag.laneItemsTotal).toBe(diag.expectedLaneSlots);
		expect(diag.imageCacheSize).toBe(0);
		expect(diag.imagePendingSize).toBe(0);
		expect(diag.dpr).toBe(2);

		engine.clear();
		const afterClear = engine.getDiagnostics();
		expect(afterClear.activeCount).toBe(0);
		expect(afterClear.itemsByIdSize).toBe(0);
		expect(afterClear.mergeIndexSize).toBe(0);
		expect(afterClear.laneItemsTotal).toBe(0);
		expect(afterClear.expectedLaneSlots).toBe(0);
	});
});
