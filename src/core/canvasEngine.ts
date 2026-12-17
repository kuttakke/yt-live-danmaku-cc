import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';
import {
	buildDisplayRuns,
	buildFont,
	getItemX as computeItemX,
	computeLaneCount,
	hexToRgba,
	isPriorityMessage,
	measureMessage,
	pickLane,
	resolveEffectiveFontSize,
	resolveItemDurationMs,
} from './engineCommon';
import type {
	AddDanmakuOptions,
	DanmakuEngine,
	DanmakuItemHandle,
	EngineStats,
} from './engineTypes';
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
	#imagePending = new Map<string, Set<ActiveDanmaku>>();

	#width = 0;
	#height = 0;
	#dpr = 1;
	#rafId = 0;
	#rafWindow: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> | null = null;
	#rafClockOffset: number | null = null;
	#lastFrameNow: number | null = null;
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
		if (this.#paused && this.#items.length > 0) {
			this.renderFrame(this.#pauseStartedAt);
		}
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
				this.#updateItemDimensions(existing);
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
		this.#updateItemDimensions(item);
		this.#rasterize(item);
		return true;
	}

	add(msg: DanmakuMessage, options?: AddDanmakuOptions): boolean {
		if (!this.#config.general.enabled) return false;
		if (!msg.id || this.#itemsById.has(msg.id)) return false;
		if (this.#width <= 0 || this.#height <= 0) return false;
		if (this.canvas.ownerDocument?.visibilityState === 'hidden') return false;

		const rawInitialElapsed = options?.initialElapsedMs ?? 0;
		if (!Number.isFinite(rawInitialElapsed)) return false;
		const initialElapsedMs = Math.max(0, rawInitialElapsed);

		const t0 = this.#now();
		this.#pruneExpired(t0);
		const { appearance, motion } = this.#config;
		const fontSize = this.#getFontSize();
		const lineHeight = fontSize * appearance.lineHeight;
		const padX = Math.ceil(appearance.strokeWidth + appearance.strokeBlur + 3);
		const padY = Math.ceil(appearance.strokeWidth + appearance.strokeBlur + 3);

		const dims = measureMessage(this.#getMeasureCtx(), this.#config, msg, 0, fontSize);
		const maxW = this.#getMaxWidth();
		const itemWidth = Math.min(dims.width, maxW);
		const itemHeight = dims.height;

		const duration = resolveItemDurationMs(this.#config, this.#width, itemWidth);
		if (initialElapsedMs >= duration) return false;
		const speed = (this.#width + itemWidth) / duration;
		const usableHeight = (this.#height * Math.max(25, Math.min(100, motion.areaPercent))) / 100;

		const placement = pickLane({
			lanes: this.#lanes,
			config: this.#config,
			stageWidth: this.#width,
			enginePaused: this.#paused,
			pauseStartedAt: this.#pauseStartedAt,
			width: itemWidth,
			height: itemHeight,
			lineHeight,
			usableHeight,
			duration,
			speed,
			now: t0,
			initialElapsedMs,
			allowDrop: !isPriorityMessage(msg),
		});
		if (!placement) return false;

		const effectiveNow = this.#paused ? this.#pauseStartedAt : t0;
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
			createdAt: effectiveNow - initialElapsedMs,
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
		if (this.#paused) {
			this.renderFrame(this.#pauseStartedAt);
		} else {
			this.#ensureLoop();
		}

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

	seekBy(deltaMs: number): void {
		if (!Number.isFinite(deltaMs) || Math.abs(deltaMs) < 50) return;
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		let writeIdx = 0;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			const itemNow = item.paused ? item.pausedAt : effectiveNow;
			const newElapsed = Math.max(0, itemNow - item.createdAt) + deltaMs;
			if (newElapsed < 0 || newElapsed >= item.duration) {
				this.#unlinkItem(item);
				continue;
			}
			item.createdAt -= deltaMs;
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;

		if (writeIdx === 0) {
			this.#stopLoop();
			this.#ctx?.clearRect(0, 0, this.#width, this.#height);
		} else if (this.#paused) {
			this.renderFrame(this.#pauseStartedAt);
		} else {
			this.renderFrame(now);
		}
	}

	reattach(): void {
		this.#pruneExpired(this.#now());
		const target = this.#getRafTarget();
		if (this.#rafId && this.#rafWindow !== target) {
			this.#stopLoop();
		}
		if (!this.#paused && this.#items.length > 0) {
			this.#ensureLoop();
		} else if (this.#paused && this.#items.length > 0) {
			this.renderFrame(this.#pauseStartedAt);
		} else if (this.#items.length === 0) {
			this.#stopLoop();
			this.#ctx?.clearRect(0, 0, this.#width, this.#height);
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
		return computeItemX(item, this.#width, this.#paused, this.#pauseStartedAt, now);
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

	#getFontSize(): number {
		return resolveEffectiveFontSize(this.#config, this.#height);
	}

	#getMaxWidth(): number {
		const fontSize = this.#getFontSize();
		const { maxWidthPercent } = this.#config.appearance;
		return Math.max(fontSize * 4, (this.#width * maxWidthPercent) / 100);
	}

	#updateItemDimensions(item: ActiveDanmaku): void {
		const dims = measureMessage(
			this.#getMeasureCtx(),
			this.#config,
			item.message,
			0,
			this.#getFontSize(),
		);
		item.width = Math.min(dims.width, this.#getMaxWidth());
	}

	#recomputeLanes(): void {
		const computedCount = computeLaneCount(this.#config, this.#height, this.#getFontSize());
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

	#ensureImageLoaded(src: string, item: ActiveDanmaku): void {
		if (this.#imageCache.has(src)) return;
		const waiters = this.#imagePending.get(src);
		if (waiters) {
			waiters.add(item);
			return;
		}
		if (typeof Image === 'undefined') return;
		const set = new Set<ActiveDanmaku>([item]);
		this.#imagePending.set(src, set);
		const img = new Image();
		img.crossOrigin = 'anonymous';
		img.onload = () => {
			const pendingItems = this.#imagePending.get(src);
			this.#imagePending.delete(src);
			this.#imageCache.set(src, img);
			if (!pendingItems) return;
			for (const target of pendingItems) {
				if (this.#itemsById.has(target.message.id)) {
					this.#rasterize(target);
				}
			}
			if (this.#paused && this.#items.length > 0) {
				this.renderFrame(this.#pauseStartedAt);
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
		const fontSize = this.#getFontSize();

		if (msg.kind === 'text') {
			const color = visibility.colors[msg.role] || '#ffffff';
			const runs = buildDisplayRuns(this.#config, msg);
			this.#drawRuns(
				ctx,
				runs,
				item.padX,
				item.padY + item.height / 2,
				fontSize,
				color,
				true,
				item,
			);
			item.bitmap = surface;
			return;
		}

		// Rounded card rendering for SuperChat / SuperSticker / Membership / Gift / Poll
		const headerFontSize = Math.round(fontSize * 0.78);
		const bodyFontSize = Math.round(fontSize * 0.92);
		const headerH = Math.ceil(headerFontSize * 1.65);
		const hasBody = msg.kind === 'paid_sticker' || msg.runs.length > 0;
		const radius = Math.round(fontSize * 0.35);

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
			const stickerSize = fontSize * 2.2;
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

	#pruneExpired(now: number): void {
		if (this.#paused || this.#items.length === 0) return;
		let writeIdx = 0;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			if (!item.paused && now - item.createdAt >= item.duration) {
				this.#unlinkItem(item);
				continue;
			}
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;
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

	#getRafTarget(): Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> | null {
		const view = this.canvas.ownerDocument?.defaultView;
		if (view && typeof view.requestAnimationFrame === 'function') {
			return view;
		}
		if (typeof globalThis.requestAnimationFrame === 'function') {
			return globalThis as unknown as Pick<
				Window,
				'requestAnimationFrame' | 'cancelAnimationFrame'
			>;
		}
		return null;
	}

	#resolveFrameNow(rafTs?: number): number {
		const wallNow = this.#now();
		if (typeof rafTs !== 'number' || !Number.isFinite(rafTs)) {
			this.#lastFrameNow = wallNow;
			return wallNow;
		}
		if (this.#rafClockOffset === null) {
			this.#rafClockOffset = wallNow - rafTs;
			this.#lastFrameNow = wallNow;
			return wallNow;
		}
		let frameNow = rafTs + this.#rafClockOffset;
		const drift = wallNow - frameNow;
		if (Math.abs(drift) > 100) {
			// Re-anchor after tab sleep, debugger pause, PiP migration, or jumped test clocks.
			this.#rafClockOffset = wallNow - rafTs;
			this.#lastFrameNow = wallNow;
			return wallNow;
		}
		// Gently bleed small clock drift while keeping frame steps locked to VSync deltas.
		this.#rafClockOffset += drift * 0.02;
		if (this.#lastFrameNow !== null && frameNow < this.#lastFrameNow) {
			frameNow = this.#lastFrameNow;
		}
		this.#lastFrameNow = frameNow;
		return frameNow;
	}

	#ensureLoop(): void {
		if (this.#rafId || this.#paused || this.#items.length === 0) return;
		const target = this.#getRafTarget();
		if (!target) return;
		this.#rafWindow = target;
		const tick = (rafTs: number) => {
			this.#rafId = 0;
			if (this.#paused) return;
			this.renderFrame(this.#resolveFrameNow(rafTs));
			if (this.#items.length > 0 && !this.#paused) {
				const nextTarget = this.#getRafTarget();
				if (nextTarget) {
					this.#rafWindow = nextTarget;
					this.#rafId = nextTarget.requestAnimationFrame(tick);
				}
			}
		};
		this.#rafId = target.requestAnimationFrame(tick);
	}

	#stopLoop(): void {
		if (this.#rafId) {
			const cancel = this.#rafWindow?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame;
			if (typeof cancel === 'function') {
				cancel.call(this.#rafWindow ?? globalThis, this.#rafId);
			}
		}
		this.#rafId = 0;
		this.#rafWindow = null;
		this.#rafClockOffset = null;
		this.#lastFrameNow = null;
	}
}
