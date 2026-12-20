import { useEffect, useRef, useState } from 'preact/hooks';
import { type LocaleCode, t } from '../i18n';
import { type ChatConnectionStatus, resolveStatusMessage } from '../youtube/chatFetcher';
import { UI_THEME_TOKENS } from './theme';

interface StatusToastProps {
	status: ChatConnectionStatus;
	locale?: LocaleCode;
	onRetry: () => void;
	onSwitchIndependent?: () => void;
}

export const STATUS_TOAST_STYLES = `
${UI_THEME_TOKENS}
.status-toast {
	position: absolute;
	top: 14px;
	right: 14px;
	z-index: 2147483644;
	display: inline-flex;
	align-items: center;
	gap: 9px;
	max-width: min(390px, calc(100% - 28px));
	padding: 8px 10px 8px 12px;
	border-radius: var(--ytcd-radius-md);
	background: var(--ytcd-bg-panel);
	border: 1px solid var(--ytcd-border-strong);
	box-shadow: 0 12px 32px rgba(0, 0, 0, 0.56);
	font-size: var(--ytcd-text-body);
	line-height: 1.4;
	color: var(--ytcd-text-primary);
	pointer-events: auto;
	animation: ytcd-pop-in var(--ytcd-dur-fast) var(--ytcd-ease) both;
}
.status-toast.tone-error {
	border-color: rgba(248, 113, 113, 0.45);
}
.status-toast.tone-warn {
	border-color: rgba(245, 158, 11, 0.45);
}
.status-toast.tone-ok {
	border-color: rgba(52, 211, 153, 0.45);
}
.status-toast.tone-info {
	border-color: rgba(96, 165, 250, 0.45);
}
.status-dot {
	width: 8px;
	height: 8px;
	border-radius: 50%;
	flex-shrink: 0;
}
.tone-error .status-dot { background: var(--ytcd-err); }
.tone-warn .status-dot {
	background: var(--ytcd-warn);
	animation: ytcd-pulse 1.4s ease-in-out infinite;
}
.tone-ok .status-dot { background: var(--ytcd-ok); }
.tone-info .status-dot { background: var(--ytcd-info); }
@keyframes ytcd-pulse {
	0%, 100% { opacity: 1; transform: scale(1); }
	50% { opacity: 0.45; transform: scale(0.85); }
}
.status-msg {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.status-action {
	border: 1px solid var(--ytcd-border-strong);
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-primary);
	font-family: inherit;
	font-size: var(--ytcd-text-sm);
	font-weight: 500;
	padding: 3px 9px;
	border-radius: var(--ytcd-radius-sm);
	cursor: pointer;
	flex-shrink: 0;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), border-color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.status-action:hover {
	background: var(--ytcd-bg-control-hover);
	border-color: var(--ytcd-border-hover);
}
.status-action:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 2px;
}
.status-close {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 22px;
	height: 22px;
	border: none;
	border-radius: var(--ytcd-radius-sm);
	background: transparent;
	color: var(--ytcd-text-muted);
	cursor: pointer;
	flex-shrink: 0;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.status-close:hover {
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-primary);
}
.status-close:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: 1px;
}
`;

export function StatusToast({ status, locale, onRetry, onSwitchIndependent }: StatusToastProps) {
	const [dismissedAt, setDismissedAt] = useState(0);
	const [showRecovered, setShowRecovered] = useState(false);
	const hadIssueRef = useRef(false);

	useEffect(() => {
		if (status.phase === 'slow' || status.phase === 'retrying' || status.phase === 'error') {
			hadIssueRef.current = true;
			setShowRecovered(false);
			return;
		}
		if (status.phase === 'connected' && hadIssueRef.current) {
			hadIssueRef.current = false;
			setShowRecovered(true);
			const timer = setTimeout(() => setShowRecovered(false), 2500);
			return () => clearTimeout(timer);
		}
		if (status.phase === 'idle' || status.phase === 'no_chat') {
			hadIssueRef.current = false;
			setShowRecovered(false);
		}
	}, [status.phase, status.updatedAt]);

	const isDismissed = dismissedAt >= status.updatedAt;
	if (isDismissed) return null;

	let tone: 'error' | 'warn' | 'ok' | 'info' | null = null;
	let text = resolveStatusMessage(status, locale);
	let actionLabel: string | null = null;
	let onAction: (() => void) | null = null;

	if (status.phase === 'error') {
		tone = 'error';
		text = text || t('toast.errorFallback', undefined, locale);
		actionLabel = t('toast.retry', undefined, locale);
		onAction = onRetry;
	} else if (status.phase === 'retrying') {
		tone = 'warn';
		text = text || t('toast.retryingFallback', undefined, locale);
		if (status.attempt && status.attempt > 1) {
			text = t('toast.attempt', { text, attempt: status.attempt }, locale);
		}
		actionLabel = t('toast.retryNow', undefined, locale);
		onAction = onRetry;
	} else if (status.phase === 'slow') {
		tone = 'warn';
		text = text || t('toast.slowFallback', undefined, locale);
		actionLabel = t('toast.retry', undefined, locale);
		onAction = onRetry;
	} else if (status.phase === 'dependent_waiting') {
		tone = 'info';
		text = text || t('status.dependentHint', undefined, locale);
		if (onSwitchIndependent) {
			actionLabel = t('toast.switchIndependent', undefined, locale);
			onAction = onSwitchIndependent;
		}
	} else if (status.phase === 'connected' && showRecovered) {
		tone = 'ok';
		text = text || t('toast.recoveredFallback', undefined, locale);
	}

	if (!tone) return null;

	return (
		<div
			class={`status-toast tone-${tone}`}
			role="status"
			aria-live="polite"
			onClick={(e) => e.stopPropagation()}
			onPointerDown={(e) => e.stopPropagation()}
		>
			<span class="status-dot" aria-hidden="true" />
			<span class="status-msg" title={text}>
				{text}
			</span>
			{actionLabel && onAction && (
				<button type="button" class="status-action" onClick={onAction}>
					{actionLabel}
				</button>
			)}
			<button
				type="button"
				class="status-close"
				aria-label={t('toast.dismiss', undefined, locale)}
				title={t('toast.dismiss', undefined, locale)}
				onClick={() => setDismissedAt(status.updatedAt)}
			>
				<svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
					<path
						d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
						stroke="currentColor"
						stroke-width="1.6"
						stroke-linecap="round"
					/>
				</svg>
			</button>
		</div>
	);
}
