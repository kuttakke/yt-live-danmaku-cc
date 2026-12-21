import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage } from '../types/danmaku';

export interface DanmakuItemHandle {
	message: DanmakuMessage;
	paused: boolean;
}

export interface EngineStats {
	activeCount: number;
	laneCount: number;
	isRunning: boolean;
	lastAddMs: number;
}

export interface EngineDiagnostics {
	engine: 'css' | 'canvas';
	activeCount: number;
	itemsByIdSize: number;
	mergeIndexSize: number;
	laneCount: number;
	laneItemsTotal: number;
	expectedLaneSlots: number;
	measureCacheSize: number;
	paused: boolean;
	width: number;
	height: number;
	stageChildCount?: number;
	elPoolSize?: number;
	pendingMountSize?: number;
	pruneTimerActive?: boolean;
	imageCacheSize?: number;
	imagePendingSize?: number;
	drawScratchLength?: number;
	rafRunning?: boolean;
	dpr?: number;
}

export interface AddDanmakuOptions {
	/**
	 * Pre-elapsed travel time in ms (for placing replay backfill messages
	 * directly at their historical x-coordinate on screen after seeking).
	 */
	initialElapsedMs?: number;
}

export interface DanmakuEngine {
	readonly element: HTMLElement;
	readonly count: number;
	readonly stats: EngineStats;
	getDiagnostics(): EngineDiagnostics;
	setAddSampleCallback(cb: ((ms: number) => void) | null): void;
	updateConfig(config: DanmakuConfig): void;
	resize(width: number, height: number, dpr?: number): void;
	has(id: string): boolean;
	tryMergeDuplicate(msg: DanmakuMessage): boolean;
	updateMessage(id: string, nextMessage: DanmakuMessage): boolean;
	add(msg: DanmakuMessage, options?: AddDanmakuOptions): boolean;
	deleteById(id: string): boolean;
	deleteByAuthor(authorId: string): number;
	hitTest(localX: number, localY: number): DanmakuItemHandle | null;
	setItemPaused(item: DanmakuItemHandle, paused: boolean): void;
	togglePauseItem(item: DanmakuItemHandle): void;
	setPaused(paused: boolean): void;
	seekBy(deltaMs: number): void;
	reattach?(): void;
	clear(): void;
	destroy?(): void;
}
