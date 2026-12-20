import { useEffect, useRef, useState } from 'preact/hooks';
import { browser } from 'wxt/browser';
import changelogRaw from '../../CHANGELOG.md?raw';
import pkg from '../../package.json';
import { parseChangelog } from '../core/changelog';
import type { UpdateCheckResult } from '../core/version';
import {
	type I18nKey,
	type LanguageSetting,
	type LocaleCode,
	resolveLocale,
	SUPPORTED_LOCALES,
	t,
} from '../i18n';
import type {
	DanmakuConfig,
	EmojiMode,
	FetchMode,
	LayoutMode,
	MutedWordMode,
	OverlapStrategy,
	RenderEngineMode,
	SimultaneousMode,
	TranslationProvider,
} from '../types/config';
import { type ChatConnectionStatus, resolveStatusMessage } from '../youtube/chatFetcher';
import {
	AppearancePreview,
	MotionLayoutPreview,
	SETTINGS_PREVIEW_STYLES,
	TranslationPreview,
} from './SettingsPreviews';
import { UI_THEME_TOKENS } from './theme';

type TabId = 'appearance' | 'motion' | 'filter' | 'translation' | 'general' | 'about';

const REPO_URL = 'https://github.com/kuttakke/yt-live-danmaku-cc';
const RELEASES_URL = `${REPO_URL}/releases`;
const ISSUES_URL = `${REPO_URL}/issues`;
const CHANGELOG_URL = `${REPO_URL}/blob/main/CHANGELOG.md`;
const RECENT_RELEASES = parseChangelog(changelogRaw, 3);

interface SettingsPanelProps {
	config: DanmakuConfig;
	connectionStatus?: ChatConnectionStatus;
	onUpdate: <K extends keyof DanmakuConfig>(section: K, patch: Partial<DanmakuConfig[K]>) => void;
	onReset: () => void;
	onClose: () => void;
	onClearScreen: () => void;
	onSendTestDanmaku?: () => void;
	onRetryConnection?: () => void;
}

const TABS: Array<{ id: TabId; labelKey: I18nKey }> = [
	{ id: 'appearance', labelKey: 'tab.appearance' },
	{ id: 'motion', labelKey: 'tab.motion' },
	{ id: 'filter', labelKey: 'tab.filter' },
	{ id: 'translation', labelKey: 'tab.translation' },
	{ id: 'general', labelKey: 'tab.general' },
	{ id: 'about', labelKey: 'tab.about' },
];

