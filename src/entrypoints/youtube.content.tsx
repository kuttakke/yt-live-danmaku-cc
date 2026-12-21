import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { CanvasDanmakuEngine } from '../core/canvasEngine';
import { configStore } from '../core/configStore';
import { CssDanmakuEngine } from '../core/cssEngine';
import { resolveMaxItemDurationMs } from '../core/engineCommon';
import type { DanmakuEngine } from '../core/engineTypes';
import { MessageFilter } from '../core/filter';
import { LRUCache } from '../core/lruCache';
import { parseChatItem } from '../core/parser';
import { resolveLocale, t } from '../i18n';
import type { DanmakuConfig, FetchMode, RenderEngineMode } from '../types/config';
import type { DanmakuMessage } from '../types/danmaku';
import type { YtLiveChatAction } from '../types/youtube';
import { CONTEXT_MENU_STYLES, ContextMenu, type ContextMenuState } from '../ui/ContextMenu';
import { DEV_HUD_STYLES, DevBenchHud } from '../ui/DevBenchHud';
import { SETTINGS_STYLES, SettingsPanel } from '../ui/SettingsPanel';
import { STATUS_TOAST_STYLES, StatusToast } from '../ui/StatusToast';
import { UI_THEME_TOKENS } from '../ui/theme';
import {
	type ChatConnectionStatus,
	fetchLiveChatStream,
	fetchReplayChatStream,
} from '../youtube/chatFetcher';
import { fetchInnerTube } from '../youtube/innertube';
import { PipController } from '../youtube/pip';
import { ReplayActionBuffer } from '../youtube/replayBuffer';
import { ReplayClockCalibrator } from '../youtube/replayTimestamp';

function getCurrentVideoId(): string | null {
	const url = new URL(location.href);
	const v = url.searchParams.get('v');
	if (v) return v;
	const liveMatch = url.pathname.match(/^\/live\/([a-zA-Z0-9_-]{6,})/);
	return liveMatch?.[1] ?? null;
}

function unwrapYtData(ytData: unknown): Record<string, unknown> | null {
	if (!ytData || typeof ytData !== 'object') return null;
	const obj = ytData as Record<string, unknown>;
	if (obj.contents) return obj;
	if (obj.response && typeof obj.response === 'object') {
		const inner = obj.response as Record<string, unknown>;
		if (inner.contents) return inner;
	}
	return obj;
}

function extractVideoIdFromData(ytData: unknown): string | null {
	const data = unwrapYtData(ytData) as {
		currentVideoEndpoint?: { watchEndpoint?: { videoId?: string } };
	} | null;
	return data?.currentVideoEndpoint?.watchEndpoint?.videoId ?? null;
}

function matchHotkey(e: KeyboardEvent, combo: string): boolean {
	if (!combo.trim()) return false;
	const parts = combo
		.toLowerCase()
		.split('+')
		.map((p) => p.trim());
	const key = parts.at(-1);
	if (!key) return false;
	const wantAlt = parts.includes('alt');
	const wantCtrl = parts.includes('ctrl') || parts.includes('control');
	const wantShift = parts.includes('shift');
	return (
		e.altKey === wantAlt &&
		e.ctrlKey === wantCtrl &&
		e.shiftKey === wantShift &&
		e.key.toLowerCase() === key
	);
}

function extractChatContinuation(
	ytData: unknown,
): { continuation: string; isReplay: boolean } | null {
	const data = unwrapYtData(ytData) as {
		contents?: {
			twoColumnWatchNextResults?: {
				conversationBar?: {
					liveChatRenderer?: {
						isReplay?: boolean;
						continuations?: Array<{
							reloadContinuationData?: { continuation?: string };
						}>;
					};
				};
			};
		};
	} | null;
	const renderer = data?.contents?.twoColumnWatchNextResults?.conversationBar?.liveChatRenderer;
	const continuation = renderer?.continuations?.[0]?.reloadContinuationData?.continuation;
	if (!continuation) return null;
	return { continuation, isReplay: Boolean(renderer?.isReplay) };
}

function extractBalancedJsonObject(text: string, braceStart: number): string | null {
	if (braceStart < 0 || text[braceStart] !== '{') return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = braceStart; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === 92 /* \ */) {
				escaped = true;
			} else if (ch === 34 /* " */) {
				inString = false;
			}
			continue;
		}
		if (ch === 34 /* " */) {
			inString = true;
		} else if (ch === 123 /* { */) {
			depth++;
		} else if (ch === 125 /* } */) {
			depth--;
			if (depth === 0) return text.slice(braceStart, i + 1);
		}
	}
	return null;
}

function findInitialDataInPage(): unknown {
	const winData = (window as unknown as { ytInitialData?: unknown }).ytInitialData;
	if (winData) return winData;
	const scripts = document.querySelectorAll('script');
	for (let i = 0; i < scripts.length; i++) {
		const text = scripts[i]?.textContent;
		if (!text) continue;
		const marker = text.indexOf('var ytInitialData =');
		if (marker === -1) continue;

		// Fast path: parse only the tiny liveChatRenderer (~2KB) & currentVideoEndpoint
		// instead of JSON.parse-ing the entire 1-3MB ytInitialData blob on the main thread.
		const chatKeyIdx = text.indexOf('"liveChatRenderer":', marker);
		if (chatKeyIdx !== -1) {
			const chatBrace = text.indexOf('{', chatKeyIdx + 19);
			const chatJson = extractBalancedJsonObject(text, chatBrace);
			if (chatJson) {
				try {
					const liveChatRenderer = JSON.parse(chatJson);
					let currentVideoEndpoint: unknown;
					const epKeyIdx = text.indexOf('"currentVideoEndpoint":', marker);
					if (epKeyIdx !== -1) {
						const epBrace = text.indexOf('{', epKeyIdx + 23);
						const epJson = extractBalancedJsonObject(text, epBrace);
						if (epJson) {
							try {
								currentVideoEndpoint = JSON.parse(epJson);
							} catch {
								// Ignore optional endpoint parse failure.
							}
						}
					}
					return {
						currentVideoEndpoint,
						contents: {
							twoColumnWatchNextResults: {
								conversationBar: { liveChatRenderer },
							},
						},
					};
				} catch {
					// Fall through to full parse below.
				}
			}
		}

		const start = text.indexOf('{', marker);
		const end = text.lastIndexOf('}');
		if (start === -1 || end <= start) continue;
		try {
			return JSON.parse(text.slice(start, end + 1));
		} catch {
			// Ignore malformed script tag.
		}
	}
	return null;
}

const NON_TRANSLATABLE_RE = /^[\s\d\p{P}\p{S}]+$/u;
const EMOJI_SHORTCUT_RE = /:[a-zA-Z0-9_+-]+:/g;

function shouldSkipTranslation(plainText: string): boolean {
	const cleaned = plainText.replace(EMOJI_SHORTCUT_RE, '').trim();
	if (!cleaned) return true;
	return NON_TRANSLATABLE_RE.test(cleaned);
}

