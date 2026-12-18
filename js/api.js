// @ts-check
import { buildTasteProfile, tasteMatch } from './taste.js';
import { dismissedIds } from './dismissed.js';
import { statusLabel, getState } from './store.js';
import { isDemo, isMutation, blocked, demoBlockedError } from './demo.js';

const API_URL = 'https://graphql.anilist.co';

let rateLimitRemaining = 90;
let rateLimitReset = 0;

// ===== Rate limit awareness =====
// AniList drops to roughly 30 requests/minute when degraded. Once it starts refusing, stop
// firing requests altogether for a while instead of retrying every few seconds, and keep the
// user's own list changes in a queue so nothing they did gets lost.
const RATE_LIMIT_EVENT = 'aniroll:rate-limited';
const PENDING_KEY = 'aniroll_pending_saves';
const RATE_LIMIT_PAUSE = 5 * 60 * 1000;
let rateLimitedUntil = 0;

export function isRateLimited() { return Date.now() < rateLimitedUntil; }

// The account whose data this is (the viewer stored by js/auth.js), so one browser never mixes two
// accounts: cache keys and queued saves carry it. 'new' right after login, before the viewer is known.
function accountId() {
    try { return JSON.parse(localStorage.getItem('aniroll_user'))?.id ?? 'new'; } catch { return 'new'; }
}

// ===== Request budget =====
// A hard ceiling on AniList requests, shared across all open tabs via localStorage.
// AniList allows ~30/min while degraded; staying well under that is the difference between
// a working app and an instant 429. Nothing in the app can exceed this, whatever it tries.
const MAX_REQUESTS_PER_MIN = 20;
const BUDGET_KEY = 'aniroll_req_times';
let localTimes = []; // fallback when storage is unavailable

function readTimes() {
    try {
        const raw = JSON.parse(localStorage.getItem(BUDGET_KEY));
        return Array.isArray(raw) ? raw : [];
    } catch { return localTimes; }
}

function writeTimes(times) {
    localTimes = times;
    try { localStorage.setItem(BUDGET_KEY, JSON.stringify(times)); } catch { /* storage blocked */ }
}

// Read, check and write of the shared list in one step: without the lock two tabs could read the same
// list, each add their request and write it back, and one of the two requests would go uncounted
function claimSlot() {
    const cutoff = Date.now() - 60000;
    const times = readTimes().filter(t => t > cutoff);
    if (times.length >= MAX_REQUESTS_PER_MIN) return times;
    times.push(Date.now());
    writeTimes(times.slice(-MAX_REQUESTS_PER_MIN * 2));
    return null;
}
const lockedClaim = () => navigator.locks?.request ? navigator.locks.request('aniroll-request-budget', claimSlot) : claimSlot();

// Takes a slot, waiting for one if the last minute is already full
async function takeRequestSlot(maxWaitMs = 15000) {
    const started = Date.now();
    for (;;) {
        const times = await lockedClaim();
        if (!times) return;
        const waitFor = Math.min(Math.max(times[0] + 60000 - Date.now() + 50, 200), 2000);
        if (Date.now() - started + waitFor > maxWaitMs) {
            throw Object.assign(new Error('Too many AniList requests just now — AniRoll is holding back, try again in a moment'), { throttled: true });
        }
        await new Promise(r => setTimeout(r, waitFor));
    }
}

// Maintenance mode: every automatic loop stands still, the user can still browse
let backgroundPaused = false;
export function isBackgroundPaused() { return backgroundPaused; }
export function setBackgroundPaused(on) { backgroundPaused = !!on; }

// True whenever background work should hold off — rate limit or maintenance
export function shouldHoldBackground() { return backgroundPaused || isRateLimited(); }
export function rateLimitWaitMs() { return Math.max(0, rateLimitedUntil - Date.now()); }

function rateLimitError() {
    return Object.assign(new Error(`AniList is rate limiting — paused for ${Math.ceil(rateLimitWaitMs() / 60000)} min`), { rateLimited: true });
}

function markRateLimited(retryAfterSec) {
    const wait = Math.max(RATE_LIMIT_PAUSE, Math.min(Number(retryAfterSec) || 0, 3600) * 1000);
    const fresh = !isRateLimited();
    rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + wait);
    // Tell our server once per pause, so the admin page sees when browsers get limited (no account, no URL)
    if (fresh) {
        try { navigator.sendBeacon('/api/ratelimit', new Blob([JSON.stringify({ until: rateLimitedUntil })], { type: 'application/json' })); } catch { /* not essential */ }
    }
    window.dispatchEvent(new CustomEvent(RATE_LIMIT_EVENT, { detail: { until: rateLimitedUntil } }));
}

// Every queued change belongs to the account that made it: after switching accounts in the same
// browser, the other account's changes wait for it instead of going out with the new login.
// Older items carry no account; one with a list entry id is safe (AniList only lets the owner change
// that entry), one that would add a show by mediaId could land on the wrong list and is dropped.
function loadAll() {
    try {
        const raw = JSON.parse(localStorage.getItem(PENDING_KEY));
        return Array.isArray(raw) ? raw.filter(item => item.user != null || item.vars?.id) : [];
    } catch { return []; }
}
const mine = (item, me = accountId()) => item.user == null || String(item.user) === String(me);

function loadPending() { return loadAll().filter(item => mine(item)); }

// Replaces this account's part of the queue, leaves every other account's as it is
function savePending(list) {
    const others = loadAll().filter(item => !mine(item));
    try { localStorage.setItem(PENDING_KEY, JSON.stringify([...others, ...list.slice(-50)])); } catch { /* storage blocked */ }
}

export function pendingSaveCount() { return loadPending().length; }

// "Delete my data": this account's changes that never reached AniList go too (other accounts' stay)
export function forgetPendingSaves() { savePending([]); }

// One queued change per entry — editing the same show again replaces the older one
function queuePendingSave(variables) {
    const key = String(variables.id || `media-${variables.mediaId}`);
    const list = loadPending().filter(item => item.key !== key);
    list.push({ key, user: accountId(), vars: variables, ts: Date.now() });
    savePending(list);
}

// No answer at all, AniList down, or our own or AniList's limit: the change is kept for later, not lost
const queueable = (err) => err instanceof TypeError || err instanceof SyntaxError || navigator.onLine === false
    || err.unavailable || err.rateLimited || err.throttled;

