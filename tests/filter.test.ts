import { describe, expect, it } from 'vitest';
import { MessageFilter } from '../src/core/filter';
import { DEFAULT_CONFIG } from '../src/types/config';
import type { DanmakuMessage } from '../src/types/danmaku';

function msg(text: string, authorId = 'UC_A'): DanmakuMessage {
	return {
		id: '1',
		kind: 'text',
		role: 'normal',
		authorId,
		authorName: 'A',
		runs: [{ kind: 'text', text }],
		plainText: text,
	};
}

describe('MessageFilter', () => {
	it('drops muted authors and hides/replaces muted words', () => {
		const f = new MessageFilter({
			...DEFAULT_CONFIG.filter,
			mutedMode: 'hide',
			mutedWords: ['spam'],
			mutedAuthors: ['UC_BANNED'],
		});
		expect(f.apply(msg('hello', 'UC_BANNED'))).toBeNull();
		expect(f.apply(msg('this is spam'))).toBeNull();
		expect(f.apply(msg('clean message'))?.plainText).toBe('clean message');

		f.updateConfig({
			...DEFAULT_CONFIG.filter,
			mutedMode: 'word',
			replacement: '[x]',
			mutedWords: ['bad'],
		});
		expect(f.apply(msg('very bad word'))?.plainText).toBe('very [x] word');
	});
});
