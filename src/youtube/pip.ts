interface DocumentPictureInPictureApi {
	window: Window | null;
	requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
}

function getDocPip(): DocumentPictureInPictureApi | undefined {
	return (window as unknown as { documentPictureInPicture?: DocumentPictureInPictureApi })
		.documentPictureInPicture;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
	if (!target || typeof (target as Element).closest !== 'function') return false;
	return Boolean(
		(target as Element).closest(
			'#yt-cd-ui-host, #yt-cd-modal-host, #yt-cd-pip-fit, .ytp-chrome-bottom, .ytp-chrome-top, .ytp-popup, button, a, input, select, textarea, [role="slider"]',
		),
	);
}

function getVideoAspectRatio(player: HTMLElement): number | null {
	const video = player.querySelector<HTMLVideoElement>('video');
	if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
	return video.videoWidth / video.videoHeight;
}

function isAspectMismatched(winW: number, winH: number, ratio: number): boolean {
	if (winW <= 0 || winH <= 0 || ratio <= 0) return false;
	const expectedH = winW / ratio;
	const expectedW = winH * ratio;
	return Math.abs(winH - expectedH) > 10 && Math.abs(winW - expectedW) > 10;
}

export class PipController {
	#placeholder: Comment | null = null;
	#player: HTMLElement | null = null;
	#pipWin: Window | null = null;
	#pipAbort: AbortController | null = null;
	#fitBtn: HTMLButtonElement | null = null;
	#active = false;
	#opening = false;
	#restoreRafId = 0;
	#restoreTimerId: ReturnType<typeof setTimeout> | null = null;
	#onResize?: () => void;

	get isSupported(): boolean {
		return Boolean(getDocPip());
	}