export const SETTINGS_STYLES = `
${UI_THEME_TOKENS}
.backdrop {
	position: fixed;
	inset: 0;
	z-index: 2147483645;
	display: flex;
	align-items: center;
	justify-content: center;
	background: var(--ytcd-bg-backdrop);
	overscroll-behavior: contain;
}
.panel {
	width: min(600px, 94vw);
	max-height: min(680px, 88vh);
	background: var(--ytcd-bg-panel);
	border: 1px solid var(--ytcd-border-strong);
	border-radius: var(--ytcd-radius-lg);
	box-shadow: 0 24px 64px rgba(0, 0, 0, 0.68), 0 0 0 1px rgba(255, 255, 255, 0.03) inset;
	display: flex;
	flex-direction: column;
	overflow: hidden;
	contain: layout style;
	animation: ytcd-modal-in var(--ytcd-dur-med) var(--ytcd-ease) both;
}
.header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	padding: 14px 20px 12px;
	flex-shrink: 0;
}
.brand {
	display: flex;
	align-items: center;
	gap: 10px;
	min-width: 0;
}
.brand-mark {
	width: 22px;
	height: 22px;
	flex-shrink: 0;
	border-radius: var(--ytcd-radius-sm);
}
.brand-title {
	margin: 0;
	font-size: var(--ytcd-text-brand);
	font-weight: 700;
	letter-spacing: -0.02em;
	color: var(--ytcd-text-primary);
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.icon-close {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 30px;
	height: 30px;
	border: none;
	border-radius: var(--ytcd-radius-sm);
	background: transparent;
	color: var(--ytcd-text-muted);
	cursor: pointer;
	flex-shrink: 0;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.icon-close:hover {
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-primary);
}
.icon-close:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.tabs {
	display: flex;
	align-items: stretch;
	gap: 4px;
	padding: 0 20px;
	border-bottom: 1px solid var(--ytcd-border-subtle);
	overflow-x: auto;
	scrollbar-width: none;
	flex-shrink: 0;
}
.tabs::-webkit-scrollbar { display: none; }
.tab {
	position: relative;
	border: none;
	background: transparent;
	color: var(--ytcd-text-muted);
	font-family: inherit;
	font-size: var(--ytcd-text-body);
	font-weight: 500;
	padding: 9px 10px 10px;
	cursor: pointer;
	white-space: nowrap;
	transition: color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.tab:hover {
	color: var(--ytcd-text-primary);
}
.tab.active {
	color: var(--ytcd-text-primary);
	font-weight: 600;
}
.tab.active::after {
	content: '';
	position: absolute;
	left: 6px;
	right: 6px;
	bottom: 0;
	height: 2px;
	border-radius: 2px 2px 0 0;
	background: var(--ytcd-accent);
}
.tab:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: -2px;
	border-radius: var(--ytcd-radius-sm);
}
.tab-dot {
	display: inline-block;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--ytcd-accent-hover);
	margin-left: 5px;
	vertical-align: middle;
}
.content {
	padding: 18px 20px 20px;
	overflow-y: auto;
	overflow-x: hidden;
	overscroll-behavior: contain;
	display: flex;
	flex-direction: column;
	gap: 18px;
	flex: 1;
	min-height: 0;
}
@supports not selector(::-webkit-scrollbar) {
	.content {
		scrollbar-width: thin;
		scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
	}
}
.content::-webkit-scrollbar {
	width: 6px;
}
.content::-webkit-scrollbar-track {
	background: transparent;
}
.content::-webkit-scrollbar-thumb {
	background: rgba(255, 255, 255, 0.16);
	border-radius: 999px;
}
.content::-webkit-scrollbar-thumb:hover {
	background: rgba(255, 255, 255, 0.28);
}
.group {
	display: flex;
	flex-direction: column;
	gap: 12px;
}
.group + .group {
	padding-top: 18px;
	border-top: 1px solid var(--ytcd-border-subtle);
}
.group-title {
	margin: 0;
	font-size: var(--ytcd-text-heading);
	font-weight: 600;
	letter-spacing: -0.015em;
	color: var(--ytcd-text-primary);
}
.group-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}
.row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 16px;
	min-height: 32px;
	font-size: var(--ytcd-text-body);
	color: var(--ytcd-text-primary);
}
.row-label {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
}
.hint {
	font-size: var(--ytcd-text-sm);
	line-height: 1.45;
	color: var(--ytcd-text-muted);
}
.slider-wrap {
	display: flex;
	align-items: center;
	gap: 12px;
	min-width: 216px;
	flex-shrink: 0;
}
.slider-wrap input[type="range"] {
	flex: 1;
	appearance: none;
	height: 4px;
	border-radius: 999px;
	background: var(--ytcd-bg-control-hover);
	cursor: pointer;
}
.slider-wrap input[type="range"]::-webkit-slider-thumb {
	appearance: none;
	width: 14px;
	height: 14px;
	border-radius: 50%;
	background: var(--ytcd-text-primary);
	border: 2px solid var(--ytcd-accent);
	box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
	transition: transform var(--ytcd-dur-fast) var(--ytcd-ease);
}
.slider-wrap input[type="range"]::-webkit-slider-thumb:hover {
	transform: scale(1.14);
}
.slider-wrap input[type="range"]::-moz-range-track {
	height: 4px;
	border-radius: 999px;
	background: var(--ytcd-bg-control-hover);
}
.slider-wrap input[type="range"]::-moz-range-thumb {
	width: 14px;
	height: 14px;
	border-radius: 50%;
	background: var(--ytcd-text-primary);
	border: 2px solid var(--ytcd-accent);
	box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
}
.slider-wrap input[type="range"]:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 4px;
}
.val {
	min-width: 52px;
	text-align: right;
	font-variant-numeric: tabular-nums;
	font-size: var(--ytcd-text-sm);
	color: var(--ytcd-text-secondary);
}
.color-field {
	display: inline-flex;
	align-items: center;
	gap: 8px;
}
.color-hex {
	font-size: var(--ytcd-text-sm);
	font-variant-numeric: tabular-nums;
	color: var(--ytcd-text-muted);
}
.color-swatch {
	width: 28px;
	height: 28px;
	padding: 0;
	border: 1px solid var(--ytcd-border-strong);
	border-radius: var(--ytcd-radius-sm);
	background: transparent;
	cursor: pointer;
	overflow: hidden;
	transition: border-color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.color-swatch:hover {
	border-color: var(--ytcd-border-hover);
}
.color-swatch:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.color-swatch::-webkit-color-swatch-wrapper,
.color-dot::-webkit-color-swatch-wrapper {
	padding: 0;
}
.color-swatch::-webkit-color-swatch {
	border: none;
	border-radius: 4px;
}
.color-swatch::-moz-color-swatch {
	border: none;
	border-radius: 4px;
}
.seg {
	display: inline-flex;
	flex-shrink: 0;
	background: var(--ytcd-bg-control);
	border-radius: var(--ytcd-radius-sm);
	padding: 2px;
	border: 1px solid var(--ytcd-border-subtle);
}
.seg button {
	border: none;
	background: transparent;
	color: var(--ytcd-text-muted);
	font-family: inherit;
	font-size: var(--ytcd-text-body);
	font-weight: 500;
	padding: 4px 11px;
	border-radius: 4px;
	cursor: pointer;
	white-space: nowrap;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.seg button:hover {
	color: var(--ytcd-text-primary);
}
.seg button.active {
	background: var(--ytcd-accent);
	color: #ffffff;
	font-weight: 600;
}
.seg button:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 1px;
}
.btn {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 6px;
	height: 32px;
	border: 1px solid var(--ytcd-border-strong);
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-primary);
	font-family: inherit;
	font-size: var(--ytcd-text-body);
	font-weight: 500;
	padding: 0 12px;
	border-radius: var(--ytcd-radius-sm);
	cursor: pointer;
	white-space: nowrap;
	text-decoration: none;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), border-color var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.btn:hover:not(:disabled) {
	background: var(--ytcd-bg-control-hover);
	border-color: var(--ytcd-border-hover);
}
.btn:disabled {
	opacity: 0.55;
	cursor: default;
}
.btn:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.btn.ghost {
	height: 28px;
	padding: 0 10px;
	border-color: transparent;
	background: transparent;
	color: var(--ytcd-text-secondary);
}
.btn.ghost:hover:not(:disabled) {
	background: var(--ytcd-bg-control);
	border-color: var(--ytcd-border-subtle);
	color: var(--ytcd-text-primary);
}
.btn.primary {
	border-color: var(--ytcd-accent);
	background: var(--ytcd-accent);
	color: #ffffff;
	font-weight: 600;
}
.btn.primary:hover:not(:disabled) {
	background: var(--ytcd-accent-hover);
	border-color: var(--ytcd-accent-hover);
}
.btn.danger {
	border-color: var(--ytcd-accent-border);
	background: transparent;
	color: var(--ytcd-accent-text);
}
.btn.danger:hover:not(:disabled) {
	background: var(--ytcd-accent-soft);
	border-color: var(--ytcd-accent);
	color: #ffffff;
}
.btn.danger.confirm {
	background: var(--ytcd-accent);
	border-color: var(--ytcd-accent);
	color: #ffffff;
	font-weight: 600;
}
.switch {
	position: relative;
	width: 36px;
	height: 20px;
	appearance: none;
	background: var(--ytcd-bg-control-hover);
	border: 1px solid var(--ytcd-border-strong);
	border-radius: 999px;
	cursor: pointer;
	flex-shrink: 0;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), border-color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.switch::after {
	content: '';
	position: absolute;
	top: 2px;
	left: 2px;
	width: 14px;
	height: 14px;
	border-radius: 50%;
	background: var(--ytcd-text-primary);
	transition: transform var(--ytcd-dur-fast) var(--ytcd-ease);
}
.switch:checked {
	background: var(--ytcd-accent);
	border-color: var(--ytcd-accent);
}
.switch:checked::after {
	transform: translateX(16px);
}
.switch:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.sr-only {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0, 0, 0, 0);
	white-space: nowrap;
	border: 0;
}
.role-grid {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
	gap: 8px;
}
.role-item {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 7px 10px;
	border-radius: var(--ytcd-radius-sm);
	background: var(--ytcd-bg-elevated);
	border: 1px solid var(--ytcd-border-subtle);
	transition: border-color var(--ytcd-dur-fast) var(--ytcd-ease), background var(--ytcd-dur-fast) var(--ytcd-ease);
}
.role-item.on {
	border-color: var(--ytcd-border-strong);
	background: var(--ytcd-bg-control);
}
.role-toggle {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	flex: 1;
	min-width: 0;
	cursor: pointer;
	user-select: none;
	font-size: var(--ytcd-text-body);
	color: var(--ytcd-text-muted);
}
.role-item.on .role-toggle {
	color: var(--ytcd-text-primary);
}
.role-toggle:focus-within {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 3px;
	border-radius: 4px;
}
.check-box {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 15px;
	height: 15px;
	border-radius: 4px;
	border: 1px solid var(--ytcd-border-hover);
	background: var(--ytcd-bg-stage);
	color: transparent;
	flex-shrink: 0;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), border-color var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.role-item.on .check-box,
.toggle-pill.on .check-box {
	background: var(--ytcd-accent);
	border-color: var(--ytcd-accent);
	color: #ffffff;
}
.color-dot {
	width: 18px;
	height: 18px;
	padding: 0;
	border-radius: 50%;
	border: 1px solid rgba(255, 255, 255, 0.28);
	background: transparent;
	cursor: pointer;
	overflow: hidden;
	flex-shrink: 0;
	transition: transform var(--ytcd-dur-fast) var(--ytcd-ease), opacity var(--ytcd-dur-fast) var(--ytcd-ease);
}
.color-dot:hover {
	transform: scale(1.1);
}
.color-dot:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.role-item:not(.on) .color-dot {
	opacity: 0.45;
}
.color-dot::-webkit-color-swatch,
.color-dot::-moz-color-swatch {
	border: none;
	border-radius: 50%;
}
.toggle-pills {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
}
.toggle-pill {
	display: inline-flex;
	align-items: center;
	gap: 7px;
	padding: 6px 11px;
	border-radius: var(--ytcd-radius-sm);
	background: var(--ytcd-bg-elevated);
	border: 1px solid var(--ytcd-border-subtle);
	font-size: var(--ytcd-text-body);
	color: var(--ytcd-text-muted);
	cursor: pointer;
	user-select: none;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), border-color var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.toggle-pill:hover {
	border-color: var(--ytcd-border-strong);
	color: var(--ytcd-text-primary);
}
.toggle-pill.on {
	border-color: var(--ytcd-border-strong);
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-primary);
}
.toggle-pill:focus-within {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
input[type="text"], input[type="password"], input[type="number"], select, textarea {
	background: var(--ytcd-bg-control);
	border: 1px solid var(--ytcd-border-strong);
	border-radius: var(--ytcd-radius-sm);
	color: var(--ytcd-text-primary);
	font-family: inherit;
	font-size: var(--ytcd-text-body);
	padding: 0 10px;
	height: 32px;
	transition: border-color var(--ytcd-dur-fast) var(--ytcd-ease), box-shadow var(--ytcd-dur-fast) var(--ytcd-ease);
}
input[type="text"], input[type="password"] {
	width: 220px;
	max-width: 100%;
}
input[type="number"] {
	width: 112px;
	font-variant-numeric: tabular-nums;
}
select {
	appearance: none;
	min-width: 152px;
	max-width: 236px;
	padding-right: 28px;
	cursor: pointer;
	text-overflow: ellipsis;
	background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12' fill='none'%3E%3Cpath d='M3 4.5L6 7.5L9 4.5' stroke='%23c8c8d0' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
	background-repeat: no-repeat;
	background-position: right 9px center;
}
select option {
	background: var(--ytcd-bg-elevated);
	color: var(--ytcd-text-primary);
}
textarea {
	width: 100%;
	height: auto;
	min-height: 82px;
	padding: 8px 10px;
	line-height: 1.5;
	resize: vertical;
}
input[type="text"]:focus-visible,
input[type="password"]:focus-visible,
input[type="number"]:focus-visible,
select:focus-visible,
textarea:focus-visible {
	outline: none;
	border-color: var(--ytcd-accent);
	box-shadow: 0 0 0 2px var(--ytcd-accent-soft);
}
.muted-authors-list {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}
.muted-author-item {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 4px 9px;
	border-radius: var(--ytcd-radius-sm);
	background: var(--ytcd-bg-elevated);
	border: 1px solid var(--ytcd-border-subtle);
	font-size: var(--ytcd-text-sm);
	color: var(--ytcd-text-secondary);
	max-width: 100%;
}
.muted-author-id {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	max-width: 190px;
}
.muted-author-rm {
	border: none;
	background: transparent;
	color: var(--ytcd-accent-text);
	cursor: pointer;
	font-size: var(--ytcd-text-body);
	line-height: 1;
	padding: 0 2px;
	border-radius: 3px;
	transition: color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.muted-author-rm:hover {
	color: #ffffff;
}
.muted-author-rm:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 1px;
}
.about-hero {
	display: flex;
	align-items: flex-start;
	gap: 14px;
}
.about-icon {
	width: 48px;
	height: 48px;
	flex-shrink: 0;
	border-radius: var(--ytcd-radius-md);
}
.about-meta {
	display: flex;
	flex-direction: column;
	gap: 6px;
	min-width: 0;
}
.about-title-row {
	display: flex;
	align-items: baseline;
	flex-wrap: wrap;
	gap: 8px;
}
.about-title {
	margin: 0;
	font-size: var(--ytcd-text-heading);
	font-weight: 700;
	letter-spacing: -0.015em;
	color: var(--ytcd-text-primary);
}
.about-meta-line {
	font-size: var(--ytcd-text-sm);
	font-variant-numeric: tabular-nums;
	color: var(--ytcd-text-muted);
}
.about-desc {
	font-size: var(--ytcd-text-body);
	line-height: 1.55;
	color: var(--ytcd-text-secondary);
	max-width: 58ch;
	margin: 0;
}
.about-links {
	display: flex;
	flex-wrap: wrap;
	gap: 16px;
	margin-top: 4px;
}
.text-link {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	color: var(--ytcd-text-secondary);
	font-size: var(--ytcd-text-body);
	font-weight: 500;
	text-decoration: none;
	border-radius: 4px;
	transition: color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.text-link:hover {
	color: var(--ytcd-text-primary);
	text-decoration: underline;
	text-underline-offset: 3px;
}
.text-link:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.update-actions {
	display: flex;
	align-items: center;
	gap: 8px;
	flex-shrink: 0;
}
.update-status {
	font-size: var(--ytcd-text-body);
	font-weight: 600;
	color: var(--ytcd-text-primary);
}
.update-status.ok { color: var(--ytcd-ok); }
.update-status.new { color: var(--ytcd-accent-text); }
.update-status.err { color: var(--ytcd-warn); }
.release-list-wrap {
	display: flex;
	flex-direction: column;
}
.release-item {
	display: flex;
	flex-direction: column;
	gap: 8px;
	padding: 12px 0;
}
.release-item:first-child {
	padding-top: 2px;
}
.release-item:last-child {
	padding-bottom: 0;
}
.release-item + .release-item {
	border-top: 1px solid var(--ytcd-border-subtle);
}
.release-head {
	display: flex;
	align-items: baseline;
	justify-content: space-between;
	gap: 8px;
}
.release-ver {
	font-size: var(--ytcd-text-body);
	font-weight: 700;
	font-variant-numeric: tabular-nums;
	color: var(--ytcd-text-primary);
}
.release-date {
	font-size: var(--ytcd-text-sm);
	font-variant-numeric: tabular-nums;
	color: var(--ytcd-text-muted);
}
.release-sec-title {
	font-size: var(--ytcd-text-sm);
	font-weight: 600;
	color: var(--ytcd-accent-text);
	margin-bottom: 4px;
}
.release-list {
	margin: 0;
	padding-left: 16px;
	display: flex;
	flex-direction: column;
	gap: 4px;
	font-size: var(--ytcd-text-body);
	line-height: 1.5;
	color: var(--ytcd-text-secondary);
}
.release-list strong {
	color: var(--ytcd-text-primary);
	font-weight: 600;
}
.release-list code {
	font-family: var(--ytcd-font-mono);
	font-size: var(--ytcd-text-sm);
	padding: 1px 5px;
	border-radius: 4px;
	background: var(--ytcd-bg-control);
	border: 1px solid var(--ytcd-border-subtle);
	color: var(--ytcd-text-primary);
}
.footer {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	padding: 10px 20px;
	border-top: 1px solid var(--ytcd-border-subtle);
	background: var(--ytcd-bg-panel);
	flex-shrink: 0;
}
.footer-status {
	display: inline-flex;
	align-items: center;
	gap: 7px;
	font-size: var(--ytcd-text-sm);
	color: var(--ytcd-text-muted);
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.footer-dot {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	flex-shrink: 0;
	background: var(--ytcd-text-muted);
}
.footer-dot.ok { background: var(--ytcd-ok); }
.footer-dot.warn { background: var(--ytcd-warn); }
.footer-dot.err { background: var(--ytcd-err); }
.footer-dot.info { background: var(--ytcd-info); }
.footer-actions {
	display: flex;
	align-items: center;
	gap: 6px;
	flex-shrink: 0;
}
@media (max-width: 520px) {
	.header {
		padding: 12px 16px 10px;
	}
	.tabs {
		padding: 0 16px;
	}
	.content {
		padding: 14px 16px 16px;
	}
	.preview-sticky {
		margin: -14px 0 0;
		padding: 12px 0 12px;
	}
	.row {
		flex-wrap: wrap;
		gap: 8px;
	}
	.slider-wrap {
		min-width: 0;
		width: 100%;
	}
	input[type="text"], input[type="password"], select {
		width: 100%;
		max-width: 100%;
	}
	.footer {
		padding: 10px 16px;
		flex-wrap: wrap;
	}
}
${SETTINGS_PREVIEW_STYLES}
`;