// Posts, replies, likes, follows, follow requests, removed followers and deletes wait in the same queue as list changes
// (kind says which). A like pressed twice before it went out cancels itself instead of going out twice; follows: changeFollow.
const SOCIAL = {
    post: `mutation ($text: String) { SaveTextActivity(text: $text) { id } }`,
    reply: `mutation ($activityId: Int, $text: String) { SaveActivityReply(activityId: $activityId, text: $text) { id } }`,
    like: `mutation ($id: Int, $type: LikeableType) { ToggleLikeV2(id: $id, type: $type) { ... on ListActivity { id } ... on TextActivity { id } } }`,
    follow: `mutation ($userId: Int) { ToggleFollow(userId: $userId) { id } }`,
    deleteActivity: `mutation ($id: Int) { DeleteActivity(id: $id) { deleted } }`,
    deleteReply: `mutation ($id: Int) { DeleteActivityReply(id: $id) { deleted } }`,
    removeFollower: `mutation ($userId: Int) { DeleteFollower(userId: $userId) { id } }`,
    cancelFollow: `mutation ($userId: Int) { CancelFollowRequest(userId: $userId) { id } }`,
    approveFollow: `mutation ($userId: Int) { ApproveFollowRequest(userId: $userId) { id } }`,
    declineFollow: `mutation ($userId: Int) { DeclineFollowRequest(userId: $userId) { id } }`,
};
function queueSocial(kind, vars) {
    const list = loadPending();
    const key = kind === 'post' || kind === 'reply'
        ? `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        : `${kind}-${vars.type || ''}${vars.id ?? vars.userId}`;
    const twice = kind === 'like' && list.some(item => item.key === key);
    savePending(twice ? list.filter(item => item.key !== key) : [...list.filter(item => item.key !== key), { key, user: accountId(), kind, vars, ts: Date.now() }]);
}

// Takes a waiting change about someone back out of the queue -> the change, if there was one
function takeQueued(kinds, userId) {
    const list = loadPending();
    const hit = list.find(item => kinds.includes(item.kind) && item.vars.userId === userId);
    if (hit) savePending(list.filter(item => item !== hit));
    return hit;
}

// A waiting follow that is already so (done on AniList meanwhile): ToggleFollow would turn it back
async function alreadyFollowed({ userId, want }, token) {
    if (want === undefined) return false; // queued by an older version
    const { User } = await query(`query ($userId: Int) { User(id: $userId) { isFollowing isFollowRequested } }`, { userId }, token);
    return want === !!(User.isFollowing || User.isFollowRequested);
}

// Runs a social write, or queues it when AniList can't take it now -> { data } | { queued: true }
async function socialOrQueue(kind, vars, token, mutation = SOCIAL[kind]) {
    try {
        return { data: await query(mutation, vars, token) };
    } catch (err) {
        if (err?.demo || !queueable(err)) throw err;
        queueSocial(kind, vars);
        window.dispatchEvent(new CustomEvent(QUEUED_EVENT, { detail: { kind } }));
        return { queued: true };
    }
}
export const QUEUED_EVENT = 'aniroll:queued';

let flushing = false;

// Pushes queued changes once AniList answers again; called on start and every few minutes
export async function flushPendingSaves(token) {
    // Not before the viewer is known: until then the queue can't tell whose changes are whose
    if (!token || isDemo() || flushing || shouldHoldBackground() || accountId() === 'new') return 0;
    const list = loadPending();
    if (!list.length) return 0;

    flushing = true;
    let done = 0;
    try {
        // A handful per run: 20 queued changes at once used to mean ~85 requests/minute,
        // which tripped the limit seconds after the page opened
        for (const item of list.slice(0, 5)) {
            try {
                if (item.kind) {
                    if (!SOCIAL[item.kind]) throw new Error('unknown change');
                    if (item.kind !== 'follow' || !await alreadyFollowed(item.vars, token)) await query(SOCIAL[item.kind], item.vars, token);
                    if (/follow/i.test(item.kind)) clearFollowCaches();
                    expireCache('activities(');
                } else {
                    await saveMediaListEntry(item.vars, token, { queue: false });
                }
                done++;
                savePending(loadPending().filter(x => x.key !== item.key));
            } catch (err) {
                // Still limited, our own budget full, or no answer at all (offline, a 5xx page that is
                // not JSON): keep it and the rest for later. Only a refusal by AniList itself drops it
                if (queueable(err)) break;
                savePending(loadPending().filter(x => x.key !== item.key)); // refused (e.g. entry gone), drop it
            }
            await new Promise(r => setTimeout(r, 2000)); // stay under AniList's write limit
        }
    } finally {
        flushing = false;
    }
    return done;
}

const _cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

// Different data ages at different speeds, so one blanket lifetime wasted requests.
// Anything the user changes themselves is invalidated on write (see clearCache calls).
const TTL = {
    lists: 15 * 60 * 1000,        // own/foreign lists — invalidated on every save anyway
    media: 30 * 60 * 1000,        // details of one title
    discovery: 30 * 60 * 1000,    // trending, popular, season, browse
    airing: 30 * 60 * 1000,       // airing schedule
    profile: 30 * 60 * 1000,      // user profiles
    friends: 10 * 60 * 1000,      // who of my friends watches this
    recommendations: 60 * 60 * 1000,
    genres: 24 * 60 * 60 * 1000,  // static
};
const CACHE_MAX_ENTRIES = 5000;
let _cacheBytes = 0;
const CACHE_MAX_BYTES = 50 * 1024 * 1024;

function estimateSize(obj) {
    const str = typeof obj === 'string' ? obj : JSON.stringify(obj);
    return str ? str.length * 2 : 0;
}

// A Map keeps insertion order and every hit re-inserts its entry (touch), so the first keys are the
// ones used longest ago
function touch(key, entry) {
    _cache.delete(key);
    _cache.set(key, entry);
}

function evictCache() {
    const iter = _cache.keys();
    while ((_cache.size > CACHE_MAX_ENTRIES || _cacheBytes > CACHE_MAX_BYTES) && _cache.size > 0) {
        const oldest = iter.next().value;
        if (!oldest) break;
        const entry = _cache.get(oldest);
        if (entry) _cacheBytes -= entry.bytes || 0;
        _cache.delete(oldest);
    }
}

// Two components asking for the same thing at the same time used to fire two requests
const _inFlight = new Map();

export async function cachedQuery(q, variables = {}, token = null, ttl = CACHE_TTL) {
    // Logged in, answers depend on the account (mediaListEntry, isFollowing, ...): the key says whose
    // they are, never the token itself (keys are stored in IndexedDB)
    const account = accountId();
    // Right after login, before the viewer is known, nothing is cached: it would belong to nobody
    if (token && account === 'new') return query(q, variables, token);
    const key = JSON.stringify({ q: q.replace(/\s+/g, ' ').trim(), variables, scope: token ? `user:${account}` : 'public' });
    const hit = _cache.get(key);
    if (hit && Date.now() - hit.ts < ttl) {
        touch(key, hit);
        return hit.data;
    }

    const pending = _inFlight.get(key);
    if (pending) return pending;
    const run = cachedQueryUncoalesced(q, variables, token, ttl, key, hit);
    _inFlight.set(key, run);
    try {
        return await run;
    } finally {
        _inFlight.delete(key);
    }
}

async function cachedQueryUncoalesced(q, variables, token, ttl, key, hit) {

    if (!hit) {
        const idbHit = await idbGet(key);
        if (idbHit && Date.now() - idbHit.ts < ttl) {
            _cache.set(key, idbHit);
            _cacheBytes += idbHit.bytes || 0;
            return idbHit.data;
        }
    }

    try {
        const data = await query(q, variables, token);
        const bytes = estimateSize(data);
        if (hit) _cacheBytes -= hit.bytes || 0;
        const entry = { data, ts: Date.now(), bytes };
        touch(key, entry);
        _cacheBytes += bytes;
        evictCache();
        idbSet(key, entry).then(() => { if (Math.random() < 0.02) idbEvict(); });
        return data;
    } catch (err) {
        if (hit) return hit.data;
        const idbHit = await idbGet(key);
        if (idbHit) return idbHit.data;
        throw err;
    }
}

// Marks entries outdated without dropping them from memory: the next read refetches, but if
// that refetch fails the old data is still there to fall back on instead of an empty section
export function expireCache(pattern) {
    for (const [key, entry] of _cache) {
        if (key.includes(pattern)) entry.ts = 0;
    }
    idbDeleteMatching(pattern);
}

// Handled failures worth knowing about — they never reach window.onerror.
// Same endpoint as app.js: api/server.js → data/client-errors.log
export function reportIssue(message) {
    try {
        const payload = JSON.stringify({
            message: String(message).slice(0, 500),
            source: 'handled',
            route: location.hash.split('?')[0] || '#/',
        });
        navigator.sendBeacon('/api/log', new Blob([payload], { type: 'application/json' }));
    } catch { /* logging must never break the page */ }
}

// Logout: what AniRoll cached for this account goes with it (RAM and IndexedDB), so the next person on
// this browser finds none of it. Queued saves stay; they wait for the account that made them.
export async function forgetAccountCache() {
    const scope = `"scope":"user:${accountId()}"`;
    clearCache(scope);
    await idbDeleteMatching(scope);
}

export function clearCache(pattern) {
    if (!pattern) {
        _cache.clear();
        _cacheBytes = 0;
        return;
    }
    for (const key of _cache.keys()) {
        if (key.includes(pattern)) {
            const entry = _cache.get(key);
            if (entry) _cacheBytes -= entry.bytes || 0;
            _cache.delete(key);
        }
    }
    idbDeleteMatching(pattern);
}

// Test switch for the outage path: ?anilist=off makes this browser treat AniList as down until
// ?anilist=on (or a tap on the badge). Only this browser, nothing changes on the server.
const ANILIST_OFF_KEY = 'aniroll_anilist_off';
const aniListOff = (() => {
    try {
        const p = new URLSearchParams(location.search).get('anilist');
        if (p === 'off') localStorage.setItem(ANILIST_OFF_KEY, '1');
        if (p === 'on') localStorage.removeItem(ANILIST_OFF_KEY);
        if (p) history.replaceState(null, '', location.pathname + location.hash);
        return localStorage.getItem(ANILIST_OFF_KEY) === '1';
    } catch { return false; }
})();
if (aniListOff) {
    const badge = () => {
        const b = document.createElement('button');
        b.textContent = 'AniList off (test) ✕';
        b.title = 'Turn AniList back on';
        b.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99999;padding:6px 10px;border:0;border-radius:8px;background:#c0392b;color:#fff;font:600 12px system-ui';
        b.onclick = () => { try { localStorage.removeItem(ANILIST_OFF_KEY); } catch {} location.reload(); };
        document.body.appendChild(b);
    };
    if (document.body) badge(); else addEventListener('DOMContentLoaded', badge);
}

// AniList's own error text ("Not Found.", "Invalid token", "validation") is written for developers and
// reached the user through toast(err.message). Translate it once here; callers branch on err.status,
// the original text stays in err.raw and the console.
function aniListError(e, httpStatus) {
    const raw = e?.message || '';
    const status = e?.status || httpStatus;
    console.warn('AniList:', status, raw);
    const message =
        status === 401 || /invalid token/i.test(raw) ? 'Your AniList login ran out. Log in again to continue.'
        : /private/i.test(raw) ? 'That’s private on AniList.'
        : status === 404 || /not found/i.test(raw) ? 'That isn’t on AniList anymore.'
        : status >= 500 ? 'AniList isn’t answering right now. Try again in a moment.'
        : 'AniList didn’t accept that. Try again in a moment.';
    return Object.assign(new Error(message), { status: status === 401 || /invalid token/i.test(raw) ? 401 : status, raw });
}

async function query(q, variables = {}, token = null) {
    if (isDemo()) {
        // Read-only: a write never leaves (and is never queued: callers re-throw err.demo)
        if (isMutation(q)) { blocked(); throw demoBlockedError(); }
        // The fixtures answer what is the demo viewer's own; the rest is public AniList data, asked without a login
        const { answer } = await import('./demo-gql.js');
        const data = answer(q, variables);
        if (data) return data;
        token = null;
    }
    if (aniListOff) throw Object.assign(new Error('AniList isn’t answering right now'), { unavailable: true });
    if (isRateLimited()) throw rateLimitError();
    await takeRequestSlot();

    if (rateLimitRemaining <= 1 && Date.now() / 1000 < rateLimitReset) {
        const wait = (rateLimitReset - Date.now() / 1000) * 1000 + 500;
        await new Promise(r => setTimeout(r, wait));
    }

    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    // Without a limit a stalled request kept its buttons grey for good
    const res = await fetch(API_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: q, variables }),
        signal: AbortSignal.timeout(20000)
    }).catch(err => {
        if (err?.name !== 'TimeoutError') throw err;
        throw new Error('AniList took too long to answer. Try again in a moment.');
    });

    rateLimitRemaining = parseInt(res.headers.get('X-RateLimit-Remaining') || '90');
    rateLimitReset = parseInt(res.headers.get('X-RateLimit-Reset') || '0');

    if (res.status === 429) {
        markRateLimited(res.headers.get('Retry-After'));
        throw rateLimitError();
    }
    // AniList itself is down (2026-10-21: a 403 "temporarily disabled" page for a day, or a 5xx): not an
    // answer to this request. Changes wait in the queue, details come from TMDB (see aniListDown)
    if (res.status === 403 || res.status >= 500) {
        const body = await res.json().catch(() => null);
        if (!body?.errors && !body?.data) throw Object.assign(new Error('AniList isn’t answering right now'), { unavailable: true });
        if (body.errors) throw aniListError(body.errors[0], res.status);
        return body.data;
    }

    const json = await res.json();
    if (json.errors) throw aniListError(json.errors[0], res.status);
    aniListAnsweredAt = Date.now();
    return json.data;
}

// ===== While AniList is down (api/fallback.js) =====
// Details and search from TMDB, a VIP's own list from AniRoll's server. Never put in the cache: the next
// answer from AniList replaces them by itself.
let aniListAnsweredAt = 0;
const aniListDown = (err) => !err?.rateLimited && !err?.throttled
    && (err?.unavailable || err instanceof TypeError || err instanceof SyntaxError);
const isVip = () => { try { return localStorage.getItem('aniroll_vip') === '1'; } catch { return false; } };

async function fromServer(path, token, opts = {}) {
    if (isDemo()) return null; // AniRoll's server knows no demo viewer
    const res = await fetch(path, { ...opts, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) }, signal: AbortSignal.timeout(10000) });
    return res.ok ? res.json() : null;
}

// Your own entry for a show, from the list read last (this tab, this browser, or the copy on the server)
async function ownEntry(mediaId, token) {
    const me = accountId();
    if (!token || me === 'new') return null;
    let lists = knownMediaList(me, 'ANIME');
    if (!lists) lists = await getMediaList(me, 'ANIME', token).catch(() => null);
    const e = (lists || []).flatMap(l => l.entries || []).find(x => x.mediaId === mediaId);
    return e ? { id: e.id, status: e.status, score: e.score, progress: e.progress, repeat: e.repeat, notes: e.notes,
        updatedAt: e.updatedAt, startedAt: e.startedAt, completedAt: e.completedAt } : null;
}

async function fallbackMedia(id, token) {
    const data = await fromServer(`/api/fallback/media/${id}`, null).catch(() => null);
    if (!data?.media) return null;
    return { ...data.media, mediaListEntry: await ownEntry(id, token).catch(() => null) };
}

async function fallbackSearch(search, token) {
    const data = await fromServer(`/api/fallback/search?q=${encodeURIComponent(search)}`, null).catch(() => null);
    if (!data?.media) return null;
    const me = accountId();
    const own = new Map((knownMediaList(me, 'ANIME') || []).flatMap(l => l.entries || []).map(e => [e.mediaId, e]));
    data.media = data.media.map(m => {
        const e = own.get(m.id);
        return e ? { ...m, mediaListEntry: { id: e.id, status: e.status, score: e.score, progress: e.progress } } : m;
    });
    return data;
}

// After AniList answered with your own list: a copy goes to the server (VIPs), when it changed since the last one
function keepList(userId, type, lists, token) {
    if (!token || !isVip() || String(userId) !== String(accountId()) || Date.now() - aniListAnsweredAt > 60000) return;
    const entries = lists.flatMap(l => l.entries || []);
    const sig = `${entries.length}:${Math.max(0, ...entries.map(e => e.updatedAt || 0))}`;
    const key = `aniroll_list_kept_${type}`;
    try { if (localStorage.getItem(key) === sig) return; } catch { return; }
    fromServer(`/api/me/list?type=${type}`, token, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lists }) })
        .then(ok => { if (ok) localStorage.setItem(key, sig); })
        .catch(() => { /* next time */ });
}

const MEDIA_FRAGMENT = `
fragment mediaFields on Media {
    id
    idMal
    title { romaji english native userPreferred }
    coverImage { large extraLarge color }
    bannerImage
    format
    status
    episodes
    chapters
    volumes
    meanScore
    weightedScore
    popularity
    genres
    season
    seasonYear
    startDate { year month day }
    endDate { year month day }
    nextAiringEpisode { airingAt episode timeUntilAiring }
    mediaListEntry { id status score(format: POINT_100) progress repeat notes updatedAt startedAt { year month day } completedAt { year month day } }
    type
    description(asHtml: false)
    source
    duration
    countryOfOrigin
    isAdult
    trailer { id site }
}`;

// 18+ follows the account's own AniList settings (Anime & Manga there): nothing adult without "18+ content",
// then one switch each for search and browse, the quick search, and other people's activities.
// Logged out (or a viewer cached before these options existed) it stays out
export function adultOption(option = null) {
    const o = getState().user?.options;
    return !!o?.displayAdultContent && (!option || !!o[option]);
}

// The isAdult filter for a media query: false keeps 18+ out, true shows only 18+, left out shows both
function adultFilter(option) {
    return adultOption(option) ? {} : { isAdult: false };
}

const MEDIA_CARD_FRAGMENT = `
fragment mediaCard on Media {
    id
    title { userPreferred english romaji native }
    coverImage { large extraLarge color }
    format
    status
    episodes
    chapters
    meanScore
    season
    seasonYear
    nextAiringEpisode { episode timeUntilAiring airingAt }
    mediaListEntry { id status score(format: POINT_100) progress }
    type
    genres
    isAdult
}`;

// withPeople: AniList accounts whose name starts with the query come along as `people`, in the same request
export async function searchMedia(search, type = null, page = 1, perPage = 20, token = null, withPeople = false) {
    try {
        return await searchAniList(search, type, page, perPage, token, adultFilter('includeAdultContentInQuickSearch'), withPeople);
    } catch (err) {
        // TMDB knows no manga, and has one page of answers
        const fb = aniListDown(err) && type !== 'MANGA' && page === 1 ? await fallbackSearch(search, token) : null;
        if (fb) return fb;
        throw err;
    }
}

async function searchAniList(search, type, page, perPage, token, adult, withPeople) {
    // Account names have no spaces
    const people = withPeople && !/\s/.test(search);
    const data = await cachedQuery(`
        ${MEDIA_CARD_FRAGMENT}
        query ($search: String, $type: MediaType, $page: Int, $perPage: Int, $isAdult: Boolean, $people: Boolean!) {
            Page(page: $page, perPage: $perPage) {
                pageInfo { total currentPage lastPage hasNextPage }
                media(search: $search, type: $type, sort: [SEARCH_MATCH], isAdult: $isAdult) {
                    ...mediaCard
                }
            }
            people: Page(perPage: 10) @include(if: $people) {
                users(search: $search, sort: [SEARCH_MATCH]) { id name avatar { medium } }
            }
        }
    `, {
        search, page, perPage, people, ...adult,
        // Omit an unset type: AniList reads an explicit `type: null` as a filter and returns 0 hits
        ...(type ? { type } : {}),
    }, token);
    // AniList matches anywhere in the name
    const named = data.people?.users?.filter(u => u.name.toLowerCase().startsWith(search.toLowerCase())) || [];
    return { ...data.Page, people: named.slice(0, 3) };
}

// A studio and its anime, most popular first (the Studio page)
export async function getStudio(id, page = 1, token = null) {
    const data = await cachedQuery(`
        ${MEDIA_FRAGMENT}
        query ($id: Int, $page: Int) {
            Studio(id: $id) {
                id name isAnimationStudio
                media(page: $page, perPage: 30, sort: [POPULARITY_DESC]) {
                    pageInfo { hasNextPage total }
                    edges { isMainStudio node { ...mediaFields } }
                }
            }
        }
    `, { id, page }, token, TTL.discovery);
    return data.Studio;
}

// A voice actor's page (#/staff/<id>): who they are and the anime they voice, most popular first
export async function getStaff(id, page = 1, token = null) {
    const data = await cachedQuery(`
        ${MEDIA_FRAGMENT}
        query ($id: Int, $page: Int) {
            Staff(id: $id) {
                id name { full native } image { large } primaryOccupations homeTown
                height { initial { metric imperial } min { metric imperial } max { metric imperial } }
                dateOfBirth { year month day } dateOfDeath { year month day }
                characterMedia(page: $page, perPage: 30, sort: [POPULARITY_DESC]) {
                    pageInfo { hasNextPage total }
                    edges { characterRole characters { id name { full } } node { ...mediaFields } }
                }
            }
        }
    `, { id, page }, token, TTL.discovery);
    return data.Staff;
}

export async function getMedia(id, token = null) {
    try {
        return await getMediaFromAniList(id, token);
    } catch (err) {
        const fb = aniListDown(err) ? await fallbackMedia(id, token) : null;
        if (fb) return fb;
        throw err;
    }
}

async function getMediaFromAniList(id, token) {
    const data = await cachedQuery(`
        ${MEDIA_FRAGMENT}
        query ($id: Int) {
            Media(id: $id) {
                ...mediaFields
                recommendations(page: 1, perPage: 10, sort: [RATING_DESC]) {
                    nodes {
                        rating
                        mediaRecommendation { id title { userPreferred english romaji native } coverImage { large } meanScore format type episodes mediaListEntry { status } }
                    }
                }
                # Every studio with its role, in one field. Until the changelog of 23 Nov 2026 AniList answered a
                # second studios(...) with the first one's arguments; that is fixed, and one field is still all it takes
                studios { edges { isMain node { id name isAnimationStudio } } }
                relations { edges {
                    relationType(version: 2)
                    node { id title { userPreferred english romaji native } coverImage { large } format type status meanScore mediaListEntry { status } }
                }}
                characters(page: 1, perPage: 12, sort: [ROLE, RELEVANCE]) {
                    edges {
                        role
                        voiceActors(language: JAPANESE, sort: [RELEVANCE]) { id name { full } image { medium } }
                        node { id name { full } image { medium } }
                    }
                }
                reviews(page: 1, perPage: 5, sort: [RATING_DESC]) {
                    nodes { id summary rating ratingAmount score user { id name avatar { medium } } }
                }
                stats {
                    scoreDistribution { score amount }
                    statusDistribution { status amount }
                }
                tags { id name rank isMediaSpoiler isAdult }
                externalLinks { id url site icon color type language }
            }
        }
    `, { id }, token, TTL.media);
    return data.Media;
}

export async function getTrending(type = 'ANIME', page = 1, perPage = 20, token = null) {
    const data = await cachedQuery(`
        ${MEDIA_CARD_FRAGMENT}
        query ($type: MediaType, $page: Int, $perPage: Int) {
            Page(page: $page, perPage: $perPage) {
                media(type: $type, sort: [TRENDING_DESC], isAdult: false) { ...mediaCard }
            }
        }
    `, { type, page, perPage }, token, TTL.discovery);
    return data.Page.media;
}

// 50 shows a page; a busy season has more, the page asks for the next ones on demand -> { media, hasNext }
export async function getSeason(season, year, sort = 'POPULARITY_DESC', token = null, page = 1) {
    const data = await cachedQuery(`
        ${MEDIA_CARD_FRAGMENT}
        query ($season: MediaSeason, $year: Int, $sort: [MediaSort], $page: Int, $isAdult: Boolean) {
            Page(page: $page, perPage: 50) {
                pageInfo { hasNextPage }
                media(season: $season, seasonYear: $year, type: ANIME, sort: $sort, isAdult: $isAdult) { ...mediaCard }
            }
        }
    `, { season, year, sort: [sort], page, ...adultFilter('includeAdultContentInSearch') }, token, TTL.discovery);
    return { media: data.Page.media, hasNext: !!data.Page.pageInfo?.hasNextPage };
}

// variables.isAdult: true/false/left out (both), the page's 18+ switch; never 18+ without the account's "18+ content"
export async function browseMedia(variables, token = null) {
    if (!adultOption()) variables = { ...variables, isAdult: false };
    const data = await cachedQuery(`
        ${MEDIA_CARD_FRAGMENT}
        query (
            $page: Int, $perPage: Int, $type: MediaType, $sort: [MediaSort],
            $genre_in: [String], $tag_in: [String], $season: MediaSeason,
            $seasonYear: Int, $format: MediaFormat, $status: MediaStatus,
            $search: String, $year: String, $isAdult: Boolean
        ) {
            Page(page: $page, perPage: $perPage) {
                pageInfo { total currentPage lastPage hasNextPage }
                media(
                    type: $type, sort: $sort, genre_in: $genre_in, tag_in: $tag_in,
                    season: $season, seasonYear: $seasonYear, format: $format,
                    status: $status, search: $search, startDate_like: $year, isAdult: $isAdult
                ) { ...mediaCard }
            }
        }
    `, variables, token, TTL.discovery);
    return data.Page;
}

export async function getGenres() {
    const data = await cachedQuery(`{ GenreCollection }`, {}, null, TTL.genres);
    return data.GenreCollection;
}

// AniRoll shows every score out of 100. Lists come that way (score(format: POINT_100)), and so does
// every meanScore. The score distribution (statistics.*.scores) doesn't: for the 10 point, 5 star and
// smiley formats AniList sends it in the owner's own scale (checked 2026-09-27; 100 point and 10 point
// decimal come out of 100). Converted here, on a copy, so the cache keeps AniList's answer.
const DISTRIBUTION_TO_100 = { POINT_10: v => v * 10, POINT_5: v => v * 20, POINT_3: v => [0, 35, 60, 85][v] ?? v };

function scoresTo100(user) {
    const convert = DISTRIBUTION_TO_100[user?.mediaListOptions?.scoreFormat];
    if (!convert || !user.statistics) return user;
    const statistics = {};
    for (const [type, stats] of Object.entries(user.statistics)) {
        statistics[type] = stats?.scores ? { ...stats, scores: stats.scores.map(x => ({ ...x, score: convert(x.score) })) } : stats;
    }
    return { ...user, statistics };
}

export async function getViewer(token) {
    const data = await query(`
        query {
            Viewer {
                id name avatar { large medium } bannerImage
                about
                statistics {
                    anime {
                        count minutesWatched episodesWatched meanScore
                        genres(sort: [COUNT_DESC], limit: 10) { genre count meanScore minutesWatched }
                        tags(sort: [COUNT_DESC], limit: 10) { tag { name } count meanScore }
                        scores(sort: [MEAN_SCORE]) { score count meanScore }
                        formats(sort: [COUNT_DESC]) { format count }
                        statuses(sort: [COUNT_DESC]) { status count }
                        releaseYears(sort: [COUNT_DESC], limit: 10) { releaseYear count }
                        startYears(sort: [COUNT_DESC], limit: 10) { startYear count }
                        studios(sort: [COUNT_DESC], limit: 10) { studio { id name } count meanScore }
                    }
                    manga {
                        count chaptersRead volumesRead meanScore
                        genres(sort: [COUNT_DESC], limit: 10) { genre count meanScore chaptersRead }
                        scores(sort: [MEAN_SCORE]) { score count meanScore }
                        formats(sort: [COUNT_DESC]) { format count }
                        statuses(sort: [COUNT_DESC]) { status count }
                    }
                }
                options { titleLanguage displayAdultContent includeAdultContentInSearch includeAdultContentInQuickSearch displayAdultActivities profileColor }
                mediaListOptions {
                    scoreFormat
                    animeList { customLists sectionOrder }
                    mangaList { customLists sectionOrder }
                }
                unreadNotificationCount
                siteUrl
            }
        }
    `, {}, token);
    return scoresTo100(data.Viewer);
}

export async function getUserProfile(name, token = null) {
    const data = await cachedQuery(`
        query ($name: String) {
            User(name: $name) {
                id name avatar { large medium } bannerImage
                isFollowing isFollower isFollowRequested privacy
                about
                statistics {
                    anime {
                        count minutesWatched episodesWatched meanScore
                        genres(sort: [COUNT_DESC], limit: 10) { genre count meanScore minutesWatched }
                        scores(sort: [MEAN_SCORE]) { score count meanScore }
                        formats(sort: [COUNT_DESC]) { format count }
                        statuses(sort: [COUNT_DESC]) { status count }
                        studios(sort: [COUNT_DESC], limit: 10) { studio { id name } count meanScore }
                    }
                    manga {
                        count chaptersRead volumesRead meanScore
                        genres(sort: [COUNT_DESC], limit: 10) { genre count meanScore chaptersRead }
                    }
                }
                favourites {
                    anime(page: 1, perPage: 10) { nodes { id title { userPreferred english romaji native } coverImage { large } } }
                    manga(page: 1, perPage: 10) { nodes { id title { userPreferred english romaji native } coverImage { large } } }
                    characters(page: 1, perPage: 10) { nodes { id name { full } image { medium } } }
                }
                mediaListOptions { scoreFormat }
                siteUrl
            }
        }
    `, { name }, token, TTL.profile);
    return scoresTo100(data.User);
}

export async function getMediaList(userId, type = 'ANIME', token = null) {
    let lists;
    try {
        lists = await listFromAniList(userId, type, token);
    } catch (err) {
        // Your own list on a browser that never read it: the copy on the server (VIPs)
        const own = token && isVip() && String(userId) === String(accountId()) && aniListDown(err);
        const kept = own ? await fromServer(`/api/me/list?type=${type}`, token).catch(() => null) : null;
        if (!kept?.lists) throw err;
        lists = kept.lists;
    }
    knownLists.set(`${userId}:${type}`, lists);
    keepList(userId, type, lists, token);
    return lists;
}

async function listFromAniList(userId, type, token) {
    const data = await cachedQuery(`
        query ($userId: Int, $type: MediaType) {
            MediaListCollection(userId: $userId, type: $type, sort: [UPDATED_TIME_DESC]) {
                lists {
                    name
                    status
                    isCustomList
                    entries {
                        id
                        mediaId
                        status
                        score(format: POINT_100)
                        progress
                        progressVolumes
                        repeat
                        notes
                        startedAt { year month day }
                        completedAt { year month day }
                        updatedAt
                        media {
                            id idMal title { userPreferred english romaji native } coverImage { large extraLarge color } bannerImage
                            episodes chapters volumes format status duration
                            startDate { year month day }
                            nextAiringEpisode { episode timeUntilAiring airingAt }
                            meanScore genres
                        }
                    }
                }
            }
        }
    `, { userId, type }, token, TTL.lists);
    return data.MediaListCollection.lists;
}

// The last list read in this tab, without asking AniList: for answers that must be instant (the search
// overlay finds your own shows as you type). null until a page read the list once.
const knownLists = new Map();
export function knownMediaList(userId, type = 'ANIME') {
    return knownLists.get(`${userId}:${type}`) || null;
}

// Scores: always pass `scoreRaw` (0-100). `score` would be read in the user's own AniList format.
// mirror: false when the change came from Jellyfin itself (the player), which knows already
export async function saveMediaListEntry(variables, token, { queue = true, mirror = true } = {}) {
    const data = await queryOrQueue(variables, token, queue, `
        mutation (
            $mediaId: Int, $id: Int, $status: MediaListStatus, $scoreRaw: Int,
            $progress: Int, $progressVolumes: Int, $repeat: Int, $notes: String,
            $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput
        ) {
            SaveMediaListEntry(
                mediaId: $mediaId, id: $id, status: $status, scoreRaw: $scoreRaw,
                progress: $progress, progressVolumes: $progressVolumes,
                repeat: $repeat, notes: $notes,
                startedAt: $startedAt, completedAt: $completedAt
            ) {
                id mediaId status score(format: POINT_100) progress progressVolumes repeat notes
                startedAt { year month day }
                completedAt { year month day }
            }
        }
    `);
    // A change still queued for this entry (rate limited before) must not undo this one when it goes out
    // later: its progress, if not ahead of what was just saved, and the status that came with it are dropped
    const done = data.SaveMediaListEntry;
    if (queue && done?.id && variables.progress !== undefined) {
        const keys = [String(done.id), `media-${done.mediaId}`];
        const queued = loadPending();
        let changed = false;
        const kept = queued.filter(item => {
            if (!keys.includes(item.key) || item.vars?.progress === undefined || item.vars.progress > done.progress) return true;
            changed = true;
            const { progress, status, repeat, completedAt, ...rest } = item.vars;
            item.vars = { ...rest, id: done.id };
            delete item.vars.mediaId;
            item.key = String(done.id);
            return Object.keys(item.vars).length > 1;
        });
        if (changed) savePending(kept);
    }
    // The list in the cache is changed in place instead of read again: one full list less per save
    if (!patchListCache(data.SaveMediaListEntry)) clearCache('MediaListCollection');
    clearCache('Media(id');
    // The feed carries the viewer's own list entry per show, so refresh it — but keep the old
    // copy: deleting it left the Friends section with nothing when the refetch was throttled
    expireCache('activities(');
    expireCache('mediaList(userId_in');

    const saved = data.SaveMediaListEntry;

    // Mirror the new progress to Jellyfin — fire and forget, a failure never breaks the list update.
    // Only when this save set the progress: a new score or status leaves Jellyfin alone.
    if (mirror && saved?.mediaId && saved.progress && variables.progress !== undefined) {
        import('./jellyfin.js').then(m =>
            m.syncProgress(saved.progress, () => mediaForSync(saved.mediaId, token)));
    }

    return saved;
}

// A saved entry written into every cached MediaListCollection of this account that already holds it:
// its fields, and its place among the status lists (custom lists keep it where it is). false when a
// cached list lacks the entry (a new one): then the list has to be read again.
function patchListCache(saved) {
    if (!saved?.id) return false;
    const scope = `"scope":"user:${accountId()}"`;
    let ok = true;
    for (const [key, entry] of _cache) {
        if (!key.includes('MediaListCollection') || !key.includes(scope)) continue;
        const lists = entry.data?.MediaListCollection?.lists;
        const found = lists?.flatMap(l => l.entries).filter(e => e.id === saved.id) || [];
        if (!found.length) { ok = false; continue; }
        // A list of another type (manga vs anime) never holds this id: found is enough to know it is this one
        for (const e of found) {
            Object.assign(e, {
                status: saved.status, score: saved.score, progress: saved.progress, progressVolumes: saved.progressVolumes,
                repeat: saved.repeat, notes: saved.notes, startedAt: saved.startedAt, completedAt: saved.completedAt,
                updatedAt: Math.floor(Date.now() / 1000),
            });
        }
        const moving = found[0];
        let target = lists.find(l => !l.isCustomList && l.status === saved.status);
        for (const l of lists) {
            if (l.isCustomList || !l.status || l === target) continue;
            l.entries = l.entries.filter(e => e.id !== saved.id);
        }
        if (!target) {
            // The first entry with this status: a list for it, as AniList would answer
            target = { name: statusLabel(saved.status), status: saved.status, isCustomList: false, entries: [] };
            lists.push(target);
        }
        if (!target.entries.some(e => e.id === saved.id)) target.entries.unshift(moving);
        entry.ts = Date.now();
        idbSet(key, entry);
    }
    return ok;
}


// Runs the mutation; if AniList is rate limiting, or the device is offline, the change is queued and
// retried later (see setupPendingSaveRetry in js/app.js: every 5 minutes, and the moment it is back online)
async function queryOrQueue(variables, token, queue, mutation) {
    try {
        return await query(mutation, variables, token);
    } catch (err) {
        if (err?.demo) throw err; // the demo saves nothing, not even later
        // fetch fails with a TypeError when no answer came at all (Wi-Fi gone, a tunnel): kept, not lost
        if ((err instanceof TypeError || navigator.onLine === false) && queue) {
            queuePendingSave(variables);
            throw Object.assign(new Error('You are offline — change saved, AniRoll sends it once you are back'), { offline: true, queued: true });
        }
        if (err.unavailable && queue) {
            queuePendingSave(variables);
            throw Object.assign(new Error('AniList isn’t answering — change saved, AniRoll sends it once it’s back'), { offline: true, queued: true });
        }
        // Throttled by our own budget counts too, or the change would be lost
        if ((err.rateLimited || err.throttled) && queue) {
            queuePendingSave(variables);
            throw Object.assign(new Error('AniList is rate limiting — change saved, AniRoll retries it automatically'), { rateLimited: true, queued: true });
        }
        throw err;
    }
}

// What the Jellyfin matcher (js/player/library.js) needs to find the show and its season
async function mediaForSync(mediaId, token) {
    const data = await cachedQuery(`
        query ($id: Int) {
            Media(id: $id) {
                id format episodes seasonYear synonyms
                title { romaji english userPreferred } startDate { year }
            }
        }
    `, { id: mediaId }, token);
    return data.Media || null;
}

export function fuzzyToday() {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
}

// SaveMediaListEntry variables for a progress change, incl. status transitions and start/finish dates
export function progressVars(entry, progress, max) {
    const vars = { id: entry.id, progress };
    if (max && progress >= max) {
        vars.status = 'COMPLETED';
        if (entry.status === 'REPEATING') vars.repeat = (entry.repeat || 0) + 1;
        else if (!entry.completedAt?.year) vars.completedAt = fuzzyToday();
    } else if (progress > 0 && (entry.status === 'PLANNING' || entry.status === 'PAUSED')) {
        vars.status = 'CURRENT';
    }
    if (progress > 0 && entry.status !== 'REPEATING' && !entry.startedAt?.year) vars.startedAt = fuzzyToday();
    return vars;
}

// Uncached single-entry lookup, used for Watch Party sync (must always be fresh).
// `user` is either a user id (number) or a user name (string). Returns null if not on list.
export async function getUserMediaProgress(user, mediaId, token = null) {
    // Without a user filter AniList returns *someone's* entry — never allow that
    if (!user || !mediaId) throw new Error('getUserMediaProgress: user and mediaId are required');
    const vars = typeof user === 'number' ? { userId: user, mediaId } : { userName: user, mediaId };
    try {
        const data = await query(`
            query ($userId: Int, $userName: String, $mediaId: Int) {
                MediaList(userId: $userId, userName: $userName, mediaId: $mediaId) { id status progress repeat startedAt { year } completedAt { year } }
            }
        `, vars, token);
        return data.MediaList;
    } catch (err) {
        if (err.status === 404) return null;
        throw err;
    }
}

// Everyone's progress for one show in a SINGLE request (party member list).
// Missing entries are simply absent from the result.
export async function getMembersProgress(mediaId, userIds, token = null) {
    const ids = (userIds || []).filter(Boolean);
    if (!mediaId || !ids.length) return new Map();
    const data = await query(`
        query ($mediaId: Int, $users: [Int]) {
            Page(perPage: 50) {
                mediaList(mediaId: $mediaId, userId_in: $users) {
                    userId status progress
                }
            }
        }
    `, { mediaId, users: ids }, token);
    return new Map((data.Page?.mediaList || []).map(e => [e.userId, e]));
}

// `timeUntilAiring` is a snapshot and goes stale in the cache; `airingAt` is absolute.
// Prefer it so a cached card still shows the right countdown.
export function untilAiring(next) {
    if (!next) return null;
    if (next.airingAt) return Math.max(0, next.airingAt - Math.floor(Date.now() / 1000));
    return next.timeUntilAiring ?? null;
}

// Resolves up to 50 MAL ids per request → Map(malId → anilistId)
export async function resolveMalIds(malIds, type) {
    const result = new Map();
    for (let i = 0; i < malIds.length; i += 50) {
        const chunk = malIds.slice(i, i + 50);
        const data = await cachedQuery(`
            query ($ids: [Int], $type: MediaType) {
                Page(perPage: 50) { media(idMal_in: $ids, type: $type) { id idMal } }
            }
        `, { ids: chunk, type }, null, 24 * 60 * 60 * 1000);
        for (const m of data.Page.media || []) result.set(m.idMal, m.id);
    }
    return result;
}

// Your own list activities for one show since `since` (epoch seconds), newest first: what a Watch Party
// undo takes back. replyCount, so posts others already answered can be left alone.
export async function getOwnListActivities(userId, mediaId, since, token) {
    if (!userId || !mediaId) throw new Error('getOwnListActivities: userId and mediaId are required');
    const data = await query(`
        query ($userId: Int, $mediaId: Int, $since: Int) {
            Page(perPage: 50) {
                activities(userId: $userId, mediaId: $mediaId, type: ANIME_LIST, createdAt_greater: $since, sort: [ID_DESC]) {
                    ... on ListActivity { id createdAt status progress replyCount }
                }
            }
        }
    `, { userId, mediaId, since }, token);
    return (data.Page?.activities || []).filter(a => a?.id);
}

export async function deleteMediaListEntry(id, token) {
    const data = await query(`
        mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }
    `, { id }, token);
    clearCache('MediaListCollection');
    clearCache('Media(id');
    return data.DeleteMediaListEntry;
}

// Card data for AniList media links in text posts — every card of a feed page in one request
export async function getMediaCards(ids, token = null) {
    const unique = [...new Set(ids.map(Number).filter(Boolean))].sort((a, b) => a - b).slice(0, 50);
    if (!unique.length) return new Map();
    const data = await cachedQuery(`
        query ($ids: [Int]) {
            Page(perPage: 50) {
                media(id_in: $ids) {
                    id type format status season seasonYear meanScore
                    title { userPreferred english romaji native }
                    coverImage { large }
                }
            }
        }
    `, { ids: unique }, token, TTL.media);
    return new Map(data.Page.media.map(m => [m.id, m]));
}

// Replies of one activity — loaded only when someone opens the thread (1 request, cached briefly)
export async function getActivityReplies(id, token = null) {
    const replyFields = 'replies { id text createdAt likeCount isLiked user { id name avatar { medium } } }';
    const data = await cachedQuery(`
        query ($id: Int) {
            Activity(id: $id) {
                ... on TextActivity { id ${replyFields} }
                ... on ListActivity { id ${replyFields} }
            }
        }
    `, { id }, token, 2 * 60 * 1000);
    return data.Activity?.replies || [];
}

// One feed post, whatever its kind
const ACTIVITY_FIELDS = `
                    ... on TextActivity {
                        id type text userId
                        user { id name avatar { medium } }
                        likes { id name avatar { medium } }
                        likeCount isLiked createdAt replyCount
                    }
                    ... on ListActivity {
                        id type status progress
                        user { id name avatar { medium } }
                        media { id title { userPreferred english romaji native } coverImage { large } type format episodes chapters isAdult mediaListEntry { status progress } }
                        likes { id name avatar { medium } }
                        likeCount isLiked createdAt replyCount
                    }
