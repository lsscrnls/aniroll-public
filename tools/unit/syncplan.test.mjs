// Watch Party playback in step: what a guest's player does about the host's state (js/player/syncplan.js)
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, expectedPosition, clockOffset, hostStateOf, nudgeRate, nextSeekGap, syncLabel,
    MAX_NUDGE, SEEK_GAP_MS, SEEK_GAP_MAX_MS, HOST_SILENT_MS } from '../../js/player/syncplan.js';

const T = 1_000_000; // server clock, ms
const host = (o = {}) => ({ state: 'playing', pos: 100, rate: 1, at: T, episode: 3, ...o });
const local = (o = {}) => ({ time: 100, paused: false, rate: 1, buffering: false, ended: false, duration: 1440, episode: 3, ready: true, ...o });
const run = (o = {}) => decide({ host: host(o.host), serverNow: T, local: local(o.local), follow: true, held: false, now: 50_000, ...o.extra });

test('the host\'s position moves on while playing, stands while paused or buffering', () => {
    assert.equal(expectedPosition(host(), T + 2500), 102.5);
    assert.equal(expectedPosition(host({ rate: 1.5 }), T + 2000), 103);
    assert.equal(expectedPosition(host({ state: 'paused' }), T + 60000), 100);
    assert.equal(expectedPosition(host({ state: 'stalled' }), T + 60000), 100);
    // A message stamped a little ahead of this clock never runs backwards
    assert.equal(expectedPosition(host(), T - 500), 100);
});

test('clock offset: the sample with the shortest round trip wins, broken ones are skipped', () => {
    assert.equal(clockOffset([]), 0);
    assert.equal(clockOffset([
        { sent: 0, received: 400, server: 5300 },  // rtt 400: 5100
        { sent: 1000, received: 1040, server: 6020 }, // rtt 40: 5000
        { sent: 2000, received: 1990, server: 9999 }, // clock went back: skipped
    ]), 5000);
});

test('the host\'s own player in one word', () => {
    assert.equal(hostStateOf({ paused: false, ended: false, buffering: false }), 'playing');
    assert.equal(hostStateOf({ paused: true, ended: false, buffering: true }), 'paused');
    assert.equal(hostStateOf({ paused: false, ended: true, buffering: false }), 'paused');
    assert.equal(hostStateOf({ paused: false, ended: false, buffering: true }), 'stalled');
});

test('in step: nothing to do', () => {
    assert.deepEqual(run({ local: { time: 100.1 } }), { status: 'sync', nudging: false });
});

test('a small gap is closed by playing a little faster or slower, capped', () => {
    const behind = run({ local: { time: 99 } });
    assert.equal(behind.status, 'catchup');
    assert.equal(behind.rate, 1.08);
    assert.equal(behind.nudging, true);
    assert.equal(behind.seekTo, undefined);
    assert.equal(run({ local: { time: 100.5 } }).rate, 0.95);
    assert.equal(nudgeRate(2, 1), 1 + MAX_NUDGE);
    assert.equal(nudgeRate(-2, 1), 1 - MAX_NUDGE);
    assert.equal(nudgeRate(0.5, 2), 2.1);
    // Already at that rate: no change asked for
    assert.equal(run({ local: { time: 99, rate: 1.08 } }).rate, undefined);
});

test('hysteresis: a nudge starts above 0.35 s, a running one goes on down to 0.12 s', () => {
    assert.equal(run({ local: { time: 99.8 } }).status, 'sync');
    const going = run({ local: { time: 99.8, rate: 1.03 }, extra: { nudging: true } });
    assert.equal(going.status, 'catchup');
    assert.equal(going.nudging, true);
    const done = run({ local: { time: 99.95, rate: 1.03 }, extra: { nudging: true } });
    assert.equal(done.status, 'sync');
    assert.equal(done.rate, 1); // back to the host's speed
});

test('a large gap is a jump ahead of the host by the time a jump takes, then a pause before the next', () => {
    const step = run({ local: { time: 80 }, extra: { seekLead: 0.4 } });
    assert.equal(step.status, 'catchup');
    assert.equal(step.seekTo, 100.4);
    // Too far ahead: back to the host
    assert.equal(run({ local: { time: 130 } }).seekTo, 100);
    // The lead is capped at two seconds
    assert.equal(run({ local: { time: 80 }, extra: { seekLead: 9 } }).seekTo, 102);
    // Jumped a moment ago: wait
    const soon = run({ local: { time: 80 }, extra: { now: 50_000, lastSeekAt: 49_000 } });
    assert.equal(soon.seekTo, undefined);
    assert.equal(soon.status, 'catchup');
    // Never beyond the end of the guest's file
    assert.equal(run({ host: { pos: 1500 }, local: { time: 1000 } }).seekTo, 1440);
});

test('seeks that do not converge wait longer, up to a cap; one that does resets', () => {
    assert.equal(nextSeekGap(0, false), SEEK_GAP_MS);
    assert.equal(nextSeekGap(SEEK_GAP_MS, false), SEEK_GAP_MS * 2);
    assert.equal(nextSeekGap(SEEK_GAP_MAX_MS, false), SEEK_GAP_MAX_MS);
    assert.equal(nextSeekGap(12000, true), SEEK_GAP_MS);
    const waiting = run({ local: { time: 80 }, extra: { now: 50_000, lastSeekAt: 40_000, seekGap: 12000 } });
    assert.equal(waiting.seekTo, undefined);
});

