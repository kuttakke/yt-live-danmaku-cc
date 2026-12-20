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

	it('preserves unmuted emojis in plainText and skips empty-matching regexes', () => {
		const f = new MessageFilter({
			...DEFAULT_CONFIG.filter,
			mutedMode: 'word',
			replacement: '***',
			useRegexp: true,
			mutedWords: ['.*', 'bad'],
		});
		const emojiMsg: DanmakuMessage = {
			id: '2',
			kind: 'text',
			role: 'normal',
			authorId: 'UC_A',
			authorName: 'A',
			runs: [
				{ kind: 'text', text: 'very bad ' },
				{ kind: 'emoji', src: 'https://example.com/e.png', alt: 'smile', shortcut: ':smile:' },
			],
			plainText: 'very bad :smile:',
		};
		const out = f.apply(emojiMsg);
		expect(out).not.toBeNull();
		expect(out?.plainText).toBe('very *** :smile:');
	});

	it('returns original message reference untouched on non-matching input and matches longest plain phrases first', () => {
		const f = new MessageFilter({
			...DEFAULT_CONFIG.filter,
			mutedMode: 'word',
			replacement: '[X]',
			useRegexp: false,
			mutedWords: ['foo', 'foobar'],
		});
		const clean = msg('completely normal chat');
		expect(f.apply(clean)).toBe(clean);

		const hit = f.apply(msg('watch foobar and foo'));
		expect(hit?.plainText).toBe('watch [X] and [X]');
	});
});
