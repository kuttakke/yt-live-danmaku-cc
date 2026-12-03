import { defineConfig } from 'wxt';

export default defineConfig({
	srcDir: 'src',
	vite: () => ({
		esbuild: {
			jsx: 'automatic',
			jsxImportSource: 'preact',
		},
	}),
	manifest: ({ browser }) => ({
		default_locale: 'en',
		name: '__MSG_extName__',
		description: '__MSG_extDescription__',
		permissions: ['storage'],
		host_permissions: ['https://www.youtube.com/*'],
		icons: {
			16: 'icon/icon-16.png',
			32: 'icon/icon-32.png',
			48: 'icon/icon-48.png',
			128: 'icon/icon-128.png',
		},
		...(browser === 'firefox'
			? {
					browser_specific_settings: {
						gecko: {
							id: 'yt-live-danmaku-cc@local',
							strict_min_version: '128.0',
							data_collection_permissions: {
								required: ['none'],
							},
						},
					},
				}
			: {
					minimum_chrome_version: '120',
				}),
	}),
});
