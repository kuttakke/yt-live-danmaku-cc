import { browser } from 'wxt/browser';
import { setActiveLocale } from '../i18n';
import { type DanmakuConfig, DEFAULT_CONFIG } from '../types/config';

export const STORAGE_KEY = 'yt_canvas_danmaku_config_v1';

type Listener = (config: DanmakuConfig) => void;

export function deepMerge<T>(base: T, patch: unknown): T {
	if (!patch || typeof patch !== 'object') return structuredClone(base);
	const result = structuredClone(base) as Record<string, unknown>;
	for (const [key, val] of Object.entries(patch as Record<string, unknown>)) {
		if (!(key in result) || val === undefined || val === null) continue;
		const baseVal = result[key];
		if (Array.isArray(baseVal)) {
			if (Array.isArray(val)) {
				result[key] = structuredClone(val);
			}
		} else if (baseVal && typeof baseVal === 'object') {
			if (typeof val === 'object' && !Array.isArray(val)) {
				result[key] = deepMerge(baseVal, val);
			}
		} else if (typeof baseVal === 'number') {
			if (typeof val === 'number' && Number.isFinite(val)) {
				result[key] = val;
			}
		} else if (typeof val === typeof baseVal) {
			result[key] = val;
		}
	}
	return result as T;
}

export class ConfigStore {
	#config: DanmakuConfig = structuredClone(DEFAULT_CONFIG);
	#listeners = new Set<Listener>();
	#loaded = false;
	#storageListenerAttached = false;

	get current(): DanmakuConfig {
		return this.#config;
	}

	async load(): Promise<DanmakuConfig> {
		if (this.#loaded) return this.#config;
		try {
			const stored = await browser.storage.local.get(STORAGE_KEY);
			if (stored[STORAGE_KEY]) {
				this.#config = deepMerge(DEFAULT_CONFIG, stored[STORAGE_KEY]);
			}
		} catch {
			// Fallback to defaults in headless/test environments.
		}
		this.#loaded = true;
		setActiveLocale(this.#config.general.language);
		this.#attachStorageListener();
		return this.#config;
	}

	async update<K extends keyof DanmakuConfig>(
		section: K,
		patch: Partial<DanmakuConfig[K]>,
	): Promise<void> {
		this.#config = {
			...this.#config,
			[section]: {
				...this.#config[section],
				...patch,
			},
		};
		setActiveLocale(this.#config.general.language);
		this.#notify();
		await this.#persist();
	}

	async reset(): Promise<void> {
		this.#config = structuredClone(DEFAULT_CONFIG);
		setActiveLocale(this.#config.general.language);
		this.#notify();
		await this.#persist();
	}

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	#attachStorageListener(): void {
		if (this.#storageListenerAttached) return;
		try {
			if (typeof browser?.storage?.onChanged?.addListener !== 'function') return;
			this.#storageListenerAttached = true;
			browser.storage.onChanged.addListener((changes, areaName) => {
				if (areaName !== 'local') return;
				const nextRaw = changes[STORAGE_KEY]?.newValue;
				if (!nextRaw) return;
				const merged = deepMerge(DEFAULT_CONFIG, nextRaw);
				if (JSON.stringify(merged) === JSON.stringify(this.#config)) return;
				this.#config = merged;
				setActiveLocale(this.#config.general.language);
				this.#notify();
			});
		} catch {
			// Ignore outside extension context.
		}
	}

	#notify(): void {
		for (const listener of this.#listeners) {
			listener(this.#config);
		}
	}

	async #persist(): Promise<void> {
		try {
			await browser.storage.local.set({ [STORAGE_KEY]: this.#config });
		} catch {
			// Ignore storage errors outside extension context.
		}
	}
}

export const configStore = new ConfigStore();
