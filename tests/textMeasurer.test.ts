import { describe, expect, it } from 'vitest';
import { type MeasureTextContext, TextMeasurer } from '../src/core/engineCommon';

function createSpyContext(
	widthFn: (text: string) => number = (t) => t.length * 14,
): MeasureTextContext & { calls: string[]; uniqueSamples: Set<string> } {
	const calls: string[] = [];
	const uniqueSamples = new Set<string>();
	return {
		font: '',
		calls,
		uniqueSamples,
		measureText(text: string) {
			calls.push(text);
			uniqueSamples.add(text);
			return { width: widthFn(text) };
		},
	};
}

describe('TextMeasurer', () => {
	it('bounds unique measureText samples across thousands of unique CJK/EN/JP/KR/emoji messages', () => {
		const measurer = new TextMeasurer();
		const ctx = createSpyContext((sample) => {
			if (sample === '中' || sample === 'あ' || sample === 'ア' || sample === '가') return 28;
			if (sample === '。' || sample === 'Ａ') return 28;
			if (sample === '😀') return 32;
			return sample.length * 14;
		});

		for (let i = 0; i < 3000; i++) {
			const samples = [
				`草草草太强了这个操作第${i}次！`,
				`すごい！！コメント${i}回目です`,
				`대박이네요 진짜 ${i}번 봤어요`,
				`Let's goooo nice play #${i}! 🔥😂`,
				`Привет всем стрим огонь ${i}`,
			];
			for (const text of samples) {
				const w = measurer.measureRun(ctx, 600, 28, 'sans-serif', { kind: 'text', text });
				expect(w).toBeGreaterThan(0);
			}
		}

		// 15,000 unique sentences should touch only a tiny finite glyph set in Chromium's measureText.
		expect(ctx.uniqueSamples.size).toBeLessThan(120);
		expect(ctx.calls.length).toBe(ctx.uniqueSamples.size);
	});

	it('measures compound emojis (flags, skin tones, ZWJ) as a single glyph width', () => {
		const measurer = new TextMeasurer();
		const ctx = createSpyContext((sample) => (sample === '😀' ? 30 : 12));

		const wFlag = measurer.measureRun(ctx, 600, 28, 'sans-serif', { kind: 'text', text: '🇯🇵' });
		const wSkin = measurer.measureRun(ctx, 600, 28, 'sans-serif', { kind: 'text', text: '👍🏽' });
		const wFamily = measurer.measureRun(ctx, 600, 28, 'sans-serif', {
			kind: 'text',
			text: '👨‍👩‍👧‍👦',
		});

		expect(wFlag).toBe(30);
		expect(wSkin).toBe(30);
		expect(wFamily).toBe(30);
		expect([...ctx.uniqueSamples]).toEqual(['😀']);
	});

	it('falls back to exact measureText for complex shaping scripts and caches results', () => {
		const measurer = new TextMeasurer();
		const ctx = createSpyContext((sample) => sample.length * 10);

		const w1 = measurer.measureRun(ctx, 600, 28, 'sans-serif', {
			kind: 'text',
			text: 'مرحبا بالعالم',
		});
		const w2 = measurer.measureRun(ctx, 600, 28, 'sans-serif', {
			kind: 'text',
			text: 'مرحبا بالعالم',
		});
		expect(w1).toBe(130);
		expect(w2).toBe(130);
		expect(ctx.calls).toEqual(['مرحبا بالعالم']);
	});

	it('resets cached tables on clear() and when switching contexts', () => {
		const measurer = new TextMeasurer();
		const ctxA = createSpyContext(() => 10);
		const ctxB = createSpyContext(() => 20);

		expect(measurer.measureRun(ctxA, 600, 28, 'sans-serif', { kind: 'text', text: 'abc' })).toBe(
			30,
		);
		expect(measurer.measureRun(ctxB, 600, 28, 'sans-serif', { kind: 'text', text: 'abc' })).toBe(
			60,
		);

		measurer.clear();
		expect(measurer.cacheSize).toBe(0);
		expect(measurer.measureRun(ctxA, 600, 28, 'sans-serif', { kind: 'text', text: 'a' })).toBe(10);
	});
});
