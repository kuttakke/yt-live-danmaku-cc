#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const version = process.argv[2]?.replace(/^v/, '').trim();
if (!version) {
	console.error('Usage: node scripts/extract-changelog.mjs <version>');
	process.exit(1);
}

const changelogPath = resolve(process.cwd(), 'CHANGELOG.md');
const content = readFileSync(changelogPath, 'utf8').replace(/\r\n/g, '\n');

const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const headerRe = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, 'm');
const match = headerRe.exec(content);

if (!match) {
	process.exit(0);
}

const start = match.index + match[0].length;
const rest = content.slice(start);
const nextHeader = rest.search(/^## \[/m);
const body = (nextHeader === -1 ? rest : rest.slice(0, nextHeader)).trim();

if (body) {
	process.stdout.write(`${body}\n`);
}
