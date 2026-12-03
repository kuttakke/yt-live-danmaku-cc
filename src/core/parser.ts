import type { VisibilityConfig } from '../types/config';
import type { AuthorRole, DanmakuMessage, MessageRun } from '../types/danmaku';
import type { YtAnyChatItem, YtAuthorBadge, YtMessageText } from '../types/youtube';

function argbToHex(color?: number): string | undefined {
	if (typeof color !== 'number') return undefined;
	const r = (color >>> 16) & 0xff;
	const g = (color >>> 8) & 0xff;
	const b = color & 0xff;
	return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function extractPlainText(msg?: YtMessageText): string {
	if (!msg) return '';
	if (msg.simpleText) return msg.simpleText;
	if (!msg.runs) return '';
	return msg.runs.map((r) => r.text ?? r.emoji?.shortcuts?.[0] ?? r.emoji?.emojiId ?? '').join('');
}

function parseRuns(
	msg: YtMessageText | undefined,
	emojiMode: VisibilityConfig['emojiMode'],
): MessageRun[] {
	if (!msg) return [];
	if (msg.simpleText) {
		return [{ kind: 'text', text: msg.simpleText }];
	}
	if (!msg.runs) return [];
	const runs: MessageRun[] = [];
	for (const r of msg.runs) {
		if (r.text !== undefined) {
			runs.push({ kind: 'text', text: r.text, bold: r.bold, italic: r.italics });
		} else if (r.emoji) {
			if (emojiMode === 'none') continue;
			const label = r.emoji.image?.accessibility?.accessibilityData?.label ?? r.emoji.emojiId;
			const shortcut = r.emoji.shortcuts?.[0] ?? r.emoji.emojiId;
			if (emojiMode === 'label') {
				runs.push({ kind: 'text', text: label });
			} else if (emojiMode === 'shortcut') {
				runs.push({ kind: 'text', text: shortcut });
			} else {
				const thumb = r.emoji.image?.thumbnails?.at(-1);
				if (thumb?.url) {
					runs.push({ kind: 'emoji', src: thumb.url, alt: label, shortcut });
				} else {
					runs.push({ kind: 'text', text: r.emoji.emojiId });
				}
			}
		}
	}
	return runs;
}

function resolveAuthorRole(
	badges: YtAuthorBadge[] | undefined,
	authorId: string,
	viewerId?: string | null,
): AuthorRole {
	if (viewerId && authorId && authorId === viewerId) return 'you';
	const types = (badges ?? []).map((b) => {
		const r = b.liveChatAuthorBadgeRenderer;
		if (!r) return '';
		return r.customThumbnail ? 'member' : (r.icon?.iconType?.toLowerCase() ?? '');
	});
	if (types.includes('owner')) return 'owner';
	if (types.includes('moderator')) return 'moderator';
	if (types.includes('verified')) return 'verified';
	if (types.includes('member')) return 'member';
	return 'normal';
}

export function parseChatItem(
	item: YtAnyChatItem,
	visibility: VisibilityConfig,
	viewerChannelId?: string | null,
): DanmakuMessage | null {
	if (item.liveChatTextMessageRenderer) {
		const r = item.liveChatTextMessageRenderer;
		const authorId = r.authorExternalChannelId ?? '';
		const role = resolveAuthorRole(r.authorBadges, authorId, viewerChannelId);
		if (role !== 'you' && !visibility[role]) return null;
		const runs = parseRuns(r.message, visibility.emojiMode);
		if (runs.length === 0) return null;
		return {
			id: r.id,
			kind: 'text',
			role,
			authorId,
			authorName: extractPlainText(r.authorName),
			authorAvatar: r.authorPhoto?.thumbnails?.[0]?.url,
			runs,
			plainText: extractPlainText(r.message),
		};
	}

	if (item.liveChatPaidMessageRenderer) {
		if (!visibility.paidMessage) return null;
		const r = item.liveChatPaidMessageRenderer;
		const authorId = r.authorExternalChannelId ?? '';
		return {
			id: r.id,
			kind: 'paid_message',
			role: resolveAuthorRole(r.authorBadges, authorId, viewerChannelId),
			authorId,
			authorName: extractPlainText(r.authorName),
			authorAvatar: r.authorPhoto?.thumbnails?.[0]?.url,
			runs: parseRuns(r.message, visibility.emojiMode),
			plainText: extractPlainText(r.message),
			badgeText: extractPlainText(r.purchaseAmountText),
			headerBg: argbToHex(r.headerBackgroundColor) ?? '#1565c0',
			bodyBg: argbToHex(r.bodyBackgroundColor) ?? '#1e88e5',
		};
	}

	if (item.liveChatPaidStickerRenderer) {
		if (!visibility.paidSticker) return null;
		const r = item.liveChatPaidStickerRenderer;
		const authorId = r.authorExternalChannelId ?? '';
		const stickerThumb =
			r.sticker?.thumbnails?.find((t) => (t.width ?? 0) >= 64) ?? r.sticker?.thumbnails?.[0];
		return {
			id: r.id,
			kind: 'paid_sticker',
			role: resolveAuthorRole(r.authorBadges, authorId, viewerChannelId),
			authorId,
			authorName: extractPlainText(r.authorName),
			authorAvatar: r.authorPhoto?.thumbnails?.[0]?.url,
			runs: [],
			plainText: extractPlainText(r.purchaseAmountText),
			badgeText: extractPlainText(r.purchaseAmountText),
			stickerUrl: stickerThumb?.url,
			headerBg: argbToHex(r.backgroundColor) ?? '#ffb300',
			bodyBg: argbToHex(r.moneyChipBackgroundColor) ?? '#ffa000',
		};
	}

	if (item.liveChatMembershipItemRenderer) {
		if (!visibility.membership) return null;
		const r = item.liveChatMembershipItemRenderer;
		const isMilestone = Boolean(r.headerPrimaryText);
		const authorId = r.authorExternalChannelId ?? '';
		return {
			id: r.id,
			kind: isMilestone ? 'milestone' : 'membership',
			role: 'member',
			authorId,
			authorName: extractPlainText(r.authorName),
			authorAvatar: r.authorPhoto?.thumbnails?.[0]?.url,
			runs: parseRuns(r.message, visibility.emojiMode),
			plainText: extractPlainText(r.message),
			badgeText: extractPlainText(r.headerPrimaryText ?? r.headerSubtext),
			headerBg: '#0f9d58',
			bodyBg: '#0a8043',
		};
	}

	if (item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer) {
		if (!visibility.gift) return null;
		const r = item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer;
		const hdr = r.header?.liveChatSponsorshipsHeaderRenderer;
		const primary = extractPlainText(hdr?.primaryText);
		return {
			id: r.id,
			kind: 'gift',
			role: 'member',
			authorId: r.authorExternalChannelId ?? '',
			authorName: extractPlainText(hdr?.authorName ?? r.authorName),
			authorAvatar: hdr?.authorPhoto?.thumbnails?.[0]?.url,
			runs: [],
			plainText: primary,
			badgeText: primary || '🎁 Gift',
			headerBg: '#0f9d58',
			bodyBg: '#0a8043',
		};
	}

	if (item.liveChatViewerEngagementMessageRenderer) {
		const r = item.liveChatViewerEngagementMessageRenderer;
		if (!visibility.poll || r.icon?.iconType !== 'POLL') return null;
		return {
			id: r.id,
			kind: 'poll',
			role: 'normal',
			authorId: '',
			authorName: 'Poll',
			runs: parseRuns(r.message, visibility.emojiMode),
			plainText: extractPlainText(r.message),
			headerBg: '#334155',
			bodyBg: '#1e293b',
		};
	}

	return null;
}
