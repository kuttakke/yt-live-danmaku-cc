#!/usr/bin/env node
/**
 * Memory-efficient streaming diff tool for V8 `.heapsnapshot` files captured by soak-monitor.mjs.
 *
 * Streams through `"nodes"` and `"strings"` without loading the huge `"edges"` section into RAM,
 * comparing the earliest, middle, and latest snapshots in a run directory.
 *
 * Usage:
 *   node scripts/soak-diff-snapshots.mjs .output/soak-runs/replay-css-20261221-092507
 *   node scripts/soak-diff-snapshots.mjs <dir> --top 30
 */

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
	const args = { dir: '', top: 25, json: false, jsonOut: '' };
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (token === '--top') {
			args.top = Math.max(5, Number(argv[++i]) || 25);
		} else if (token === '--json') {
			args.json = true;
		} else if (token === '--json-out') {
			args.jsonOut = String(argv[++i] ?? '');
		} else if (!token.startsWith('-') && !args.dir) {
			args.dir = token;
		}
	}
	if (!args.dir) {
		throw new Error(
			'Usage: node scripts/soak-diff-snapshots.mjs <soak-run-dir> [--top N] [--json] [--json-out file]',
		);
	}
	return args;
}

function summarizeSnapshot(filePath) {
	const stat = fs.statSync(filePath);
	const fd = fs.openSync(filePath, 'r');

	try {
		const headBuf = Buffer.alloc(16384);
		fs.readSync(fd, headBuf, 0, headBuf.length, 0);
		const headStr = headBuf.toString('utf8');
		const nodesKeyIdx = headStr.indexOf('"nodes":[');
		if (nodesKeyIdx < 0) throw new Error(`Missing "nodes":[ in ${filePath}`);

		const metaJsonStr = `${headStr.slice(0, nodesKeyIdx).replace(/,\s*$/, '')}}`;
		const metaObj = JSON.parse(metaJsonStr);
		const meta = metaObj.snapshot.meta;
		const nodeFields = meta.node_fields;
		const nodeTypes = meta.node_types[0];
		const fieldCount = nodeFields.length;
		const typeIdx = nodeFields.indexOf('type');
		const nameIdx = nodeFields.indexOf('name');
		const selfSizeIdx = nodeFields.indexOf('self_size');
		const detachedIdx = nodeFields.indexOf('detachedness');
		const nodeCount = metaObj.snapshot.node_count;

		const CHUNK = 8 * 1024 * 1024;
		const buf = Buffer.allocUnsafe(CHUNK);

		const nodesStartByte = Buffer.byteLength(
			headStr.slice(0, nodesKeyIdx + '"nodes":['.length),
			'utf8',
		);
		const typeArr = new Uint8Array(nodeCount);
		const nameArr = new Uint32Array(nodeCount);
		const sizeArr = new Uint32Array(nodeCount);
		const detArr = new Uint8Array(nodeCount);

		let pos = nodesStartByte;
		let curNum = 0;
		let inNum = false;
		let fieldPos = 0;
		let nodeIdx = 0;
		let doneNodes = false;

		while (!doneNodes && pos < stat.size) {
			const nRead = fs.readSync(fd, buf, 0, CHUNK, pos);
			if (nRead <= 0) break;
			for (let i = 0; i < nRead; i++) {
				const c = buf[i];
				if (c >= 48 && c <= 57) {
					curNum = curNum * 10 + (c - 48);
					inNum = true;
				} else {
					if (inNum) {
						if (nodeIdx < nodeCount) {
							if (fieldPos === typeIdx) typeArr[nodeIdx] = curNum;
							else if (fieldPos === nameIdx) nameArr[nodeIdx] = curNum;
							else if (fieldPos === selfSizeIdx) sizeArr[nodeIdx] = curNum;
							else if (fieldPos === detachedIdx) detArr[nodeIdx] = curNum;
						}
						curNum = 0;
						inNum = false;
						fieldPos++;
						if (fieldPos === fieldCount) {
							fieldPos = 0;
							nodeIdx++;
						}
					}
					if (c === 93) {
						doneNodes = true;
						pos += i + 1;
						break;
					}
				}
			}
			if (!doneNodes) pos += nRead;
		}

		// Locate "strings":[ near the tail of the snapshot by scanning backwards.
		const needle = Buffer.from('"strings":[');
		let stringsPos = -1;
		let scanEnd = stat.size;
		while (scanEnd > pos) {
			const scanStart = Math.max(pos, scanEnd - CHUNK);
			const overlapEnd = Math.min(stat.size, scanEnd + needle.length);
			const len = overlapEnd - scanStart;
			const tbuf = Buffer.allocUnsafe(len);
			fs.readSync(fd, tbuf, 0, len, scanStart);
			const idx = tbuf.lastIndexOf(needle);
			if (idx >= 0) {
				stringsPos = scanStart + idx + '"strings":'.length;
				break;
			}
			scanEnd = scanStart;
		}
		if (stringsPos < 0) throw new Error(`Missing "strings":[ in ${filePath}`);

		const stringsLen = stat.size - stringsPos;
		const strBuf = Buffer.allocUnsafe(stringsLen);
		let readOff = 0;
		while (readOff < stringsLen) {
			const r = fs.readSync(
				fd,
				strBuf,
				readOff,
				Math.min(CHUNK, stringsLen - readOff),
				stringsPos + readOff,
			);
			if (r <= 0) break;
			readOff += r;
		}

		let strJson = strBuf.toString('utf8').trim();
		if (strJson.endsWith('}')) strJson = strJson.slice(0, -1).trim();
		const strings = JSON.parse(strJson);

		const byKey = new Map();
		let totalSelfSize = 0;
		let totalDetached = 0;
		for (let i = 0; i < nodeIdx; i++) {
			const t = nodeTypes[typeArr[i]] ?? 'unknown';
			const name = strings[nameArr[i]] ?? '';
			const sz = sizeArr[i];
			const det = detArr[i];
			totalSelfSize += sz;
			if (det === 2) totalDetached++;

			const key =
				t === 'object' || t === 'native' || t === 'closure' || t === 'synthetic'
					? `${t}:${name}`
					: `${t}:<all>`;
			let rec = byKey.get(key);
			if (!rec) {
				rec = { count: 0, selfSize: 0, detached: 0 };
				byKey.set(key, rec);
			}
			rec.count++;
			rec.selfSize += sz;
			if (det === 2) rec.detached++;
		}

		return {
			nodeCount: nodeIdx,
			totalSelfSizeMB: +(totalSelfSize / (1024 * 1024)).toFixed(2),
			totalDetached,
			stringCount: strings.length,
			byKey,
		};
	} finally {
		fs.closeSync(fd);
	}
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const dir = path.resolve(args.dir);
	const snapFiles = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith('.heapsnapshot'))
		.sort((a, b) => {
			const ma = Number(a.match(/t(\d+)m/)?.[1] ?? 0);
			const mb = Number(b.match(/t(\d+)m/)?.[1] ?? 0);
			return ma - mb;
		});

	if (snapFiles.length < 2) {
		throw new Error(`Need at least 2 .heapsnapshot files in ${dir}`);
	}

	const summaries = snapFiles.map((f) => [
		f.replace('.heapsnapshot', ''),
		summarizeSnapshot(path.join(dir, f)),
	]);

	const [firstLabel, first] = summaries[0];
	const [midLabel, mid] = summaries[Math.floor(summaries.length / 2)];
	const [lastLabel, last] = summaries[summaries.length - 1];

	let extOrigin = '';
	const metaPath = path.join(dir, 'meta.json');
	if (fs.existsSync(metaPath)) {
		try {
			const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
			if (typeof meta?.extensionOrigin === 'string') extOrigin = meta.extensionOrigin;
		} catch {
			// ignore invalid meta
		}
	}

	const allKeys = new Set([...first.byKey.keys(), ...mid.byKey.keys(), ...last.byKey.keys()]);
	const rows = [];
	for (const key of allKeys) {
		const a = first.byKey.get(key) ?? { count: 0, selfSize: 0, detached: 0 };
		const b = mid.byKey.get(key) ?? { count: 0, selfSize: 0, detached: 0 };
		const c = last.byKey.get(key) ?? { count: 0, selfSize: 0, detached: 0 };
		rows.push({
			key,
			c1: a.count,
			c2: b.count,
			c3: c.count,
			dc: c.count - a.count,
			sz1KB: +(a.selfSize / 1024).toFixed(1),
			sz3KB: +(c.selfSize / 1024).toFixed(1),
			dszKB: +((c.selfSize - a.selfSize) / 1024).toFixed(1),
			det1: a.detached,
			det3: c.detached,
			ddet: c.detached - a.detached,
		});
	}

	// Attribution: separate YouTube known live-page noise from extension objects
	let ytAttributedDetachedDelta = 0;
	let ourExtObjectDelta = 0;
	let ourExtSizeDeltaKB = 0;
	let plainTextNodeRow = null;
	let offscreenCanvasRow = null;

	for (const r of rows) {
		if (
			r.ddet > 0 &&
			(r.key.includes('ytAttributedStringLink') || r.key.includes('ytAttributedStringHost'))
		) {
			ytAttributedDetachedDelta += r.ddet;
		}
		if (extOrigin && r.key.includes(extOrigin)) {
			ourExtObjectDelta += r.dc;
			ourExtSizeDeltaKB += r.dszKB;
		}
		if (r.key === 'native:blink::PlainTextNode') {
			plainTextNodeRow = r;
		}
		if (r.key === 'native:OffscreenCanvas') {
			offscreenCanvasRow = r;
		}
	}

	const topBySize = [...rows].sort((x, y) => y.dszKB - x.dszKB).slice(0, args.top);
	const topByCount = [...rows].sort((x, y) => y.dc - x.dc).slice(0, Math.min(20, args.top));
	const watched = rows
		.filter((r) =>
			/Danmaku|Replay|PlainTextNode|OffscreenCanvas|CanvasRenderingContext2D|HTMLCanvasElement|ImageBitmap|Animation|HTMLImageElement|ImageResource|PictureInPicture|AbortController|AbortSignal|ShadowRoot|CustomEvent|MutationObserver|ResizeObserver/i.test(
				r.key,
			),
		)
		.sort((x, y) => y.dc - x.dc)
		.slice(0, 35);

	const result = {
		dir,
		extensionOrigin: extOrigin || null,
		labels: { first: firstLabel, mid: midLabel, last: lastLabel },
		totals: summaries.map(([label, s]) => ({
			label,
			nodeCount: s.nodeCount,
			totalSelfSizeMB: s.totalSelfSizeMB,
			totalDetached: s.totalDetached,
			stringCount: s.stringCount,
		})),
		deltas: {
			selfSizeMB: +(last.totalSelfSizeMB - first.totalSelfSizeMB).toFixed(2),
			detached: last.totalDetached - first.totalDetached,
			nodes: last.nodeCount - first.nodeCount,
		},
		attribution: {
			ytAttributedDetachedDelta,
			ourExtObjectDelta,
			ourExtSizeDeltaKB: +ourExtSizeDeltaKB.toFixed(1),
			plainTextNode: plainTextNodeRow
				? {
						c1: plainTextNodeRow.c1,
						c2: plainTextNodeRow.c2,
						c3: plainTextNodeRow.c3,
						dc: plainTextNodeRow.dc,
						dszKB: plainTextNodeRow.dszKB,
					}
				: null,
			offscreenCanvas: offscreenCanvasRow
				? {
						c1: offscreenCanvasRow.c1,
						c2: offscreenCanvasRow.c2,
						c3: offscreenCanvasRow.c3,
						dc: offscreenCanvasRow.dc,
						dszKB: offscreenCanvasRow.dszKB,
					}
				: null,
		},
		topBySize: topBySize.slice(0, 15),
		topByCount: topByCount.slice(0, 15),
		watched: watched.slice(0, 20),
	};

	if (args.jsonOut) {
		fs.writeFileSync(path.resolve(args.jsonOut), JSON.stringify(result, null, 2));
	}
	if (args.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	console.log(`=== SNAPSHOT TOTALS (${dir}) ===`);
	for (const s of result.totals) {
		console.log(
			`${s.label.padEnd(14)} | nodes=${s.nodeCount} | selfSize=${s.totalSelfSizeMB}MB | detached=${s.totalDetached} | strings=${s.stringCount}`,
		);
	}

	console.log('\n=== ATTRIBUTION: YOUTUBE KNOWN NOISE vs EXTENSION ===');
	console.log(
		`Total Delta     : selfSize=${result.deltas.selfSizeMB >= 0 ? '+' : ''}${result.deltas.selfSizeMB}MB | detached=${result.deltas.detached >= 0 ? '+' : ''}${result.deltas.detached}`,
	);
	console.log(
		`YouTube Live UI : ytAttributedString detached delta = +${ytAttributedDetachedDelta}`,
	);
	console.log(
		`Our Extension   : objects=${ourExtObjectDelta >= 0 ? '+' : ''}${ourExtObjectDelta} (${ourExtSizeDeltaKB >= 0 ? '+' : ''}${ourExtSizeDeltaKB.toFixed(1)} KB)${extOrigin ? ` [${extOrigin}]` : ' [origin unknown]'}`,
	);
	if (plainTextNodeRow) {
		console.log(
			`PlainTextNode   : ${plainTextNodeRow.c1} -> ${plainTextNodeRow.c2} -> ${plainTextNodeRow.c3} (${plainTextNodeRow.dc >= 0 ? '+' : ''}${plainTextNodeRow.dc}, ${plainTextNodeRow.dszKB}KB)`,
		);
	}
	if (offscreenCanvasRow) {
		console.log(
			`OffscreenCanvas : ${offscreenCanvasRow.c1} -> ${offscreenCanvasRow.c2} -> ${offscreenCanvasRow.c3} (${offscreenCanvasRow.dc >= 0 ? '+' : ''}${offscreenCanvasRow.dc}, ${offscreenCanvasRow.dszKB}KB)`,
		);
	}

	console.log(`\n=== TOP ${args.top} BY SELF-SIZE GROWTH (${firstLabel} -> ${lastLabel}) ===`);
	for (const r of topBySize) {
		console.log(
			`${r.dszKB >= 0 ? '+' : ''}${String(r.dszKB).padStart(8)} KB | cnt: ${r.c1} -> ${r.c2} -> ${r.c3} (${r.dc >= 0 ? '+' : ''}${r.dc}) | det: ${r.det1}->${r.det3} | ${r.key}`,
		);
	}

	console.log(
		`\n=== TOP ${Math.min(20, args.top)} BY COUNT GROWTH (${firstLabel} -> ${lastLabel}) ===`,
	);
	for (const r of topByCount) {
		console.log(
			`${r.dc >= 0 ? '+' : ''}${String(r.dc).padStart(8)} cnt | sz: ${r.sz1KB} -> ${r.sz3KB} KB | det: ${r.det1}->${r.det3} | ${r.key}`,
		);
	}

	console.log('\n=== EXTENSION / DOM / ANIMATION / CANVAS / PIP CONSTRUCTORS ===');
	for (const r of watched) {
		console.log(
			`cnt: ${String(r.c1).padStart(6)} -> ${String(r.c2).padStart(6)} -> ${String(r.c3).padStart(6)} (${r.dc >= 0 ? '+' : ''}${r.dc}) | dsz=${r.dszKB}KB | det=${r.det1}->${r.det3} | ${r.key}`,
		);
	}
}

main();
