#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('-'));
const dryRun = args.includes('--dry-run');
const shouldPush = args.includes('--push');
const allowDirty = args.includes('--allow-dirty');
const skipChecks = args.includes('--skip-checks');

function usage() {
	console.log(`Usage: pnpm release <patch|minor|major|x.y.z> [options]

Options:
  --dry-run      Preview version bump & changelog without modifying files or git
  --push         Automatically run "git push --follow-tags" after committing
  --allow-dirty  Allow running with uncommitted changes in working tree
  --skip-checks  Skip compile / lint / test checks`);
}

if (!target || args.includes('-h') || args.includes('--help')) {
	usage();
	process.exit(target ? 0 : 1);
}

function run(cmd, options = {}) {
	return execSync(cmd, { stdio: 'inherit', ...options });
}

function runCapture(cmd) {
	return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function parseSemver(ver) {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(ver.trim());
	if (!m) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		prerelease: m[4] ?? '',
	};
}

function resolveNextVersion(current, bump) {
	const cur = parseSemver(current);
	if (!cur) throw new Error(`Invalid current version in package.json: ${current}`);
	if (bump === 'major') return `${cur.major + 1}.0.0`;
	if (bump === 'minor') return `${cur.major}.${cur.minor + 1}.0`;
	if (bump === 'patch') return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
	const clean = bump.replace(/^v/, '');
	if (!parseSemver(clean)) {
		throw new Error(`Invalid target version "${bump}". Use patch, minor, major, or x.y.z.`);
	}
	return clean;
}

function collectCommitsSinceLastTag() {
	try {
		const lastTag = runCapture('git describe --tags --abbrev=0');
		const log = runCapture(`git log ${lastTag}..HEAD --pretty=format:%s`);
		return log ? log.split('\n').filter(Boolean) : [];
	} catch {
		try {
			const log = runCapture('git log -n 20 --pretty=format:%s');
			return log ? log.split('\n').filter(Boolean) : [];
		} catch {
			return [];
		}
	}
}

function updateChangelogContent(existing, nextVersion, dateStr) {
	const normalized = existing.replace(/\r\n/g, '\n');
	const unreleasedRe = /^## \[Unreleased\]\s*\n/m;
	const match = unreleasedRe.exec(normalized);

	if (!match) {
		const commits = collectCommitsSinceLastTag();
		const lines =
			commits.length > 0 ? commits.map((c) => `- ${c}`).join('\n') : '- Maintenance release.';
		return `${normalized.trimEnd()}\n\n## [${nextVersion}] - ${dateStr}\n\n### Changed\n${lines}\n`;
	}

	const afterHeaderIdx = match.index + match[0].length;
	const rest = normalized.slice(afterHeaderIdx);
	const nextSectionIdx = rest.search(/^## \[/m);
	const unreleasedBody = (nextSectionIdx === -1 ? rest : rest.slice(0, nextSectionIdx)).trim();
	const tail = nextSectionIdx === -1 ? '' : rest.slice(nextSectionIdx);

	let releaseBody = unreleasedBody;
	if (!releaseBody) {
		const commits = collectCommitsSinceLastTag().filter(
			(msg) => !msg.startsWith('chore(release):'),
		);
		const items =
			commits.length > 0 ? commits.map((c) => `- ${c}`).join('\n') : '- Maintenance release.';
		releaseBody = `### Changed\n${items}`;
	}

	const head = normalized.slice(0, match.index);
	const tailBlock = tail ? `\n\n${tail.trimStart()}` : '\n';
	return `${head}## [Unreleased]\n\n## [${nextVersion}] - ${dateStr}\n\n${releaseBody}${tailBlock}`;
}

const rootDir = process.cwd();
const pkgPath = resolve(rootDir, 'package.json');
const changelogPath = resolve(rootDir, 'CHANGELOG.md');

const pkgRaw = readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(pkgRaw);
const nextVersion = resolveNextVersion(pkg.version, target);
const tag = `v${nextVersion}`;
const today = new Date().toISOString().slice(0, 10);

console.log(`Releasing ${pkg.version} -> ${nextVersion} (${tag})${dryRun ? ' [DRY RUN]' : ''}`);

if (!dryRun && !allowDirty) {
	const status = runCapture('git status --porcelain');
	if (status) {
		console.error(
			'Working tree is not clean. Commit or stash changes first (or pass --allow-dirty).',
		);
		process.exit(1);
	}
}

try {
	const existingTag = runCapture(`git tag -l "${tag}"`);
	if (existingTag === tag) {
		console.error(`Git tag ${tag} already exists.`);
		process.exit(1);
	}
} catch {
	// Ignore if git is not initialized yet.
}

if (!skipChecks) {
	console.log('\nRunning quality checks (compile, lint, test)...');
	run('pnpm compile');
	run('pnpm lint');
	run('pnpm test');
}

const nextPkgRaw = pkgRaw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${nextVersion}"`);
const existingChangelog = existsSync(changelogPath)
	? readFileSync(changelogPath, 'utf8')
	: '# Changelog\n\n## [Unreleased]\n';
const nextChangelog = updateChangelogContent(existingChangelog, nextVersion, today);

if (dryRun) {
	console.log('\n--- Preview CHANGELOG.md (top 30 lines) ---');
	console.log(nextChangelog.split('\n').slice(0, 30).join('\n'));
	console.log('\nDry run complete. No files were modified.');
	process.exit(0);
}

writeFileSync(pkgPath, nextPkgRaw, 'utf8');
writeFileSync(changelogPath, nextChangelog, 'utf8');

run('git add package.json CHANGELOG.md');
run(`git commit -m "chore(release): ${tag}"`);
run(`git tag -a ${tag} -m "Release ${tag}"`);

console.log(`\nCreated commit and tag ${tag}.`);
if (shouldPush) {
	console.log('Pushing commit and tag to origin...');
	run('git push --follow-tags');
} else {
	console.log('Next step: review CHANGELOG.md and run:');
	console.log('  git push --follow-tags');
}
