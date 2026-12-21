import { describe, expect, it } from 'vitest';
import { ReplayActionBuffer } from '../src/youtube/replayBuffer';

describe('ReplayActionBuffer', () => {
	it('returns sorted actions within time window and handles rewind', () => {
		const buf = new ReplayActionBuffer();
		buf.pushActions([
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '5000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'b' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '2000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'a' } }],
				},
			},
		]);

		expect(buf.getPendingActions(1000)).toHaveLength(0);
		const batch1 = buf.getPendingActions(3000);
		expect(batch1).toHaveLength(1);
		expect(batch1[0]?.markChatItemAsDeletedAction?.targetItemId).toBe('a');

		const batch2 = buf.getPendingActions(6000);
		expect(batch2).toHaveLength(1);
		expect(batch2[0]?.markChatItemAsDeletedAction?.targetItemId).toBe('b');

		// Backward seek should not dump historical messages
		expect(buf.getPendingActions(2500)).toHaveLength(0);

		// Large forward seek should not dump skipped historical messages
		buf.pushActions([
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '55000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'old1' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '60000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'old2' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '61000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'afterSeek' } }],
				},
			},
		]);
		expect(buf.getPendingActions(60000)).toHaveLength(0);
		const afterSeek = buf.getPendingActions(61500);
		expect(afterSeek).toHaveLength(1);
		expect(afterSeek[0]?.markChatItemAsDeletedAction?.targetItemId).toBe('afterSeek');
	});

	it('evicts old entries behind cursor to keep memory bounded', () => {
		const buf = new ReplayActionBuffer();
		buf.pushActions([
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '1000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'old' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '120000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'recent' } }],
				},
			},
		]);
		expect(buf.size).toBe(2);
		buf.getPendingActions(119000);
		expect(buf.size).toBe(1);
	});

	it('returns sorted actions within a historical window without advancing cursor', () => {
		const buf = new ReplayActionBuffer();
		buf.pushActions([
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '12000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 't12' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '8000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 't8' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '18000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 't18' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '21000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 't21' } }],
				},
			},
		]);

		const window = buf.getWindowActions(10000, 20000);
		expect(window.map((w) => w.offsetMs)).toEqual([12000, 18000]);
		expect(window.map((w) => w.action.markChatItemAsDeletedAction?.targetItemId)).toEqual([
			't12',
			't18',
		]);

		// Cursor was not moved, so normal playback from 20000 -> 22000 still yields t21
		buf.updateOffset(20000);
		const pending = buf.getPendingActions(22000);
		expect(pending.map((a) => a.markChatItemAsDeletedAction?.targetItemId)).toEqual(['t21']);
	});

	it('deduplicates overlapping actions pushed repeatedly for the same timestamp', () => {
		const buf = new ReplayActionBuffer();
		const batch = [
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '15000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'dup-id' } }],
				},
			},
		];
		buf.pushActions(batch);
		buf.pushActions(batch);
		buf.pushActions(batch);
		expect(buf.size).toBe(1);
		expect(buf.actionCount).toBe(1);
		expect(buf.getWindowActions(14000, 16000)).toHaveLength(1);
	});

	it('reports accurate diagnostics across push, consume, and clear', () => {
		const buf = new ReplayActionBuffer();
		expect(buf.getDiagnostics()).toEqual({
			timestampBuckets: 0,
			sortedTimesLength: 0,
			bucketKeySets: 0,
			totalDedupKeys: 0,
			actionCount: 0,
			lastOffsetMs: 0,
			minTimestampMs: null,
			maxTimestampMs: null,
		});

		buf.pushActions([
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '5000',
					actions: [{ markChatItemAsDeletedAction: { targetItemId: 'a1' } }],
				},
			},
			{
				replayChatItemAction: {
					videoOffsetTimeMsec: '12000',
					actions: [
						{ markChatItemAsDeletedAction: { targetItemId: 'a2' } },
						{ markChatItemAsDeletedAction: { targetItemId: 'a3' } },
					],
				},
			},
		]);

		expect(buf.getDiagnostics()).toEqual({
			timestampBuckets: 2,
			sortedTimesLength: 2,
			bucketKeySets: 2,
			totalDedupKeys: 3,
			actionCount: 3,
			lastOffsetMs: 0,
			minTimestampMs: 5000,
			maxTimestampMs: 12000,
		});

		buf.clear();
		expect(buf.getDiagnostics().timestampBuckets).toBe(0);
		expect(buf.getDiagnostics().totalDedupKeys).toBe(0);
	});
});
