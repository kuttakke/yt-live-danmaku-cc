import type { FilterConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';

const PLAIN_REGEX_CHUNK_SIZE = 400;
const REGEX_REDOS_BUDGET_MS = 35;
const REGEX_MAX_EVAL_LENGTH = 512;

function escapeRegExp(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class MessageFilter {
	#regexList: RegExp[] = [];
	#plainLowerSet = new Set<string>();
	#authorSet = new Set<string>();
	#config: FilterConfig;
	#charRep = '';

	constructor(config: FilterConfig) {
		this.#config = config;
		this.updateConfig(config);
	}

	updateConfig(config: FilterConfig): void {
		this.#config = config;
		this.#charRep = [...(config.replacement || '')][0] ?? '';
		this.#authorSet = new Set(config.mutedAuthors.map((a) => a.trim()).filter(Boolean));
		const rawWords = config.mutedWords.map((w) => w.trim()).filter(Boolean);
		const uniqueWords = [...new Set(rawWords)];
		this.#plainLowerSet = new Set(uniqueWords.map((w) => w.toLowerCase()));
		this.#regexList = [];

		if (uniqueWords.length === 0) return;

		if (!config.useRegexp) {
			// Combine plain muted words into chunked single alternation RegExps
			// sorted longest-first so longer phrases match before shorter prefixes.
			const sorted = uniqueWords.sort((a, b) => b.length - a.length);
			for (let i = 0; i < sorted.length; i += PLAIN_REGEX_CHUNK_SIZE) {
				const chunk = sorted.slice(i, i + PLAIN_REGEX_CHUNK_SIZE);
				const joined = chunk.map(escapeRegExp).join('|');
				try {
					this.#regexList.push(new RegExp(joined, 'giu'));
				} catch {
					// Fallback to per-word compilation if an unexpected Unicode sequence fails.
					for (const word of chunk) {
						try {
							this.#regexList.push(new RegExp(escapeRegExp(word), 'giu'));
						} catch {
							// Ignore invalid word.
						}
					}
				}
			}
			return;
		}

		for (const raw of uniqueWords) {
			try {
				const pattern = new RegExp(raw, 'giu');
				// Skip patterns that match empty string to avoid corrupting every character boundary.
				if (pattern.test('')) continue;
				pattern.lastIndex = 0;
				this.#regexList.push(pattern);
			} catch {
				// Skip invalid user regular expressions gracefully.
			}
		}
	}

	/**
	 * Applies author & muted-word rules to a message.
	 * Returns `null` if the message should be dropped completely.
	 * Returns the original `msg` reference untouched (zero allocations) when no rules match.
	 */
	apply(msg: DanmakuMessage): DanmakuMessage | null {
		if (msg.authorId && this.#authorSet.has(msg.authorId)) {
			return null;
		}
		const mode = this.#config.mutedMode;
		if (mode === 'off' || (this.#regexList.length === 0 && this.#plainLowerSet.size === 0)) {
			return msg;
		}

		const runs = msg.runs;
		if (runs.length === 0) return msg;

		const isUserRegex = this.#config.useRegexp;

		// Fast path for 'hide' mode: pure check with zero allocations on non-matching messages.
		if (mode === 'hide') {
			for (let i = 0; i < runs.length; i++) {
				const run = runs[i];
				if (!run) continue;
				if (run.kind === 'emoji') {
					if (
						this.#plainLowerSet.has(run.shortcut.toLowerCase()) ||
						this.#plainLowerSet.has(run.alt.toLowerCase())
					) {
						return null;
					}
					continue;
				}
				const sample =
					isUserRegex && run.text.length > REGEX_MAX_EVAL_LENGTH
						? run.text.slice(0, REGEX_MAX_EVAL_LENGTH)
						: run.text;
				for (let r = 0; r < this.#regexList.length; r++) {
					const rule = this.#regexList[r];
					if (!rule) continue;
					rule.lastIndex = 0;
					const t0 = isUserRegex ? performance.now() : 0;
					const matched = rule.test(sample);
					if (isUserRegex && performance.now() - t0 > REGEX_REDOS_BUDGET_MS) {
						// Quarantine catastrophic-backtracking user regex to protect the tab.
						this.#regexList.splice(r, 1);
						r--;
						continue;
					}
					if (matched) return null;
				}
			}
			return msg;
		}

		const replacement = this.#config.replacement || '';
		const charRep = this.#charRep;
		let filteredRuns: MessageRun[] | undefined;
		let plainParts: string[] | undefined;

		const ensureBuffers = (upToIndex: number): [MessageRun[], string[]] => {
			if (filteredRuns && plainParts) return [filteredRuns, plainParts];
			filteredRuns = [];
			plainParts = [];
			for (let j = 0; j < upToIndex; j++) {
				const prev = runs[j];
				if (!prev) continue;
				filteredRuns.push(prev);
				plainParts.push(prev.kind === 'emoji' ? prev.shortcut || prev.alt : prev.text);
			}
			return [filteredRuns, plainParts];
		};

		for (let i = 0; i < runs.length; i++) {
			const run = runs[i];
			if (!run) continue;

			if (run.kind === 'emoji') {
				const matched =
					this.#plainLowerSet.has(run.shortcut.toLowerCase()) ||
					this.#plainLowerSet.has(run.alt.toLowerCase());
				if (!matched) {
					if (filteredRuns && plainParts) {
						filteredRuns.push(run);
						plainParts.push(run.shortcut || run.alt);
					}
					continue;
				}
				const [fRuns, pParts] = ensureBuffers(i);
				const text = mode === 'word' ? replacement : charRep;
				if (text) {
					fRuns.push({ kind: 'text', text });
					pParts.push(text);
				}
				continue;
			}

			let text = run.text;
			let runChanged = false;
			for (let r = 0; r < this.#regexList.length; r++) {
				const rule = this.#regexList[r];
				if (!rule) continue;
				rule.lastIndex = 0;
				const t0 = isUserRegex ? performance.now() : 0;
				let next: string;
				if (isUserRegex && text.length > REGEX_MAX_EVAL_LENGTH) {
					const head = text.slice(0, REGEX_MAX_EVAL_LENGTH);
					const tail = text.slice(REGEX_MAX_EVAL_LENGTH);
					const replacedHead =
						mode === 'word'
							? head.replace(rule, replacement)
							: charRep
								? head.replace(rule, (m) => charRep.repeat([...m].length))
								: head.replace(rule, '');
					next = replacedHead === head ? text : replacedHead + tail;
				} else if (mode === 'word') {
					next = text.replace(rule, replacement);
				} else {
					next = charRep
						? text.replace(rule, (m) => charRep.repeat([...m].length))
						: text.replace(rule, '');
				}
				if (isUserRegex && performance.now() - t0 > REGEX_REDOS_BUDGET_MS) {
					this.#regexList.splice(r, 1);
					r--;
					continue;
				}
				if (next !== text) {
					text = next;
					runChanged = true;
				}
			}

			if (runChanged) {
				const [fRuns, pParts] = ensureBuffers(i);
				fRuns.push({ ...run, text });
				pParts.push(text);
			} else if (filteredRuns && plainParts) {
				filteredRuns.push(run);
				plainParts.push(text);
			}
		}

		if (!filteredRuns || !plainParts) {
			return msg;
		}

		return {
			...msg,
			runs: filteredRuns,
			plainText: plainParts.join('').trim(),
		};
	}
}
