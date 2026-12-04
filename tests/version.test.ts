import { describe, expect, it } from 'vitest';
import { compareSemver, isNewerVersion } from '../src/core/version';

describe('version comparison', () => {
	it('compares core semver numbers with optional v prefix', () => {
		expect(compareSemver('v0.1.3', '0.1.2')).toBe(1);
		expect(compareSemver('0.1.2', 'v0.1.2')).toBe(0);
		expect(compareSemver('0.1.1', '0.1.2')).toBe(-1);
		expect(compareSemver('1.0.0', '0.9.9')).toBe(1);
	});

	it('handles prerelease versions according to semver precedence', () => {
		expect(isNewerVersion('0.2.0', '0.2.0-beta.1')).toBe(true);
		expect(isNewerVersion('0.2.0-beta.2', '0.2.0-beta.1')).toBe(true);
		expect(isNewerVersion('0.2.0-beta.1', '0.2.0')).toBe(false);
		expect(isNewerVersion('0.2.0-beta.1', '0.1.9')).toBe(true);
	});
});
