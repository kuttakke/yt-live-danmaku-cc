import { type I18nKey, type LocaleCode, t } from '../i18n';
import type { YtLiveChatAction, YtReplayChatItemAction } from '../types/youtube';
import { fetchInnerTube } from './innertube';

const MIN_POLL_MS = 350;
const MAX_LIVE_POLL_MS = 2000;
const SLOW_CONNECT_MS = 5000;
const MAX_BACKOFF_MS = 10_000;
const MAX_CONSECUTIVE_REFRESHES = 3;

export interface LiveChatBatch {
	actions: YtLiveChatAction[];
	windowMs: number;
	isInitialBurst?: boolean;
}

export interface ReplayChatBatch {
	actions: YtReplayChatItemAction[];
	isSeekResponse?: boolean;
}

export type ChatStreamKind = 'live' | 'replay';

export type ChatConnectionPhase =
	| 'idle'
	| 'no_chat'
	| 'connecting'
	| 'slow'
	| 'connected'
	| 'retrying'
	| 'error'
	| 'ended'
	| 'dependent_waiting';

export interface ChatConnectionStatus {
	phase: ChatConnectionPhase;
	kind?: ChatStreamKind;
	messageKey?: I18nKey;
	messageParams?: Record<string, string | number>;
	message?: string;
	attempt?: number;
	updatedAt: number;
}

export function resolveStatusMessage(status: ChatConnectionStatus, locale?: LocaleCode): string {
	if (status.messageKey) {
		return t(status.messageKey, status.messageParams, locale);
	}
	return status.message ?? '';
}

export type ChatStatusCallback = (status: ChatConnectionStatus) => void;

interface ContinuationResponse {
	continuationContents?: {
		liveChatContinuation?: {
			actions?: unknown[];
			continuations?: Array<{
				invalidationContinuationData?: { continuation?: string; timeoutMs?: number };
				timedContinuationData?: { continuation?: string; timeoutMs?: number };
				reloadContinuationData?: { continuation?: string };
				liveChatReplayContinuationData?: {
					continuation?: string;
					timeUntilLastMessageMsec?: number;
				};
				playerSeekContinuationData?: { continuation?: string };
			}>;
		};
	};
}

