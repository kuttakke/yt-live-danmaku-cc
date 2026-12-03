import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';
import type { DanmakuEngine, DanmakuItemHandle, EngineStats } from './engineTypes';
import { LRUCache } from './lruCache';

export type { EngineStats } from './engineTypes';

export type DrawingSurface = OffscreenCanvas | HTMLCanvasElement;
export type DrawingContext2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type SurfaceFactory = (width: number, height: number) => DrawingSurface;

export interface ActiveDanmaku extends DanmakuItemHandle {
	message: DanmakuMessage;
	bitmap: DrawingSurface | null;
	width: number;
	height: number;
	padX: number;
	padY: number;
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

export interface CanvasEngineOptions {
	canvas?: HTMLCanvasElement;
	surfaceFactory?: SurfaceFactory;
	now?: () => number;
}

const IMAGE_CACHE_CAPACITY = 512;
const RECT_TOLERANCE = 0.01;

function defaultSurfaceFactory(width: number, height: number): DrawingSurface {
	const w = Math.max(1, Math.ceil(width));
	const h = Math.max(1, Math.ceil(height));
	if (typeof OffscreenCanvas !== 'undefined') {
		return new OffscreenCanvas(w, h);
	}
	const c = document.createElement('canvas');
	c.width = w;
	c.height = h;
	return c;
}

function get2dContext(surface: DrawingSurface): DrawingContext2D | null {
	return surface.getContext('2d') as DrawingContext2D | null;
}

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

function drawRoundedRect(
	ctx: DrawingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
): void {
	const radius = Math.min(r, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + radius, y);
	ctx.lineTo(x + w - radius, y);
	ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
	ctx.lineTo(x + w, y + h - radius);
	ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
	ctx.lineTo(x + radius, y + h);
	ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
	ctx.lineTo(x, y + radius);
	ctx.quadraticCurveTo(x, y, x + radius, y);
	ctx.closePath();
}

export class CanvasDanmakuEngine implements DanmakuEngine {
	readonly canvas: HTMLCanvasElement;
	readonly #ctx: CanvasRenderingContext2D | null;
	readonly #surfaceFactory: SurfaceFactory;
	readonly #now: () => number;

	#config: DanmakuConfig;
	#measureSurface: DrawingSurface | null = null;
	#measureCtx: DrawingContext2D | null = null;

	#items: ActiveDanmaku[] = [];
	#itemsById = new Map<string, ActiveDanmaku>();
	#lanes: Set<ActiveDanmaku>[] = [];
	#imageCache = new LRUCache<string, HTMLImageElement>(IMAGE_CACHE_CAPACITY);
	#imagePending = new Set<string>();

	#width = 0;
	#height = 0;
	#dpr = 1;
	#rafId = 0;
	#paused = false;
	#pauseStartedAt = 0;
	#lastAddMs = 0;
	#onAddSample: ((ms: number) => void) | null = null;

	constructor(config: DanmakuConfig, options: CanvasEngineOptions = {}) {
		this.#config = config;
		this.canvas = options.canvas ?? document.createElement('canvas');
		this.canvas.id = 'yt-cd-canvas';
		this.#ctx =
			typeof this.canvas.getContext === 'function'
				? this.canvas.getContext('2d', { alpha: true })
				: null;
		this.#surfaceFactory = options.surfaceFactory ?? defaultSurfaceFactory;
		this.#now = options.now ?? (() => performance.now());
		this.#recomputeLanes();
	}

	get element(): HTMLElement {
		return this.canvas;
	}

	get count(): number {
		return this.#items.length;
	}

	get isRunning(): boolean {
		return this.#rafId !== 0;
	}

	get stats(): EngineStats {
		return {
			activeCount: this.#items.length,
			laneCount: this.#lanes.length,
			isRunning: this.#rafId !== 0,
			lastAddMs: this.#lastAddMs,
		};
	}

	setAddSampleCallback(cb: ((ms: number) => void) | null): void {
		this.#onAddSample = cb;
	}

	updateConfig(config: DanmakuConfig): void {
		this.#config = config;
		this.canvas.style.opacity = String(config.appearance.opacity);
		this.#recomputeLanes();
		this.#enforceLimit();
	}

