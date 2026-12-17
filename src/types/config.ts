import type { LanguageSetting } from '../i18n';

export type LayoutMode = 'dense' | 'random';
export type OverlapStrategy = 'drop' | 'fade' | 'fade-stagger' | 'stagger' | 'none';
export type EmojiMode = 'all' | 'label' | 'shortcut' | 'none';
export type MutedWordMode = 'off' | 'hide' | 'word' | 'char';
export type FetchMode = 'auto' | 'independent' | 'dependent';
export type RenderEngineMode = 'css' | 'canvas';
export type SimultaneousMode = 'all' | 'first' | 'merge';
export type TranslationProvider = 'google' | 'openai';
export type TranslationTiming = 'eager' | 'lazy';

export interface AppearanceConfig {
	fontSize: number;
	lineHeight: number;
	fontFamily: string;
	fontWeight: number;
	opacity: number;
	strokeWidth: number;
	strokeColor: string;
	strokeBlur: number;
	cardBgOpacity: number;
	maxWidthPercent: number;
}

export interface MotionConfig {
	/** Fixed duration across screen in seconds (used when speedMode === 'duration'). */
	durationSec: number;
	/** Fixed speed in px/sec (used when speedMode === 'speed'). */
	pxPerSec: number;
	speedMode: 'duration' | 'speed';
	/** Vertical area fraction of player height (0.25 ~ 1.0). */
	areaPercent: number;
	/** Explicit lane count (0 = auto by fontSize). */
	maxLines: number;
	layoutMode: LayoutMode;
	overlap: OverlapStrategy;
	fromBottom: boolean;
	reverseX: boolean;
	/** Maximum simultaneous active items (0 = unlimited). */
	limit: number;
	/** Scale font size and travel speed smoothly with player dimensions. */
	adaptiveScale: boolean;
}

export interface VisibilityConfig {
	normal: boolean;
	member: boolean;
	moderator: boolean;
	owner: boolean;
	verified: boolean;
	paidMessage: boolean;
	paidSticker: boolean;
	membership: boolean;
	gift: boolean;
	poll: boolean;
	showAuthorName: boolean;
	emojiMode: EmojiMode;
	colors: {
		normal: string;
		member: string;
		moderator: string;
		owner: string;
		verified: string;
		you: string;
	};
}

export interface FilterConfig {
	mutedMode: MutedWordMode;
	replacement: string;
	useRegexp: boolean;
	mutedWords: string[];
	mutedAuthors: string[];
	simultaneous: SimultaneousMode;
}

export interface TranslationConfig {
	enabled: boolean;
	targetLang: string;
	excludeLangs: string[];
	timing: TranslationTiming;
	showOriginal: boolean;
	prefixLang: boolean;
	provider: TranslationProvider;
	apiUrl: string;
	apiKey: string;
	modelName: string;
}

export interface GeneralConfig {
	enabled: boolean;
	language: LanguageSetting;
	renderEngine: RenderEngineMode;
	fetchModeLive: FetchMode;
	fetchModeReplay: FetchMode;
	pauseOnRightClick: boolean;
	timeShiftSec: number;
	hotkeyToggle: string;
	hotkeySettings: string;
	hotkeyPip: string;
}

export interface DanmakuConfig {
	general: GeneralConfig;
	appearance: AppearanceConfig;
	motion: MotionConfig;
	visibility: VisibilityConfig;
	filter: FilterConfig;
	translation: TranslationConfig;
}

export const DEFAULT_CONFIG: DanmakuConfig = {
	general: {
		enabled: true,
		language: 'auto',
		renderEngine: 'css',
		fetchModeLive: 'auto',
		fetchModeReplay: 'auto',
		pauseOnRightClick: true,
		timeShiftSec: 0,
		hotkeyToggle: 'Alt+D',
		hotkeySettings: 'Alt+S',
		hotkeyPip: 'Alt+P',
	},
	appearance: {
		fontSize: 28,
		lineHeight: 1.35,
		fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
		fontWeight: 600,
		opacity: 0.95,
		strokeWidth: 1,
		strokeColor: '#000000',
		strokeBlur: 1,
		cardBgOpacity: 0.82,
		maxWidthPercent: 85,
	},
	motion: {
		durationSec: 11,
		pxPerSec: 180,
		speedMode: 'duration',
		areaPercent: 100,
		maxLines: 0,
		layoutMode: 'dense',
		overlap: 'fade',
		fromBottom: false,
		reverseX: false,
		limit: 300,
		adaptiveScale: true,
	},
	visibility: {
		normal: true,
		member: true,
		moderator: true,
		owner: true,
		verified: true,
		paidMessage: true,
		paidSticker: true,
		membership: true,
		gift: true,
		poll: true,
		showAuthorName: false,
		emojiMode: 'all',
		colors: {
			normal: '#ffffff',
			member: '#4ade80',
			moderator: '#60a5fa',
			owner: '#facc15',
			verified: '#e2e8f0',
			you: '#fb923c',
		},
	},
	filter: {
		mutedMode: 'off',
		replacement: '***',
		useRegexp: false,
		mutedWords: [],
		mutedAuthors: [],
		simultaneous: 'all',
	},
	translation: {
		enabled: false,
		targetLang: 'zh-CN',
		excludeLangs: [],
		timing: 'eager',
		showOriginal: false,
		prefixLang: false,
		provider: 'google',
		apiUrl: '',
		apiKey: '',
		modelName: 'gpt-4o-mini',
	},
};