function formatErrorMessage(err: unknown): string {
	if (err instanceof Error && err.message) {
		if (/failed to fetch|networkerror|load failed/i.test(err.message)) {
			return t('err.networkFailed');
		}
		return err.message;
	}
	return t('err.networkUnknown');
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (!Number.isFinite(ms) || ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

export async function* fetchLiveChatStream(
	initialContinuation: string,
	signal: AbortSignal,
	onStatus?: ChatStatusCallback,
	shouldPause?: () => boolean,
	refreshContinuation?: () => Promise<string | null>,
): AsyncGenerator<LiveChatBatch> {
	let continuation: string | undefined = initialContinuation;
	let consecutiveErrors = 0;
	let consecutiveRefreshes = 0;
	let hasConnected = false;
	let isInitialBurst = true;

	const emit = (
		phase: ChatConnectionPhase,
		messageKey?: I18nKey,
		messageParams?: Record<string, string | number>,
		attempt?: number,
	) => {
		if (signal.aborted) return;
		onStatus?.({
			phase,
			kind: 'live',
			messageKey,
			messageParams,
			attempt,
			updatedAt: Date.now(),
		});
	};

	emit('connecting', 'status.connectingLive');
	const slowTimer = setTimeout(() => {
		if (!hasConnected && !signal.aborted) {
			emit('slow', 'status.slowLive');
		}
	}, SLOW_CONNECT_MS);

	try {
		while (!signal.aborted && continuation) {
			if (hasConnected && shouldPause?.()) {
				await abortableSleep(1000, signal);
				continue;
			}
			try {
				const reqStart = Date.now();
				const json: ContinuationResponse = await fetchInnerTube<ContinuationResponse>(
					'/youtubei/v1/live_chat/get_live_chat',
					{ continuation },
					signal,
				);
				const reqElapsed = Date.now() - reqStart;
				if (!hasConnected) {
					hasConnected = true;
					clearTimeout(slowTimer);
					emit('connected', 'status.connectedLive');
				} else if (consecutiveErrors > 0) {
					emit('connected', 'status.recoveredLive');
				}
				consecutiveErrors = 0;

				const cont = json.continuationContents?.liveChatContinuation;
				const actions = (cont?.actions ?? []) as YtLiveChatAction[];
				const next = cont?.continuations?.[0];
				const data =
					next?.invalidationContinuationData ??
					next?.timedContinuationData ??
					next?.reloadContinuationData;
				const nextCont = data?.continuation;
				const timeoutMs =
					next?.invalidationContinuationData?.timeoutMs ?? next?.timedContinuationData?.timeoutMs;
				const targetIntervalMs = Math.max(
					MIN_POLL_MS,
					Math.min(timeoutMs ?? 1000, MAX_LIVE_POLL_MS),
				);
				const sleepMs = Math.max(MIN_POLL_MS, targetIntervalMs - reqElapsed);
				const expectedCycleMs = Math.max(targetIntervalMs, reqElapsed + sleepMs);

				if (actions.length > 0) {
					yield { actions, windowMs: expectedCycleMs, isInitialBurst };
					isInitialBurst = false;
				} else if (isInitialBurst) {
					isInitialBurst = false;
				}

				if (nextCont) {
					consecutiveRefreshes = 0;
					continuation = nextCont;
					await abortableSleep(sleepMs, signal);
					continue;
				}

				// Continuation missing (expired token or transient empty response after network stutter).
				// Attempt to fetch a fresh continuation before declaring the livestream ended.
				if (refreshContinuation && consecutiveRefreshes < MAX_CONSECUTIVE_REFRESHES) {
					consecutiveRefreshes++;
					emit('retrying', 'status.retryingLive', { reason: 'continuation expired' });
					const refreshed = await refreshContinuation();
					if (signal.aborted) break;
					if (refreshed) {
						continuation = refreshed;
						isInitialBurst = true;
						emit('connected', 'status.recoveredLive');
						await abortableSleep(MIN_POLL_MS, signal);
						continue;
					}
				}

				continuation = undefined;
			} catch (err) {
				if (signal.aborted) break;
				clearTimeout(slowTimer);
				consecutiveErrors++;
				const reason = formatErrorMessage(err);
				if (consecutiveErrors >= 3) {
					emit('error', 'status.errorLive', { reason }, consecutiveErrors);
				} else {
					emit('retrying', 'status.retryingLive', { reason }, consecutiveErrors);
				}
				await abortableSleep(Math.min(2000 * consecutiveErrors, MAX_BACKOFF_MS), signal);
			}
		}
		if (!signal.aborted && !continuation) {
			emit('ended', 'status.endedLive');
		}
	} finally {
		clearTimeout(slowTimer);
	}
}

export async function* fetchReplayChatStream(
	initialContinuation: string,
	video: HTMLVideoElement,
	getTimeShiftSec: () => number,
	signal: AbortSignal,
	onStatus?: ChatStatusCallback,
	getBackfillWindowMs: () => number = () => 25_000,
): AsyncGenerator<ReplayChatBatch> {
	let continuation: string | undefined = initialContinuation;
	let lastSeekCont: string | undefined;
	let seekOffsetMs: number | null = null;
	let didInitialSeek = false;
	let consecutiveErrors = 0;
	let hasConnected = false;
	let waitAbort = new AbortController();

	const emit = (
		phase: ChatConnectionPhase,
		messageKey?: I18nKey,
		messageParams?: Record<string, string | number>,
		attempt?: number,
	) => {
		if (signal.aborted) return;
		onStatus?.({
			phase,
			kind: 'replay',
			messageKey,
			messageParams,
			attempt,
			updatedAt: Date.now(),
		});
	};

	const onSeeked = () => {
		seekOffsetMs = Math.max(0, Math.round((video.currentTime - getTimeShiftSec()) * 1000));
		didInitialSeek = true;
		waitAbort.abort();
	};
	video.addEventListener('seeked', onSeeked, { signal });

	emit('connecting', 'status.connectingReplay');
	const slowTimer = setTimeout(() => {
		if (!hasConnected && !signal.aborted) {
			emit('slow', 'status.slowReplay');
		}
	}, SLOW_CONNECT_MS);

	try {
		while (!signal.aborted && continuation) {
			try {
				const activeContinuation =
					seekOffsetMs !== null && lastSeekCont ? lastSeekCont : continuation;
				const requestedSeekOffset = seekOffsetMs;
				const payload: Record<string, unknown> = { continuation: activeContinuation };
				if (seekOffsetMs !== null) {
					payload.currentPlayerState = { playerOffsetMs: String(seekOffsetMs) };
					seekOffsetMs = null;
				}
				const json = await fetchInnerTube<ContinuationResponse>(
					'/youtubei/v1/live_chat/get_live_chat_replay',
					payload,
					signal,
				);
				if (!hasConnected) {
					hasConnected = true;
					clearTimeout(slowTimer);
					emit('connected', 'status.connectedReplay');
				} else if (consecutiveErrors > 0) {
					emit('connected', 'status.recoveredReplay');
				}
				consecutiveErrors = 0;

				const cont = json.continuationContents?.liveChatContinuation;
				const actions = (cont?.actions ?? []) as YtReplayChatItemAction[];
				const continuations = cont?.continuations ?? [];
				const seekCont = continuations.find((c) => c.playerSeekContinuationData)
					?.playerSeekContinuationData?.continuation;
				const nextCont = continuations[0]?.liveChatReplayContinuationData?.continuation;
				if (seekCont) lastSeekCont = seekCont;

				const lastOffset = Number(actions.at(-1)?.replayChatItemAction?.videoOffsetTimeMsec ?? -1);
				const curMs = Math.max(0, (video.currentTime - getTimeShiftSec()) * 1000);

				// If video resumed/started deep into a VOD replay, jump straight to current timestamp
				// instead of sequentially fetching hours of old chat from 00:00.
				if (
					!didInitialSeek &&
					curMs > 5000 &&
					(lastOffset < 0 || curMs - lastOffset > 15_000) &&
					lastSeekCont
				) {
					didInitialSeek = true;
					seekOffsetMs = Math.round(curMs);
					continuation = lastSeekCont;
					continue;
				}
				didInitialSeek = true;

				// Retain recent backfill messages within the visible travel window before the seek point
				// so the engine can position in-flight danmaku directly at their historical coordinates,
				// while dropping anything older that would already be off-screen.
				const backfillWindowMs = Math.max(0, getBackfillWindowMs());
				const yieldActions =
					requestedSeekOffset !== null
						? actions.filter(
								(a) =>
									Number(a.replayChatItemAction?.videoOffsetTimeMsec ?? -Infinity) >=
									requestedSeekOffset - backfillWindowMs,
							)
						: actions;
				if (yieldActions.length > 0) {
					yield { actions: yieldActions, isSeekResponse: requestedSeekOffset !== null };
				}

				if (seekOffsetMs !== null && lastSeekCont) {
					continuation = lastSeekCont;
					continue;
				}
				continuation = nextCont;

				const rate = video.playbackRate || 1;
				const waitMs =
					lastOffset > curMs
						? Math.max(MIN_POLL_MS, Math.min(((lastOffset - curMs) / rate) * 0.85, 10000))
						: MIN_POLL_MS;

				waitAbort = new AbortController();
				const combined = AbortSignal.any([signal, waitAbort.signal]);
				await abortableSleep(waitMs, combined);
			} catch (err) {
				if (signal.aborted) break;
				clearTimeout(slowTimer);
				consecutiveErrors++;
				const reason = formatErrorMessage(err);
				if (consecutiveErrors >= 3) {
					emit('error', 'status.errorReplay', { reason }, consecutiveErrors);
				} else {
					emit('retrying', 'status.retryingReplay', { reason }, consecutiveErrors);
				}
				await abortableSleep(Math.min(2000 * consecutiveErrors, MAX_BACKOFF_MS), signal);
			}
		}
		if (!signal.aborted && !continuation) {
			emit('ended', 'status.endedReplay');
		}
	} finally {
		clearTimeout(slowTimer);
		video.removeEventListener('seeked', onSeeked);
	}
}
