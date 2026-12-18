// @ts-check
// Watch Party playback in step: what a guest's player should do about the host's state. Pure: no DOM,
// no clock of its own, so tools/unit/syncplan.test.mjs can walk every case. js/player/partysync.js
// gathers the inputs and carries out what comes back.

/** Below this the guest counts as in step; a nudge that is running stops here */
export const IN_SYNC_S = 0.12;
/** A nudge starts only above this (the gap between the two keeps the rate from flapping) */
export const NUDGE_FROM_S = 0.35;
/** Above this the guest jumps instead of nudging */
export const SEEK_FROM_S = 2.5;
/** While the host is paused, a guest further off than this jumps to the host's spot */
export const PAUSED_SEEK_FROM_S = 0.5;
/** Faster or slower by at most this much while catching up */
export const MAX_NUDGE = 0.08;
const NUDGE_PER_S = 0.1;
/** Seeks wait at least this long for the one before to settle; doubled while they do not converge */
export const SEEK_GAP_MS = 3000;
export const SEEK_GAP_MAX_MS = 20000;
/** A playing host that has said nothing for this long is taken as gone (heartbeats every 10 s; hidden tabs are throttled) */
export const HOST_SILENT_MS = 120000;
/** A guest this far through an episode may be moved on to the host's next one */
export const END_ZONE = 0.9;

/**
 * @typedef {{ state: 'playing'|'paused'|'stalled'|'stopped', pos: number, rate: number, at: number, episode: number }} HostState
 * @typedef {{ time: number, paused: boolean, rate: number, buffering: boolean, ended: boolean, duration: number, episode: number, ready: boolean }} LocalState
 * @typedef {'off'|'waiting'|'sync'|'catchup'|'hostpaused'|'hoststall'|'held'|'episode'|'lost'} SyncStatus
 * @typedef {{ status: SyncStatus, play?: boolean, pause?: boolean, seekTo?: number, rate?: number, nudging?: boolean, episode?: number, go?: boolean }} SyncStep
 */

/**
 * Where the host is now, in seconds, from its last message and the server's clock
 * @param {HostState} host
 * @param {number} serverNow ms
 */
export function expectedPosition(host, serverNow) {
    if (host.state !== 'playing') return host.pos;
    return host.pos + Math.max(0, serverNow - host.at) / 1000 * (host.rate || 1);
}

/**
 * Server clock minus this one, from answers timed on this side: the sample with the shortest round trip
 * is the most trustworthy one (its one-way delays can differ the least)
 * @param {{ sent: number, received: number, server: number }[]} samples
 */
export function clockOffset(samples) {
    let best = null;
    for (const s of samples) {
        const rtt = s.received - s.sent;
        if (!(rtt >= 0)) continue;
        if (!best || rtt < best.rtt) best = { rtt, offset: s.server - (s.sent + s.received) / 2 };
    }
    return best ? best.offset : 0;
}

/**
 * The host's own player as one word for the guests
 * @param {{ paused: boolean, ended: boolean, buffering: boolean }} v
 * @returns {'playing'|'paused'|'stalled'}
 */
export function hostStateOf(v) {
    if (v.paused || v.ended) return 'paused';
    return v.buffering ? 'stalled' : 'playing';
}

/**
 * How much faster (or slower) the guest plays to close a gap of `drift` seconds (positive: behind)
 * @param {number} drift
 * @param {number} hostRate
 */
export function nudgeRate(drift, hostRate) {
    const k = Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, drift * NUDGE_PER_S));
    return Math.round(hostRate * (1 + k) * 1000) / 1000;
}

/**
 * The next seek gap: doubled after a seek that left the guest off again soon, back to the start otherwise
 * @param {number} gap current gap, ms
 * @param {boolean} converged the last seek brought the guest into step
 */
export function nextSeekGap(gap, converged) {
    return converged ? SEEK_GAP_MS : Math.min(SEEK_GAP_MAX_MS, Math.max(SEEK_GAP_MS, gap * 2));
}

