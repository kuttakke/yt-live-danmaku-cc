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

		// Hit test & pause/resume single item
		now = 5000;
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
});
