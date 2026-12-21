import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	buildOpenAIMessages,
	isAllowedApiUrl,
	OpenAIBatchTranslator,
	parseOpenAIBatchResponse,
} from '../src/core/llmBatchTranslator';
import type { TranslationConfig } from '../src/types/config';

function makeConfig(overrides: Partial<TranslationConfig> = {}): TranslationConfig {
	return {
		enabled: true,
		targetLang: 'zh-CN',
		excludeLangs: [],
		timing: 'lazy',
		showOriginal: false,
		prefixLang: false,
		provider: 'openai',
		apiUrl: 'https://api.example.com/v1/chat/completions',
		apiKey: 'sk-test-key',
		modelName: 'gpt-4o-mini',
		...overrides,
	};
}

function makeChatResponse(content: string, status = 200): Response {
	return new Response(
		JSON.stringify({
			choices: [{ message: { content } }],
		}),
		{
			status,
			headers: { 'Content-Type': 'application/json' },
		},
	);
}

afterEach(() => {
	vi.useRealTimers();
});

describe('isAllowedApiUrl', () => {
	it('allows https and local http endpoints only', () => {
		expect(isAllowedApiUrl('https://api.openai.com/v1/chat/completions')).toBe(true);
		expect(isAllowedApiUrl('http://localhost:11434/v1/chat/completions')).toBe(true);
		expect(isAllowedApiUrl('http://127.0.0.1:8000/v1/chat/completions')).toBe(true);
		expect(isAllowedApiUrl('http://[::1]:8000/v1/chat/completions')).toBe(true);
		expect(isAllowedApiUrl('http://api.example.com/v1/chat/completions')).toBe(false);
		expect(isAllowedApiUrl('file:///etc/passwd')).toBe(false);
		expect(isAllowedApiUrl('not-a-url')).toBe(false);
	});
});

describe('buildOpenAIMessages', () => {
	it('uses a compact single-item prompt when batch size is 1', () => {
		const msgs = buildOpenAIMessages(['hello world'], 'zh-CN');
		expect(msgs).toHaveLength(2);
		expect(msgs[1]?.content).toBe('hello world');
	});

	it('encodes multi-item batches as a keyed JSON object', () => {
		const msgs = buildOpenAIMessages(['first', 'second'], 'ja');
		expect(msgs).toHaveLength(2);
		expect(msgs[0]?.content).toContain('ja');
		expect(JSON.parse(msgs[1]?.content ?? '{}')).toEqual({
			'0': 'first',
			'1': 'second',
		});
	});
});

describe('parseOpenAIBatchResponse', () => {
	it('parses single-item plain text and strips reasoning blocks', () => {
		expect(parseOpenAIBatchResponse('<think>reasoning</think>\n你好', 1)).toEqual(['你好']);
	});

	it('parses keyed JSON objects including fenced and prose-wrapped responses', () => {
		expect(
			parseOpenAIBatchResponse('<think>ok</think>\n```json\n{"0":"你好","1":"太强了"}\n```', 2),
		).toEqual(['你好', '太强了']);

		expect(
			parseOpenAIBatchResponse('Here you go: {"0": "早上好", "1": "晚安"} thanks!', 2),
		).toEqual(['早上好', '晚安']);
	});

	it('unwraps single-key wrapper objects and supports exact-length arrays', () => {
		expect(parseOpenAIBatchResponse('{"translations":{"0":"甲","1":"乙"}}', 2)).toEqual([
			'甲',
			'乙',
		]);

		expect(parseOpenAIBatchResponse('["甲", "乙"]', 2)).toEqual(['甲', '乙']);
	});

	it('returns null for missing keys without shifting valid entries', () => {
		expect(parseOpenAIBatchResponse('{"0":"甲","2":"丙"}', 3)).toEqual(['甲', null, '丙']);
	});

	it('rejects mismatched array lengths and invalid JSON safely', () => {
		expect(parseOpenAIBatchResponse('["only-one"]', 2)).toEqual([null, null]);
		expect(parseOpenAIBatchResponse('not json at all', 2)).toEqual([null, null]);
	});
});

