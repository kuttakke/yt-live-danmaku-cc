import type { DanmakuConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';
import { LRUCache } from './lruCache';

export const RECT_TOLERANCE = 0.01;
const REF_STAGE_WIDTH = 1280;
const REF_STAGE_HEIGHT = 720;
const FONT_TABLE_CAPACITY = 16;
const OTHER_CHAR_CACHE_CAPACITY = 256;
const COMPLEX_CACHE_CAPACITY = 256;
const COMPLEX_CACHE_MAX_LEN = 120;

let randomLaneOrder = new Int16Array(64);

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

export interface MeasuredMessage {
	width: number;
	height: number;
	displayRuns: MessageRun[];
	runWidths?: number[];
	headerWidth?: number;
}

interface FontGlyphTable {
	ascii: Float32Array;
	cjkIdeograph: number;
	hiragana: number;
	katakana: number;
	hangul: number;
	cjkPunct: number;
	fullwidth: number;
	emoji: number;
	otherChars: Map<number, number>;
}

function createFontGlyphTable(): FontGlyphTable {
	const ascii = new Float32Array(95);
	ascii.fill(-1);
	return {
		ascii,
		cjkIdeograph: -1,
		hiragana: -1,
		katakana: -1,
		hangul: -1,
		cjkPunct: -1,
		fullwidth: -1,
		emoji: -1,
		otherChars: new Map(),
	};
}

function isComplexShapingCode(code: number): boolean {
	// Hebrew, Arabic, Syriac, Thaana, Devanagari..Thai..Lao..Tibetan..Myanmar, Khmer
	return (code >= 0x0590 && code <= 0x109f) || (code >= 0x1780 && code <= 0x17ff);
}

function isZeroWidthCode(code: number): boolean {
	return (
		code === 0x200b ||
		code === 0x200c ||
		code === 0x200d ||
		code === 0xfeff ||
		(code >= 0xfe00 && code <= 0xfe0f) ||
		(code >= 0x0300 && code <= 0x036f)
	);
}

function decodeSurrogateCodePoint(text: string, idx: number): { cp: number; nextIdx: number } {
	const hi = text.charCodeAt(idx);
	if (idx + 1 < text.length) {
		const lo = text.charCodeAt(idx + 1);
		if (lo >= 0xdc00 && lo <= 0xdfff) {
			return { cp: ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000, nextIdx: idx + 2 };
		}
	}
	return { cp: hi, nextIdx: idx + 1 };
}

function isSkinToneModifier(cp: number): boolean {
	return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

function isRegionalIndicator(cp: number): boolean {
	return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

/**
 * Measures danmaku text runs using a bounded per-font glyph/script table instead of
 * passing every unique chat sentence to `CanvasRenderingContext2D.measureText()`.
 *
 * Chromium's CanvasTextNG (`PlainTextPainter::FrameShapeCache`) retains shaped
 * `blink::PlainTextNode` entries per unique measured string until system memory
 * pressure. Keeping `measureText()` calls bounded to a small finite glyph set
 * eliminates unbounded `PlainTextNode` growth over multi-hour streams while
 * preserving fast, accurate lane & card width estimation.
 */
export class TextMeasurer {
	#fonts = new LRUCache<string, FontGlyphTable>(FONT_TABLE_CAPACITY);
	#complexCache = new LRUCache<string, number>(COMPLEX_CACHE_CAPACITY);
	#boundCtx: MeasureTextContext | null = null;
	#lastFont = '';

	get cacheSize(): number {
		return this.#fonts.size + this.#complexCache.size;
	}

	#measureSample(mctx: MeasureTextContext, font: string, sample: string): number {
		if (this.#lastFont !== font) {
			mctx.font = font;
			this.#lastFont = font;
		}
		return mctx.measureText(sample).width;
	}

	#getAsciiWidth(
		mctx: MeasureTextContext,
		font: string,
		table: FontGlyphTable,
		code: number,
	): number {
		const idx = code - 0x20;
		const cached = table.ascii[idx] ?? -1;
		if (cached >= 0) return cached;
		const w = this.#measureSample(mctx, font, String.fromCharCode(code));
		table.ascii[idx] = w;
		return w;
	}

	#getEmojiWidth(mctx: MeasureTextContext, font: string, table: FontGlyphTable): number {
		if (table.emoji < 0) {
			table.emoji = this.#measureSample(mctx, font, '😀');
		}
		return table.emoji;
	}

	#measureComplexFallback(mctx: MeasureTextContext, font: string, text: string): number {
		const cacheable = text.length <= COMPLEX_CACHE_MAX_LEN;
		let key = '';
		if (cacheable) {
			key = `${font}\0${text}`;
			const hit = this.#complexCache.get(key);
			if (hit !== undefined) return hit;
		}
		const width = this.#measureSample(mctx, font, text);
		if (cacheable) {
			this.#complexCache.set(key, width);
		}
		return width;
	}

	measureRun(
		mctx: MeasureTextContext | null,
		fontWeight: number,
		fontSize: number,
		fontFamily: string,
		run: MessageRun,
	): number {
		if (run.kind === 'emoji') {
			return fontSize * 1.1;
		}
		const text = run.text;
		if (!text) return 0;
		if (!mctx) {
			return text.length * fontSize * 0.6;
		}
		if (this.#boundCtx !== mctx) {
			this.#fonts.clear();
			this.#complexCache.clear();
			this.#boundCtx = mctx;
			this.#lastFont = '';
		}

		const font = buildFont(fontWeight, fontSize, fontFamily, run.bold, run.italic);
		let table = this.#fonts.get(font);
		if (!table) {
			table = createFontGlyphTable();
			this.#fonts.set(font, table);
		}

		let total = 0;
		const len = text.length;
		let i = 0;
		while (i < len) {
			const code = text.charCodeAt(i);

			if (code >= 0x20 && code <= 0x7e) {
				total += this.#getAsciiWidth(mctx, font, table, code);
				i++;
				continue;
			}
			if (code === 0x09 || code === 0x0a || code === 0x0d) {
				total += this.#getAsciiWidth(mctx, font, table, 0x20);
				i++;
				continue;
			}
			if (isZeroWidthCode(code)) {
				i++;
				continue;
			}
			if (isComplexShapingCode(code)) {
				return this.#measureComplexFallback(mctx, font, text);
			}

			// Surrogate pairs (emojis, flags, skin-tone / ZWJ sequences, CJK Ext B+)
			if (code >= 0xd800 && code <= 0xdbff) {
				const { cp, nextIdx } = decodeSurrogateCodePoint(text, i);
				i = nextIdx;
				if (cp >= 0x20000 && cp <= 0x2ffff) {
					if (table.cjkIdeograph < 0) {
						table.cjkIdeograph = this.#measureSample(mctx, font, '中');
					}
					total += table.cjkIdeograph;
					continue;
				}
				if (cp >= 0x1d400 && cp <= 0x1d7ff) {
					total += this.#getAsciiWidth(mctx, font, table, 0x4d);
					continue;
				}
				// Pair two Regional Indicator symbols into a single flag glyph
				if (isRegionalIndicator(cp) && i < len) {
					const nextCode = text.charCodeAt(i);
					if (nextCode >= 0xd800 && nextCode <= 0xdbff) {
						const second = decodeSurrogateCodePoint(text, i);
						if (isRegionalIndicator(second.cp)) {
							i = second.nextIdx;
						}
					}
				}
				// Consume trailing variation selectors, skin-tone modifiers, and ZWJ-joined emoji parts
				while (i < len) {
					const c = text.charCodeAt(i);
					if (c >= 0xfe00 && c <= 0xfe0f) {
						i++;
						continue;
					}
					if (c >= 0xd800 && c <= 0xdbff) {
						const mod = decodeSurrogateCodePoint(text, i);
						if (isSkinToneModifier(mod.cp)) {
							i = mod.nextIdx;
							continue;
						}
						break;
					}
					if (c === 0x200d && i + 1 < len) {
						i++;
						const joined = text.charCodeAt(i);
						if (joined >= 0xd800 && joined <= 0xdbff) {
							i = decodeSurrogateCodePoint(text, i).nextIdx;
						} else {
							i++;
						}
						continue;
					}
					break;
				}
				total += this.#getEmojiWidth(mctx, font, table);
				continue;
			}

			// Uniform full-width CJK / Kana / Hangul / fullwidth forms
			if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
				if (table.cjkIdeograph < 0) {
					table.cjkIdeograph = this.#measureSample(mctx, font, '中');
				}
				total += table.cjkIdeograph;
				i++;
				continue;
			}
			if (code >= 0x3040 && code <= 0x309f) {
				if (table.hiragana < 0) {
					table.hiragana = this.#measureSample(mctx, font, 'あ');
				}
				total += table.hiragana;
				i++;
				continue;
			}
			if (code >= 0x30a0 && code <= 0x30ff) {
				if (table.katakana < 0) {
					table.katakana = this.#measureSample(mctx, font, 'ア');
				}
				total += table.katakana;
				i++;
				continue;
			}
			if (code >= 0xac00 && code <= 0xd7af) {
				if (table.hangul < 0) {
					table.hangul = this.#measureSample(mctx, font, '가');
				}
				total += table.hangul;
				i++;
				continue;
			}
			if (code >= 0x3000 && code <= 0x303f) {
				if (table.cjkPunct < 0) {
					table.cjkPunct = this.#measureSample(mctx, font, '。');
				}
				total += table.cjkPunct;
				i++;
				continue;
			}
			if ((code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) {
				if (table.fullwidth < 0) {
					table.fullwidth = this.#measureSample(mctx, font, 'Ａ');
				}
				total += table.fullwidth;
				i++;
				continue;
			}

			// Other BMP characters (Cyrillic, Latin-1, Greek, symbols, halfwidth kana, etc.)
			const cachedOther = table.otherChars.get(code);
			if (cachedOther !== undefined) {
				total += cachedOther;
			} else if (table.otherChars.size < OTHER_CHAR_CACHE_CAPACITY) {
				const w = this.#measureSample(mctx, font, String.fromCharCode(code));
				table.otherChars.set(code, w);
				total += w;
			} else if (code >= 0x2600 && code <= 0x27bf) {
				total += this.#getEmojiWidth(mctx, font, table);
			} else {
				total += this.#getAsciiWidth(mctx, font, table, 0x6d);
			}
			i++;
		}
		return total;
	}

	measureRuns(
		mctx: MeasureTextContext | null,
		config: DanmakuConfig,
		runs: MessageRun[],
		fontSize: number,
		collectWidths = false,
	): { width: number; runWidths?: number[] } {
		const { fontWeight, fontFamily } = config.appearance;
		let total = 0;
		const runWidths = collectWidths ? new Array<number>(runs.length) : undefined;
		for (let i = 0; i < runs.length; i++) {
			const run = runs[i];
			if (!run) continue;
			const w = this.measureRun(mctx, fontWeight, fontSize, fontFamily, run);
			if (runWidths) runWidths[i] = w;
			total += w;
		}
		return { width: Math.ceil(total), runWidths };
	}

	measureMessage(
		mctx: MeasureTextContext | null,
		config: DanmakuConfig,
		msg: DanmakuMessage,
		textExtraPad = 0,
		fontSizeOverride?: number,
		collectRunWidths = false,
	): MeasuredMessage {
		const fontSize = fontSizeOverride ?? config.appearance.fontSize;
		const { lineHeight } = config.appearance;
		const rowH = fontSize * lineHeight;
		if (msg.kind === 'text') {
			const displayRuns = buildDisplayRuns(config, msg);
			const measured = this.measureRuns(mctx, config, displayRuns, fontSize, collectRunWidths);
			return {
				width: Math.max(fontSize, measured.width + textExtraPad),
				height: rowH,
				displayRuns,
				runWidths: measured.runWidths,
			};
		}

		const headerFontSize = Math.round(fontSize * 0.78);
		const bodyFontSize = Math.round(fontSize * 0.92);
		const headerText = [msg.authorName, msg.badgeText].filter(Boolean).join('  ');
		const headerMeasured = this.measureRuns(
			mctx,
			config,
			[{ kind: 'text', text: headerText, bold: true }],
			headerFontSize,
			false,
		);
		const headerW = headerMeasured.width + 24;
		let bodyW: number;
		let runWidths: number[] | undefined;
		if (msg.kind === 'paid_sticker') {
			bodyW = fontSize * 2.4 + 24;
		} else {
			const bodyMeasured = this.measureRuns(mctx, config, msg.runs, bodyFontSize, collectRunWidths);
			bodyW = bodyMeasured.width + 24;
			runWidths = bodyMeasured.runWidths;
		}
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
			displayRuns: msg.runs,
			runWidths,
			headerWidth: headerMeasured.width,
		};
	}

	clear(): void {
		this.#fonts.clear();
		this.#complexCache.clear();
		this.#boundCtx = null;
		this.#lastFont = '';
	}
}

