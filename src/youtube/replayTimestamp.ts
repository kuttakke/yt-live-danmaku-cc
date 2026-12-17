import { extractPlainText } from '../core/parser';
import type { YtAnyChatItem, YtBaseRenderer, YtLiveChatAction } from '../types/youtube';

export interface ActionTimestampInfo {
	timestampUsecMs: number | null;
	timestampTextSec: number | null;
}

const REPLAY_TIMESTAMP_RE = /^(-)?(\d+):([0-5]\d)(?::([0-5]\d))?$/;

/**
 * Parses YouTube replay relative timestamp strings such as `"29:55"`, `"1:02:05"`,
 * or pre-stream negative offsets like `"-0:15"` into signed integer seconds.
 * Returns `null` for non-duration strings (e.g. live wall-clock `"8:15 PM"`).
 */
export function parseReplayTimestampTextSec(text: string): number | null {
	const trimmed = text.trim();
	const match = REPLAY_TIMESTAMP_RE.exec(trimmed);
	if (!match) return null;
	const negative = Boolean(match[1]);
	const p1 = Number(match[2]);
	const p2 = Number(match[3]);
	const p3 = match[4] !== undefined ? Number(match[4]) : null;
	if (!Number.isFinite(p1) || !Number.isFinite(p2) || (p3 !== null && !Number.isFinite(p3))) {
		return null;
	}
	const totalSec = p3 !== null ? p1 * 3600 + p2 * 60 + p3 : p1 * 60 + p2;
	return negative ? -totalSec : totalSec;
}

function unwrapRenderer(item?: YtAnyChatItem): YtBaseRenderer | null {
	if (!item) return null;
	return (
		item.liveChatTextMessageRenderer ??
		item.liveChatPaidMessageRenderer ??
		item.liveChatPaidStickerRenderer ??
		item.liveChatMembershipItemRenderer ??
		item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer ??
		item.liveChatViewerEngagementMessageRenderer ??
		null
	);
}

export function extractActionTimestampInfo(action: YtLiveChatAction): ActionTimestampInfo {
	const item = action.addChatItemAction?.item ?? action.replaceChatItemAction?.replacementItem;
	const renderer = unwrapRenderer(item);
	if (!renderer) {
		return { timestampUsecMs: null, timestampTextSec: null };
	}

	let timestampUsecMs: number | null = null;
	if (renderer.timestampUsec) {
		const usec = Number(renderer.timestampUsec);
		if (Number.isFinite(usec)) timestampUsecMs = usec / 1000;
	}

	let timestampTextSec: number | null = null;
	if (renderer.timestampText) {
		timestampTextSec = parseReplayTimestampTextSec(extractPlainText(renderer.timestampText));
	}

	return { timestampUsecMs, timestampTextSec };
}

/**
 * Calibrates the VOD's `streamStartEpochMs` (`timestampUsecMs - videoOffsetMs`)
 * by intersecting the 1-second intervals implied by `(timestampUsec, timestampText)` pairs.
 * Across a single seek backfill batch of ~30-50 messages, this narrows accuracy to ~20-50ms
 * without requiring extra API calls, and self-heals if a VOD segment was trimmed.
 */
export class ReplayClockCalibrator {
	#minOrigin: number | null = null;
	#maxOrigin: number | null = null;

	get originMs(): number | null {
		if (this.#minOrigin === null || this.#maxOrigin === null) return null;
		return (this.#minOrigin + this.#maxOrigin) / 2;
	}

	observe(timestampUsecMs: number, timestampTextSec: number): void {
		if (!Number.isFinite(timestampUsecMs) || !Number.isFinite(timestampTextSec)) return;
		if (timestampTextSec < 0) return;
		const sampleMin = timestampUsecMs - (timestampTextSec + 1) * 1000;
		const sampleMax = timestampUsecMs - timestampTextSec * 1000;

		if (this.#minOrigin === null || this.#maxOrigin === null) {
			this.#minOrigin = sampleMin;
			this.#maxOrigin = sampleMax;
			return;
		}

		const nextMin = Math.max(this.#minOrigin, sampleMin);
		const nextMax = Math.min(this.#maxOrigin, sampleMax);
		if (nextMin <= nextMax) {
			this.#minOrigin = nextMin;
			this.#maxOrigin = nextMax;
			return;
		}

		// If the new sample disagrees significantly (> 1.5s), the VOD likely had a trimmed cut
		// or stream discontinuity; re-anchor to the new segment.
		const mid = (this.#minOrigin + this.#maxOrigin) / 2;
		if (sampleMin > mid + 1500 || sampleMax < mid - 1500) {
			this.#minOrigin = sampleMin;
			this.#maxOrigin = sampleMax;
		}
	}

	observeBatch(actions: YtLiveChatAction[]): void {
		for (const action of actions) {
			const { timestampUsecMs, timestampTextSec } = extractActionTimestampInfo(action);
			if (timestampUsecMs !== null && timestampTextSec !== null) {
				this.observe(timestampUsecMs, timestampTextSec);
			}
		}
	}

	resolveOffsetMs(action: YtLiveChatAction): number | null {
		const { timestampUsecMs, timestampTextSec } = extractActionTimestampInfo(action);
		const origin = this.originMs;
		if (origin !== null && timestampUsecMs !== null) {
			const estimated = timestampUsecMs - origin;
			if (timestampTextSec !== null) {
				const approx = timestampTextSec * 1000 + 500;
				if (Math.abs(estimated - approx) <= 2000) {
					return estimated;
				}
				return approx;
			}
			return estimated;
		}
		if (timestampTextSec !== null) {
			return timestampTextSec * 1000 + 500;
		}
		return null;
	}

	reset(): void {
		this.#minOrigin = null;
		this.#maxOrigin = null;
	}
}
