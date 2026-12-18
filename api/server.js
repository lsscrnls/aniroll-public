const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const dnsCallback = require('dns');
const net = require('net');

const DATA_DIR = path.join(__dirname, 'data');
const PORT = 3001;
const ALLOWED_ORIGIN = 'https://aniroll.app';
const VIEWER_TTL_MS = 10 * 60 * 1000;
const ANILIST_URL = process.env.ANILIST_URL || 'https://graphql.anilist.co';

function ensureDataDir() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Every data file is written to a temporary file first and then renamed over the old one.
// A write that stops halfway (restart, full disk) leaves the old file intact instead of half
// a JSON document. mode: file permissions, e.g. 0o600 for anything holding a secret.
function writeFileAtomic(file, text, mode) {
    ensureDataDir();
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        // fsync before the rename: after a power cut the new name must not point at an empty file
        const fd = fs.openSync(tmp, 'w', mode);
        try {
            fs.writeSync(fd, text);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* never created */ }
        throw e;
    }
}

// Every data file is read once and then kept in memory: all requests share the same object.
// A handler that loads, waits for AniList or the request body, and saves afterwards therefore
// saves everyone's changes, not an old copy of the file that drops what happened meanwhile.
// Files written by other programs (maintenance.json) are not read through here.
const stores = new Map();

function writeJson(file, data, { mode, pretty = true } = {}) {
    writeFileAtomic(file, JSON.stringify(data, null, pretty ? 2 : 0), mode);
    stores.set(file, data);
}

// A missing file is empty. A file that cannot be parsed is moved aside, not treated as empty:
// the next save would otherwise overwrite it and every stored token or webhook would be gone.
// Any other read error (permissions, too many open files) throws for the same reason.
function readJson(file) {
    if (stores.has(file)) return stores.get(file);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT') {
            console.error(`cannot read ${path.basename(file)}: ${e.code}`);
            throw e;
        }
        text = null;
    }
    let data = {};
    if (text !== null) {
        try {
            data = JSON.parse(text);
        } catch {
            const aside = `${file}.corrupt-${Date.now()}`;
            try { fs.renameSync(file, aside); } catch { /* keep going with an empty store */ }
            console.error(`${path.basename(file)} was unreadable, moved to ${path.basename(aside)} - restore it from there or the backup`);
        }
    }
    stores.set(file, data);
    return data;
}

// ===== AniRoll for Discord in the Chrome Web Store =====
// Chrome's own update check answers with the published version; asked at most every 30 minutes
const CHROME_EXTENSION_ID = 'hmhmljkgppjpmmoodiboockbboniipcj';
let chromeStore = { at: 0, version: null, pending: null };
async function chromeStoreVersion() {
    if (Date.now() - chromeStore.at < 30 * 60 * 1000) return chromeStore.version;
    chromeStore.pending ||= (async () => {
        try {
            const url = `https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3&prodversion=140.0&x=${encodeURIComponent(`id=${CHROME_EXTENSION_ID}&uc`)}`;
            const xml = await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
            const m = xml.match(/<updatecheck\b[^>]*\bversion="(\d+(?:\.\d+){0,3})"/);
            chromeStore = { at: Date.now(), version: m ? m[1] : null, pending: null };
        } catch {
            // Unreachable: keep the last answer, ask again in 5 minutes
            chromeStore = { at: Date.now() - 25 * 60 * 1000, version: chromeStore.version, pending: null };
        }
        return chromeStore.version;
    })();
    return chromeStore.pending;
}

// ===== Jellyfin config, stored per AniList account =====
// Holds the user's own Jellyfin API key, so the connection follows the account to any
// device instead of living in one browser. File is written with owner-only permissions.
const JF_FILE = path.join(__dirname, 'data', 'jellyfin.json');

// ===== Share pages (/a/<id>) =====
// Link previews (Discord, Twitter, ...) never see the part after "#", so a shared anime
// needs a real URL that the server answers. This server is blocked from querying AniList,
// so the browser publishes the few display fields when someone shares a title and we only
// keep them. Unknown ids fall back to the generic AniRoll preview.
const SHARE_FILE = path.join(__dirname, 'data', 'share.json');
const SHARE_MAX = 3000;
const SITE = 'https://aniroll.app';

function loadShare() {
    return readJson(SHARE_FILE);
}

// Previews from someone without a confirmed account only get a small corner of the store, and
// they go first when it is full: anyone can post them, so they must not push out real ones.
const SHARE_UNVERIFIED_MAX = 300;

function saveShare(all) {
    const oldestFirst = (ids) => ids.sort((a, b) => (all[a].savedAt || 0) - (all[b].savedAt || 0));
    const unverified = oldestFirst(Object.keys(all).filter(id => !all[id].verified));
    unverified.slice(0, Math.max(0, unverified.length - SHARE_UNVERIFIED_MAX)).forEach(id => delete all[id]);
    const ids = Object.keys(all);
    if (ids.length > SHARE_MAX) {
        // Drop unconfirmed previews first, then the least recently shared ones
        ids.sort((a, b) => (!!all[a].verified - !!all[b].verified) || ((all[a].savedAt || 0) - (all[b].savedAt || 0)))
            .slice(0, ids.length - SHARE_MAX)
            .forEach(id => delete all[id]);
    }
    writeJson(SHARE_FILE, all, { pretty: false });
}

function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sharePage(entry, id) {
    const route = entry && entry.type === 'MANGA' ? 'manga' : 'anime';
    const target = id ? `/#/${route}/${id}` : '/';
    const title = entry ? `${entry.title} · AniRoll` : 'AniRoll';
    const description = entry
        ? entry.description
        : 'Your AniList with watch parties, a random pick for what to watch next, recommendations and an airing calendar.';
    // Portrait covers look better as a thumbnail than as a stretched banner
    const image = entry && entry.cover ? entry.cover : `${SITE}/og-image-v4.jpg`;
    const card = entry && entry.cover ? 'summary' : 'summary_large_image';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<meta property="og:site_name" content="AniRoll">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(entry ? entry.title : 'AniRoll')}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE}${id ? `/a/${id}` : '/'}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta name="twitter:card" content="${card}">
<meta name="twitter:title" content="${escapeHtml(entry ? entry.title : 'AniRoll')}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(image)}">
<meta name="theme-color" content="#d13438">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${target}">
<style>body{background:#0a0a0a;color:#fff;font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}a{color:#d13438}</style>
</head>
<body>
<p>Opening <a href="${target}">${escapeHtml(entry ? entry.title : 'AniRoll')}</a> …</p>
</body>
</html>`;
}

// A shared Anime DNA: "<name> is The Simulcaster", the card as a large image, then the profile, where
// a signed-in visitor sees how well they match
function dnaPage(name, entry) {
    const target = `/#/user/${encodeURIComponent(name)}`;
    const title = entry ? `${entry.name} is ${entry.type}` : `${name}'s Anime DNA`;
    const description = `${entry && entry.line ? `${entry.line} ` : ''}See your own Anime DNA on AniRoll, and how well your tastes match.`;
    const image = entry ? `${SITE}/share/dna/${encodeURIComponent(entry.name)}/card?v=${entry.savedAt}` : `${SITE}/og-image-v4.jpg`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)} · AniRoll</title>
<meta property="og:site_name" content="AniRoll">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE}/d/${encodeURIComponent(name)}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(image)}">
<meta name="theme-color" content="#d13438">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${target}">
<style>body{background:#0a0a0a;color:#fff;font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}a{color:#d13438}</style>
</head>
<body>
<p>Opening <a href="${target}">${escapeHtml(title)}</a> …</p>
</body>
</html>`;
}

// A watch party invite's preview: "<host> is hosting a Watch Party · <show> · Episode N", the cover
// `stamp`: the link's ?s=<show>-<episode>, echoed in og:url so a scraper keys the preview by it too
function partyPage(host, info, stamp = '') {
    const target = `/#/watchparty?host=${encodeURIComponent(host)}`;
    const title = info ? `${info.hostName} is hosting a Watch Party` : `${host}'s Watch Party`;
    const description = info
        ? `${info.title}${info.episode ? ` · at episode ${info.episode}` : ''}${info.members ? ` · ${info.members} watching` : ''}. Join and your episode counter follows along.`
        : 'Watch anime together: join and your AniList follows the host episode by episode.';
    const image = info && /^https:\/\/s4\.anilist\.co\//.test(info.cover) ? info.cover : `${SITE}/og-image-v4.jpg`;
    const card = info && info.cover ? 'summary' : 'summary_large_image';
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)} · AniRoll</title>
<meta property="og:site_name" content="AniRoll">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${SITE}/w/${encodeURIComponent(host)}${stamp ? `?s=${stamp}` : ''}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta name="twitter:card" content="${card}">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(image)}">
<meta name="theme-color" content="#d13438">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${escapeHtml(target)}">
<style>body{background:#0a0a0a;color:#fff;font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}a{color:#d13438}</style>
</head>
<body>
<p>Opening <a href="${escapeHtml(target)}">${escapeHtml(title)}</a> …</p>
</body>
</html>`;
}

function html(res, code, body, cache = 'public, max-age=300') {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': cache });
    res.end(body);
}

// Maintenance switch: a file every client polls, so all browsers and devices go quiet at
// once (background polling lives in the browsers, not here). Written by scripts/aniroll-maintenance.sh.
const MAINT_FILE = path.join(__dirname, 'data', 'maintenance.json');

function readMaintenance() {
    try {
        const m = JSON.parse(fs.readFileSync(MAINT_FILE, 'utf8'));
        return m && m.maintenance ? m : null;
    } catch { return null; }
}

// Per-account values synced across devices (see "/api/me/state")
const USER_STATE_FILE = path.join(DATA_DIR, 'user-state.json');
// Anime DNA cards (js/dna.js): the picture someone shares, drawn by their browser, kept one per account
// (data/dna/<id>.jpg) with who it belongs to and what it says (dna.json, by lowercase name)
const DNA_DIR = path.join(DATA_DIR, 'dna');
const DNA_FILE = path.join(DATA_DIR, 'dna.json');
const DNA_MAX_BYTES = 600 * 1024;
const USER_STATE_NAME = /^[a-z]{1,16}$/;
const USER_STATE_MAX_KEYS = 16;
// 16 KB: the per-show audio and subtitle choices ("tracks", js/pages/play.js) are the biggest value
const USER_STATE_MAX_BYTES = 16 * 1024;

function loadJellyfin() {
    return readJson(JF_FILE);
}

function saveJellyfin(all) {
    writeJson(JF_FILE, all, { mode: 0o600 });
}

// The Jellyfin API key is the user's own credential, so it is encrypted at rest: a copy of
// the data volume (backup, snapshot) is useless without JF_SECRET, which lives outside it.
// There is no fallback key next to the data: without JF_SECRET the server does not start.
const JF_SECRET = process.env.JF_SECRET || '';
if (JF_SECRET.length < 32) {
    console.error('JF_SECRET must be set (32+ characters): it encrypts the stored Jellyfin keys and AniList tokens');
    process.exit(1);
}
const jfKey = crypto.createHash('sha256').update(JF_SECRET).digest();
const jfSecret = () => jfKey;

function sealWith(key, plain) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}

function openWith(key, payload) {
    const [ivB64, tagB64, dataB64] = String(payload).split('.');
    if (!ivB64 || !tagB64 || !dataB64) return null;
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
        return null; // wrong or rotated key
    }
}

const encryptSecret = (plain) => sealWith(jfSecret(), plain);
const decryptSecret = (payload) => openWith(jfSecret(), payload);

// The AniList logins kept for passkeys have a key of their own (2026-10-22, the owner's wish): a file on the VPS
// only root can reach, mounted read-only into the container (never an environment variable, which `docker
// inspect` shows), and one copy on the owner's PC. Not in the data volume, not in its backups. Without it,
// passkeys are off; the Jellyfin key never stands in for it.
const PASSKEY_KEY_FILE = process.env.PASSKEY_KEY_FILE || '/run/secrets/aniroll-passkey';
let passkeyKey = null;
try {
    const raw = fs.readFileSync(PASSKEY_KEY_FILE, 'utf8').trim();
    if (raw.length >= 32) passkeyKey = crypto.createHash('sha256').update('aniroll passkey logins v1:' + raw).digest();
} catch { /* no file: passkeys are off */ }
if (!passkeyKey) console.error(`No passkey key in ${PASSKEY_KEY_FILE}: passkeys are off`);
const passkeySeal = passkeyKey ? (plain) => sealWith(passkeyKey, plain) : null;
const passkeyOpen = passkeyKey ? (payload) => openWith(passkeyKey, payload) : null;

// One account's entry with the API key decrypted; older plaintext entries are migrated
function jfEntry(all, key) {
    const raw = all[key];
    if (!raw) return null;

    if (raw.apiKey && !raw.apiKeyEnc) {
        raw.apiKeyEnc = encryptSecret(raw.apiKey);
        delete raw.apiKey;
        saveJellyfin(all);
    }

    const apiKey = raw.apiKeyEnc ? decryptSecret(raw.apiKeyEnc) : null;
    if (!apiKey) return { broken: true };
    const { apiKeyEnc, ...rest } = raw;
    return { ...rest, apiKey };
}

// ===== Background sync: AniRoll updates AniList while the user's tab is closed =====
// Only with the user's consent (Settings, or the dialog when joining a Watch Party). The
// AniList token is encrypted exactly like the Jellyfin key. AniList blocks this server now
// and then, so every failed write is kept and retried — and the browser catches up anyway.
const TOKEN_FILE = path.join(__dirname, 'data', 'tokens.json');
const HOOK_FILE = path.join(__dirname, 'data', 'jfhooks.json');
const JF_PENDING_FILE = path.join(__dirname, 'data', 'jfpending.json');
// Override only for the local test run (tools/api-test), which needs more than a real user
const SERVER_BUDGET_PER_MIN = Number(process.env.ANILIST_BUDGET_PER_MIN) || 30;
const ANILIST_PAUSE_MS = 5 * 60 * 1000;

function loadPrivate(file) {
    return readJson(file);
}

function savePrivate(file, all) {
    writeJson(file, all, { mode: 0o600 });
}

function bearerToken(req) {
    const auth = String(req.headers['authorization'] || '');
    return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function storedToken(userId) {
    const entry = loadPrivate(TOKEN_FILE)[String(userId)];
    return entry ? decryptSecret(entry.tokenEnc) : null;
}

function forgetToken(userId) {
    const all = loadPrivate(TOKEN_FILE);
    if (!all[String(userId)]) return;
    delete all[String(userId)];
    savePrivate(TOKEN_FILE, all);
}

class SyncError extends Error {
    constructor(code, message) {
        super(message || code);
        this.code = code; // no-token | invalid | unreachable | busy | private | error
    }
}

let serverCalls = [];
let anilistPausedUntil = 0;

// ===== AniList rate limits, for the admin page =====
// AniList limits per IP: the server's own calls (background sync, sign-in checks) have their own limit, and
// every browser its own. Browsers report when they get paused (POST /api/ratelimit). Kept for a day, in memory.
const LIMIT_KEEP_MS = 24 * 60 * 60 * 1000;
let limitEvents = [];             // { at, kind: 'sync' | 'verify' | 'browser', status }
const browserLimits = new Map();  // hashed IP -> paused until
function noteLimit(kind, status) {
    const now = Date.now();
    limitEvents = limitEvents.filter(e => now - e.at < LIMIT_KEEP_MS).slice(-300);
    limitEvents.push({ at: now, kind, status: Number(status) || 0 });
}
function rateLimitStats(now = Date.now()) {
    for (const [ip, until] of browserLimits) if (until <= now) browserLimits.delete(ip);
    const day = limitEvents.filter(e => now - e.at < LIMIT_KEEP_MS);
    const last = (kind) => day.filter(e => e.kind === kind).at(-1)?.at || 0;
    const count = (kind, ms = LIMIT_KEEP_MS) => day.filter(e => e.kind === kind && now - e.at < ms).length;
    return {
        syncPausedFor: Math.max(0, anilistPausedUntil - now),
        verifyPausedFor: Math.max(0, verifyPausedUntil - now),
        browsersPausedNow: browserLimits.size,
        serverCallsLastMin: serverCalls.filter(t => now - t < 60000).length,
        serverBudget: SERVER_BUDGET_PER_MIN,
        hour: { sync: count('sync', 3600000), verify: count('verify', 3600000), browser: count('browser', 3600000) },
        day: { sync: count('sync'), verify: count('verify'), browser: count('browser') },
        last: { sync: last('sync'), verify: last('verify'), browser: last('browser') },
        recent: day.slice(-8).reverse(),
    };
}

// userId: act as that user (needs their stored token); null: anonymous read
async function anilist(query, variables, userId = null, token = userId ? storedToken(userId) : null) {
    if (userId && !token) throw new SyncError('no-token');
    if (Date.now() < anilistPausedUntil) throw new SyncError('unreachable');
    const now = Date.now();
    serverCalls = serverCalls.filter(t => now - t < 60000);
    if (serverCalls.length >= SERVER_BUDGET_PER_MIN) throw new SyncError('busy');
    serverCalls.push(now);

    let res, body;
    try {
        res = await fetch(ANILIST_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                ...(token ? { Authorization: 'Bearer ' + token } : {}),
            },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(8000),
        });
        body = await res.json().catch(() => null);
    } catch {
        throw new SyncError('unreachable');
    }
    const errors = (body && body.errors) || [];
    if (res.status === 401 || errors.some(e => e.status === 401 || /invalid token/i.test(e.message || ''))) {
        if (userId) forgetToken(userId);
        throw new SyncError('invalid');
    }
    if (res.status === 403 || res.status === 429 || res.status >= 500 || !body) {
        anilistPausedUntil = Date.now() + ANILIST_PAUSE_MS;
        noteLimit('sync', res.status);
        throw new SyncError('unreachable');
    }
    return body; // { data, errors } — a 404 error just means "no list entry"
}

