#!/usr/bin/env node
/**
 * Zero-dependency local mock OpenAI Chat Completions server for translation soak testing.
 *
 * `isAllowedApiUrl()` in `src/core/llmBatchTranslator.ts` allows `http://127.0.0.1` and
 * `http://localhost`, so the extension's real MV3 Service Worker + `OpenAIBatchTranslator`
 * pipeline can be soak-tested end-to-end with zero external API cost.
 *
 * Usage:
 *   node scripts/mock-openai-server.mjs
 *   node scripts/mock-openai-server.mjs --port 18787 --latency 150 --jitter 50 --error-rate 0.02
 *
 * Extension Settings -> Translation:
 *   Provider : OpenAI-Compatible
 *   API URL  : http://127.0.0.1:18787/v1/chat/completions
 *   API Key  : mock-soak-key
 *   Model    : mock-mini
 */

import http from 'node:http';

function parseArgs(argv) {
	const args = {
		host: '127.0.0.1',
		port: 18787,
		latencyMs: 120,
		jitterMs: 40,
		errorRate: 0,
		prefix: '[译] ',
		quiet: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		const next = () => argv[++i];
		switch (token) {
			case '-h':
			case '--help':
				args.help = true;
				break;
			case '--host':
				args.host = String(next());
				break;
			case '--port':
				args.port = Number(next());
				break;
			case '--latency':
				args.latencyMs = Math.max(0, Number(next()));
				break;
			case '--jitter':
				args.jitterMs = Math.max(0, Number(next()));
				break;
			case '--error-rate':
				args.errorRate = Math.max(0, Math.min(1, Number(next())));
				break;
			case '--prefix':
				args.prefix = String(next());
				break;
			case '--quiet':
				args.quiet = true;
				break;
			default:
				throw new Error(`Unknown option: ${token}`);
		}
	}
	return args;
}

function setCorsHeaders(res) {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
	res.setHeader('Access-Control-Max-Age', '86400');
}

