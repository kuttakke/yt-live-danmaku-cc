import { buildCssTextOutline } from '../core/engineCommon';
import { resolveLocale, t } from '../i18n';
import type { DanmakuConfig } from '../types/config';

export const SETTINGS_PREVIEW_STYLES = `
.preview-sticky {
	position: sticky;
	top: 0;
	z-index: 2;
	margin: -18px 0 0;
	padding: 16px 0 14px;
	background: linear-gradient(180deg, var(--ytcd-bg-panel) 90%, rgba(18, 18, 20, 0));
}
.preview-box {
	position: relative;
	border-radius: var(--ytcd-radius-md);
	border: 1px solid var(--ytcd-border-strong);
	overflow: hidden;
	background:
		radial-gradient(circle at 80% 24%, rgba(255, 255, 255, 0.14) 0%, rgba(255, 255, 255, 0.03) 40%, transparent 68%),
		linear-gradient(135deg, #09090b 0%, #151519 52%, #232329 100%);
	box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
.appearance-stage {
	min-height: 112px;
	max-height: 176px;
	padding: 16px 16px 14px;
	display: flex;
	flex-direction: column;
	justify-content: center;
	gap: 10px;
	overflow: hidden;
}
.appearance-lines {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
}
.appearance-line {
	white-space: nowrap;
	paint-order: stroke fill;
	user-select: none;
}
.appearance-card {
	align-self: flex-start;
	display: inline-flex;
	flex-direction: column;
	border-radius: var(--ytcd-radius-sm);
	overflow: hidden;
	color: #fff;
	font-size: var(--ytcd-text-body);
	min-width: 184px;
	box-shadow: 0 4px 12px rgba(0, 0, 0, 0.34);
}
.appearance-card-hd {
	padding: 3px 10px;
	font-weight: 600;
	font-size: var(--ytcd-text-sm);
	font-variant-numeric: tabular-nums;
}
.appearance-card-bd {
	padding: 4px 10px;
	font-size: var(--ytcd-text-body);
}
.motion-preview {
	padding: 12px 14px;
	display: flex;
	align-items: center;
	gap: 16px;
}
.motion-svg {
	width: 214px;
	height: 120px;
	flex-shrink: 0;
	border-radius: var(--ytcd-radius-sm);
	border: 1px solid var(--ytcd-border-strong);
	background: var(--ytcd-bg-stage);
	display: block;
}
.motion-legend {
	display: flex;
	flex-direction: column;
	gap: 6px;
	font-size: var(--ytcd-text-sm);
	font-variant-numeric: tabular-nums;
	color: var(--ytcd-text-secondary);
	min-width: 0;
}
.motion-legend-item {
	display: flex;
	align-items: center;
	gap: 7px;
}
.motion-dot {
	width: 8px;
	height: 8px;
	border-radius: 2px;
	flex-shrink: 0;
}
.tl-preview {
	padding: 10px 14px;
	border-radius: var(--ytcd-radius-md);
	background: var(--ytcd-bg-elevated);
	border: 1px solid var(--ytcd-border-subtle);
	font-size: var(--ytcd-text-body);
	color: var(--ytcd-text-primary);
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
}
.tl-preview-label {
	font-size: var(--ytcd-text-sm);
	color: var(--ytcd-text-muted);
	flex-shrink: 0;
}
.tl-preview-text {
	font-weight: 600;
	text-shadow: 0 1px 3px rgba(0, 0, 0, 0.72);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
@keyframes ytcd-preview-slide-ltr {
	from { transform: translateX(-64px); }
	to { transform: translateX(224px); }
}
@keyframes ytcd-preview-slide-rtl {
	from { transform: translateX(224px); }
	to { transform: translateX(-64px); }
}
@media (prefers-reduced-motion: reduce) {
	.motion-speed-bar {
		animation: none !important;
		transform: translateX(48px);
	}
}
@media (max-width: 520px) {
	.motion-preview {
		flex-direction: column;
		align-items: stretch;
		gap: 12px;
	}
	.motion-svg {
		width: 100%;
		height: auto;
		aspect-ratio: 214 / 120;
	}
}
`;

