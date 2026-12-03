import { en } from './locales/en';
import { ja } from './locales/ja';
import { ko } from './locales/ko';
import { ru } from './locales/ru';
import { type I18nKey, type I18nMessages, zhCN } from './locales/zh-CN';

export type { I18nKey, I18nMessages };

export type LocaleCode = 'zh-CN' | 'en' | 'ja' | 'ko' | 'ru';
export type LanguageSetting = 'auto' | LocaleCode;

export const SUPPORTED_LOCALES: ReadonlyArray<{ code: LocaleCode; nativeName: string }> = [
	{ code: 'zh-CN', nativeName: '简体中文' },
	{ code: 'en', nativeName: 'English' },
	{ code: 'ja', nativeName: '日本語' },
	{ code: 'ko', nativeName: '한국어' },
	{ code: 'ru', nativeName: 'Русский' },
];

const DICTIONARIES: Record<LocaleCode, I18nMessages> = {
	'zh-CN': zhCN,
	en,
	ja,
	ko,
	ru,
};

let activeLocale: LocaleCode = detectBrowserLocale();

export function detectBrowserLocale(): LocaleCode {
	const candidates: string[] = [];
	if (typeof navigator !== 'undefined') {
		if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
		if (navigator.language) candidates.push(navigator.language);
	}
	if (typeof document !== 'undefined' && document.documentElement?.lang) {
		candidates.push(document.documentElement.lang);
	}

	for (const raw of candidates) {
		const norm = raw.trim().toLowerCase();
		if (norm.startsWith('zh')) return 'zh-CN';
		if (norm.startsWith('ja')) return 'ja';
		if (norm.startsWith('ko')) return 'ko';
		if (norm.startsWith('ru')) return 'ru';
		if (norm.startsWith('en')) return 'en';
	}
	return 'en';
}

export function resolveLocale(setting: LanguageSetting): LocaleCode {
	if (setting === 'auto') return detectBrowserLocale();
	return setting in DICTIONARIES ? setting : 'en';
}

export function setActiveLocale(setting: LanguageSetting): LocaleCode {
	activeLocale = resolveLocale(setting);
	return activeLocale;
}

export function getActiveLocale(): LocaleCode {
	return activeLocale;
}

export function t(
	key: I18nKey,
	params?: Record<string, string | number>,
	locale: LocaleCode = activeLocale,
): string {
	const dict = DICTIONARIES[locale] ?? DICTIONARIES.en;
	let template = dict[key] ?? DICTIONARIES.en[key] ?? key;
	if (params) {
		for (const [k, v] of Object.entries(params)) {
			template = template.replaceAll(`{${k}}`, String(v));
		}
	}
	return template;
}
