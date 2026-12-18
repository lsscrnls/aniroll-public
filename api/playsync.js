// Watch Party playback in step (js/player/partysync.js): the host's player says what it does, the guests'
// players follow.
//   PUT /api/playsync/<host>/<mediaId>   host only: { episode, pos, rate, state, sentAt }
//   GET /api/playsync/<host>/<mediaId>?after=<seq>&wait=<ms>
//       the host's last state; waits up to 25 s for a newer one when `after` is the current one
// Only the host of a running party is heard (host key or the host's AniList login); guests never send.
// What the host does lives in memory only: it changes every few seconds and is worthless after a restart
// (the host's next heartbeat brings it back), so parties.json is never rewritten for it.
// Waiting answers instead of a second live stream: they pass through the plain /api/ proxy as they are.
const crypto = require('crypto');
const path = require('path');

const STATES = new Set(['playing', 'paused', 'stalled', 'stopped']);
const MAX_ENTRIES = 2000;
const ENTRY_TTL = 6 * 60 * 60 * 1000;
const PARTY_TTL = 24 * 60 * 60 * 1000; // as api/party.js: a running party ends a day after it started
const MAX_WAIT_MS = 25000; // below nginx's (60 s) and Cloudflare's (100 s) read timeouts
const MAX_WAITERS = 500;
const MAX_WAITERS_PER_IP = 8;
const SENT_SKEW_MS = 2000;
// The same per-address caps as the party routes, and a cap per party for the host's own messages
const PER_MIN = 300;
const WRITES_PER_MIN = 90;
const HOST_PER_MIN = 120;

