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
			'#yt-cd-ui-host, #yt-cd-modal-host, .ytp-chrome-bottom, .ytp-chrome-top, .ytp-popup, button, a, input, select, textarea, [role="slider"]',
		),
	);
}

export class PipController {
	#placeholder: Comment | null = null;
	#player: HTMLElement | null = null;
	#onResize?: () => void;

	get isSupported(): boolean {
		return Boolean(getDocPip());
	}

	get isActive(): boolean {
		return Boolean(getDocPip()?.window);
	}

	async toggle(
		player: HTMLElement,
		onResize?: () => void,
		onWindowOpen?: (pipWin: Window) => void,
	): Promise<void> {
		const docPip = getDocPip();
		if (!docPip) return;

		if (docPip.window) {
			docPip.window.close();
			return;
		}

		const rect = player.getBoundingClientRect();
		const pipWin = await docPip.requestWindow({
			width: Math.max(480, Math.round(rect.width)),
			height: Math.max(270, Math.round(rect.height)),
		});

		this.#player = player;
		this.#onResize = onResize;
		this.#placeholder = document.createComment('yt-live-danmaku-cc-pip');
		player.parentNode?.insertBefore(this.#placeholder, player);

		// Copy minimal reset styles into PiP window
		const style = pipWin.document.createElement('style');
		style.textContent = `
			html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
			#movie_player { width: 100% !important; height: 100% !important; position: relative !important; cursor: pointer; }
			video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important; object-fit: contain; }
		`;
		pipWin.document.head.append(style);
		pipWin.document.body.append(player);

		// YouTube's player binds its mouseup/pointerup listener on the main window, so a
		// mousedown inside the Document PiP window never sees mouseup and triggers YouTube's
		// "hold for 2x speed" gesture instead of pausing. Intercept left-clicks on the video
		// surface in capture phase and toggle play/pause directly.
		const blockHold2x = (e: MouseEvent | PointerEvent) => {
			if (e.button !== 0 || isInteractiveTarget(e.target)) return;
			e.stopPropagation();
			e.stopImmediatePropagation();
		};
		pipWin.document.addEventListener('pointerdown', blockHold2x, { capture: true });
		pipWin.document.addEventListener('mousedown', blockHold2x, { capture: true });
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
			{ capture: true },
		);
		pipWin.document.addEventListener('keydown', (e) => {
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
		});

		pipWin.addEventListener('resize', () => this.#onResize?.());
		pipWin.addEventListener('pagehide', () => this.#restore(), { once: true });
		onWindowOpen?.(pipWin);
		this.#onResize?.();
	}

	#restore(): void {
		const onResize = this.#onResize;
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
		requestAnimationFrame(() => notifyLayout());
		setTimeout(() => notifyLayout(), 120);
	}
}