export function measureRunsWidth(
	mctx: MeasureTextContext | null,
	config: DanmakuConfig,
	runs: MessageRun[],
	fontSize: number,
): number {
	const { fontWeight, fontFamily } = config.appearance;
	let total = 0;
	let lastFont = '';
	for (const run of runs) {
		if (run.kind === 'emoji') {
			total += fontSize * 1.1;
		} else if (mctx) {
			const nextFont = buildFont(fontWeight, fontSize, fontFamily, run.bold, run.italic);
			if (nextFont !== lastFont) {
				mctx.font = nextFont;
				lastFont = nextFont;
			}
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
	laneTails?: Array<T | undefined>;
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
		laneTails,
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

	// Reuse a single mutable candidate object across lane probes to avoid hot-path allocations.
	const cand: LaneCandidate = {
		y: 0,
		height,
		width,
		speed,
		duration,
		lineStart: 0,
		lineEnd: 1,
		initialElapsedMs,
	};

	const setCand = (line: number, offset = 0): void => {
		const pos = line + offset;
		cand.y = fromBottom ? usableHeight - pos * lineHeight - height : pos * lineHeight;
		cand.lineStart = Math.max(0, Math.floor(pos));
		cand.lineEnd = Math.max(
			cand.lineStart + 1,
			Math.ceil(pos + (height - RECT_TOLERANCE) / lineHeight),
		);
	};

	const isOverflow = (): boolean =>
		cand.y < -RECT_TOLERANCE || cand.y + cand.height > usableHeight + RECT_TOLERANCE;

	const anyCollides = (): boolean => {
		const end = Math.min(lanes.length, cand.lineEnd);
		for (let i = cand.lineStart; i < end; i++) {
			const lane = lanes[i];
			if (!lane || lane.size === 0) continue;
			// Fast-reject via the most recently added item in this lane (~95% hit rate).
			const tail = laneTails?.[i];
			if (
				tail &&
				isCollidable(cand, tail, stageWidth, enginePaused, pauseStartedAt, now, reverseX)
			) {
				return true;
			}
			for (const preceding of lane) {
				if (preceding === tail) continue;
				if (
					isCollidable(cand, preceding, stageWidth, enginePaused, pauseStartedAt, now, reverseX)
				) {
					return true;
				}
			}
		}
		return false;
	};

	setCand(0);
	if (lanes.length === 0 || height >= usableHeight) {
		return {
			y: Math.max(0, cand.y),
			lineStart: cand.lineStart,
			lineEnd: cand.lineEnd,
			opacity: 1,
			zIndex: 0,
		};
	}

	if (layoutMode === 'random') {
		const n = lanes.length;
		if (randomLaneOrder.length < n) {
			randomLaneOrder = new Int16Array(Math.max(n, randomLaneOrder.length * 2));
		}
		for (let i = 0; i < n; i++) randomLaneOrder[i] = i;

		let fallbackY = cand.y;
		let fallbackStart = cand.lineStart;
		let fallbackEnd = cand.lineEnd;

		for (let i = n - 1; i >= 0; i--) {
			const j = (Math.random() * (i + 1)) | 0;
			const line = randomLaneOrder[j] ?? 0;
			randomLaneOrder[j] = randomLaneOrder[i] ?? 0;
			setCand(line);
			if (isOverflow()) continue;
			fallbackY = cand.y;
			fallbackStart = cand.lineStart;
			fallbackEnd = cand.lineEnd;
			if (!anyCollides()) {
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
			y: fallbackY,
			lineStart: fallbackStart,
			lineEnd: fallbackEnd,
			opacity: 1,
			zIndex: 0,
		};
	}

	let line = 0;
	for (; line < lanes.length; line++) {
		setCand(line);
		if (isOverflow()) break;
		if (!anyCollides()) {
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
	let bestSize = lanes[0]?.size ?? 0;
	for (let i = 1; i < maxLine; i++) {
		const sz = lanes[i]?.size ?? 0;
		if (sz < bestSize) {
			bestSize = sz;
			bestLine = i;
		}
	}
	// Priority messages exempted from 'drop' fall back gracefully to 'fade'.
	const effectiveOverlap = overlap === 'drop' ? 'fade' : overlap;
	const dy = effectiveOverlap === 'stagger' || effectiveOverlap === 'fade-stagger' ? 0.5 : 0;
	const fadeFactor = effectiveOverlap === 'fade' || effectiveOverlap === 'fade-stagger' ? 0.8 : 1;
	setCand(bestLine, dy);
	if (isOverflow()) {
		setCand(bestLine, 0);
	}

	const end = Math.min(lanes.length, cand.lineEnd);
	let collCount = 0;
	if (end - cand.lineStart <= 1) {
		const singleLane = lanes[cand.lineStart];
		if (singleLane) {
			for (const other of singleLane) {
				if (isCollidable(cand, other, stageWidth, enginePaused, pauseStartedAt, now, reverseX)) {
					collCount++;
				}
			}
		}
	} else {
		const preceding = new Set<T>();
		for (let i = cand.lineStart; i < end; i++) {
			const lane = lanes[i];
			if (!lane) continue;
			for (const other of lane) preceding.add(other);
		}
		for (const other of preceding) {
			if (isCollidable(cand, other, stageWidth, enginePaused, pauseStartedAt, now, reverseX)) {
				collCount++;
			}
		}
	}
	const depth = collCount || 1;
	return {
		y: cand.y,
		lineStart: cand.lineStart,
		lineEnd: cand.lineEnd,
		opacity: Math.max(0.45, fadeFactor ** depth),
		zIndex: -depth,
	};
}
