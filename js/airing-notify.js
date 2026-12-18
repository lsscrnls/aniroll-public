// @ts-check
// Airing alerts (opt-in, Settings → Lists): while AniRoll is open, an episode of a show on your Watching or
// Planning list that is about to air or just aired lands in the notifications, as a toast and, if the browser
// allows it and the tab is in the background, as a system notification. No server involved: it reads the list
// the calendar and Home read anyway (one request when it starts, one every half hour, both through js/api.js).
import * as api from './api.js';
import { getState, titlePref, toast } from './store.js';
import { getToken, isLoggedIn } from './auth.js';
import { navigate } from './router.js';
import { listEntries, dueAlerts, pruneLog, alertText } from './airing-alerts.js';

const KEY = 'aniroll_airing_alerts';        // 'on' | absent: the browser's choice (DEVICE in accounts.js)
const LOG_KEY = 'aniroll_airing_log';       // delivered alerts: [{ key, at }], per account
const INBOX_KEY = 'aniroll_airing_inbox';   // what the notifications show: newest first, per account
const INBOX_MAX = 30;
const TICK_MS = 30 * 1000;
const REFRESH_MS = 30 * 60 * 1000;
const SYSTEM_MAX = 3;                       // more at once than this would only be noise

export const airingAlertsOn = () => { try { return localStorage.getItem(KEY) === 'on'; } catch { return false; } };

/** @param {boolean} on @returns {Promise<NotificationPermission | 'unsupported'>} */
export async function setAiringAlerts(on) {
    try { on ? localStorage.setItem(KEY, 'on') : localStorage.removeItem(KEY); } catch { /* this visit only */ }
    if (!on) { stop(); return permission(); }
    let perm = permission();
    if (perm === 'default') perm = await Notification.requestPermission().catch(() => 'default');
    start();
    return perm;
}

/** @returns {NotificationPermission | 'unsupported'} */
export function permission() { return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission; }

/** @param {string} key @returns {any[]} */
function read(key) {
    try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full: the next tick tries again */ } }

/** The alerts shown at the top of the notifications
 * @returns {{ id: string, mediaId: number, title: string, cover: string, text: string, at: number, unread: boolean }[]} */
export const airingInbox = () => read(INBOX_KEY);

export function markAiringRead() {
    const inbox = read(INBOX_KEY);
    if (!inbox.some(x => x.unread)) return;
    write(INBOX_KEY, inbox.map(x => ({ ...x, unread: false })));
}

let timer = 0;
let entries = /** @type {import('./airing-alerts.js').AlertEntry[]} */ ([]);
let loadedAt = 0;
let started = false;

export function start() {
    if (started || !airingAlertsOn() || !isLoggedIn()) return;
    started = true;
    tick();
    timer = window.setInterval(tick, TICK_MS);
}

export function stop() {
    started = false;
    clearInterval(timer);
    entries = [];
    loadedAt = 0;
}

async function refresh() {
    const user = getState().user;
    if (!user) return;
    const own = api.knownMediaList(user.id, 'ANIME');
    if (own && !loadedAt) { entries = listEntries(own); loadedAt = Date.now(); return; }
    if (Date.now() - loadedAt < REFRESH_MS) return;
    loadedAt = Date.now();
    try { entries = listEntries(await api.getMediaList(user.id, 'ANIME', getToken())); } catch { /* the next refresh tries again */ }
}

async function tick() {
    if (!started) return;
    await refresh();
    const now = Math.floor(Date.now() / 1000);
    const log = pruneLog(read(LOG_KEY), now);
    const due = dueAlerts(entries, now, { seen: log.map(x => x.key) });
    if (!due.length) return;
    // Written first: a second tab ticking right now finds them delivered
    write(LOG_KEY, [...log, ...due.map(a => ({ key: a.key, at: now }))]);

    const items = due.map(a => ({
        id: a.key, mediaId: a.mediaId, title: titlePref(a.media.title), cover: a.media.coverImage?.large || '',
        text: alertText(a), at: now, unread: true,
    }));
    write(INBOX_KEY, [...items.reverse(), ...read(INBOX_KEY)].slice(0, INBOX_MAX));
    bumpBadge(items.length);

    if (document.hidden && permission() === 'granted') {
        items.slice(0, SYSTEM_MAX).forEach(systemNotice);
        if (items.length > SYSTEM_MAX) systemNotice({ id: 'more', mediaId: 0, title: 'AniRoll', cover: '', text: `${items.length - SYSTEM_MAX} more episodes`, at: now, unread: true });
    } else {
        items.slice(0, SYSTEM_MAX).forEach(i => toast(`${i.title} — ${i.text}`, 'info', { action: { label: 'Open', run: () => navigate(`/anime/${i.mediaId}`) } }));
    }
    window.dispatchEvent(new CustomEvent('aniroll:airing-alert', { detail: { count: items.length } }));
}

function bumpBadge(n) {
    const badge = document.getElementById('notif-badge');
    if (!badge) return;
    const shown = badge.hidden ? 0 : parseInt(badge.textContent || '0', 10) || 0;
    const total = shown + n;
    badge.textContent = total > 9 ? '9+' : String(total);
    badge.hidden = false;
}

function systemNotice(i) {
    try {
        const n = new Notification(i.title, { body: i.text, icon: i.cover || undefined, tag: i.id });
        n.onclick = () => { window.focus(); if (i.mediaId) navigate(`/anime/${i.mediaId}`); n.close(); };
    } catch { /* some mobile browsers only allow notifications from a service worker */ }
}
