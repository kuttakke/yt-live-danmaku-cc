import type { FilterConfig } from '../types/config';
import type { DanmakuMessage, MessageRun } from '../types/danmaku';

export class MessageFilter {
	#regexList: RegExp[] = [];
	#plainLowerSet = new Set<string>();
	#authorSet = new Set<string>();
	#config: FilterConfig;

	constructor(config: FilterConfig) {
		this.#config = config;
		this.updateConfig(config);
	}

	updateConfig(config: FilterConfig): void {
		this.#config = config;
		this.#authorSet = new Set(config.mutedAuthors.map((a) => a.trim()).filter(Boolean));
		const rawWords = config.mutedWords.map((w) => w.trim()).filter(Boolean);
		this.#plainLowerSet = new Set(rawWords.map((w) => w.toLowerCase()));
		this.#regexList = [];
		for (const raw of new Set(rawWords)) {
			try {
				const pattern = config.useRegexp
					? new RegExp(raw, 'giu')
					: new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
				// Skip patterns that match empty string to avoid corrupting every character boundary.
				if (config.useRegexp && pattern.test('')) continue;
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
	 */
	apply(msg: DanmakuMessage): DanmakuMessage | null {
		if (msg.authorId && this.#authorSet.has(msg.authorId)) {
			return null;
		}
		const mode = this.#config.mutedMode;
		if (mode === 'off' || (this.#regexList.length === 0 && this.#plainLowerSet.size === 0)) {
			return msg;
		}

		const replacement = this.#config.replacement || '';
		const charRep = [...replacement][0] ?? '';
		const filteredRuns: MessageRun[] = [];
		const plainParts: string[] = [];

		for (const run of msg.runs) {
			if (run.kind === 'emoji') {
				const matched =
					this.#plainLowerSet.has(run.shortcut.toLowerCase()) ||
					this.#plainLowerSet.has(run.alt.toLowerCase());
				if (!matched) {
					filteredRuns.push(run);
					plainParts.push(run.shortcut || run.alt);
					continue;
				}
				if (mode === 'hide') return null;
				const text = mode === 'word' ? replacement : charRep;
				if (text) {
					filteredRuns.push({ kind: 'text', text });
					plainParts.push(text);
				}
				continue;
			}

			let text = run.text;
			for (const rule of this.#regexList) {
				rule.lastIndex = 0;
				if (!rule.test(text)) continue;
				rule.lastIndex = 0;
				if (mode === 'hide') return null;
				if (mode === 'word') {
					text = text.replace(rule, replacement);
				} else if (mode === 'char') {
					text = charRep
						? text.replace(rule, (m) => charRep.repeat([...m].length))
						: text.replace(rule, '');
				}
			}
			filteredRuns.push({ ...run, text });
			plainParts.push(text);
		}

		return {
			...msg,
			runs: filteredRuns,
			plainText: plainParts.join('').trim(),
		};
	}
}