function renderInlineMarkdown(text: string) {
	const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
	if (parts.length === 1) return text;
	return parts.map((part, idx) => {
		if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
			return <code key={`${idx}-${part}`}>{part.slice(1, -1)}</code>;
		}
		if (part.length >= 4 && part.startsWith('**') && part.endsWith('**')) {
			return <strong key={`${idx}-${part}`}>{part.slice(2, -2)}</strong>;
		}
		return part;
	});
}

function formatStatusLabel(status: ChatConnectionStatus | undefined, locale: LocaleCode): string {
	if (!status) return t('status.unknown', undefined, locale);
	const resolved = resolveStatusMessage(status, locale);
	const kindLabel =
		status.kind === 'replay'
			? t('status.kindReplay', undefined, locale)
			: status.kind === 'live'
				? t('status.kindLive', undefined, locale)
				: '';
	switch (status.phase) {
		case 'connected':
			return (
				resolved ||
				(kindLabel
					? t('status.connectedKind', { kind: kindLabel }, locale)
					: t('status.connected', undefined, locale))
			);
		case 'connecting':
			return resolved || t('status.connecting', undefined, locale);
		case 'slow':
			return resolved || t('status.slow', undefined, locale);
		case 'retrying':
			return resolved || t('status.retrying', undefined, locale);
		case 'error':
			return resolved || t('status.error', undefined, locale);
		case 'no_chat':
			return resolved || t('status.noChat', undefined, locale);
		case 'ended':
			return resolved || t('status.ended', undefined, locale);
		case 'dependent_waiting':
			return resolved || t('status.dependentWaiting', undefined, locale);
		default:
			return t('status.idle', undefined, locale);
	}
}

