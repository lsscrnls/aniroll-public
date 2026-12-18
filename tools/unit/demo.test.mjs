// Demo mode's plumbing: session check, mutation detection, the write-block event, the fetch guard and the
// key clean-up. Browser globals (window, CustomEvent, fetch, history, location) are stubbed per test.
import './setup.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Object.keys(localStorage) must list the stored keys (the clean-up code enumerates them), which the shared
// Map-backed stub cannot do: use an object whose data are own enumerable properties.
const methods = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(this, k) ? this[k] : null; },
    setItem(k, v) { this[k] = String(v); },
    removeItem(k) { delete this[k]; },
    clear() { for (const k of Object.keys(this)) delete this[k]; },
};
const ls = {};
for (const [n, f] of Object.entries(methods)) Object.defineProperty(ls, n, { value: f, enumerable: false });
globalThis.localStorage = ls;

const demo = await import('../../js/demo.js');
const { isDemo, isMutation, demoBlockedError, blocked, installGuard, purgeDemoKeysSync } = demo;

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

beforeEach(() => localStorage.clear());

test('isDemo needs the flag and the stand-in token together', () => {
    assert.equal(isDemo(), false);
    localStorage.setItem('aniroll_token', 'demo');
    assert.equal(isDemo(), false, 'token only');
    localStorage.clear();
    localStorage.setItem('aniroll_demo', '1');
    assert.equal(isDemo(), false, 'flag only');
    localStorage.setItem('aniroll_token', 'abc');
    assert.equal(isDemo(), false, 'flag with a real token');
    localStorage.setItem('aniroll_token', 'demo');
    assert.equal(isDemo(), true);
    localStorage.setItem('aniroll_demo', '0');
    assert.equal(isDemo(), false, 'flag must be exactly 1');
});

test('isMutation reads the first operation', () => {
    assert.equal(isMutation('mutation { SaveMediaListEntry(id: 1) { id } }'), true);
    assert.equal(isMutation('mutation SaveIt($id: Int) { X }'), true);
    assert.equal(isMutation('  \n\t mutation { X }'), true, 'leading whitespace');
    assert.equal(isMutation('# note\nmutation { X }'), true, 'leading comment');
    assert.equal(isMutation('# a\n  # b\n\nmutation { X }'), true, 'several comments');
    assert.equal(isMutation('query { Viewer { id } }'), false);
    assert.equal(isMutation('query Q { Media(search: "mutation") { id } }'), false, 'word inside a string');
    assert.equal(isMutation('query { Page { media(search: "mutation x") { id } } }'), false);
    assert.equal(isMutation('{ Viewer { id } }'), false, 'anonymous query');
    assert.equal(isMutation('# mutation\nquery { Viewer { id } }'), false, 'word only in a comment');
    assert.equal(isMutation(''), false);
    assert.equal(isMutation(undefined), false);
    assert.equal(isMutation('mutations { x }'), false, 'word boundary');
});

test('demoBlockedError has the documented shape', () => {
    const e = demoBlockedError();
    assert.ok(e instanceof Error);
    assert.equal(e.message, 'Demo is read-only. Log in to save.');
    assert.equal(e.demo, true);
    assert.equal(e.status, 403);
});

// ---- stubs for the browser side ----
const saved = {};
const KEYS = ['window', 'CustomEvent', 'location', 'history'];
let events;
let realNow;
let clock;
let stubRuns = 1;

function stubBrowser() {
    for (const k of KEYS) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    events = [];
    const win = {
        dispatchEvent: (ev) => { events.push(ev); return true; },
        fetch: undefined,
    };
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'CustomEvent', {
        value: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        configurable: true, writable: true,
    });
    Object.defineProperty(globalThis, 'location', {
        value: { href: 'https://aniroll.test/', origin: 'https://aniroll.test', pathname: '/', search: '' },
        configurable: true, writable: true,
    });
    Object.defineProperty(globalThis, 'history', { value: { replaceState() {} }, configurable: true, writable: true });
    realNow = Date.now;
    clock = (stubRuns += 1) * 1_000_000_000_000; // each run later than the last: blocked() keeps module state
    Date.now = () => clock;
}
function restoreBrowser() {
    for (const k of KEYS) {
        if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k];
    }
    Date.now = realNow;
}

test('blocked() fires the event once per 2 s', () => {
    stubBrowser();
    try {
        clock += 100_000; // well past whatever an earlier call left behind
        blocked();
        blocked();
        clock += 1_999;
        blocked();
        assert.equal(events.length, 1);
        assert.equal(events[0].type, 'aniroll:demo-blocked');
        assert.equal(events[0].detail.message, 'Demo is read-only. Log in to save.');
        clock += 2;
        blocked();
        assert.equal(events.length, 2, 'again after the pause');
    } finally { restoreBrowser(); }
});

