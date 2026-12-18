// @ts-check
// Demo mode: a visitor without an account tries AniRoll read-only.
//
// The demo is a stand-in session: aniroll_token is the fixed word 'demo' (never a real AniList token), the
// viewer is DEMO_USER, and nothing is ever written: mutations are refused before they leave api.js, and
// installGuard() keeps every request to AniRoll's own server from going out. Leaving purges everything the
// demo stored. This module has no static imports on purpose (api.js and auth.js import it).

export const DEMO_FLAG = 'aniroll_demo';
export const DEMO_TOKEN = 'demo';
const AVATAR = 'https://s4.anilist.co/file/anilistcdn/user/avatar';
export const DEMO_USER = { id: 424242, name: 'demo', avatar: { large: `${AVATAR}/large/default.png`, medium: `${AVATAR}/medium/default.png` } };

const MESSAGE = 'Demo is read-only. Log in to save.';
const BLOCKED_EVENT = 'aniroll:demo-blocked';

/** True while the demo session is the active one (flag and the stand-in token, both) */
export function isDemo() {
    try { return localStorage.getItem(DEMO_FLAG) === '1' && localStorage.getItem('aniroll_token') === DEMO_TOKEN; } catch { return false; }
}

/** Whether a GraphQL document's first operation is a mutation */
/** @param {string} queryText */
export function isMutation(queryText) {
    const text = String(queryText || '').replace(/#[^\n\r]*/g, ' ').trimStart();
    return /^mutation\b/.test(text);
}

export function demoBlockedError() {
    return Object.assign(new Error(MESSAGE), { demo: true, status: 403 });
}

let lastBlocked = 0;
/** Tells the UI a write was refused (at most once per 2 s) */
export function blocked() {
    const now = Date.now();
    if (now - lastBlocked < 2000) return;
    lastBlocked = now;
    try { window.dispatchEvent(new CustomEvent(BLOCKED_EVENT, { detail: { message: MESSAGE } })); } catch { /* no window */ }
}

/** Starts the demo for a visitor who is not logged in */
export async function enterDemo() {
    try {
        if (localStorage.getItem('aniroll_token')) return;
        // A first visit straight to #/demo: the visitor counts as new (marked up to date) before the demo
        // leaves keys behind, or the pop-up for returning visitors would greet them after the demo
        try { (await import('./whatsnew.js')).noteVisitor(); } catch { /* the pop-up may show once */ }
        localStorage.setItem(DEMO_FLAG, '1');
        localStorage.setItem('aniroll_token', DEMO_TOKEN);
        localStorage.setItem('aniroll_user', JSON.stringify(DEMO_USER));
    } catch { return; }
    history.replaceState(null, '', location.pathname + location.search + '#/');
    location.reload();
}

/** Removes the demo flag and what the demo stored; synchronous (no cache, no reload) */
export function purgeDemoKeysSync() {
    try {
        for (const k of Object.keys(localStorage)) {
            // Device settings stay: only the demo's own marks and the stand-in session go
            if (k === DEMO_FLAG || k === 'aniroll_token' || k === 'aniroll_user' || k === 'aniroll_user_ts') localStorage.removeItem(k);
        }
    } catch { /* nothing to remove */ }
}

/** Leaves the demo: everything it stored goes, then back to the start (or on to AniList's login) */
export async function exitDemo({ login = false } = {}) {
    try {
        // The cache is scoped by the viewer in aniroll_user, so it goes before that key does
        const api = await import('./api.js');
        await api.forgetAccountCache().catch(() => {});
    } catch { /* nothing cached */ }
    try {
        const { clearOwnKeys } = await import('./accounts.js');
        clearOwnKeys();
    } catch { /* the keys below still go */ }
    purgeDemoKeysSync();
    try {
        for (const k of Object.keys(sessionStorage)) if (k.startsWith('aniroll_')) sessionStorage.removeItem(k);
    } catch { /* no session storage */ }
    if (login) {
        const auth = await import('./auth.js');
        auth.rememberReturn();
        location.assign(auth.getLoginUrl(auth.CLIENT_ID));
        return;
    }
    location.hash = '/';
    location.reload();
}

/** @param {number} status @param {any} body */
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let guarded = false;
/** Replaces window.fetch: in the demo AniRoll's own server is never asked, and the demo token goes nowhere */
export function installGuard() {
    if (guarded || !isDemo()) return;
    guarded = true;
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
        let url;
        try { url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, location.href); } catch { return real(input, init); }
        const method = String(init?.method || (typeof input === 'object' && 'method' in input ? input.method : '') || 'GET').toUpperCase();
        if (url.origin === location.origin && url.pathname.startsWith('/api/')) {
            if (url.pathname === '/api/maintenance') return Promise.resolve(json(200, { maintenance: false }));
            if (method !== 'GET' && method !== 'HEAD') blocked();
            return Promise.resolve(json(403, { error: 'demo' }));
        }
        if (url.hostname === 'kitsu.io' || url.hostname.endsWith('.kitsu.io')) return Promise.resolve(json(404, { errors: [{ status: '404', title: 'demo' }] }));
        if (url.hostname === 'graphql.anilist.co') {
            // api.js decides what goes there; if a demo token slipped into the headers it is dropped here
            const headers = new Headers(init?.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined));
            if (headers.get('Authorization') === `Bearer ${DEMO_TOKEN}`) {
                headers.delete('Authorization');
                return real(input, { ...init, headers });
            }
        }
        return real(input, init);
    };
}
