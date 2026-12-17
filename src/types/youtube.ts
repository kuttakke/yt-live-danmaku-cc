export interface YtThumbnail {
	url: string;
	width?: number;
	height?: number;
}

export interface YtEmoji {
	emojiId: string;
	shortcuts?: string[];
	image?: {
		thumbnails?: YtThumbnail[];
		accessibility?: { accessibilityData?: { label?: string } };
	};
}

export interface YtTextRun {
	text?: string;
	bold?: boolean;
	italics?: boolean;
	emoji?: YtEmoji;
}

export interface YtMessageText {
	simpleText?: string;
	runs?: YtTextRun[];
}

export interface YtAuthorBadge {
	liveChatAuthorBadgeRenderer?: {
		customThumbnail?: unknown;
		icon?: { iconType?: string };
	};
}

export interface YtBaseRenderer {
	id: string;
	timestampUsec?: string;
	timestampText?: YtMessageText;
	authorExternalChannelId?: string;
	authorName?: YtMessageText;
	authorPhoto?: { thumbnails?: YtThumbnail[] };
	authorBadges?: YtAuthorBadge[];
	message?: YtMessageText;
}

export interface YtPaidMessageRenderer extends YtBaseRenderer {
	purchaseAmountText?: YtMessageText;
	headerBackgroundColor?: number;
	bodyBackgroundColor?: number;
}

export interface YtPaidStickerRenderer extends YtBaseRenderer {
	purchaseAmountText?: YtMessageText;
	backgroundColor?: number;
	moneyChipBackgroundColor?: number;
	sticker?: { thumbnails?: YtThumbnail[] };
}

export interface YtMembershipRenderer extends YtBaseRenderer {
	headerPrimaryText?: YtMessageText;
	headerSubtext?: YtMessageText;
}

export interface YtGiftAnnouncementRenderer extends YtBaseRenderer {
	header?: {
		liveChatSponsorshipsHeaderRenderer?: {
			primaryText?: YtMessageText;
			authorName?: YtMessageText;
			authorPhoto?: { thumbnails?: YtThumbnail[] };
		};
	};
}

export interface YtEngagementRenderer extends YtBaseRenderer {
	icon?: { iconType?: string };
}

export interface YtAnyChatItem {
	liveChatTextMessageRenderer?: YtBaseRenderer;
	liveChatPaidMessageRenderer?: YtPaidMessageRenderer;
	liveChatPaidStickerRenderer?: YtPaidStickerRenderer;
	liveChatMembershipItemRenderer?: YtMembershipRenderer;
	liveChatSponsorshipsGiftPurchaseAnnouncementRenderer?: YtGiftAnnouncementRenderer;
	liveChatViewerEngagementMessageRenderer?: YtEngagementRenderer;
}

export interface YtLiveChatAction {
	addChatItemAction?: { item?: YtAnyChatItem };
	markChatItemAsDeletedAction?: { targetItemId?: string };
	markChatItemsByAuthorAsDeletedAction?: { externalChannelId?: string };
	replaceChatItemAction?: { targetItemId?: string; replacementItem?: YtAnyChatItem };
}

export interface YtReplayChatItemAction {
	replayChatItemAction: {
		videoOffsetTimeMsec: string;
		actions?: YtLiveChatAction[];
	};
}
