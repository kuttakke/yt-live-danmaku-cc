export interface UpdateCheckResult {
	status: 'up_to_date' | 'update_available' | 'error';
	currentVersion: string;
	latestVersion?: string;
	releaseUrl?: string;
	publishedAt?: string;
	checkedAt: number;
	error?: string;
}

interface ParsedVersion {
	core: [number, number, number];
	prerelease: string[];
}

function parseSemver(raw: string): ParsedVersion | null {
	const cleaned = raw.trim().replace(/^v/i, '');
	const [mainPart, prePart] = cleaned.split('-', 2);
	if (!mainPart) return null;
	const parts = mainPart.split('.');
	if (parts.length === 0 || parts.length > 3) return null;
	const nums = [0, 0, 0] as [number, number, number];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (!part || !/^\d+$/.test(part)) return null;
		nums[i] = Number(part);
	}
	const prerelease = prePart ? prePart.split('.').filter(Boolean) : [];
	return { core: nums, prerelease };
}

/**
 * Compares two semver strings (with optional leading `v`).
 * Returns `1` if `a > b`, `-1` if `a < b`, or `0` if equal / unparseable.
 */
export function compareSemver(a: string, b: string): number {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return 0;

	for (let i = 0; i < 3; i++) {
		const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}

	// Stable release > prerelease of same core version
	if (pa.prerelease.length === 0 && pb.prerelease.length > 0) return 1;
	if (pa.prerelease.length > 0 && pb.prerelease.length === 0) return -1;

	const len = Math.max(pa.prerelease.length, pb.prerelease.length);
	for (let i = 0; i < len; i++) {
		const sa = pa.prerelease[i];
		const sb = pb.prerelease[i];
		if (sa === undefined) return -1;
		if (sb === undefined) return 1;
		if (sa === sb) continue;
		const na = /^\d+$/.test(sa) ? Number(sa) : null;
		const nb = /^\d+$/.test(sb) ? Number(sb) : null;
		if (na !== null && nb !== null) return na > nb ? 1 : -1;
		if (na !== null) return -1;
		if (nb !== null) return 1;
		return sa > sb ? 1 : -1;
	}
	return 0;
}

export function isNewerVersion(latest: string, current: string): boolean {
	return compareSemver(latest, current) > 0;
}
