import type { YtLiveChatAction, YtReplayChatItemAction } from '../types/youtube';

function lowerBound(arr: number[], target: number): number {
	let low = 0;
	let high = arr.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if ((arr[mid] ?? 0) < target) low = mid + 1;
		else high = mid;
	}
	return low;
}

const MAX_STEP_MS = 5000;
const EVICT_BEHIND_MS = 60_000;
const MAX_BUFFERED_TIMESTAMPS = 6000;
const MAX_BUFFERED_ACTIONS = 20_000;

function extractActionDedupKey(action: YtLiveChatAction): string | null {
	if (action.addChatItemAction?.item) {
		const item = action.addChatItemAction.item;
		const id =
			item.liveChatTextMessageRenderer?.id ??
			item.liveChatPaidMessageRenderer?.id ??
			item.liveChatPaidStickerRenderer?.id ??
			item.liveChatMembershipItemRenderer?.id ??
			item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer?.id ??
			item.liveChatViewerEngagementMessageRenderer?.id;
		return id ? `add:${id}` : null;
	}
	if (action.markChatItemAsDeletedAction?.targetItemId) {
		return `del:${action.markChatItemAsDeletedAction.targetItemId}`;
	}
	if (action.markChatItemsByAuthorAsDeletedAction?.externalChannelId) {
		return `delAuthor:${action.markChatItemsByAuthorAsDeletedAction.externalChannelId}`;
	}
	if (action.replaceChatItemAction?.targetItemId) {
		return `rep:${action.replaceChatItemAction.targetItemId}`;
	}
	return null;
}

export interface TimedReplayAction {
	offsetMs: number;
	action: YtLiveChatAction;
}

export interface ReplayBufferDiagnostics {
	timestampBuckets: number;
	sortedTimesLength: number;
	bucketKeySets: number;
	totalDedupKeys: number;
	actionCount: number;
	lastOffsetMs: number;
	minTimestampMs: number | null;
	maxTimestampMs: number | null;
}

export class ReplayActionBuffer {
	#map = new Map<number, YtLiveChatAction[]>();
	#bucketKeys = new Map<number, Set<string>>();
	#sortedTimes: number[] = [];
	#totalActions = 0;
	#lastOffset = 0;

	get size(): number {
		return this.#map.size;
	}

	get actionCount(): number {
		return this.#totalActions;
	}

