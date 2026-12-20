import { describe, expect, it } from 'vitest';
import { deepMerge } from '../src/core/configStore';
import { DEFAULT_CONFIG } from '../src/types/config';

describe('configStore deepMerge', () => {
	it('merges valid partial patches and ignores invalid/corrupted field types', () => {
		const merged = deepMerge(DEFAULT_CONFIG, {
			appearance: {
				fontSize: 32,
				opacity: Number.NaN,
				strokeColor: 12345,
			},
			filter: {
				mutedWords: ['foo', 'bar'],
				mutedAuthors: 'not-an-array',
			},
			unknownSection: { x: 1 },
		});

		expect(merged.appearance.fontSize).toBe(32);
		expect(merged.appearance.opacity).toBe(DEFAULT_CONFIG.appearance.opacity);
		expect(merged.appearance.strokeColor).toBe(DEFAULT_CONFIG.appearance.strokeColor);
		expect(merged.filter.mutedWords).toEqual(['foo', 'bar']);
		expect(merged.filter.mutedAuthors).toEqual([]);
		expect('unknownSection' in merged).toBe(false);
	});

	it('ignores prototype-chain keys during deepMerge', () => {
		const payload = JSON.parse(
			'{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"appearance":{"fontSize":30}}',
		) as unknown;
		const merged = deepMerge(DEFAULT_CONFIG, payload);
		expect(merged.appearance.fontSize).toBe(30);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});
