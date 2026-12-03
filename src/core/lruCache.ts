export class LRUCache<K, V> {
	readonly #capacity: number;
	readonly #map = new Map<K, V>();

	constructor(capacity: number) {
		if (capacity < 1) throw new RangeError('LRUCache capacity must be >= 1');
		this.#capacity = capacity;
	}

	get size(): number {
		return this.#map.size;
	}

	has(key: K): boolean {
		return this.#map.has(key);
	}

	get(key: K): V | undefined {
		const val = this.#map.get(key);
		if (val === undefined) return undefined;
		this.#map.delete(key);
		this.#map.set(key, val);
		return val;
	}

	set(key: K, value: V): void {
		if (this.#map.has(key)) {
			this.#map.delete(key);
		} else if (this.#map.size >= this.#capacity) {
			const oldestKey = this.#map.keys().next().value;
			if (oldestKey !== undefined) this.#map.delete(oldestKey);
		}
		this.#map.set(key, value);
	}

	delete(key: K): boolean {
		return this.#map.delete(key);
	}

	clear(): void {
		this.#map.clear();
	}
}