	getDiagnostics(): ReplayBufferDiagnostics {
		let totalDedupKeys = 0;
		for (const keys of this.#bucketKeys.values()) {
			totalDedupKeys += keys.size;
		}
		const len = this.#sortedTimes.length;
		return {
			timestampBuckets: this.#map.size,
			sortedTimesLength: len,
			bucketKeySets: this.#bucketKeys.size,
			totalDedupKeys,
			actionCount: this.#totalActions,
			lastOffsetMs: this.#lastOffset,
			minTimestampMs: len > 0 ? (this.#sortedTimes[0] ?? null) : null,
			maxTimestampMs: len > 0 ? (this.#sortedTimes[len - 1] ?? null) : null,
		};
	}

	pushActions(rawActions: YtReplayChatItemAction[]): void {
		for (const entry of rawActions) {
			const replay = entry.replayChatItemAction;
			if (!replay?.actions?.length) continue;
			const time = Number(replay.videoOffsetTimeMsec);
			if (!Number.isFinite(time)) continue;
			let list = this.#map.get(time);
			let keys = this.#bucketKeys.get(time);
			if (!list) {
				list = [];
				keys = new Set();
				this.#map.set(time, list);
				this.#bucketKeys.set(time, keys);
				const len = this.#sortedTimes.length;
				if (len === 0 || (this.#sortedTimes[len - 1] ?? -Infinity) < time) {
					this.#sortedTimes.push(time);
				} else {
					const idx = lowerBound(this.#sortedTimes, time);
					this.#sortedTimes.splice(idx, 0, time);
				}
			}
			for (const action of replay.actions) {
				const dedupKey = extractActionDedupKey(action);
				if (dedupKey && keys) {
					if (keys.has(dedupKey)) continue;
					keys.add(dedupKey);
				}
				list.push(action);
				this.#totalActions++;
			}
		}
		this.#evictOverflow();
	}

	getPendingActions(currentOffsetMs: number): YtLiveChatAction[] {
		// On rewind or large forward seek, jump cursor directly instead of dumping
		// accumulated historical messages all at once.
		if (currentOffsetMs < this.#lastOffset || currentOffsetMs - this.#lastOffset > MAX_STEP_MS) {
			this.#lastOffset = currentOffsetMs;
			this.#evictBefore(currentOffsetMs - EVICT_BEHIND_MS);
			return [];
		}
		const from = this.#lastOffset + 1;
		if (currentOffsetMs < from || this.#sortedTimes.length === 0) {
			this.#lastOffset = currentOffsetMs;
			return [];
		}

		const result: YtLiveChatAction[] = [];
		const startIdx = lowerBound(this.#sortedTimes, from);
		for (let i = startIdx; i < this.#sortedTimes.length; i++) {
			const time = this.#sortedTimes[i];
			if (time === undefined || time > currentOffsetMs) break;
			const actions = this.#map.get(time);
			if (actions) result.push(...actions);
		}
		this.#lastOffset = currentOffsetMs;
		this.#evictBefore(currentOffsetMs - EVICT_BEHIND_MS);
		return result;
	}

	/**
	 * Returns all buffered actions whose `videoOffsetTimeMsec` falls inside `[fromMs, toMs]`
	 * in ascending timestamp order without mutating the playback cursor.
	 * Used to populate in-flight danmaku directly at their historical screen positions after seeking.
	 */
	getWindowActions(fromMs: number, toMs: number): TimedReplayAction[] {
		if (toMs < fromMs || this.#sortedTimes.length === 0) return [];
		const result: TimedReplayAction[] = [];
		const startIdx = lowerBound(this.#sortedTimes, fromMs);
		for (let i = startIdx; i < this.#sortedTimes.length; i++) {
			const time = this.#sortedTimes[i];
			if (time === undefined || time > toMs) break;
			const actions = this.#map.get(time);
			if (!actions) continue;
			for (const action of actions) {
				result.push({ offsetMs: time, action });
			}
		}
		return result;
	}

	updateOffset(offsetMs: number): void {
		this.#lastOffset = offsetMs;
	}

	clear(): void {
		this.#map.clear();
		this.#bucketKeys.clear();
		this.#sortedTimes.length = 0;
		this.#totalActions = 0;
		this.#lastOffset = 0;
	}

	#deleteTimestampBucket(ts: number): void {
		const list = this.#map.get(ts);
		if (list) {
			this.#totalActions = Math.max(0, this.#totalActions - list.length);
			this.#map.delete(ts);
		}
		this.#bucketKeys.delete(ts);
	}

	#evictBefore(cutoffMs: number): void {
		if (cutoffMs <= 0 || this.#sortedTimes.length === 0) return;
		const cutIdx = lowerBound(this.#sortedTimes, cutoffMs);
		if (cutIdx <= 0) return;
		const removed = this.#sortedTimes.splice(0, cutIdx);
		for (const ts of removed) {
			this.#deleteTimestampBucket(ts);
		}
	}

	#evictOverflow(): void {
		let cutIdx = 0;
		if (this.#sortedTimes.length > MAX_BUFFERED_TIMESTAMPS) {
			cutIdx = this.#sortedTimes.length - MAX_BUFFERED_TIMESTAMPS;
			for (let i = 0; i < cutIdx; i++) {
				const ts = this.#sortedTimes[i];
				if (ts !== undefined) this.#deleteTimestampBucket(ts);
			}
		}
		while (this.#totalActions > MAX_BUFFERED_ACTIONS && cutIdx < this.#sortedTimes.length) {
			const ts = this.#sortedTimes[cutIdx++];
			if (ts !== undefined) this.#deleteTimestampBucket(ts);
		}
		if (cutIdx > 0) {
			this.#sortedTimes.splice(0, cutIdx);
		}
	}
}
