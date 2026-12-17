import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';

export const RECT_TOLERANCE = 0.01;
const REF_STAGE_WIDTH = 1280;
const REF_STAGE_HEIGHT = 720;

export interface MeasureTextContext {
	font: string;
	measureText(text: string): { width: number };
}

export interface LaneItem {
	width: number;
	height: number;
	y: number;
	lineStart: number;
	lineEnd: number;
	duration: number;
	speed: number;
	createdAt: number;
	reversed: boolean;
	paused: boolean;
	pausedAt: number;
}

export interface LaneCandidate {
	y: number;
	height: number;
	width: number;
	speed: number;
	duration: number;
	lineStart: number;
	lineEnd: number;
	initialElapsedMs?: number;
}

export interface LanePlacement {
	y: number;
	lineStart: number;
	lineEnd: number;
	opacity: number;
	zIndex: number;
}

export function hexToRgba(hex: string, alpha: number): string {
	const clean = hex.replace('#', '');
	const num = Number.parseInt(clean, 16);
	if (Number.isNaN(num)) return `rgba(30, 41, 59, ${alpha})`;
	const r = (num >> 16) & 255;
	const g = (num >> 8) & 255;
	const b = num & 255;
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function buildFont(
	weight: number,
	size: number,
	family: string,
	bold?: boolean,
	italic?: boolean,
): string {
	const style = italic ? 'italic ' : '';
	const w = bold ? Math.max(700, weight) : weight;
	return `${style}${w} ${size}px ${family}`;
}

/**
 * Computes CSS text outline properties. For subtle widths (<= 1px), uses a
 * lightweight 4-way soft text-shadow instead of heavy `-webkit-text-stroke`
 * to stay legible on bright video while avoiding harsh judder double-edges.
 */
export function buildCssTextOutline(
	strokeWidth: number,
	strokeBlur: number,
	strokeColor: string,
): { webkitTextStroke: string; textShadow: string } {
	if (strokeWidth > 0 && strokeWidth <= 1) {
		const d = `${strokeWidth}px`;
		const blur = `${Math.max(1, strokeBlur)}px`;
		return {
			webkitTextStroke: '',
			textShadow: `${d} 0 ${blur} ${strokeColor}, 0 ${d} ${blur} ${strokeColor}, 0 -${d} ${blur} ${strokeColor}, -${d} 0 ${blur} ${strokeColor}`,
		};
	}
	return {
		webkitTextStroke: strokeWidth > 0 ? `${strokeWidth * 2}px ${strokeColor}` : '',
		textShadow: strokeBlur > 0 ? `0 0 ${strokeBlur}px ${strokeColor}` : '',
	};
}

export function buildDisplayRuns(config: DanmakuConfig, msg: DanmakuMessage): MessageRun[] {
	const runs: MessageRun[] = [];
	if (msg.kind === 'text' && config.visibility.showAuthorName && msg.authorName) {
		runs.push({ kind: 'text', text: `${msg.authorName}: `, bold: true });
	}
	if (msg.translatedFrom && config.translation.prefixLang) {
		runs.push({ kind: 'text', text: `[${msg.translatedFrom}] ` });
	}
	runs.push(...msg.runs);
	if (msg.originalText && config.translation.showOriginal) {
		runs.push({ kind: 'text', text: ` (${msg.originalText})` });
	}
	if (msg.mergeCount && msg.mergeCount > 1) {
		runs.push({ kind: 'text', text: ` ×${msg.mergeCount}`, bold: true });
	}
	return runs;
}

export function measureRunsWidth(
	mctx: MeasureTextContext | null,
	config: DanmakuConfig,
	runs: MessageRun[],
	fontSize: number,
): number {
	const { fontWeight, fontFamily } = config.appearance;
	let total = 0;
	for (const run of runs) {
		if (run.kind === 'emoji') {
			total += fontSize * 1.1;
		} else if (mctx) {
			mctx.font = buildFont(fontWeight, fontSize, fontFamily, run.bold, run.italic);
			total += mctx.measureText(run.text).width;
		} else {
			total += run.text.length * fontSize * 0.6;
		}
	}
	return Math.ceil(total);
}

export function resolveEffectiveFontSize(config: DanmakuConfig, stageHeight: number): number {
	const base = config.appearance.fontSize;
	if (!config.motion.adaptiveScale || stageHeight <= 0) return base;
	// Gentle linear scale anchored at 720p (1.0x), clamped to [0.55x, 1.25x]
	const scale = Math.max(0.55, Math.min(1.25, 0.4 + 0.6 * (stageHeight / REF_STAGE_HEIGHT)));
	return Math.max(12, Math.round(base * scale));
}

export function resolveItemDurationMs(
	config: DanmakuConfig,
	stageWidth: number,
	itemWidth: number,
): number {
	const { motion } = config;
	if (motion.speedMode === 'speed' && motion.pxPerSec > 0) {
		const speedScale =
			motion.adaptiveScale && stageWidth > 0
				? Math.max(0.65, Math.min(1.2, Math.sqrt(stageWidth / REF_STAGE_WIDTH)))
				: 1;
		return ((stageWidth + itemWidth) / (motion.pxPerSec * speedScale)) * 1000;
	}
	const baseMs = Math.max(1, motion.durationSec) * 1000;
	if (!motion.adaptiveScale || stageWidth <= 0) return baseMs;
	// Square-root scale anchored at 1280px width, clamped to [0.6x, 1.3x]
	const timeScale = Math.max(0.6, Math.min(1.3, Math.sqrt(stageWidth / REF_STAGE_WIDTH)));
	return baseMs * timeScale;
}

export function resolveMaxItemDurationMs(config: DanmakuConfig, stageWidth: number): number {
	const w = stageWidth > 0 ? stageWidth : REF_STAGE_WIDTH;
	const maxItemWidth = (w * Math.max(10, Math.min(100, config.appearance.maxWidthPercent))) / 100;
	return resolveItemDurationMs(config, w, maxItemWidth);
}

export function measureMessage(
	mctx: MeasureTextContext | null,
	config: DanmakuConfig,
	msg: DanmakuMessage,
	textExtraPad = 0,
	fontSizeOverride?: number,
): { width: number; height: number } {
	const fontSize = fontSizeOverride ?? config.appearance.fontSize;
	const { lineHeight } = config.appearance;
	const rowH = fontSize * lineHeight;
	if (msg.kind === 'text') {
		const runs = buildDisplayRuns(config, msg);
		return {
			width: Math.max(fontSize, measureRunsWidth(mctx, config, runs, fontSize) + textExtraPad),
			height: rowH,
		};
	}

	const headerFontSize = Math.round(fontSize * 0.78);
	const bodyFontSize = Math.round(fontSize * 0.92);
	const headerText = [msg.authorName, msg.badgeText].filter(Boolean).join('  ');
	const headerW =
		measureRunsWidth(
			mctx,
			config,
			[{ kind: 'text', text: headerText, bold: true }],
			headerFontSize,
		) + 24;
	const bodyW =
		msg.kind === 'paid_sticker'
			? fontSize * 2.4 + 24
			: measureRunsWidth(mctx, config, msg.runs, bodyFontSize) + 24;
	const hasBody = msg.kind === 'paid_sticker' || msg.runs.length > 0;
	const headerH = Math.ceil(headerFontSize * 1.65);
	const bodyH = !hasBody
		? 0
		: msg.kind === 'paid_sticker'
			? Math.ceil(fontSize * 2.4 + 12)
			: Math.ceil(bodyFontSize * 1.55);
	return {
		width: Math.max(140, headerW, bodyW),
		height: headerH + bodyH,
	};
}

export function computeLaneCount(
	config: DanmakuConfig,
	stageHeight: number,
	fontSizeOverride?: number,
): number {
	const { appearance, motion } = config;
	const fontSize = fontSizeOverride ?? resolveEffectiveFontSize(config, stageHeight);
	const lineHeight = fontSize * appearance.lineHeight;
	const usableHeight = (stageHeight * Math.max(25, Math.min(100, motion.areaPercent))) / 100;
	return motion.maxLines > 0
		? motion.maxLines
		: usableHeight > 0
			? Math.max(1, Math.floor(usableHeight / lineHeight))
			: 12;
}

export function getItemX(
	item: LaneItem,
	stageWidth: number,
	enginePaused: boolean,
	pauseStartedAt: number,
	now: number,
): number {
	const effectiveNow = item.paused ? item.pausedAt : enginePaused ? pauseStartedAt : now;
	const elapsed = Math.max(0, effectiveNow - item.createdAt);
	const travel = item.speed * elapsed;
	return item.reversed ? -item.width + travel : stageWidth - travel;
}

export function isCollidable<T extends LaneItem>(
	candidate: Pick<
		LaneCandidate,
		'y' | 'height' | 'width' | 'speed' | 'duration' | 'initialElapsedMs'
	>,
	preceding: T,
	stageWidth: number,
	enginePaused: boolean,
	pauseStartedAt: number,
	now: number,
	reversed: boolean,
): boolean {
	const cTop = candidate.y;
	const cBottom = candidate.y + candidate.height;
	const pTop = preceding.y;
	const pBottom = preceding.y + preceding.height;
	if (cTop >= pBottom - RECT_TOLERANCE || pTop >= cBottom - RECT_TOLERANCE) return false;

	const pLeft = getItemX(preceding, stageWidth, enginePaused, pauseStartedAt, now);
	const pRight = pLeft + preceding.width;
	const cElapsed = Math.max(0, candidate.initialElapsedMs ?? 0);
	const cTravel = candidate.speed * cElapsed;
	const cLeft = reversed ? -candidate.width + cTravel : stageWidth - cTravel;
	const cRight = cLeft + candidate.width;

	// Already overlapping horizontally at the current instant.
	if (cLeft < pRight && pLeft < cRight) return true;

	const pEffectiveNow = preceding.paused ? preceding.pausedAt : enginePaused ? pauseStartedAt : now;
	const pRem = Math.max(0, preceding.duration - Math.max(0, pEffectiveNow - preceding.createdAt));
	const cRem = Math.max(0, candidate.duration - cElapsed);
	const overlapHorizon = Math.min(pRem, cRem);
	if (overlapHorizon <= 0) return false;

	const cAhead = reversed ? cLeft >= pRight : pLeft >= cRight;
	const posDiff = cAhead
		? reversed
			? cLeft - pRight
			: pLeft - cRight
		: reversed
			? pLeft - cRight
			: cLeft - pRight;
	const speedDiff = cAhead ? preceding.speed - candidate.speed : candidate.speed - preceding.speed;
	if (speedDiff <= 0) return false;
	return posDiff < speedDiff * overlapHorizon;
}

export function isPriorityMessage(msg: DanmakuMessage): boolean {
	if (msg.kind !== 'text') return true;
	return msg.role === 'owner' || msg.role === 'moderator' || msg.role === 'you';
}

export function pickLane<T extends LaneItem>(params: {
	lanes: Set<T>[];
	config: DanmakuConfig;
	stageWidth: number;
	enginePaused: boolean;
	pauseStartedAt: number;
	width: number;
	height: number;
	lineHeight: number;
	usableHeight: number;
	duration: number;
	speed: number;
	now: number;
	initialElapsedMs?: number;
	allowDrop?: boolean;
}): LanePlacement | null {
	const {
		lanes,
		config,
		stageWidth,
		enginePaused,
		pauseStartedAt,
		width,
		height,
		lineHeight,
		usableHeight,
		duration,
		speed,
		now,
		initialElapsedMs = 0,
		allowDrop = true,
	} = params;
	const { layoutMode, overlap, fromBottom, reverseX } = config.motion;

	const makeCand = (line: number, offset = 0): LaneCandidate => {
		const y = fromBottom
			? usableHeight - (line + offset) * lineHeight - height
			: (line + offset) * lineHeight;
		const lineStart = Math.max(0, Math.floor(line + offset));
		const lineEnd = Math.max(
			lineStart + 1,
			Math.ceil(line + offset + (height - RECT_TOLERANCE) / lineHeight),
		);
		return { y, height, width, speed, duration, lineStart, lineEnd, initialElapsedMs };
	};

	const isOverflow = (cand: { y: number; height: number }) =>
		cand.y < -RECT_TOLERANCE || cand.y + cand.height > usableHeight + RECT_TOLERANCE;

	const anyCollides = (cand: LaneCandidate): boolean => {
		const end = Math.min(lanes.length, cand.lineEnd);
		for (let i = cand.lineStart; i < end; i++) {
			for (const preceding of lanes[i] ?? []) {
				if (
					isCollidable(cand, preceding, stageWidth, enginePaused, pauseStartedAt, now, reverseX)
				) {
					return true;
				}
			}
		}
		return false;
	};

	let chosen = makeCand(0);
	if (lanes.length === 0 || height >= usableHeight) {
		return {
			y: Math.max(0, chosen.y),
			lineStart: chosen.lineStart,
			lineEnd: chosen.lineEnd,
			opacity: 1,
			zIndex: 0,
		};
	}

	if (layoutMode === 'random') {
		const remaining = Array.from(lanes.keys());
		let fallback = chosen;
		while (remaining.length > 0) {
			const idx = (remaining.length * Math.random()) | 0;
			const line = remaining.splice(idx, 1)[0] ?? 0;
			const cand = makeCand(line);
			if (isOverflow(cand)) continue;
			fallback = cand;
			if (!anyCollides(cand)) {
				return {
					y: cand.y,
					lineStart: cand.lineStart,
					lineEnd: cand.lineEnd,
					opacity: 1,
					zIndex: 0,
				};
			}
		}
		if (overlap === 'drop' && allowDrop) {
			return null;
		}
		return {
			y: fallback.y,
			lineStart: fallback.lineStart,
			lineEnd: fallback.lineEnd,
			opacity: 1,
			zIndex: 0,
		};
	}

	let line = 0;
	for (; line < lanes.length; line++) {
		const cand = makeCand(line);
		if (isOverflow(cand)) break;
		if (!anyCollides(cand)) {
			return {
				y: cand.y,
				lineStart: cand.lineStart,
				lineEnd: cand.lineEnd,
				opacity: 1,
				zIndex: 0,
			};
		}
	}

	if (overlap === 'drop' && allowDrop) {
		return null;
	}

	const maxLine = Math.max(1, line);
	let bestLine = 0;
	for (let i = 1; i < maxLine; i++) {
		if ((lanes[i]?.size ?? 0) < (lanes[bestLine]?.size ?? 0)) {
			bestLine = i;
		}
	}
	// Priority messages exempted from 'drop' fall back gracefully to 'fade'.
	const effectiveOverlap = overlap === 'drop' ? 'fade' : overlap;
	const dy = effectiveOverlap === 'stagger' || effectiveOverlap === 'fade-stagger' ? 0.5 : 0;
	const fadeFactor = effectiveOverlap === 'fade' || effectiveOverlap === 'fade-stagger' ? 0.8 : 1;
	chosen = makeCand(bestLine, dy);
	if (isOverflow(chosen)) {
		chosen = makeCand(bestLine, 0);
	}

	const preceding = new Set<T>();
	for (let i = chosen.lineStart; i < Math.min(lanes.length, chosen.lineEnd); i++) {
		for (const other of lanes[i] ?? []) preceding.add(other);
	}
	let collCount = 0;
	for (const other of preceding) {
		if (isCollidable(chosen, other, stageWidth, enginePaused, pauseStartedAt, now, reverseX)) {
			collCount++;
		}
	}
	const depth = collCount || 1;
	return {
		y: chosen.y,
		lineStart: chosen.lineStart,
		lineEnd: chosen.lineEnd,
		opacity: Math.max(0.45, fadeFactor ** depth),
		zIndex: -depth,
	};
}