export default defineContentScript({
	matches: ['https://www.youtube.com/*'],
	runAt: 'document_idle',
	async main() {
		const initialConfig = await configStore.load();
		const filter = new MessageFilter(initialConfig.filter);
		const createEngine = (cfg: DanmakuConfig): DanmakuEngine =>
			cfg.general.renderEngine === 'canvas'
				? new CanvasDanmakuEngine(cfg)
				: new CssDanmakuEngine(cfg);
		let engineMode: RenderEngineMode = initialConfig.general.renderEngine;
		let engine: DanmakuEngine = createEngine(initialConfig);
		const replayBuffer = new ReplayActionBuffer();
		const replayClock = new ReplayClockCalibrator();
		const pip = new PipController();

		let fetchAbort = new AbortController();
		let videoSessionId = 0;
		let activeSource: 'direct' | 'native' | null = null;
		let activeStreamInfo: { videoId: string; continuation: string; isReplay: boolean } | null =
			null;
		let prevFetchModeLive: FetchMode = initialConfig.general.fetchModeLive;
		let prevFetchModeReplay: FetchMode = initialConfig.general.fetchModeReplay;
		let replayTickTimer = 0;
		let dependentWaitTimer = 0;
		let autoWatchTimer = 0;
		let autoChatObserver: MutationObserver | null = null;
		let autoChatResizeObserver: ResizeObserver | null = null;
		let observedChatFrame: HTMLElement | null = null;
		let observedChatIframe: HTMLIFrameElement | null = null;
		let observedChatRect: { width: number; height: number } | null = null;
		const livePaceQueue: Array<{ dueAt: number; action: YtLiveChatAction }> = [];
		let livePaceTimer = 0;
		const recentMsgIds = new LRUCache<string, true>(300);
		let lastLiveBatchAt = 0;
		let avgLiveCycleMs = 0;
		let lastSeekAt = 0;
		let lastPlaybackTime: number | null = null;
		let seekStartTime: number | null = null;
		let isSeeking = false;
		let awaitingNativeBackfill = false;
		let seekTargetVideoMs: number | null = null;
		let lastSwitchToNativeAt = 0;
		let currentPlayer: HTMLElement | null = null;
		let currentVideo: HTMLVideoElement | null = null;
		let videoListenerAbort: AbortController | null = null;
		let resizeObserver: ResizeObserver | null = null;
		let lastStageWidth = 0;
		let openSettingsFn: (() => void) | null = null;
		let closeSettingsFn: (() => void) | null = null;
		let openContextMenuFn: ((state: ContextMenuState) => void) | null = null;
		let closeContextMenuFn: (() => void) | null = null;
		let latestStatus: ChatConnectionStatus = { phase: 'idle', updatedAt: Date.now() };
		const statusListeners = new Set<(status: ChatConnectionStatus) => void>();
		let modalHostEl: HTMLElement | null = null;
		let mountedUiEl: HTMLElement | null = null;
		let mountedModalEl: HTMLElement | null = null;
		let settingsStylesInjected = false;
		let modalShadowRoot: ShadowRoot | null = null;

		const syncModalHostParent = () => {
			if (!modalHostEl || !currentPlayer) return;
			const doc = currentPlayer.ownerDocument;
			const target = (doc.fullscreenElement as HTMLElement | null) ?? doc.body;
			if (target && modalHostEl.parentElement !== target) {
				target.append(modalHostEl);
			}
		};

		const updateStatus = (status: ChatConnectionStatus) => {
			latestStatus = status;
			for (const listener of statusListeners) {
				listener(status);
			}
		};

		const isSameLanguage = (sourceLang: string | undefined, targetLang: string): boolean => {
			if (!sourceLang || sourceLang === 'auto') return false;
			const src = sourceLang.toLowerCase();
			const dst = targetLang.toLowerCase();
			return src === dst || src.split('-')[0] === dst.split('-')[0];
		};

		const translateIfNeeded = async (msg: DanmakuMessage): Promise<DanmakuMessage> => {
			const tl = configStore.current.translation;
			if (!tl.enabled || shouldSkipTranslation(msg.plainText)) return msg;
			let res: { translated?: string; sourceLang?: string } | null = null;
			try {
				res = (await browser.runtime.sendMessage({
					type: 'translate',
					text: msg.plainText,
					config: tl,
				})) as { translated?: string; sourceLang?: string } | null;
			} catch {
				return msg;
			}
			if (!res?.translated) return msg;
			if (isSameLanguage(res.sourceLang, tl.targetLang)) return msg;
			if (
				res.sourceLang &&
				tl.excludeLangs.some((l) => l.toLowerCase() === res.sourceLang?.toLowerCase())
			) {
				return msg;
			}
			return {
				...msg,
				runs: [{ kind: 'text', text: res.translated }],
				originalText: msg.plainText,
				translatedFrom: res.sourceLang,
			};
		};

		const dispatchMessage = async (rawMsg: DanmakuMessage, initialElapsedMs = 0) => {
			const session = videoSessionId;
			const filtered = filter.apply(rawMsg);
			if (!filtered) return;
			if (filtered.id && (recentMsgIds.has(filtered.id) || engine.has(filtered.id))) return;
			const cfg = configStore.current;
			if (!cfg.general.enabled) return;

			const isBackfill = initialElapsedMs > 0;
			if (
				!isBackfill &&
				cfg.filter.simultaneous === 'merge' &&
				engine.tryMergeDuplicate(filtered)
			) {
				if (filtered.id) recentMsgIds.set(filtered.id, true);
				return;
			}
			if (!isBackfill && cfg.translation.enabled && cfg.translation.timing === 'eager') {
				if (filtered.id) recentMsgIds.set(filtered.id, true);
				const translated = await translateIfNeeded(filtered);
				if (
					session !== videoSessionId ||
					!configStore.current.general.enabled ||
					!isPlayerVisible()
				)
					return;
				engine.add(translated);
				return;
			}

			const added = engine.add(filtered, isBackfill ? { initialElapsedMs } : undefined);
			if (!added) return;
			if (filtered.id) recentMsgIds.set(filtered.id, true);
			if (cfg.translation.enabled && (cfg.translation.timing === 'lazy' || isBackfill)) {
				void translateIfNeeded(filtered).then((translated) => {
					if (session !== videoSessionId) return;
					if (translated !== filtered) engine.updateMessage(filtered.id, translated);
				});
			}
		};

		const isPlayerVisible = (): boolean => {
			const pipWin = pip.window;
			if (pipWin) {
				return pipWin.document.visibilityState !== 'hidden';
			}
			if (document.pictureInPictureElement) {
				return false;
			}
			return document.visibilityState !== 'hidden';
		};

		const getBackfillWindowMs = (): number => {
			const width =
				lastStageWidth > 0 ? lastStageWidth : currentPlayer?.getBoundingClientRect().width || 1280;
			const rate = currentVideo?.playbackRate || 1;
			return Math.ceil(resolveMaxItemDurationMs(configStore.current, width) * rate) + 1000;
		};

		const handleTimedActions = (
			entries: Array<{ action: YtLiveChatAction; initialElapsedMs?: number }>,
			isBackfill = false,
		) => {
			const cfg = configStore.current;
			if (!cfg.general.enabled || !isPlayerVisible()) return;

			let addedInBatch = 0;
			for (const { action, initialElapsedMs = 0 } of entries) {
				if (action.addChatItemAction?.item) {
					if (
						!isBackfill &&
						cfg.filter.simultaneous === 'first' &&
						addedInBatch > 0 &&
						action.addChatItemAction.item.liveChatTextMessageRenderer
					) {
						continue;
					}
					const parsed = parseChatItem(action.addChatItemAction.item, cfg.visibility);
					if (parsed) {
						addedInBatch++;
						void dispatchMessage(parsed, initialElapsedMs);
					}
				} else if (action.markChatItemAsDeletedAction?.targetItemId) {
					engine.deleteById(action.markChatItemAsDeletedAction.targetItemId);
				} else if (action.markChatItemsByAuthorAsDeletedAction?.externalChannelId) {
					engine.deleteByAuthor(action.markChatItemsByAuthorAsDeletedAction.externalChannelId);
				} else if (
					action.replaceChatItemAction?.targetItemId &&
					action.replaceChatItemAction.replacementItem
				) {
					engine.deleteById(action.replaceChatItemAction.targetItemId);
					const parsed = parseChatItem(
						action.replaceChatItemAction.replacementItem,
						cfg.visibility,
					);
					if (parsed) void dispatchMessage(parsed, initialElapsedMs);
				}
			}
		};

		const handleActions = (actions: YtLiveChatAction[]) => {
			handleTimedActions(
				actions.map((action) => ({ action })),
				false,
			);
		};

		const hydrateDirectReplayWindow = () => {
			if (!currentVideo || !activeStreamInfo?.isReplay || activeSource !== 'direct') return;
			const rate = currentVideo.playbackRate || 1;
			const curOffsetMs = Math.max(
				0,
				(currentVideo.currentTime - configStore.current.general.timeShiftSec) * 1000,
			);
			const windowMs = getBackfillWindowMs();
			const entries = replayBuffer.getWindowActions(curOffsetMs - windowMs, curOffsetMs);
			if (entries.length === 0) return;
			const timed = entries.map(({ offsetMs, action }) => {
				const rawElapsedMs = Math.max(0, (curOffsetMs - offsetMs) / rate);
				return {
					action,
					initialElapsedMs: rawElapsedMs < 400 ? 0 : rawElapsedMs,
				};
			});
			handleTimedActions(timed, true);
		};

		const clearLivePaceTimers = () => {
			if (livePaceTimer) {
				clearTimeout(livePaceTimer);
				livePaceTimer = 0;
			}
			livePaceQueue.length = 0;
			lastLiveBatchAt = 0;
			avgLiveCycleMs = 0;
		};

		const scheduleNextPaceDrain = () => {
			if (livePaceTimer || livePaceQueue.length === 0) return;
			const first = livePaceQueue[0];
			if (!first) return;
			const waitMs = Math.max(0, Math.round(first.dueAt - performance.now()));
			livePaceTimer = window.setTimeout(() => {
				livePaceTimer = 0;
				const now = performance.now();
				const ready: YtLiveChatAction[] = [];
				let splitIdx = 0;
				// Coalesce items due within the next ~16ms frame into one batch.
				while (splitIdx < livePaceQueue.length) {
					const entry = livePaceQueue[splitIdx];
					if (!entry || entry.dueAt > now + 16) break;
					ready.push(entry.action);
					splitIdx++;
				}
				if (splitIdx > 0) {
					livePaceQueue.splice(0, splitIdx);
					handleActions(ready);
				}
				scheduleNextPaceDrain();
			}, waitMs);
		};

		const extractActionTimestampMs = (action: YtLiveChatAction): number | null => {
			const item = action.addChatItemAction?.item;
			if (!item) return null;
			const renderer =
				item.liveChatTextMessageRenderer ??
				item.liveChatPaidMessageRenderer ??
				item.liveChatPaidStickerRenderer ??
				item.liveChatMembershipItemRenderer ??
				item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer ??
				item.liveChatViewerEngagementMessageRenderer;
			if (!renderer?.timestampUsec) return null;
			const usec = Number(renderer.timestampUsec);
			return Number.isFinite(usec) ? usec / 1000 : null;
		};

		const dispatchLiveBatch = (actions: YtLiveChatAction[], windowMs: number) => {
			const cfg = configStore.current;
			if (!cfg.general.enabled || !isPlayerVisible()) return;

			const now = performance.now();
			if (lastLiveBatchAt > 0) {
				const observed = Math.max(400, Math.min(now - lastLiveBatchAt, 6000));
				avgLiveCycleMs = avgLiveCycleMs > 0 ? avgLiveCycleMs * 0.65 + observed * 0.35 : observed;
			}
			lastLiveBatchAt = now;

			const immediate: YtLiveChatAction[] = [];
			const additions: YtLiveChatAction[] = [];
			for (const action of actions) {
				if (action.addChatItemAction?.item) {
					additions.push(action);
				} else {
					immediate.push(action);
				}
			}
			if (immediate.length > 0) handleActions(immediate);
			if (additions.length === 0) return;

			if (additions.length === 1 || cfg.filter.simultaneous === 'first') {
				handleActions(additions);
				return;
			}

			// Spread the batch across the full observed polling cycle (including network RTT)
			// so consecutive batches connect seamlessly without leaving blank gaps between waves.
			const paceWindow = Math.max(400, Math.min(Math.max(windowMs, avgLiveCycleMs), 5000));
			const timestamps = additions.map(extractActionTimestampMs);
			const validTs = timestamps.filter((ts): ts is number => ts !== null);
			const minTs = validTs.length >= 2 ? Math.min(...validTs) : 0;
			const maxTs = validTs.length >= 2 ? Math.max(...validTs) : 0;
			const spanMs = maxTs - minTs;

			const immediateAdditions: YtLiveChatAction[] = [];
			let queuedAny = false;
			for (let i = 0; i < additions.length; i++) {
				const action = additions[i];
				if (!action) continue;
				const ts = timestamps[i] ?? null;
				const delayMs =
					spanMs > 0 && ts !== null
						? Math.round(((ts - minTs) / spanMs) * paceWindow)
						: Math.round((i / additions.length) * paceWindow);
				if (delayMs <= 16) {
					immediateAdditions.push(action);
				} else {
					livePaceQueue.push({ dueAt: now + delayMs, action });
					queuedAny = true;
				}
			}
			if (immediateAdditions.length > 0) {
				handleActions(immediateAdditions);
			}
			if (queuedAny) {
				livePaceQueue.sort((a, b) => a.dueAt - b.dueAt);
				// Reschedule if the newly queued head is earlier than the current timer.
				if (livePaceTimer) {
					clearTimeout(livePaceTimer);
					livePaceTimer = 0;
				}
				scheduleNextPaceDrain();
			}
		};

		const syncCanvasSize = (rectOverride?: { width: number; height: number }) => {
			if (!currentPlayer) return;
			if (currentPlayer.isConnected && !engine.element.isConnected) {
				const uiHost = currentPlayer.querySelector('#yt-cd-ui-host');
				if (uiHost) {
					currentPlayer.insertBefore(engine.element, uiHost);
				} else {
					currentPlayer.append(engine.element);
				}
			}
			let w = rectOverride?.width ?? 0;
			let h = rectOverride?.height ?? 0;
			if (w <= 0 || h <= 0) {
				const rect = currentPlayer.getBoundingClientRect();
				w = rect.width;
				h = rect.height;
			}
			if (w > 0 && h > 0) {
				lastStageWidth = w;
				engine.resize(w, h);
			}
			engine.reattach?.();
			if (currentVideo) engine.setPaused(currentVideo.paused);
			syncModalHostParent();
			syncAutoSource();
		};

		const mountEngineLayer = (player: HTMLElement) => {
			engine.element.style.cssText =
				'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:12;';
			engine.updateConfig(configStore.current);
			const uiHost = player.querySelector('#yt-cd-ui-host');
			if (uiHost) {
				player.insertBefore(engine.element, uiHost);
			} else {
				player.append(engine.element);
			}
			syncCanvasSize();
			if (currentVideo) engine.setPaused(currentVideo.paused);
		};

		const switchRenderEngine = (next: DanmakuConfig) => {
			if (next.general.renderEngine === engineMode) return;
			closeContextMenuFn?.();
			if (engine.destroy) {
				engine.destroy();
			} else {
				engine.clear();
			}
			engine.element.remove();
			engineMode = next.general.renderEngine;
			engine = createEngine(next);
			if (currentPlayer) mountEngineLayer(currentPlayer);
		};

		const isNativeChatVisible = (): boolean => {
			if (document.fullscreenElement || pip.isActive) return false;
			const frame = observedChatFrame?.isConnected
				? observedChatFrame
				: document.querySelector<HTMLElement>('ytd-live-chat-frame');
			if (!frame || frame.hasAttribute('collapsed')) return false;
			const iframe = observedChatIframe?.isConnected
				? observedChatIframe
				: frame.querySelector<HTMLIFrameElement>('#chatframe');
			if (!iframe) return false;
			if (observedChatRect && observedChatIframe === iframe) {
				return observedChatRect.width > 50 && observedChatRect.height > 50;
			}
			const rect = iframe.getBoundingClientRect();
			observedChatRect = { width: rect.width, height: rect.height };
			return rect.width > 50 && rect.height > 50;
		};

		const stopDirectStream = () => {
			fetchAbort.abort();
			fetchAbort = new AbortController();
			clearLivePaceTimers();
			if (replayTickTimer) {
				clearInterval(replayTickTimer);
				replayTickTimer = 0;
			}
			if (dependentWaitTimer) {
				clearTimeout(dependentWaitTimer);
				dependentWaitTimer = 0;
			}
			replayBuffer.clear();
		};

		const stopAutoWatch = () => {
			if (autoWatchTimer) {
				clearInterval(autoWatchTimer);
				autoWatchTimer = 0;
			}
			autoChatObserver?.disconnect();
			autoChatObserver = null;
			autoChatResizeObserver?.disconnect();
			autoChatResizeObserver = null;
			observedChatFrame = null;
			observedChatIframe = null;
			observedChatRect = null;
		};

		const clearBackgroundTranslations = () => {
			try {
				void browser.runtime.sendMessage({ type: 'clearTranslationQueue' }).catch(() => {});
			} catch {
				// Ignore outside extension context.
			}
		};

		const stopFetching = () => {
			videoSessionId++;
			activeSource = null;
			activeStreamInfo = null;
			stopAutoWatch();
			stopDirectStream();
			clearBackgroundTranslations();
			replayClock.reset();
			awaitingNativeBackfill = false;
			seekTargetVideoMs = null;
			recentMsgIds.clear();
		};

		const activateNativeStream = (kind: 'live' | 'replay', showDependentHint: boolean) => {
			stopDirectStream();
			activeSource = 'native';
			lastSwitchToNativeAt = Date.now();
			awaitingNativeBackfill = kind === 'replay';
			seekTargetVideoMs =
				kind === 'replay' && currentVideo ? currentVideo.currentTime * 1000 : null;
			const signal = fetchAbort.signal;
			if (!showDependentHint) {
				updateStatus({
					phase: 'connected',
					kind,
					messageKey: 'status.connectedNativeChat',
					updatedAt: Date.now(),
				});
				return;
			}
			updateStatus({
				phase: 'connecting',
				kind,
				messageKey: 'status.waitingNativeChat',
				updatedAt: Date.now(),
			});
			dependentWaitTimer = window.setTimeout(() => {
				if (signal.aborted) return;
				if (latestStatus.phase !== 'connected') {
					updateStatus({
						phase: 'dependent_waiting',
						kind,
						messageKey: 'status.dependentHint',
						updatedAt: Date.now(),
					});
				}
			}, 3500);
		};

		const activateDirectStream = async (
			videoId: string,
			initialContinuation: string,
			isReplay: boolean,
			refreshFirst = false,
		) => {
			if (!currentVideo) return;
			stopDirectStream();
			activeSource = 'direct';
			const signal = fetchAbort.signal;
			const video = currentVideo;

			let continuation = initialContinuation;
			if (refreshFirst) {
				try {
					const nextData = await fetchInnerTube('/youtubei/v1/next', { videoId }, signal);
					if (signal.aborted) return;
					const fresh = extractChatContinuation(nextData);
					if (fresh?.continuation) {
						continuation = fresh.continuation;
					}
				} catch {
					if (signal.aborted) return;
				}
			}

			if (isReplay) {
				replayBuffer.updateOffset(
					Math.max(0, (video.currentTime - configStore.current.general.timeShiftSec) * 1000),
				);
				replayTickTimer = window.setInterval(() => {
					if (video.paused || video.ended) return;
					const offsetMs = (video.currentTime - configStore.current.general.timeShiftSec) * 1000;
					const pending = replayBuffer.getPendingActions(offsetMs);
					if (pending.length > 0) handleActions(pending);
				}, 200);

				void (async () => {
					for await (const batch of fetchReplayChatStream(
						continuation,
						video,
						() => configStore.current.general.timeShiftSec,
						signal,
						updateStatus,
						getBackfillWindowMs,
					)) {
						replayBuffer.pushActions(batch.actions);
						if (batch.isSeekResponse) {
							hydrateDirectReplayWindow();
							replayBuffer.updateOffset(
								Math.max(0, (video.currentTime - configStore.current.general.timeShiftSec) * 1000),
							);
						}
					}
				})();
			} else {
				void (async () => {
					for await (const batch of fetchLiveChatStream(
						continuation,
						signal,
						updateStatus,
						() => !configStore.current.general.enabled || !isPlayerVisible(),
						async () => {
							const nextData = await fetchInnerTube('/youtubei/v1/next', { videoId }, signal);
							const refreshed = extractChatContinuation(nextData);
							if (!refreshed || refreshed.isReplay) return null;
							return refreshed.continuation;
						},
					)) {
						// Skip initial historical burst on live join or continuation refresh.
						if (batch.isInitialBurst) continue;
						dispatchLiveBatch(batch.actions, batch.windowMs);
					}
				})();
			}
		};

		const syncAutoSource = () => {
			if (!activeStreamInfo || !currentVideo) return;
			const mode = activeStreamInfo.isReplay
				? configStore.current.general.fetchModeReplay
				: configStore.current.general.fetchModeLive;
			if (mode !== 'auto') return;

			const wantNative = isNativeChatVisible();
			if (wantNative && activeSource !== 'native') {
				activateNativeStream(activeStreamInfo.isReplay ? 'replay' : 'live', false);
			} else if (!wantNative && activeSource !== 'direct') {
				const wasNative = activeSource === 'native';
				void activateDirectStream(
					activeStreamInfo.videoId,
					activeStreamInfo.continuation,
					activeStreamInfo.isReplay,
					wasNative,
				);
			}
		};

		const startAutoWatch = () => {
			stopAutoWatch();
			const bindChatObservers = (): boolean => {
				const frame = document.querySelector<HTMLElement>('ytd-live-chat-frame');
				if (!frame) return false;
				const iframe = frame.querySelector<HTMLIFrameElement>('#chatframe');

				if (observedChatFrame !== frame) {
					autoChatObserver?.disconnect();
					observedChatFrame = frame;
					autoChatObserver = new MutationObserver(() => {
						if (!frame.isConnected) {
							observedChatFrame = null;
							observedChatIframe = null;
							observedChatRect = null;
							ensureAutoDiscovery();
							syncAutoSource();
							return;
						}
						bindChatObservers();
						syncAutoSource();
					});
					autoChatObserver.observe(frame, {
						attributes: true,
						attributeFilter: ['collapsed', 'hidden', 'style', 'class'],
						childList: true,
					});
				}

				if (iframe && observedChatIframe !== iframe) {
					autoChatResizeObserver?.disconnect();
					observedChatIframe = iframe;
					observedChatRect = null;
					autoChatResizeObserver = new ResizeObserver((entries) => {
						const rect = entries[0]?.contentRect;
						if (rect) {
							observedChatRect = { width: rect.width, height: rect.height };
						}
						syncAutoSource();
					});
					autoChatResizeObserver.observe(iframe);
				}

				return Boolean(observedChatFrame && observedChatIframe);
			};

			const ensureAutoDiscovery = () => {
				if (autoWatchTimer) return;
				let attempts = 0;
				autoWatchTimer = window.setInterval(() => {
					attempts++;
					const bound = bindChatObservers();
					syncAutoSource();
					// Stop polling once the chat iframe is observed (or after ~20s if video has no sidebar chat).
					if (bound || attempts >= 16) {
						clearInterval(autoWatchTimer);
						autoWatchTimer = 0;
					}
				}, 1200);
			};

			if (!bindChatObservers()) {
				ensureAutoDiscovery();
			}
		};

		const resolveChatContinuation = async (
			ytData: unknown,
			videoId: string,
			signal: AbortSignal,
		): Promise<{ continuation: string; isReplay: boolean } | null> => {
			const dataVideoId = extractVideoIdFromData(ytData);
			if (!dataVideoId || dataVideoId === videoId) {
				const direct = extractChatContinuation(ytData);
				if (direct) return direct;
			}

			// Fallback: query InnerTube /next directly so SPA navigation or script-parse
			// misses still resolve the live/replay chat continuation reliably.
			updateStatus({
				phase: 'connecting',
				messageKey: 'status.fetchingInfo',
				updatedAt: Date.now(),
			});
			const slowTimer = setTimeout(() => {
				if (!signal.aborted) {
					updateStatus({
						phase: 'slow',
						messageKey: 'status.fetchingInfoSlow',
						updatedAt: Date.now(),
					});
				}
			}, 5000);

			try {
				const nextData = await fetchInnerTube('/youtubei/v1/next', { videoId }, signal);
				return extractChatContinuation(nextData);
			} finally {
				clearTimeout(slowTimer);
			}
		};

		const startIndependentFetch = async (ytData?: unknown) => {
			stopFetching();
			syncCanvasSize();
			if (!currentVideo) return;
			const videoId = getCurrentVideoId();
			if (!videoId) {
				updateStatus({ phase: 'idle', updatedAt: Date.now() });
				return;
			}

			const signal = fetchAbort.signal;
			let info: { continuation: string; isReplay: boolean } | null = null;
			try {
				info = await resolveChatContinuation(ytData, videoId, signal);
			} catch (err) {
				if (signal.aborted) return;
				const reason = err instanceof Error && err.message ? err.message : t('err.networkError');
				updateStatus({
					phase: 'error',
					messageKey: 'status.fetchInfoFailed',
					messageParams: { reason },
					updatedAt: Date.now(),
				});
				return;
			}
			if (signal.aborted) return;

			if (!info) {
				updateStatus({
					phase: 'no_chat',
					messageKey: 'status.noChat',
					updatedAt: Date.now(),
				});
				return;
			}

			activeStreamInfo = { videoId, continuation: info.continuation, isReplay: info.isReplay };
			const kind = info.isReplay ? 'replay' : 'live';
			const mode = info.isReplay
				? configStore.current.general.fetchModeReplay
				: configStore.current.general.fetchModeLive;

			if (mode === 'auto') {
				startAutoWatch();
				syncAutoSource();
				return;
			}

			if (mode === 'dependent') {
				activateNativeStream(kind, true);
				return;
			}

			void activateDirectStream(videoId, info.continuation, info.isReplay, false);
		};

		const updatePlayerButtonTitles = (player: HTMLElement | null, cfg: DanmakuConfig) => {
			if (!player) return;
			const locale = resolveLocale(cfg.general.language);
			const toggleBtn = player.querySelector<HTMLButtonElement>('#yt-cd-btn-toggle');
			if (toggleBtn) {
				toggleBtn.title = t('player.toggleBtn', { hotkey: cfg.general.hotkeyToggle }, locale);
				toggleBtn.style.opacity = cfg.general.enabled ? '1' : '0.45';
			}
			const settingsBtn = player.querySelector<HTMLButtonElement>('#yt-cd-btn-settings');
			if (settingsBtn) {
				settingsBtn.title = t('player.settingsBtn', { hotkey: cfg.general.hotkeySettings }, locale);
			}
			const pipBtn = player.querySelector<HTMLButtonElement>('#yt-cd-btn-pip');
			if (pipBtn) {
				pipBtn.title = t('player.pipBtn', { hotkey: cfg.general.hotkeyPip }, locale);
			}
			pip.setFitLabel(t('player.pipFitBtn', undefined, locale));
		};

		const handleContextMenu = (e: MouseEvent) => {
			if (!currentPlayer) return;
			const target = e.target as Node | null;
			if (!target || !currentPlayer.contains(target)) return;
			const targetEl = target as Element;
			if (
				typeof targetEl.closest === 'function' &&
				(targetEl.closest('#yt-cd-ui-host') || targetEl.closest('#yt-cd-modal-host'))
			)
				return;

			if (!configStore.current.general.enabled || !configStore.current.general.pauseOnRightClick) {
				closeContextMenuFn?.();
				return;
			}
			const rect = engine.element.getBoundingClientRect();
			const hit = engine.hitTest(e.clientX - rect.left, e.clientY - rect.top);
			if (!hit) {
				closeContextMenuFn?.();
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			e.stopImmediatePropagation();
			const ytMenu = currentPlayer.querySelector<HTMLElement>('.ytp-contextmenu');
			if (ytMenu) ytMenu.style.display = 'none';
			const view = e.view ?? window;
			openContextMenuFn?.({
				x: e.clientX,
				y: e.clientY,
				item: hit,
				viewportWidth: view.innerWidth,
				viewportHeight: view.innerHeight,
			});
		};

		const handleOutsidePointerDown = (e: PointerEvent) => {
			const path = e.composedPath();
			const insideMenu = path.some(
				(node) =>
					Boolean(node) &&
					typeof (node as Element).classList?.contains === 'function' &&
					(node as Element).classList.contains('ctx-menu'),
			);
			if (!insideMenu) closeContextMenuFn?.();
		};

		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				closeContextMenuFn?.();
				closeSettingsFn?.();
				return;
			}
			if (e.repeat) return;
			const tag = (e.target as HTMLElement | null)?.tagName;
			if (
				tag === 'INPUT' ||
				tag === 'TEXTAREA' ||
				(e.target as HTMLElement | null)?.isContentEditable
			)
				return;
			const g = configStore.current.general;
			if (matchHotkey(e, g.hotkeyToggle)) {
				const next = !g.enabled;
				void configStore.update('general', { enabled: next });
			} else if (matchHotkey(e, g.hotkeySettings)) {
				openSettingsFn?.();
			} else if (matchHotkey(e, g.hotkeyPip) && currentPlayer) {
				togglePip();
			}
		};

		const togglePip = () => {
			if (!currentPlayer) return;
			const locale = resolveLocale(configStore.current.general.language);
			void pip.toggle(
				currentPlayer,
				syncCanvasSize,
				(pipWin, signal) => {
					pipWin.document.addEventListener('contextmenu', handleContextMenu, {
						capture: true,
						signal,
					});
					pipWin.document.addEventListener('keydown', handleKeyDown, { signal });
					pipWin.addEventListener('pointerdown', handleOutsidePointerDown, {
						capture: true,
						signal,
					});
					pipWin.document.addEventListener(
						'visibilitychange',
						() => {
							if (pipWin.document.visibilityState === 'hidden') {
								clearLivePaceTimers();
							}
						},
						{ signal },
					);
				},
				t('player.pipFitBtn', undefined, locale),
			);
		};

		const injectPlayerButtons = (player: HTMLElement) => {
			const controls = player.querySelector('.ytp-right-controls');
			if (!controls || controls.querySelector('#yt-cd-btn-settings')) return;

			const makeBtn = (id: string, title: string, svgPath: string, onClick: () => void) => {
				const btn = document.createElement('button');
				btn.id = id;
				btn.className = 'ytp-button';
				btn.title = title;
				btn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;';
				btn.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">${svgPath}</svg>`;
				btn.addEventListener('click', (e) => {
					e.stopPropagation();
					onClick();
				});
				return btn;
			};

			const g = configStore.current.general;
			const locale = resolveLocale(g.language);

			const toggleBtn = makeBtn(
				'yt-cd-btn-toggle',
				t('player.toggleBtn', { hotkey: g.hotkeyToggle }, locale),
				'<path d="M4 6h16v2H4zm4 5h12v2H8zm-4 5h10v2H4z"/>',
				() => {
					const next = !configStore.current.general.enabled;
					void configStore.update('general', { enabled: next });
				},
			);
			toggleBtn.style.opacity = g.enabled ? '1' : '0.45';

			const settingsBtn = makeBtn(
				'yt-cd-btn-settings',
				t('player.settingsBtn', { hotkey: g.hotkeySettings }, locale),
				'<path d="M19.14 12.94a7.43 7.43 0 0 0 .05-.94 7.43 7.43 0 0 0-.05-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.06 7.06 0 0 0-1.63-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.58.23-1.13.55-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .6.22l2.39-.96c.5.39 1.05.71 1.63.94l.36 2.54c.04.24.24.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.58-.23 1.13-.55 1.63-.94l2.39.96a.5.5 0 0 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/>',
				() => openSettingsFn?.(),
			);

			const pipBtn = makeBtn(
				'yt-cd-btn-pip',
				t('player.pipBtn', { hotkey: g.hotkeyPip }, locale),
				'<path d="M19 7h-8v6h8V7zm2-4H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 16H3V5h18v14z"/>',
				() => togglePip(),
			);

			controls.prepend(toggleBtn, settingsBtn, ...(pip.isSupported ? [pipBtn] : []));
		};

		const ensureSettingsStyles = () => {
			if (settingsStylesInjected || !modalShadowRoot) return;
			settingsStylesInjected = true;
			const styleEl = document.createElement('style');
			styleEl.textContent = SETTINGS_STYLES;
			modalShadowRoot.prepend(styleEl);
		};

		const mountUiOverlay = (player: HTMLElement) => {
			// Properly unmount previous Preact trees so useEffect cleanups run (no leaked subscriptions/listeners).
			if (mountedUiEl) {
				render(null, mountedUiEl);
				mountedUiEl = null;
			}
			if (mountedModalEl) {
				render(null, mountedModalEl);
				mountedModalEl = null;
			}
			settingsStylesInjected = false;
			modalShadowRoot = null;

			player.querySelector('#yt-cd-ui-host')?.remove();
			const uiHost = document.createElement('div');
			uiHost.id = 'yt-cd-ui-host';
			uiHost.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:2147483640;';
			const uiShadow = uiHost.attachShadow({ mode: 'open' });

			const uiStyleEl = document.createElement('style');
			uiStyleEl.textContent = `${STATUS_TOAST_STYLES}\n${import.meta.env.DEV ? DEV_HUD_STYLES : ''}\n.interactive{pointer-events:auto;}`;
			uiShadow.append(uiStyleEl);

			const uiMountEl = document.createElement('div');
			uiShadow.append(uiMountEl);

			// Mount SettingsPanel & ContextMenu in a top-level host (document.body / fullscreenElement)
			// so they escape #movie_player's stacking context and never get overlaid by YouTube's UI.
			document.querySelector('#yt-cd-modal-host')?.remove();
			const modalHost = document.createElement('div');
			modalHost.id = 'yt-cd-modal-host';
			modalHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
			const modalShadow = modalHost.attachShadow({ mode: 'open' });
			modalShadowRoot = modalShadow;

			// Inject lightweight theme tokens + ContextMenu styles upfront;
			// defer large SETTINGS_STYLES until first Settings open.
			const modalStyleEl = document.createElement('style');
			modalStyleEl.textContent = `${UI_THEME_TOKENS}\n${CONTEXT_MENU_STYLES}\n.interactive{pointer-events:auto;}`;
			modalShadow.append(modalStyleEl);

			const modalMountEl = document.createElement('div');
			modalShadow.append(modalMountEl);
			modalHostEl = modalHost;
			mountedUiEl = uiMountEl;
			mountedModalEl = modalMountEl;

			function PlayerHudApp() {
				const [cfg, setCfg] = useState<DanmakuConfig>(configStore.current);
				const [connStatus, setConnStatus] = useState<ChatConnectionStatus>(latestStatus);

				useEffect(() => {
					statusListeners.add(setConnStatus);
					const unsub = configStore.subscribe((next) => setCfg(next));
					return () => {
						statusListeners.delete(setConnStatus);
						unsub();
					};
				}, []);

				return (
					<div class="interactive">
						{import.meta.env.DEV && (
							<DevBenchHud
								engine={engine}
								onInjectStress={(msgs) => {
									for (const m of msgs) void dispatchMessage(m);
								}}
							/>
						)}
						{cfg.general.enabled && (
							<StatusToast
								status={connStatus}
								locale={resolveLocale(cfg.general.language)}
								onRetry={() => void startIndependentFetch(undefined)}
								onSwitchIndependent={() => {
									void configStore.update('general', {
										fetchModeLive: 'independent',
										fetchModeReplay: 'independent',
									});
								}}
							/>
						)}
					</div>
				);
			}

			function ModalApp() {
				const [cfg, setCfg] = useState<DanmakuConfig>(configStore.current);
				const [settingsOpen, setSettingsOpen] = useState(false);
				const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
				const [connStatus, setConnStatus] = useState<ChatConnectionStatus>(latestStatus);

				const openMenu = (next: ContextMenuState) => {
					setCtxMenu((prev) => {
						if (prev && prev.item !== next.item) {
							engine.setItemPaused(prev.item, false);
						}
						engine.setItemPaused(next.item, true);
						return next;
					});
				};

				const closeMenu = () => {
					setCtxMenu((prev) => {
						if (prev) engine.setItemPaused(prev.item, false);
						return null;
					});
				};

				useEffect(() => {
					let prevConfig = configStore.current;
					openSettingsFn = () => {
						ensureSettingsStyles();
						syncModalHostParent();
						setSettingsOpen((v) => !v);
					};
					closeSettingsFn = () => setSettingsOpen(false);
					openContextMenuFn = (next) => {
						syncModalHostParent();
						openMenu(next);
					};
					closeContextMenuFn = closeMenu;
					statusListeners.add(setConnStatus);
					const unsub = configStore.subscribe((next) => {
						const prev = prevConfig;
						prevConfig = next;
						setCfg(next);
						if (next.filter !== prev.filter) {
							filter.updateConfig(next.filter);
						}
						if (next.general !== prev.general) {
							updatePlayerButtonTitles(currentPlayer, next);
						}
						if (!next.general.enabled) {
							closeContextMenuFn?.();
							clearLivePaceTimers();
							clearBackgroundTranslations();
							engine.clear();
						}
						if (next.general.renderEngine !== engineMode) {
							switchRenderEngine(next);
						} else if (
							next.appearance !== prev.appearance ||
							next.motion !== prev.motion ||
							next.visibility !== prev.visibility ||
							next.general.enabled !== prev.general.enabled
						) {
							engine.updateConfig(next);
						}
						const fetchModeChanged =
							next.general.fetchModeLive !== prevFetchModeLive ||
							next.general.fetchModeReplay !== prevFetchModeReplay;
						prevFetchModeLive = next.general.fetchModeLive;
						prevFetchModeReplay = next.general.fetchModeReplay;
						if (fetchModeChanged && currentVideo) {
							void startIndependentFetch(undefined);
						}
					});
					const onFullscreenChange = () => {
						syncModalHostParent();
						syncAutoSource();
					};
					window.addEventListener('pointerdown', handleOutsidePointerDown, true);
					document.addEventListener('fullscreenchange', onFullscreenChange);
					return () => {
						statusListeners.delete(setConnStatus);
						unsub();
						window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
						document.removeEventListener('fullscreenchange', onFullscreenChange);
					};
				}, []);

				return (
					<div class="interactive">
						{settingsOpen && (
							<SettingsPanel
								config={cfg}
								connectionStatus={connStatus}
								onUpdate={(section, patch) => void configStore.update(section, patch)}
								onReset={() => void configStore.reset()}
								onClose={() => setSettingsOpen(false)}
								onClearScreen={() => {
									closeContextMenuFn?.();
									engine.clear();
								}}
								onSendTestDanmaku={() => {
									const ts = Date.now();
									const locale = resolveLocale(configStore.current.general.language);
									const normalText = t('test.normalText', undefined, locale);
									const memberText = t('test.memberText', undefined, locale);
									const scText = t('test.scText', undefined, locale);
									const samples: DanmakuMessage[] = [
										{
											id: `test-normal-${ts}`,
											kind: 'text',
											role: 'normal',
											authorId: 'ytcd_test',
											authorName: t('test.normalAuthor', undefined, locale),
											runs: [{ kind: 'text', text: normalText }],
											plainText: normalText,
										},
										{
											id: `test-member-${ts}`,
											kind: 'text',
											role: 'member',
											authorId: 'ytcd_test_member',
											authorName: t('test.memberAuthor', undefined, locale),
											runs: [{ kind: 'text', text: memberText }],
											plainText: memberText,
										},
										{
											id: `test-sc-${ts}`,
											kind: 'paid_message',
											role: 'normal',
											authorId: 'ytcd_test_sc',
											authorName: 'Supporter',
											runs: [{ kind: 'text', text: scText }],
											plainText: scText,
											badgeText: '¥100',
											headerBg: '#1565c0',
											bodyBg: '#1e88e5',
										},
									];
									for (const msg of samples) engine.add(msg);
								}}
								onRetryConnection={() => void startIndependentFetch(undefined)}
							/>
						)}
						<ContextMenu
							state={ctxMenu}
							locale={resolveLocale(cfg.general.language)}
							onResume={(item) => engine.setItemPaused(item, false)}
							onMuteAuthor={(authorId) => {
								const next = [...new Set([...configStore.current.filter.mutedAuthors, authorId])];
								void configStore.update('filter', { mutedAuthors: next });
								engine.deleteByAuthor(authorId);
							}}
							onMuteText={(text) => {
								const next = [...new Set([...configStore.current.filter.mutedWords, text])];
								const mutedMode =
									configStore.current.filter.mutedMode === 'off'
										? 'hide'
										: configStore.current.filter.mutedMode;
								void configStore.update('filter', { mutedWords: next, mutedMode });
								if (mutedMode === 'hide' && ctxMenu?.item) {
									engine.deleteById(ctxMenu.item.message.id);
								}
							}}
							onClose={closeMenu}
						/>
					</div>
				);
			}

			render(<PlayerHudApp />, uiMountEl);
			render(<ModalApp />, modalMountEl);
			player.append(uiHost);
			syncModalHostParent();
		};

		const bindVideoListeners = (video: HTMLVideoElement) => {
			videoListenerAbort?.abort();
			videoListenerAbort = new AbortController();
			const { signal } = videoListenerAbort;

			video.addEventListener('pause', () => engine.setPaused(true), { signal });
			video.addEventListener('play', () => engine.setPaused(false), { signal });
			video.addEventListener(
				'playing',
				() => {
					engine.setPaused(false);
					if (!isSeeking && !video.seeking) lastPlaybackTime = video.currentTime;
				},
				{ signal },
			);
			video.addEventListener(
				'loadeddata',
				() => {
					if (!isSeeking && !video.seeking) lastPlaybackTime = video.currentTime;
				},
				{ signal },
			);
			video.addEventListener(
				'timeupdate',
				() => {
					if (!isSeeking && !video.seeking) lastPlaybackTime = video.currentTime;
				},
				{ signal },
			);
			video.addEventListener(
				'seeking',
				() => {
					if (!isSeeking) {
						seekStartTime = lastPlaybackTime;
						isSeeking = true;
					}
				},
				{ signal },
			);
			video.addEventListener(
				'enterpictureinpicture',
				() => {
					clearLivePaceTimers();
					closeContextMenuFn?.();
					engine.clear();
				},
				{ signal },
			);
			video.addEventListener(
				'leavepictureinpicture',
				() => {
					syncCanvasSize();
				},
				{ signal },
			);
			video.addEventListener(
				'seeked',
				() => {
					const nextTime = video.currentTime;
					const prevTime = seekStartTime ?? lastPlaybackTime;
					isSeeking = false;
					seekStartTime = null;
					lastPlaybackTime = nextTime;
					// Live streams follow real-time chat regardless of DVR scrubbing;
					// only replay VODs tie chat items to the video timeline.
					if (!activeStreamInfo?.isReplay) return;

					lastSeekAt = Date.now();
					awaitingNativeBackfill = true;
					seekTargetVideoMs = nextTime * 1000;
					closeContextMenuFn?.();
					const curOffsetMs = Math.max(
						0,
						(nextTime - configStore.current.general.timeShiftSec) * 1000,
					);
					replayBuffer.updateOffset(curOffsetMs);
					if (prevTime === null) {
						recentMsgIds.clear();
						engine.clear();
						hydrateDirectReplayWindow();
						return;
					}
					const deltaVideoMs = (nextTime - prevTime) * 1000;
					if (Math.abs(deltaVideoMs) < 50) return;
					if (deltaVideoMs < 0) {
						// Rewinding: clear recentMsgIds so rewound messages can reappear at their
						// timestamps; items still surviving on screen are deduplicated via engine.has().
						recentMsgIds.clear();
					}
					const rate = video.playbackRate || 1;
					engine.seekBy(deltaVideoMs / rate);
					hydrateDirectReplayWindow();
				},
				{ signal },
			);
			lastPlaybackTime = video.readyState >= 1 ? video.currentTime : null;
		};

		const attachToPlayer = (ytData?: unknown) => {
			const player = document.querySelector<HTMLElement>('#movie_player');
			const video = player?.querySelector<HTMLVideoElement>('video');
			if (!player || !video) return;

			const playerChanged = currentPlayer !== player;
			const videoChanged = currentVideo !== video;
			if (playerChanged) {
				currentPlayer = player;
				currentVideo = video;

				mountEngineLayer(player);

				resizeObserver?.disconnect();
				resizeObserver = new ResizeObserver((entries) => {
					const rect = entries[0]?.contentRect;
					if (rect && rect.width > 0 && rect.height > 0) {
						syncCanvasSize({ width: rect.width, height: rect.height });
					} else {
						syncCanvasSize();
					}
				});
				resizeObserver.observe(player);

				bindVideoListeners(video);
				injectPlayerButtons(player);
				mountUiOverlay(player);
			} else if (videoChanged) {
				currentVideo = video;
				bindVideoListeners(video);
				engine.setPaused(video.paused);
			}

			void startIndependentFetch(ytData);
		};

		// Capture-phase contextmenu interception so YouTube's player context menu
		// never fires or overlaps when right-clicking a danmaku.
		document.addEventListener('contextmenu', handleContextMenu, { capture: true });

		// Listen to native chatframe forwards (dependent & smart hybrid modes)
		let nonceReply: { nonce?: string } | undefined;
		try {
			nonceReply = (await browser.runtime.sendMessage({ type: 'getNonce' })) as
				| { nonce?: string }
				| undefined;
		} catch {
			nonceReply = undefined;
		}
		if (nonceReply?.nonce) {
			document.addEventListener(`ytcd-action:${nonceReply.nonce}`, (e) => {
				if (activeSource !== 'native') return;
				const actions = (e as CustomEvent<YtLiveChatAction[]>).detail;
				if (Array.isArray(actions)) {
					if (dependentWaitTimer) {
						clearTimeout(dependentWaitTimer);
						dependentWaitTimer = 0;
					}
					if (latestStatus.phase !== 'connected') {
						updateStatus({
							phase: 'connected',
							kind: latestStatus.kind,
							messageKey: 'status.connectedNativeChat',
							updatedAt: Date.now(),
						});
					}
					if (activeStreamInfo?.isReplay) {
						if (isSeeking || currentVideo?.seeking) return;
						replayClock.observeBatch(actions);
						const curVideoMs = (currentVideo?.currentTime ?? 0) * 1000;
						const rate = currentVideo?.playbackRate || 1;
						const withinGrace =
							Date.now() - lastSeekAt < 3500 || Date.now() - lastSwitchToNativeAt < 3500;
						const canBackfill = awaitingNativeBackfill && withinGrace;

						if (!canBackfill) {
							awaitingNativeBackfill = false;
							handleActions(actions);
							return;
						}

						const immediate: Array<{ action: YtLiveChatAction; initialElapsedMs?: number }> = [];
						const timedAdditions: Array<{
							action: YtLiveChatAction;
							offsetMs: number | null;
							initialElapsedMs: number;
						}> = [];
						let consumedBackfill = false;
						let allPastSeekTarget = seekTargetVideoMs !== null;

						for (const action of actions) {
							const isItemAction = Boolean(
								action.addChatItemAction?.item || action.replaceChatItemAction?.replacementItem,
							);
							if (!isItemAction) {
								immediate.push({ action });
								continue;
							}
							const msgOffsetMs = replayClock.resolveOffsetMs(action);
							if (msgOffsetMs !== null) {
								if (seekTargetVideoMs !== null && msgOffsetMs <= seekTargetVideoMs + 500) {
									allPastSeekTarget = false;
								}
								const rawElapsedMs = (curVideoMs - msgOffsetMs) / rate;
								if (rawElapsedMs < -1500) continue;
								const isHistorical =
									rawElapsedMs >= 500 &&
									(actions.length > 1 ||
										seekTargetVideoMs === null ||
										msgOffsetMs <= seekTargetVideoMs + 300);
								if (isHistorical) {
									consumedBackfill = true;
									timedAdditions.push({
										action,
										offsetMs: msgOffsetMs,
										initialElapsedMs: rawElapsedMs,
									});
								} else {
									timedAdditions.push({ action, offsetMs: msgOffsetMs, initialElapsedMs: 0 });
								}
							} else if (actions.length === 1) {
								allPastSeekTarget = false;
								timedAdditions.push({ action, offsetMs: null, initialElapsedMs: 0 });
							}
						}

						if (consumedBackfill || (timedAdditions.length > 0 && allPastSeekTarget)) {
							awaitingNativeBackfill = false;
						}

						if (consumedBackfill && timedAdditions.length > 1) {
							timedAdditions.sort(
								(a, b) =>
									(a.offsetMs ?? Number.MAX_SAFE_INTEGER) - (b.offsetMs ?? Number.MAX_SAFE_INTEGER),
							);
						}

						if (immediate.length > 0) handleTimedActions(immediate, consumedBackfill);
						if (timedAdditions.length > 0) handleTimedActions(timedAdditions, consumedBackfill);
					} else {
						// Live chat: only skip initial historical burst right after switching to native chat.
						if (Date.now() - lastSwitchToNativeAt < 2500 && actions.length > 8) return;
						handleActions(actions);
					}
				}
			});
		}

		// Hotkeys & tab visibility recovery
		document.addEventListener('keydown', handleKeyDown);
		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') {
				syncCanvasSize();
			} else if (!isPlayerVisible()) {
				clearLivePaceTimers();
			}
		});

		// YouTube SPA navigation lifecycle
		window.addEventListener('yt-navigate-start', () => {
			lastPlaybackTime = null;
			seekStartTime = null;
			isSeeking = false;
			closeContextMenuFn?.();
			stopFetching();
			engine.clear();
			updateStatus({ phase: 'idle', updatedAt: Date.now() });
		});
		window.addEventListener('yt-navigate-finish', (e) => {
			const detail = (e as CustomEvent<{ response?: unknown }>).detail;
			attachToPlayer(detail?.response ?? findInitialDataInPage());
		});

		// Read-only diagnostic hook in the extension's isolated world (zero overhead unless queried).
		(globalThis as Record<string, unknown>).__YTCD_DIAG__ = {
			version: 2,
			snapshot: () => {
				const pipWin = pip.window;
				const pipDoc = pipWin && pipWin.document !== document ? pipWin.document : null;
				const countAll = (selector: string) =>
					document.querySelectorAll(selector).length +
					(pipDoc ? pipDoc.querySelectorAll(selector).length : 0);

				return {
					ts: Date.now(),
					url: location.href,
					videoId: activeStreamInfo?.videoId ?? null,
					isReplay: activeStreamInfo?.isReplay ?? null,
					engineMode,
					activeSource,
					enabled: configStore.current.general.enabled,
					fetchModeReplay: configStore.current.general.fetchModeReplay,
					fetchModeLive: configStore.current.general.fetchModeLive,
					translateEnabled: configStore.current.translation.enabled,
					translateProvider: configStore.current.translation.provider,
					translateTiming: configStore.current.translation.timing,
					status: latestStatus,
					video: currentVideo
						? {
								currentTime: currentVideo.currentTime,
								duration: Number.isFinite(currentVideo.duration) ? currentVideo.duration : null,
								paused: currentVideo.paused,
								ended: currentVideo.ended,
								playbackRate: currentVideo.playbackRate,
								readyState: currentVideo.readyState,
							}
						: null,
					pip: {
						supported: pip.isSupported,
						active: pip.isActive,
						width: pipWin ? pipWin.innerWidth : null,
						height: pipWin ? pipWin.innerHeight : null,
						visibilityState: pipDoc ? pipDoc.visibilityState : null,
						domNodes: pipDoc ? pipDoc.getElementsByTagName('*').length : null,
						fitBtnCount: pipDoc ? pipDoc.querySelectorAll('#yt-cd-pip-fit').length : 0,
					},
					engine: engine.getDiagnostics(),
					replayBuffer: replayBuffer.getDiagnostics(),
					content: {
						recentMsgIdsSize: recentMsgIds.size,
						livePaceQueueLength: livePaceQueue.length,
						hasLivePaceTimer: livePaceTimer !== 0,
						isPlayerVisible: isPlayerVisible(),
						documentVisibility: document.visibilityState,
						statusListenersSize: statusListeners.size,
						hasReplayTickTimer: replayTickTimer !== 0,
						hasAutoWatchTimer: autoWatchTimer !== 0,
						hasResizeObserver: resizeObserver !== null,
						hasAutoChatObserver: autoChatObserver !== null,
						hasAutoChatResizeObserver: autoChatResizeObserver !== null,
						uiHostCount: countAll('#yt-cd-ui-host'),
						modalHostCount: countAll('#yt-cd-modal-host'),
						cssLayerCount: countAll('#yt-cd-css-layer'),
						canvasLayerCount: countAll('#yt-cd-canvas'),
						shadowUiChildren: mountedUiEl?.childElementCount ?? 0,
					},
				};
			},
		};

		// Initial attach (with short retry if YouTube player is still hydrating)
		const tryInitialAttach = (attempts = 0) => {
			if (document.querySelector('#movie_player video')) {
				attachToPlayer(findInitialDataInPage());
			} else if (attempts < 20) {
				setTimeout(() => tryInitialAttach(attempts + 1), 500);
			}
		};
		tryInitialAttach();
	},
});
