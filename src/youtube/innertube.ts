import { t } from '../i18n';

async function sha1Hex(input: string): Promise<string> {
	const data = new TextEncoder().encode(input);
	const digest = await crypto.subtle.digest('SHA-1', data);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const COOKIE_PATTERNS = new Map<string, RegExp>([
	['SAPISID', /(?:^|;\s*)SAPISID=([^;]+)/],
	['__Secure-3PAPISID', /(?:^|;\s*)__Secure-3PAPISID=([^;]+)/],
]);

function getCookie(name: string): string | null {
	const pattern = COOKIE_PATTERNS.get(name) ?? new RegExp(`(?:^|;\\s*)${name}=([^;]+)`);
	const match = document.cookie.match(pattern);
	return match?.[1] ?? null;
}

async function buildSapisidAuthHeader(origin: string): Promise<string | null> {
	const sapisid = getCookie('SAPISID') ?? getCookie('__Secure-3PAPISID');
	if (!sapisid) return null;
	const timestamp = Math.floor(Date.now() / 1000);
	const hash = await sha1Hex(`${timestamp} ${sapisid} ${origin}`);
	return `SAPISIDHASH ${timestamp}_${hash}`;
}

const FALLBACK_CLIENT_VERSION = '2.20260101.00.00';
let cachedClientVersion: string | null = null;

function resolveClientVersion(): string {
	if (cachedClientVersion) return cachedClientVersion;
	try {
		const win = window as unknown as {
			ytcfg?: { get?: (key: string) => unknown; data_?: Record<string, unknown> };
		};
		const fromApi = win.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION');
		if (typeof fromApi === 'string' && fromApi) {
			cachedClientVersion = fromApi;
			return fromApi;
		}
		const fromData = win.ytcfg?.data_?.INNERTUBE_CLIENT_VERSION;
		if (typeof fromData === 'string' && fromData) {
			cachedClientVersion = fromData;
			return fromData;
		}
	} catch {
		// Ignore cross-world access errors.
	}
	return FALLBACK_CLIENT_VERSION;
}

export async function fetchInnerTube<T = Record<string, unknown>>(
	endpoint: string,
	payload: Record<string, unknown>,
	signal?: AbortSignal,
	timeoutMs = 15_000,
): Promise<T> {
	const url = new URL(endpoint, location.origin);
	url.searchParams.set('prettyPrint', 'false');
	const clientVersion = resolveClientVersion();

	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'X-Youtube-Client-Name': '1',
		'X-Youtube-Client-Version': clientVersion,
	};

	const auth = await buildSapisidAuthHeader(location.origin);
	if (auth) headers.Authorization = auth;

	const body = {
		context: {
			client: {
				clientName: 'WEB',
				clientVersion,
				hl: document.documentElement.lang || navigator.language || 'en',
			},
		},
		...payload,
	};

	const timeoutCtrl = new AbortController();
	let timedOut = false;
	const timer =
		timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					timeoutCtrl.abort();
				}, timeoutMs)
			: null;

	const onCallerAbort = () => timeoutCtrl.abort();
	if (signal) {
		if (signal.aborted) {
			if (timer) clearTimeout(timer);
			timeoutCtrl.abort();
		} else {
			signal.addEventListener('abort', onCallerAbort, { once: true });
		}
	}

	try {
		const res = await fetch(url.toString(), {
			method: 'POST',
			credentials: 'include',
			headers,
			body: JSON.stringify(body),
			signal: timeoutCtrl.signal,
		});
		if (!res.ok) {
			throw new Error(`HTTP ${res.status}`);
		}
		return (await res.json()) as T;
	} catch (err) {
		if (timedOut && !signal?.aborted) {
			throw new Error(t('err.timeout', { sec: Math.round(timeoutMs / 1000) }));
		}
		throw err;
	} finally {
		if (timer) clearTimeout(timer);
		signal?.removeEventListener('abort', onCallerAbort);
	}
}
