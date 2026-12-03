import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';
import type { DanmakuEngine, DanmakuItemHandle, EngineStats } from './engineTypes';

export interface CssActiveDanmaku extends DanmakuItemHandle {
	message: DanmakuMessage;
	el: HTMLDivElement;
	animation: Animation | null;
	width: number;
	height: number;
	y: number;
	lineStart: number;
	lineEnd: number;
	duration: number;
	speed: number;
	createdAt: number;
	reversed: boolean;
	opacity: number;
	zIndex: number;
	paused: boolean;
	pausedAt: number;
}

export interface CssEngineOptions {
	container?: HTMLDivElement;
	now?: () => number;
}

const RECT_TOLERANCE = 0.01;

const LAYER_STYLES = `
:host {
	all: initial;
}
.stage {
	position: absolute;
	inset: 0;
	overflow: hidden;
	pointer-events: none;
	contain: strict;
}
.dm-item {
	position: absolute;
	left: 0;
	top: 0;
	white-space: nowrap;
	pointer-events: none;
	user-select: none;
	will-change: transform;
	contain: layout style;
	box-sizing: border-box;
}
.dm-text {
	display: inline-flex;
	align-items: center;
	paint-order: stroke fill;
	overflow: hidden;
	text-overflow: clip;
}
.dm-emoji {
	display: inline-block;
	width: 1em;
	height: 1em;
	margin: 0 0.05em;
	vertical-align: -0.15em;
	object-fit: contain;
	flex-shrink: 0;
}
.dm-card {
	display: inline-flex;
	flex-direction: column;
	overflow: hidden;
	color: #ffffff;
}
.dm-card-header {
	padding: 0 12px;
	display: flex;
	align-items: center;
	font-weight: 700;
}
.dm-card-body {
	padding: 0 12px;
	display: flex;
	align-items: center;
}
.dm-sticker {
	display: block;
	margin: 6px auto;
	object-fit: contain;
}
`;

