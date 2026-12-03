import { useEffect, useRef, useState } from 'preact/hooks';
import { type LocaleCode, t } from '../i18n';
import { type ChatConnectionStatus, resolveStatusMessage } from '../youtube/chatFetcher';

interface StatusToastProps {
	status: ChatConnectionStatus;
	locale?: LocaleCode;
	onRetry: () => void;
	onSwitchIndependent?: () => void;
}

export const STATUS_TOAST_STYLES = `
.status-toast {
	position: absolute;
	top: 14px;
	right: 14px;
	z-index: 2147483644;
	display: inline-flex;
	align-items: center;
	gap: 8px;
	max-width: min(380px, calc(100% - 28px));
	padding: 7px 10px 7px 12px;
	border-radius: 10px;
	background: rgba(15, 23, 42, 0.94);
	border: 1px solid rgba(148, 163, 184, 0.28);
	box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
	font-size: 12px;
	line-height: 1.4;
	color: #f1f5f9;
	pointer-events: auto;
}
.status-toast.tone-error {
	border-color: rgba(239, 68, 68, 0.55);
}
.status-toast.tone-warn {
	border-color: rgba(245, 158, 11, 0.55);
}
.status-toast.tone-ok {
	border-color: rgba(34, 197, 94, 0.55);
}
.status-dot {
	width: 8px;
	height: 8px;
	border-radius: 50%;
	flex-shrink: 0;
}
.tone-error .status-dot { background: #ef4444; }
.tone-warn .status-dot {
	background: #f59e0b;
	animation: ytcd-pulse 1.2s ease-in-out infinite;
}
.tone-ok .status-dot { background: #22c55e; }
.tone-info .status-dot { background: #38bdf8; }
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
	border: 1px solid rgba(148, 163, 184, 0.3);
	background: rgba(30, 41, 59, 0.95);
	color: #f8fafc;
	font-size: 11px;
	padding: 2px 8px;
	border-radius: 6px;
	cursor: pointer;
	flex-shrink: 0;
}
.status-action:hover { background: rgba(51, 65, 85, 0.95); }
.status-close {
	border: none;
	background: transparent;
	color: #94a3b8;
	font-size: 14px;
	line-height: 1;
	padding: 0 2px;
	cursor: pointer;
	flex-shrink: 0;
}
.status-close:hover { color: #f8fafc; }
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
			<span class="status-dot" />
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
				title={t('toast.dismiss', undefined, locale)}
				onClick={() => setDismissedAt(status.updatedAt)}
			>
				×
			</button>
		</div>
	);
}
