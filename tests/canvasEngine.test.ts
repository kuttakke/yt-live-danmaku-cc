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

		now = 5000;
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
});
