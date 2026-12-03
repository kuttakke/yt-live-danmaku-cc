import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { LRUCache } from '../core/lruCache';
import type { TranslationConfig } from '../types/config';

interface TranslateRequest {
	type: 'translate';
	text: string;
	config: TranslationConfig;
}

interface NonceRequest {
	type: 'getNonce';
}

type BgRequest = TranslateRequest | NonceRequest;

interface TranslateResponse {
	translated: string;
	sourceLang: string;
}

const translationCache = new LRUCache<string, TranslateResponse>(1000);
const tabNonces = new Map<number, string>();

async function translateGoogle(
	text: string,
	targetLang: string,
): Promise<TranslateResponse | null> {
	const url = new URL('https://translate.googleapis.com/translate_a/single');
	url.searchParams.set('client', 'gtx');
	url.searchParams.set('sl', 'auto');
	url.searchParams.set('tl', targetLang);
	url.searchParams.set('dt', 't');
	url.searchParams.set('q', text);

	const res = await fetch(url.toString());
	if (!res.ok) return null;
	const data = (await res.json()) as [Array<[string]>, unknown, string];
	const translated = (data[0] ?? []).map((seg) => seg[0] ?? '').join('');
	const sourceLang = typeof data[2] === 'string' ? data[2] : 'auto';
	if (!translated) return null;
	return { translated, sourceLang };
}

async function translateOpenAI(
	text: string,
	cfg: TranslationConfig,
): Promise<TranslateResponse | null> {
	if (!cfg.apiUrl || !cfg.apiKey) return null;
	const res = await fetch(cfg.apiUrl, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${cfg.apiKey}`,
		},
		body: JSON.stringify({
			model: cfg.modelName || 'gpt-4o-mini',
			temperature: 0.1,
			messages: [
				{
					role: 'system',
					content: `Translate the YouTube live chat message concisely into ${cfg.targetLang}. Reply with only the translation.`,
				},
				{ role: 'user', content: text },
			],
		}),
	});
	if (!res.ok) return null;
	const json = (await res.json()) as {
		choices?: Array<{ message?: { content?: string } }>;
	};
	const translated = json.choices?.[0]?.message?.content?.trim();
	if (!translated) return null;
	return { translated, sourceLang: 'auto' };
}

export default defineBackground(() => {
	browser.tabs.onRemoved.addListener((tabId) => {
		tabNonces.delete(tabId);
	});

	browser.runtime.onMessage.addListener((rawMsg: unknown, sender) => {
		const msg = rawMsg as BgRequest | undefined;
		if (!msg || typeof msg !== 'object') return;

		if (msg.type === 'getNonce') {
			const tabId = sender.tab?.id;
			if (tabId === undefined) return Promise.resolve({ nonce: '' });
			let nonce = tabNonces.get(tabId);
			if (!nonce) {
				nonce = crypto.randomUUID();
				tabNonces.set(tabId, nonce);
			}
			return Promise.resolve({ nonce });
		}

		if (msg.type === 'translate') {
			const { text, config } = msg;
			const cacheKey = `${config.provider}:${config.targetLang}:${text}`;
			const cached = translationCache.get(cacheKey);
			if (cached) return Promise.resolve(cached);

			const task =
				config.provider === 'openai'
					? translateOpenAI(text, config)
					: translateGoogle(text, config.targetLang);

			return task
				.then((result) => {
					if (result) translationCache.set(cacheKey, result);
					return result;
				})
				.catch(() => null);
		}
	});
});