	get window(): Window | null {
		if (!this.#active) return null;
		const win = this.#pipWin ?? getDocPip()?.window ?? null;
		return win && !win.closed ? win : null;
	}

	get isActive(): boolean {
		return Boolean(this.window);
	}

	setFitLabel(label: string): void {
		if (!this.#fitBtn) return;
		this.#fitBtn.title = label;
		const textSpan = this.#fitBtn.querySelector('span');
		if (textSpan) textSpan.textContent = label;
	}

	async toggle(
		player: HTMLElement,
		onResize?: () => void,
		onWindowOpen?: (pipWin: Window, signal: AbortSignal) => void,
		fitLabel = 'Fit to video',
	): Promise<void> {
		const docPip = getDocPip();
		if (!docPip) return;

		if (docPip.window) {
			docPip.window.close();
			return;
		}
		if (this.#opening) return;
		this.#cancelPendingRestoreNotifications();
		this.#opening = true;

		let pipWin: Window;
		try {
			const rect = player.getBoundingClientRect();
			const initRatio = getVideoAspectRatio(player) ?? 16 / 9;
			const initW = Math.max(480, Math.round(rect.width));
			const initH = Math.max(270, Math.round(initW / initRatio));
			pipWin = await docPip.requestWindow({
				width: initW,
				height: initH,
			});
		} finally {
			this.#opening = false;
		}

		this.#player = player;
		this.#pipWin = pipWin;
		this.#pipAbort = new AbortController();
		this.#active = true;
		this.#onResize = onResize;
		this.#placeholder = document.createComment('yt-live-danmaku-cc-pip');
		player.parentNode?.insertBefore(this.#placeholder, player);

		// Copy minimal reset styles into PiP window
		const style = pipWin.document.createElement('style');
		style.textContent = `
			html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
			#movie_player { width: 100% !important; height: 100% !important; position: relative !important; cursor: pointer; }
			.html5-video-container { width: 100% !important; height: 100% !important; }
			video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important; object-fit: contain; }
			#yt-cd-pip-fit {
				position: fixed;
				top: 10px;
				right: 10px;
				z-index: 2147483641;
				display: none;
				align-items: center;
				gap: 6px;
				padding: 6px 11px;
				border-radius: 6px;
				border: 1px solid rgba(255, 255, 255, 0.16);
				background: rgba(18, 18, 20, 0.92);
				color: #f4f4f6;
				font: 500 12px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
				cursor: pointer;
				opacity: 0;
				pointer-events: none;
				transition: opacity 150ms cubic-bezier(0.22, 1, 0.36, 1), background 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
			}
			body:hover #yt-cd-pip-fit,
			#yt-cd-pip-fit:focus-visible {
				opacity: 0.9;
				pointer-events: auto;
			}
			#yt-cd-pip-fit:hover {
				opacity: 1;
				background: #222227;
				border-color: rgba(255, 255, 255, 0.28);
			}
			#yt-cd-pip-fit:focus-visible {
				outline: 2px solid #d92626;
				outline-offset: 2px;
			}
			@media (prefers-reduced-motion: reduce) {
				#yt-cd-pip-fit { transition: none; }
			}
		`;
		pipWin.document.head.append(style);
		pipWin.document.body.append(player);

		const fitBtn = pipWin.document.createElement('button');
		fitBtn.id = 'yt-cd-pip-fit';
		fitBtn.type = 'button';
		fitBtn.title = fitLabel;
		fitBtn.innerHTML =
			'<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M5 15H3v4a2 2 0 0 0 2 2h4v-2H5v-4zm0-6h4V7H5a2 2 0 0 0-2 2v4h2V9zm14-2h-4v2h4v4h2V9a2 2 0 0 0-2-2zm0 12h-4v2h4a2 2 0 0 0 2-2v-4h-2v4z"/></svg><span></span>';
		const labelSpan = fitBtn.querySelector('span');
		if (labelSpan) labelSpan.textContent = fitLabel;
		this.#fitBtn = fitBtn;

		const syncFitButton = () => {
			const ratio = getVideoAspectRatio(player);
			const show =
				ratio !== null && isAspectMismatched(pipWin.innerWidth, pipWin.innerHeight, ratio);
			fitBtn.style.display = show ? 'inline-flex' : 'none';
		};

		const { signal } = this.#pipAbort;

		fitBtn.addEventListener(
			'click',
			(e) => {
				e.preventDefault();
				e.stopPropagation();
				const ratio = getVideoAspectRatio(player);
				if (!ratio) return;
				const innerW = pipWin.innerWidth;
				const innerH = pipWin.innerHeight;
				if (innerW <= 0 || innerH <= 0) return;
				const chromeW = Math.max(0, pipWin.outerWidth - innerW);
				const chromeH = Math.max(0, pipWin.outerHeight - innerH);
				const winRatio = innerW / innerH;
				let targetInnerW = innerW;
				let targetInnerH = innerH;
				if (winRatio < ratio) {
					targetInnerH = Math.round(innerW / ratio);
				} else {
					targetInnerW = Math.round(innerH * ratio);
					if (targetInnerW < 320) {
						targetInnerW = innerW;
						targetInnerH = Math.round(innerW / ratio);
					}
				}
				pipWin.resizeTo(targetInnerW + chromeW, targetInnerH + chromeH);
				syncFitButton();
			},
			{ signal },
		);
		pipWin.document.body.append(fitBtn);

		const videoEl = player.querySelector<HTMLVideoElement>('video');
		videoEl?.addEventListener('resize', syncFitButton, { signal });

		// YouTube's player binds its mouseup/pointerup listener on the main window, so a
		// mousedown inside the Document PiP window never sees mouseup and triggers YouTube's
		// "hold for 2x speed" gesture instead of pausing. Intercept left-clicks on the video
		// surface in capture phase and toggle play/pause directly.
		const blockHold2x = (e: MouseEvent | PointerEvent) => {
			if (e.button !== 0 || isInteractiveTarget(e.target)) return;
			e.stopPropagation();
			e.stopImmediatePropagation();
		};
		pipWin.document.addEventListener('pointerdown', blockHold2x, { capture: true, signal });
		pipWin.document.addEventListener('mousedown', blockHold2x, { capture: true, signal });
		pipWin.document.addEventListener(
			'click',
			(e) => {
				if (e.button !== 0 || isInteractiveTarget(e.target)) return;
				e.preventDefault();
				e.stopPropagation();
				e.stopImmediatePropagation();
				const video = player.querySelector<HTMLVideoElement>('video');
				if (!video) return;
				if (video.paused) {
					void video.play();
				} else {
					video.pause();
				}
			},
			{ capture: true, signal },
		);
		pipWin.document.addEventListener(
			'keydown',
			(e) => {
				if (isInteractiveTarget(e.target)) return;
				const video = player.querySelector<HTMLVideoElement>('video');
				if (!video) return;
				if (e.code === 'Space' || e.key.toLowerCase() === 'k') {
					e.preventDefault();
					if (video.paused) void video.play();
					else video.pause();
				} else if (e.key === 'ArrowLeft') {
					e.preventDefault();
					video.currentTime = Math.max(0, video.currentTime - 5);
				} else if (e.key === 'ArrowRight') {
					e.preventDefault();
					video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
				}
			},
			{ signal },
		);

		pipWin.addEventListener(
			'resize',
			() => {
				syncFitButton();
				this.#onResize?.();
			},
			{ signal },
		);
		pipWin.document.addEventListener(
			'visibilitychange',
			() => {
				if (pipWin.document.visibilityState === 'visible') {
					syncFitButton();
					this.#onResize?.();
				}
			},
			{ signal },
		);
		pipWin.addEventListener('pagehide', () => this.#restore(), { once: true });
		onWindowOpen?.(pipWin, signal);
		syncFitButton();
		this.#onResize?.();
	}

	#cancelPendingRestoreNotifications(): void {
		if (this.#restoreRafId) {
			cancelAnimationFrame(this.#restoreRafId);
			this.#restoreRafId = 0;
		}
		if (this.#restoreTimerId !== null) {
			clearTimeout(this.#restoreTimerId);
			this.#restoreTimerId = null;
		}
	}

	#restore(): void {
		this.#cancelPendingRestoreNotifications();
		const onResize = this.#onResize;
		this.#onResize = undefined;
		this.#active = false;
		this.#pipWin = null;
		this.#fitBtn = null;
		this.#pipAbort?.abort();
		this.#pipAbort = null;
		if (this.#player && this.#placeholder?.parentNode) {
			this.#placeholder.parentNode.insertBefore(this.#player, this.#placeholder);
			this.#placeholder.remove();
		}
		this.#placeholder = null;
		this.#player = null;

		const notifyLayout = () => {
			window.dispatchEvent(new Event('resize'));
			onResize?.();
		};
		notifyLayout();
		this.#restoreRafId = requestAnimationFrame(() => {
			this.#restoreRafId = 0;
			notifyLayout();
		});
		this.#restoreTimerId = setTimeout(() => {
			this.#restoreTimerId = null;
			notifyLayout();
		}, 120);
	}
}
