import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';

export default defineContentScript({
	matches: ['https://www.youtube.com/live_chat*'],
	allFrames: true,
	runAt: 'document_idle',
	async main() {
		const reply = (await browser.runtime.sendMessage({ type: 'getNonce' })) as
			| { nonce?: string }
			| undefined;
		const nonce = reply?.nonce;
		if (!nonce) return;

		document.addEventListener('yt-action', (event) => {
			const detail = (event as CustomEvent<{ actionName?: string; args?: unknown[] }>).detail;
			if (detail?.actionName !== 'yt-live-chat-actions') return;
			const actions = detail.args?.[0];
			if (!Array.isArray(actions) || actions.length === 0) return;
			top?.document.dispatchEvent(new CustomEvent(`ytcd-action:${nonce}`, { detail: actions }));
		});
	},
});
