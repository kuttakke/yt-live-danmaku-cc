export type AuthorRole = 'normal' | 'member' | 'moderator' | 'owner' | 'verified' | 'you';

export type DanmakuKind =
	| 'text'
	| 'paid_message'
	| 'paid_sticker'
	| 'membership'
	| 'milestone'
	| 'gift'
	| 'poll';

export interface TextRun {
	kind: 'text';
	text: string;
	bold?: boolean;
	italic?: boolean;
}

export interface EmojiRun {
	kind: 'emoji';
	src: string;
	alt: string;
	shortcut: string;
}

export type MessageRun = TextRun | EmojiRun;

export interface DanmakuMessage {
	id: string;
	kind: DanmakuKind;
	role: AuthorRole;
	authorId: string;
	authorName: string;
	authorAvatar?: string;
	runs: MessageRun[];
	plainText: string;
	/** Optional badge/amount/months/gift count shown in card header. */
	badgeText?: string;
	/** Sticker image URL for paid_sticker. */
	stickerUrl?: string;
	/** Card header & body hex colors for SuperChat / Membership / Gift. */
	headerBg?: string;
	bodyBg?: string;
	/** Duplicate merge counter (e.g. x3). */
	mergeCount?: number;
	/** Source language code if translated. */
	translatedFrom?: string;
	/** Original text before translation (if showOriginal is enabled). */
	originalText?: string;
}