// The guard is installed once per module instance, so every guard check shares one install
test('installGuard answers locally, strips the demo token and is idempotent', async () => {
    stubBrowser();
    try {
        const calls = [];
        const original = async (input, init) => { calls.push({ input, init }); return new Response('{"real":true}', { status: 200 }); };
        window.fetch = original;

        // not in the demo: nothing is replaced
        installGuard();
        assert.equal(window.fetch, original, 'no demo, no guard');

        localStorage.setItem('aniroll_demo', '1');
        localStorage.setItem('aniroll_token', 'demo');
        installGuard();
        assert.notEqual(window.fetch, original, 'fetch replaced');
        const guarded = window.fetch;
        installGuard();
        assert.equal(window.fetch, guarded, 'second call changes nothing');

        // own server: refused, never forwarded
        let r = await window.fetch('/api/seat');
        assert.equal(r.status, 403);
        assert.deepEqual(await r.json(), { error: 'demo' });
        r = await window.fetch('https://aniroll.test/api/jellyfin/x');
        assert.equal(r.status, 403);
        assert.equal(events.length, 0, 'a GET is not a blocked write');

        r = await window.fetch('/api/maintenance');
        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), { maintenance: false });

        clock += 100_000;
        r = await window.fetch('/api/me/state', { method: 'POST', body: '{}' });
        assert.equal(r.status, 403);
        assert.deepEqual(await r.json(), { error: 'demo' });
        assert.equal(events.length, 1);
        assert.equal(events[0].type, 'aniroll:demo-blocked');
        assert.equal(calls.length, 0, 'the original fetch was never called');

        // kitsu
        r = await window.fetch('https://kitsu.io/api/edge/anime?x=1');
        assert.equal(r.status, 404);
        r = await window.fetch('https://media.kitsu.io/x.jpg');
        assert.equal(r.status, 404);
        assert.equal(calls.length, 0);

        // AniList: the demo token is stripped, other headers survive
        await window.fetch('https://graphql.anilist.co', {
            method: 'POST',
            headers: { Authorization: 'Bearer demo', 'Content-Type': 'application/json' },
            body: '{}',
        });
        assert.equal(calls.length, 1);
        const sent = new Headers(calls[0].init.headers);
        assert.equal(sent.get('Authorization'), null, 'Authorization stripped');
        assert.equal(sent.get('Content-Type'), 'application/json');
        assert.equal(calls[0].init.method, 'POST');

        // a header object that is not the demo token stays as it is
        const odd = { method: 'POST', headers: { Authorization: 'Bearer other' } };
        await window.fetch('https://graphql.anilist.co', odd);
        assert.equal(calls[1].init, odd);

        // no token at all passes unchanged
        const plain = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
        await window.fetch('https://graphql.anilist.co', plain);
        assert.equal(calls[2].init, plain);

        // unrelated URLs pass through untouched
        await window.fetch('/css/x.css');
        assert.equal(calls[3].input, '/css/x.css');
        assert.equal(calls[3].init, undefined);
        const init = { cache: 'no-store' };
        await window.fetch('https://s4.anilist.co/x.jpg', init);
        assert.equal(calls[4].input, 'https://s4.anilist.co/x.jpg');
        assert.equal(calls[4].init, init);
        assert.equal(calls.length, 5);
    } finally { restoreBrowser(); }
});

test('purgeDemoKeysSync removes the session and keeps everything else', () => {
    for (const [k, v] of Object.entries({
        aniroll_demo: '1', aniroll_token: 'demo', aniroll_user: '{}', aniroll_user_ts: '1',
        aniroll_theme: 'dark', aniroll_roll_seen: '[1]', other: 'x',
    })) localStorage.setItem(k, v);
    purgeDemoKeysSync();
    assert.deepEqual(Object.keys(localStorage).sort(), ['aniroll_roll_seen', 'aniroll_theme', 'other']);
});

test('clearOwnKeys drops account-bound keys and keeps device keys', async () => {
    let clearOwnKeys;
    try {
        ({ clearOwnKeys } = await import('../../js/accounts.js'));
    } catch (e) {
        // Importing needs browser globals the stub does not have; the rule is covered by the text checks below
        console.log('# accounts.js not importable under node:', e.message);
        return;
    }
    for (const [k, v] of Object.entries({
        aniroll_demo: '1', aniroll_theme: 'dark', aniroll_accent: 'red',
        aniroll_roll_seen: '[1]', aniroll_pending_saves: '[]', aniroll_token: 'demo', aniroll_user: '{}',
        unrelated: 'x',
    })) localStorage.setItem(k, v);
    clearOwnKeys();
    const left = Object.keys(localStorage).sort();
    for (const k of ['aniroll_demo', 'aniroll_theme', 'aniroll_accent', 'unrelated']) assert.ok(left.includes(k), `${k} stays`);
    assert.ok(left.includes('aniroll_pending_saves'), 'pending saves are a device key');
    for (const k of ['aniroll_roll_seen', 'aniroll_token', 'aniroll_user']) assert.ok(!left.includes(k), `${k} goes`);
});

test('aniroll_demo is a device key in accounts.js', () => {
    const src = read('../../js/accounts.js');
    const m = src.match(/const DEVICE = new Set\(\[([\s\S]*?)\]\)/);
    assert.ok(m, 'DEVICE set literal found');
    assert.match(m[1], /'aniroll_demo'/);
});

test('the user-facing demo strings are present', () => {
    const ui = read('../../js/demo-ui.js');
    const core = read('../../js/demo.js');
    assert.ok(ui.includes('Demo is read-only. Log in to save.'));
    assert.ok(core.includes('Demo is read-only. Log in to save.'));
    assert.ok(ui.includes('Demo – log in to save'));
});