describe('OpenAIBatchTranslator', () => {
	it('returns null without fetching when config or text is invalid', async () => {
		const fetchMock = vi.fn<typeof fetch>();
		const translator = new OpenAIBatchTranslator({ fetchImpl: fetchMock });

		expect(await translator.translate('   ', makeConfig())).toBeNull();
		expect(await translator.translate('hi', makeConfig({ apiKey: '' }))).toBeNull();
		expect(
			await translator.translate('hi', makeConfig({ apiUrl: 'http://remote.invalid/v1' })),
		).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('coalesces concurrent messages within the window into one batch request', async () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				messages: Array<{ content: string }>;
			};
			const input = JSON.parse(body.messages[1]?.content ?? '{}') as Record<string, string>;
			const out: Record<string, string> = {};
			for (const [k, v] of Object.entries(input)) {
				out[k] = `zh:${v}`;
			}
			return makeChatResponse(JSON.stringify(out));
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			idleWindowMs: 80,
			maxBatchSize: 8,
		});
		const cfg = makeConfig();

		const p1 = translator.translate('hello', cfg, 1);
		const p2 = translator.translate('nice play', cfg, 1);
		const p3 = translator.translate('gg', cfg, 1);

		expect(fetchMock).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(80);

		const results = await Promise.all([p1, p2, p3]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(results).toEqual([
			{ translated: 'zh:hello', sourceLang: 'auto' },
			{ translated: 'zh:nice play', sourceLang: 'auto' },
			{ translated: 'zh:gg', sourceLang: 'auto' },
		]);
	});

	it('flushes immediately once maxBatchSize is reached', async () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn<typeof fetch>(async () =>
			makeChatResponse('{"0":"一","1":"二","2":"三"}'),
		);

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			idleWindowMs: 500,
			maxBatchSize: 3,
		});
		const cfg = makeConfig();

		const promises = [
			translator.translate('one', cfg, 1),
			translator.translate('two', cfg, 1),
			translator.translate('three', cfg, 1),
		];

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const results = await Promise.all(promises);
		expect(results.map((r) => r?.translated)).toEqual(['一', '二', '三']);
	});

	it('splits batches when maxBatchChars is exceeded without starving oversized messages', async () => {
		vi.useFakeTimers();
		const sentCounts: number[] = [];
		const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				messages: Array<{ content: string }>;
			};
			const rawUser = body.messages[1]?.content ?? '';
			try {
				const parsed = JSON.parse(rawUser) as Record<string, string>;
				sentCounts.push(Object.keys(parsed).length);
				const out: Record<string, string> = {};
				for (const [k, v] of Object.entries(parsed)) out[k] = `ok:${v}`;
				return makeChatResponse(JSON.stringify(out));
			} catch {
				sentCounts.push(1);
				return makeChatResponse(`ok:${rawUser}`);
			}
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			maxBatchSize: 8,
			maxBatchChars: 80,
			idleWindowMs: 50,
			batchWindowMs: 50,
		});
		const cfg = makeConfig();

		const longA = 'a'.repeat(50);
		const longB = 'b'.repeat(50);
		const p1 = translator.translate(longA, cfg, 1);
		const p2 = translator.translate(longB, cfg, 1);

		await vi.advanceTimersByTimeAsync(100);
		const results = await Promise.all([p1, p2]);
		expect(sentCounts).toEqual([1, 1]);
		expect(results.map((r) => r?.translated)).toEqual([`ok:${longA}`, `ok:${longB}`]);
	});

	it('isolates buckets by endpoint, model, and targetLang', async () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				model: string;
				messages: Array<{ content: string }>;
			};
			return makeChatResponse(`${body.model}:${body.messages[1]?.content ?? ''}`);
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			idleWindowMs: 50,
		});

		const p1 = translator.translate('a', makeConfig({ targetLang: 'zh-CN' }), 1);
		const p2 = translator.translate('b', makeConfig({ targetLang: 'ja' }), 1);
		const p3 = translator.translate('c', makeConfig({ modelName: 'gpt-4.1-mini' }), 1);

		await vi.advanceTimersByTimeAsync(50);
		const results = await Promise.all([p1, p2, p3]);

		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(results.map((r) => r?.translated)).toEqual([
			'gpt-4o-mini:a',
			'gpt-4o-mini:b',
			'gpt-4.1-mini:c',
		]);
	});

	it('coalesces pending entries while concurrency slots are full and drains immediately on completion', async () => {
		vi.useFakeTimers();
		const resolvers: Array<() => void> = [];
		const batchSizes: number[] = [];

		const fetchMock = vi.fn<typeof fetch>((_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				messages: Array<{ content: string }>;
			};
			const rawUser = body.messages[1]?.content ?? '';
			let responseContent: string;
			try {
				const parsed = JSON.parse(rawUser) as Record<string, string>;
				const keys = Object.keys(parsed);
				batchSizes.push(keys.length);
				const mapped: Record<string, string> = {};
				for (const k of keys) mapped[k] = `t:${parsed[k]}`;
				responseContent = JSON.stringify(mapped);
			} catch {
				batchSizes.push(1);
				responseContent = `t:${rawUser}`;
			}
			return new Promise<Response>((resolve) => {
				resolvers.push(() => resolve(makeChatResponse(responseContent)));
			});
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			maxConcurrency: 1,
			maxBatchSize: 3,
			idleWindowMs: 50,
			batchWindowMs: 100,
		});
		const cfg = makeConfig();

		// Fill slot 1 immediately with 3 items.
		const wave1 = [
			translator.translate('m1', cfg, 1),
			translator.translate('m2', cfg, 1),
			translator.translate('m3', cfg, 1),
		];
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(translator.activeRequests).toBe(1);

		// While slot 1 is busy, enqueue 3 more items.
		const wave2 = [
			translator.translate('m4', cfg, 1),
			translator.translate('m5', cfg, 1),
			translator.translate('m6', cfg, 1),
		];
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(translator.pendingCount).toBe(3);

		// Complete wave 1 -> wave 2 should dispatch immediately as a single 3-item batch.
		resolvers.shift()?.();
		await Promise.all(wave1);
		await Promise.resolve();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(batchSizes).toEqual([3, 3]);

		resolvers.shift()?.();
		const res2 = await Promise.all(wave2);
		expect(res2.map((r) => r?.translated)).toEqual(['t:m4', 't:m5', 't:m6']);
		expect(translator.activeRequests).toBe(0);
		expect(translator.pendingCount).toBe(0);
	});

	it('evicts oldest pending entries when maxPending is exceeded and drops stale entries on dispatch', async () => {
		vi.useFakeTimers();
		let currentTime = 1000;
		const resolvers: Array<() => void> = [];
		const sentPayloads: string[] = [];

		const fetchMock = vi.fn<typeof fetch>((_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				messages: Array<{ content: string }>;
			};
			const rawUser = body.messages[1]?.content ?? '';
			sentPayloads.push(rawUser);
			return new Promise<Response>((resolve) => {
				resolvers.push(() => resolve(makeChatResponse(`ok:${rawUser}`)));
			});
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			maxConcurrency: 1,
			maxBatchSize: 1,
			maxPending: 2,
			maxQueueWaitMs: 500,
			now: () => currentTime,
		});
		const cfg = makeConfig();

		// Occupy single slot.
		const pActive = translator.translate('active', cfg, 1);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Queue 3 items with maxPending=2 -> pOldest should be evicted immediately.
		currentTime = 1100;
		const pOldest = translator.translate('oldest', cfg, 1);
		currentTime = 1200;
		const pStale = translator.translate('stale', cfg, 1);
		currentTime = 1600;
		const pFresh = translator.translate('fresh', cfg, 1);

		expect(await pOldest).toBeNull();
		expect(translator.pendingCount).toBe(2);

		// Advance clock so pStale (1200) is > 500ms old, while pFresh (1600) is still valid.
		currentTime = 1800;
		resolvers.shift()?.();
		expect((await pActive)?.translated).toBe('ok:active');
		await Promise.resolve();

		expect(await pStale).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sentPayloads[1]).toBe('fresh');

		resolvers.shift()?.();
		expect((await pFresh)?.translated).toBe('ok:fresh');
	});

	it('cancels only pending entries for a cleared tab without affecting other tabs', async () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				messages: Array<{ content: string }>;
			};
			return makeChatResponse(`tr:${body.messages[1]?.content ?? ''}`);
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			idleWindowMs: 100,
		});
		const cfg = makeConfig();

		const pTab1 = translator.translate('from-tab-1', cfg, 101);
		const pTab2 = translator.translate('from-tab-2', cfg, 202);

		translator.clearTab(101);
		expect(await pTab1).toBeNull();

		await vi.advanceTimersByTimeAsync(100);
		expect(await pTab2).toEqual({ translated: 'tr:from-tab-2', sourceLang: 'auto' });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('resolves batch entries to null on HTTP error without wedging concurrency', async () => {
		vi.useFakeTimers();
		let calls = 0;
		const fetchMock = vi.fn<typeof fetch>(async () => {
			calls++;
			if (calls === 1) {
				return new Response('rate limited', { status: 429 });
			}
			return makeChatResponse('恢复正常');
		});

		const translator = new OpenAIBatchTranslator({
			fetchImpl: fetchMock,
			idleWindowMs: 50,
			maxConcurrency: 1,
		});
		const cfg = makeConfig();

		const p1 = translator.translate('a', cfg, 1);
		const p2 = translator.translate('b', cfg, 1);
		await vi.advanceTimersByTimeAsync(50);
		expect(await Promise.all([p1, p2])).toEqual([null, null]);
		expect(translator.activeRequests).toBe(0);

		const p3 = translator.translate('c', cfg, 1);
		await vi.advanceTimersByTimeAsync(50);
		expect(await p3).toEqual({ translated: '恢复正常', sourceLang: 'auto' });

		expect(translator.getDiagnostics()).toEqual({
			activeRequests: 0,
			pendingCount: 0,
			bucketCount: 0,
			activeTimers: 0,
			totalDispatchedBatches: 2,
			totalTranslatedItems: 1,
			totalFailedBatches: 1,
			totalEvictedItems: 0,
			totalExpiredItems: 0,
		});
	});
});
