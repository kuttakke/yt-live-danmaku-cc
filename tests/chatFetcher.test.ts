import { describe, expect, it, vi } from 'vitest';
import { abortableSleep } from '../src/youtube/chatFetcher';

describe('abortableSleep', () => {
	it('removes its abort listener when the timer completes normally', async () => {
		const ctrl = new AbortController();
		const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
		const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

		await abortableSleep(5, ctrl.signal);
		await abortableSleep(5, ctrl.signal);
		await abortableSleep(5, ctrl.signal);

		expect(addSpy).toHaveBeenCalledTimes(3);
		expect(removeSpy).toHaveBeenCalledTimes(3);
		for (let i = 0; i < 3; i++) {
			expect(removeSpy.mock.calls[i]?.[0]).toBe('abort');
			expect(removeSpy.mock.calls[i]?.[1]).toBe(addSpy.mock.calls[i]?.[1]);
		}
	});

	it('resolves immediately when aborted before or during sleep', async () => {
		const ctrl = new AbortController();
		const start = Date.now();
		const pending = abortableSleep(10_000, ctrl.signal);
		ctrl.abort();
		await pending;
		expect(Date.now() - start).toBeLessThan(200);

		// Already-aborted signal returns immediately without registering a listener.
		const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
		await abortableSleep(10_000, ctrl.signal);
		expect(addSpy).not.toHaveBeenCalled();
	});
});
