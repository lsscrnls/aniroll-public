// Roll candidates: time budget, mood preset, recently rolled
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitsBudget, rollCandidates, pushRecent, parseRecent, RECENT_MAX } from '../../js/rollpick.js';

const e = (id, media = {}) => ({ media: { id, format: 'TV', episodes: 12, duration: 24, genres: [], ...media } });

test('fitsBudget: one sitting against the minutes, 10 % grace, unknown passes', () => {
    assert.ok(fitsBudget({ duration: 24 }, 25));
    assert.ok(fitsBudget({ duration: 27 }, 25));
    assert.ok(!fitsBudget({ duration: 45 }, 25));
    assert.ok(fitsBudget({ duration: 45 }, 50));
    assert.ok(!fitsBudget({ format: 'MOVIE', duration: 120 }, 100));
    assert.ok(fitsBudget({ duration: null }, 25));
    assert.ok(fitsBudget({ duration: 200 }, 0));
});

test('rollCandidates: budget filters', () => {
    const list = [e(1), e(2, { duration: 45 }), e(3, { format: 'MOVIE', duration: 95 })];
    assert.deepEqual(rollCandidates(list, { budget: 25 }).map((x) => x.media.id), [1]);
    assert.deepEqual(rollCandidates(list, { budget: 50 }).map((x) => x.media.id), [1, 2]);
    assert.deepEqual(rollCandidates(list, { budget: 100 }).map((x) => x.media.id), [1, 2, 3]);
});

test('rollCandidates: moods from genres, format and episode count', () => {
    const list = [
        e(1, { genres: ['Comedy'] }),
        e(2, { genres: ['Comedy', 'Horror'] }),
        e(3, { genres: ['Action'], episodes: 50 }),
        e(4, { format: 'MOVIE', episodes: 1, genres: ['Drama'] }),
    ];
    const ids = (mood) => rollCandidates(list, { mood }).map((x) => x.media.id);
    assert.deepEqual(ids('light'), [1]);
    assert.deepEqual(ids('intense'), [2]);
    assert.deepEqual(ids('epic'), [3]);
    assert.deepEqual(ids('binge'), [3]);
    assert.deepEqual(ids('short'), [1, 2, 4]);
    assert.equal(ids('any').length, 4);
    assert.equal(ids('nonsense').length, 4);
});

test('rollCandidates: recent rolls are left out', () => {
    const list = [e(1), e(2), e(3)];
    assert.deepEqual(rollCandidates(list, { recent: [1, 3] }).map((x) => x.media.id), [2]);
});

test('rollCandidates: when only recent titles are left, the one rolled longest ago returns', () => {
    const list = [e(1), e(2)];
    assert.deepEqual(rollCandidates(list, { recent: [2, 9, 1] }).map((x) => x.media.id), [2]);
    assert.deepEqual(rollCandidates([], { recent: [1] }), []);
    // nothing fits the filters: stays empty rather than ignoring them
    assert.deepEqual(rollCandidates([e(1, { duration: 90 })], { budget: 25, recent: [1] }), []);
});

test('pushRecent / parseRecent: newest last, no duplicates, capped, robust', () => {
    assert.deepEqual(pushRecent([1, 2, 3], 2), [1, 3, 2]);
    const many = Array.from({ length: RECENT_MAX }, (_, i) => i);
    const next = pushRecent(many, 999);
    assert.equal(next.length, RECENT_MAX);
    assert.equal(next.at(-1), 999);
    assert.equal(next[0], 1);
    assert.deepEqual(parseRecent('[1,"x",2]'), [1, 2]);
    assert.deepEqual(parseRecent('{bad'), []);
    assert.deepEqual(parseRecent(null), []);
});
