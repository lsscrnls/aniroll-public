// deviceProfile is built from what the browser reports; fake browsers pin down the combinations
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capabilities, deviceProfile } from '../../js/player/profile.js';

// canPlay: types the <video> element accepts, mse: types MediaSource accepts (substring match)
function browser({ canPlay = [], mse = [], hasMse = true } = {}) {
    globalThis.document = { createElement: () => ({ canPlayType: (t) => (canPlay.some(p => t.includes(p)) ? 'probably' : '') }) };
    globalThis.window = hasMse ? { MediaSource: { isTypeSupported: (t) => mse.some(p => t.includes(p)) } } : {};
}

test('no media support at all: only h264 and aac are offered for the transcode', () => {
    browser({ hasMse: false });
    const p = deviceProfile(1000);
    assert.deepEqual(p.DirectPlayProfiles, [{ Type: 'Video', Container: 'mp4,m4v,mov', VideoCodec: '', AudioCodec: '' }]);
    const t = p.TranscodingProfiles[0];
    assert.equal(t.VideoCodec, 'h264');
    assert.equal(t.AudioCodec, 'aac');
    assert.equal(capabilities().mse, false);
});

test('bitrate goes to both limits unchanged', () => {
    browser();
    const p = deviceProfile(8_000_000);
    assert.equal(p.MaxStreamingBitrate, 8_000_000);
    assert.equal(p.MaxStaticBitrate, 8_000_000);
});

test('h264 stays first in HLS, hevc and av1 are only added when measured; vp9 never', () => {
    browser({ mse: ['avc1', 'hvc1', 'av01', 'vp09', 'mp4a.40.2'] });
    assert.equal(deviceProfile(1).TranscodingProfiles[0].VideoCodec, 'h264,hevc,av1');
    browser({ mse: ['avc1', 'vp09'] });
    assert.equal(deviceProfile(1).TranscodingProfiles[0].VideoCodec, 'h264');
});

test('direct play lists exactly the measured codecs; mse alone counts like canPlayType', () => {
    browser({ canPlay: ['video/mp4; codecs="avc1', 'audio/mp4; codecs="mp4a.40.2'], mse: ['ec-3'] });
    const d = deviceProfile(1).DirectPlayProfiles[0];
    assert.equal(d.VideoCodec, 'h264');
    assert.equal(d.AudioCodec, 'aac,eac3');
});

test('webm entry only with a webm video codec; mkv only when the combined type is accepted', () => {
    browser({ canPlay: ['video/mp4; codecs="avc1'] });
    assert.deepEqual(deviceProfile(1).DirectPlayProfiles.map(x => x.Container), ['mp4,m4v,mov']);
    browser({ canPlay: ['video/webm; codecs="vp09', 'audio/webm; codecs="opus', 'video/x-matroska'] });
    const dp = deviceProfile(1).DirectPlayProfiles;
    assert.deepEqual(dp.map(x => x.Container), ['mp4,m4v,mov', 'webm', 'mkv']);
    assert.equal(dp[1].VideoCodec, 'vp9');
    assert.equal(dp[1].AudioCodec, 'opus');
});

test('audio-only webm support does not add a webm profile', () => {
    browser({ canPlay: ['audio/webm; codecs="opus'] });
    assert.equal(deviceProfile(1).DirectPlayProfiles.length, 1);
});

test('HLS audio keeps only copyable codecs and falls back to aac when none is measured', () => {
    browser({ mse: ['mp4a.40.2', 'ac-3', 'flac', 'opus'] });
    assert.equal(deviceProfile(1).TranscodingProfiles[0].AudioCodec, 'aac,opus,flac,ac3');
    browser({ mse: ['avc1'] });
    assert.equal(deviceProfile(1).TranscodingProfiles[0].AudioCodec, 'aac');
});

test('10-bit h264 is excluded, and the condition is not required for other codecs', () => {
    browser({ mse: ['avc1'] });
    const [c, ...rest] = deviceProfile(1).CodecProfiles;
    assert.equal(rest.length, 0);
    assert.equal(c.Codec, 'h264');
    assert.deepEqual(c.Conditions, [{ Condition: 'LessThanEqual', Property: 'VideoBitDepth', Value: '8', IsRequired: false }]);
});

test('a throwing canPlayType or MediaSource counts as unsupported, not as a crash', () => {
    globalThis.document = { createElement: () => { throw new Error('no dom'); } };
    globalThis.window = { MediaSource: { isTypeSupported: () => { throw new Error('boom'); } } };
    assert.deepEqual(capabilities().video, []);
});

test('external text subtitles are offered, image subtitles from dvd are burned in', () => {
    browser();
    const by = Object.fromEntries(deviceProfile(1).SubtitleProfiles.map(s => [s.Format, s.Method]));
    assert.equal(by.ass, 'External');
    assert.equal(by.pgssub, 'External');
    assert.equal(by.dvdsub, 'Encode');
});