	resize(width: number, height: number, dpr = globalThis.devicePixelRatio || 1): void {
		const w = Math.max(0, width);
		const h = Math.max(0, height);
		const nextDpr = Math.max(1, Math.min(3, dpr));
		if (w === this.#width && h === this.#height && nextDpr === this.#dpr) return;
		this.#width = w;
		this.#height = h;
		this.#dpr = nextDpr;
		if (w > 0 && h > 0) {
			this.canvas.width = Math.max(1, Math.round(w * nextDpr));
			this.canvas.height = Math.max(1, Math.round(h * nextDpr));
			this.#ctx?.setTransform(nextDpr, 0, 0, nextDpr, 0, 0);
		}
		this.#recomputeLanes();
	}

	has(id: string): boolean {
		return this.#itemsById.has(id);
	}

	/**
	 * Attempts to merge a duplicate plain-text message into an already-visible item
	 * created within the last 1.5s, bumping its `×N` badge in place.
	 */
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
				this.#rasterize(existing);
				return true;
			}
		}
		return false;
	}

	/**
	 * Updates an active item's message (e.g. after lazy translation resolves) and re-rasterizes it.
	 */
	updateMessage(id: string, nextMessage: DanmakuMessage): boolean {
		const item = this.#itemsById.get(id);
		if (!item) return false;
		item.message = nextMessage;
		this.#rasterize(item);
		return true;
	}

	add(msg: DanmakuMessage): boolean {
		if (!this.#config.general.enabled) return false;
		if (!msg.id || this.#itemsById.has(msg.id)) return false;
		if (this.#width <= 0 || this.#height <= 0) return false;

		const t0 = this.#now();
		const { appearance, motion } = this.#config;
		const lineHeight = appearance.fontSize * appearance.lineHeight;
		const padX = Math.ceil(appearance.strokeWidth + appearance.strokeBlur + 3);
		const padY = Math.ceil(appearance.strokeWidth + appearance.strokeBlur + 3);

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

		const item: ActiveDanmaku = {
			message: msg,
			bitmap: null,
			width: itemWidth,
			height: itemHeight,
			padX,
			padY,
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

		this.#rasterize(item);
		this.#items.push(item);
		this.#itemsById.set(msg.id, item);
		const laneEnd = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < laneEnd; i++) {
			this.#lanes[i]?.add(item);
		}
		this.#enforceLimit();
		this.#ensureLoop();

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

	hitTest(localX: number, localY: number): ActiveDanmaku | null {
		const now = this.#now();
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
		} else {
			item.createdAt += Math.max(0, effectiveNow - item.pausedAt);
			item.paused = false;
			item.pausedAt = 0;
			if (!this.#paused && this.#items.length > 0) {
				this.#ensureLoop();
			}
		}
		this.renderFrame(effectiveNow);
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
			this.#stopLoop();
		} else {
			const delta = now - this.#pauseStartedAt;
			for (const item of this.#items) {
				if (!item.paused) item.createdAt += delta;
			}
			this.#pauseStartedAt = 0;
			if (this.#items.length > 0) this.#ensureLoop();
		}
	}

	clear(): void {
		this.#items.length = 0;
		this.#itemsById.clear();
		for (const lane of this.#lanes) lane.clear();
		this.#stopLoop();
		this.#ctx?.clearRect(0, 0, this.#width, this.#height);
	}

	getItemX(item: ActiveDanmaku, now: number): number {
		const effectiveNow = item.paused ? item.pausedAt : this.#paused ? this.#pauseStartedAt : now;
		const elapsed = Math.max(0, effectiveNow - item.createdAt);
		const travel = item.speed * elapsed;
		return item.reversed ? -item.width + travel : this.#width - travel;
	}

	renderFrame(now = this.#now()): void {
		const ctx = this.#ctx;
		if (ctx && this.#width > 0 && this.#height > 0) {
			ctx.clearRect(0, 0, this.#width, this.#height);
		}

		let writeIdx = 0;
		let hasNegativeZ = false;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			const effectiveNow = item.paused ? item.pausedAt : now;
			if (!item.paused && effectiveNow - item.createdAt >= item.duration) {
				this.#unlinkItem(item);
				continue;
			}
			if (item.zIndex < 0) hasNegativeZ = true;
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;

		if (!ctx || writeIdx === 0) return;
		const drawList = hasNegativeZ
			? [...this.#items].sort((a, b) => a.zIndex - b.zIndex)
			: this.#items;
		for (const item of drawList) {
			if (!item.bitmap) continue;
			const x = this.getItemX(item, now);
			if (x + item.width < -item.padX || x > this.#width + item.padX) continue;
			if (item.opacity < 1) {
				ctx.globalAlpha = item.opacity;
				ctx.drawImage(
					item.bitmap,
					x - item.padX,
					item.y - item.padY,
					item.width + item.padX * 2,
					item.height + item.padY * 2,
				);
				ctx.globalAlpha = 1;
			} else {
				ctx.drawImage(
					item.bitmap,
					x - item.padX,
					item.y - item.padY,
					item.width + item.padX * 2,
					item.height + item.padY * 2,
				);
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

	#getMeasureCtx(): DrawingContext2D | null {
		if (!this.#measureCtx) {
			this.#measureSurface = this.#surfaceFactory(1, 1);
			this.#measureCtx = get2dContext(this.#measureSurface);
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
				width: Math.max(fontSize, this.#measureRunsWidth(runs, fontSize)),
				height: rowH,
			};
		}

		// Card layout (SuperChat / SuperSticker / Membership / Gift / Poll)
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

	#ensureImageLoaded(src: string, item: ActiveDanmaku): void {
		if (this.#imageCache.has(src) || this.#imagePending.has(src)) return;
		if (typeof Image === 'undefined') return;
		this.#imagePending.add(src);
		const img = new Image();
		img.crossOrigin = 'anonymous';
		img.onload = () => {
			this.#imagePending.delete(src);
			this.#imageCache.set(src, img);
			if (this.#itemsById.has(item.message.id)) {
				this.#rasterize(item);
			}
		};
		img.onerror = () => {
			this.#imagePending.delete(src);
		};
		img.src = src;
	}

	#drawRuns(
		ctx: DrawingContext2D,
		runs: MessageRun[],
		startX: number,
		centerY: number,
		fontSize: number,
		color: string,
		withStroke: boolean,
		item: ActiveDanmaku,
	): void {
		const { fontWeight, fontFamily, strokeColor, strokeWidth, strokeBlur } =
			this.#config.appearance;
		ctx.textBaseline = 'middle';
		ctx.lineJoin = 'round';
		ctx.miterLimit = 2;
		let cursorX = startX;

		for (const run of runs) {
			if (run.kind === 'emoji') {
				const size = fontSize;
				const cached = this.#imageCache.get(run.src);
				if (cached?.complete && cached.naturalWidth > 0) {
					ctx.drawImage(cached, cursorX, centerY - size / 2, size, size);
				} else {
					this.#ensureImageLoaded(run.src, item);
				}
				cursorX += size * 1.1;
				continue;
			}
			ctx.font = buildFont(fontWeight, fontSize, fontFamily, run.bold, run.italic);
			if (withStroke && strokeBlur > 0) {
				ctx.shadowColor = strokeColor;
				ctx.shadowBlur = strokeBlur;
			} else {
				ctx.shadowBlur = 0;
			}
			if (withStroke && strokeWidth > 0) {
				ctx.strokeStyle = strokeColor;
				ctx.lineWidth = strokeWidth * 2;
				ctx.strokeText(run.text, cursorX, centerY);
			}
			ctx.fillStyle = color;
			ctx.fillText(run.text, cursorX, centerY);
			cursorX += ctx.measureText(run.text).width;
		}
	}

	#rasterize(item: ActiveDanmaku): void {
		const w = Math.max(1, Math.ceil((item.width + item.padX * 2) * this.#dpr));
		const h = Math.max(1, Math.ceil((item.height + item.padY * 2) * this.#dpr));
		const surface = this.#surfaceFactory(w, h);
		const ctx = get2dContext(surface);
		if (!ctx) {
			item.bitmap = null;
			return;
		}
		ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);

		const msg = item.message;
		const { appearance, visibility } = this.#config;

		if (msg.kind === 'text') {
			const color = visibility.colors[msg.role] || '#ffffff';
			const runs = this.#buildDisplayRuns(msg);
			this.#drawRuns(
				ctx,
				runs,
				item.padX,
				item.padY + item.height / 2,
				appearance.fontSize,
				color,
				true,
				item,
			);
			item.bitmap = surface;
			return;
		}

		// Rounded card rendering for SuperChat / SuperSticker / Membership / Gift / Poll
		const headerFontSize = Math.round(appearance.fontSize * 0.78);
		const bodyFontSize = Math.round(appearance.fontSize * 0.92);
		const headerH = Math.ceil(headerFontSize * 1.65);
		const hasBody = msg.kind === 'paid_sticker' || msg.runs.length > 0;
		const radius = Math.round(appearance.fontSize * 0.35);

		ctx.save();
		drawRoundedRect(ctx, item.padX, item.padY, item.width, item.height, radius);
		ctx.clip();

		ctx.fillStyle = hexToRgba(msg.headerBg ?? '#1565c0', appearance.cardBgOpacity);
		ctx.fillRect(item.padX, item.padY, item.width, hasBody ? headerH : item.height);

		if (hasBody) {
			ctx.fillStyle = hexToRgba(msg.bodyBg ?? '#1e88e5', appearance.cardBgOpacity);
			ctx.fillRect(item.padX, item.padY + headerH, item.width, item.height - headerH);
		}

		const headerText = [msg.authorName, msg.badgeText].filter(Boolean).join('  ');
		this.#drawRuns(
			ctx,
			[{ kind: 'text', text: headerText, bold: true }],
			item.padX + 12,
			item.padY + headerH / 2,
			headerFontSize,
			'#ffffff',
			false,
			item,
		);

		if (msg.kind === 'paid_sticker' && msg.stickerUrl) {
			const stickerSize = appearance.fontSize * 2.2;
			const cached = this.#imageCache.get(msg.stickerUrl);
			if (cached?.complete && cached.naturalWidth > 0) {
				ctx.drawImage(
					cached,
					item.padX + (item.width - stickerSize) / 2,
					item.padY + headerH + 6,
					stickerSize,
					stickerSize,
				);
			} else {
				this.#ensureImageLoaded(msg.stickerUrl, item);
			}
		} else if (msg.runs.length > 0) {
			this.#drawRuns(
				ctx,
				msg.runs,
				item.padX + 12,
				item.padY + headerH + (item.height - headerH) / 2,
				bodyFontSize,
				'#ffffff',
				false,
				item,
			);
		}

		ctx.restore();
		item.bitmap = surface;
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

		const preceding = new Set<ActiveDanmaku>();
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
		preceding: ActiveDanmaku,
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

	#unlinkItem(item: ActiveDanmaku): void {
		this.#itemsById.delete(item.message.id);
		const end = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < end; i++) {
			this.#lanes[i]?.delete(item);
		}
		item.bitmap = null;
	}

	#removeItem(item: ActiveDanmaku): void {
		this.#unlinkItem(item);
		const idx = this.#items.indexOf(item);
		if (idx >= 0) this.#items.splice(idx, 1);
		if (this.#items.length === 0) {
			this.#stopLoop();
			this.#ctx?.clearRect(0, 0, this.#width, this.#height);
		}
	}

	#enforceLimit(): void {
		const limit = this.#config.motion.limit;
		if (limit <= 0) return;
		while (this.#items.length > limit) {
			const oldest = this.#items.shift();
			if (oldest) this.#unlinkItem(oldest);
		}
	}

	#ensureLoop(): void {
		if (this.#rafId || this.#paused || this.#items.length === 0) return;
		if (typeof requestAnimationFrame !== 'function') return;
		const tick = (timestamp: number) => {
			this.#rafId = 0;
			if (this.#paused) return;
			this.renderFrame(timestamp);
			if (this.#items.length > 0 && !this.#paused) {
				this.#rafId = requestAnimationFrame(tick);
			}
		};
		this.#rafId = requestAnimationFrame(tick);
	}

	#stopLoop(): void {
		if (this.#rafId && typeof cancelAnimationFrame === 'function') {
			cancelAnimationFrame(this.#rafId);
		}
		this.#rafId = 0;
	}
}