function hexToRgba(hex: string, alpha: number): string {
	const clean = hex.replace('#', '');
	const num = Number.parseInt(clean, 16);
	if (Number.isNaN(num)) return `rgba(30, 41, 59, ${alpha})`;
	const r = (num >> 16) & 255;
	const g = (num >> 8) & 255;
	const b = num & 255;
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function buildFont(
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

export class CssDanmakuEngine implements DanmakuEngine {
	readonly element: HTMLDivElement;
	readonly #stage: HTMLDivElement;
	readonly #now: () => number;

	#config: DanmakuConfig;
	#measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
	#measureInit = false;

	#items: CssActiveDanmaku[] = [];
	#itemsById = new Map<string, CssActiveDanmaku>();
	#lanes: Set<CssActiveDanmaku>[] = [];

	#width = 0;
	#height = 0;
	#paused = false;
	#pauseStartedAt = 0;
	#lastAddMs = 0;
	#onAddSample: ((ms: number) => void) | null = null;

	constructor(config: DanmakuConfig, options: CssEngineOptions = {}) {
		this.#config = config;
		this.#now = options.now ?? (() => performance.now());

		this.element = options.container ?? document.createElement('div');
		this.element.id = 'yt-cd-css-layer';

		if (typeof this.element.attachShadow === 'function') {
			const shadow = this.element.attachShadow({ mode: 'open' });
			const styleEl = document.createElement('style');
			styleEl.textContent = LAYER_STYLES;
			shadow.append(styleEl);
			this.#stage = document.createElement('div');
			this.#stage.className = 'stage';
			shadow.append(this.#stage);
		} else {
			this.#stage = this.element;
		}

		this.#recomputeLanes();
	}

	get count(): number {
		return this.#items.length;
	}

	get stats(): EngineStats {
		return {
			activeCount: this.#items.length,
			laneCount: this.#lanes.length,
			isRunning: this.#items.length > 0 && !this.#paused,
			lastAddMs: this.#lastAddMs,
		};
	}

	setAddSampleCallback(cb: ((ms: number) => void) | null): void {
		this.#onAddSample = cb;
	}

	updateConfig(config: DanmakuConfig): void {
		this.#config = config;
		this.element.style.opacity = String(config.appearance.opacity);
		this.#recomputeLanes();
		this.#enforceLimit();
	}

	resize(width: number, height: number): void {
		const w = Math.max(0, width);
		const h = Math.max(0, height);
		if (w === this.#width && h === this.#height) return;
		this.#width = w;
		this.#height = h;
		this.#recomputeLanes();
	}

	has(id: string): boolean {
		return this.#itemsById.has(id);
	}

	tryMergeDuplicate(msg: DanmakuMessage): boolean {
		if (msg.kind !== 'text' || !msg.plainText) return false;
		const now = this.#now();
		for (let i = this.#items.length - 1; i >= 0; i--) {
			const existing = this.#items[i];
			if (!existing) continue;
			if (now - existing.createdAt > 1500) break;
			if (
				existing.message.kind === 'text' &&
				existing.message.role === msg.role &&
				existing.message.plainText === msg.plainText
			) {
				existing.message = {
					...existing.message,
					mergeCount: (existing.message.mergeCount ?? 1) + 1,
				};
				this.#renderItemContent(existing);
				return true;
			}
		}
		return false;
	}

	updateMessage(id: string, nextMessage: DanmakuMessage): boolean {
		const item = this.#itemsById.get(id);
		if (!item) return false;
		item.message = nextMessage;
		this.#renderItemContent(item);
		return true;
	}

	add(msg: DanmakuMessage): boolean {
		if (!this.#config.general.enabled) return false;
		if (!msg.id || this.#itemsById.has(msg.id)) return false;
		if (this.#width <= 0 || this.#height <= 0) return false;

		const t0 = this.#now();
		this.#pruneExpired(t0);

		const { appearance, motion } = this.#config;
		const lineHeight = appearance.fontSize * appearance.lineHeight;
		const dims = this.#measureMessage(msg);
		const maxW = Math.max(
			appearance.fontSize * 4,
			(this.#width * appearance.maxWidthPercent) / 100,
		);
		const itemWidth = Math.min(dims.width, maxW);
		const itemHeight = dims.height;

		const duration =
			motion.speedMode === 'speed' && motion.pxPerSec > 0
				? ((this.#width + itemWidth) / motion.pxPerSec) * 1000
				: Math.max(1, motion.durationSec) * 1000;
		const speed = (this.#width + itemWidth) / duration;
		const usableHeight = (this.#height * Math.max(25, Math.min(100, motion.areaPercent))) / 100;

		const placement = this.#pickLane({
			width: itemWidth,
			height: itemHeight,
			lineHeight,
			usableHeight,
			duration,
			speed,
			now: t0,
		});

		const el = document.createElement('div');
		el.className = 'dm-item';
		el.style.maxWidth = `${maxW}px`;
		if (placement.opacity < 1) el.style.opacity = String(placement.opacity);
		if (placement.zIndex !== 0) el.style.zIndex = String(placement.zIndex);

		const item: CssActiveDanmaku = {
			message: msg,
			el,
			animation: null,
			width: itemWidth,
			height: itemHeight,
			y: placement.y,
			lineStart: placement.lineStart,
			lineEnd: placement.lineEnd,
			duration,
			speed,
			createdAt: t0,
			reversed: motion.reverseX,
			opacity: placement.opacity,
			zIndex: placement.zIndex,
			paused: false,
			pausedAt: 0,
		};

		this.#renderItemContent(item);
		this.#stage.append(el);

		const startX = item.reversed ? -itemWidth : this.#width;
		const endX = item.reversed ? this.#width : -itemWidth;

		if (typeof el.animate === 'function') {
			const anim = el.animate(
				[
					{ transform: `translate3d(${startX}px, ${item.y}px, 0)` },
					{ transform: `translate3d(${endX}px, ${item.y}px, 0)` },
				],
				{
					duration,
					easing: 'linear',
					fill: 'forwards',
				},
			);
			anim.onfinish = () => {
				this.#removeItem(item);
			};
			if (this.#paused) anim.pause();
			item.animation = anim;
		} else {
			el.style.transform = `translate3d(${startX}px, ${item.y}px, 0)`;
		}

		this.#items.push(item);
		this.#itemsById.set(msg.id, item);
		const laneEnd = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < laneEnd; i++) {
			this.#lanes[i]?.add(item);
		}
		this.#enforceLimit();

		this.#lastAddMs = this.#now() - t0;
		this.#onAddSample?.(this.#lastAddMs);
		return true;
	}

	deleteById(id: string): boolean {
		const item = this.#itemsById.get(id);
		if (!item) return false;
		this.#removeItem(item);
		return true;
	}

	deleteByAuthor(authorId: string): number {
		if (!authorId) return 0;
		const targets = this.#items.filter((i) => i.message.authorId === authorId);
		for (const item of targets) this.#removeItem(item);
		return targets.length;
	}

	hitTest(localX: number, localY: number): CssActiveDanmaku | null {
		const now = this.#now();
		this.#pruneExpired(now);
		for (let i = this.#items.length - 1; i >= 0; i--) {
			const item = this.#items[i];
			if (!item) continue;
			const x = this.getItemX(item, now);
			if (
				localX >= x &&
				localX <= x + item.width &&
				localY >= item.y &&
				localY <= item.y + item.height
			) {
				return item;
			}
		}
		return null;
	}

	setItemPaused(handle: DanmakuItemHandle, paused: boolean): void {
		const item = this.#itemsById.get(handle.message.id);
		if (!item || item.paused === paused) return;
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		if (paused) {
			item.paused = true;
			item.pausedAt = effectiveNow;
			item.animation?.pause();
		} else {
			item.createdAt += Math.max(0, effectiveNow - item.pausedAt);
			item.paused = false;
			item.pausedAt = 0;
			if (!this.#paused) {
				item.animation?.play();
			}
		}
	}

	togglePauseItem(item: DanmakuItemHandle): void {
		this.setItemPaused(item, !item.paused);
	}

	setPaused(paused: boolean): void {
		if (this.#paused === paused) return;
		const now = this.#now();
		this.#paused = paused;
		if (paused) {
			this.#pauseStartedAt = now;
			for (const item of this.#items) {
				item.animation?.pause();
			}
		} else {
			const delta = now - this.#pauseStartedAt;
			for (const item of this.#items) {
				if (!item.paused) {
					item.createdAt += delta;
					item.animation?.play();
				}
			}
			this.#pauseStartedAt = 0;
		}
	}

	reattach(): void {
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		for (let i = this.#items.length - 1; i >= 0; i--) {
			const item = this.#items[i];
			if (!item || typeof item.el.animate !== 'function') continue;
			const targetTimeline = item.el.ownerDocument?.timeline;
			if (item.animation && targetTimeline && item.animation.timeline === targetTimeline) {
				continue;
			}
			const itemNow = item.paused ? item.pausedAt : effectiveNow;
			const elapsed = Math.max(0, itemNow - item.createdAt);
			const remaining = item.duration - elapsed;
			if (remaining <= 0) {
				this.#removeItem(item);
				continue;
			}
			const currentX = this.getItemX(item, now);
			const endX = item.reversed ? this.#width : -item.width;
			if (item.animation) {
				item.animation.onfinish = null;
				item.animation.cancel();
			}
			const anim = item.el.animate(
				[
					{ transform: `translate3d(${currentX}px, ${item.y}px, 0)` },
					{ transform: `translate3d(${endX}px, ${item.y}px, 0)` },
				],
				{
					duration: remaining,
					easing: 'linear',
					fill: 'forwards',
				},
			);
			anim.onfinish = () => {
				this.#removeItem(item);
			};
			if (this.#paused || item.paused) anim.pause();
			item.animation = anim;
		}
	}

	clear(): void {
		for (const item of this.#items) {
			if (item.animation) {
				item.animation.onfinish = null;
				item.animation.cancel();
			}
			item.el.remove();
		}
		this.#items.length = 0;
		this.#itemsById.clear();
		for (const lane of this.#lanes) lane.clear();
	}

	getItemX(item: CssActiveDanmaku, now: number): number {
		const effectiveNow = item.paused ? item.pausedAt : this.#paused ? this.#pauseStartedAt : now;
		const elapsed = Math.max(0, effectiveNow - item.createdAt);
		const travel = item.speed * elapsed;
		return item.reversed ? -item.width + travel : this.#width - travel;
	}

	#pruneExpired(now: number): void {
		if (this.#paused) return;
		for (let i = this.#items.length - 1; i >= 0; i--) {
			const item = this.#items[i];
			if (!item || item.paused) continue;
			if (now - item.createdAt >= item.duration) {
				this.#removeItem(item);
			}
		}
	}

	#recomputeLanes(): void {
		const { appearance, motion } = this.#config;
		const lineHeight = appearance.fontSize * appearance.lineHeight;
		const usableHeight = (this.#height * Math.max(25, Math.min(100, motion.areaPercent))) / 100;
		const computedCount =
			motion.maxLines > 0
				? motion.maxLines
				: usableHeight > 0
					? Math.max(1, Math.floor(usableHeight / lineHeight))
					: 12;
		const prev = this.#lanes.length;
		this.#lanes.length = computedCount;
		for (let i = prev; i < computedCount; i++) {
			this.#lanes[i] = new Set();
		}
	}

	#getMeasureCtx(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
		if (!this.#measureInit) {
			this.#measureInit = true;
			try {
				if (typeof OffscreenCanvas !== 'undefined') {
					this.#measureCtx = new OffscreenCanvas(1, 1).getContext('2d');
				} else if (typeof document !== 'undefined') {
					this.#measureCtx = document.createElement('canvas').getContext('2d');
				}
			} catch {
				this.#measureCtx = null;
			}
		}
		return this.#measureCtx;
	}

	#measureRunsWidth(runs: MessageRun[], fontSize: number): number {
		const mctx = this.#getMeasureCtx();
		const { fontWeight, fontFamily } = this.#config.appearance;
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

	#buildDisplayRuns(msg: DanmakuMessage): MessageRun[] {
		const runs: MessageRun[] = [];
		if (msg.kind === 'text' && this.#config.visibility.showAuthorName && msg.authorName) {
			runs.push({ kind: 'text', text: `${msg.authorName}: `, bold: true });
		}
		if (msg.translatedFrom && this.#config.translation.prefixLang) {
			runs.push({ kind: 'text', text: `[${msg.translatedFrom}] ` });
		}
		runs.push(...msg.runs);
		if (msg.originalText && this.#config.translation.showOriginal) {
			runs.push({ kind: 'text', text: ` (${msg.originalText})` });
		}
		if (msg.mergeCount && msg.mergeCount > 1) {
			runs.push({ kind: 'text', text: ` ×${msg.mergeCount}`, bold: true });
		}
		return runs;
	}

	#measureMessage(msg: DanmakuMessage): { width: number; height: number } {
		const { fontSize, lineHeight } = this.#config.appearance;
		const rowH = fontSize * lineHeight;
		if (msg.kind === 'text') {
			const runs = this.#buildDisplayRuns(msg);
			return {
				width: Math.max(fontSize, this.#measureRunsWidth(runs, fontSize) + 4),
				height: rowH,
			};
		}

		const headerFontSize = Math.round(fontSize * 0.78);
		const bodyFontSize = Math.round(fontSize * 0.92);
		const headerText = [msg.authorName, msg.badgeText].filter(Boolean).join('  ');
		const headerW =
			this.#measureRunsWidth([{ kind: 'text', text: headerText, bold: true }], headerFontSize) + 24;
		const bodyW =
			msg.kind === 'paid_sticker'
				? fontSize * 2.4 + 24
				: this.#measureRunsWidth(msg.runs, bodyFontSize) + 24;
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

	#appendRuns(target: HTMLElement, runs: MessageRun[]): void {
		for (const run of runs) {
			if (run.kind === 'emoji') {
				const img = document.createElement('img');
				img.className = 'dm-emoji';
				img.src = run.src;
				img.alt = run.alt;
				img.decoding = 'async';
				target.append(img);
				continue;
			}
			if (run.bold || run.italic) {
				const span = document.createElement('span');
				if (run.bold) span.style.fontWeight = '700';
				if (run.italic) span.style.fontStyle = 'italic';
				span.textContent = run.text;
				target.append(span);
			} else {
				target.append(document.createTextNode(run.text));
			}
		}
	}

	#renderItemContent(item: CssActiveDanmaku): void {
		const { appearance, visibility } = this.#config;
		const msg = item.message;
		const el = item.el;
		el.textContent = '';

		if (msg.kind === 'text') {
			el.className = 'dm-item dm-text';
			el.style.height = `${item.height}px`;
			el.style.lineHeight = `${item.height}px`;
			el.style.fontFamily = appearance.fontFamily;
			el.style.fontWeight = String(appearance.fontWeight);
			el.style.fontSize = `${appearance.fontSize}px`;
			el.style.color = visibility.colors[msg.role] || '#ffffff';
			el.style.webkitTextStroke =
				appearance.strokeWidth > 0
					? `${appearance.strokeWidth * 2}px ${appearance.strokeColor}`
					: '';
			el.style.textShadow =
				appearance.strokeBlur > 0 ? `0 0 ${appearance.strokeBlur}px ${appearance.strokeColor}` : '';

			this.#appendRuns(el, this.#buildDisplayRuns(msg));
			return;
		}

		// Card layout (SuperChat / SuperSticker / Membership / Gift / Poll)
		const headerFontSize = Math.round(appearance.fontSize * 0.78);
		const bodyFontSize = Math.round(appearance.fontSize * 0.92);
		const headerH = Math.ceil(headerFontSize * 1.65);
		const hasBody = msg.kind === 'paid_sticker' || msg.runs.length > 0;
		const radius = Math.round(appearance.fontSize * 0.35);

		el.className = 'dm-item dm-card';
		el.style.minWidth = `${item.width}px`;
		el.style.fontFamily = appearance.fontFamily;
		el.style.borderRadius = `${radius}px`;
		el.style.webkitTextStroke = '';
		el.style.textShadow = '';

		const header = document.createElement('div');
		header.className = 'dm-card-header';
		header.style.height = `${hasBody ? headerH : item.height}px`;
		header.style.fontSize = `${headerFontSize}px`;
		header.style.background = hexToRgba(msg.headerBg ?? '#1565c0', appearance.cardBgOpacity);
		header.textContent = [msg.authorName, msg.badgeText].filter(Boolean).join('  ');
		el.append(header);

		if (hasBody) {
			const body = document.createElement('div');
			body.className = 'dm-card-body';
			body.style.height = `${item.height - headerH}px`;
			body.style.fontSize = `${bodyFontSize}px`;
			body.style.fontWeight = String(appearance.fontWeight);
			body.style.background = hexToRgba(msg.bodyBg ?? '#1e88e5', appearance.cardBgOpacity);

			if (msg.kind === 'paid_sticker' && msg.stickerUrl) {
				const sticker = document.createElement('img');
				sticker.className = 'dm-sticker';
				sticker.src = msg.stickerUrl;
				sticker.alt = msg.plainText || 'sticker';
				const size = appearance.fontSize * 2.2;
				sticker.style.width = `${size}px`;
				sticker.style.height = `${size}px`;
				body.append(sticker);
			} else if (msg.runs.length > 0) {
				this.#appendRuns(body, msg.runs);
			}
			el.append(body);
		}
	}

	#pickLane(params: {
		width: number;
		height: number;
		lineHeight: number;
		usableHeight: number;
		duration: number;
		speed: number;
		now: number;
	}): { y: number; lineStart: number; lineEnd: number; opacity: number; zIndex: number } {
		const { width, height, lineHeight, usableHeight, duration, speed, now } = params;
		const { layoutMode, overlap, fromBottom, reverseX } = this.#config.motion;

		const makeCand = (line: number, offset = 0) => {
			const y = fromBottom
				? usableHeight - (line + offset + 1) * lineHeight
				: (line + offset) * lineHeight;
			const lineStart = Math.max(0, Math.floor(line + offset));
			const lineEnd = Math.max(
				lineStart + 1,
				Math.ceil(line + offset + (height - RECT_TOLERANCE) / lineHeight),
			);
			return { y, height, width, speed, duration, lineStart, lineEnd };
		};

		const isOverflow = (cand: { y: number; height: number }) =>
			cand.y < -RECT_TOLERANCE || cand.y + cand.height > usableHeight + RECT_TOLERANCE;

		let chosen = makeCand(0);
		if (this.#lanes.length === 0 || height >= usableHeight) {
			return {
				y: chosen.y,
				lineStart: chosen.lineStart,
				lineEnd: chosen.lineEnd,
				opacity: 1,
				zIndex: 0,
			};
		}

		if (layoutMode === 'random') {
			const remaining = Array.from(this.#lanes.keys());
			let fallback = chosen;
			while (remaining.length > 0) {
				const idx = (remaining.length * Math.random()) | 0;
				const line = remaining.splice(idx, 1)[0] ?? 0;
				const cand = makeCand(line);
				if (isOverflow(cand)) continue;
				fallback = cand;
				if (!this.#anyCollides(cand, now, reverseX)) {
					return {
						y: cand.y,
						lineStart: cand.lineStart,
						lineEnd: cand.lineEnd,
						opacity: 1,
						zIndex: 0,
					};
				}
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
		for (; line < this.#lanes.length; line++) {
			const cand = makeCand(line);
			if (isOverflow(cand)) break;
			if (!this.#anyCollides(cand, now, reverseX)) {
				return {
					y: cand.y,
					lineStart: cand.lineStart,
					lineEnd: cand.lineEnd,
					opacity: 1,
					zIndex: 0,
				};
			}
		}

		const maxLine = Math.max(1, line);
		let bestLine = 0;
		for (let i = 1; i < maxLine; i++) {
			if ((this.#lanes[i]?.size ?? 0) < (this.#lanes[bestLine]?.size ?? 0)) {
				bestLine = i;
			}
		}
		const dy = overlap === 'stagger' || overlap === 'fade-stagger' ? 0.5 : 0;
		const fadeFactor = overlap === 'fade' || overlap === 'fade-stagger' ? 0.8 : 1;
		chosen = makeCand(bestLine, dy);

		const preceding = new Set<CssActiveDanmaku>();
		for (let i = chosen.lineStart; i < Math.min(this.#lanes.length, chosen.lineEnd); i++) {
			for (const other of this.#lanes[i] ?? []) preceding.add(other);
		}
		let collCount = 0;
		for (const other of preceding) {
			if (this.#isCollidable(chosen, other, now, reverseX)) collCount++;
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

	#isCollidable(
		candidate: { y: number; height: number; width: number; speed: number; duration: number },
		preceding: CssActiveDanmaku,
		now: number,
		reversed: boolean,
	): boolean {
		const cTop = candidate.y;
		const cBottom = candidate.y + candidate.height;
		const pTop = preceding.y;
		const pBottom = preceding.y + preceding.height;
		if (cTop >= pBottom - RECT_TOLERANCE || pTop >= cBottom - RECT_TOLERANCE) return false;

		const pLeft = this.getItemX(preceding, now);
		const pRight = pLeft + preceding.width;
		const cLeft = reversed ? -candidate.width : this.#width;
		const cRight = cLeft + candidate.width;

		const posDiff = reversed ? pLeft - cRight : cLeft - pRight;
		if (posDiff <= 0) return true;
		const speedDiff = candidate.speed - preceding.speed;
		if (speedDiff <= 0) return false;
		const remaining = Math.max(0, preceding.duration - Math.max(0, now - preceding.createdAt));
		return posDiff < speedDiff * Math.min(remaining, candidate.duration);
	}

	#anyCollides(
		candidate: {
			y: number;
			height: number;
			width: number;
			speed: number;
			duration: number;
			lineStart: number;
			lineEnd: number;
		},
		now: number,
		reversed: boolean,
	): boolean {
		const end = Math.min(this.#lanes.length, candidate.lineEnd);
		for (let i = candidate.lineStart; i < end; i++) {
			for (const preceding of this.#lanes[i] ?? []) {
				if (this.#isCollidable(candidate, preceding, now, reversed)) return true;
			}
		}
		return false;
	}

	#unlinkItem(item: CssActiveDanmaku): void {
		this.#itemsById.delete(item.message.id);
		const end = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < end; i++) {
			this.#lanes[i]?.delete(item);
		}
		if (item.animation) {
			item.animation.onfinish = null;
			item.animation.cancel();
			item.animation = null;
		}
		item.el.remove();
	}

	#removeItem(item: CssActiveDanmaku): void {
		if (!this.#itemsById.has(item.message.id)) return;
		this.#unlinkItem(item);
		const idx = this.#items.indexOf(item);
		if (idx >= 0) this.#items.splice(idx, 1);
	}

	#enforceLimit(): void {
		const limit = this.#config.motion.limit;
		if (limit <= 0) return;
		while (this.#items.length > limit) {
			const oldest = this.#items.shift();
			if (oldest) this.#unlinkItem(oldest);
		}
	}
}
