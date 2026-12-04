import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { LRUCache } from '../core/lruCache';
import { isNewerVersion, type UpdateCheckResult } from '../core/version';
import type { TranslationConfig } from '../types/config';

interface TranslateRequest {
	type: 'translate';
	text: string;
	config: TranslationConfig;
}

interface NonceRequest {
	type: 'getNonce';
}

interface CheckUpdateRequest {
	type: 'checkUpdate';
	force?: boolean;
}

type BgRequest = TranslateRequest | NonceRequest | CheckUpdateRequest;

interface TranslateResponse {
	translated: string;
	sourceLang: string;
}

const TRANSLATE_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_TRANSLATIONS = 4;
const NONCE_KEY_PREFIX = 'ytcd_tab_nonce_';
const UPDATE_CACHE_KEY = 'yt_canvas_danmaku_update_cache_v1';
const UPDATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const GITHUB_LATEST_RELEASE_API =
	'https://api.github.com/repos/kuttakke/yt-live-danmaku-cc/releases/latest';
const GITHUB_RELEASES_PAGE = 'https://github.com/kuttakke/yt-live-danmaku-cc/releases';

const translationCache = new LRUCache<string, TranslateResponse>(1000);
const tabNonces = new Map<number, string>();
const pendingNonces = new Map<number, Promise<string>>();
let pendingUpdateCheck: Promise<UpdateCheckResult> | null = null;

async function getOrCreateTabNonce(tabId: number): Promise<string> {
	const cached = tabNonces.get(tabId);
	if (cached) return cached;

	const inflight = pendingNonces.get(tabId);
	if (inflight) return inflight;

	const task = (async () => {
		const storageKey = `${NONCE_KEY_PREFIX}${tabId}`;
		const sessionStorage = browser.storage?.session;
		if (sessionStorage) {
			try {
				const stored = await sessionStorage.get(storageKey);
				const existing = stored[storageKey];
				if (typeof existing === 'string' && existing) {
					tabNonces.set(tabId, existing);
					return existing;
				}
			} catch {
				// Fallback to in-memory nonce when session storage is unavailable.
			}
		}

		const nonce = crypto.randomUUID();
		tabNonces.set(tabId, nonce);
		if (sessionStorage) {
			try {
				await sessionStorage.set({ [storageKey]: nonce });
			} catch {
				// Ignore session storage write errors.
			}
		}
		return nonce;
	})();

	pendingNonces.set(tabId, task);
	try {
		return await task;
	} finally {
		pendingNonces.delete(tabId);
	}
}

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

async function fetchLatestReleaseFromApi(): Promise<{
	latestVersion: string;
	releaseUrl: string;
	publishedAt?: string;
}> {
	const res = await fetchWithTimeout(
		GITHUB_LATEST_RELEASE_API,
		{
			headers: {
				Accept: 'application/vnd.github+json',
			},
		},
		8_000,
	);
	if (!res.ok) {
		throw new Error(`HTTP ${res.status}`);
	}
	const data = (await res.json()) as {
		tag_name?: string;
		html_url?: string;
		published_at?: string;
	};
	const rawTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
	const latestVersion = rawTag.replace(/^v/i, '');
	if (!latestVersion) {
		throw new Error('Invalid release tag');
	}
	const releaseUrl =
		typeof data.html_url === 'string' && data.html_url.startsWith('https://github.com/')
			? data.html_url
			: GITHUB_RELEASES_PAGE;
	return {
		latestVersion,
		releaseUrl,
		publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
	};
}

async function fetchLatestReleaseFromRedirect(): Promise<{
	latestVersion: string;
	releaseUrl: string;
}> {
	const res = await fetchWithTimeout(`${GITHUB_RELEASES_PAGE}/latest`, {}, 8_000);
	const match = res.url.match(/\/releases\/tag\/v?([^/?#]+)/i);
	const latestVersion = match?.[1]?.trim();
	if (!latestVersion) {
		throw new Error(`HTTP ${res.status}`);
	}
	return {
		latestVersion,
		releaseUrl: res.url.startsWith('https://github.com/') ? res.url : GITHUB_RELEASES_PAGE,
	};
}

async function checkForUpdates(force = false): Promise<UpdateCheckResult> {
	const currentVersion = browser.runtime.getManifest().version || '0.0.0';

	if (!force) {
		try {
			const stored = await browser.storage.local.get(UPDATE_CACHE_KEY);
			const cached = stored[UPDATE_CACHE_KEY] as UpdateCheckResult | undefined;
			if (
				cached &&
				cached.status !== 'error' &&
				cached.currentVersion === currentVersion &&
				Date.now() - cached.checkedAt < UPDATE_CACHE_TTL_MS
			) {
				return cached;
			}
		} catch {
			// Ignore storage read errors and proceed to fetch.
		}
	}

	if (pendingUpdateCheck) return pendingUpdateCheck;

	const task = (async (): Promise<UpdateCheckResult> => {
		const checkedAt = Date.now();
		try {
			let release: { latestVersion: string; releaseUrl: string; publishedAt?: string };
			try {
				release = await fetchLatestReleaseFromApi();
			} catch (apiErr) {
				try {
					release = await fetchLatestReleaseFromRedirect();
				} catch {
					throw apiErr;
				}
			}
			const result: UpdateCheckResult = {
				status: isNewerVersion(release.latestVersion, currentVersion)
					? 'update_available'
					: 'up_to_date',
				currentVersion,
				latestVersion: release.latestVersion,
				releaseUrl: release.releaseUrl,
				publishedAt: release.publishedAt,
				checkedAt,
			};
			try {
				await browser.storage.local.set({ [UPDATE_CACHE_KEY]: result });
			} catch {
				// Ignore storage write errors.
			}
			return result;
		} catch (err) {
			return {
				status: 'error',
				currentVersion,
				checkedAt,
				error: err instanceof Error ? err.message : 'Network error',
			};
		}
	})();

	pendingUpdateCheck = task;
	try {
		return await task;
	} finally {
		pendingUpdateCheck = null;
	}
}

export default defineBackground(() => {
	browser.tabs.onRemoved.addListener((tabId) => {
		tabNonces.delete(tabId);
		void browser.storage?.session?.remove(`${NONCE_KEY_PREFIX}${tabId}`).catch(() => {});
	});

	browser.runtime.onMessage.addListener((rawMsg: unknown, sender) => {
		if (sender.id && sender.id !== browser.runtime.id) return;
		const msg = rawMsg as BgRequest | undefined;
		if (!msg || typeof msg !== 'object') return;

		if (msg.type === 'getNonce') {
			const tabId = sender.tab?.id;
			if (tabId === undefined) return Promise.resolve({ nonce: '' });
			return getOrCreateTabNonce(tabId).then((nonce) => ({ nonce }));
		}

		if (msg.type === 'checkUpdate') {
			return checkForUpdates(Boolean(msg.force));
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
