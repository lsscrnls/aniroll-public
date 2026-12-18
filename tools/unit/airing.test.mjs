// Airing alerts: which episodes are announced, once each (run with TZ=Europe/Berlin)
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listEntries, dueAlerts, pruneLog, alertText } from '../../js/airing-alerts.js';

const at = (s) => new Date(s).getTime() / 1000;
const NOW = at('2026-10-05T17:00:00');
const entry = (id, { episode = 5, when = '2026-10-05T17:10:00', progress = 4, status = 'CURRENT' } = {}) => ({
    status, progress, media: { id, title: { romaji: `Show ${id}` }, nextAiringEpisode: when ? { episode, airingAt: at(when) } : null },
});

test('listEntries: Watching and Planning only, custom lists skipped', () => {
    const m = (id) => ({ id });
    const lists = [
        { status: 'CURRENT', entries: [{ progress: 3, media: m(1) }] },
        { status: 'PLANNING', entries: [{ media: m(2) }] },
        { status: 'COMPLETED', entries: [{ media: m(3) }] },
        { status: 'CURRENT', isCustomList: true, entries: [{ media: m(1) }] },
    ];
    assert.deepEqual(listEntries(lists).map(e => [e.media.id, e.status, e.progress]), [[1, 'CURRENT', 3], [2, 'PLANNING', 0]]);
    assert.deepEqual(listEntries(null), []);
});

test('dueAlerts: an episode within 15 minutes is "soon"', () => {
    const [a] = dueAlerts([entry(1)], NOW);
    assert.equal(a.kind, 'soon');
    assert.equal(a.key, '1:5:soon');
    assert.equal(alertText(a), 'Episode 5 airs at 17:10');
});

test('dueAlerts: later than the lead time says nothing yet, the boundary counts', () => {
    assert.equal(dueAlerts([entry(1, { when: '2026-10-05T17:15:01' })], NOW).length, 0);
    assert.equal(dueAlerts([entry(1, { when: '2026-10-05T17:15:00' })], NOW).length, 1);
});

test('dueAlerts: just aired within two hours, then only history', () => {
    const [a] = dueAlerts([entry(1, { when: '2026-10-05T16:30:00' })], NOW);
    assert.equal(a.kind, 'aired');
    assert.equal(alertText(a), 'Episode 5 is out');
    assert.equal(dueAlerts([entry(1, { when: '2026-10-05T14:59:00' })], NOW).length, 0);
});

test('dueAlerts: an aired episode you already watched is not announced', () => {
    assert.equal(dueAlerts([entry(1, { when: '2026-10-05T16:30:00', progress: 5 })], NOW).length, 0);
    // but a soon one is: you cannot have watched it
    assert.equal(dueAlerts([entry(1, { progress: 5 })], NOW).length, 1);
});

test('dueAlerts: each alert once, a later episode of the same show again', () => {
    const e = entry(1);
    const first = dueAlerts([e], NOW);
    assert.equal(dueAlerts([e], NOW, { seen: first.map(a => a.key) }).length, 0);
    const next = entry(1, { episode: 6 });
    assert.equal(dueAlerts([next], NOW, { seen: first.map(a => a.key) }).length, 1);
});

test('dueAlerts: soonest first, no schedule or no episode is skipped', () => {
    const list = [entry(1, { when: '2026-10-05T17:12:00' }), entry(2, { when: '2026-10-05T17:05:00' }), entry(3, { when: null }),
        { progress: 0, media: { id: 4, nextAiringEpisode: { episode: 0, airingAt: at('2026-10-05T17:05:00') } } }];
    assert.deepEqual(dueAlerts(list, NOW).map(a => a.mediaId), [2, 1]);
});

test('pruneLog: forgets what is days old and what is malformed', () => {
    const log = [{ key: 'a', at: NOW }, { key: 'b', at: NOW - 4 * 86400 }, null, { at: NOW }];
    assert.deepEqual(pruneLog(log, NOW).map(x => x.key), ['a']);
});
