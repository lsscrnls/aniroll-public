// @ts-check
// Which episodes of your shows are about to air or just aired: the selection only, no DOM, no network.
// The runtime around it is js/airing-notify.js; the data is the list the calendar and Home already read.

export const LEAD_S = 15 * 60;          // "airs soon": within the next 15 minutes
export const GRACE_S = 2 * 60 * 60;     // "just aired": up to 2 hours ago, later it is only news
const KEEP_S = 3 * 24 * 60 * 60;        // how long a delivered alert is remembered

/**
 * @typedef {{ id: number, title?: any, coverImage?: any, nextAiringEpisode?: { episode: number, airingAt: number } | null }} AlertMedia
 * @typedef {{ status?: string, progress?: number, media: AlertMedia }} AlertEntry
 * @typedef {{ key: string, kind: 'soon' | 'aired', mediaId: number, episode: number, airingAt: number, media: AlertMedia }} Alert
 */

/** Watching and Planning entries of a MediaListCollection (custom lists repeat entries, so they are skipped)
 * @param {any[] | null | undefined} lists @returns {AlertEntry[]} */
export function listEntries(lists) {
    const out = [];
    for (const l of lists || []) {
        if (l.isCustomList || (l.status !== 'CURRENT' && l.status !== 'PLANNING')) continue;
        for (const e of l.entries || []) if (e?.media) out.push({ status: l.status, progress: e.progress || 0, media: e.media });
    }
    return out;
}

/** What to tell the user now. `seen` holds the keys of alerts already delivered.
 * @param {AlertEntry[]} entries @param {number} now seconds
 * @param {{ lead?: number, grace?: number, seen?: Iterable<string> }} [opt] @returns {Alert[]} */
export function dueAlerts(entries, now, { lead = LEAD_S, grace = GRACE_S, seen = [] } = {}) {
    const done = new Set(seen);
    /** @type {Alert[]} */
    const out = [];
    for (const e of entries) {
        const next = e.media?.nextAiringEpisode;
        if (!next?.airingAt || !next.episode) continue;
        const delta = next.airingAt - now;
        /** @type {'soon' | 'aired' | ''} */
        let kind = '';
        if (delta > 0 && delta <= lead) kind = 'soon';
        // An episode you have already watched elsewhere needs no word that it is out
        else if (delta <= 0 && -delta <= grace && next.episode > (e.progress || 0)) kind = 'aired';
        if (!kind) continue;
        const key = `${e.media.id}:${next.episode}:${kind}`;
        if (done.has(key)) continue;
        out.push({ key, kind, mediaId: e.media.id, episode: next.episode, airingAt: next.airingAt, media: e.media });
    }
    return out.sort((a, b) => a.airingAt - b.airingAt);
}

/** The delivered-alerts log without what is too old to matter
 * @param {{ key: string, at: number }[]} log @param {number} now seconds */
export function pruneLog(log, now) {
    return log.filter(x => x && typeof x.key === 'string' && now - x.at < KEEP_S);
}

/** The sentence of one alert, the title already chosen. A clock time, not "in 12 min": it is read later too
 * @param {Pick<Alert, 'kind' | 'episode' | 'airingAt'>} a */
export function alertText(a) {
    if (a.kind === 'aired') return `Episode ${a.episode} is out`;
    const d = new Date(a.airingAt * 1000);
    return `Episode ${a.episode} airs at ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
