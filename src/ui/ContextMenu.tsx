import type { DanmakuItemHandle } from '../core/engineTypes';
import { type LocaleCode, t } from '../i18n';

export interface ContextMenuState {
	x: number;
	y: number;
	item: DanmakuItemHandle;
	viewportWidth?: number;
	viewportHeight?: number;
}

interface ContextMenuProps {
	state: ContextMenuState | null;
	locale?: LocaleCode;
	onResume: (item: DanmakuItemHandle) => void;
	onMuteAuthor: (authorId: string) => void;
	onMuteText: (text: string) => void;
	onClose: () => void;
}

export const CONTEXT_MENU_STYLES = `
.ctx-menu {
	position: fixed;
	z-index: 2147483646;
	min-width: 184px;
	max-width: 248px;
	background: var(--ytcd-bg-panel);
	border: 1px solid var(--ytcd-border-strong);
	border-radius: var(--ytcd-radius-md);
	padding: 6px;
	box-shadow: 0 16px 40px rgba(0, 0, 0, 0.62);
	display: flex;
	flex-direction: column;
	gap: 2px;
	font-size: var(--ytcd-text-body);
	color: var(--ytcd-text-primary);
	animation: ytcd-pop-in var(--ytcd-dur-fast) var(--ytcd-ease) both;
}
.ctx-header {
	padding: 5px 8px 7px;
	font-size: var(--ytcd-text-sm);
	color: var(--ytcd-text-muted);
	border-bottom: 1px solid var(--ytcd-border-subtle);
	margin-bottom: 4px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.ctx-btn {
	border: none;
	background: transparent;
	color: var(--ytcd-text-secondary);
	font-family: inherit;
	font-size: var(--ytcd-text-body);
	text-align: left;
	padding: 7px 9px;
	border-radius: var(--ytcd-radius-sm);
	cursor: pointer;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.ctx-btn:hover {
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-primary);
}
.ctx-btn.danger:hover {
	background: var(--ytcd-accent-soft);
	color: #ffffff;
}
.ctx-btn:focus-visible {
	outline: 2px solid var(--ytcd-accent);
	outline-offset: -1px;
}
`;

export function ContextMenu({
	state,
	locale,
	onResume,
	onMuteAuthor,
	onMuteText,
	onClose,
}: ContextMenuProps) {
	if (!state) return null;
	const { x, y, item, viewportWidth, viewportHeight } = state;
	const { authorName, authorId, plainText } = item.message;
	const vw = viewportWidth ?? window.innerWidth;
	const vh = viewportHeight ?? window.innerHeight;
	const maxX = Math.max(8, vw - 256);
	const maxY = Math.max(8, vh - 176);
	const left = Math.min(Math.max(8, x), maxX);
	const top = Math.min(Math.max(8, y), maxY);

	return (
		<div
			class="ctx-menu"
			role="menu"
			style={{ left: `${left}px`, top: `${top}px` }}
			onClick={(e) => e.stopPropagation()}
			onPointerDown={(e) => e.stopPropagation()}
			onContextMenu={(e) => {
				e.preventDefault();
				e.stopPropagation();
			}}
		>
			<div
				class="ctx-header"
				title={`${authorName || t('ctx.fallbackAuthor', undefined, locale)}: ${plainText}`}
			>
				{authorName || t('ctx.fallbackAuthor', undefined, locale)}: {plainText}
			</div>
			<button
				type="button"
				role="menuitem"
				class="ctx-btn"
				onClick={() => {
					onResume(item);
					onClose();
				}}
			>
				{t('ctx.resume', undefined, locale)}
			</button>
			{plainText && (
				<button
					type="button"
					role="menuitem"
					class="ctx-btn danger"
					onClick={() => {
						onMuteText(plainText);
						onClose();
					}}
				>
					{t('ctx.muteText', undefined, locale)}
				</button>
			)}
			{authorId && (
				<button
					type="button"
					role="menuitem"
					class="ctx-btn danger"
					onClick={() => {
						onMuteAuthor(authorId);
						onClose();
					}}
				>
					{t('ctx.muteAuthor', undefined, locale)}
				</button>
			)}
		</div>
	);
}