/**
 * What the guest's player does now.
 * @param {{
 *   host: HostState|null, serverNow: number, local: LocalState, follow: boolean, held: boolean,
 *   hidden?: boolean, busy?: boolean, nudging?: boolean, now: number, lastSeekAt?: number, seekGap?: number, seekLead?: number,
 * }} o
 * @returns {SyncStep}
 */
export function decide(o) {
    const { host, local } = o;
    if (!o.follow) return { status: 'off', ...(local.rate !== 1 && o.nudging ? { rate: 1 } : {}), nudging: false };
    if (!host) return { status: 'waiting', nudging: false };
    const hostRate = host.rate || 1;
    // Rate back to the host's whenever nothing is being caught up
    const plainRate = local.rate !== hostRate ? { rate: hostRate } : {};

    if (host.episode !== local.episode) {
        const nearEnd = local.ended || (local.duration > 0 && local.time / local.duration >= END_ZONE);
        const go = !o.held && host.episode === local.episode + 1 && nearEnd && host.state !== 'stopped';
        return { status: 'episode', episode: host.episode, go, nudging: false };
    }
    if (host.state === 'playing' && o.serverNow - host.at > HOST_SILENT_MS) return { status: 'lost', nudging: false };
    if (o.held) return { status: 'held', nudging: false };
    // Not ready yet (loading, the resume question, another quality starting): wait for it
    if (!local.ready || o.busy) return { status: 'catchup', nudging: false };

    const target = expectedPosition(host, o.serverNow);
    const end = local.duration > 0 ? local.duration : Infinity;
    const drift = Math.min(target, end) - local.time;
    const gap = o.seekGap || SEEK_GAP_MS;
    const seekAllowed = !o.hidden && o.now - (o.lastSeekAt || 0) >= gap;

    if (host.state !== 'playing') {
        const status = host.state === 'stalled' ? 'hoststall' : 'hostpaused';
        /** @type {SyncStep} */
        const step = { status, nudging: false, ...plainRate };
        if (!local.paused) step.pause = true;
        if (Math.abs(drift) > PAUSED_SEEK_FROM_S && seekAllowed) step.seekTo = Math.max(0, Math.min(target, end));
        return step;
    }

    // The host plays from here on
    if (local.ended) return { status: target >= end ? 'sync' : 'catchup', nudging: false };
    /** @type {SyncStep} */
    const step = { status: 'sync', nudging: false };
    if (local.paused) step.play = true;
    // A guest's own buffering only holds that guest up: wait for it, then jump ahead
    if (local.buffering) return { ...step, status: 'catchup' };
    if (o.hidden) return { ...step, ...plainRate, status: Math.abs(drift) <= NUDGE_FROM_S ? 'sync' : 'catchup' };

    const off = Math.abs(drift);
    if (off > SEEK_FROM_S) {
        if (!seekAllowed) return { ...step, ...plainRate, status: 'catchup' };
        return { ...step, ...plainRate, status: 'catchup', seekTo: Math.max(0, Math.min(end, target + Math.min(2, Math.max(0, o.seekLead || 0)))) };
    }
    if (off > NUDGE_FROM_S || (o.nudging && off > IN_SYNC_S)) {
        const rate = nudgeRate(drift, hostRate);
        return { ...step, status: 'catchup', nudging: true, ...(local.rate !== rate ? { rate } : {}) };
    }
    return { ...step, ...plainRate };
}

/** @type {Record<SyncStatus, string>} */
const LABELS = {
    off: 'Not following the host',
    waiting: 'Waiting for the host',
    sync: 'In sync',
    catchup: 'Catching up',
    hostpaused: 'Host paused',
    hoststall: 'Host is buffering',
    held: 'On your own',
    episode: 'Host is on another episode',
    lost: 'Host is away',
};

/**
 * The words for the player's sync pill
 * @param {SyncStep|{ status: 'hosting' }} step
 */
export function syncLabel(step) {
    if (step.status === 'hosting') return 'Hosting: guests follow you';
    if (step.status === 'episode' && 'episode' in step && step.episode) return `Host is on episode ${step.episode}`;
    return LABELS[step.status] || '';
}
