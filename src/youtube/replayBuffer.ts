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

export interface TimedReplayAction {
	offsetMs: number;
	action: YtLiveChatAction;
}

export class ReplayActionBuffer {
	#map = new Map<number, YtLiveChatAction[]>();
	#sortedTimes: number[] = [];
	#lastOffset = 0;

	get size(): number {
		return this.#map.size;
	}

	pushActions(rawActions: YtReplayChatItemAction[]): void {
		for (const entry of rawActions) {
			const replay = entry.replayChatItemAction;
			if (!replay?.actions?.length) continue;
			const time = Number(replay.videoOffsetTimeMsec);
			if (!Number.isFinite(time)) continue;
			let list = this.#map.get(time);
			if (!list) {
				list = [];
				this.#map.set(time, list);
				const len = this.#sortedTimes.length;
				if (len === 0 || (this.#sortedTimes[len - 1] ?? -Infinity) < time) {
					this.#sortedTimes.push(time);
				} else {
					const idx = lowerBound(this.#sortedTimes, time);
					this.#sortedTimes.splice(idx, 0, time);
				}
			}
			list.push(...replay.actions);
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
		this.#sortedTimes.length = 0;
		this.#lastOffset = 0;
	}

	#evictBefore(cutoffMs: number): void {
		if (cutoffMs <= 0 || this.#sortedTimes.length === 0) return;
		const cutIdx = lowerBound(this.#sortedTimes, cutoffMs);
		if (cutIdx <= 0) return;
		const removed = this.#sortedTimes.splice(0, cutIdx);
		for (const ts of removed) {
			this.#map.delete(ts);
		}
	}

	#evictOverflow(): void {
		if (this.#sortedTimes.length <= MAX_BUFFERED_TIMESTAMPS) return;
		const excess = this.#sortedTimes.length - MAX_BUFFERED_TIMESTAMPS;
		const removed = this.#sortedTimes.splice(0, excess);
		for (const ts of removed) {
			this.#map.delete(ts);
		}
	}
}
