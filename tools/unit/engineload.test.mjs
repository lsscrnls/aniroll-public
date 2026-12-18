// A direct file that neither fires loadedmetadata nor error must fail with a message, not hang on "Loading..."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HtmlVideoEngine } from '../../js/player/engine.js';

test('direct-play load rejects after the timeout', async () => {
    const video = new EventTarget();
    const engine = new HtmlVideoEngine(video);
    engine.loadTimeout = 20;
    await assert.rejects(engine.load({ url: 'x', hls: false }), err => err.kind === 'network' && /did not answer/.test(err.message));
});

test('direct-play load resolves on loadedmetadata', async () => {
    const video = new EventTarget();
    const engine = new HtmlVideoEngine(video);
    engine.loadTimeout = 1000;
    const done = engine.load({ url: 'x', hls: false });
    video.dispatchEvent(new Event('loadedmetadata'));
    await done;
});

// A minimal hls.js stand-in: records handlers, fires them on demand
function fakeHls({ supported = true } = {}) {
    return class FakeHls {
        static Events = { MANIFEST_PARSED: 'parsed', ERROR: 'error' };
        static isSupported() { return supported; }
        constructor() { this.h = {}; this.stopped = false; FakeHls.last = this; }
        on(ev, fn) { this.h[ev] = fn; }
        loadSource() {}
        attachMedia() {}
        stopLoad() { this.stopped = true; }
        destroy() { this.gone = true; }
    };
}

test('stream load rejects after the timeout and stops loading', async () => {
    const Hls = fakeHls();
    const engine = new HtmlVideoEngine(new EventTarget());
    engine.hlsTimeout = 20;
    engine.loadHls = async () => ({ default: Hls });
    await assert.rejects(engine.load({ url: 'x', hls: true }), err => err.kind === 'network' && /did not answer/.test(err.message));
    assert.equal(Hls.last.stopped, true);
});

test('stream load resolves when the playlist arrives, no late timeout', async () => {
    const Hls = fakeHls();
    const engine = new HtmlVideoEngine(new EventTarget());
    engine.hlsTimeout = 20;
    engine.loadHls = async () => ({ default: Hls });
    const done = engine.load({ url: 'x', hls: true });
    await new Promise(r => setTimeout(r, 0));
    Hls.last.h.parsed();
    await done;
    await new Promise(r => setTimeout(r, 40));
    assert.equal(Hls.last.stopped, false);
});

test('destroying during a stream load cancels the timeout', async () => {
    const Hls = fakeHls();
    const video = new EventTarget();
    video.pause = () => {}; video.removeAttribute = () => {}; video.load = () => {};
    const engine = new HtmlVideoEngine(video);
    engine.hlsTimeout = 20;
    engine.loadHls = async () => ({ default: Hls });
    engine.load({ url: 'x', hls: true }).catch(() => {});
    await new Promise(r => setTimeout(r, 0));
    engine.destroy();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(Hls.last.stopped, false);
});
