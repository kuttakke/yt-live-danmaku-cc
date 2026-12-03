import { browser } from 'wxt/browser';
import { setActiveLocale } from '../i18n';
import { type DanmakuConfig, DEFAULT_CONFIG } from '../types/config';

const STORAGE_KEY = 'yt_canvas_danmaku_config_v1';

type Listener = (config: DanmakuConfig) => void;

function deepMerge<T>(base: T, patch: unknown): T {
	if (!patch || typeof patch !== 'object') return structuredClone(base);
	const result = structuredClone(base) as Record<string, unknown>;
	for (const [key, val] of Object.entries(patch as Record<string, unknown>)) {
		if (!(key in result) || val === undefined) continue;
		const baseVal = result[key];
		if (
			baseVal &&
			typeof baseVal === 'object' &&
			!Array.isArray(baseVal) &&
			val &&
			typeof val === 'object' &&
			!Array.isArray(val)
		) {
			result[key] = deepMerge(baseVal, val);
		} else {
			result[key] = structuredClone(val);
		}
	}
	return result as T;
}

export class ConfigStore {
	#config: DanmakuConfig = structuredClone(DEFAULT_CONFIG);
	#listeners = new Set<Listener>();
	#loaded = false;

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