function statusToneClass(status: ChatConnectionStatus | undefined): string {
	if (!status) return '';
	switch (status.phase) {
		case 'connected':
			return 'ok';
		case 'slow':
		case 'retrying':
		case 'connecting':
			return 'warn';
		case 'error':
			return 'err';
		case 'dependent_waiting':
			return 'info';
		default:
			return '';
	}
}

function CheckIcon() {
	return (
		<svg viewBox="0 0 12 12" width="10" height="10" fill="none" aria-hidden="true">
			<path
				d="M2.25 6.25L4.75 8.75L9.75 3.5"
				stroke="currentColor"
				stroke-width="1.8"
				stroke-linecap="round"
				stroke-linejoin="round"
			/>
		</svg>
	);
}

function BrandMark({ className, gradId }: { className: string; gradId: string }) {
	return (
		<svg
			class={className}
			xmlns="http://www.w3.org/2000/svg"
			viewBox="0 0 128 128"
			aria-hidden="true"
		>
			<defs>
				<linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
					<stop offset="0%" stop-color="#e53535" />
					<stop offset="100%" stop-color="#b91c1c" />
				</linearGradient>
			</defs>
			<rect width="128" height="128" rx="28" fill={`url(#${gradId})`} />
			<rect x="20" y="30" width="70" height="14" rx="7" fill="#fff" opacity="0.95" />
			<rect x="44" y="57" width="64" height="14" rx="7" fill="#fff" opacity="0.85" />
			<rect x="24" y="84" width="52" height="14" rx="7" fill="#fff" opacity="0.7" />
		</svg>
	);
}

