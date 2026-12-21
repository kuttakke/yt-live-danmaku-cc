import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';
import {
	buildCssTextOutline,
	buildDisplayRuns,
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
	hasInitialElapsed: boolean;
	reversed: boolean;
	opacity: number;
	zIndex: number;
	paused: boolean;
	pausedAt: number;
	mounted: boolean;
}

export interface CssEngineOptions {
	container?: HTMLDivElement;
	now?: () => number;
}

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
	transform: translate3d(-99999px, 0, 0);
	max-width: var(--dm-max-width, none);
	white-space: nowrap;
	pointer-events: none;
	user-select: none;
	will-change: transform;
	backface-visibility: hidden;
	contain: layout style;
	box-sizing: border-box;
}
.dm-text {
	display: inline-flex;
	align-items: center;
	height: var(--dm-text-h);
	line-height: var(--dm-text-h);
	font-family: var(--dm-font-family);
	font-weight: var(--dm-font-weight);
	font-size: var(--dm-font-size);
	-webkit-text-stroke: var(--dm-text-stroke, 0);
	text-shadow: var(--dm-text-shadow, none);
	paint-order: stroke fill;
	overflow: hidden;
	text-overflow: clip;
}
.dm-r-normal { color: var(--dm-c-normal, #ffffff); }
.dm-r-member { color: var(--dm-c-member, #4ade80); }
.dm-r-moderator { color: var(--dm-c-moderator, #60a5fa); }
.dm-r-owner { color: var(--dm-c-owner, #facc15); }
.dm-r-verified { color: var(--dm-c-verified, #e2e8f0); }
.dm-r-you { color: var(--dm-c-you, #fb923c); }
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
	font-family: var(--dm-font-family);
	border-radius: var(--dm-card-radius);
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

const MAX_EL_POOL_SIZE = 64;

function setCssVar(style: CSSStyleDeclaration, name: string, value: string): void {
	if (typeof style.setProperty === 'function') {
		style.setProperty(name, value);
	} else {
		(style as unknown as Record<string, string>)[name] = value;
	}
}

function mergeKey(msg: DanmakuMessage): string {
	return `${msg.role}\0${msg.plainText}`;
}

export class CssDanmakuEngine implements DanmakuEngine {
	readonly element: HTMLDivElement;
	readonly #stage: HTMLDivElement;
	readonly #now: () => number;

	#config: DanmakuConfig;
	#outlineStyle: { webkitTextStroke: string; textShadow: string };
	#measureSurface: OffscreenCanvas | HTMLCanvasElement | null = null;
	#measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
	#measureInit = false;
	#measurer = new TextMeasurer();

	// Set preserves insertion order with O(1) add/delete/oldest-eviction.
	#items = new Set<CssActiveDanmaku>();
	#itemsById = new Map<string, CssActiveDanmaku>();
	#mergeIndex = new Map<string, CssActiveDanmaku>();
	#lanes: Set<CssActiveDanmaku>[] = [];
	#laneTails: Array<CssActiveDanmaku | undefined> = [];
	#elPool: HTMLDivElement[] = [];
	#pendingMount = new Set<CssActiveDanmaku>();
	#mountRafId = 0;
	#mountRafWindow: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> | null = null;
	#pruneTimer: ReturnType<typeof setInterval> | null = null;

	#width = 0;
	#height = 0;
	#paused = false;
	#pauseStartedAt = 0;
	#destroyed = false;
	#lastAddMs = 0;
	#onAddSample: ((ms: number) => void) | null = null;

	constructor(config: DanmakuConfig, options: CssEngineOptions = {}) {
		this.#config = config;
		this.#outlineStyle = buildCssTextOutline(
			config.appearance.strokeWidth,
			config.appearance.strokeBlur,
			config.appearance.strokeColor,
		);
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

		this.#syncStageStyles();
		this.#recomputeLanes();
	}

	get count(): number {
		return this.#items.size;
	}

	get stats(): EngineStats {
		return {
			activeCount: this.#items.size,
			laneCount: this.#lanes.length,
			isRunning: this.#items.size > 0 && !this.#paused,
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
			engine: 'css',
			activeCount: this.#items.size,
			itemsByIdSize: this.#itemsById.size,
			mergeIndexSize: this.#mergeIndex.size,
			laneCount,
			laneItemsTotal,
			expectedLaneSlots,
			measureCacheSize: this.#measurer.cacheSize,
			paused: this.#paused,
			width: this.#width,
			height: this.#height,
			stageChildCount: this.#stage.children ? this.#stage.children.length : 0,
			elPoolSize: this.#elPool.length,
			pendingMountSize: this.#pendingMount.size,
			pruneTimerActive: this.#pruneTimer !== null,
		};
	}

	setAddSampleCallback(cb: ((ms: number) => void) | null): void {
		this.#onAddSample = cb;
	}

	updateConfig(config: DanmakuConfig): void {
		this.#config = config;
		this.#outlineStyle = buildCssTextOutline(
			config.appearance.strokeWidth,
			config.appearance.strokeBlur,
			config.appearance.strokeColor,
		);
		// Keep container opacity at 1 so Chromium never allocates a full-player
		// intermediate RenderSurface; apply opacity directly on each danmaku item.
		this.element.style.opacity = '';
		this.#syncStageStyles();
		const baseOpacity = config.appearance.opacity;
		for (const item of this.#items) {
			const effective = baseOpacity * item.opacity;
			item.el.style.opacity = effective < 1 ? String(effective) : '';
		}
		this.#recomputeLanes();
		this.#enforceLimit();
	}

	resize(width: number, height: number): void {
		const w = Math.max(0, width);
		const h = Math.max(0, height);
		if (w === this.#width && h === this.#height) return;
		const oldWidth = this.#width;
		this.#width = w;
		this.#height = h;
		this.#syncStageStyles();
		this.#recomputeLanes();
		if (oldWidth > 0 && w > 0 && oldWidth !== w && this.#items.size > 0) {
			this.#resyncAnimationsAfterResize(oldWidth);
		}
	}

	has(id: string): boolean {
		return this.#itemsById.has(id);
	}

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
		if (now - existing.createdAt > 1500) return false;
		existing.message = {
			...existing.message,
			mergeCount: (existing.message.mergeCount ?? 1) + 1,
		};
		const measured = this.#updateItemDimensions(existing);
		this.#renderItemContent(existing, measured.displayRuns);
		return true;
	}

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
		this.#renderItemContent(item, measured.displayRuns);
		return true;
	}

	add(msg: DanmakuMessage, options?: AddDanmakuOptions): boolean {
		if (this.#destroyed || !this.#config.general.enabled) return false;
		if (!msg.id || this.#itemsById.has(msg.id)) return false;
		if (this.#width <= 0 || this.#height <= 0) return false;
		const doc = this.#getStageDocument();
		if (doc.visibilityState === 'hidden') return false;

		const rawInitialElapsed = options?.initialElapsedMs ?? 0;
		if (!Number.isFinite(rawInitialElapsed)) return false;
		const initialElapsedMs = Math.max(0, rawInitialElapsed);

		const t0 = this.#now();
		this.#pruneExpired(t0);

		const { appearance, motion } = this.#config;
		const fontSize = this.#getFontSize();
		const lineHeight = fontSize * appearance.lineHeight;
		const measured = this.#measurer.measureMessage(
			this.#getMeasureCtx(),
			this.#config,
			msg,
			4,
			fontSize,
			false,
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

		const el = this.#acquireElement(doc);
		const effectiveOpacity = appearance.opacity * placement.opacity;
		el.style.opacity = effectiveOpacity < 1 ? String(effectiveOpacity) : '';
		el.style.zIndex = placement.zIndex !== 0 ? String(placement.zIndex) : '';

		const effectiveNow = this.#paused ? this.#pauseStartedAt : t0;
		const item: CssActiveDanmaku = {
			message: msg,
			el,
			animation: null,
			width: itemWidth,
			height: itemHeight,
			y: Math.round(placement.y),
			lineStart: placement.lineStart,
			lineEnd: placement.lineEnd,
			duration,
			speed,
			createdAt: effectiveNow - initialElapsedMs,
			hasInitialElapsed: initialElapsedMs > 0,
			reversed: motion.reverseX,
			opacity: placement.opacity,
			zIndex: placement.zIndex,
			paused: false,
			pausedAt: 0,
			mounted: false,
		};

		this.#renderItemContent(item, measured.displayRuns);

		this.#items.add(item);
		this.#itemsById.set(msg.id, item);
		if (msg.kind === 'text' && msg.plainText) {
			this.#mergeIndex.set(mergeKey(msg), item);
		}
		const laneEnd = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < laneEnd; i++) {
			this.#lanes[i]?.add(item);
			this.#laneTails[i] = item;
		}
		this.#enforceLimit();

		if (this.#itemsById.has(msg.id)) {
			const rafTarget = this.#getRafTarget();
			if (rafTarget) {
				this.#pendingMount.add(item);
				this.#scheduleMountFlush(rafTarget);
			} else {
				this.#mountItem(item);
			}
			this.#ensurePruneTimer();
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
		for (const item of this.#items) {
			if (item.message.authorId === authorId) {
				this.#removeItem(item);
				removed++;
			}
		}
		return removed;
	}

	hitTest(localX: number, localY: number): CssActiveDanmaku | null {
		const now = this.#now();
		this.#pruneExpired(now);
		let hit: CssActiveDanmaku | null = null;
		for (const item of this.#items) {
			const x = this.getItemX(item, now);
			if (
				localX >= x &&
				localX <= x + item.width &&
				localY >= item.y &&
				localY <= item.y + item.height
			) {
				hit = item;
			}
		}
		return hit;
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
			this.#stopPruneTimer();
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
			this.#ensurePruneTimer();
		}
	}

	seekBy(deltaMs: number): void {
		if (!Number.isFinite(deltaMs) || Math.abs(deltaMs) < 50) return;
		this.#flushPendingMounts();
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		for (const item of this.#items) {
			const itemNow = item.paused ? item.pausedAt : effectiveNow;
			const newElapsed = Math.max(0, itemNow - item.createdAt) + deltaMs;
			if (newElapsed < 0 || newElapsed >= item.duration) {
				this.#removeItem(item);
				continue;
			}
			item.createdAt -= deltaMs;
			if (item.mounted) {
				const remaining = item.duration - newElapsed;
				const newX = this.getItemX(item, now);
				this.#replaceAnimation(item, newX, remaining);
			}
		}
		if (this.#items.size === 0) {
			this.#stopPruneTimer();
		}
	}

	reattach(): void {
		this.#purgeForeignPool();
		const now = this.#now();
		this.#pruneExpired(now);
		this.#flushPendingMounts();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		for (const item of this.#items) {
			if (!item.mounted || typeof item.el.animate !== 'function') continue;
			const itemNow = item.paused ? item.pausedAt : effectiveNow;
			const elapsed = Math.max(0, itemNow - item.createdAt);
			const remaining = item.duration - elapsed;
			if (
				!item.paused &&
				!this.#paused &&
				(remaining <= 0 || item.animation?.playState === 'finished')
			) {
				this.#removeItem(item);
				continue;
			}
			const targetTimeline = item.el.ownerDocument?.timeline;
			const isSameTimeline = Boolean(
				item.animation && targetTimeline && item.animation.timeline === targetTimeline,
			);
			const isIdle = !item.animation || item.animation.playState === 'idle';
			if (isSameTimeline && !isIdle) {
				continue;
			}
			if (remaining <= 0) {
				this.#removeItem(item);
				continue;
			}
			const currentX = this.getItemX(item, now);
			this.#replaceAnimation(item, currentX, remaining);
		}
		this.#sweepOrphanStageChildren();
		this.#ensurePruneTimer();
	}

	clear(): void {
		this.#cancelMountFlush();
		this.#stopPruneTimer();
		this.#pendingMount.clear();
		for (const item of this.#items) {
			if (item.animation) {
				item.animation.onfinish = null;
				item.animation.oncancel = null;
				item.animation.cancel();
				item.animation = null;
			}
			item.el.remove();
		}
		this.#items.clear();
		this.#itemsById.clear();
		this.#mergeIndex.clear();
		this.#elPool.length = 0;
		for (let i = 0; i < this.#lanes.length; i++) {
			this.#lanes[i]?.clear();
			this.#laneTails[i] = undefined;
		}
	}

	destroy(): void {
		this.#destroyed = true;
		this.clear();
		this.#measurer.clear();
		if (this.#measureSurface) {
			try {
				this.#measureSurface.width = 0;
				this.#measureSurface.height = 0;
			} catch {
				// Ignore non-writable mock surfaces.
			}
			this.#measureSurface = null;
		}
		this.#measureCtx = null;
		this.#onAddSample = null;
	}

	getItemX(item: CssActiveDanmaku, now: number): number {
		return computeItemX(item, this.#width, this.#paused, this.#pauseStartedAt, now);
	}

	#getFontSize(): number {
		return resolveEffectiveFontSize(this.#config, this.#height);
	}

	#getMaxWidth(): number {
		const fontSize = this.#getFontSize();
		const { maxWidthPercent } = this.#config.appearance;
		return Math.max(fontSize * 4, (this.#width * maxWidthPercent) / 100);
	}

	#syncStageStyles(): void {
		const style = this.#stage.style;
		if (!style) return;
		const { appearance, visibility } = this.#config;
		const fontSize = this.#getFontSize();
		const rowH = fontSize * appearance.lineHeight;
		const radius = Math.round(fontSize * 0.35);
		const maxW = this.#getMaxWidth();

		setCssVar(style, '--dm-font-family', appearance.fontFamily);
		setCssVar(style, '--dm-font-weight', String(appearance.fontWeight));
		setCssVar(style, '--dm-font-size', `${fontSize}px`);
		setCssVar(style, '--dm-text-h', `${rowH}px`);
		setCssVar(style, '--dm-max-width', `${maxW}px`);
		setCssVar(style, '--dm-card-radius', `${radius}px`);
		setCssVar(style, '--dm-text-stroke', this.#outlineStyle.webkitTextStroke || '0');
		setCssVar(style, '--dm-text-shadow', this.#outlineStyle.textShadow || 'none');
		setCssVar(style, '--dm-c-normal', visibility.colors.normal || '#ffffff');
		setCssVar(style, '--dm-c-member', visibility.colors.member || '#4ade80');
		setCssVar(style, '--dm-c-moderator', visibility.colors.moderator || '#60a5fa');
		setCssVar(style, '--dm-c-owner', visibility.colors.owner || '#facc15');
		setCssVar(style, '--dm-c-verified', visibility.colors.verified || '#e2e8f0');
		setCssVar(style, '--dm-c-you', visibility.colors.you || '#fb923c');
	}

	#updateItemDimensions(item: CssActiveDanmaku) {
		const measured = this.#measurer.measureMessage(
			this.#getMeasureCtx(),
			this.#config,
			item.message,
			4,
			this.#getFontSize(),
			false,
		);
		item.width = Math.min(measured.width, this.#getMaxWidth());
		return measured;
	}

	#getStageDocument(): Document {
		return this.element.ownerDocument ?? this.#stage.ownerDocument ?? document;
	}

	#purgeForeignPool(): void {
		if (this.#elPool.length === 0) return;
		const stageDoc = this.#getStageDocument();
		let writeIdx = 0;
		for (let i = 0; i < this.#elPool.length; i++) {
			const el = this.#elPool[i];
			if (el && el.ownerDocument === stageDoc) {
				this.#elPool[writeIdx++] = el;
			}
		}
		this.#elPool.length = writeIdx;
	}

	#sweepOrphanStageChildren(): void {
		const children = this.#stage.children;
		if (!children || children.length === 0) return;
		const activeEls = new Set<Element>();
		for (const item of this.#items) {
			if (item.mounted) activeEls.add(item.el);
		}
		for (let i = children.length - 1; i >= 0; i--) {
			const child = children[i];
			if (child && !activeEls.has(child) && typeof child.remove === 'function') {
				child.remove();
			}
		}
	}

	#ensurePruneTimer(): void {
		if (this.#pruneTimer !== null || this.#paused || this.#destroyed || this.#items.size === 0)
			return;
		this.#pruneTimer = globalThis.setInterval(() => {
			if (this.#paused || this.#destroyed || this.#items.size === 0) {
				this.#stopPruneTimer();
				return;
			}
			this.#pruneExpired(this.#now());
			if (this.#items.size === 0) {
				this.#stopPruneTimer();
			}
		}, 2000);
	}

	#stopPruneTimer(): void {
		if (this.#pruneTimer !== null) {
			globalThis.clearInterval(this.#pruneTimer);
			this.#pruneTimer = null;
		}
	}

	#handleUnexpectedCancel(item: CssActiveDanmaku, anim: Animation): void {
		if (item.animation !== anim || !this.#itemsById.has(item.message.id)) return;
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		const itemNow = item.paused ? item.pausedAt : effectiveNow;
		const remaining = item.duration - Math.max(0, itemNow - item.createdAt);
		if (remaining <= 0 || item.el.isConnected === false) {
			this.#removeItem(item);
			return;
		}
		if (item.el.ownerDocument?.visibilityState !== 'hidden') {
			const currentX = this.getItemX(item, now);
			this.#replaceAnimation(item, currentX, remaining);
		}
	}

	#replaceAnimation(item: CssActiveDanmaku, currentX: number, remaining: number): void {
		const startX = Math.round(currentX);
		const endX = Math.round(item.reversed ? this.#width : -item.width);
		if (item.animation) {
			item.animation.onfinish = null;
			item.animation.oncancel = null;
			item.animation.cancel();
		}
		if (typeof item.el.animate !== 'function') {
			item.el.style.transform = `translate3d(${startX}px, ${item.y}px, 0)`;
			return;
		}
		const anim = item.el.animate(
			[
				{ transform: `translate3d(${startX}px, ${item.y}px, 0)` },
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
		anim.oncancel = () => {
			this.#handleUnexpectedCancel(item, anim);
		};
		if (this.#paused || item.paused) anim.pause();
		item.animation = anim;
	}

	#getRafTarget(): Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> | null {
		const view = this.#getStageDocument().defaultView;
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

	#scheduleMountFlush(
		target: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'>,
	): void {
		if (this.#mountRafId) {
			if (this.#mountRafWindow === target) return;
			this.#cancelMountFlush();
		}
		this.#mountRafWindow = target;
		this.#mountRafId = target.requestAnimationFrame(() => {
			this.#mountRafId = 0;
			this.#mountRafWindow = null;
			this.#flushPendingMounts();
		});
	}

	#cancelMountFlush(): void {
		if (this.#mountRafId) {
			const cancel = this.#mountRafWindow?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame;
			if (typeof cancel === 'function') {
				cancel.call(this.#mountRafWindow ?? globalThis, this.#mountRafId);
			}
		}
		this.#mountRafId = 0;
		this.#mountRafWindow = null;
	}

	#startItemAnimation(item: CssActiveDanmaku): void {
		const startX = Math.round(item.reversed ? -item.width : this.#width);
		const endX = Math.round(item.reversed ? this.#width : -item.width);
		if (typeof item.el.animate === 'function') {
			const anim = item.el.animate(
				[
					{ transform: `translate3d(${startX}px, ${item.y}px, 0)` },
					{ transform: `translate3d(${endX}px, ${item.y}px, 0)` },
				],
				{
					duration: item.duration,
					easing: 'linear',
					fill: 'forwards',
				},
			);
			anim.onfinish = () => {
				this.#removeItem(item);
			};
			anim.oncancel = () => {
				this.#handleUnexpectedCancel(item, anim);
			};
			if (this.#paused || item.paused) anim.pause();
			item.animation = anim;
		} else {
			item.el.style.transform = `translate3d(${startX}px, ${item.y}px, 0)`;
		}
	}

	#mountItem(item: CssActiveDanmaku): void {
		if (item.mounted || !this.#itemsById.has(item.message.id)) return;
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		const elapsed = Math.max(0, effectiveNow - item.createdAt);
		if (elapsed >= item.duration) {
			this.#removeItem(item);
			return;
		}
		this.#stage.append(item.el);
		item.mounted = true;
		if (item.hasInitialElapsed || elapsed > 0) {
			this.#replaceAnimation(item, this.getItemX(item, now), item.duration - elapsed);
		} else {
			this.#startItemAnimation(item);
		}
	}

	#flushPendingMounts(): void {
		this.#cancelMountFlush();
		if (this.#pendingMount.size === 0) return;
		const batch = [...this.#pendingMount];
		this.#pendingMount.clear();
		const now = this.#paused ? this.#pauseStartedAt : this.#now();
		const ready: CssActiveDanmaku[] = [];
		for (const item of batch) {
			if (item.mounted || !this.#itemsById.has(item.message.id)) continue;
			const elapsed = Math.max(0, now - item.createdAt);
			if (!item.paused && (!this.#paused || item.hasInitialElapsed) && elapsed >= item.duration) {
				this.#removeItem(item);
				continue;
			}
			if (!item.paused && !item.hasInitialElapsed && elapsed < 250) {
				item.createdAt = now;
			}
			ready.push(item);
		}
		if (ready.length === 0) return;

		const doc = this.#getStageDocument();
		if (ready.length > 1 && typeof doc.createDocumentFragment === 'function') {
			const frag = doc.createDocumentFragment();
			for (const item of ready) frag.append(item.el);
			this.#stage.append(frag);
		} else {
			for (const item of ready) this.#stage.append(item.el);
		}

		for (const item of ready) {
			item.mounted = true;
			const elapsed = Math.max(0, now - item.createdAt);
			if (elapsed > 0 && !item.paused) {
				const remaining = item.duration - elapsed;
				if (remaining <= 0) {
					this.#removeItem(item);
					continue;
				}
				this.#replaceAnimation(item, this.getItemX(item, now), remaining);
			} else {
				this.#startItemAnimation(item);
			}
		}
	}

	#resyncAnimationsAfterResize(oldWidth: number): void {
		const now = this.#now();
		const effectiveNow = this.#paused ? this.#pauseStartedAt : now;
		for (const item of this.#items) {
			if (!item.mounted) continue;
			const itemNow = item.paused ? item.pausedAt : effectiveNow;
			const elapsed = Math.max(0, itemNow - item.createdAt);
			const remaining = item.duration - elapsed;
			if (remaining <= 0) {
				this.#removeItem(item);
				continue;
			}
			const currentX = computeItemX(item, oldWidth, this.#paused, this.#pauseStartedAt, now);
			const endX = item.reversed ? this.#width : -item.width;
			const distToEnd = item.reversed ? endX - currentX : currentX - endX;
			if (distToEnd <= 0) {
				this.#removeItem(item);
				continue;
			}
			const newSpeed = distToEnd / remaining;
			const distFromStart = item.reversed ? currentX + item.width : this.#width - currentX;
			item.speed = newSpeed;
			item.createdAt = itemNow - distFromStart / newSpeed;
			item.duration = (this.#width + item.width) / newSpeed;
			this.#replaceAnimation(item, currentX, remaining);
		}
	}

	#pruneExpired(now: number): void {
		if (this.#paused) return;
		for (const item of this.#items) {
			if (item.paused) continue;
			if (now - item.createdAt >= item.duration) {
				this.#removeItem(item);
			}
		}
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

	#getMeasureCtx(): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
		if (!this.#measureInit) {
			this.#measureInit = true;
			try {
				if (typeof OffscreenCanvas !== 'undefined') {
					const surface = new OffscreenCanvas(1, 1);
					this.#measureSurface = surface;
					this.#measureCtx = surface.getContext('2d');
				} else if (typeof document !== 'undefined') {
					const surface = document.createElement('canvas');
					this.#measureSurface = surface;
					this.#measureCtx = surface.getContext('2d');
				}
			} catch {
				this.#measureSurface = null;
				this.#measureCtx = null;
			}
		}
		return this.#measureCtx;
	}

	#appendRuns(target: HTMLElement, runs: MessageRun[]): void {
		if (runs.length === 1) {
			const only = runs[0];
			if (only && only.kind === 'text' && !only.bold && !only.italic) {
				target.textContent = only.text;
				return;
			}
		}
		const doc = target.ownerDocument ?? this.#stage.ownerDocument ?? document;
		for (let i = 0; i < runs.length; i++) {
			const run = runs[i];
			if (!run) continue;
			if (run.kind === 'emoji') {
				const img = doc.createElement('img');
				img.className = 'dm-emoji';
				img.src = run.src;
				img.alt = run.alt;
				img.decoding = 'async';
				target.append(img);
				continue;
			}
			if (run.bold || run.italic) {
				const span = doc.createElement('span');
				if (run.bold) span.style.fontWeight = '700';
				if (run.italic) span.style.fontStyle = 'italic';
				span.textContent = run.text;
				target.append(span);
			} else {
				target.append(doc.createTextNode(run.text));
			}
		}
	}

	#renderItemContent(item: CssActiveDanmaku, precomputedRuns?: MessageRun[]): void {
		const { appearance } = this.#config;
		const fontSize = this.#getFontSize();
		const msg = item.message;
		const el = item.el;
		el.textContent = '';

		if (msg.kind === 'text') {
			el.className = `dm-item dm-text dm-r-${msg.role}`;
			if (el.style.minWidth) el.style.minWidth = '';
			const runs = precomputedRuns ?? buildDisplayRuns(this.#config, msg);
			this.#appendRuns(el, runs);
			return;
		}

		// Card layout (SuperChat / SuperSticker / Membership / Gift / Poll)
		const headerFontSize = Math.round(fontSize * 0.78);
		const bodyFontSize = Math.round(fontSize * 0.92);
		const headerH = Math.ceil(headerFontSize * 1.65);
		const hasBody = msg.kind === 'paid_sticker' || msg.runs.length > 0;

		el.className = 'dm-item dm-card';
		el.style.minWidth = `${item.width}px`;

		const doc = el.ownerDocument ?? this.#stage.ownerDocument ?? document;
		const header = doc.createElement('div');
		header.className = 'dm-card-header';
		header.style.height = `${hasBody ? headerH : item.height}px`;
		header.style.fontSize = `${headerFontSize}px`;
		header.style.background = hexToRgba(msg.headerBg ?? '#1565c0', appearance.cardBgOpacity);
		header.textContent = [msg.authorName, msg.badgeText].filter(Boolean).join('  ');
		el.append(header);

		if (hasBody) {
			const body = doc.createElement('div');
			body.className = 'dm-card-body';
			body.style.height = `${item.height - headerH}px`;
			body.style.fontSize = `${bodyFontSize}px`;
			body.style.fontWeight = String(appearance.fontWeight);
			body.style.background = hexToRgba(msg.bodyBg ?? '#1e88e5', appearance.cardBgOpacity);

			if (msg.kind === 'paid_sticker' && msg.stickerUrl) {
				const sticker = doc.createElement('img');
				sticker.className = 'dm-sticker';
				sticker.src = msg.stickerUrl;
				sticker.alt = msg.plainText || 'sticker';
				const size = fontSize * 2.2;
				sticker.style.width = `${size}px`;
				sticker.style.height = `${size}px`;
				body.append(sticker);
			} else if (msg.runs.length > 0) {
				this.#appendRuns(body, msg.runs);
			}
			el.append(body);
		}
	}

	#acquireElement(doc: Document): HTMLDivElement {
		while (this.#elPool.length > 0) {
			const pooled = this.#elPool.pop();
			if (pooled && pooled.ownerDocument === doc) {
				return pooled;
			}
		}
		return doc.createElement('div');
	}

	#releaseElement(el: HTMLDivElement): void {
		if (this.#elPool.length >= MAX_EL_POOL_SIZE) return;
		const stageDoc = this.#getStageDocument();
		if (el.ownerDocument !== stageDoc) return;
		el.textContent = '';
		el.style.transform = '';
		el.style.opacity = '';
		el.style.zIndex = '';
		el.style.minWidth = '';
		this.#elPool.push(el);
	}

	#unlinkItem(item: CssActiveDanmaku): void {
		this.#itemsById.delete(item.message.id);
		this.#pendingMount.delete(item);
		if (item.message.kind === 'text' && item.message.plainText) {
			const key = mergeKey(item.message);
			if (this.#mergeIndex.get(key) === item) this.#mergeIndex.delete(key);
		}
		const end = Math.min(this.#lanes.length, item.lineEnd);
		for (let i = item.lineStart; i < end; i++) {
			this.#lanes[i]?.delete(item);
			if (this.#laneTails[i] === item) this.#laneTails[i] = undefined;
		}
		if (item.animation) {
			item.animation.onfinish = null;
			item.animation.oncancel = null;
			item.animation.cancel();
			item.animation = null;
		}
		item.el.remove();
		this.#releaseElement(item.el);
	}

	#removeItem(item: CssActiveDanmaku): void {
		if (!this.#itemsById.has(item.message.id)) return;
		this.#unlinkItem(item);
		this.#items.delete(item);
		if (this.#items.size === 0) {
			this.#stopPruneTimer();
		}
	}

	#enforceLimit(): void {
		const limit = this.#config.motion.limit;
		if (limit <= 0 || this.#items.size <= limit) return;
		for (const oldest of this.#items) {
			if (this.#items.size <= limit) break;
			this.#unlinkItem(oldest);
			this.#items.delete(oldest);
		}
	}
}
