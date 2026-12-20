/**
 * Shared cinema-dark design tokens and Shadow DOM host defaults.
 * Zero backdrop-filter usage (preserves DirectComposition hardware video overlays on Windows).
 */
export const UI_THEME_TOKENS = `
:host {
	all: initial;
	color-scheme: dark;
	--ytcd-font-sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
	--ytcd-font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

	/* Strict 3-step body type scale (+ exempt brand wordmark) */
	--ytcd-text-sm: 12px;
	--ytcd-text-body: 13px;
	--ytcd-text-heading: 15px;
	--ytcd-text-brand: 16px;

	/* Cinema charcoal palette aligned with YouTube player chrome */
	--ytcd-bg-backdrop: rgba(0, 0, 0, 0.66);
	--ytcd-bg-panel: #121214;
	--ytcd-bg-elevated: #1a1a1e;
	--ytcd-bg-control: #222227;
	--ytcd-bg-control-hover: #2c2c33;
	--ytcd-bg-stage: #0b0b0d;

	--ytcd-border-subtle: rgba(255, 255, 255, 0.08);
	--ytcd-border-strong: rgba(255, 255, 255, 0.16);
	--ytcd-border-hover: rgba(255, 255, 255, 0.28);

	/* Text contrast >= WCAG AA 4.5:1 across all surfaces */
	--ytcd-text-primary: #f4f4f6;
	--ytcd-text-secondary: #c8c8d0;
	--ytcd-text-muted: #9494a0;

	/* Broadcast crimson accent (#ffffff on #d92626 = 5.05:1 WCAG AA) */
	--ytcd-accent: #d92626;
	--ytcd-accent-hover: #e53535;
	--ytcd-accent-soft: rgba(217, 38, 38, 0.16);
	--ytcd-accent-border: rgba(217, 38, 38, 0.48);
	--ytcd-accent-text: #ff8f8f;

	/* Semantic status tones */
	--ytcd-ok: #34d399;
	--ytcd-warn: #f59e0b;
	--ytcd-err: #f87171;
	--ytcd-info: #60a5fa;

	/* Unified 3-step border radius */
	--ytcd-radius-sm: 6px;
	--ytcd-radius-md: 10px;
	--ytcd-radius-lg: 14px;

	/* Calibrated ease-out motion */
	--ytcd-ease: cubic-bezier(0.22, 1, 0.36, 1);
	--ytcd-dur-fast: 150ms;
	--ytcd-dur-med: 200ms;

	font-family: var(--ytcd-font-sans);
	font-size: var(--ytcd-text-body);
	line-height: 1.45;
	color: var(--ytcd-text-primary);
	-webkit-font-smoothing: antialiased;
}
*, *::before, *::after {
	box-sizing: border-box;
}
@keyframes ytcd-modal-in {
	from {
		opacity: 0;
		transform: translateY(6px) scale(0.985);
	}
	to {
		opacity: 1;
		transform: translateY(0) scale(1);
	}
}
@keyframes ytcd-pop-in {
	from {
		opacity: 0;
		transform: translateY(-4px) scale(0.98);
	}
	to {
		opacity: 1;
		transform: translateY(0) scale(1);
	}
}
@media (prefers-reduced-motion: reduce) {
	*, *::before, *::after {
		animation-duration: 0.01ms !important;
		animation-iteration-count: 1 !important;
		transition-duration: 0.01ms !important;
	}
}
`;
