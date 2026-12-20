import { useEffect, useRef, useState } from 'preact/hooks';
import type { DanmakuEngine } from '../core/engineTypes';
import type { DanmakuMessage } from '../types/danmaku';

interface DevBenchHudProps {
	engine: DanmakuEngine;
	onInjectStress: (messages: DanmakuMessage[]) => void;
}

const SAMPLE_TEXTS = [
	'草草草草草',
	'wwwwwwwwww',
	'太强了太强了',
	'来了来了！这个操作太秀了',
	"Let's goooooo!!",
	'すごすぎる！！',
	'哈哈哈哈哈哈笑死我了',
	'GG WP!!',
	'弹幕护体弹幕护体',
	'Nice play!!',
];

const RATES = [0, 5, 30, 100, 250] as const;

export const DEV_HUD_STYLES = `
.hud {
	position: absolute;
	top: 10px;
	right: 10px;
	z-index: 2147483640;
	background: var(--ytcd-bg-panel);
	border: 1px solid var(--ytcd-border-strong);
	border-radius: var(--ytcd-radius-md);
	padding: 8px 10px;
	min-width: 230px;
	font: var(--ytcd-text-sm)/1.4 var(--ytcd-font-mono);
	color: var(--ytcd-text-primary);
}
.hud-bar { display: flex; justify-content: space-between; align-items: center; cursor: pointer; user-select: none; }
.hud-title { font-weight: 700; color: var(--ytcd-accent-text); }
.hud-body { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.hud-row { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
.hud-btn {
	font: inherit;
	font-size: var(--ytcd-text-sm);
	padding: 2px 6px;
	border-radius: 4px;
	border: 1px solid var(--ytcd-border-strong);
	background: var(--ytcd-bg-control);
	color: var(--ytcd-text-secondary);
	cursor: pointer;
	transition: background var(--ytcd-dur-fast) var(--ytcd-ease), color var(--ytcd-dur-fast) var(--ytcd-ease);
}
.hud-btn:hover { background: var(--ytcd-bg-control-hover); color: var(--ytcd-text-primary); }
.hud-btn.active { background: var(--ytcd-accent); border-color: var(--ytcd-accent); color: #fff; font-weight: 600; }
.hud-grid { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; font-variant-numeric: tabular-nums; }
.hud-k { color: var(--ytcd-text-muted); }
.hud-v { text-align: right; }
`;

export function DevBenchHud({ engine, onInjectStress }: DevBenchHudProps) {
	const [collapsed, setCollapsed] = useState(false);
	const [rate, setRate] = useState<number>(0);
	const [fps, setFps] = useState(0);
	const [avgAddMs, setAvgAddMs] = useState(0);
	const [active, setActive] = useState(0);
	const addSamplesRef = useRef<number[]>([]);
	const seqRef = useRef(0);

	useEffect(() => {
		engine.setAddSampleCallback((ms) => {
			addSamplesRef.current.push(ms);
			if (addSamplesRef.current.length > 200) addSamplesRef.current.shift();
		});
		return () => engine.setAddSampleCallback(null);
	}, [engine]);

	useEffect(() => {
		let rafId = 0;
		let last = 0;
		const frames: number[] = [];
		const loop = (now: number) => {
			if (last > 0) {
				const dt = now - last;
				if (dt < 500) {
					frames.push(dt);
					if (frames.length > 120) frames.shift();
				}
			}
			last = now;
			rafId = requestAnimationFrame(loop);
		};
		rafId = requestAnimationFrame(loop);

		const timer = setInterval(() => {
			if (frames.length > 0) {
				const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
				setFps(avg > 0 ? 1000 / avg : 0);
			}
			const samples = addSamplesRef.current;
			setAvgAddMs(samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : 0);
			setActive(engine.count);
		}, 500);

		return () => {
			cancelAnimationFrame(rafId);
			clearInterval(timer);
		};
	}, [engine]);

	useEffect(() => {
		if (rate <= 0) return;
		const tickMs = 50;
		let carry = 0;
		const id = setInterval(() => {
			carry += (rate * tickMs) / 1000;
			const count = Math.floor(carry);
			carry -= count;
			if (count <= 0) return;
			const batch: DanmakuMessage[] = [];
			for (let i = 0; i < count; i++) {
				const seq = ++seqRef.current;
				const text = SAMPLE_TEXTS[seq % SAMPLE_TEXTS.length] ?? 'test';
				const isSc = seq % 25 === 0;
				batch.push(
					isSc
						? {
								id: `stress-sc-${Date.now()}-${seq}`,
								kind: 'paid_message',
								role: 'normal',
								authorId: `UC_${seq % 50}`,
								authorName: `User${seq % 50}`,
								runs: [{ kind: 'text', text: `${text} #${seq}` }],
								plainText: `${text} #${seq}`,
								badgeText: '¥100',
								headerBg: '#1565c0',
								bodyBg: '#1e88e5',
							}
						: {
								id: `stress-txt-${Date.now()}-${seq}`,
								kind: 'text',
								role: seq % 7 === 0 ? 'member' : 'normal',
								authorId: `UC_${seq % 100}`,
								authorName: `User${seq % 100}`,
								runs: [{ kind: 'text', text: `${text} ${seq % 99}` }],
								plainText: `${text} ${seq % 99}`,
							},
				);
			}
			onInjectStress(batch);
		}, tickMs);
		return () => clearInterval(id);
	}, [rate, onInjectStress]);

	return (
		<div class="hud">
			<div class="hud-bar" onClick={() => setCollapsed((c) => !c)}>
				<span class="hud-title">DEV Bench</span>
				<span>{fps.toFixed(0)} FPS</span>
			</div>
			{!collapsed && (
				<div class="hud-body">
					<div class="hud-row">
						<span class="hud-k">Stress:</span>
						{RATES.map((r) => (
							<button
								key={r}
								type="button"
								class={`hud-btn ${rate === r ? 'active' : ''}`}
								onClick={() => setRate(r)}
							>
								{r === 0 ? 'Off' : `${r}/s`}
							</button>
						))}
					</div>
					<div class="hud-grid">
						<span class="hud-k">Active</span>
						<span class="hud-v">{active}</span>
						<span class="hud-k">Add avg</span>
						<span class="hud-v">{avgAddMs.toFixed(2)} ms</span>
					</div>
				</div>
			)}
		</div>
	);
}