module.exports = function createPlaySync({ dataDir, readJson, json, readBody, verifyViewer, clientIp, overLimit = () => false }) {
    const partiesFile = path.join(dataDir, 'parties.json');
    const entries = new Map(); // party key -> { seq, episode, pos, rate, state, at }
    const waiters = new Map(); // party key -> Set of { res, ip, timer }
    const perIp = new Map();
    let waiting = 0;
    let lastSeq = 0;

    const sameName = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

    function runningParty(host, mediaId) {
        const party = readJson(partiesFile)[host + '_' + mediaId];
        if (!party || !party.active || String(party.mediaId) !== String(mediaId)) return null;
        if (Date.now() - (party.startedAt || 0) > PARTY_TTL) return null;
        return party;
    }

    function hostKeyMatches(req, party) {
        const given = Buffer.from(String(req.headers['x-host-key'] || ''));
        const want = Buffer.from(String(party.hostKey || ''));
        return given.length > 0 && given.length === want.length && crypto.timingSafeEqual(given, want);
    }

    async function isHost(req, party) {
        if (hostKeyMatches(req, party)) return true;
        if (!req.headers.authorization) return false;
        const auth = await verifyViewer(req);
        return auth.status === 'ok' && sameName(auth.viewer.name, party.hostName);
    }

    function view(key) {
        const e = entries.get(key);
        return { active: true, seq: e ? e.seq : 0, now: Date.now(), state: e ? { ...e } : null };
    }

    function finishWait(key, w, body) {
        clearTimeout(w.timer);
        const set = waiters.get(key);
        if (!set || !set.delete(w)) return;
        if (!set.size) waiters.delete(key);
        waiting--;
        const left = (perIp.get(w.ip) || 1) - 1;
        if (left > 0) perIp.set(w.ip, left); else perIp.delete(w.ip);
        if (body && !w.res.writableEnded) json(w.res, 200, body);
    }

    function wake(key, gone = false) {
        const set = waiters.get(key);
        if (!set) return;
        for (const w of [...set]) finishWait(key, w, gone ? { active: false } : view(key));
    }

    function sweep() {
        const now = Date.now();
        for (const [key, e] of entries) if (now - e.at > ENTRY_TTL) entries.delete(key);
        while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    }
    setInterval(sweep, 10 * 60 * 1000).unref();

    // Validated host message; null when something is off
    function parseState(body) {
        const episode = Number(body.episode);
        const pos = Number(body.pos);
        const rate = body.rate == null ? 1 : Number(body.rate);
        const state = String(body.state || '');
        if (!STATES.has(state)) return null;
        if (!Number.isInteger(episode) || episode < 1 || episode > 5000) return null;
        if (!Number.isFinite(pos) || pos < 0 || pos > 172800) return null;
        if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return null;
        return { episode, pos: Math.round(pos * 1000) / 1000, rate, state };
    }

    async function route(req, res, pathname) {
        const m = pathname.match(/^\/api\/playsync\/([^/]+)\/(\d{1,9})$/);
        if (!m) {
            if (!pathname.startsWith('/api/playsync/')) return false;
            json(res, 404, { error: 'Not found' });
            return true;
        }
        const ip = clientIp(req);
        const write = req.method === 'PUT';
        if (overLimit('party-ip', ip, PER_MIN, 60000) || (write && overLimit('party-write-ip', ip, WRITES_PER_MIN, 60000))) {
            res.setHeader('Retry-After', '30');
            json(res, 429, { error: 'Too many requests, try again in a minute' });
            return true;
        }
        let host;
        try { host = decodeURIComponent(m[1]); } catch { json(res, 400, { error: 'Broken party link' }); return true; }
        const mediaId = m[2];
        const key = host + '_' + mediaId;
        const party = runningParty(host, mediaId);

        if (req.method === 'GET') {
            if (!party) {
                entries.delete(key);
                wake(key, true);
                json(res, 404, { active: false });
                return true;
            }
            const url = new URL(req.url, 'http://x');
            const after = url.searchParams.get('after');
            const wait = Math.min(MAX_WAIT_MS, Math.max(0, parseInt(url.searchParams.get('wait'), 10) || 0));
            const current = entries.get(key)?.seq || 0;
            // Something newer than what the caller has (or a restarted server), no wait asked, or too many waiting
            if (after === null || Number(after) !== current || !wait
                || waiting >= MAX_WAITERS || (perIp.get(ip) || 0) >= MAX_WAITERS_PER_IP) {
                json(res, 200, view(key));
                return true;
            }
            const w = { res, ip, timer: null };
            w.timer = setTimeout(() => finishWait(key, w, view(key)), wait);
            if (!waiters.has(key)) waiters.set(key, new Set());
            waiters.get(key).add(w);
            waiting++;
            perIp.set(ip, (perIp.get(ip) || 0) + 1);
            res.on('close', () => finishWait(key, w, null));
            return true;
        }

        if (write) {
            const body = await readBody(req, 2048);
            if (!party) {
                json(res, 404, { error: 'This Watch Party is over, or the link is wrong.' });
                return true;
            }
            if (!(await isHost(req, party))) {
                json(res, 403, { error: 'Only the host controls playback' });
                return true;
            }
            if (overLimit('playsync-host', key, HOST_PER_MIN, 60000)) {
                res.setHeader('Retry-After', '10');
                json(res, 429, { error: 'Too many playback updates' });
                return true;
            }
            const next = parseState(body || {});
            if (!next) {
                json(res, 400, { error: 'Invalid playback state' });
                return true;
            }
            const now = Date.now();
            const sent = Number(body.sentAt);
            const at = Number.isFinite(sent) && sent <= now && sent >= now - SENT_SKEW_MS ? Math.round(sent) : now;
            entries.delete(key); // re-insert: the oldest party stays first for the size cap
            entries.set(key, { ...next, at, seq: ++lastSeq });
            if (entries.size > MAX_ENTRIES) sweep();
            wake(key);
            json(res, 200, view(key));
            return true;
        }

        json(res, 405, { error: 'Method not allowed' });
        return true;
    }

    // Shutdown: answer everyone waiting so the server can close
    function closeWaiters() {
        for (const key of [...waiters.keys()]) wake(key);
    }

    return { route, closeWaiters, waitingCount: () => waiting };
};
