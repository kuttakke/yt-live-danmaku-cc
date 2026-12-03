import { describe, expect, it } from 'vitest';
import { type I18nKey, resolveLocale, SUPPORTED_LOCALES, t } from '../src/i18n';
import { zhCN } from '../src/i18n/locales/zh-CN';

describe('i18n', () => {
	it('provides non-empty translations for every key across all 5 locales', () => {
		const keys = Object.keys(zhCN) as I18nKey[];
		expect(SUPPORTED_LOCALES.map((l) => l.code)).toEqual(['zh-CN', 'en', 'ja', 'ko', 'ru']);
		for (const { code } of SUPPORTED_LOCALES) {
			for (const key of keys) {
				const value = t(key, undefined, code);
				expect(value.trim().length, `Missing ${code}:${key}`).toBeGreaterThan(0);
			}
		}
	});

	it('interpolates template parameters and resolves explicit locales', () => {
		expect(resolveLocale('ja')).toBe('ja');
		expect(resolveLocale('ru')).toBe('ru');
		expect(t('player.toggleBtn', { hotkey: 'Alt+D' }, 'en')).toBe('Toggle Danmaku (Alt+D)');
		expect(t('err.timeout', { sec: 15 }, 'zh-CN')).toBe('请求超时 (15s)');
	});
});