function hexToRgba(hex: string, alpha: number): string {
	const clean = hex.replace('#', '');
	const num = Number.parseInt(clean, 16);
	if (Number.isNaN(num)) return `rgba(26, 26, 30, ${alpha})`;
	const r = (num >> 16) & 255;
	const g = (num >> 8) & 255;
	const b = num & 255;
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function AppearancePreview({ config }: { config: DanmakuConfig }) {
	const { appearance, visibility } = config;
	const locale = resolveLocale(config.general.language);
	const outline = buildCssTextOutline(
		appearance.strokeWidth,
		appearance.strokeBlur,
		appearance.strokeColor,
	);
	const lineStyle = (color: string) => ({
		fontSize: `${appearance.fontSize}px`,
		lineHeight: String(appearance.lineHeight),
		fontWeight: String(appearance.fontWeight),
		fontFamily: appearance.fontFamily,
		color,
		webkitTextStroke: outline.webkitTextStroke || 'none',
		textShadow: outline.textShadow || 'none',
	});

	return (
		<div class="preview-sticky">
			<section class="preview-box" aria-label={t('preview.appearanceTag', undefined, locale)}>
				<div class="appearance-stage" style={{ opacity: String(appearance.opacity) }}>
					<div class="appearance-lines">
						<div class="appearance-line" style={lineStyle(visibility.colors.normal)}>
							{t('preview.sampleNormal', undefined, locale)}
						</div>
						<div class="appearance-line" style={lineStyle(visibility.colors.member)}>
							{t('preview.sampleMember', undefined, locale)}
						</div>
					</div>
					<div class="appearance-card">
						<div
							class="appearance-card-hd"
							style={{ background: hexToRgba('#1565c0', appearance.cardBgOpacity) }}
						>
							{t('preview.sampleCardHeader', undefined, locale)}
						</div>
						<div
							class="appearance-card-bd"
							style={{ background: hexToRgba('#1e88e5', appearance.cardBgOpacity) }}
						>
							{t('preview.sampleCard', undefined, locale)}
						</div>
					</div>
				</div>
			</section>
		</div>
	);
}

export function MotionLayoutPreview({ config }: { config: DanmakuConfig }) {
	const { motion } = config;
	const locale = resolveLocale(config.general.language);
	const W = 214;
	const H = 120;
	const areaH = Math.max(
		24,
		Math.round((H * Math.max(25, Math.min(100, motion.areaPercent))) / 100),
	);
	const areaY = motion.fromBottom ? H - areaH : 0;

	const laneCount = 5;
	const laneH = areaH / laneCount;
	const barH = Math.max(6, Math.min(11, laneH * 0.62));
	const laneY = (idx: number, offset = 0) => {
		const raw = motion.fromBottom
			? H - (idx + offset + 1) * laneH + (laneH - barH) / 2
			: areaY + (idx + offset) * laneH + (laneH - barH) / 2;
		return Math.max(2, Math.min(H - barH - 2, raw));
	};

	// Harmonized neutral cinema bars to illustrate dense vs random lane distribution
	const sampleBars =
		motion.layoutMode === 'dense'
			? [
					{ lane: 0, x: 18, w: 68, color: '#a1a1aa' },
					{ lane: 0, x: 112, w: 56, color: '#a1a1aa' },
					{ lane: 1, x: 46, w: 80, color: '#8b8b96' },
					{ lane: 2, x: 24, w: 62, color: '#71717a' },
				]
			: [
					{ lane: 0, x: 96, w: 64, color: '#a1a1aa' },
					{ lane: 2, x: 22, w: 72, color: '#8b8b96' },
					{ lane: 4, x: 74, w: 68, color: '#71717a' },
					{ lane: 1, x: 134, w: 54, color: '#a1a1aa' },
				];

	// Overlap illustration bar
	const overlapDy = motion.overlap === 'stagger' || motion.overlap === 'fade-stagger' ? 0.5 : 0;
	const overlapOpacity =
		motion.overlap === 'fade' || motion.overlap === 'fade-stagger' ? 0.5 : 0.92;
	const overlapLane = motion.layoutMode === 'dense' ? 1 : 2;
	const overlapX = motion.layoutMode === 'dense' ? 68 : 44;

	// Approximate visual speed for the live moving sample bar
	const visualDurSec =
		motion.speedMode === 'speed' && motion.pxPerSec > 0
			? Math.max(1.5, Math.min(10, 960 / motion.pxPerSec))
			: Math.max(1.8, Math.min(10, motion.durationSec * 0.55));
	const slideAnim = motion.reverseX
		? `ytcd-preview-slide-ltr ${visualDurSec.toFixed(2)}s linear infinite`
		: `ytcd-preview-slide-rtl ${visualDurSec.toFixed(2)}s linear infinite`;

	const overlapLabelMap = {
		fade: t('motion.overlapFade', undefined, locale),
		drop: t('motion.overlapDrop', undefined, locale),
		'fade-stagger': t('motion.overlapFadeStagger', undefined, locale),
		stagger: t('motion.overlapStagger', undefined, locale),
		none: t('motion.overlapNone', undefined, locale),
	};

	return (
		<div class="preview-sticky">
			<div class="preview-box motion-preview">
				<svg
					class="motion-svg"
					viewBox={`0 0 ${W} ${H}`}
					role="img"
					aria-label={t('preview.motionAria', undefined, locale)}
				>
					{/* Active display area */}
					<rect x="0" y={areaY} width={W} height={areaH} fill="rgba(217, 38, 38, 0.12)" />
					{/* Boundary line */}
					{motion.areaPercent < 100 && (
						<line
							x1="0"
							y1={motion.fromBottom ? areaY : areaH}
							x2={W}
							y2={motion.fromBottom ? areaY : areaH}
							stroke="rgba(255, 143, 143, 0.65)"
							stroke-width="1"
							stroke-dasharray="4 3"
						/>
					)}
					{/* Subtle lane guide lines */}
					{Array.from({ length: laneCount - 1 }, (_, i) => {
						const ly = areaY + (i + 1) * laneH;
						return (
							<line
								key={i}
								x1="4"
								y1={ly}
								x2={W - 4}
								y2={ly}
								stroke="rgba(255, 255, 255, 0.08)"
								stroke-width="1"
							/>
						);
					})}

					{/* Live speed bar */}
					<g class="motion-speed-bar" style={{ animation: slideAnim }}>
						<rect
							x="0"
							y={laneY(0)}
							width="52"
							height={barH}
							rx="3"
							fill="#f4f4f6"
							opacity="0.95"
						/>
					</g>

					{/* Static layout sample bars */}
					{sampleBars.map((b, idx) => (
						<rect
							key={idx}
							x={b.x}
							y={laneY(b.lane)}
							width={b.w}
							height={barH}
							rx="3"
							fill={b.color}
							opacity="0.86"
						/>
					))}

					{/* Overlap strategy sample bar */}
					{motion.overlap === 'drop' ? (
						<g opacity="0.82">
							<rect
								x={overlapX}
								y={laneY(overlapLane, 0)}
								width="64"
								height={barH}
								rx="3"
								fill="rgba(248, 113, 113, 0.14)"
								stroke="#f87171"
								stroke-width="1"
								stroke-dasharray="3 2"
							/>
							<line
								x1={overlapX + 4}
								y1={laneY(overlapLane, 0) + barH / 2}
								x2={overlapX + 60}
								y2={laneY(overlapLane, 0) + barH / 2}
								stroke="#f87171"
								stroke-width="1"
								opacity="0.9"
							/>
						</g>
					) : (
						<rect
							x={overlapX}
							y={laneY(overlapLane, overlapDy)}
							width="64"
							height={barH}
							rx="3"
							fill="#f87171"
							opacity={overlapOpacity}
							stroke="rgba(255, 255, 255, 0.42)"
							stroke-width="0.8"
						/>
					)}

					{/* Direction arrow */}
					<text
						x={W - 8}
						y={H - 6}
						text-anchor="end"
						fill="rgba(244, 244, 246, 0.72)"
						font-size="10.5"
						font-family="system-ui, sans-serif"
					>
						{motion.reverseX
							? t('preview.scrollDirLtr', undefined, locale)
							: t('preview.scrollDirRtl', undefined, locale)}
					</text>
				</svg>

				<div class="motion-legend">
					<div class="motion-legend-item">
						<span class="motion-dot" style={{ background: 'rgba(217, 38, 38, 0.7)' }} />
						<span>
							{t(
								'preview.legendArea',
								{
									percent: motion.areaPercent,
									dir: motion.fromBottom
										? t('preview.dirBottom', undefined, locale)
										: t('preview.dirTop', undefined, locale),
								},
								locale,
							)}
						</span>
					</div>
					<div class="motion-legend-item">
						<span class="motion-dot" style={{ background: '#a1a1aa' }} />
						<span>
							{t(
								'preview.legendLane',
								{
									mode:
										motion.layoutMode === 'dense'
											? t('preview.laneDense', undefined, locale)
											: t('preview.laneRandom', undefined, locale),
								},
								locale,
							)}
						</span>
					</div>
					<div class="motion-legend-item">
						<span class="motion-dot" style={{ background: '#f87171' }} />
						<span>
							{t('preview.legendOverlap', { strategy: overlapLabelMap[motion.overlap] }, locale)}
						</span>
					</div>
					<div class="motion-legend-item">
						<span class="motion-dot" style={{ background: '#f4f4f6' }} />
						<span>
							{t(
								'preview.legendSpeed',
								{
									value:
										motion.speedMode === 'duration'
											? t('preview.speedDurationVal', { sec: motion.durationSec }, locale)
											: `${motion.pxPerSec}px/s`,
								},
								locale,
							)}
						</span>
					</div>
				</div>
			</div>
		</div>
	);
}

export function TranslationPreview({ config }: { config: DanmakuConfig }) {
	const { translation } = config;
	const locale = resolveLocale(config.general.language);
	const prefix = translation.prefixLang
		? `[${t('translation.previewLangTag', undefined, locale)}] `
		: '';
	const original = translation.showOriginal
		? ` (${t('translation.previewOriginal', undefined, locale)})`
		: '';
	return (
		<div class="tl-preview">
			<span class="tl-preview-label">{t('translation.previewLabel', undefined, locale)}</span>
			<span class="tl-preview-text">
				{prefix}
				{t('translation.previewText', undefined, locale)}
				{original}
			</span>
		</div>
	);
}