test('host paused: the guest pauses at the host\'s spot', () => {
    const step = run({ host: { state: 'paused' }, local: { time: 103 } });
    assert.deepEqual(step, { status: 'hostpaused', nudging: false, pause: true, seekTo: 100 });
    // Already paused, close enough: nothing
    assert.deepEqual(run({ host: { state: 'paused' }, local: { time: 100.3, paused: true } }), { status: 'hostpaused', nudging: false });
    // Host left the player: same as paused
    assert.equal(run({ host: { state: 'stopped' } }).status, 'hostpaused');
});

test('host buffering pauses the guests; a guest\'s own buffering holds up only that guest', () => {
    const stall = run({ host: { state: 'stalled' }, local: { time: 100.2 } });
    assert.equal(stall.status, 'hoststall');
    assert.equal(stall.pause, true);
    const own = run({ local: { time: 90, buffering: true } });
    assert.deepEqual(own, { status: 'catchup', nudging: false });
});

test('the host plays: a paused guest (not by choice) plays along', () => {
    const step = run({ local: { paused: true } });
    assert.equal(step.play, true);
    assert.equal(step.status, 'sync');
});

test('a guest who paused on their own is left alone until Sync', () => {
    assert.deepEqual(run({ local: { paused: true, time: 50 }, extra: { held: true } }), { status: 'held', nudging: false });
});

test('follow off: nothing is done, a running nudge is undone', () => {
    const o = { local: { time: 50, rate: 1.08 }, extra: { follow: false, nudging: true } };
    assert.deepEqual(run(o), { status: 'off', rate: 1, nudging: false });
    assert.deepEqual(run({ local: { time: 50, rate: 1.5 }, extra: { follow: false } }), { status: 'off', nudging: false });
});

test('no host state yet: waiting; a playing host silent for two minutes: away', () => {
    assert.deepEqual(decide({ host: null, serverNow: T, local: local(), follow: true, held: false, now: 0 }), { status: 'waiting', nudging: false });
    assert.equal(decide({ host: host(), serverNow: T + HOST_SILENT_MS + 1, local: local(), follow: true, held: false, now: 0 }).status, 'lost');
    // A paused host may stay paused as long as it likes
    assert.equal(decide({ host: host({ state: 'paused' }), serverNow: T + HOST_SILENT_MS * 3, local: local({ paused: true }), follow: true, held: false, now: 0 }).status, 'hostpaused');
});

test('late joiner: the first state puts the guest at the host\'s spot', () => {
    const step = decide({ host: host({ pos: 600, at: T - 30_000 }), serverNow: T, local: local({ time: 0, paused: true }), follow: true, held: false, now: 99_999, seekLead: 0.5 });
    assert.equal(step.seekTo, 630.5);
    assert.equal(step.play, true);
});

test('not ready yet (loading, the resume question): wait, nothing touched', () => {
    assert.deepEqual(run({ local: { ready: false, time: 0 } }), { status: 'catchup', nudging: false });
    assert.deepEqual(run({ local: { time: 0 }, extra: { busy: true } }), { status: 'catchup', nudging: false });
});

test('hidden tab: play and pause follow, no jumps or nudges', () => {
    const step = run({ local: { time: 50, paused: true }, extra: { hidden: true } });
    assert.equal(step.play, true);
    assert.equal(step.seekTo, undefined);
    assert.equal(step.rate, undefined);
    assert.equal(run({ host: { state: 'paused' }, local: { time: 50 }, extra: { hidden: true } }).seekTo, undefined);
});

test('episode change: the guest is told; moved on only at the end of the episode before', () => {
    const told = run({ host: { episode: 4 }, local: { time: 300 } });
    assert.deepEqual(told, { status: 'episode', episode: 4, go: false, nudging: false });
    assert.equal(run({ host: { episode: 4 }, local: { time: 1400 } }).go, true);
    assert.equal(run({ host: { episode: 4 }, local: { ended: true } }).go, true);
    // Two ahead, behind, gone off on their own, or the host left: only told
    assert.equal(run({ host: { episode: 5 }, local: { time: 1400 } }).go, false);
    assert.equal(run({ host: { episode: 2 }, local: { time: 1400 } }).go, false);
    assert.equal(run({ host: { episode: 4 }, local: { time: 1400 }, extra: { held: true } }).go, false);
    assert.equal(run({ host: { episode: 4, state: 'stopped' }, local: { time: 1400 } }).go, false);
});

test('the host\'s speed is the guests\' speed', () => {
    assert.equal(run({ host: { rate: 1.5 } }).rate, 1.5);
    assert.equal(run({ host: { rate: 1.5 }, local: { time: 99 } }).rate, 1.62);
});

test('labels for the pill', () => {
    assert.equal(syncLabel({ status: 'sync' }), 'In sync');
    assert.equal(syncLabel({ status: 'catchup' }), 'Catching up');
    assert.equal(syncLabel({ status: 'hostpaused' }), 'Host paused');
    assert.equal(syncLabel({ status: 'episode', episode: 4 }), 'Host is on episode 4');
    assert.equal(syncLabel({ status: 'hosting' }), 'Hosting: guests follow you');
});
