// @ts-check
// Which titles a roll may land on: time budget, mood preset and "rolled recently". Pure, no DOM, no network.
// Works on the media objects the lists already carry (duration, episodes, format, genres): no extra AniList calls.

export const RECENT_KEY = 'aniroll_roll_recent';
export const RECENT_MAX = 20;

/** Minutes the user has tonight. 0 = no limit. */
export const BUDGETS = [0, 25, 50, 100];

/** @typedef {{ id?: number, format?: string|null, episodes?: number|null, duration?: number|null, genres?: string[]|null }} RollMedia */

/** Minutes of one sitting: a movie is one sitting, a series one episode. Null when AniList has no duration. */
export function sittingMinutes(/** @type {RollMedia} */ m) {
    return m.duration && m.duration > 0 ? m.duration : null;
}

/** Whether a title fits into `budget` minutes (10 % grace, so a 27-minute episode fits "~25"). Unknown lengths pass. */
export function fitsBudget(/** @type {RollMedia} */ m, budget) {
    if (!budget || budget <= 0) return true;
    const mins = sittingMinutes(m);
    return mins == null || mins <= budget * 1.1;
}

/**
 * Mood presets, derived from genres, format and episode count only.
 * @type {Record<string, { label: string, test: (m: RollMedia) => boolean }>}
 */
export const MOODS = {
    light: { label: 'Light', test: (m) => hasAny(m, ['Comedy', 'Slice of Life']) && !hasAny(m, ['Horror', 'Psychological', 'Thriller']) },
    intense: { label: 'Intense', test: (m) => hasAny(m, ['Thriller', 'Horror', 'Psychological', 'Mystery']) },
    epic: { label: 'Epic', test: (m) => hasAny(m, ['Action', 'Adventure', 'Fantasy', 'Sci-Fi']) && !hasAny(m, ['Slice of Life']) },
    short: { label: 'Quick finish', test: (m) => m.format === 'MOVIE' || (!!m.episodes && m.episodes <= 13) },
    binge: { label: 'Binge', test: (m) => m.format !== 'MOVIE' && (m.episodes || 0) >= 24 },
};

function hasAny(/** @type {RollMedia} */ m, /** @type {string[]} */ names) {
    return !!m.genres && names.some((g) => m.genres?.includes(g));
}

/** Ids rolled recently, newest last, parsed defensively from stored JSON. */
export function parseRecent(/** @type {string|null|undefined} */ raw) {
    try {
        const list = JSON.parse(raw || '[]');
        return Array.isArray(list) ? list.filter((x) => Number.isFinite(x)).slice(-RECENT_MAX) : [];
    } catch { return []; }
}

/** The list after a roll landed on `id`: moved to the end, capped at `max`. */
export function pushRecent(/** @type {number[]} */ list, /** @type {number} */ id, max = RECENT_MAX) {
    return [...list.filter((x) => x !== id), id].slice(-max);
}

/**
 * Candidates for the next roll. `recent` titles are left out, but never so many that nothing is left:
 * if the filters leave only recent titles, those come back (the oldest first dropped from the exclusion).
 * @template {{ media: RollMedia }} T
 * @param {T[]} entries
 * @param {{ budget?: number, mood?: string, recent?: number[] }} [opts]
 * @returns {T[]}
 */
export function rollCandidates(entries, { budget = 0, mood = 'any', recent = [] } = {}) {
    const moodTest = MOODS[mood]?.test;
    const fit = entries.filter((e) => fitsBudget(e.media, budget) && (!moodTest || moodTest(e.media)));
    const out = new Set(recent);
    const fresh = fit.filter((e) => !out.has(/** @type {number} */ (e.media.id)));
    if (fresh.length || !fit.length) return fresh;
    // Everything that fits was rolled recently: allow the longest-ago ones again
    const age = (/** @type {T} */ e) => recent.lastIndexOf(/** @type {number} */ (e.media.id));
    const oldest = Math.min(...fit.map(age));
    return fit.filter((e) => age(e) === oldest);
}
