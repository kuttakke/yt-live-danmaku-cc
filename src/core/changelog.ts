export interface ChangelogSection {
	title: string;
	items: string[];
}

export interface ChangelogRelease {
	version: string;
	date: string;
	sections: ChangelogSection[];
}

const RELEASE_HEADING_RE = /^##\s+\[([^\]]+)\](?:\s*-\s*(\S+))?/;
const SECTION_HEADING_RE = /^###\s+(.+)$/;
const BULLET_ITEM_RE = /^-\s+(.+)$/;

export function parseChangelog(markdown: string, maxReleases = 3): ChangelogRelease[] {
	const releases: ChangelogRelease[] = [];
	let currentRelease: ChangelogRelease | null = null;
	let currentSection: ChangelogSection | null = null;

	for (const rawLine of markdown.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;

		const releaseMatch = line.match(RELEASE_HEADING_RE);
		if (releaseMatch) {
			const version = releaseMatch[1]?.trim() ?? '';
			const date = releaseMatch[2]?.trim() ?? '';
			if (!version || version.toLowerCase() === 'unreleased') {
				currentRelease = null;
				currentSection = null;
				continue;
			}
			if (releases.length >= maxReleases) {
				currentRelease = null;
				currentSection = null;
				break;
			}
			currentRelease = { version, date, sections: [] };
			currentSection = null;
			releases.push(currentRelease);
			continue;
		}

		if (!currentRelease) continue;

		const sectionMatch = line.match(SECTION_HEADING_RE);
		if (sectionMatch) {
			const title = sectionMatch[1]?.trim() ?? '';
			if (title) {
				currentSection = { title, items: [] };
				currentRelease.sections.push(currentSection);
			}
			continue;
		}

		const itemMatch = line.match(BULLET_ITEM_RE);
		if (itemMatch) {
			const text = itemMatch[1]?.trim() ?? '';
			if (!text) continue;
			if (!currentSection) {
				currentSection = { title: '', items: [] };
				currentRelease.sections.push(currentSection);
			}
			currentSection.items.push(text);
		}
	}

	return releases;
}
