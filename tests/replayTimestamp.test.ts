import { describe, expect, it } from 'vitest';
import type { YtLiveChatAction } from '../src/types/youtube';
import {
	extractActionTimestampInfo,
	parseReplayTimestampTextSec,
	ReplayClockCalibrator,
} from '../src/youtube/replayTimestamp';

function makeAction(id: string, usec?: string, timestampText?: string): YtLiveChatAction {
	return {
		addChatItemAction: {
			item: {
				liveChatTextMessageRenderer: {
					id,
					timestampUsec: usec,
					timestampText: timestampText ? { simpleText: timestampText } : undefined,
					message: { simpleText: 'hi' },
				},
			},
		},
	};
}

describe('parseReplayTimestampTextSec', () => {
	it('parses MM:SS, H:MM:SS, and negative pre-stream offsets', () => {
		expect(parseReplayTimestampTextSec('0:00')).toBe(0);
		expect(parseReplayTimestampTextSec('29:55')).toBe(1795);
		expect(parseReplayTimestampTextSec('1:02:05')).toBe(3725);
		expect(parseReplayTimestampTextSec('-0:15')).toBe(-15);
		expect(parseReplayTimestampTextSec('-1:02:05')).toBe(-3725);
	});

	it('rejects live wall-clock or malformed timestamps', () => {
		expect(parseReplayTimestampTextSec('8:15 PM')).toBeNull();
		expect(parseReplayTimestampTextSec('')).toBeNull();
		expect(parseReplayTimestampTextSec('12:75')).toBeNull();
		expect(parseReplayTimestampTextSec('abc')).toBeNull();
	});
});

describe('ReplayClockCalibrator', () => {
	it('calibrates stream origin to sub-100ms accuracy across a batch', () => {
		const calibrator = new ReplayClockCalibrator();
		// Real stream samples (true origin ≈ 1797069682880 ms)
		const actions: YtLiveChatAction[] = [
			makeAction('m1', '1797071474983895', '29:52'), // 1792.104s
			makeAction('m2', '1797071478845225', '29:55'), // 1795.965s
			makeAction('m3', '1797071479713762', '29:56'), // 1796.834s
			makeAction('m4', '1797071486880885', '30:04'), // 1804.001s
		];
		calibrator.observeBatch(actions);

		const origin = calibrator.originMs;
		expect(origin).not.toBeNull();
		expect(Math.abs((origin ?? 0) - 1797069682880)).toBeLessThan(60);

		// Also resolves an action that lacks timestampText via calibrated timestampUsec
		const noText = makeAction('m5', '1797071487408647');
		const resolved = calibrator.resolveOffsetMs(noText);
		expect(resolved).not.toBeNull();
		expect(Math.abs((resolved ?? 0) - 1804529)).toBeLessThan(60);
	});

	it('re-anchors automatically after a VOD trim discontinuity', () => {
		const calibrator = new ReplayClockCalibrator();
		const baseOrigin = 1_700_000_000_000;
		calibrator.observe(baseOrigin + 10_200, 10);
		calibrator.observe(baseOrigin + 10_900, 10);
		expect(Math.abs((calibrator.originMs ?? 0) - baseOrigin)).toBeLessThan(200);

		// Simulate a 60s trimmed section where videoOffset shifts by -60s relative to wall clock
		const shiftedOrigin = baseOrigin + 60_000;
		calibrator.observe(shiftedOrigin + 100_400, 100);
		const actionAfterCut = makeAction('cut', String((shiftedOrigin + 105_250) * 1000), '1:45');
		const resolved = calibrator.resolveOffsetMs(actionAfterCut);
		expect(resolved).not.toBeNull();
		expect(Math.abs((resolved ?? 0) - 105_250)).toBeLessThan(600);
	});

	it('extracts timestamps from non-text renderers and ignores negative offsets for calibration', () => {
		const paidAction: YtLiveChatAction = {
			addChatItemAction: {
				item: {
					liveChatPaidMessageRenderer: {
						id: 'sc1',
						timestampUsec: '1700000012500000',
						timestampText: { simpleText: '-0:05' },
					},
				},
			},
		};
		const info = extractActionTimestampInfo(paidAction);
		expect(info.timestampUsecMs).toBe(1_700_000_012_500);
		expect(info.timestampTextSec).toBe(-5);

		const calibrator = new ReplayClockCalibrator();
		calibrator.observeBatch([paidAction]);
		expect(calibrator.originMs).toBeNull();
		expect(calibrator.resolveOffsetMs(paidAction)).toBe(-4500);
	});
});