// ===== Whom a viewer follows (for "/api/calendar/shared" and "/api/friends/live") =====
// Read with the viewer's own login (without one, AniList leaves out whom an account with follow requests follows,
// and such accounts in anyone's list), from the server's own budget, kept FOLLOWING_KEEP_MS per viewer:
// Map(id -> { name, avatar })
const FOLLOWING_KEEP_MS = 15 * 60 * 1000;
const followingCache = new Map(); // viewerId -> { at, users }
const FOLLOWING_QUERY = `query ($userId: Int!, $page: Int) {
    Page(page: $page, perPage: 50) { pageInfo { hasNextPage } following(userId: $userId) { id name avatar { medium } } }
}`;
async function followingOf(viewerId, token) {
    const hit = followingCache.get(viewerId);
    if (hit && Date.now() - hit.at < FOLLOWING_KEEP_MS) return hit.users;
    const users = new Map();
    for (let page = 1; page <= 4; page++) {
        const body = await anilist(FOLLOWING_QUERY, { userId: viewerId, page }, null, token);
        const p = body?.data?.Page;
        for (const u of p?.following || []) users.set(u.id, { name: str(u.name, 40), avatar: str(u.avatar?.medium, 300) });
        if (!p?.pageInfo?.hasNextPage) break;
    }
    followingCache.set(viewerId, { at: Date.now(), users });
    if (followingCache.size > 500) followingCache.delete(followingCache.keys().next().value);
    return users;
}

// ===== Anime DNA to try on the landing page, without logging in =====
// The server reads the list (one AniList request, from its own budget), the browser draws the DNA (js/dna.js).
// Each visitor gets DNA_TRIES per DNA_KEEP_MS. Only a keyed hash of the address is kept, and only that long:
// the address itself is never written anywhere. Names that do not exist or are private cost nothing.
// While the server's own calls reach DNA_CLOSE_AT in the last minute (or AniList paused it), trying is off.
const DNA_TRY_FILE = path.join(DATA_DIR, 'dnatry.json');
const DNA_KEEP_MS = 36 * 60 * 60 * 1000;
const DNA_TRIES = 1;
const DNA_CLOSE_AT = 12;
const dnaKey = crypto.createHash('sha256').update('dna-try:' + (JF_SECRET || crypto.randomBytes(32).toString('hex'))).digest();
const DNA_QUERY = `query ($name: String) {
    MediaListCollection(userName: $name, type: ANIME) {
        user { name }
        lists { entries {
            status score(format: POINT_100) progress repeat
            startedAt { year month day } completedAt { year month day }
            media { id title { userPreferred english romaji } coverImage { large } format episodes duration
                startDate { year month day } meanScore genres popularity tags { name rank }
                studios(isMain: true) { nodes { name isAnimationStudio } } }
        } }
    }
}`;

const dnaHash = (req) => crypto.createHmac('sha256', dnaKey).update(clientIp(req)).digest('hex').slice(0, 32);
function dnaTries(now = Date.now()) {
    const all = readJson(DNA_TRY_FILE);
    let changed = false;
    for (const [hash, times] of Object.entries(all)) {
        const kept = (Array.isArray(times) ? times : []).filter(t => now - t < DNA_KEEP_MS);
        if (kept.length !== (times || []).length) changed = true;
        if (kept.length) all[hash] = kept; else delete all[hash];
    }
    if (changed) writeJson(DNA_TRY_FILE, all, { mode: 0o600, pretty: false });
    return all;
}
function dnaOpen(now = Date.now()) {
    return now >= anilistPausedUntil && serverCalls.filter(t => now - t < 60000).length < DNA_CLOSE_AT;
}

async function handleDnaTry(req, res) {
    const now = Date.now();
    const hash = dnaHash(req);
    const used = (dnaTries(now)[hash] || []);
    const left = Math.max(0, DNA_TRIES - used.length);
    const again = used.length ? used[0] + DNA_KEEP_MS : 0;
    if (req.method === 'GET') return json(res, 200, { open: dnaOpen(now), left, again: left ? 0 : again });
    if (req.method !== 'POST') return json(res, 405, { error: 'method' });
    const body = await readBody(req);
    const name = str(body.name, 40).trim();
    if (!/^[A-Za-z0-9_-]{2,20}$/.test(name)) return json(res, 400, { error: 'name' });
    // Typing names in a loop to probe who exists is held back too (in memory, a minute)
    if (overLimit('dna-try', clientIp(req), 8, 60000)) return json(res, 429, { error: 'slow-down' });
    if (!left) return json(res, 429, { error: 'used', again });
    if (!dnaOpen(now)) return json(res, 503, { error: 'busy' });
    let answer, hidden;
    try {
        answer = await anilist(DNA_QUERY, { name });
        hidden = (answer.errors || []).some(e => /private/i.test(e.message || ''));
        // AniList says "User not found" for a list only approved followers can see, as for a name nobody has
        if (!answer.data?.MediaListCollection && !hidden) {
            hidden = !!(await anilist('query ($name: String) { User(name: $name) { id } }', { name })).data?.User;
        }
    } catch (e) {
        return json(res, 503, { error: 'busy', code: e.code });
    }
    const list = answer.data?.MediaListCollection;
    if (!list) return json(res, 404, { error: hidden ? 'private' : 'not-found' });
    const all = dnaTries(Date.now());
    all[hash] = [...(all[hash] || []), Date.now()];
    writeJson(DNA_TRY_FILE, all, { mode: 0o600, pretty: false });
    json(res, 200, { name: list.user?.name || name, lists: list.lists || [], left: left - 1 });
}

function fuzzyToday() {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
}

const listCache = new Map(); // userId -> { at, entries }

const REWATCH_GAP_MS = 12 * 60 * 60 * 1000;

// Moves one list entry to `target`: forward only, capped at the episode count.
// Rewatches (`rewatch`: 'party' when watching along with a party, 'jellyfin' for playback):
//  - REPEATING moves forward; the last episode completes it and counts one rewatch
//  - COMPLETED: a party turns it into REPEATING at the host's episode. Jellyfin only on episode 1
//    (one favourite episode must not start a rewatch); a movie or one-episode title watched
//    again counts a rewatch, at most once per 12h (a resumed session must not count twice)
async function moveForward(userId, mediaId, target, { rewatch = null } = {}) {
    const read = await anilist(`query ($userId: Int, $mediaId: Int) {
        MediaList(userId: $userId, mediaId: $mediaId) { status progress repeat updatedAt startedAt { year } media { episodes } }
    }`, { userId, mediaId }, userId);
    const entry = read.data && read.data.MediaList;
    const errors = read.errors || [];
    if (!entry && errors.some(e => e.status !== 404)) throw new SyncError('error', errors[0].message);

    let episodes = entry && entry.media ? entry.media.episodes : null;
    if (!entry) {
        const m = await anilist('query ($id: Int) { Media(id: $id) { episodes } }', { id: mediaId });
        episodes = m.data && m.data.Media ? m.data.Media.episodes : null;
    }
    const capped = episodes ? Math.min(target, episodes) : target;
    const current = entry ? entry.progress || 0 : 0;
    const vars = { mediaId };

    if (entry && entry.status === 'REPEATING') {
        if (capped <= current) return { progress: current, changed: false };
        vars.progress = capped;
        if (episodes && capped >= episodes) {
            vars.status = 'COMPLETED';
            vars.repeat = (entry.repeat || 0) + 1;
        }
    } else if (entry && entry.status === 'COMPLETED' && rewatch) {
        const recent = entry.updatedAt && Date.now() - entry.updatedAt * 1000 < REWATCH_GAP_MS;
        if (episodes === 1) {
            if (recent) return { progress: current, changed: false, reason: 'completed' };
            vars.repeat = (entry.repeat || 0) + 1;
        } else if (rewatch === 'party' ? (!episodes || capped < episodes) : capped === 1) {
            vars.status = 'REPEATING';
            vars.progress = capped;
        } else {
            return { progress: current, changed: false, reason: 'completed' };
        }
    } else {
        const completed = entry && entry.status === 'COMPLETED';
        if (capped <= current) return { progress: current, changed: false, reason: completed ? 'completed' : null };
        vars.progress = capped;
        if (episodes && capped >= episodes) {
            vars.status = 'COMPLETED';
            vars.completedAt = fuzzyToday();
        } else if (!entry || entry.status !== 'CURRENT') {
            vars.status = 'CURRENT';
        }
        if (!entry || !entry.startedAt || !entry.startedAt.year) vars.startedAt = fuzzyToday();
    }

    const write = await anilist(`mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus, $repeat: Int,
            $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput) {
        SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status, repeat: $repeat,
            startedAt: $startedAt, completedAt: $completedAt) { progress status repeat }
    }`, vars, userId);
    const saved = write.data && write.data.SaveMediaListEntry;
    if (!saved) throw new SyncError('error', ((write.errors || [])[0] || {}).message || 'Write failed');
    // Matching only needs which shows are on the list, so re-read it only when one was added
    if (!entry) listCache.delete(String(userId));
    return { progress: saved.progress, status: saved.status, repeat: saved.repeat, changed: true, rewatch: saved.status === 'REPEATING' || vars.repeat !== undefined };
}

