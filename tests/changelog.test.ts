import { describe, expect, it } from 'vitest';
import { parseChangelog } from '../src/core/changelog';

const SAMPLE_CHANGELOG = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-04

### Added
- About tab in settings panel.

### Fixed
- PiP tab switching issue.

## [0.1.2] - 2026-12-03

### Added
- Smart hybrid fetch mode.

## [0.1.1] - 2026-12-02

### Changed
- Default stroke width.

## [0.1.0] - 2026-12-01

### Added
- Initial release.
`;

describe('parseChangelog', () => {
	it('parses recent releases, skips Unreleased, and respects maxReleases', () => {
		const releases = parseChangelog(SAMPLE_CHANGELOG, 3);
		expect(releases).toHaveLength(3);
		expect(releases[0]).toEqual({
			version: '0.2.0',
			date: '2026-12-04',
			sections: [
				{ title: 'Added', items: ['About tab in settings panel.'] },
				{ title: 'Fixed', items: ['PiP tab switching issue.'] },
			],
		});
		expect(releases[1]?.version).toBe('0.1.2');
		expect(releases[2]?.version).toBe('0.1.1');
	});
});
