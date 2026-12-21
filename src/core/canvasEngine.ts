import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';
import {
	buildDisplayRuns,
	buildFont,
	getItemX as computeItemX,
	computeLaneCount,
	hexToRgba,
	isPriorityMessage,
	pickLane,
	resolveEffectiveFontSize,
	resolveItemDurationMs,
	TextMeasurer,
} from './engineCommon';
import type {
	AddDanmakuOptions,
	DanmakuEngine,
	DanmakuItemHandle,
	EngineDiagnostics,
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

function releaseSurface(surface: DrawingSurface | null): void {
	if (!surface) return;
	// Shrink backing store to 0x0 so Chromium/Skia releases GPU textures immediately.
	try {
		surface.width = 0;
		surface.height = 0;
	} catch {
		// Ignore read-only mock surfaces in tests.
	}
}

function mergeKey(msg: DanmakuMessage): string {
	return `${msg.role}\0${msg.plainText}`;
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
	#measurer = new TextMeasurer();

	#items: ActiveDanmaku[] = [];
	#itemsById = new Map<string, ActiveDanmaku>();
	#mergeIndex = new Map<string, ActiveDanmaku>();
	#lanes: Set<ActiveDanmaku>[] = [];
	#laneTails: Array<ActiveDanmaku | undefined> = [];
	#drawScratch: ActiveDanmaku[] = [];
	#hasNegativeZ = false;
	#zDirty = false;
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
	#destroyed = false;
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

	getDiagnostics(): EngineDiagnostics {
		let laneItemsTotal = 0;
		for (const lane of this.#lanes) {
			laneItemsTotal += lane.size;
		}
		let expectedLaneSlots = 0;
		const laneCount = this.#lanes.length;
		for (const item of this.#items) {
			const end = Math.min(laneCount, item.lineEnd);
			if (end > item.lineStart) expectedLaneSlots += end - item.lineStart;
		}
		return {
			engine: 'canvas',
			activeCount: this.#items.length,
			itemsByIdSize: this.#itemsById.size,
			mergeIndexSize: this.#mergeIndex.size,
			laneCount,
			laneItemsTotal,
			expectedLaneSlots,
			measureCacheSize: this.#measurer.cacheSize,
			paused: this.#paused,
			width: this.#width,
			height: this.#height,
			imageCacheSize: this.#imageCache.size,
			imagePendingSize: this.#imagePending.size,
			drawScratchLength: this.#drawScratch.length,
			rafRunning: this.#rafId !== 0,
			dpr: this.#dpr,
		};
	}

	setAddSampleCallback(cb: ((ms: number) => void) | null): void {
		this.#onAddSample = cb;
	}

	updateConfig(config: DanmakuConfig): void {
		this.#config = config;
		// Keep element opacity at 1 and combine appearance.opacity into ctx.globalAlpha
		// during renderFrame() so Chromium never allocates an extra alpha RenderSurface.
		this.canvas.style.opacity = '';
		this.#recomputeLanes();
		this.#enforceLimit();
		if (this.#paused && this.#items.length > 0) {
			this.renderFrame(this.#pauseStartedAt);
		}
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
	 * created within the last 1.5s, bumping its `×N` badge in place in O(1).
	 */
	tryMergeDuplicate(msg: DanmakuMessage): boolean {
		if (msg.kind !== 'text' || !msg.plainText) return false;
		const key = mergeKey(msg);
		const existing = this.#mergeIndex.get(key);
		if (!existing) return false;
		if (!this.#itemsById.has(existing.message.id)) {
			this.#mergeIndex.delete(key);
			return false;
		}
		const now = this.#now();
		if (now - existing.createdAt > 1500) {
			return false;
		}
		existing.message = {
			...existing.message,
			mergeCount: (existing.message.mergeCount ?? 1) + 1,
		};
		const measured = this.#updateItemDimensions(existing);
		this.#rasterize(existing, measured.displayRuns, measured.runWidths);
		return true;
	}

	/**
	 * Updates an active item's message (e.g. after lazy translation resolves) and re-rasterizes it.
	 */
	updateMessage(id: string, nextMessage: DanmakuMessage): boolean {
		const item = this.#itemsById.get(id);
		if (!item) return false;
		if (item.message.kind === 'text' && item.message.plainText) {
			const oldKey = mergeKey(item.message);
			if (this.#mergeIndex.get(oldKey) === item) this.#mergeIndex.delete(oldKey);
		}
		item.message = nextMessage;
		if (nextMessage.kind === 'text' && nextMessage.plainText) {
			this.#mergeIndex.set(mergeKey(nextMessage), item);
		}
		const measured = this.#updateItemDimensions(item);
		this.#rasterize(item, measured.displayRuns, measured.runWidths);
		return true;
	}

	add(msg: DanmakuMessage, options?: AddDanmakuOptions): boolean {
		if (this.#destroyed || !this.#config.general.enabled) return false;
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

		const measured = this.#measurer.measureMessage(
			this.#getMeasureCtx(),
			this.#config,
			msg,
			0,
			fontSize,
			true,
		);
		const maxW = this.#getMaxWidth();
		const itemWidth = Math.min(measured.width, maxW);
		const itemHeight = measured.height;

		const duration = resolveItemDurationMs(this.#config, this.#width, itemWidth);
		if (initialElapsedMs >= duration) return false;
		const speed = (this.#width + itemWidth) / duration;
		const usableHeight = (this.#height * Math.max(25, Math.min(100, motion.areaPercent))) / 100;

		const placement = pickLane({
			lanes: this.#lanes,
			laneTails: this.#laneTails,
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

		this.#rasterize(item, measured.displayRuns, measured.runWidths);
		this.#items.push(item);
		this.#itemsById.set(msg.id, item);
		if (msg.kind === 'text' && msg.plainText) {
			this.#mergeIndex.set(mergeKey(msg), item);
		}
		if (item.zIndex < 0) {
			this.#hasNegativeZ = true;
			this.#zDirty = true;
		} else if (this.#hasNegativeZ) {
			this.#zDirty = true;
		}
		const laneEnd = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < laneEnd; i++) {
			this.#lanes[i]?.add(item);
			this.#laneTails[i] = item;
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
		let removed = 0;
		let writeIdx = 0;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			if (item.message.authorId === authorId) {
				this.#unlinkItem(item);
				removed++;
				continue;
			}
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;
		if (removed > 0) {
			if (this.#hasNegativeZ) this.#zDirty = true;
			if (writeIdx === 0) {
				this.#stopLoop();
				this.#ctx?.clearRect(0, 0, this.#width, this.#height);
			}
		}
		return removed;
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
		let removedAny = false;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			const itemNow = item.paused ? item.pausedAt : effectiveNow;
			const newElapsed = Math.max(0, itemNow - item.createdAt) + deltaMs;
			if (newElapsed < 0 || newElapsed >= item.duration) {
				this.#unlinkItem(item);
				removedAny = true;
				continue;
			}
			item.createdAt -= deltaMs;
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;
		if (removedAny && this.#hasNegativeZ) {
			this.#zDirty = true;
		}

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
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (item) {
				releaseSurface(item.bitmap);
				item.bitmap = null;
			}
		}
		this.#items.length = 0;
		this.#itemsById.clear();
		this.#mergeIndex.clear();
		this.#imagePending.clear();
		this.#drawScratch.length = 0;
		this.#hasNegativeZ = false;
		this.#zDirty = false;
		for (let i = 0; i < this.#lanes.length; i++) {
			this.#lanes[i]?.clear();
			this.#laneTails[i] = undefined;
		}
		this.#stopLoop();
		this.#ctx?.clearRect(0, 0, this.#width, this.#height);
	}

	destroy(): void {
		this.#destroyed = true;
		this.clear();
		this.#imageCache.clear();
		this.#measurer.clear();
		releaseSurface(this.#measureSurface);
		this.#measureSurface = null;
		this.#measureCtx = null;
		releaseSurface(this.canvas);
		this.#onAddSample = null;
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
		let anyNegativeZ = false;
		let removedAny = false;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			const effectiveNow = item.paused ? item.pausedAt : now;
			if (!item.paused && effectiveNow - item.createdAt >= item.duration) {
				this.#unlinkItem(item);
				removedAny = true;
				continue;
			}
			if (item.zIndex < 0) anyNegativeZ = true;
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;
		this.#hasNegativeZ = anyNegativeZ;
		if (removedAny && anyNegativeZ) {
			this.#zDirty = true;
		}

		if (!ctx || writeIdx === 0) return;

		let drawList: ActiveDanmaku[];
		if (anyNegativeZ) {
			if (this.#zDirty || this.#drawScratch.length !== writeIdx) {
				this.#drawScratch.length = writeIdx;
				for (let i = 0; i < writeIdx; i++) {
					const item = this.#items[i];
					if (item) this.#drawScratch[i] = item;
				}
				this.#drawScratch.sort((a, b) => a.zIndex - b.zIndex);
				this.#zDirty = false;
			}
			drawList = this.#drawScratch;
		} else {
			if (this.#drawScratch.length > 0) this.#drawScratch.length = 0;
			drawList = this.#items;
		}

		const baseOpacity = this.#config.appearance.opacity;
		let currentAlpha = 1;
		for (let i = 0; i < drawList.length; i++) {
			const item = drawList[i];
			if (!item?.bitmap) continue;
			const x = this.getItemX(item, now);
			if (x + item.width < -item.padX || x > this.#width + item.padX) continue;
			const targetAlpha = baseOpacity * item.opacity;
			if (targetAlpha !== currentAlpha) {
				ctx.globalAlpha = targetAlpha;
				currentAlpha = targetAlpha;
			}
			ctx.drawImage(
				item.bitmap,
				x - item.padX,
				item.y - item.padY,
				item.width + item.padX * 2,
				item.height + item.padY * 2,
			);
		}
		if (currentAlpha !== 1) {
			ctx.globalAlpha = 1;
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

	#updateItemDimensions(item: ActiveDanmaku) {
		const measured = this.#measurer.measureMessage(
			this.#getMeasureCtx(),
			this.#config,
			item.message,
			0,
			this.#getFontSize(),
			true,
		);
		item.width = Math.min(measured.width, this.#getMaxWidth());
		return measured;
	}

	#recomputeLanes(): void {
		const computedCount = computeLaneCount(this.#config, this.#height, this.#getFontSize());
		const prev = this.#lanes.length;
		this.#lanes.length = computedCount;
		this.#laneTails.length = computedCount;
		for (let i = prev; i < computedCount; i++) {
			this.#lanes[i] = new Set();
			this.#laneTails[i] = undefined;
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
		if (this.#destroyed || this.#imageCache.has(src)) return;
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
			img.onload = null;
			img.onerror = null;
			const pendingItems = this.#imagePending.get(src);
			this.#imagePending.delete(src);
			if (this.#destroyed) return;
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
			img.onload = null;
			img.onerror = null;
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
		runWidths?: number[],
	): void {
		const { fontWeight, fontFamily, strokeColor, strokeWidth, strokeBlur } =
			this.#config.appearance;
		ctx.textBaseline = 'middle';
		ctx.lineJoin = 'round';
		ctx.miterLimit = 2;
		ctx.fillStyle = color;
		if (withStroke && strokeWidth > 0) {
			ctx.strokeStyle = strokeColor;
			ctx.lineWidth = strokeWidth * 2;
		}
		const hasShadow = withStroke && strokeBlur > 0;
		if (hasShadow) {
			ctx.shadowColor = strokeColor;
		}
		let cursorX = startX;
		let lastFont = '';

		for (let i = 0; i < runs.length; i++) {
			const run = runs[i];
			if (!run) continue;
			if (run.kind === 'emoji') {
				const size = fontSize;
				const cached = this.#imageCache.get(run.src);
				if (cached?.complete && cached.naturalWidth > 0) {
					ctx.shadowBlur = 0;
					ctx.drawImage(cached, cursorX, centerY - size / 2, size, size);
				} else {
					this.#ensureImageLoaded(run.src, item);
				}
				cursorX += runWidths?.[i] ?? size * 1.1;
				continue;
			}
			const nextFont = buildFont(fontWeight, fontSize, fontFamily, run.bold, run.italic);
			if (nextFont !== lastFont) {
				ctx.font = nextFont;
				lastFont = nextFont;
			}
			if (withStroke && strokeWidth > 0) {
				ctx.shadowBlur = hasShadow ? strokeBlur : 0;
				ctx.strokeText(run.text, cursorX, centerY);
				// Disable shadow before fillText so Skia does not run a second Gaussian blur pass.
				if (hasShadow) ctx.shadowBlur = 0;
			} else if (hasShadow) {
				ctx.shadowBlur = strokeBlur;
			} else {
				ctx.shadowBlur = 0;
			}
			ctx.fillText(run.text, cursorX, centerY);
			cursorX += runWidths?.[i] ?? ctx.measureText(run.text).width;
		}
	}

	#rasterize(item: ActiveDanmaku, precomputedRuns?: MessageRun[], runWidths?: number[]): void {
		if (item.bitmap) {
			releaseSurface(item.bitmap);
			item.bitmap = null;
		}
		const w = Math.max(1, Math.ceil((item.width + item.padX * 2) * this.#dpr));
		const h = Math.max(1, Math.ceil((item.height + item.padY * 2) * this.#dpr));
		const surface = this.#surfaceFactory(w, h);
		const ctx = get2dContext(surface);
		if (!ctx) {
			releaseSurface(surface);
			item.bitmap = null;
			return;
		}
		ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);

		const msg = item.message;
		const { appearance, visibility } = this.#config;
		const fontSize = this.#getFontSize();

		if (msg.kind === 'text') {
			const color = visibility.colors[msg.role] || '#ffffff';
			const runs = precomputedRuns ?? buildDisplayRuns(this.#config, msg);
			this.#drawRuns(
				ctx,
				runs,
				item.padX,
				item.padY + item.height / 2,
				fontSize,
				color,
				true,
				item,
				runWidths,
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
				runWidths,
			);
		}

		ctx.restore();
		item.bitmap = surface;
	}

	#pruneExpired(now: number): void {
		if (this.#paused || this.#items.length === 0) return;
		let writeIdx = 0;
		let removedAny = false;
		for (let i = 0; i < this.#items.length; i++) {
			const item = this.#items[i];
			if (!item) continue;
			if (!item.paused && now - item.createdAt >= item.duration) {
				this.#unlinkItem(item);
				removedAny = true;
				continue;
			}
			this.#items[writeIdx++] = item;
		}
		this.#items.length = writeIdx;
		if (removedAny && this.#hasNegativeZ) {
			this.#zDirty = true;
		}
	}

	#unlinkItem(item: ActiveDanmaku): void {
		this.#itemsById.delete(item.message.id);
		if (item.message.kind === 'text' && item.message.plainText) {
			const key = mergeKey(item.message);
			if (this.#mergeIndex.get(key) === item) this.#mergeIndex.delete(key);
		}
		const end = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < end; i++) {
			this.#lanes[i]?.delete(item);
			if (this.#laneTails[i] === item) this.#laneTails[i] = undefined;
		}
		releaseSurface(item.bitmap);
		item.bitmap = null;
	}

	#removeItem(item: ActiveDanmaku): void {
		this.#unlinkItem(item);
		const idx = this.#items.indexOf(item);
		if (idx >= 0) this.#items.splice(idx, 1);
		if (this.#hasNegativeZ) this.#zDirty = true;
		if (this.#items.length === 0) {
			this.#stopLoop();
			this.#ctx?.clearRect(0, 0, this.#width, this.#height);
		}
	}

	#enforceLimit(): void {
		const limit = this.#config.motion.limit;
		if (limit <= 0 || this.#items.length <= limit) return;
		const excess = this.#items.length - limit;
		const removed = this.#items.splice(0, excess);
		for (let i = 0; i < removed.length; i++) {
			const oldest = removed[i];
			if (oldest) this.#unlinkItem(oldest);
		}
		if (this.#hasNegativeZ) this.#zDirty = true;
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
		if (this.#rafId || this.#paused || this.#destroyed || this.#items.length === 0) return;
		const target = this.#getRafTarget();
		if (!target) return;
		this.#rafWindow = target;
		const tick = (rafTs: number) => {
			this.#rafId = 0;
			if (this.#paused || this.#destroyed) return;
			this.renderFrame(this.#resolveFrameNow(rafTs));
			if (this.#items.length > 0 && !this.#paused && !this.#destroyed) {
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