// ===== Jellyfin webhook: live "now watching" and instant tracking =====
// The Jellyfin Webhook plugin posts playback events here. The secret in the URL identifies
// the AniList account; nothing else is taken on trust from the request.
const TRACK_AT = 0.9;
const HOOK_TEMPLATE = '{"event":"{{NotificationType}}","itemId":"{{ItemId}}","type":"{{ItemType}}",'
    + '"name":"{{Name}}","series":"{{SeriesName}}","season":"{{SeasonNumber}}","episode":"{{EpisodeNumber}}",'
    + '"episodeEnd":"{{EpisodeNumberEnd}}","year":"{{Year}}","position":"{{PlaybackPositionTicks}}",'
    + '"runtime":"{{RunTimeTicks}}","paused":"{{IsPaused}}","completed":"{{PlayedToCompletion}}",'
    + '"device":"{{DeviceName}}","deviceId":"{{DeviceId}}","client":"{{ClientName}}","userId":"{{UserId}}"}';
const MEDIA_FIELDS = 'id episodes format seasonYear startDate { year } synonyms title { romaji english native userPreferred } coverImage { large }';

const nowPlaying = new Map(); // userId -> Map(deviceId|itemId -> session)
const jfRecent = new Map(); // userId -> last tracked items
const hookSeen = new Map(); // userId -> time of the last event
const hookHits = new Map();

function hookOwner(secret) {
    if (!/^[a-f0-9]{48}$/.test(secret)) return null;
    const entry = loadPrivate(HOOK_FILE)[secret];
    return entry ? entry.userId : null;
}

function hookOf(userId) {
    const all = loadPrivate(HOOK_FILE);
    return Object.keys(all).find(secret => all[secret].userId === userId) || null;
}

function hookInfo(userId) {
    const secret = hookOf(userId);
    return {
        enabled: !!secret,
        secret: secret || null,
        url: secret ? `${SITE}/api/jellyfin/hook/${secret}` : null,
        template: HOOK_TEMPLATE,
        background: !!loadPrivate(TOKEN_FILE)[String(userId)],
        lastEventAt: hookSeen.get(userId) || null,
    };
}

// Handlebars in the plugin HTML-escapes every value
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(value) {
    return String(value).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, code) => {
        const c = code.toLowerCase();
        if (c.startsWith('#x')) return String.fromCodePoint(parseInt(c.slice(2), 16));
        if (c.startsWith('#')) return String.fromCodePoint(parseInt(c.slice(1), 10));
        return NAMED_ENTITIES[c] || m;
    });
}

function hookField(body, name, max = 300) {
    return decodeEntities(str(body[name], max * 3)).trim().slice(0, max);
}

const normTitle = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// "Mob Psycho 100 II" -> { base: 'mobpsycho100', season: 2 }: AniList names some sequels with a Roman numeral
// at the end, Jellyfin keeps them as season 2 of one series. II to X in capitals only, so a word never counts
const ROMAN_SEASONS = { II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10 };
// "Jujutsu Kaisen 2nd Season" -> { base: 'jujutsukaisen', season: 2 }  (same rule as js/jellyfin.js)
function splitSeason(title) {
    const t = String(title || '');
    const m = t.match(/(?:\b(\d+)(?:st|nd|rd|th)\s+season\b|\bseason\s+(\d+)\b|\bpart\s+(\d+)\b|\bS(\d+)\b)/i);
    if (m) return { base: normTitle(t.slice(0, m.index)), season: Number(m[1] || m[2] || m[3] || m[4]) };
    const r = t.match(/\s(II|III|IV|V|VI|VII|VIII|IX|X)$/);
    if (r) return { base: normTitle(t.slice(0, r.index)), season: ROMAN_SEASONS[r[1]] };
    return { base: normTitle(t), season: 1 };
}

// "False Memory (2026)" -> { title: 'False Memory', year: 2026 }. AniList adds the year when
// two entries share a name; the Jellyfin folder may or may not carry it.
function splitYear(title) {
    const m = String(title || '').match(/^(.*\S)\s*\((\d{4})\)$/);
    return m ? { title: m[1], year: Number(m[2]) } : { title: String(title || ''), year: null };
}

const mediaYear = (media) => media.seasonYear || (media.startDate && media.startDate.year) || null;
const nearYear = (a, b) => !a || !b || Math.abs(a - b) <= 1;

// Strict on purpose: a wrong guess would move someone's list forward on the wrong show.
// A year in either title has to agree; otherwise the name alone decides, and matchItem
// picks between entries that share a name.
function mediaMatches(media, info) {
    const titles = [media.title && media.title.romaji, media.title && media.title.english,
        media.title && media.title.userPreferred, ...(media.synonyms || [])].filter(Boolean).map(splitYear);
    if (info.type === 'Movie') {
        const movie = splitYear(info.name);
        const name = normTitle(movie.title);
        const year = movie.year || info.year;
        return media.format === 'MOVIE' && nearYear(year, mediaYear(media))
            && titles.some(t => nearYear(t.year, year) && normTitle(t.title) === name);
    }
    const show = splitYear(info.series);
    const series = normTitle(show.title);
    const season = info.season === null || info.season === undefined ? 1 : info.season;
    if (!series || season === 0) return false; // specials never count
    return titles.some(({ title: t, year }) => {
        if (!nearYear(year, show.year || info.year)) return false;
        const wanted = splitSeason(t);
        if (normTitle(t) === series) return season === 1 || season === wanted.season;
        // Jellyfin keeps one series with seasons, AniList one entry per season
        return wanted.season > 1 && wanted.base === series && season === wanted.season;
    });
}

// Several entries can share a name ("False Memory" 2020 with 1 episode, its 2026 sequel with 7):
// the episode has to fit, then the year decides. Either one failing makes the entry a doubtful
// pick (negative), so matchItem looks for a better one before settling for it.
function matchFit(media, info) {
    let fit = 0;
    const episode = info.episodeEnd || info.episode;
    if (info.type !== 'Movie' && episode && media.episodes) fit += episode <= media.episodes ? 2 : -4;
    const year = splitYear(info.type === 'Movie' ? info.name : info.series).year || info.year;
    if (year && mediaYear(media)) fit += nearYear(year, mediaYear(media)) ? 1 : -3;
    return fit;
}

// Neither the episode nor the year fits: certainly another show of the same name
const WRONG_SHOW = -7;

const bestFit = (candidates, info) => candidates
    .map((c, i) => ({ ...c, fit: matchFit(c.media, info), i }))
    .filter(c => c.fit > WRONG_SHOW)
    .sort((a, b) => b.fit - a.fit || a.i - b.i)[0] || null;

const STATUS_RANK = { CURRENT: 0, REPEATING: 0, PLANNING: 1, PAUSED: 1, COMPLETED: 2, DROPPED: 2 };

async function listEntries(userId) {
    const hit = listCache.get(String(userId));
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.entries;
    const body = await anilist(`query ($userId: Int) {
        MediaListCollection(userId: $userId, type: ANIME) { lists { entries { status progress media { ${MEDIA_FIELDS} } } } }
    }`, { userId }, storedToken(userId) ? userId : null);
    const lists = body.data && body.data.MediaListCollection && body.data.MediaListCollection.lists;
    if (!lists) throw new SyncError('private', ((body.errors || [])[0] || {}).message || 'List not readable');
    const entries = lists.flatMap(l => l.entries || [])
        .sort((a, b) => (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3));
    listCache.set(String(userId), { at: Date.now(), entries });
    return entries;
}

function matchResult(media, entry) {
    return {
        mediaId: media.id,
        title: (media.title && (media.title.userPreferred || media.title.romaji)) || '',
        cover: (media.coverImage && media.coverImage.large) || '',
        episodes: media.episodes || null,
        onList: !!entry,
    };
}

// A Jellyfin series the user linked to an AniList entry by hand (account state "jflinks", written by
// the browser): { "<series>|<season>": [mediaId, offset] }. offset: Jellyfin episodes before the
// entry's first ("Part 2" filed as episodes 13–24 of season 1 has 12)
function linkFor(userId, info) {
    if (info.type !== 'Episode') return null;
    let links = null;
    try { links = (readJson(USER_STATE_FILE)[String(userId)] || {}).jflinks; } catch { return null; }
    if (!links || typeof links !== 'object') return null;
    const key = `${normTitle(splitYear(info.series).title)}|${info.season === null || info.season === undefined ? 1 : info.season}`;
    const link = links[key];
    return Array.isArray(link) && Number.isInteger(link[0]) ? { mediaId: link[0], offset: Math.max(0, parseInt(link[1], 10) || 0) } : null;
}

// The user's own list first; a show not on it yet — or one whose entry does not fit the
// episode or year — is looked up (exact title only)
async function matchItem(userId, info) {
    const entries = await listEntries(userId);
    // A hand link first, then the browser's library check (TVDB ids, api/animemap.js), then titles
    const link = linkFor(userId, info) || animeMap.libraryMatch(userId, info);
    if (link) {
        const entry = entries.find(e => e.media && e.media.id === link.mediaId) || null;
        let media = entry && entry.media;
        if (!media) {
            const body = await anilist(`query ($id: Int) { Media(id: $id) { ${MEDIA_FIELDS} } }`, { id: link.mediaId });
            media = body.data && body.data.Media;
        }
        if (media) return { ...matchResult(media, entry), offset: link.offset };
    }
    const own = entries.filter(e => e.media && mediaMatches(e.media, info)).map(e => ({ media: e.media, entry: e }));
    let best = bestFit(own, info);
    if (best && best.fit >= 0) return matchResult(best.media, best.entry);

    const searches = info.type === 'Movie'
        ? [splitYear(info.name).title]
        : [splitYear(info.series).title, info.season > 1 ? `${splitYear(info.series).title} season ${info.season}` : null];
    const found = [...own];
    for (const search of searches.filter(Boolean)) {
        const body = await anilist(`query ($search: String) {
            Page(perPage: 10) { media(search: $search, type: ANIME) { ${MEDIA_FIELDS} } }
        }`, { search });
        for (const m of (body.data && body.data.Page && body.data.Page.media) || []) {
            if (!mediaMatches(m, info) || found.some(c => c.media.id === m.id)) continue;
            found.push({ media: m, entry: entries.find(e => e.media && e.media.id === m.id) || null });
        }
        best = bestFit(found, info);
        if (best && best.fit >= 0) break;
    }
    return best ? matchResult(best.media, best.entry) : { error: 'not-found' };
}

function userSessions(userId) {
    let sessions = nowPlaying.get(userId);
    if (!sessions) {
        sessions = new Map();
        nowPlaying.set(userId, sessions);
    }
    const now = Date.now();
    for (const [key, s] of sessions) {
        const idle = now - s.updatedAt;
        if ((s.stoppedAt && now - s.stoppedAt > 3 * 60 * 1000)
            || (!s.paused && !s.stoppedAt && idle > 2 * 60 * 1000)
            || idle > 45 * 60 * 1000) sessions.delete(key);
    }
    return sessions;
}

function pushRecent(userId, item) {
    jfRecent.set(userId, [item, ...(jfRecent.get(userId) || [])].slice(0, 10));
}

function addPending(userId, item) {
    const all = loadPrivate(JF_PENDING_FILE);
    const key = String(userId);
    // A later episode of the same show replaces the earlier one
    const list = (all[key] || []).filter(p => !(item.mediaId && p.mediaId === item.mediaId && p.target <= item.target));
    list.push({ id: crypto.randomBytes(6).toString('hex'), at: Date.now(), ...item });
    all[key] = list.slice(-50);
    savePrivate(JF_PENDING_FILE, all);
}

function removePending(userId, ids) {
    const all = loadPrivate(JF_PENDING_FILE);
    const key = String(userId);
    if (!all[key]) return;
    all[key] = all[key].filter(p => !ids.includes(p.id));
    if (!all[key].length) delete all[key];
    savePrivate(JF_PENDING_FILE, all);
}