`;

// Other people's 18+ list posts only with "18+ activities" on in AniList; your own always
function adultActivities(page) {
    if (adultOption('displayAdultActivities')) return page;
    const me = getState().user?.id;
    return { ...page, activities: (page.activities || []).filter(a => !a?.media?.isAdult || a.user?.id === me) };
}

export async function getActivityFeed(page = 1, isFollowing = true, token = null) {
    const data = await cachedQuery(`
        query ($page: Int, $isFollowing: Boolean) {
            Page(page: $page, perPage: 25) {
                pageInfo { total currentPage lastPage hasNextPage }
                activities(sort: [ID_DESC], isFollowing: $isFollowing, type_in: [TEXT, ANIME_LIST, MANGA_LIST]) {${ACTIVITY_FIELDS}                }
            }
        }
    `, { page, isFollowing }, token);
    return adultActivities(data.Page);
}

// How often people have rewatched shows, for the rewatch posts of one feed page: one request for
// every person and show on it (AniList's posts only say "rewatched"). Private lists stay out.
export async function getRewatchCounts(userIds, mediaIds, token = null) {
    if (!userIds.length || !mediaIds.length) return [];
    const data = await cachedQuery(`
        query ($users: [Int], $media: [Int]) {
            Page(perPage: 50) {
                mediaList(userId_in: $users, mediaId_in: $media) { userId mediaId status repeat }
            }
        }
    `, { users: userIds, media: mediaIds }, token, TTL.friends);
    return data.Page.mediaList || [];
}

export async function getFriendsMediaStatus(mediaId, userId, token) {
    try {
        const data = await cachedQuery(`
            query ($mediaId: Int!) {
                Page(perPage: 25) {
                    mediaList(mediaId: $mediaId, isFollowing: true, sort: [UPDATED_TIME_DESC]) {
                        user { id name avatar { medium } }
                        status score(format: POINT_100) progress
                        updatedAt
                    }
                }
            }
        `, { mediaId }, token, TTL.friends);
        return data.Page.mediaList || [];
    } catch (e) {
        console.warn('isFollowing query failed, using fallback:', e.message);
        // Who you follow changes rarely — worth keeping around
        const followData = await cachedQuery(`
            query ($userId: Int!) {
                Page(perPage: 50) {
                    following(userId: $userId) { id name avatar { medium } }
                }
            }
        `, { userId }, token, TTL.profile);

        // One request per friend — cap it so the fallback can't burn the rate limit
        const friends = (followData.Page.following || []).slice(0, 10);
        const results = await Promise.all(friends.map(async f => {
            try {
                const d = await query(`
                    query ($mediaId: Int!, $userId: Int!) {
                        MediaList(mediaId: $mediaId, userId: $userId) {
                            status score(format: POINT_100) progress updatedAt
                        }
                    }
                `, { mediaId, userId: f.id }, token);
                return d.MediaList ? { ...d.MediaList, user: f } : null;
            } catch (_) { return null; }
        }));
        return results.filter(Boolean);
    }
}

// What these people are watching right now, for the calendar: one request per 50 entries for all of them
export async function getFriendsWatching(userIds, token = null) {
    const rows = [];
    for (let page = 1; userIds.length && page <= 6; page++) {
        const data = await cachedQuery(`
            query ($users: [Int], $page: Int) {
                Page(page: $page, perPage: 50) {
                    pageInfo { hasNextPage }
                    mediaList(userId_in: $users, type: ANIME, status_in: [CURRENT, REPEATING]) { userId mediaId progress }
                }
            }
        `, { users: userIds, page }, token, TTL.friends);
        rows.push(...(data.Page.mediaList || []));
        if (!data.Page.pageInfo?.hasNextPage) break;
    }
    return rows;
}

export async function getFollowing(userId, page = 1, token = null) {
    const data = await cachedQuery(`
        query ($userId: Int!, $page: Int) {
            Page(page: $page, perPage: 25) {
                pageInfo { total currentPage lastPage hasNextPage }
                following(userId: $userId, sort: [USERNAME]) {
                    id name avatar { medium } bannerImage
                    statistics { anime { count minutesWatched episodesWatched meanScore } }
                }
            }
        }
    `, { userId, page }, token, TTL.profile);
    return data.Page;
}

// Who follows you, and who of them you follow back (AniList's mutualFollowers)
export async function getFollowers(userId, page = 1, token = null, mutual = false) {
    const field = mutual ? 'mutualFollowers' : 'followers';
    const data = await cachedQuery(`
        query ($userId: Int!, $page: Int) {
            Page(page: $page, perPage: 25) {
                pageInfo { total currentPage lastPage hasNextPage }
                ${field}(userId: $userId, sort: [USERNAME]) {
                    id name avatar { medium } bannerImage
                    statistics { anime { count minutesWatched episodesWatched meanScore } }
                }
            }
        }
    `, { userId, page }, token, TTL.profile);
    return { pageInfo: data.Page.pageInfo, users: data.Page[field] };
}

// Takes someone off your followers (they can follow you again)
export async function removeFollower(userId, token) {
    const { queued } = await socialOrQueue('removeFollower', { userId }, token);
    if (queued) return;
    clearFollowCaches();
}

// Replies to an activity. Drops the cached thread (the next open shows the reply) and marks
// the feeds stale for the new reply count, keeping them as fallback if the refetch fails.
// AniList down: the reply waits in the queue and comes back as a stand-in without an id (queued: true)
export async function postActivityReply(activityId, text, token, me = null) {
    const { data, queued } = await socialOrQueue('reply', { activityId, text }, token, `
        mutation ($activityId: Int, $text: String) {
            SaveActivityReply(activityId: $activityId, text: $text) {
                id text createdAt likeCount isLiked user { id name avatar { medium } }
            }
        }
    `);
    if (queued) return { id: 0, text, createdAt: Math.floor(Date.now() / 1000), likeCount: 0, isLiked: false, user: me, queued };
    clearCache('on TextActivity { id replies {');
    expireCache('activities(');
    return data.SaveActivityReply;
}

// Deletes one of your own posts. The feeds and profile posts are
// dropped from the cache, not kept as fallback: the deleted post must not come back from there
export async function deleteActivity(id, token) {
    const { data, queued } = await socialOrQueue('deleteActivity', { id }, token);
    clearCache('activities(');
    return queued || !!data.DeleteActivity?.deleted;
}

export async function deleteActivityReply(id, token) {
    const { data, queued } = await socialOrQueue('deleteReply', { id }, token);
    clearCache('on TextActivity { id replies {');
    expireCache('activities(');
    return queued || !!data.DeleteActivityReply?.deleted;
}

function clearFollowCaches() {
    for (const q of ['isFollowing isFollower', 'following(userId', 'followers(userId', 'mutualFollowers(userId']) clearCache(q);
}

// 'following', 'requested' (their account approves followers, and they have not answered yet) or 'none'
export function followState(user) {
    return user?.isFollowing ? 'following' : user?.isFollowRequested ? 'requested' : 'none';
}

// Their list and posts are only for followers they approved, and you are not one
export function followersOnly(user) {
    return user?.privacy === 'FOLLOWER_REQUESTS' && !user.isFollowing && String(user.id) !== String(accountId());
}

// Follows, asks to follow, unfollows or withdraws the request, whichever comes next after `state` -> the new state.
// An opposite press that still waits in the queue is taken back instead of sending both.
export async function changeFollow({ id: userId, privacy }, state, token) {
    const want = state === 'none';
    const waiting = takeQueued(['follow', 'cancelFollow'], userId);
    if (waiting) {
        const wanted = waiting.kind === 'follow' && waiting.vars.want;
        if (wanted !== want) return wanted ? 'none' : waiting.kind === 'cancelFollow' ? 'requested' : 'following';
    }
    if (state === 'requested') {
        const { queued } = await socialOrQueue('cancelFollow', { userId }, token);
        if (!queued) clearFollowCaches();
        return 'none';
    }
    const { data, queued } = await socialOrQueue('follow', { userId, want }, token,
        `mutation ($userId: Int) { ToggleFollow(userId: $userId) { id isFollowing isFollowRequested } }`);
    if (queued) return !want ? 'none' : privacy === 'FOLLOWER_REQUESTS' ? 'requested' : 'following';
    clearFollowCaches();
    expireCache('activities(');
    return followState(data.ToggleFollow);
}

// Follow requests: the ones waiting for your answer, or (sent) the ones you are waiting on. Not cached: they are
// answered elsewhere too
export async function getFollowRequests(page, token, sent = false) {
    const field = sent ? 'sentFollowRequests' : 'followRequests';
    const data = await query(`
        query ($page: Int) {
            Page(page: $page, perPage: 25) {
                pageInfo { hasNextPage }
                ${field} {
                    id name avatar { medium } privacy
                    statistics { anime { count episodesWatched meanScore } }
                }
            }
        }
    `, { page }, token);
    return { pageInfo: data.Page.pageInfo, users: data.Page[field] || [] };
}

export async function answerFollowRequest(userId, accept, token) {
    takeQueued(['approveFollow', 'declineFollow'], userId); // the last answer counts
    const { queued } = await socialOrQueue(accept ? 'approveFollow' : 'declineFollow', { userId }, token);
    if (!queued) clearFollowCaches();
}

// liked: whether it is liked now, for the answer while AniList is down (the toggle waits in the queue)
export async function toggleLike(id, type, token, liked = false) {
    const { data, queued } = await socialOrQueue('like', { id, type }, token, `
        mutation ($id: Int, $type: LikeableType) {
            ToggleLikeV2(id: $id, type: $type) {
                ... on ListActivity { id likeCount isLiked }
                ... on TextActivity { id likeCount isLiked }
            }
        }
    `);
    if (queued) return { id, isLiked: !liked, queued };
    return data.ToggleLikeV2;
}

// Reading does not mark anything read: the unread count comes along, so the newest ones can be told apart,
// and markNotificationsRead follows once they are on screen
export async function getNotifications(page = 1, token) {
    const data = await query(`
        query ($page: Int) {
            Viewer { unreadNotificationCount }
            Page(page: $page, perPage: 25) {
                pageInfo { total currentPage lastPage hasNextPage }
                notifications(resetNotificationCount: false) {
                    ... on AiringNotification {
                        id type animeId episode contexts
                        media { id title { userPreferred english romaji native } coverImage { large } }
                        createdAt
                    }
                    ... on FollowingNotification {
                        id type userId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on FollowRequestNotification {
                        id type userId pending
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on FollowRequestAcceptedNotification {
                        id type userId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on ActivityLikeNotification {
                        id type userId activityId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on ActivityReplyNotification {
                        id type userId activityId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on ActivityMentionNotification {
                        id type userId activityId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on ActivityReplySubscribedNotification {
                        id type userId activityId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on ActivityReplyLikeNotification {
                        id type userId activityId
                        user { id name avatar { medium } }
                        createdAt
                    }
                    ... on RelatedMediaAdditionNotification {
                        id type mediaId
                        media { id title { userPreferred english romaji native } coverImage { large } }
                        createdAt
                    }
                    ... on MediaDataChangeNotification {
                        id type mediaId reason
                        media { id title { userPreferred english romaji native } coverImage { large } }
                        createdAt
                    }
                }
            }
        }
    `, { page }, token);
    // Someone accepted you within a profile's cache lifetime: it may still say "Requested"
    if (data.Page.notifications?.some(n => n?.type === 'FOLLOW_REQUEST_ACCEPTED' && Date.now() - n.createdAt * 1000 < TTL.profile)) clearFollowCaches();
    return { ...data.Page, unread: data.Viewer?.unreadNotificationCount || 0 };
}

export async function markNotificationsRead(token) {
    await query(`query { Page(perPage: 1) { notifications(resetNotificationCount: true) { __typename } } }`, {}, token);
}

// AniList down: the post waits in the queue -> { id: null, queued: true }
export async function postTextActivity(text, token) {
    const { data, queued } = await socialOrQueue('post', { text }, token);
    if (queued) return { id: null, queued };
    // The post shows in the feed right away (the Watch Party post leads to Social straight after)
    expireCache('activities(');
    expireCache('mediaList(userId_in');
    return data.SaveTextActivity;
}

// Personal recommendations with a taste match (0-100).
// The match is built ONLY from the user's own scores, community recommendation votes and genre overlap —
// never from AniList's meanScore, so it can't be confused with (or echo) the global rating.
// Taste profile for the "% Match" (see taste.js): genres, tags and scores of the whole anime list.
// One request, shared by the detail panel and the recommendations. A save clears it with the
// other list caches, so the next match reflects the new score.
const _tasteProfiles = new Map();

function tasteData(userId, token) {
    return cachedQuery(`
        query ($userId: Int) {
            MediaListCollection(userId: $userId, type: ANIME) {
                lists { entries { score(format: POINT_100) status media { id genres tags { name rank } popularity studios(isMain: true) { nodes { name isAnimationStudio } } } } }
            }
        }
    `, { userId }, token, TTL.recommendations);
}

// The list as the taste query has it (score, status, genres, tags; no titles): enough for a taste match
// with someone (js/dna.js matchDna) at one request
export async function getTasteLists(userId, token = null) {
    return (await tasteData(userId, token)).MediaListCollection?.lists || [];
}

// The genres and tags of every show on the list (id -> { id, genres, tags }), from the same answer as the
// taste profile: no request of its own
export async function getListFeatures(userId, token = null) {
    const data = await tasteData(userId, token);
    return new Map((data.MediaListCollection?.lists || []).flatMap(l => l.entries).map(e => [e.media.id, e.media]));
}

export async function getTasteProfile(userId, token = null) {
    const data = await tasteData(userId, token);
    const hit = _tasteProfiles.get(userId);
    if (hit?.data === data) return hit.profile;
    const profile = buildTasteProfile((data.MediaListCollection?.lists || []).flatMap(l => l.entries));
    _tasteProfiles.set(userId, { data, profile });
    return profile;
}

export async function getRecommendations(userId, token) {
    const data = await cachedQuery(`
        query ($userId: Int) {
            Page(perPage: 25) {
                mediaList(userId: $userId, type: ANIME, status_in: [COMPLETED, CURRENT, REPEATING], sort: [SCORE_DESC, UPDATED_TIME_DESC]) {
                    score(format: POINT_100)
                    status
                    media {
                        id
                        title { userPreferred english romaji native }
                        genres
                        recommendations(perPage: 6, sort: RATING_DESC) {
                            nodes {
                                rating
                                mediaRecommendation { ...mediaCard tags { name rank isMediaSpoiler } }
                            }
                        }
                    }
                }
            }
        }
        ${MEDIA_CARD_FRAGMENT}
    `, { userId }, token, TTL.recommendations);

    const entries = data.Page?.mediaList || [];
    const scored = entries.filter(e => e.score > 0);
    const meanScore = scored.length ? scored.reduce((s, e) => s + e.score, 0) / scored.length : 70;
    const ownIds = new Set(entries.map(e => e.media.id));

    // How much the user liked a source show; unscored entries count as the user's average
    const likeWeight = (e) => ((e.score || meanScore) / 100) ** 2 * (e.status === 'CURRENT' ? 0.8 : 1);

    // Taste profile: genres weighted by how much the user liked each show
    const genreWeight = {};
    let genreTotal = 0;
    for (const e of entries) {
        const w = likeWeight(e);
        for (const g of e.media.genres || []) {
            genreWeight[g] = (genreWeight[g] || 0) + w;
            genreTotal += w;
        }
    }

    const candidates = new Map();
    for (const e of entries) {
        const w = likeWeight(e);
        for (const node of e.media.recommendations?.nodes || []) {
            const rec = node.mediaRecommendation;
            if (!rec || rec.isAdult || rec.mediaListEntry || ownIds.has(rec.id)) continue;
            const strength = w * Math.log1p(Math.max(node.rating || 0, 0));
            if (strength <= 0) continue;
            const c = candidates.get(rec.id) || { media: rec, strength: 0, because: null, topStrength: 0 };
            c.strength += strength; // recommended by several liked shows → stronger
            if (strength > c.topStrength) {
                c.topStrength = strength;
                c.because = e.media.title;
            }
            candidates.set(rec.id, c);
        }
    }

    const list = [...candidates.values()];
    if (!list.length) return [];
    for (const c of list) {
        c.fit = genreTotal ? (c.media.genres || []).reduce((s, g) => s + (genreWeight[g] || 0), 0) / genreTotal : 0;
    }
    const maxStrength = Math.max(...list.map(c => c.strength));
    const maxFit = Math.max(...list.map(c => c.fit)) || 1;
    for (const c of list) {
        // Ranking only: which shows get recommended, in which order
        c.rank = 0.6 * Math.sqrt(c.strength / maxStrength) + 0.4 * (c.fit / maxFit);
    }

    // The number on the card is the same taste match as in the detail panel, so a show never
    // shows two different percentages. Without a profile (tiny list) fall back to the ranking.
    const profile = await getTasteProfile(userId, token).catch(() => null);

    // "Not interested" (js/dismissed.js) stays out, here and in Roll
    const dismissed = dismissedIds();
    return list
        .filter(c => !dismissed.has(c.media.id))
        .sort((a, b) => b.rank - a.rank || b.strength - a.strength)
        .slice(0, 20)
        .map(c => ({
            media: c.media,
            match: tasteMatch(profile, c.media)?.match ?? Math.round(50 + 49 * c.rank),
            because: c.because,
        }));
}

const _kitsuCache = new Map();
const KITSU_TTL = 30 * 60 * 1000;

export async function getKitsuEpisodes(malId) {
    if (!malId) return null;
    const key = `kitsu_${malId}`;
    const hit = _kitsuCache.get(key);
    if (hit && Date.now() - hit.ts < KITSU_TTL) return hit.data;
    const idbHit = await idbGet(key);
    if (idbHit && Date.now() - idbHit.ts < KITSU_TTL) {
        _kitsuCache.set(key, idbHit);
        return idbHit.data;
    }

    try {
        const mappingRes = await fetch(`https://kitsu.io/api/edge/mappings?filter[externalSite]=myanimelist/anime&filter[externalId]=${malId}&include=item&fields[anime]=episodeCount,startDate,endDate,status`);
        if (!mappingRes.ok) return null;
        const mappingJson = await mappingRes.json();
        const animeData = mappingJson.included?.[0];
        if (!animeData) return null;

        const kitsuId = animeData.id;
        const epRes = await fetch(`https://kitsu.io/api/edge/anime/${kitsuId}/episodes?page[limit]=20&sort=number&fields[episodes]=number,airdate,seasonNumber`);
        if (!epRes.ok) return null;
        const epJson = await epRes.json();

        const result = {
            kitsuId,
            episodeCount: animeData.attributes?.episodeCount,
            startDate: animeData.attributes?.startDate,
            endDate: animeData.attributes?.endDate,
            status: animeData.attributes?.status,
            episodes: (epJson.data || []).map(ep => ({
                number: ep.attributes?.number,
                airdate: ep.attributes?.airdate,
            })).filter(ep => ep.airdate)
        };

        const entry = { data: result, ts: Date.now() };
        _kitsuCache.set(key, entry);
        idbSet(key, entry);
        return result;
    } catch {
        if (idbHit) return idbHit.data;
        return null;
    }
}

// IndexedDB persistence for cache
const IDB_NAME = 'aniroll_cache';
const IDB_STORE = 'entries';
const IDB_VERSION = 2;
const CACHE_VERSION = 8; // 8: lists carry isCustomList and the episode length

let _idbReady = null;
function openIdb() {
    if (!_idbReady) _idbReady = new Promise((resolve, reject) => {
        try {
            const req = indexedDB.open(IDB_NAME, IDB_VERSION);
            req.onupgradeneeded = (e) => {
                const db = req.result;
                if (e.oldVersion < 2) {
                    try { db.deleteObjectStore(IDB_STORE); } catch {}
                    db.createObjectStore(IDB_STORE);
                }
            };
            req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction(IDB_STORE, 'readwrite');
                const store = tx.objectStore(IDB_STORE);
                const vReq = store.get('__cache_version__');
                vReq.onsuccess = () => {
                    if (vReq.result !== CACHE_VERSION) {
                        store.clear();
                        store.put(CACHE_VERSION, '__cache_version__');
                    }
                    resolve(db);
                };
                vReq.onerror = () => resolve(db);
            };
            req.onerror = () => { _idbReady = null; reject(req.error); };
        } catch (e) { _idbReady = null; reject(e); }
    });
    return _idbReady;
}

async function idbGet(key) {
    try {
        const db = await openIdb();
        return new Promise((resolve) => {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const req = tx.objectStore(IDB_STORE).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch { return null; }
}

async function idbSet(key, value) {
    try {
        const db = await openIdb();
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(value, key);
    } catch { /* best effort */ }
}

// Several invalidations in a row (a save clears three or four patterns) become one pass over the keys
// only: a cursor over the values would read and decode every stored answer, up to 200 MB
let idbPatterns = null;
function idbDeleteMatching(pattern) {
    if (!idbPatterns) {
        idbPatterns = { list: [], done: null };
        idbPatterns.done = new Promise(resolve => queueMicrotask(async () => {
            const patterns = idbPatterns.list;
            idbPatterns = null;
            try {
                const db = await openIdb();
                await new Promise((done) => {
                    const tx = db.transaction(IDB_STORE, 'readwrite');
                    const store = tx.objectStore(IDB_STORE);
                    const req = store.openKeyCursor();
                    req.onsuccess = () => {
                        const cursor = req.result;
                        if (!cursor) return;
                        if (typeof cursor.key === 'string' && patterns.some(p => cursor.key.includes(p))) store.delete(cursor.primaryKey);
                        cursor.continue();
                    };
                    tx.oncomplete = tx.onerror = tx.onabort = () => done();
                });
            } catch { /* best effort */ }
            resolve();
        }));
    }
    idbPatterns.list.push(pattern);
    return idbPatterns.done;
}

async function idbEvict() {
    try {
        const db = await openIdb();
        const estimate = await navigator.storage?.estimate?.();
        const usage = estimate?.usage || 0;
        const IDB_MAX = 200 * 1024 * 1024;
        if (usage < IDB_MAX) return;

        // The oldest quarter by fetch time goes (the version marker stays)
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        const entries = [];
        const req = store.openCursor();
        req.onsuccess = () => {
            const cursor = req.result;
            if (cursor) {
                if (cursor.key !== '__cache_version__') entries.push([cursor.key, cursor.value?.ts || 0]);
                cursor.continue();
                return;
            }
            entries.sort((a, b) => a[1] - b[1]);
            for (const [key] of entries.slice(0, Math.max(1, Math.ceil(entries.length / 4)))) store.delete(key);
        };
    } catch { /* best effort */ }
}

export function getCurrentSeason() {
    const month = new Date().getMonth() + 1;
    if (month >= 1 && month <= 3) return 'WINTER';
    if (month >= 4 && month <= 6) return 'SPRING';
    if (month >= 7 && month <= 9) return 'SUMMER';
    return 'FALL';
}

export function getNextSeason(season, year) {
    const order = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];
    const idx = order.indexOf(season);
    if (idx === 3) return { season: 'WINTER', year: year + 1 };
    return { season: order[idx + 1], year };
}

export function getPrevSeason(season, year) {
    const order = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];
    const idx = order.indexOf(season);
    if (idx === 0) return { season: 'FALL', year: year - 1 };
    return { season: order[idx - 1], year };
}

export function getSeasonName(season) {
    const names = { WINTER: 'Winter', SPRING: 'Spring', SUMMER: 'Summer', FALL: 'Fall' };
    return names[season] || season;
}

export function formatMediaStatus(status) {
    const map = {
        FINISHED: 'Finished', RELEASING: 'Releasing', NOT_YET_RELEASED: 'Not Yet Released',
        CANCELLED: 'Cancelled', HIATUS: 'Hiatus'
    };
    return map[status] || status;
}

export function formatFormat(format) {
    const map = {
        TV: 'TV', TV_SHORT: 'TV Short', MOVIE: 'Movie', SPECIAL: 'Special',
        OVA: 'OVA', ONA: 'ONA', MUSIC: 'Music', MANGA: 'Manga',
        NOVEL: 'Novel', ONE_SHOT: 'One Shot'
    };
    return map[format] || format;
}

export function timeUntil(seconds) {
    if (seconds < 60) return '<1m';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
    return `${Math.floor(seconds / 86400)}d`;
}

export function timeAgo(timestamp) {
    const diff = Math.floor(Date.now() / 1000) - timestamp;
    if (diff < 60) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
    return new Date(timestamp * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
