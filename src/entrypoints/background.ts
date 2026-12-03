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

const TRANSLATE_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_TRANSLATIONS = 4;

const translationCache = new LRUCache<string, TranslateResponse>(1000);
const tabNonces = new Map<number, string>();

let activeTranslations = 0;
const pendingQueue: Array<() => void> = [];

function acquireTranslationSlot(): Promise<void> {
	if (activeTranslations < MAX_CONCURRENT_TRANSLATIONS) {
		activeTranslations++;
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		pendingQueue.push(() => {
			activeTranslations++;
			resolve();
		});
	});
}

function releaseTranslationSlot(): void {
	activeTranslations = Math.max(0, activeTranslations - 1);
	const next = pendingQueue.shift();
	next?.();
}

function isAllowedApiUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === 'https:') return true;
		if (
			parsed.protocol === 'http:' &&
			(parsed.hostname === 'localhost' ||
				parsed.hostname === '127.0.0.1' ||
				parsed.hostname === '[::1]')
		) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

async function fetchWithTimeout(
	url: string,
	init: RequestInit = {},
	timeoutMs = TRANSLATE_TIMEOUT_MS,
): Promise<Response> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		return await fetch(url, { ...init, signal: ctrl.signal });
	} finally {
		clearTimeout(timer);
	}
}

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

	const res = await fetchWithTimeout(url.toString());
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
	if (!cfg.apiUrl || !cfg.apiKey || !isAllowedApiUrl(cfg.apiUrl)) return null;
	const res = await fetchWithTimeout(cfg.apiUrl, {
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
		if (sender.id && sender.id !== browser.runtime.id) return;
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
			if (typeof text !== 'string' || !text.trim() || !config) return Promise.resolve(null);
			const modelKey =
				config.provider === 'openai' ? `${config.apiUrl}:${config.modelName || 'gpt-4o-mini'}` : '';
			const cacheKey = `${config.provider}:${modelKey}:${config.targetLang}:${text}`;
			const cached = translationCache.get(cacheKey);
			if (cached) return Promise.resolve(cached);

			return (async () => {
				await acquireTranslationSlot();
				try {
					const again = translationCache.get(cacheKey);
					if (again) return again;
					const result =
						config.provider === 'openai'
							? await translateOpenAI(text, config)
							: await translateGoogle(text, config.targetLang);
					if (result) translationCache.set(cacheKey, result);
					return result;
				} catch {
					return null;
				} finally {
					releaseTranslationSlot();
				}
			})();
		}
	});
});
