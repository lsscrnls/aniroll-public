// Title parsing used to match AniList entries to Jellyfin series (the server has the same rules)
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normTitle, splitYear, nearYear, hasAniListId, splitSeason, normalizeUrl } from '../../js/jellyfin.js';

test('normTitle: lowercase alphanumerics only, empty for nothing', () => {
    assert.equal(normTitle('Re:Zero − Starting Life!'), 'rezerostartinglife');
    assert.equal(normTitle(null), '');
    assert.equal(normTitle(undefined), '');
    assert.equal(normTitle(100), '100');
    assert.equal(normTitle('日本語'), '', 'non-latin titles normalise to nothing (matching then needs ids)');
});

test('splitYear: only a trailing four-digit year in brackets', () => {
    assert.deepEqual(splitYear('False Memory (2026)'), { title: 'False Memory', year: 2026 });
    assert.deepEqual(splitYear('Show(2020)'), { title: 'Show', year: 2020 });
    assert.deepEqual(splitYear('Show (20)'), { title: 'Show (20)', year: null });
    assert.deepEqual(splitYear('Show (2020) Special'), { title: 'Show (2020) Special', year: null });
    assert.deepEqual(splitYear('(2020)'), { title: '(2020)', year: null });
    assert.deepEqual(splitYear(null), { title: '', year: null });
});

test('nearYear: one year of slack, unknown years never block', () => {
    assert.equal(nearYear(2020, 2021), true);
    assert.equal(nearYear(2020, 2022), false);
    assert.equal(nearYear(null, 2022), true);
    assert.equal(nearYear(2020, undefined), true);
});

test('hasAniListId: key case-insensitive, value compared as string', () => {
    assert.equal(hasAniListId({ ProviderIds: { AniList: '123' } }, 123), true);
    assert.equal(hasAniListId({ ProviderIds: { anilist: 123 } }, '123'), true);
    assert.equal(hasAniListId({ ProviderIds: { Tvdb: '123' } }, 123), false);
    assert.equal(hasAniListId({ ProviderIds: { AniList: '12' } }, 123), false);
    assert.equal(hasAniListId({}, 1), false);
    assert.equal(hasAniListId(null, 1), false);
});

test('splitSeason: ordinal, "Season n", "Part n" and "Sn" forms', () => {
    assert.deepEqual(splitSeason('Jujutsu Kaisen 2nd Season'), { base: 'jujutsukaisen', season: 2 });
    assert.deepEqual(splitSeason('Overlord Season 4'), { base: 'overlord', season: 4 });
    assert.deepEqual(splitSeason('Attack on Titan Part 2'), { base: 'attackontitan', season: 2 });
    assert.deepEqual(splitSeason('Show S3'), { base: 'show', season: 3 });
    assert.deepEqual(splitSeason('Show 3rd season'), { base: 'show', season: 3 });
});

test('splitSeason: Roman numerals only in capitals at the end, II to X', () => {
    assert.deepEqual(splitSeason('Mob Psycho 100 II'), { base: 'mobpsycho100', season: 2 });
    assert.deepEqual(splitSeason('Show X'), { base: 'show', season: 10 });
    assert.deepEqual(splitSeason('Show I'), { base: 'showi', season: 1 });
    assert.deepEqual(splitSeason('Show ii'), { base: 'showii', season: 1 });
    assert.deepEqual(splitSeason('Mix'), { base: 'mix', season: 1 }, 'a word ending in x/i is not a numeral');
    assert.deepEqual(splitSeason('Show XI'), { base: 'showxi', season: 1 });
});

test('splitSeason: plain, empty and hostile input', () => {
    assert.deepEqual(splitSeason('Plain Title'), { base: 'plaintitle', season: 1 });
    assert.deepEqual(splitSeason(''), { base: '', season: 1 });
    assert.deepEqual(splitSeason(null), { base: '', season: 1 });
    assert.deepEqual(splitSeason('Parts of Me'), { base: 'partsofme', season: 1 }, '"Part" needs a number');
});

test('normalizeUrl: scheme added, trailing slashes cut, empty stays empty', () => {
    assert.equal(normalizeUrl(' jelly.example.org:8096/ '), 'http://jelly.example.org:8096');
    assert.equal(normalizeUrl('HTTPS://x.org///'), 'HTTPS://x.org');
    assert.equal(normalizeUrl(''), '');
    assert.equal(normalizeUrl(null), '');
});
