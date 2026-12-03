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

export class ReplayActionBuffer {
	#map = new Map<number, YtLiveChatAction[]>();
	#sortedTimes: number[] = [];
	#lastOffset = 0;

	get size(): number {
		return this.#map.size;
	}

	pushActions(rawActions: YtReplayChatItemAction[]): void {
		let needsSort = false;
		for (const entry of rawActions) {
			const replay = entry.replayChatItemAction;
			if (!replay?.actions?.length) continue;
			const time = Number(replay.videoOffsetTimeMsec);
			if (!Number.isFinite(time)) continue;
			let list = this.#map.get(time);
			if (!list) {
				list = [];
				this.#map.set(time, list);
				this.#sortedTimes.push(time);
				needsSort = true;
			}
			list.push(...replay.actions);
		}
		if (needsSort) {
			this.#sortedTimes.sort((a, b) => a - b);
		}
	}

	getPendingActions(currentOffsetMs: number): YtLiveChatAction[] {
		// On rewind or large forward seek, jump cursor directly instead of dumping
		// accumulated historical messages all at once.
		if (currentOffsetMs < this.#lastOffset || currentOffsetMs - this.#lastOffset > MAX_STEP_MS) {
			this.#lastOffset = currentOffsetMs;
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
}