export function SettingsPanel({
	config,
	connectionStatus,
	onUpdate,
	onReset,
	onClose,
	onClearScreen,
	onSendTestDanmaku,
	onRetryConnection,
}: SettingsPanelProps) {
	const [tab, setTab] = useState<TabId>('appearance');
	const [mutedWordsDraft, setMutedWordsDraft] = useState(() => config.filter.mutedWords.join('\n'));
	const [confirmReset, setConfirmReset] = useState(false);
	const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
	const [checkingUpdate, setCheckingUpdate] = useState(false);
	const backdropRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const mountedRef = useRef(true);
	const { appearance, motion, visibility, filter, translation, general } = config;
	const locale = resolveLocale(general.language);
	const tr = (key: I18nKey, params?: Record<string, string | number>) => t(key, params, locale);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const runUpdateCheck = async (force: boolean) => {
		if (!mountedRef.current) return;
		setCheckingUpdate(true);
		try {
			const res = (await browser.runtime.sendMessage({
				type: 'checkUpdate',
				force,
			})) as UpdateCheckResult | undefined;
			if (!mountedRef.current) return;
			if (res && typeof res === 'object' && 'status' in res) {
				setUpdateInfo(res);
			}
		} catch {
			if (!mountedRef.current) return;
			if (force) {
				setUpdateInfo({
					status: 'error',
					currentVersion: pkg.version,
					checkedAt: Date.now(),
				});
			}
		} finally {
			if (mountedRef.current) {
				setCheckingUpdate(false);
			}
		}
	};

	useEffect(() => {
		void runUpdateCheck(false);
	}, []);

	useEffect(() => {
		const parsedDraft = mutedWordsDraft
			.split('\n')
			.map((s) => s.trim())
			.filter(Boolean);
		const same =
			parsedDraft.length === filter.mutedWords.length &&
			parsedDraft.every((w, i) => w === filter.mutedWords[i]);
		if (!same) {
			setMutedWordsDraft(filter.mutedWords.join('\n'));
		}
	}, [filter.mutedWords]);

	useEffect(() => {
		if (!confirmReset) return;
		const timer = setTimeout(() => setConfirmReset(false), 4000);
		return () => clearTimeout(timer);
	}, [confirmReset]);

	useEffect(() => {
		const backdrop = backdropRef.current;
		if (!backdrop) return;
		const onWheel = (e: WheelEvent) => {
			const target = e.target as HTMLElement | null;
			if (target?.tagName === 'TEXTAREA') return;
			const content = contentRef.current;
			if (content && target && content.contains(target)) {
				if (content.scrollHeight <= content.clientHeight) {
					e.preventDefault();
				}
				return;
			}
			e.preventDefault();
		};
		backdrop.addEventListener('wheel', onWheel, { passive: false });
		return () => backdrop.removeEventListener('wheel', onWheel);
	}, []);

	const engineLabel =
		general.renderEngine === 'css' ? tr('header.engineCss') : tr('header.engineCanvas');
	const footerSummary = connectionStatus
		? `${engineLabel} · ${formatStatusLabel(connectionStatus, locale)}`
		: engineLabel;

	return (
		<div
			ref={backdropRef}
			class="backdrop"
			onClick={(e) => e.target === e.currentTarget && onClose()}
		>
			<div class="panel" role="dialog" aria-modal="true" aria-labelledby="ytcd-settings-title">
				<header class="header">
					<div class="brand">
						<BrandMark className="brand-mark" gradId="ytcd-brand-bg" />
						<h2 id="ytcd-settings-title" class="brand-title">
							YT Live Danmaku CC
						</h2>
					</div>
					<button
						type="button"
						class="icon-close"
						aria-label={tr('header.close')}
						title={tr('header.close')}
						onClick={onClose}
					>
						<svg viewBox="0 0 16 16" width="15" height="15" fill="none" aria-hidden="true">
							<path
								d="M4 4L12 12M12 4L4 12"
								stroke="currentColor"
								stroke-width="1.75"
								stroke-linecap="round"
							/>
						</svg>
					</button>
				</header>

				<div class="tabs" role="tablist">
					{TABS.map((item) => (
						<button
							key={item.id}
							type="button"
							role="tab"
							aria-selected={tab === item.id}
							class={`tab ${tab === item.id ? 'active' : ''}`}
							onClick={() => setTab(item.id)}
						>
							{tr(item.labelKey)}
							{item.id === 'about' && updateInfo?.status === 'update_available' && (
								<span class="tab-dot" aria-hidden="true" />
							)}
						</button>
					))}
				</div>

				<div ref={contentRef} class="content">
					{tab === 'appearance' && (
						<>
							<AppearancePreview config={config} />
							<section class="group">
								<h3 class="group-title">{tr('appearance.textSection')}</h3>
								<div class="row">
									<span>{tr('appearance.fontSize')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('appearance.fontSize')}
											min={14}
											max={64}
											step={1}
											value={appearance.fontSize}
											onInput={(e) =>
												onUpdate('appearance', { fontSize: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{appearance.fontSize}px</span>
									</div>
								</div>
								<div class="row">
									<span>{tr('appearance.lineHeight')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('appearance.lineHeight')}
											min={1.0}
											max={2.0}
											step={0.05}
											value={appearance.lineHeight}
											onInput={(e) =>
												onUpdate('appearance', { lineHeight: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{appearance.lineHeight.toFixed(2)}×</span>
									</div>
								</div>
								<div class="row">
									<span>{tr('appearance.opacity')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('appearance.opacity')}
											min={0.15}
											max={1}
											step={0.05}
											value={appearance.opacity}
											onInput={(e) =>
												onUpdate('appearance', { opacity: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{Math.round(appearance.opacity * 100)}%</span>
									</div>
								</div>
								<div class="row">
									<span>{tr('appearance.fontWeight')}</span>
									<div class="seg">
										{[400, 500, 600, 700].map((w) => (
											<button
												key={w}
												type="button"
												class={appearance.fontWeight === w ? 'active' : ''}
												onClick={() => onUpdate('appearance', { fontWeight: w })}
											>
												{w}
											</button>
										))}
									</div>
								</div>
							</section>

							<section class="group">
								<h3 class="group-title">{tr('appearance.strokeSection')}</h3>
								<div class="row">
									<span>{tr('appearance.strokeWidth')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('appearance.strokeWidth')}
											min={0}
											max={4}
											step={0.5}
											value={appearance.strokeWidth}
											onInput={(e) =>
												onUpdate('appearance', { strokeWidth: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{appearance.strokeWidth}px</span>
									</div>
								</div>
								<div class="row">
									<span>{tr('appearance.strokeBlur')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('appearance.strokeBlur')}
											min={0}
											max={8}
											step={1}
											value={appearance.strokeBlur}
											onInput={(e) =>
												onUpdate('appearance', { strokeBlur: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{appearance.strokeBlur}px</span>
									</div>
								</div>
								<div class="row">
									<span>{tr('appearance.strokeColor')}</span>
									<div class="color-field">
										<span class="color-hex">{appearance.strokeColor.toUpperCase()}</span>
										<input
											type="color"
											class="color-swatch"
											aria-label={tr('appearance.strokeColor')}
											value={appearance.strokeColor}
											onInput={(e) =>
												onUpdate('appearance', { strokeColor: e.currentTarget.value })
											}
										/>
									</div>
								</div>
								<div class="row">
									<span>{tr('appearance.cardBgOpacity')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('appearance.cardBgOpacity')}
											min={0.3}
											max={1}
											step={0.05}
											value={appearance.cardBgOpacity}
											onInput={(e) =>
												onUpdate('appearance', { cardBgOpacity: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{Math.round(appearance.cardBgOpacity * 100)}%</span>
									</div>
								</div>
							</section>
						</>
					)}

					{tab === 'motion' && (
						<>
							<MotionLayoutPreview config={config} />
							<section class="group">
								<h3 class="group-title">{tr('motion.speedSection')}</h3>
								<div class="row">
									<span>{tr('motion.speedMode')}</span>
									<div class="seg">
										<button
											type="button"
											class={motion.speedMode === 'duration' ? 'active' : ''}
											onClick={() => onUpdate('motion', { speedMode: 'duration' })}
										>
											{tr('motion.speedDuration')}
										</button>
										<button
											type="button"
											class={motion.speedMode === 'speed' ? 'active' : ''}
											onClick={() => onUpdate('motion', { speedMode: 'speed' })}
										>
											{tr('motion.speedPx')}
										</button>
									</div>
								</div>
								{motion.speedMode === 'duration' ? (
									<div class="row">
										<span>{tr('motion.durationSec')}</span>
										<div class="slider-wrap">
											<input
												type="range"
												aria-label={tr('motion.durationSec')}
												min={3}
												max={18}
												step={0.5}
												value={motion.durationSec}
												onInput={(e) =>
													onUpdate('motion', { durationSec: Number(e.currentTarget.value) })
												}
											/>
											<span class="val">{motion.durationSec}s</span>
										</div>
									</div>
								) : (
									<div class="row">
										<span>{tr('motion.pxPerSec')}</span>
										<div class="slider-wrap">
											<input
												type="range"
												aria-label={tr('motion.pxPerSec')}
												min={80}
												max={480}
												step={10}
												value={motion.pxPerSec}
												onInput={(e) =>
													onUpdate('motion', { pxPerSec: Number(e.currentTarget.value) })
												}
											/>
											<span class="val">{motion.pxPerSec}px/s</span>
										</div>
									</div>
								)}
								<div class="row">
									<div class="row-label">
										<span>{tr('motion.adaptiveScale')}</span>
										<span class="hint">{tr('motion.adaptiveScaleHint')}</span>
									</div>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('motion.adaptiveScale')}
										checked={motion.adaptiveScale}
										onChange={(e) => onUpdate('motion', { adaptiveScale: e.currentTarget.checked })}
									/>
								</div>
							</section>

							<section class="group">
								<h3 class="group-title">{tr('motion.layoutSection')}</h3>
								<div class="row">
									<span>{tr('motion.areaPercent')}</span>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('motion.areaPercent')}
											min={25}
											max={100}
											step={5}
											value={motion.areaPercent}
											onInput={(e) =>
												onUpdate('motion', { areaPercent: Number(e.currentTarget.value) })
											}
										/>
										<span class="val">{motion.areaPercent}%</span>
									</div>
								</div>
								<div class="row">
									<div class="row-label">
										<span>{tr('motion.limit')}</span>
										<span class="hint">{tr('motion.limitHint')}</span>
									</div>
									<div class="slider-wrap">
										<input
											type="range"
											aria-label={tr('motion.limit')}
											min={0}
											max={600}
											step={20}
											value={motion.limit}
											onInput={(e) => onUpdate('motion', { limit: Number(e.currentTarget.value) })}
										/>
										<span class="val">{motion.limit || tr('motion.unlimited')}</span>
									</div>
								</div>
								<div class="row">
									<span>{tr('motion.layoutMode')}</span>
									<div class="seg">
										{(
											[
												['dense', 'motion.layoutDense'],
												['random', 'motion.layoutRandom'],
											] as Array<[LayoutMode, I18nKey]>
										).map(([val, labelKey]) => (
											<button
												key={val}
												type="button"
												class={motion.layoutMode === val ? 'active' : ''}
												onClick={() => onUpdate('motion', { layoutMode: val })}
											>
												{tr(labelKey)}
											</button>
										))}
									</div>
								</div>
								<div class="row">
									<span>{tr('motion.overlap')}</span>
									<select
										aria-label={tr('motion.overlap')}
										value={motion.overlap}
										onChange={(e) =>
											onUpdate('motion', { overlap: e.currentTarget.value as OverlapStrategy })
										}
									>
										<option value="fade">{tr('motion.overlapFade')}</option>
										<option value="drop">{tr('motion.overlapDrop')}</option>
										<option value="fade-stagger">{tr('motion.overlapFadeStagger')}</option>
										<option value="stagger">{tr('motion.overlapStagger')}</option>
										<option value="none">{tr('motion.overlapNone')}</option>
									</select>
								</div>
								<div class="row">
									<span>{tr('motion.fromBottom')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('motion.fromBottom')}
										checked={motion.fromBottom}
										onChange={(e) => onUpdate('motion', { fromBottom: e.currentTarget.checked })}
									/>
								</div>
								<div class="row">
									<span>{tr('motion.reverseX')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('motion.reverseX')}
										checked={motion.reverseX}
										onChange={(e) => onUpdate('motion', { reverseX: e.currentTarget.checked })}
									/>
								</div>
							</section>
						</>
					)}

					{tab === 'filter' && (
						<>
							<section class="group">
								<h3 class="group-title">{tr('filter.typesSection')}</h3>
								<div class="role-grid">
									{(
										[
											['normal', 'filter.roleNormal'],
											['member', 'filter.roleMember'],
											['moderator', 'filter.roleModerator'],
											['owner', 'filter.roleOwner'],
											['verified', 'filter.roleVerified'],
										] as const
									).map(([role, labelKey]) => (
										<div key={role} class={`role-item ${visibility[role] ? 'on' : ''}`}>
											<label class="role-toggle">
												<input
													type="checkbox"
													class="sr-only"
													checked={visibility[role]}
													onChange={(e) =>
														onUpdate('visibility', { [role]: e.currentTarget.checked })
													}
												/>
												<span class="check-box" aria-hidden="true">
													<CheckIcon />
												</span>
												<span>{tr(labelKey)}</span>
											</label>
											<input
												type="color"
												class="color-dot"
												aria-label={tr(labelKey)}
												value={visibility.colors[role]}
												onInput={(e) =>
													onUpdate('visibility', {
														colors: { ...visibility.colors, [role]: e.currentTarget.value },
													})
												}
											/>
										</div>
									))}
								</div>
								<div class="toggle-pills">
									{(
										[
											['paidMessage', 'filter.typePaidMessage'],
											['paidSticker', 'filter.typePaidSticker'],
											['membership', 'filter.typeMembership'],
											['gift', 'filter.typeGift'],
											['poll', 'filter.typePoll'],
										] as const
									).map(([key, labelKey]) => (
										<label key={key} class={`toggle-pill ${visibility[key] ? 'on' : ''}`}>
											<input
												type="checkbox"
												class="sr-only"
												checked={visibility[key]}
												onChange={(e) => onUpdate('visibility', { [key]: e.currentTarget.checked })}
											/>
											<span class="check-box" aria-hidden="true">
												<CheckIcon />
											</span>
											<span>{tr(labelKey)}</span>
										</label>
									))}
								</div>
								<div class="row">
									<span>{tr('filter.showAuthorName')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('filter.showAuthorName')}
										checked={visibility.showAuthorName}
										onChange={(e) =>
											onUpdate('visibility', { showAuthorName: e.currentTarget.checked })
										}
									/>
								</div>
								<div class="row">
									<span>{tr('filter.emojiMode')}</span>
									<select
										aria-label={tr('filter.emojiMode')}
										value={visibility.emojiMode}
										onChange={(e) =>
											onUpdate('visibility', { emojiMode: e.currentTarget.value as EmojiMode })
										}
									>
										<option value="all">{tr('filter.emojiAll')}</option>
										<option value="shortcut">{tr('filter.emojiShortcut')}</option>
										<option value="label">{tr('filter.emojiLabel')}</option>
										<option value="none">{tr('filter.emojiNone')}</option>
									</select>
								</div>
								<div class="row">
									<span>{tr('filter.simultaneous')}</span>
									<select
										aria-label={tr('filter.simultaneous')}
										value={filter.simultaneous}
										onChange={(e) =>
											onUpdate('filter', {
												simultaneous: e.currentTarget.value as SimultaneousMode,
											})
										}
									>
										<option value="merge">{tr('filter.simMerge')}</option>
										<option value="all">{tr('filter.simAll')}</option>
										<option value="first">{tr('filter.simFirst')}</option>
									</select>
								</div>
							</section>

							<section class="group">
								<h3 class="group-title">{tr('filter.mutedSection')}</h3>
								<div class="row">
									<span>{tr('filter.mutedMode')}</span>
									<select
										aria-label={tr('filter.mutedMode')}
										value={filter.mutedMode}
										onChange={(e) =>
											onUpdate('filter', { mutedMode: e.currentTarget.value as MutedWordMode })
										}
									>
										<option value="off">{tr('filter.mutedOff')}</option>
										<option value="hide">{tr('filter.mutedHide')}</option>
										<option value="word">{tr('filter.mutedWord')}</option>
										<option value="char">{tr('filter.mutedChar')}</option>
									</select>
								</div>
								<div class="row">
									<span>{tr('filter.useRegexp')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('filter.useRegexp')}
										checked={filter.useRegexp}
										onChange={(e) => onUpdate('filter', { useRegexp: e.currentTarget.checked })}
									/>
								</div>
								<textarea
									aria-label={tr('filter.mutedSection')}
									placeholder={tr('filter.mutedPlaceholder')}
									value={mutedWordsDraft}
									onInput={(e) => {
										const raw = e.currentTarget.value;
										setMutedWordsDraft(raw);
										onUpdate('filter', {
											mutedWords: raw
												.split('\n')
												.map((s) => s.trim())
												.filter(Boolean),
										});
									}}
									onBlur={() => {
										const cleaned = mutedWordsDraft
											.split('\n')
											.map((s) => s.trim())
											.filter(Boolean);
										setMutedWordsDraft(cleaned.join('\n'));
										onUpdate('filter', { mutedWords: cleaned });
									}}
								/>
							</section>

							<section class="group">
								<div class="group-head">
									<h3 class="group-title">{tr('filter.mutedAuthorsSection')}</h3>
									{filter.mutedAuthors.length > 0 && (
										<button
											type="button"
											class="btn danger"
											onClick={() => onUpdate('filter', { mutedAuthors: [] })}
										>
											{tr('filter.clearMutedAuthors')}
										</button>
									)}
								</div>
								{filter.mutedAuthors.length === 0 ? (
									<span class="hint">{tr('filter.mutedAuthorsEmpty')}</span>
								) : (
									<div class="muted-authors-list">
										{filter.mutedAuthors.map((authorId) => (
											<span key={authorId} class="muted-author-item">
												<span class="muted-author-id" title={authorId}>
													{authorId}
												</span>
												<button
													type="button"
													class="muted-author-rm"
													aria-label={tr('filter.unmuteAuthor')}
													title={tr('filter.unmuteAuthor')}
													onClick={() =>
														onUpdate('filter', {
															mutedAuthors: filter.mutedAuthors.filter((id) => id !== authorId),
														})
													}
												>
													×
												</button>
											</span>
										))}
									</div>
								)}
							</section>
						</>
					)}

					{tab === 'translation' && (
						<>
							<TranslationPreview config={config} />
							<section class="group">
								<h3 class="group-title">{tr('translation.section')}</h3>
								<div class="row">
									<span>{tr('translation.enabled')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('translation.enabled')}
										checked={translation.enabled}
										onChange={(e) => onUpdate('translation', { enabled: e.currentTarget.checked })}
									/>
								</div>
								<div class="row">
									<span>{tr('translation.targetLang')}</span>
									<input
										type="text"
										aria-label={tr('translation.targetLang')}
										value={translation.targetLang}
										onInput={(e) => onUpdate('translation', { targetLang: e.currentTarget.value })}
									/>
								</div>
								<div class="row">
									<span>{tr('translation.provider')}</span>
									<select
										aria-label={tr('translation.provider')}
										value={translation.provider}
										onChange={(e) =>
											onUpdate('translation', {
												provider: e.currentTarget.value as TranslationProvider,
											})
										}
									>
										<option value="google">{tr('translation.providerGoogle')}</option>
										<option value="openai">{tr('translation.providerOpenai')}</option>
									</select>
								</div>
								{translation.provider === 'openai' && (
									<>
										<div class="row">
											<span>{tr('translation.apiUrl')}</span>
											<input
												type="text"
												aria-label={tr('translation.apiUrl')}
												placeholder="https://api.openai.com/v1/chat/completions"
												value={translation.apiUrl}
												onInput={(e) => onUpdate('translation', { apiUrl: e.currentTarget.value })}
											/>
										</div>
										<div class="row">
											<span>{tr('translation.apiKey')}</span>
											<input
												type="password"
												aria-label={tr('translation.apiKey')}
												value={translation.apiKey}
												onInput={(e) => onUpdate('translation', { apiKey: e.currentTarget.value })}
											/>
										</div>
										<div class="row">
											<span>{tr('translation.modelName')}</span>
											<input
												type="text"
												aria-label={tr('translation.modelName')}
												value={translation.modelName}
												onInput={(e) =>
													onUpdate('translation', { modelName: e.currentTarget.value })
												}
											/>
										</div>
									</>
								)}
								<div class="row">
									<span>{tr('translation.showOriginal')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('translation.showOriginal')}
										checked={translation.showOriginal}
										onChange={(e) =>
											onUpdate('translation', { showOriginal: e.currentTarget.checked })
										}
									/>
								</div>
								<div class="row">
									<span>{tr('translation.prefixLang')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('translation.prefixLang')}
										checked={translation.prefixLang}
										onChange={(e) =>
											onUpdate('translation', { prefixLang: e.currentTarget.checked })
										}
									/>
								</div>
							</section>
						</>
					)}

					{tab === 'general' && (
						<>
							<section class="group">
								<h3 class="group-title">{tr('general.section')}</h3>
								<div class="row">
									<span>{tr('general.language')}</span>
									<select
										aria-label={tr('general.language')}
										value={general.language}
										onChange={(e) =>
											onUpdate('general', { language: e.currentTarget.value as LanguageSetting })
										}
									>
										<option value="auto">{tr('general.languageAuto')}</option>
										{SUPPORTED_LOCALES.map((loc) => (
											<option key={loc.code} value={loc.code}>
												{loc.nativeName}
											</option>
										))}
									</select>
								</div>
								{connectionStatus && (
									<div class="row">
										<div class="row-label">
											<span>{tr('general.connectionStatus')}</span>
											<span class="hint">{formatStatusLabel(connectionStatus, locale)}</span>
										</div>
										{onRetryConnection && (
											<button type="button" class="btn" onClick={onRetryConnection}>
												{tr('general.reconnect')}
											</button>
										)}
									</div>
								)}
								<div class="row">
									<span>{tr('general.enabled')}</span>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('general.enabled')}
										checked={general.enabled}
										onChange={(e) => onUpdate('general', { enabled: e.currentTarget.checked })}
									/>
								</div>
								<div class="row">
									<div class="row-label">
										<span>{tr('general.renderEngine')}</span>
										<span class="hint">{tr('general.renderEngineHint')}</span>
									</div>
									<div class="seg">
										{(
											[
												['css', 'header.engineCss'],
												['canvas', 'header.engineCanvas'],
											] as Array<[RenderEngineMode, I18nKey]>
										).map(([val, labelKey]) => (
											<button
												key={val}
												type="button"
												class={general.renderEngine === val ? 'active' : ''}
												onClick={() => onUpdate('general', { renderEngine: val })}
											>
												{tr(labelKey)}
											</button>
										))}
									</div>
								</div>
								<div class="row">
									<div class="row-label">
										<span>{tr('general.pauseOnRightClick')}</span>
										<span class="hint">{tr('general.pauseOnRightClickHint')}</span>
									</div>
									<input
										type="checkbox"
										class="switch"
										aria-label={tr('general.pauseOnRightClick')}
										checked={general.pauseOnRightClick}
										onChange={(e) =>
											onUpdate('general', { pauseOnRightClick: e.currentTarget.checked })
										}
									/>
								</div>
								<div class="row">
									<div class="row-label">
										<span>{tr('general.fetchModeLive')}</span>
										<span class="hint">{tr('general.fetchModeHint')}</span>
									</div>
									<select
										aria-label={tr('general.fetchModeLive')}
										value={general.fetchModeLive}
										onChange={(e) =>
											onUpdate('general', { fetchModeLive: e.currentTarget.value as FetchMode })
										}
									>
										<option value="auto">{tr('general.fetchAuto')}</option>
										<option value="independent">{tr('general.fetchIndependentLive')}</option>
										<option value="dependent">{tr('general.fetchDependent')}</option>
									</select>
								</div>
								<div class="row">
									<span>{tr('general.fetchModeReplay')}</span>
									<select
										aria-label={tr('general.fetchModeReplay')}
										value={general.fetchModeReplay}
										onChange={(e) =>
											onUpdate('general', { fetchModeReplay: e.currentTarget.value as FetchMode })
										}
									>
										<option value="auto">{tr('general.fetchAuto')}</option>
										<option value="independent">{tr('general.fetchIndependent')}</option>
										<option value="dependent">{tr('general.fetchDependent')}</option>
									</select>
								</div>
								<div class="row">
									<span>{tr('general.timeShiftSec')}</span>
									<input
										type="number"
										aria-label={tr('general.timeShiftSec')}
										step={0.5}
										value={general.timeShiftSec}
										onInput={(e) =>
											onUpdate('general', { timeShiftSec: Number(e.currentTarget.value) || 0 })
										}
									/>
								</div>
							</section>

							<section class="group">
								<div class="row">
									<span>{tr('general.resetLabel')}</span>
									<button
										type="button"
										class={`btn danger ${confirmReset ? 'confirm' : ''}`}
										onClick={() => {
											if (confirmReset) {
												setConfirmReset(false);
												onReset();
											} else {
												setConfirmReset(true);
											}
										}}
									>
										{confirmReset ? tr('general.resetConfirm') : tr('general.resetBtn')}
									</button>
								</div>
							</section>
						</>
					)}

					{tab === 'about' && (
						<>
							<section class="group">
								<div class="about-hero">
									<BrandMark className="about-icon" gradId="ytcd-about-bg" />
									<div class="about-meta">
										<div class="about-title-row">
											<h3 class="about-title">YT Live Danmaku CC</h3>
											<span class="about-meta-line">
												v{pkg.version} · {pkg.license}
											</span>
										</div>
										<p class="about-desc">{tr('about.description')}</p>
										<div class="about-links">
											<a
												class="text-link"
												href={REPO_URL}
												target="_blank"
												rel="noopener noreferrer"
											>
												{tr('about.repo')} ↗
											</a>
											<a
												class="text-link"
												href={RELEASES_URL}
												target="_blank"
												rel="noopener noreferrer"
											>
												{tr('about.releases')} ↗
											</a>
											<a
												class="text-link"
												href={ISSUES_URL}
												target="_blank"
												rel="noopener noreferrer"
											>
												{tr('about.issues')} ↗
											</a>
										</div>
									</div>
								</div>
							</section>

							<section class="group">
								<h3 class="group-title">{tr('about.updateSection')}</h3>
								<div class="row">
									<div class="row-label">
										<span
											class={`update-status ${
												checkingUpdate
													? ''
													: updateInfo?.status === 'update_available'
														? 'new'
														: updateInfo?.status === 'up_to_date'
															? 'ok'
															: updateInfo?.status === 'error'
																? 'err'
																: ''
											}`}
										>
											{checkingUpdate
												? tr('about.checkingUpdate')
												: updateInfo?.status === 'update_available' && updateInfo.latestVersion
													? tr('about.updateAvailable', { version: updateInfo.latestVersion })
													: updateInfo?.status === 'up_to_date'
														? tr('about.upToDate')
														: updateInfo?.status === 'error'
															? `${tr('about.updateFailed')}${updateInfo.error ? ` (${updateInfo.error})` : ''}`
															: tr('about.checkUpdate')}
										</span>
										<span class="hint">{tr('about.updateHint')}</span>
									</div>
									<div class="update-actions">
										{updateInfo?.status === 'update_available' && (
											<a
												class="btn primary"
												href={updateInfo.releaseUrl || RELEASES_URL}
												target="_blank"
												rel="noopener noreferrer"
											>
												{tr('about.downloadUpdate')} ↗
											</a>
										)}
										<button
											type="button"
											class={updateInfo?.status === 'update_available' ? 'btn ghost' : 'btn'}
											disabled={checkingUpdate}
											onClick={() => void runUpdateCheck(true)}
										>
											{checkingUpdate ? tr('about.checkingUpdate') : tr('about.checkUpdate')}
										</button>
									</div>
								</div>
							</section>

							{RECENT_RELEASES.length > 0 && (
								<section class="group">
									<div class="group-head">
										<h3 class="group-title">{tr('about.changelog')}</h3>
										<a
											class="text-link"
											href={CHANGELOG_URL}
											target="_blank"
											rel="noopener noreferrer"
										>
											{tr('about.viewAll')} ↗
										</a>
									</div>
									<div class="release-list-wrap">
										{RECENT_RELEASES.map((rel) => (
											<article key={rel.version} class="release-item">
												<div class="release-head">
													<span class="release-ver">v{rel.version}</span>
													{rel.date && <span class="release-date">{rel.date}</span>}
												</div>
												{rel.sections.map((sec) => (
													<div key={sec.title || 'items'}>
														{sec.title && <div class="release-sec-title">{sec.title}</div>}
														<ul class="release-list">
															{sec.items.map((item) => (
																<li key={item}>{renderInlineMarkdown(item)}</li>
															))}
														</ul>
													</div>
												))}
											</article>
										))}
									</div>
								</section>
							)}
						</>
					)}
				</div>

				<footer class="footer">
					<span class="footer-status" title={footerSummary}>
						<span class={`footer-dot ${statusToneClass(connectionStatus)}`} aria-hidden="true" />
						<span>{footerSummary}</span>
					</span>
					<div class="footer-actions">
						{onSendTestDanmaku && (
							<button type="button" class="btn ghost" onClick={onSendTestDanmaku}>
								{tr('header.testDanmaku')}
							</button>
						)}
						<button type="button" class="btn ghost" onClick={onClearScreen}>
							{tr('header.clearScreen')}
						</button>
					</div>
				</footer>
			</div>
		</div>
	);
}