function updatePending(userId, id, patch) {
    const all = loadPrivate(JF_PENDING_FILE);
    const item = (all[String(userId)] || []).find(p => p.id === id);
    if (!item) return;
    Object.assign(item, patch);
    savePrivate(JF_PENDING_FILE, all);
}

function pickInfo(s) {
    return { type: s.type, name: s.name, series: s.series, season: s.season, episode: s.episode, episodeEnd: s.episodeEnd, year: s.year };
}

async function resolveMatch(userId, session) {
    if (session.match && (session.match.mediaId || session.match.error === 'not-found')) return session.match;
    // A failed lookup (AniList busy) is retried at most once a minute
    if (!session.matching && session.matchTriedAt && Date.now() - session.matchTriedAt < 60000) return session.match || null;
    if (!session.matching) {
        session.matchTriedAt = Date.now();
        session.matching = matchItem(userId, pickInfo(session))
            .catch(e => ({ error: e.code || 'error' }))
            .then(m => { session.match = m; session.matching = null; return m; });
    }
    return session.matching;
}

async function trackSession(userId, session) {
    const match = session.match && session.match.mediaId ? session.match : null;
    // A linked series may start the entry later than its episode 1 (offset): Jellyfin 14 is AniList 2
    const target = session.type === 'Movie' ? 1 : (session.episodeEnd || session.episode) - ((match && match.offset) || 0);
    if (!target || target < 1) return;
    session.tracked = 'saving';
    if (!match) {
        if (session.match && session.match.error === 'not-found') {
            session.tracked = 'unmatched';
            pushRecent(userId, { title: session.series || session.name, episode: target, type: session.type, status: 'unmatched', at: Date.now() });
            return;
        }
        // Lookup failed for now — keep the raw item, the retry loop resolves it later
        session.tracked = 'pending';
        addPending(userId, { mediaId: null, target, title: session.series || session.name, info: pickInfo(session) });
        pushRecent(userId, { title: session.series || session.name, episode: target, type: session.type, status: 'pending', at: Date.now() });
        return;
    }
    const base = { title: match.title, mediaId: match.mediaId, cover: match.cover, episode: target, type: session.type };
    try {
        const r = await moveForward(userId, match.mediaId, target, { rewatch: 'jellyfin' });
        session.tracked = r.changed ? 'saved' : (r.reason === 'completed' ? 'completed' : 'already');
        session.rewatch = !!r.rewatch;
        // entryStatus/repeat let the Watch Party follow without reading AniList again
        pushRecent(userId, { ...base, status: session.tracked, rewatch: session.rewatch, progress: r.progress,
            entryStatus: r.status, repeat: r.repeat, at: Date.now() });
    } catch (e) {
        session.tracked = 'pending';
        addPending(userId, { mediaId: match.mediaId, target, title: match.title, type: session.type });
        pushRecent(userId, { ...base, status: e.code === 'no-token' || e.code === 'invalid' ? 'waiting' : 'pending', at: Date.now() });
    }
}

