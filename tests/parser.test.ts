import { describe, expect, it } from 'vitest';
import { parseChatItem } from '../src/core/parser';
import { DEFAULT_CONFIG } from '../src/types/config';

describe('parseChatItem', () => {
	it('parses text messages with roles, emojis, and visibility filters', () => {
		const item = {
			liveChatTextMessageRenderer: {
				id: 'msg-1',
				authorExternalChannelId: 'UC_MOD',
				authorName: { simpleText: 'ModUser' },
				authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' } } }],
				message: {
					runs: [
						{ text: 'Hello ' },
						{
							emoji: {
								emojiId: 'emoji-1',
								shortcuts: [':wave:'],
								image: {
									thumbnails: [{ url: 'https://example.com/wave.png' }],
									accessibility: { accessibilityData: { label: 'waving hand' } },
								},
							},
						},
					],
				},
			},
		};

		const parsed = parseChatItem(item, DEFAULT_CONFIG.visibility);
		expect(parsed).not.toBeNull();
		expect(parsed?.role).toBe('moderator');
		expect(parsed?.runs).toHaveLength(2);
		expect(parsed?.runs[1]).toMatchObject({ kind: 'emoji', shortcut: ':wave:' });

		const hidden = parseChatItem(item, { ...DEFAULT_CONFIG.visibility, moderator: false });
		expect(hidden).toBeNull();
	});

	it('parses SuperChat and converts ARGB colors to hex', () => {
		const sc = parseChatItem(
			{
				liveChatPaidMessageRenderer: {
					id: 'sc-1',
					authorExternalChannelId: 'UC_SC',
					authorName: { simpleText: 'Supporter' },
					purchaseAmountText: { simpleText: '$10.00' },
					headerBackgroundColor: 0xff1565c0,
					bodyBackgroundColor: 0xff1e88e5,
					message: { simpleText: 'Keep going!' },
				},
			},
			DEFAULT_CONFIG.visibility,
		);
		expect(sc).toMatchObject({
			kind: 'paid_message',
			badgeText: '$10.00',
			headerBg: '#1565c0',
			bodyBg: '#1e88e5',
			plainText: 'Keep going!',
		});
	});
});
