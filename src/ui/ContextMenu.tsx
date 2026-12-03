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
	min-width: 170px;
	background: rgba(15, 23, 42, 0.96);
	border: 1px solid rgba(148, 163, 184, 0.28);
	border-radius: 10px;
	padding: 6px;
	box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
	display: flex;
	flex-direction: column;
	gap: 2px;
	font-size: 12px;
	color: #f1f5f9;
}
.ctx-header {
	padding: 4px 8px 6px;
	color: #94a3b8;
	border-bottom: 1px solid rgba(148, 163, 184, 0.14);
	margin-bottom: 4px;
	max-width: 220px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.ctx-btn {
	border: none;
	background: transparent;
	color: #e2e8f0;
	text-align: left;
	padding: 6px 8px;
	border-radius: 6px;
	cursor: pointer;
	font-size: 12px;
}
.ctx-btn:hover { background: rgba(239, 68, 68, 0.22); color: #fff; }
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
	const maxX = Math.max(8, vw - 236);
	const maxY = Math.max(8, vh - 168);
	const left = Math.min(Math.max(8, x), maxX);
	const top = Math.min(Math.max(8, y), maxY);

	return (
		<div
			class="ctx-menu"
			style={{ left: `${left}px`, top: `${top}px` }}
			onClick={(e) => e.stopPropagation()}
			onPointerDown={(e) => e.stopPropagation()}
			onContextMenu={(e) => {
				e.preventDefault();
				e.stopPropagation();
			}}
		>
			<div class="ctx-header">
				{authorName || t('ctx.fallbackAuthor', undefined, locale)}: {plainText}
			</div>
			<button
				type="button"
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
					class="ctx-btn"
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
					class="ctx-btn"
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