// The webhook plugin sends every user's playback to a destination unless "select your user" was
// ticked. Events of someone else (a friend on the same server) must not move this account along.
// Templates from before the user field send nothing to compare: those are let through as before.
// The hook remembers its Jellyfin user (jfUser), so the filter keeps working when the account's stored
// Jellyfin config is gone or unreadable (Disconnect): it used to let everyone through then. A hook that
// never knew one (no config ever) takes the first user it hears from.
function hookUserMatches(userId, eventUser, secret) {
    const norm = (v) => String(v || '').replace(/-/g, '').toLowerCase();
    if (!norm(eventUser) || /^\{\{/.test(eventUser)) return true;
    let own = null;
    try { own = jfEntry(loadJellyfin(), String(userId)); } catch { /* unreadable: the hook's own below */ }
    const hooks = loadPrivate(HOOK_FILE);
    const hook = hooks[secret];
    const bind = (jfUser) => { if (hook && hook.jfUser !== jfUser) { hook.jfUser = jfUser; savePrivate(HOOK_FILE, hooks); } };
    if (own && norm(own.userId)) {
        const ok = norm(own.userId) === norm(eventUser);
        if (ok) bind(norm(own.userId));
        return ok;
    }
    if (hook?.jfUser) return hook.jfUser === norm(eventUser);
    bind(norm(eventUser));
    return true;
}

async function handleJellyfinEvent(userId, body, secret) {
    const event = hookField(body, 'event', 40);
    const type = hookField(body, 'type', 20);
    const itemId = hookField(body, 'itemId', 64);
    if (!/^Playback(Start|Progress|Stop)$/.test(event) || !['Episode', 'Movie'].includes(type) || !itemId) return;
    if (!hookUserMatches(userId, hookField(body, 'userId', 64), secret)) return;
    hookSeen.set(userId, Date.now());

    const num = (name) => {
        const n = parseInt(hookField(body, name, 20), 10);
        return Number.isFinite(n) ? n : null;
    };
    const sessions = userSessions(userId);
    const key = `${hookField(body, 'deviceId', 100)}|${itemId}`;
    let session = sessions.get(key);
    if (!session) {
        session = {
            key, itemId, type, startedAt: Date.now(),
            name: hookField(body, 'name'), series: hookField(body, 'series'),
            season: num('season'), episode: num('episode'), episodeEnd: num('episodeEnd'), year: num('year'),
        };
        sessions.set(key, session);
    }
    Object.assign(session, {
        position: num('position') || session.position || 0,
        runtime: num('runtime') || session.runtime || 0,
        paused: /^true$/i.test(hookField(body, 'paused', 8)),
        device: hookField(body, 'device', 100),
        client: hookField(body, 'client', 100),
        updatedAt: Date.now(),
    });
    if (event === 'PlaybackStart') session.stoppedAt = null;
    if (event === 'PlaybackStop') session.stoppedAt = Date.now();

    await resolveMatch(userId, session);

    const ratio = session.runtime > 0 ? session.position / session.runtime : 0;
    const finished = ratio >= TRACK_AT
        || (event === 'PlaybackStop' && /^true$/i.test(hookField(body, 'completed', 8)));
    if (finished && !session.tracked) await trackSession(userId, session);
}

async function retryPending() {
    const all = loadPrivate(JF_PENDING_FILE);
    for (const key of Object.keys(all)) {
        const userId = Number(key);
        for (const item of all[key]) {
            if (Date.now() - item.at > 7 * 24 * 60 * 60 * 1000) {
                removePending(userId, [item.id]);
                continue;
            }
            if (item.triedAt && Date.now() - item.triedAt < 2 * 60 * 1000) continue;
            try {
                let mediaId = item.mediaId;
                let title = item.title;
                if (!mediaId && item.info) {
                    const m = await matchItem(userId, item.info);
                    if (!m.mediaId) {
                        removePending(userId, [item.id]);
                        pushRecent(userId, { title, episode: item.target, type: item.info.type, status: 'unmatched', at: Date.now() });
                        continue;
                    }
                    mediaId = m.mediaId;
                    title = m.title;
                    updatePending(userId, item.id, { mediaId, title });
                }
                // Without server access the browser applies it on the next visit
                if (!storedToken(userId)) continue;
                const r = await moveForward(userId, mediaId, item.target, { rewatch: 'jellyfin' });
                removePending(userId, [item.id]);
                pushRecent(userId, { title, mediaId, episode: item.target, type: item.type || (item.info ? item.info.type : 'Episode'),
                    status: r.changed ? 'saved' : (r.reason === 'completed' ? 'completed' : 'already'),
                    rewatch: !!r.rewatch, progress: r.progress, entryStatus: r.status, repeat: r.repeat, at: Date.now() });
            } catch (e) {
                updatePending(userId, item.id, { triedAt: Date.now() });
                if (e.code === 'unreachable' || e.code === 'busy') return;
            }
        }
    }
}

function publicSession(s) {
    const match = s.match && s.match.mediaId ? s.match : null;
    return {
        type: s.type, itemId: s.itemId, name: s.name, series: s.series, season: s.season, episode: s.episode, episodeEnd: s.episodeEnd,
        position: s.position, runtime: s.runtime, paused: !!s.paused, stopped: !!s.stoppedAt,
        device: s.device, client: s.client, updatedAt: s.updatedAt, tracked: s.tracked || null, rewatch: !!s.rewatch,
        match: match ? { mediaId: match.mediaId, title: match.title, cover: match.cover, episodes: match.episodes } : null,
        unmatched: s.match && !match ? s.match.error : null,
    };
}

// nginx is the only way in (the container listens on 127.0.0.1), so X-Real-IP is trustworthy.
// An IPv6 address counts per /64: one connection usually owns the whole block, so counting single
// addresses would let anyone step around every limit.
function clientIp(req) {
    const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
    if (!ip.includes(':') || ip.startsWith('::ffff:')) return ip;
    const [head, tail] = ip.split('::');
    const left = head ? head.split(':') : [];
    const right = tail !== undefined && tail ? tail.split(':') : [];
    const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    return groups.slice(0, 4).map(g => (g || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// Sliding one-window counter per bucket and key; true once `max` hits are used up
const rateHits = new Map();

function overLimit(bucket, key, max, windowMs) {
    const id = bucket + ':' + key;
    const now = Date.now();
    const recent = (rateHits.get(id) || []).filter(t => now - t < windowMs);
    if (recent.length >= max) {
        rateHits.set(id, recent);
        return true;
    }
    recent.push(now);
    rateHits.set(id, recent);
    if (rateHits.size > 10000) sweepRateHits();
    return false;
}

// Drops only counters whose hits are all older than the longest window. Clearing everything at
// once would also reset the global AniList check cap, which is exactly what must hold under load.
const RATE_KEEP_MS = 10 * 60 * 1000;
function sweepRateHits() {
    const now = Date.now();
    for (const [id, hits] of rateHits) {
        if (!hits.length || now - hits[hits.length - 1] > RATE_KEEP_MS) rateHits.delete(id);
    }
}
// Counters name addresses: they leave memory soon after their window, not only under load
setInterval(sweepRateHits, RATE_KEEP_MS).unref();

// ===== AniList token check =====
// AniList regularly blocks requests from this server (403 "temporarily disabled").
// "unreachable" therefore never locks anyone out — the host key still protects the party.
// But anyone could cause that block on purpose by sending random tokens, each one a request
// to AniList. So rejected tokens are remembered, and lookups are capped per IP and in total;
// over the cap the answer is "limited", which — unlike "unreachable" — trusts nobody.
const viewerCache = new Map();
const rejectedTokens = new Map();
const VERIFY_PER_IP_PER_MIN = 10;
// Leaves room for the background sync (30/min) while AniList throttles this server to ~30-60/min
const VERIFY_PER_MIN = 20;
// Once AniList refuses, it is not asked again for a while: while blocked, tokens never get
// cached, and every guest heartbeat would otherwise cost a lookup and run into the caps.
// Shortened only for the local test run (tools/api-test).
const VERIFY_PAUSE_MS = Number(process.env.VERIFY_PAUSE_MS) || 60 * 1000;
let verifyPausedUntil = 0;

function tokenHash(token) {
    return token ? crypto.createHash('sha256').update(token).digest('hex') : '';
}

// Tokens AniList confirmed before, by hash (never the token itself), kept in data/ for a month: when AniList
// is down for a day (2026-10-21), Jellyfin, parties and seats keep working for everyone it knew. Only asked
// when AniList cannot be: a token it refuses is refused as before. A passkey sign-in (api/passkeys.js) puts
// the token it hands back in here too.
const KNOWN_FILE = path.join(DATA_DIR, 'known-viewers.json');
const KNOWN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const KNOWN_MAX = 5000;
const knownViewers = new Map(Object.entries(readJson(KNOWN_FILE)));
let knownWrite = null;
function saveKnownViewers() {
    // Many confirmations in a row cost one write
    if (knownWrite) return;
    knownWrite = setTimeout(() => {
        knownWrite = null;
        writeJson(KNOWN_FILE, Object.fromEntries(knownViewers), { pretty: false, mode: 0o600 });
    }, 5000);
}
function rememberViewer(hash, viewer) {
    if (!hash || !viewer?.id) return;
    const old = knownViewers.get(hash);
    const v = { id: viewer.id, name: str(viewer.name, 40), avatar: { medium: str(viewer.avatar?.medium, 500) } };
    // Written once a day per token at most
    if (old && old.v.name === v.name && Date.now() - old.at < 24 * 60 * 60 * 1000) return;
    knownViewers.delete(hash);
    knownViewers.set(hash, { v, at: Date.now() });
    while (knownViewers.size > KNOWN_MAX) knownViewers.delete(knownViewers.keys().next().value);
    saveKnownViewers();
}
function knownViewer(hash) {
    const hit = knownViewers.get(hash);
    return hit && Date.now() - hit.at < KNOWN_TTL_MS ? hit.v : null;
}
function forgetKnownViewers(userId) {
    let changed = false;
    for (const [hash, hit] of knownViewers) if (hit.v.id === userId) { knownViewers.delete(hash); changed = true; }
    if (changed) saveKnownViewers();
}

let verifyStatus = 0; // the last answer's HTTP status, for the rate-limit log
async function verifyViewer(req) {
    const token = bearerToken(req);
    if (!token) return { status: 'missing' };
    // The browser demo mode signs in with the fake token "demo": refused here, before any cache, rate-limit
    // count or AniList call, so a demo visitor costs nothing and leaves nothing behind
    if (token.toLowerCase() === 'demo') return { status: 'invalid' };
    // AniList tokens are JWTs; anything else is refused here, so no odd header can make the
    // lookup itself fail and pass for "AniList unreachable"
    if (token.length > 4096 || !/^[A-Za-z0-9_.~+/=-]+$/.test(token)) return { status: 'invalid' };

    const hit = viewerCache.get(token);
    if (hit && Date.now() - hit.ts < VIEWER_TTL_MS) return { status: 'ok', viewer: hit.viewer };
    const hash = tokenHash(token);
    const rejectedAt = rejectedTokens.get(hash);
    if (rejectedAt && Date.now() - rejectedAt < VIEWER_TTL_MS) return { status: 'invalid' };
    const known = knownViewer(hash);
    if (Date.now() < verifyPausedUntil) return known ? { status: 'ok', viewer: known, known: true } : { status: 'unreachable' };

    // Over a cap, a token AniList confirmed before keeps its account, as in an outage: random tokens from a
    // couple of addresses can fill the caps, and must not lock out everyone whose 10-minute cache ran out
    if (overLimit('verify-ip', clientIp(req), VERIFY_PER_IP_PER_MIN, 60000) || overLimit('verify', 'all', VERIFY_PER_MIN, 60000)) {
        return known ? { status: 'ok', viewer: known, known: true } : { status: 'limited' };
    }

    try {
        const res = await fetch(ANILIST_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ query: '{ Viewer { id name avatar { medium } } }' }),
            signal: AbortSignal.timeout(4000)
        });
        const body = await res.json().catch(() => null);
        verifyStatus = res.status;
        const viewer = body && body.data && body.data.Viewer;
        if (viewer) {
            // Drop the oldest answers only: clearing all would send everyone back to AniList at once
            // and run straight into the check cap above
            if (viewerCache.size >= 500) {
                for (const key of [...viewerCache.keys()].slice(0, 100)) viewerCache.delete(key);
            }
            viewerCache.set(token, { viewer, ts: Date.now() });
            rememberViewer(hash, viewer);
            return { status: 'ok', viewer };
        }
        if (res.status === 400 || res.status === 401) {
            if (rejectedTokens.size > 5000) rejectedTokens.clear();
            rejectedTokens.set(hash, Date.now());
            if (knownViewers.delete(hash)) saveKnownViewers();
            // A refused token loses its cached seat (and admin) identity too, or it would come back in the next outage
            seatOwners.delete(hash);
            return { status: 'invalid' };
        }
    } catch { verifyStatus = 0; /* unreachable below */ }
    verifyPausedUntil = Date.now() + VERIFY_PAUSE_MS;
    noteLimit('verify', verifyStatus);
    return known ? { status: 'ok', viewer: known, known: true } : { status: 'unreachable' };
}

// ===== Seats: at most seatSettings.max people in the app at once (100 unless changed) =====
// Logged-in AniRoll counts one seat per AniList account (tabs and devices share it); the landing page and
// everything logged out stay open. A seat is held by a heartbeat (the app sends one every 30 s while
// visible) and lapses SEAT_TTL_MS after the last. When the house is full, newcomers wait in line, first
// come first served, and move in as seats lapse. VIPs always get in, on top of the others.
// Memory only: after a restart every open app claims its seat again with its next heartbeat.
const SEAT_TTL_MS = 90 * 1000;
// The limit and the VIPs can be changed in the admin page; they are kept in data/admin-settings.json.
// VIPs by AniList user id, not name (a name can be given up and taken by someone else)
const ADMIN_ID = 6649000; // hexlux: always a VIP, so the owner can never lock themself out
const DEFAULT_VIPS = [
    { id: ADMIN_ID, name: 'hexlux' },
    { id: 771659, name: 'Kikitob' },
    { id: 7100446, name: 'bignutty' },
];
const SETTINGS_FILE = path.join(DATA_DIR, 'admin-settings.json');
const seatSettings = (() => {
    const saved = readJson(SETTINGS_FILE);
    const vips = Array.isArray(saved.vips) ? saved.vips.filter(v => Number.isInteger(v.id)) : DEFAULT_VIPS;
    if (!vips.some(v => v.id === ADMIN_ID)) vips.unshift(DEFAULT_VIPS[0]);
    return { max: Number(process.env.MAX_SEATS) || Number(saved.max) || 100, vips };
})();
const isVip = (id) => seatSettings.vips.some(v => v.id === Number(id));
function saveSeatSettings() {
    writeJson(SETTINGS_FILE, { max: seatSettings.max, vips: seatSettings.vips });
}
const seats = new Map(); // key -> last heartbeat
const seatNames = new Map(); // key -> AniList name (for the admin view), when known
const seatQueue = new Map(); // key -> { since, seen }, in arrival order
// Who a token belongs to, kept longer than the viewer cache: while AniList refuses to verify, a VIP
// stays a VIP and an account keeps its own seat instead of a second one under its token
const seatOwners = new Map(); // token hash -> { key, vip, at }
const SEAT_OWNER_TTL_MS = 24 * 60 * 60 * 1000;

function sweepSeats(now) {
    for (const [key, at] of seats) if (now - at > SEAT_TTL_MS) seats.delete(key);
    for (const key of seatNames.keys()) if (!seats.has(key) && !seatQueue.has(key)) seatNames.delete(key);
    for (const [key, q] of seatQueue) if (now - q.seen > SEAT_TTL_MS) seatQueue.delete(key);
}

// -> { seat: true, vip } | { seat: false, position, waiting }
function claimSeat(key, vip, now = Date.now()) {
    sweepSeats(now);
    if (vip || seats.has(key)) {
        seats.set(key, now);
        seatQueue.delete(key);
        return { seat: true, vip };
    }
    const q = seatQueue.get(key) || { since: now };
    q.seen = now;
    seatQueue.set(key, q);
    // Only the others count against the limit; VIPs come on top
    let taken = 0;
    for (const k of seats.keys()) if (!k.startsWith('vip:')) taken++;
    const position = [...seatQueue.keys()].indexOf(key) + 1;
    if (position <= seatSettings.max - taken) {
        seats.set(key, now);
        seatQueue.delete(key);
        return { seat: true, vip: false };
    }
    return { seat: false, position: position - Math.max(0, seatSettings.max - taken), waiting: seatQueue.size };
}

async function seatOwner(req) {
    const auth = await verifyViewer(req);
    const token = String(req.headers['authorization'] || '').slice(7).trim();
    const hash = tokenHash(token);
    if (auth.status === 'ok') {
        const vip = isVip(auth.viewer.id);
        const owner = { key: `${vip ? 'vip' : 'u'}:${auth.viewer.id}`, vip, at: Date.now() };
        seatNames.set(owner.key, str(auth.viewer.name, 40));
        if (seatOwners.size > 5000) seatOwners.clear();
        seatOwners.set(hash, owner);
        return owner;
    }
    // Only a real outage falls back. "limited" is something a caller can cause on purpose (ten junk
    // tokens from one IP), so it must not hand out a seat for an unchecked token.
    if (auth.status !== 'unreachable') return null;
    // AniList could not be asked: the account known for this token, else the token itself
    const known = seatOwners.get(hash);
    if (known && Date.now() - known.at < SEAT_OWNER_TTL_MS) return known;
    return { key: `t:${hash}`, vip: false };
}

// ===== Admin: how busy AniRoll is, for its owner only =====
// A sample a minute of the last 24 hours (seats, VIPs, queue, requests, Jellyfin playback), kept in
// data/admin-stats.json so a restart does not wipe the day; plus a snapshot of right now.
const STATS_FILE = path.join(DATA_DIR, 'admin-stats.json');
const STATS_KEEP = 24 * 60;
const startedAt = Date.now();
let requestsThisMinute = 0;
const statsHistory = (() => {
    const saved = readJson(STATS_FILE);
    return Array.isArray(saved.samples) ? saved.samples.slice(-STATS_KEEP) : [];
})();

function watchingNow(now = Date.now()) {
    let n = 0;
    for (const sessions of nowPlaying.values()) for (const s of sessions.values()) if (now - s.updatedAt < 2 * 60 * 1000) n++;
    return n;
}

function seatCounts(now = Date.now()) {
    sweepSeats(now);
    let vip = 0;
    for (const k of seats.keys()) if (k.startsWith('vip:')) vip++;
    return { seats: seats.size - vip, vip, queue: seatQueue.size };
}

setInterval(function() {
    const now = Date.now();
    const sample = { t: now, ...seatCounts(now), req: requestsThisMinute, watching: watchingNow(now) };
    requestsThisMinute = 0;
    statsHistory.push(sample);
    if (statsHistory.length > STATS_KEEP) statsHistory.splice(0, statsHistory.length - STATS_KEEP);
    try { writeJson(STATS_FILE, { samples: statsHistory }, { pretty: false }); } catch (e) { console.error('stats write failed:', e.message); }
}, 60000);

function countEntries(file) {
    try { return Object.keys(readJson(file)).length; } catch { return 0; }
}

function recentClientErrors(now = Date.now()) {
    let lines = [];
    try { lines = fs.readFileSync(ERROR_LOG, 'utf8').trim().split('\n'); } catch { return { count: 0, latest: [] }; }
    const day = lines.map(l => { try { return JSON.parse(l); } catch { return null; } })
        .filter(e => e && now - Date.parse(e.at) < 24 * 60 * 60 * 1000);
    return { count: day.length, latest: day.slice(-5).reverse().map(e => ({ at: e.at, message: e.message, route: e.route, version: e.version })) };
}

function adminStats() {
    const now = Date.now();
    const counts = seatCounts(now);
    const people = (map, extra) => [...map.entries()].map(([key, v]) => ({
        key,
        name: seatNames.get(key) || (key.startsWith('t:') ? 'unverified' : key.split(':')[1]),
        vip: key.startsWith('vip:'),
        ...extra(v),
    }));
    let parties = 0;
    try { parties = Object.values(readJson(path.join(DATA_DIR, 'parties.json'))).filter(p => p && p.active).length; } catch { /* none */ }
    return {
        now,
        max: seatSettings.max,
        vips: seatSettings.vips,
        maintenance: readMaintenance(),
        ...counts,
        watching: watchingNow(now),
        online: people(seats, at => ({ seen: at })).sort((a, b) => b.vip - a.vip || a.name.localeCompare(b.name)),
        waiting: people(seatQueue, q => ({ since: q.since })),
        samples: statsHistory,
        accounts: { backgroundSync: countEntries(TOKEN_FILE), jellyfin: countEntries(JF_FILE), webhooks: countEntries(HOOK_FILE) },
        parties,
        partyStreams: party.liveCount(),
        anilist: rateLimitStats(now),
        errors: recentClientErrors(now),
        server: {
            uptime: now - startedAt, rss: process.memoryUsage().rss, node: process.version,
            answers: answerCounts, serverErrors: serverErrors.slice(-10),
            // Sizes of what the server keeps in memory, so growth shows before it hurts
            maps: {
                rateHits: rateHits.size, viewerCache: viewerCache.size, listCache: listCache.size,
                nowPlaying: nowPlaying.size, jfRecent: jfRecent.size, seats: seats.size, queue: seatQueue.size,
            },
        },
    };
}

// What the owner can change from the admin page. Every change is logged to the server console.
function adminAction(body) {
    const action = str(body.action, 20);
    if (action === 'limit') {
        const max = Math.round(Number(body.max));
        if (!(max >= 1 && max <= 10000)) return { status: 400, error: 'The limit must be between 1 and 10000' };
        seatSettings.max = max;
        saveSeatSettings();
    } else if (action === 'addVip') {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id < 1) return { status: 400, error: 'There’s no AniList user with that name.' };
        if (!isVip(id)) seatSettings.vips.push({ id, name: str(body.name, 40) || String(id) });
        saveSeatSettings();
    } else if (action === 'removeVip') {
        const id = Number(body.id);
        if (id === ADMIN_ID) return { status: 400, error: 'The owner stays a VIP' };
        seatSettings.vips = seatSettings.vips.filter(v => v.id !== id);
        saveSeatSettings();
    } else if (action === 'letIn') {
        // Straight to a seat, past the line and the limit
        const key = str(body.key, 80);
        if (!seatQueue.has(key)) return { status: 404, error: 'Not waiting any more' };
        seatQueue.delete(key);
        seats.set(key, Date.now());
    } else if (action === 'free') {
        // The seat goes to the first in line; the person joins the line with their next heartbeat
        const key = str(body.key, 80);
        if (key.startsWith('vip:')) return { status: 400, error: 'VIPs always have a seat' };
        seats.delete(key);
    } else if (action === 'maintenance') {
        if (body.on) writeJson(MAINT_FILE, { maintenance: true, since: new Date().toISOString(), note: str(body.note, 200) });
        else { try { fs.unlinkSync(MAINT_FILE); } catch { /* already off */ } }
    } else if (action === 'clearErrors') {
        for (const f of [ERROR_LOG, ERROR_LOG + '.1']) { try { fs.unlinkSync(f); } catch { /* none */ } }
    } else {
        return { status: 400, error: 'Unknown action' };
    }
    // Only what was done: the values (account ids among them) stay out of the container log
    console.log(`admin: ${action}`);
    return { status: 200 };
}

// Every account write rewrites a whole data file: capped per account, so one token cannot keep the disk busy
const ACCOUNT_WRITES_PER_MIN = 120;
function tooManyWrites(res, userId, bucket = 'account-write', max = ACCOUNT_WRITES_PER_MIN) {
    if (!overLimit(bucket, String(userId), max, 60000)) return false;
    json(res, 429, { error: 'That was a lot of changes at once. Try again in a minute.' });
    return true;
}

// The answer for a request whose account could not be confirmed (auth.status !== 'ok')
function refuseAuth(res, auth) {
    if (auth.status === 'limited') return json(res, 429, { error: 'That was a lot of sign-ins at once. Try again in a minute.' });
    if (auth.status === 'unreachable') return json(res, 503, { error: 'AniList unreachable, cannot verify your account right now' });
    return json(res, 401, { error: 'Login required' });
}

// The admin routes: only the owner, and only as AniList confirms them right now. Neither the outage
// fallbacks (seatOwners, knownViewers) nor a cached guess may stand in, so a revoked owner token
// cannot reach the admin page while AniList is down. The price: during a long outage the admin page
// waits until AniList answers again (a check within the last 10 minutes still counts).
async function liveOwner(req, res) {
    const auth = await verifyViewer(req);
    if (auth.status !== 'ok' || auth.known) { refuseAuth(res, auth.status === 'ok' ? { status: 'unreachable' } : auth); return false; }
    if (auth.viewer.id !== ADMIN_ID) { json(res, 403, { error: 'Not for you' }); return false; }
    seatNames.set(`vip:${ADMIN_ID}`, str(auth.viewer.name, 40)); // as seatOwner did: the admin view names its owner
    return true;
}

// A local dev server, on any port. Parsed, not prefix-matched: "http://localhost.evil.test" is not local
function isLocalOrigin(origin) {
    try {
        const u = new URL(origin);
        return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.pathname === '/';
    } catch { return false; }
}

function setCors(req, res) {
    const origin = req.headers.origin;
    const allowed = isLocalOrigin(origin) ? origin : ALLOWED_ORIGIN;
    res.setHeader('Access-Control-Allow-Origin', allowed);
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, DELETE, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Host-Key, X-Hook-Secret');
}

// Answers per status class since the start, and the paths of the last server errors, for the
// admin page: problems show up there instead of only in docker logs
const answerCounts = { ok: 0, client: 0, server: 0 };
const serverErrors = [];

function json(res, code, data) {
    answerCounts[code >= 500 ? 'server' : code >= 400 ? 'client' : 'ok']++;
    if (code >= 500 && res.req) {
        serverErrors.push({ at: Date.now(), path: String(res.req.url || '').split('?')[0].replace(/[a-f0-9]{32,}/g, '…'), code });
        if (serverErrors.length > 20) serverErrors.shift();
    }
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
}

// The raw request body up to `max` bytes; null when it is larger (the rest is not read)
function readRaw(req, max) {
    return new Promise(function(resolve) {
        const chunks = [];
        let size = 0;
        let done = false;
        req.on('data', function(c) {
            if (done) return;
            size += c.length;
            if (size > max) { done = true; resolve(null); return; }
            chunks.push(c);
        });
        req.on('end', function() { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
        req.on('error', function() { if (!done) { done = true; resolve(null); } });
    });
}

function readBody(req, max = 1e5) {
    return new Promise(function(resolve) {
        // Collect buffers, not strings: a multi-byte character (Japanese titles!) can be
        // split across chunks and would be corrupted by decoding each chunk on its own
        const chunks = [];
        let size = 0;
        req.on('data', function(c) {
            size += c.length;
            if (size > max) return resolve({});
            chunks.push(c);
        });
        req.on('end', function() {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve({}); }
        });
        req.on('error', function() { resolve({}); });
    });
}

function str(value, max) {
    return typeof value === 'string' ? value.slice(0, max) : '';
}

// Client-side errors, so problems on other people's devices become visible.
// One JSON line per error; no IP, no user name. Capped per client and in file size.
const ERROR_LOG = path.join(__dirname, 'data', 'client-errors.log');
const ERROR_LOG_MAX = 1024 * 1024;

// Credentials that can end up in an error text, a stack or the route (the AniList login arrives in the
// URL fragment, Jellyfin keys ride in media URLs): masked before anything is written
function redactSecrets(text) {
    return String(text)
        .replace(/((?:access_token|api_?key|apikey|token|x-emby-token|secret)=)[^&\s"'#]+/gi, '$1…')
        .replace(/(Bearer\s+|Token=")[A-Za-z0-9_.~+/=-]+/gi, '$1…')
        .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}/g, '…')
        .replace(/\/api\/jellyfin\/hook\/[a-f0-9]{48}/gi, '/api/jellyfin/hook/…');
}

// Enough to reproduce a bug (browser, major version, system), too little to tell one visitor from another
function browserFamily(ua) {
    ua = String(ua || '');
    const browser = [[/Edg\/(\d+)/, 'Edge'], [/OPR\/(\d+)/, 'Opera'], [/Firefox\/(\d+)/, 'Firefox'], [/Chrome\/(\d+)/, 'Chrome'],
        [/Version\/(\d+).*Safari/, 'Safari']].find(([re]) => re.test(ua));
    const system = [[/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS X/, 'macOS'], [/CrOS/, 'ChromeOS'],
        [/Linux/, 'Linux']].find(([re]) => re.test(ua));
    return [browser ? `${browser[1]} ${ua.match(browser[0])[1]}` : 'other', system ? system[1] : ''].filter(Boolean).join(' / ');
}

function logClientError(req, body) {
    if (!str(body.message, 1)) return;
    if (overLimit('log', clientIp(req), 20, 60000)) return;

    const clean = (name, max) => redactSecrets(str(body[name], max * 2)).slice(0, max);
    const entry = {
        at: new Date().toISOString(),
        message: clean('message', 500),
        source: clean('source', 200),
        stack: clean('stack', 2000),
        route: clean('route', 100),
        version: str(body.version, 10),
        ua: browserFamily(req.headers['user-agent']),
    };
    try {
        fs.mkdirSync(path.dirname(ERROR_LOG), { recursive: true });
        if (fs.existsSync(ERROR_LOG) && fs.statSync(ERROR_LOG).size > ERROR_LOG_MAX) {
            fs.renameSync(ERROR_LOG, ERROR_LOG + '.1');
        }
        fs.appendFileSync(ERROR_LOG, JSON.stringify(entry) + '\n');
    } catch (e) {
        console.error('client error log failed:', e.message);
    }
}

// Only the Jellyfin endpoints AniRoll itself calls
const JF_PATHS = [
    /^\/System\/Info$/,
    /^\/Users$/,
    /^\/Users\/[A-Za-z0-9-]+\/Items\?/,
    /^\/Shows\/[A-Za-z0-9-]+\/Episodes\?/,
    /^\/Users\/[A-Za-z0-9-]+\/PlayedItems\/[A-Za-z0-9-]+$/,
];

// Anything that is not a plain public unicast address counts as private, and so does anything that
// is no address at all. Parsed as addresses, not compared as text: "fe9a::1" is link-local too.
function isPrivateIp(ip) {
    const family = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
    if (!family) return true;
    // One list per family: a BlockList also matches IPv4 addresses against IPv6 rules (as ::ffff:a.b.c.d)
    if (!isPrivateIp.ranges) {
        const ranges = { ipv4: new net.BlockList(), ipv6: new net.BlockList() };
        for (const [net4, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
            ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) {
            ranges.ipv4.addSubnet(net4, bits, 'ipv4');
        }
        // Unspecified/loopback/IPv4-compatible, IPv4-mapped, NAT64, unique local, link-local, site-local, multicast
        for (const [net6, bits] of [['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['fc00::', 7],
            ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) {
            ranges.ipv6.addSubnet(net6, bits, 'ipv6');
        }
        isPrivateIp.ranges = ranges;
    }
    return isPrivateIp.ranges[family].check(ip, family);
}

// DNS lookup for the relay's own connection that refuses private addresses. The check sits in
// the connection itself, so it and the address connected to come from the same answer — a
// name cannot resolve to a public address for the check and to 127.0.0.1 a moment later.
function publicLookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    dnsCallback.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        if (!addresses.length || addresses.some(a => isPrivateIp(a.address))) {
            const refused = new Error(`${hostname} resolves to a private address`);
            refused.code = 'EPRIVATE';
            return callback(refused);
        }
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
    });
}

const RELAY_MAX_BYTES = 262144;
// Relay calls while AniList can't confirm the caller (a Jellyfin pull is a few dozen requests)
const RELAY_UNVERIFIED_PER_IP = 60;
const RELAY_UNVERIFIED_TOTAL = 300;

// One request to a Jellyfin server: no redirects, 8 s in total, at most 256 KB read
function relayRequest(target, method, headers) {
    return new Promise((resolve, reject) => {
        const lib = target.protocol === 'https:' ? https : http;
        const chunks = [];
        let size = 0;
        let status = 0;
        const req = lib.request(target, { method, headers, lookup: publicLookup }, (res) => {
            status = res.statusCode;
            res.on('data', (c) => {
                chunks.push(c);
                size += c.length;
                if (size >= RELAY_MAX_BYTES) res.destroy();
            });
            res.on('close', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8').slice(0, RELAY_MAX_BYTES) }));
            res.on('error', () => { /* the close above still answers with what arrived */ });
        });
        const timer = setTimeout(() => req.destroy(new Error('timeout')), 8000);
        req.on('close', () => clearTimeout(timer));
        req.on('error', reject);
        req.end();
    });
}

// A home Jellyfin (192.168.x.x) is unreachable from this VPS anyway, so refusing private
// targets costs nothing and keeps the relay from touching localhost services. This early check
// gives a clear error and covers IP literals (no lookup happens for those); publicLookup
// repeats it for names at connect time.
async function targetAllowed(target) {
    if (!/^https?:$/.test(target.protocol) || target.username || target.password) return false;
    const host = target.hostname;
    const ips = net.isIP(host)
        ? [host]
        : (await dns.lookup(host, { all: true }).catch(() => [])).map(r => r.address);
    return ips.length > 0 && !ips.some(isPrivateIp);
}

// Watch parties live in api/party.js; it gets what it needs from here
const party = require('./party')({
    dataDir: DATA_DIR, readJson, writeJson, moveForward, verifyViewer, refuseAuth,
    json, readBody, str, tokenHash, bearerToken, clientIp, overLimit,
});
// The host's play, pause and seek for the guests' players (api/playsync.js)
const playSync = require('./playsync')({ dataDir: DATA_DIR, readJson, json, readBody, verifyViewer, clientIp, overLimit });

// AniList id <-> TVDB/TMDB for the player's library check (api/animemap.js)
const animeMap = require('./animemap')({ dataDir: DATA_DIR, writeJson, readJson, json, readBody, overLimit, clientIp,
    verifyViewer, refuseAuth, normTitle, splitYear });

// The owner's own tools (api/sources.js); nobody else is answered there
const songs = require('./songs')({ dataDir: DATA_DIR, readJson, writeJson, json, readBody, overLimit, clientIp, verifyViewer, refuseAuth });
const sources = require('./sources')({ dataDir: DATA_DIR, readJson, writeJson, verifyViewer, refuseAuth, json, readBody, str,
    encryptSecret, decryptSecret, isOwner: (viewer) => viewer?.id === ADMIN_ID, animeMap,
    site: process.env.PYTHON_WATCH_SITE ?? SITE });  // empty: no daily Python check (tests)

// While AniList is down: passkeys for VIPs (api/passkeys.js), TMDB details and kept lists (api/fallback.js)
const passkeys = require('./passkeys')({ dataDir: DATA_DIR, readJson, writeJson, json, readBody, overLimit, clientIp, verifyViewer,
    refuseAuth, isVip, tokenHash, bearerToken, rememberViewer, allowedOrigin: ALLOWED_ORIGIN, isLocalOrigin, str, passkeySeal, passkeyOpen, decryptSecret });
// Release and story order of a franchise (api/watchorder.js), from the server's own AniList budget
// Anyone may ask, so it only spends AniList calls while half the budget is still free (the rest stays for sync,
// parties and friends)
const watchOrder = require('./watchorder')({ dataDir: DATA_DIR, readJson, writeJson, json, overLimit, clientIp, anilist,
    budgetOpen: () => Date.now() >= anilistPausedUntil && serverCalls.filter(t => Date.now() - t < 60000).length < SERVER_BUDGET_PER_MIN / 2 });
const fallback = require('./fallback')({ dataDir: DATA_DIR, readJson, writeJson, json, readBody, overLimit, clientIp, verifyViewer,
    refuseAuth, isVip, animeMap });

async function handle(req, res) {
    setCors(req, res);
    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const pathname = req.url.split('?')[0];
    requestsThisMinute++;

    // A browser was paused by AniList (js/api.js markRateLimited): counted for the admin page, nothing else kept
    if (pathname === '/api/ratelimit' && req.method === 'POST') {
        const body = await readBody(req);
        if (!overLimit('ratelimit-ip', clientIp(req), 6, 60000)) {
            const now = Date.now();
            const until = Math.min(Number(body.until) || now + 60000, now + 60 * 60000);
            const ip = crypto.createHash('sha256').update(clientIp(req)).digest('hex').slice(0, 16);
            if (until > now) browserLimits.set(ip, until);
            noteLimit('browser', 429);
        }
        res.writeHead(204);
        res.end();
        return;
    }

    if (pathname === '/api/dna/try') return handleDnaTry(req, res);
    if (pathname === '/api/animemap' && req.method === 'POST') return animeMap.handle(req, res);
    if (pathname === '/api/me/jflibrary') return animeMap.handleLibrary(req, res);
    if (pathname.startsWith('/api/sources/')) return sources.handle(req, res, pathname);
    if (pathname.startsWith('/api/songs/')) return songs.handle(req, res, pathname);
    if (pathname === '/api/passkey' || pathname.startsWith('/api/passkey/')) return passkeys.handle(req, res, pathname);
    if (pathname.startsWith('/api/fallback/') || pathname === '/api/me/list') return fallback.handle(req, res, pathname);
    if (pathname.startsWith('/api/watchorder/')) return watchOrder.handle(req, res, pathname);

    if (pathname === '/api/log' && req.method === 'POST') {
        const body = await readBody(req);
        logClientError(req, body);
        res.writeHead(204);
        res.end();
        return;
    }

    // What a shared anime link renders as a preview
    const shareMatch = pathname.match(/^\/share\/anime\/(\d+)$/);
    if (shareMatch && req.method === 'GET') {
        const id = shareMatch[1];
        const entry = loadShare()[id] || null;
        return html(res, 200, sharePage(entry, id));
    }

    // Anime DNA links (/d/<name> through nginx): the shared card as the preview, then on to the profile
    const dnaCard = pathname.match(/^\/share\/dna\/([^/]+)(\/card)?$/);
    if (dnaCard && req.method === 'GET') {
        let name = '';
        try { name = decodeURIComponent(dnaCard[1]).slice(0, 40); } catch { return html(res, 400, sharePage(null, null)); }
        const dna = readJson(DNA_FILE);
        const entry = Object.hasOwn(dna, name.toLowerCase()) ? dna[name.toLowerCase()] : null;
        if (dnaCard[2]) {
            const file = entry && path.join(DNA_DIR, `${entry.id}.jpg`);
            if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=300' });
            res.end(fs.readFileSync(file));
            return;
        }
        return html(res, 200, dnaPage(name, entry));
    }

    // Watch party invites (/w/<host> through nginx): the running party as a link preview, then on to it
    const invite = pathname.match(/^\/share\/party\/([^/]+)$/);
    if (invite && req.method === 'GET') {
        let host = '';
        try { host = decodeURIComponent(invite[1]).slice(0, 40); } catch { return html(res, 400, sharePage(null, null)); }
        // What a party shows changes every few minutes: never kept by a cache on the way
        const stamp = new URL(req.url, 'http://x').searchParams.get('s') || '';
        return html(res, 200, partyPage(host, party.preview(host), /^\d{1,9}(-\d{1,5})?$/.test(stamp) ? stamp : ''), 'no-store');
    }

    // The browser hands us the display fields when a title is shared. Nobody can check them
    // against AniList here, so a stored preview is only replaced by a confirmed account —
    // otherwise anyone could put their own text on /a/<id> for every popular title.
    if (pathname === '/share/anime' && req.method === 'POST') {
        if (overLimit('share', clientIp(req), 20, 10 * 60000)) return json(res, 429, { error: 'That was a lot of sharing. Try again in ten minutes.' });
        const body = await readBody(req);
        const id = parseInt(body.id);
        const title = str(body.title, 200).trim();
        if (!id || !title) return json(res, 400, { error: 'id and title are required' });
        const url = `${SITE}/a/${id}`;

        const cover = str(body.cover, 400);
        const entry = {
            title,
            // Only AniList's own image host, so a preview can never point somewhere else
            cover: /^https:\/\/s4\.anilist\.co\//.test(cover) ? cover : '',
            description: str(body.description, 300).trim(),
            type: body.type === 'MANGA' ? 'MANGA' : 'ANIME',
            savedAt: Date.now(),
        };
        const all = loadShare();
        const stored = all[String(id)];
        const changes = stored && ['title', 'cover', 'description', 'type'].some(k => stored[k] !== entry[k]);
        if (stored && !changes) return json(res, 200, { ok: true, url });
        const verified = (await verifyViewer(req)).status === 'ok';
        if (changes && !verified) {
            // The link works either way; keep the preview as it is
            return json(res, 200, { ok: true, url, kept: true });
        }
        if (verified) entry.verified = true;
        all[String(id)] = entry;
        saveShare(all);
        return json(res, 200, { ok: true, url });
    }

    // Public read-only state — clients ask every minute whether to stay quiet
    // A seat in the app: claimed and kept with each heartbeat, given back on logout
    if (pathname === '/api/seat' && (req.method === 'POST' || req.method === 'DELETE')) {
        if (overLimit('seat-ip', clientIp(req), 60, 60000)) return json(res, 429, { error: 'That was a lot at once. Wait a minute and try again.' });
        const owner = await seatOwner(req);
        if (!owner) return json(res, 401, { error: 'Log in with AniList to continue.' });
        if (req.method === 'DELETE') {
            seats.delete(owner.key);
            seatQueue.delete(owner.key);
            return json(res, 200, { ok: true });
        }
        // The maintenance state rides along, so a logged-in app needs no second request a minute
        const m = readMaintenance();
        return json(res, 200, { ...claimSeat(owner.key, owner.vip), max: seatSettings.max,
            maintenance: !!m, ...(m ? { note: str(m.note, 200) } : {}) });
    }

    if (pathname === '/api/admin/stats' && req.method === 'GET') {
        if (overLimit('admin-ip', clientIp(req), 30, 60000)) return json(res, 429, { error: 'That was a lot at once. Wait a minute and try again.' });
        if (!(await liveOwner(req, res))) return;
        return json(res, 200, adminStats());
    }
    if (pathname === '/api/admin/action' && req.method === 'POST') {
        if (overLimit('admin-ip', clientIp(req), 30, 60000)) return json(res, 429, { error: 'That was a lot at once. Wait a minute and try again.' });
        if (!(await liveOwner(req, res))) return;
        const done = adminAction(await readBody(req));
        return done.status === 200 ? json(res, 200, adminStats()) : json(res, done.status, { error: done.error });
    }

    // For deploy.sh: the server answers and can read and write its data folder
    if (pathname === '/api/health' && req.method === 'GET') {
        try {
            const probe = path.join(DATA_DIR, '.health');
            writeFileAtomic(probe, String(Date.now()));
            fs.readFileSync(probe, 'utf8');
            return json(res, 200, { ok: true, uptime: Date.now() - startedAt });
        } catch (e) {
            return json(res, 503, { ok: false, error: e.code || e.message });
        }
    }

    // Which AniRoll for Discord the Chrome Web Store hands out (null: not there), so Settings offers the store
    // only once it has the newest one and the download until then
    if (pathname === '/api/discord/store' && req.method === 'GET') {
        return json(res, 200, { chrome: await chromeStoreVersion() });
    }

    // Which of the given accounts, among those the viewer follows, share their calendar (account state "calshare", off unless they turn it on):
    // the calendar shows only their shows. The lists themselves come from AniList
    if (pathname === '/api/calendar/shared' && req.method === 'GET') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        const ids = String(new URL(req.url, 'http://x').searchParams.get('ids') || '').split(',').map(Number)
            .filter(n => Number.isInteger(n) && n > 0).slice(0, 200);
        // Only for accounts the viewer follows: anyone else's choice is none of their business
        let follows;
        try { follows = await followingOf(auth.viewer.id, bearerToken(req)); } catch { return json(res, 503, { error: 'AniList isn’t answering right now' }); }
        const all = readJson(USER_STATE_FILE);
        return json(res, 200, { ids: ids.filter(id => follows.has(id) && all[String(id)]?.calshare === true) });
    }

    // Who of the people the viewer follows is watching right now (account state "liveshare", off unless they
    // turn it on). Only a show matched to AniList and its episode, never a file name or a device
    if (pathname === '/api/friends/live' && req.method === 'GET') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        let follows;
        try { follows = await followingOf(auth.viewer.id, bearerToken(req)); } catch { return json(res, 503, { error: 'AniList isn’t answering right now' }); }
        const all = readJson(USER_STATE_FILE);
        const live = [];
        for (const [id, who] of follows) {
            if (all[String(id)]?.liveshare !== true || !nowPlaying.has(id)) continue;
            const s = [...userSessions(id).values()].filter(x => !x.stoppedAt && x.match?.mediaId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
            if (!s) continue;
            live.push({ userId: id, name: who.name, avatar: who.avatar, mediaId: s.match.mediaId, title: s.match.title, cover: s.match.cover,
                episode: s.type === 'Movie' ? null : s.episode ?? null, paused: !!s.paused });
        }
        return json(res, 200, { live });
    }

    if (pathname === '/api/maintenance' && req.method === 'GET') {
        const m = readMaintenance();
        return json(res, 200, m
            ? { maintenance: true, since: str(m.since, 40), note: str(m.note, 200) }
            : { maintenance: false });
    }

    // Jellyfin webhook events — the secret in the URL is the only credential
    const hookPost = pathname.match(/^\/api\/jellyfin\/hook\/([a-f0-9]{48})$/);
    if (hookPost && req.method === 'POST') {
        const userId = hookOwner(hookPost[1]);
        if (!userId) return json(res, 404, { error: 'Unknown webhook' });
        const now = Date.now();
        const hits = (hookHits.get(userId) || []).filter(t => now - t < 60000);
        if (hits.length >= 240) return json(res, 429, { error: 'Too many events' });
        hits.push(now);
        hookHits.set(userId, hits);
        const body = await readBody(req);
        // Answer right away; Jellyfin does not wait for AniList
        handleJellyfinEvent(userId, body, hookPost[1]).catch(e => console.error('jellyfin event failed:', e.message));
        return json(res, 200, { ok: true });
    }

    // What is playing right now, what was tracked, what still waits — read with the hook secret,
    // so it keeps working while AniList refuses to verify accounts from this server
    if (pathname === '/api/jellyfin/now' || pathname === '/api/jellyfin/now/ack') {
        const userId = hookOwner(String(req.headers['x-hook-secret'] || ''));
        if (!userId) return json(res, 401, { error: 'Unknown webhook' });
        if (pathname.endsWith('/ack')) {
            if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
            const body = await readBody(req);
            const ids = Array.isArray(body.ids) ? body.ids.map(id => str(id, 20)).filter(Boolean) : [];
            removePending(userId, ids);
            return json(res, 200, { ok: true });
        }
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
        const sessions = [...userSessions(userId).values()].sort((a, b) => b.updatedAt - a.updatedAt);
        return json(res, 200, {
            lastEventAt: hookSeen.get(userId) || null,
            trackAt: TRACK_AT,
            background: !!loadPrivate(TOKEN_FILE)[String(userId)],
            sessions: sessions.map(publicSession),
            recent: jfRecent.get(userId) || [],
            pending: (loadPrivate(JF_PENDING_FILE)[String(userId)] || [])
                .filter(p => p.mediaId)
                .map(({ id, mediaId, target, title, type, at }) => ({ id, mediaId, target, title, type, at })),
        });
    }

    // Set up (POST, also renews the link), read (GET) or remove (DELETE) the account's webhook
    if (pathname === '/api/jellyfin/hook') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        const userId = auth.viewer.id;
        if (req.method === 'GET') return json(res, 200, hookInfo(userId));
        if (req.method !== 'POST' && req.method !== 'DELETE') return json(res, 405, { error: 'Method not allowed' });
        if (tooManyWrites(res, userId)) return;
        const all = loadPrivate(HOOK_FILE);
        for (const secret of Object.keys(all)) if (all[secret].userId === userId) delete all[secret];
        if (req.method === 'POST') {
            // Bound to the Jellyfin user right away where the account has one stored (see hookUserMatches)
            let jfUser;
            try { jfUser = String(jfEntry(loadJellyfin(), String(userId))?.userId || '').replace(/-/g, '').toLowerCase() || undefined; } catch { /* learnt from the first event */ }
            all[crypto.randomBytes(24).toString('hex')] = { userId, createdAt: Date.now(), ...(jfUser ? { jfUser } : {}) };
        }
        savePrivate(HOOK_FILE, all);
        if (req.method === 'DELETE') {
            animeMap.forgetLibrary(userId);
            const pending = loadPrivate(JF_PENDING_FILE);
            if (pending[String(userId)]) { delete pending[String(userId)]; savePrivate(JF_PENDING_FILE, pending); }
        }
        return json(res, 200, hookInfo(userId));
    }

    // Consent for background sync: PUT stores the AniList token, DELETE removes it
    if (pathname === '/api/account/background') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        const key = String(auth.viewer.id);
        if ((req.method === 'PUT' || req.method === 'DELETE') && tooManyWrites(res, key)) return;
        const all = loadPrivate(TOKEN_FILE);
        if (req.method === 'PUT') {
            all[key] = { tokenEnc: encryptSecret(bearerToken(req)), name: auth.viewer.name, savedAt: Date.now() };
            savePrivate(TOKEN_FILE, all);
        } else if (req.method === 'DELETE') {
            delete all[key];
            savePrivate(TOKEN_FILE, all);
        } else if (req.method !== 'GET') {
            return json(res, 405, { error: 'Method not allowed' });
        }
        return json(res, 200, { enabled: !!all[key], savedAt: all[key] ? all[key].savedAt : null });
    }

    // An Anime DNA card: a JPEG of at most 600 KB from the profile's Share button, the type and its line
    // in the query. It replaces the account's last card; /d/<name> shows it as the link preview.
    if (pathname === '/api/me/dna-card' && req.method === 'POST') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        if (overLimit('dna-card', String(auth.viewer.id), 10, 10 * 60000)) return json(res, 429, { error: 'That was a lot of cards. Try again in ten minutes.' });
        const image = await readRaw(req, DNA_MAX_BYTES);
        // JPEG only, checked by its first bytes rather than what the request claims
        if (!image || image.length < 1000 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
            return json(res, 400, { error: 'A JPEG of at most 600 KB is expected' });
        }
        const params = new URL(req.url, 'http://x').searchParams;
        const type = str(params.get('type'), 60).trim();
        const line = str(params.get('line'), 200).trim();
        if (!type) return json(res, 400, { error: 'type is required' });
        const id = String(auth.viewer.id);
        const name = String(auth.viewer.name || '');
        // Names are given up and taken by others. A link that already shows someone else's card is only taken
        // over with a name AniList just confirmed, not with the month-old one the outage fallback remembers (C6)
        const holder = readJson(DNA_FILE)[name.toLowerCase()];
        if (holder && holder.id !== id && auth.known) return refuseAuth(res, { status: 'unreachable' });
        ensureDataDir();
        fs.mkdirSync(DNA_DIR, { recursive: true });
        const file = path.join(DNA_DIR, `${id}.jpg`);
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, image);
        fs.renameSync(tmp, file);
        const all = readJson(DNA_FILE);
        // A renamed account: its old name stops pointing at the card
        for (const key of Object.keys(all)) if (all[key].id === id && key !== name.toLowerCase()) delete all[key];
        all[name.toLowerCase()] = { id, name, type, line, savedAt: Date.now() };
        writeJson(DNA_FILE, all, { pretty: false });
        return json(res, 200, { ok: true, url: `${SITE}/d/${encodeURIComponent(name)}` });
    }

    // "Delete my data" (Settings → Account): everything this server keeps for the AniList account, in one go.
    // The Jellyfin connection and key, the token for background sync, the live-tracking webhook with its queue
    // and library, the synced values, the Anime DNA card and its link, Watch Party seats. What lives on AniList
    // (the list, posts) is AniList's and stays; the browser clears its own copy.
    if (pathname === '/api/me' && req.method === 'DELETE') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        const userId = auth.viewer.id;
        const key = String(userId);
        if (tooManyWrites(res, key)) return;
        const dropKey = (file, load, save) => { const all = load(file); if (Object.hasOwn(all, key)) { delete all[key]; save(file, all); } };
        dropKey(JF_FILE, readJson, (f, all) => saveJellyfin(all));
        dropKey(TOKEN_FILE, loadPrivate, savePrivate);
        dropKey(JF_PENDING_FILE, loadPrivate, savePrivate);
        dropKey(USER_STATE_FILE, readJson, (f, all) => writeJson(f, all, { pretty: false, mode: 0o600 }));
        const hooks = loadPrivate(HOOK_FILE);
        if (Object.keys(hooks).some(k => hooks[k].userId === userId)) {
            for (const k of Object.keys(hooks)) if (hooks[k].userId === userId) delete hooks[k];
            savePrivate(HOOK_FILE, hooks);
        }
        animeMap.forgetLibrary(userId);
        const dna = readJson(DNA_FILE);
        const cards = Object.keys(dna).filter(k => dna[k].id === key);
        if (cards.length) { cards.forEach(k => delete dna[k]); writeJson(DNA_FILE, dna, { pretty: false }); }
        fs.rmSync(path.join(DNA_DIR, `${key}.jpg`), { force: true });
        party.forgetUser(userId, auth.viewer.name);
        passkeys.forgetUser(userId);
        fallback.forgetUser(userId);
        forgetKnownViewers(userId);
        nowPlaying.delete(userId);
        jfRecent.delete(userId);
        hookSeen.delete(userId);
        return json(res, 200, { ok: true });
    }

    // A few small values that belong to the AniList account rather than one browser, so every device
    // agrees (which changes were confirmed, ...). The browser merges; this only keeps the last word.
    if (pathname === '/api/me/state') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);
        const all = readJson(USER_STATE_FILE);
        const key = String(auth.viewer.id);

        if (req.method === 'GET') return json(res, 200, { state: all[key] || {} });

        if (req.method === 'PUT') {
            if (tooManyWrites(res, key)) return;
            const body = await readBody(req);
            const name = typeof body.key === 'string' ? body.key : '';
            if (!USER_STATE_NAME.test(name) || body.value === undefined) return json(res, 400, { error: 'Invalid key or value' });
            const size = JSON.stringify(body.value).length;
            if (size > USER_STATE_MAX_BYTES) return json(res, 413, { error: 'Value too large' });
            const mine = { ...(all[key] || {}) };
            if (!Object.hasOwn(mine, name) && Object.keys(mine).length >= USER_STATE_MAX_KEYS) return json(res, 400, { error: 'Too many keys' });
            mine[name] = body.value;
            all[key] = mine;
            writeJson(USER_STATE_FILE, all, { pretty: false, mode: 0o600 });
            return json(res, 200, { ok: true });
        }

        return json(res, 405, { error: 'Method not allowed' });
    }

    // Jellyfin connection of the logged-in AniList account
    if (pathname === '/api/jellyfin/config') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok') return refuseAuth(res, auth);

        const all = loadJellyfin();
        const key = String(auth.viewer.id);

        if (req.method === 'GET') {
            const entry = jfEntry(all, key);
            if (!entry) return json(res, 404, { configured: false });
            if (entry.broken) {
                delete all[key];
                saveJellyfin(all);
                return json(res, 404, { configured: false, reason: 'key-unreadable' });
            }
            return json(res, 200, { configured: true, ...entry });
        }

        if ((req.method === 'PUT' || req.method === 'DELETE') && tooManyWrites(res, key)) return;
        if (req.method === 'PUT') {
            const body = await readBody(req);
            let base;
            try { base = new URL(str(body.url, 300)); } catch { return json(res, 400, { error: 'Invalid Jellyfin URL' }); }
            if (!/^https?:$/.test(base.protocol)) return json(res, 400, { error: 'Invalid Jellyfin URL' });
            const apiKey = str(body.apiKey, 200);
            const userId = str(body.userId, 100);
            if (!apiKey || !userId) return json(res, 400, { error: 'Missing API key or Jellyfin user' });

            all[key] = {
                url: base.origin + base.pathname.replace(/\/+$/, ''),
                apiKeyEnc: encryptSecret(apiKey),
                userId,
                userName: str(body.userName, 100),
                serverName: str(body.serverName, 100),
                // 'user' = a Jellyfin sign-in token, 'key' = an API key
                kind: body.kind === 'user' ? 'user' : 'key',
                updatedAt: Date.now(),
            };
            saveJellyfin(all);
            const { apiKeyEnc, ...stored } = all[key];
            // The browser sent the key a moment ago and keeps it; it never comes back in the answer
            return json(res, 200, { configured: true, ...stored });
        }

        if (req.method === 'DELETE') {
            delete all[key];
            saveJellyfin(all);
            return json(res, 200, { configured: false });
        }

        return json(res, 405, { error: 'Method not allowed' });
    }

    // Jellyfin relay. The browser talks to Jellyfin directly whenever it can; this is only
    // for servers without CORS headers or plain http. Locked down on purpose: an AniList login
    // is required, only the handful of Jellyfin endpoints AniRoll uses are allowed, and
    // loopback/private targets are refused so this can never probe services on this machine.
    if (pathname === '/api/jellyfin/proxy' && req.method === 'POST') {
        const auth = await verifyViewer(req);
        if (auth.status !== 'ok' && auth.status !== 'unreachable') return refuseAuth(res, auth);
        // While AniList blocks this server nobody can be confirmed, and Jellyfin should keep working. Such
        // unconfirmed calls get a small allowance per IP and in total, so the relay can't be used as a proxy.
        if (auth.status === 'unreachable'
            && (overLimit('relay-ip', clientIp(req), RELAY_UNVERIFIED_PER_IP, 60000) || overLimit('relay', 'all', RELAY_UNVERIFIED_TOTAL, 60000))) {
            return json(res, 429, { error: 'AniList can’t confirm your account right now. Try again in a few minutes.' });
        }

        const body = await readBody(req);
        // Prefer what the account has stored; a client may still pass its own server explicitly
        const found = auth.status === 'ok' ? jfEntry(loadJellyfin(), String(auth.viewer.id)) : null;
        const stored = found && !found.broken ? found : null;
        const apiKey = str(body.apiKey, 200) || (stored ? stored.apiKey : '');
        const rawUrl = str(body.url, 300) || (stored ? stored.url : '');
        if (!apiKey || !rawUrl) return json(res, 400, { error: 'No Jellyfin server configured' });

        let base, target;
        try {
            base = new URL(rawUrl);
            target = new URL(str(body.path, 500), base);
        } catch {
            return json(res, 400, { error: 'Invalid Jellyfin URL' });
        }
        if (target.origin !== base.origin) return json(res, 400, { error: 'Path must stay on the same host' });

        const path = target.pathname + target.search;
        const method = body.method === 'POST' ? 'POST' : 'GET';
        if (!JF_PATHS.some(re => re.test(path))) return json(res, 400, { error: 'Endpoint not allowed' });
        if (!(await targetAllowed(target))) return json(res, 400, { error: 'Only public Jellyfin hosts can be relayed' });

        try {
            const r = await relayRequest(target, method,
                { Authorization: `MediaBrowser Token="${apiKey}"`, 'X-Emby-Token': apiKey, Accept: 'application/json' });
            let data = null;
            try { data = r.text ? JSON.parse(r.text) : null; } catch { /* not JSON */ }
            return json(res, 200, { status: r.status, data });
        } catch (e) {
            if (e.code === 'EPRIVATE') return json(res, 400, { error: 'Only public Jellyfin hosts can be relayed' });
            return json(res, 502, { error: 'Jellyfin not reachable: ' + e.message });
        }
    }

    if (await playSync.route(req, res, pathname)) return;
    if (await party.route(req, res, pathname)) return;
    return json(res, 404, { error: 'Not found' });
}

const server = http.createServer(function(req, res) {
    handle(req, res).catch(function(err) {
        console.error(err);
        if (!res.headersSent) json(res, 500, { error: 'AniRoll’s server ran into a problem. Try again in a moment.' });
    });
});

// Writes that failed (AniList busy or blocking this server) are retried once a minute
setInterval(function() {
    party.syncMembers()
        .then(retryPending)
        .catch(function(e) { console.error('background sync failed:', e.message); });
}, 60000);

server.listen(PORT, '0.0.0.0', function() {
    console.log('Aniroll API running on port ' + PORT);
});

// docker stop sends SIGTERM: stop taking requests, let the running ones finish, then leave.
// Without this, Node as PID 1 ignores the signal and is killed hard after ten seconds.
function shutDown(signal) {
    console.log(`${signal}: shutting down`);
    server.close(() => process.exit(0));
    party.closeStreams();
    playSync.closeWaiters();
    setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutDown('SIGTERM'));
process.on('SIGINT', () => shutDown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e && e.stack || e));