function readJsonBody(req, maxBytes = 256 * 1024) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		req.on('data', (chunk) => {
			total += chunk.length;
			if (total > maxBytes) {
				reject(new Error('Request body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			try {
				const raw = Buffer.concat(chunks).toString('utf8');
				resolve(raw ? JSON.parse(raw) : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on('error', reject);
	});
}

function buildMockTranslation(messages, prefix) {
	const systemText = String(messages.find((m) => m?.role === 'system')?.content ?? '');
	const userText = String(messages.find((m) => m?.role === 'user')?.content ?? '');

	// Batch format from OpenAIBatchTranslator: JSON object {"0": "...", "1": "..."}
	if (systemText.includes('JSON object')) {
		try {
			const parsed = JSON.parse(userText);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && '0' in parsed) {
				const out = {};
				let count = 0;
				for (const [k, v] of Object.entries(parsed)) {
					out[k] = `${prefix}${String(v ?? '').trim()}`;
					count++;
				}
				return { content: JSON.stringify(out), itemCount: count, isBatch: true };
			}
		} catch {
			// Fall back to single-item formatting below
		}
	}

	return {
		content: `${prefix}${userText.trim()}`,
		itemCount: 1,
		isBatch: false,
	};
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		console.log(`
Local Mock OpenAI Chat Completions Server for Soak Testing

Usage:
  node scripts/mock-openai-server.mjs [options]

Options:
  --host <addr>       Bind host (default: 127.0.0.1)
  --port <num>        Bind port (default: 18787)
  --latency <ms>      Base simulated latency in ms (default: 120)
  --jitter <ms>       Random +/- latency jitter in ms (default: 40)
  --error-rate <0..1> Fraction of requests returning HTTP 429 (default: 0)
  --prefix <str>      Prefix added to mock translations (default: "[译] ")
  --quiet             Only print periodic 30s summaries
`);
		return;
	}

	const stats = {
		startedAt: Date.now(),
		totalRequests: 0,
		singleRequests: 0,
		batchRequests: 0,
		totalItems: 0,
		errorResponses: 0,
		activeInflight: 0,
		maxInflight: 0,
		totalLatencyMs: 0,
	};

	const server = http.createServer(async (req, res) => {
		setCorsHeaders(res);

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
			return;
		}

		const urlPath = (req.url ?? '/').split('?')[0];

		if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/stats')) {
			res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end(
				JSON.stringify(
					{
						ok: true,
						uptimeSec: Math.round((Date.now() - stats.startedAt) / 1000),
						...stats,
						avgLatencyMs:
							stats.totalRequests > 0
								? Math.round((stats.totalLatencyMs / stats.totalRequests) * 10) / 10
								: 0,
					},
					null,
					2,
				),
			);
			return;
		}

		if (req.method !== 'POST' || !urlPath.endsWith('/chat/completions')) {
			res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end(
				JSON.stringify({ error: { message: `Unsupported route: ${req.method} ${urlPath}` } }),
			);
			return;
		}

		stats.totalRequests++;
		stats.activeInflight++;
		if (stats.activeInflight > stats.maxInflight) {
			stats.maxInflight = stats.activeInflight;
		}

		const reqStart = Date.now();
		try {
			const body = await readJsonBody(req);
			const messages = Array.isArray(body.messages) ? body.messages : [];
			const delay = Math.max(
				0,
				Math.round(args.latencyMs + (Math.random() * 2 - 1) * args.jitterMs),
			);
			if (delay > 0) {
				await new Promise((r) => setTimeout(r, delay));
			}

			if (args.errorRate > 0 && Math.random() < args.errorRate) {
				stats.errorResponses++;
				res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
				res.end(JSON.stringify({ error: { message: 'Simulated mock rate limit (429)' } }));
				return;
			}

			const { content, itemCount, isBatch } = buildMockTranslation(messages, args.prefix);
			if (isBatch) stats.batchRequests++;
			else stats.singleRequests++;
			stats.totalItems += itemCount;

			const responsePayload = {
				id: `chatcmpl-mock-${stats.totalRequests}`,
				object: 'chat.completion',
				created: Math.floor(Date.now() / 1000),
				model: typeof body.model === 'string' ? body.model : 'mock-mini',
				choices: [
					{
						index: 0,
						message: { role: 'assistant', content },
						finish_reason: 'stop',
					},
				],
			};

			res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify(responsePayload));

			if (!args.quiet && stats.totalRequests <= 5) {
				console.log(
					`[mock-llm] #${stats.totalRequests} ${isBatch ? `batch(${itemCount})` : 'single'} -> ${Date.now() - reqStart}ms`,
				);
			}
		} catch (err) {
			stats.errorResponses++;
			res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }));
		} finally {
			stats.activeInflight = Math.max(0, stats.activeInflight - 1);
			stats.totalLatencyMs += Date.now() - reqStart;
		}
	});

	const summaryTimer = setInterval(() => {
		const avg =
			stats.totalRequests > 0 ? (stats.totalLatencyMs / stats.totalRequests).toFixed(1) : '0.0';
		console.log(
			`[mock-llm] req=${stats.totalRequests} (batch=${stats.batchRequests} single=${stats.singleRequests}) | items=${stats.totalItems} | inflight=${stats.activeInflight} (max=${stats.maxInflight}) | err=${stats.errorResponses} | avg=${avg}ms`,
		);
	}, 30_000);
	summaryTimer.unref();

	server.listen(args.port, args.host, () => {
		console.log('========================================================================');
		console.log(`[mock-llm] Listening on http://${args.host}:${args.port}/v1/chat/completions`);
		console.log(
			`[mock-llm] Latency=${args.latencyMs}ms (+/-${args.jitterMs}ms) | ErrorRate=${args.errorRate} | Stats: http://${args.host}:${args.port}/stats`,
		);
		console.log(
			'[mock-llm] Set API URL in Settings -> Translation -> OpenAI-Compatible, API Key = mock-soak-key',
		);
		console.log('========================================================================');
	});

	const shutdown = () => {
		clearInterval(summaryTimer);
		server.close(() => process.exit(0));
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

main();
