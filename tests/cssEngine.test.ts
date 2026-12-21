import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CssDanmakuEngine } from '../src/core/cssEngine';
import { DEFAULT_CONFIG } from '../src/types/config';
import type { DanmakuMessage } from '../src/types/danmaku';

interface MockAnimation {
	paused: boolean;
	cancelled: boolean;
	playState: AnimationPlayState;
	timeline: unknown;
	onfinish: (() => void) | null;
	oncancel?: (() => void) | null;
	keyframes: Keyframe[];
	options: KeyframeAnimationOptions;
	pause(): void;
	play(): void;
	cancel(): void;
}

interface MockElement {
	tagName: string;
	id: string;
	className: string;
	textContent: string;
	style: Record<string, string>;
	children: Array<MockElement | string>;
	removed: boolean;
	ownerDocument?: {
		timeline?: unknown;
		visibilityState?: DocumentVisibilityState;
		defaultView?: unknown;
		createElement: (tag: string) => MockElement;
		createTextNode: (text: string) => string;
	};
	lastAnimation: MockAnimation | null;
	append(...nodes: Array<MockElement | string>): void;
	remove(): void;
	animate(keyframes: Keyframe[], options: KeyframeAnimationOptions): MockAnimation;
}

function createMockElement(tagName: string): MockElement {
	const el: MockElement = {
		tagName,
		id: '',
		className: '',
		textContent: '',
		style: {},
		children: [],
		removed: false,
		lastAnimation: null,
		append(...nodes) {
			this.children.push(...nodes);
		},
		remove() {
			this.removed = true;
		},
		animate(keyframes, options) {
			const anim: MockAnimation = {
				paused: false,
				cancelled: false,
				playState: 'running',
				timeline: this.ownerDocument?.timeline ?? null,
				onfinish: null,
				keyframes,
				options,
				pause() {
					this.paused = true;
					this.playState = 'paused';
				},
				play() {
					this.paused = false;
					this.playState = 'running';
				},
				cancel() {
					this.cancelled = true;
					this.playState = 'idle';
				},
			};
			this.lastAnimation = anim;
			return anim;
		},
	};
	return el;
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

describe('CssDanmakuEngine', () => {
	const origDocument = globalThis.document;

	beforeEach(() => {
		(globalThis as unknown as { document: unknown }).document = {
			createElement: (tag: string) => createMockElement(tag),
			createTextNode: (text: string) => text,
		};
	});

	afterEach(() => {
		(globalThis as unknown as { document: unknown }).document = origDocument;
	});

	it('creates WAAPI translate3d animations, merges duplicates, and pauses/resumes cleanly', () => {
		let now = 1000;
		const container = createMockElement('div');
		const engine = new CssDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);

		expect(engine.add(makeTextMsg('c1', 'hello css'))).toBe(true);
		expect(engine.count).toBe(1);
		expect(container.children).toHaveLength(1);

		const firstEl = container.children[0] as MockElement;
		expect(firstEl.lastAnimation).not.toBeNull();
		expect(firstEl.lastAnimation?.keyframes[0]).toEqual({
			transform: expect.stringContaining('translate3d(1000px,'),
		});

		now = 1200;
		expect(engine.tryMergeDuplicate(makeTextMsg('c2', 'hello css'))).toBe(true);
		expect(engine.count).toBe(1);

		// Hit test & pause/resume single item (midpoint of default 11s duration)
		now = 6500;
		const hit = engine.hitTest(500, 12);
		expect(hit).not.toBeNull();
		if (hit) {
			const xBefore = engine.getItemX(hit, now);
			engine.setItemPaused(hit, true);
			expect(firstEl.lastAnimation?.paused).toBe(true);
			now = 8000;
			expect(engine.getItemX(hit, now)).toBe(xBefore);

			engine.setItemPaused(hit, false);
			expect(firstEl.lastAnimation?.paused).toBe(false);
			now = 9000;
			expect(engine.getItemX(hit, now)).toBeLessThan(xBefore);
		}

		// Finish callback removes element cleanly
		firstEl.lastAnimation?.onfinish?.();
		expect(engine.count).toBe(0);
		expect(firstEl.removed).toBe(true);
	});

	it('resyncs active animations after stage resize', () => {
		let now = 1000;
		const container = createMockElement('div');
		const engine = new CssDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);
		engine.add(makeTextMsg('r1', 'resize test'));
		const el = container.children[0] as MockElement;
		const animBefore = el.lastAnimation;

		now = 3000;
		engine.resize(1920, 1080);
		expect(el.lastAnimation).not.toBe(animBefore);
		expect(animBefore?.cancelled).toBe(true);
	});

	it('reattaches animations when moving across document timelines (PiP open/restore)', () => {
		let now = 1000;
		const mainTimeline = { id: 'main' };
		const pipTimeline = { id: 'pip' };
		const container = createMockElement('div');
		const mainDoc = {
			timeline: mainTimeline,
			createElement: (tag: string) => {
				const child = createMockElement(tag);
				child.ownerDocument = mainDoc;
				return child;
			},
			createTextNode: (text: string) => text,
		};
		container.ownerDocument = mainDoc;

		const engine = new CssDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);
		engine.add(makeTextMsg('p1', 'pip test'));
		const el = container.children[0] as MockElement;
		const animInMain = el.lastAnimation;
		expect(animInMain?.timeline).toBe(mainTimeline);

		// Simulate moving into PiP document
		el.ownerDocument = { ...mainDoc, timeline: pipTimeline };
		now = 2500;
		engine.reattach();
		expect(animInMain?.cancelled).toBe(true);
		expect(el.lastAnimation).not.toBe(animInMain);
		expect(el.lastAnimation?.timeline).toBe(pipTimeline);

		// Simulate restoring back to main document
		const animInPip = el.lastAnimation;
		el.ownerDocument = mainDoc;
		now = 4000;
		engine.reattach();
		expect(animInPip?.cancelled).toBe(true);
		expect(el.lastAnimation?.timeline).toBe(mainTimeline);
	});

	it('applies opacity per-item instead of on the container and batches mounts in rAF', () => {
		let now = 1000;
		const rafQueue: FrameRequestCallback[] = [];
		const cancelled: number[] = [];
		let nextId = 1;
		const mockView = {
			requestAnimationFrame(cb: FrameRequestCallback) {
				rafQueue.push(cb);
				return nextId++;
			},
			cancelAnimationFrame(id: number) {
				cancelled.push(id);
			},
		};
		const container = createMockElement('div');
		const doc = {
			defaultView: mockView,
			createElement: (tag: string) => {
				const child = createMockElement(tag);
				child.ownerDocument = doc;
				return child;
			},
			createTextNode: (text: string) => text,
		};
		container.ownerDocument = doc;

		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.appearance.opacity = 0.8;
		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);
		engine.updateConfig(cfg);
		expect(container.style.opacity).toBe('');

		// Two items added in the same frame share one rAF mount flush
		expect(engine.add(makeTextMsg('b1', 'batch one'))).toBe(true);
		expect(engine.add(makeTextMsg('b2', 'batch two'))).toBe(true);
		expect(rafQueue).toHaveLength(1);
		expect(container.children).toHaveLength(0);

		now = 1016;
		rafQueue.shift()?.(16);
		expect(container.children).toHaveLength(2);
		const firstEl = container.children[0] as MockElement;
		expect(firstEl.style.opacity).toBe('0.8');
		expect(firstEl.lastAnimation).not.toBeNull();

		// Updating config opacity updates active items while keeping container opaque
		const nextCfg = structuredClone(cfg);
		nextCfg.appearance.opacity = 0.6;
		engine.updateConfig(nextCfg);
		expect(container.style.opacity).toBe('');
		expect(firstEl.style.opacity).toBe('0.6');

		// Clearing cancels any pending mount rAF
		expect(engine.add(makeTextMsg('b3', 'batch three'))).toBe(true);
		expect(rafQueue).toHaveLength(1);
		engine.clear();
		expect(cancelled).toHaveLength(1);
		expect(engine.count).toBe(0);
	});

	it('reuses finished DOM elements from the pool and uses soft text-shadow for subtle strokes', () => {
		const now = 1000;
		const container = createMockElement('div');
		const doc = {
			createElement: (tag: string) => {
				const child = createMockElement(tag);
				child.ownerDocument = doc;
				return child;
			},
			createTextNode: (text: string) => text,
		};
		container.ownerDocument = doc;

		const cfg = structuredClone(DEFAULT_CONFIG);
		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);

		// Default strokeWidth=1 uses soft 4-way text-shadow via stage CSS custom properties
		// without setting redundant per-item inline stroke/font styles.
		expect(engine.add(makeTextMsg('pool1', 'first'))).toBe(true);
		const firstEl = container.children[0] as MockElement;
		expect(firstEl.className).toContain('dm-r-normal');
		expect(firstEl.style.webkitTextStroke).toBeUndefined();
		expect(container.style['--dm-text-stroke']).toBe('0');
		expect(container.style['--dm-text-shadow']).toContain('1px 0 1px #000000');

		// Finish first item so its element returns to the pool
		firstEl.lastAnimation?.onfinish?.();
		expect(engine.count).toBe(0);

		// Adding another item reuses the pooled element
		expect(engine.add(makeTextMsg('pool2', 'second'))).toBe(true);
		const secondEl = container.children[1] as MockElement;
		expect(secondEl).toBe(firstEl);

		// Thicker stroke (> 1px) falls back to -webkit-text-stroke via stage CSS variable
		const thickCfg = structuredClone(cfg);
		thickCfg.appearance.strokeWidth = 2;
		thickCfg.appearance.strokeBlur = 0;
		engine.updateConfig(thickCfg);
		expect(engine.add(makeTextMsg('thick1', 'thick outline'))).toBe(true);
		expect(container.style['--dm-text-stroke']).toBe('4px #000000');
		expect(container.style['--dm-text-shadow']).toBe('none');
		engine.destroy();
		expect(engine.count).toBe(0);
	});

	it('adaptively scales font size and duration for mini PiP vs reference vs fullscreen', () => {
		const now = 1000;
		const container = createMockElement('div');
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.appearance.fontSize = 28;
		cfg.motion.durationSec = 11;
		cfg.motion.adaptiveScale = true;

		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});

		// Mini PiP (480x270): smaller font and shorter duration
		engine.resize(480, 270);
		engine.add(makeTextMsg('s-pip', 'pip'));
		const pipEl = container.children[0] as MockElement;
		const pipFont = Number.parseInt(container.style['--dm-font-size'] ?? '0', 10);
		const pipDuration = Number(pipEl.lastAnimation?.options.duration ?? 0);
		expect(pipFont).toBeLessThan(28);
		expect(pipFont).toBeGreaterThanOrEqual(15);
		expect(pipDuration).toBeLessThan(11000);
		expect(pipDuration).toBeGreaterThanOrEqual(6600);

		// Reference 720p (1280x720): exact 1.0x
		engine.clear();
		container.children.length = 0;
		engine.resize(1280, 720);
		engine.add(makeTextMsg('s-ref', 'ref'));
		const refEl = container.children[0] as MockElement;
		expect(container.style['--dm-font-size']).toBe('28px');
		expect(refEl.lastAnimation?.options.duration).toBe(11000);

		// Fullscreen 1080p (1920x1080): larger font and slightly longer duration
		engine.clear();
		container.children.length = 0;
		engine.resize(1920, 1080);
		engine.add(makeTextMsg('s-fs', 'fullscreen'));
		const fsEl = container.children[0] as MockElement;
		const fsFont = Number.parseInt(container.style['--dm-font-size'] ?? '0', 10);
		const fsDuration = Number(fsEl.lastAnimation?.options.duration ?? 0);
		expect(fsFont).toBeGreaterThan(28);
		expect(fsDuration).toBeGreaterThan(11000);

		// Disabled: uses exact configured values even at mini PiP size
		const offCfg = structuredClone(cfg);
		offCfg.motion.adaptiveScale = false;
		engine.updateConfig(offCfg);
		engine.clear();
		container.children.length = 0;
		engine.resize(480, 270);
		engine.add(makeTextMsg('s-off', 'fixed'));
		const offEl = container.children[0] as MockElement;
		expect(container.style['--dm-font-size']).toBe('28px');
		expect(offEl.lastAnimation?.options.duration).toBe(11000);
	});

	it('skips hidden documents, prunes expired/finished items on reattach, and drops foreign PiP pool elements', () => {
		let now = 1000;
		const mainTimeline = { id: 'main' };
		const pipTimeline = { id: 'pip' };
		const rafQueue: FrameRequestCallback[] = [];
		const mockView = {
			requestAnimationFrame(cb: FrameRequestCallback) {
				rafQueue.push(cb);
				return rafQueue.length;
			},
			cancelAnimationFrame() {},
		};
		const container = createMockElement('div');
		const mainDoc: NonNullable<MockElement['ownerDocument']> = {
			timeline: mainTimeline,
			visibilityState: 'hidden',
			defaultView: mockView,
			createElement: (tag: string) => {
				const child = createMockElement(tag);
				child.ownerDocument = mainDoc;
				return child;
			},
			createTextNode: (text: string) => text,
		};
		const pipDoc: NonNullable<MockElement['ownerDocument']> = {
			timeline: pipTimeline,
			visibilityState: 'visible',
			defaultView: mockView,
			createElement: (tag: string) => {
				const child = createMockElement(tag);
				child.ownerDocument = pipDoc;
				return child;
			},
			createTextNode: (text: string) => text,
		};
		container.ownerDocument = mainDoc;

		const engine = new CssDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);

		// Hidden document must not enqueue items or schedule rAF
		expect(engine.add(makeTextMsg('h1', 'hidden'))).toBe(false);
		expect(engine.count).toBe(0);
		expect(rafQueue).toHaveLength(0);

		// Visible PiP document accepts two items; finish one so its pipDoc element sits in the pool
		container.ownerDocument = pipDoc;
		expect(engine.add(makeTextMsg('pip1', 'in pip'))).toBe(true);
		expect(engine.add(makeTextMsg('pip2', 'expiring'))).toBe(true);
		rafQueue.shift()?.(16);
		const pipEl = container.children[0] as MockElement;
		const pipEl2 = container.children[1] as MockElement;
		pipEl.lastAnimation?.onfinish?.();
		expect(engine.count).toBe(1);

		// Return to visible mainDoc with a stale finished animation on same timeline
		mainDoc.visibilityState = 'visible';
		container.ownerDocument = mainDoc;
		pipEl2.ownerDocument = mainDoc;
		if (pipEl2.lastAnimation) {
			pipEl2.lastAnimation.timeline = mainTimeline;
			pipEl2.lastAnimation.playState = 'finished';
		}
		now = 25000;
		engine.reattach();
		expect(engine.count).toBe(0);
		expect(pipEl2.removed).toBe(true);

		// Next item in mainDoc must not reuse the foreign pipDoc element that was sitting in the pool
		expect(engine.add(makeTextMsg('main1', 'back in main'))).toBe(true);
		rafQueue.shift()?.(48);
		const mainEl = container.children[2] as MockElement;
		expect(mainEl.ownerDocument).toBe(mainDoc);
		expect(mainEl).not.toBe(pipEl);
		engine.clear();
	});

	it('does not mount expired pending items when rAF wakes up late', () => {
		let now = 1000;
		const rafQueue: FrameRequestCallback[] = [];
		const mockView = {
			requestAnimationFrame(cb: FrameRequestCallback) {
				rafQueue.push(cb);
				return rafQueue.length;
			},
			cancelAnimationFrame() {},
		};
		const container = createMockElement('div');
		const doc: NonNullable<MockElement['ownerDocument']> = {
			visibilityState: 'visible',
			defaultView: mockView,
			createElement: (tag: string) => {
				const child = createMockElement(tag);
				child.ownerDocument = doc;
				return child;
			},
			createTextNode: (text: string) => text,
		};
		container.ownerDocument = doc;

		const engine = new CssDanmakuEngine(structuredClone(DEFAULT_CONFIG), {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);
		expect(engine.add(makeTextMsg('stale1', 'old message'))).toBe(true);
		expect(container.children).toHaveLength(0);

		// rAF wakes up 30 seconds later — item is already expired and must be dropped, not mounted
		now = 31000;
		rafQueue.shift()?.(30000);
		expect(engine.count).toBe(0);
		expect(container.children).toHaveLength(0);
	});

	it('advances or rewinds active items on seekBy and removes out-of-range items', () => {
		let now = 1000;
		const container = createMockElement('div');
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;

		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);

		// Add item A at t=1000, item B at t=7000
		engine.add(makeTextMsg('a', 'older item'));
		const elA = container.children[0] as MockElement;
		now = 7000;
		engine.add(makeTextMsg('b', 'newer item'));
		const elB = container.children[1] as MockElement;

		// At t=9000: A has elapsed 8s (2s left), B has elapsed 2s (8s left)
		now = 9000;
		// Forward seek +3s: A expires (11s >= 10s), B advances to 5s elapsed (5s left)
		engine.seekBy(3000);
		expect(engine.has('a')).toBe(false);
		expect(elA.removed).toBe(true);
		expect(engine.has('b')).toBe(true);
		expect(elB.lastAnimation?.options.duration).toBe(5000);

		// Add item C at t=9000 (elapsed 0s), then advance to t=10000 (B elapsed 6s, C elapsed 1s)
		engine.add(makeTextMsg('c', 'just arrived'));
		now = 10000;
		// Backward seek -3s: C wasn't born yet (-2s < 0) -> removed; B rewinds to 3s elapsed (7s left)
		engine.seekBy(-3000);
		expect(engine.has('c')).toBe(false);
		expect(engine.has('b')).toBe(true);
		expect(elB.lastAnimation?.options.duration).toBe(7000);

		// Large forward seek clears remaining items
		engine.seekBy(20000);
		expect(engine.count).toBe(0);
	});

	it('places backfilled items at initialElapsedMs, rejects expired ones, and avoids lane overlap', () => {
		const now = 5000;
		const container = createMockElement('div');
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;
		cfg.motion.layoutMode = 'dense';

		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);

		// Expired backfill item (>= duration) is discarded immediately
		expect(engine.add(makeTextMsg('expired', 'too old'), { initialElapsedMs: 10000 })).toBe(false);
		expect(engine.count).toBe(0);

		// Two items with identical initialElapsedMs collide horizontally -> placed on different lanes
		expect(engine.add(makeTextMsg('mid1', 'hello world'), { initialElapsedMs: 5000 })).toBe(true);
		expect(engine.add(makeTextMsg('mid2', 'hello again'), { initialElapsedMs: 5000 })).toBe(true);
		// An item much farther right (elapsed 500ms) can safely reuse lane 0 behind mid1
		expect(engine.add(makeTextMsg('right1', 'fresh'), { initialElapsedMs: 500 })).toBe(true);

		const el1 = container.children[0] as MockElement;
		const el2 = container.children[1] as MockElement;
		const el3 = container.children[2] as MockElement;

		expect(el1.lastAnimation?.options.duration).toBe(5000);
		expect(el2.lastAnimation?.options.duration).toBe(5000);
		expect(el3.lastAnimation?.options.duration).toBe(9500);

		const parseY = (el: MockElement) => {
			const tf = String(el.lastAnimation?.keyframes[0]?.transform ?? '');
			const m = /translate3d\([^,]+,\s*(-?\d+)px/.exec(tf);
			return m ? Number(m[1]) : -1;
		};
		expect(parseY(el1)).toBe(0);
		expect(parseY(el2)).toBeGreaterThan(0);
		expect(parseY(el3)).toBe(0);
	});

	it('drops excess normal danmaku under overlap="drop" while exempting priority messages', () => {
		const now = 1000;
		const container = createMockElement('div');
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;
		cfg.motion.maxLines = 2;
		cfg.motion.overlap = 'drop';

		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1000, 500);

		// Fill both available lanes
		expect(engine.add(makeTextMsg('n1', 'first'))).toBe(true);
		expect(engine.add(makeTextMsg('n2', 'second'))).toBe(true);
		// Third normal message is dropped cleanly without creating a DOM element
		expect(engine.add(makeTextMsg('n3', 'dropped'))).toBe(false);
		expect(engine.count).toBe(2);
		expect(container.children).toHaveLength(2);

		// Priority messages (owner & SuperChat) are exempt and fall back to fade
		expect(engine.add({ ...makeTextMsg('owner1', 'host'), role: 'owner' })).toBe(true);
		expect(
			engine.add({
				...makeTextMsg('sc1', 'superchat'),
				kind: 'paid_message',
				badgeText: '¥100',
			}),
		).toBe(true);
		expect(engine.count).toBe(4);
	});

	it('reports accurate white-box diagnostics before and after clearing', () => {
		const now = 1000;
		const mockDoc: NonNullable<MockElement['ownerDocument']> = {
			createElement: (tag: string) => {
				const el = createMockElement(tag);
				el.ownerDocument = mockDoc;
				return el;
			},
			createTextNode: (text: string) => text,
		};
		const container = createMockElement('div');
		container.ownerDocument = mockDoc;
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.motion.durationSec = 10;
		cfg.motion.adaptiveScale = false;

		const engine = new CssDanmakuEngine(cfg, {
			container: container as unknown as HTMLDivElement,
			now: () => now,
		});
		engine.resize(1280, 720);

		expect(engine.add(makeTextMsg('d1', 'hello'))).toBe(true);
		expect(engine.add(makeTextMsg('d2', 'world'))).toBe(true);
		expect(
			engine.add({
				...makeTextMsg('sc1', 'superchat'),
				kind: 'paid_sticker',
				stickerUrl: 'https://example.com/s.png',
				badgeText: '¥100',
			}),
		).toBe(true);

		const diag = engine.getDiagnostics();
		expect(diag.engine).toBe('css');
		expect(diag.activeCount).toBe(3);
		expect(diag.itemsByIdSize).toBe(3);
		expect(diag.expectedLaneSlots).toBeGreaterThan(diag.activeCount);
		expect(diag.laneItemsTotal).toBe(diag.expectedLaneSlots);
		expect(diag.stageChildCount).toBe(3);
		expect(diag.pendingMountSize).toBe(0);
		expect(diag.width).toBe(1280);
		expect(diag.height).toBe(720);
		expect(diag.paused).toBe(false);

		expect(engine.deleteById('d1')).toBe(true);
		const afterDelete = engine.getDiagnostics();
		expect(afterDelete.activeCount).toBe(2);
		expect(afterDelete.itemsByIdSize).toBe(2);
		expect(afterDelete.laneItemsTotal).toBe(afterDelete.expectedLaneSlots);
		expect(afterDelete.elPoolSize).toBe(1);

		engine.clear();
		const afterClear = engine.getDiagnostics();
		expect(afterClear.activeCount).toBe(0);
		expect(afterClear.itemsByIdSize).toBe(0);
		expect(afterClear.mergeIndexSize).toBe(0);
		expect(afterClear.laneItemsTotal).toBe(0);
		expect(afterClear.expectedLaneSlots).toBe(0);
		expect(afterClear.elPoolSize).toBe(0);
		expect(container.children.every((c) => typeof c !== 'string' && c.removed)).toBe(true);
	});
});
