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
});
