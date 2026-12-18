import * as api from '../api.js';
import { getState, renderMediaCard, renderSkeletonCards, esc, titlePref, toast, LIST_EVENT, emitListChange, emitWatched, tintAttrs, GITHUB_URL, GITHUB_ICON } from '../store.js';
import { openDialog, showScorePrompt } from '../a11y.js';
import { isLoggedIn, getToken } from '../auth.js';
import { getActiveParty, startPartyFromPick, openPartyPicker } from './watchparty.js';
import { lenisScrollTo, stopLenis, startLenis } from '../animations.js';
import { renderHeadline, renderTour, renderMachine, renderParty, renderDnaTry, fillInvite, initLanding } from '../landing.js';
import { renderCinema, stop as stopCinema } from '../home-cinema.js';
import { setDismissed, syncDismissed, dismissedIds } from '../dismissed.js';
import { vipDevice, passkeysSupported } from '../passkeys.js';
import { isDemo, enterDemo, blocked } from '../demo.js';

export async function render({ content }) {
    if (!isLoggedIn()) {
        content.innerHTML = renderLanding();
        // What search engines show for the front page (the same as index.html's), not the headline
        document.title = 'AniRoll · Anime tracker for AniList: roll, track, watch together';
        content.querySelector('[data-demo-start]')?.addEventListener('click', () => enterDemo());
        return initLanding(content);
    }

    const token = getToken();
    content.innerHTML = `<div class="page-enter">
        <section class="ar-home" id="ar-home" aria-label="Up next" hidden></section>
        <section class="home-section jf-now-section" id="jf-now-section" hidden></section>
        <section class="home-section">
            <div class="section-header">
                <h2 class="section-title">Continue Watching</h2>
                <a href="#/list" class="section-link">View All</a>
            </div>
            <p class="home-catchup" id="home-catchup" hidden></p>
            <div id="continue-watching" class="scroll-row">${renderSkeletonCards(6)}</div>
        </section>
        ${extrasHtml()}
    </div>`;

    loadContinueWatching(token);
    loadFriendAndPopular(token);
    loadRecommendations(token);
    initPopularToggle();
    initFriendsTabs();
    initFriendsRowActions(token);

    // No Watch Party in the demo: nobody to watch with
    const removeFab = isDemo() ? () => {} : addWatchPartyFab();
    const stopNow = mountNowPlaying();
    return () => {
        removeFab();
        stopNow();
        stopCinema();
        clearTimeout(friendsRetryTimer);
        window.removeEventListener(LIST_EVENT, continueListHandler);
    };
}

// Starting soon, Friends and Recommended: Home's own markup, and the same for a home laid out differently
function extrasHtml() {
    return `
        <section class="home-section starting-soon" id="starting-soon" hidden>
            <div class="section-header">
                <h2 class="section-title">Starting soon</h2>
                <a href="#/list" class="section-link">Planning</a>
            </div>
            <div id="starting-soon-row" class="scroll-row"></div>
        </section>
        <section class="home-section home-popular-friends" style="margin-top:var(--space-xl)">
            <div class="section-header">
                <div class="friends-head">
                    <h2 class="section-title">Friends</h2>
                    <div class="friends-tabs" role="tablist">
                        <button class="friends-tab${getFriendsTab() === 'now' ? ' active' : ''}" data-tab="now" role="tab">Right now</button>
                        <button class="friends-tab${getFriendsTab() === 'popular' ? ' active' : ''}" data-tab="popular" role="tab">Popular this week</button>
                    </div>
                </div>
                <div class="friends-head-actions">
                    <a href="#/social" class="section-link">View All</a>
                    <button id="popular-friends-toggle" class="section-toggle" aria-label="Toggle section">
                        <svg data-icon="keyboard_arrow_down" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><path d="M6 9l6 6 6-6"/></svg>
                    </button>
                </div>
            </div>
            <div id="popular-friends-row" class="scroll-row">${renderSkeletonCards(6)}</div>
            <a href="#/social" class="friends-posts-link" id="friends-posts-link" hidden></a>
        </section>
        <section class="home-section" style="margin-top:var(--space-xl)">
            <div class="section-header">
                <h2 class="section-title">Recommended for You</h2>
            </div>
            <div id="recommendations-row" class="scroll-row">${renderSkeletonCards(6)}</div>
        </section>`;
}

// For a home page that draws the rest itself: the three sections go into `host` and load as they do here.
// Starting soon fills from the Planning list the caller already has, through soon(planning).
export function mountExtras(host) {
    const token = getToken();
    host.innerHTML = extrasHtml();
    loadFriendAndPopular(token);
    loadRecommendations(token);
    initPopularToggle();
    initFriendsTabs();
    initFriendsRowActions(token);
    return {
        soon: (planning) => renderStartingSoon(planning),
        stop: () => clearTimeout(friendsRetryTimer),
    };
}

// What the Watch Party button does: back to the running party, else pick a show for a new one
export function openParty() {
    if (getActiveParty()) window.location.hash = '#/watchparty';
    else showAnimePickerForParty();
}

// Live "now watching" card from the Jellyfin webhook — only once live tracking is set up
function mountNowPlaying() {
    if (!localStorage.getItem('aniroll_jf_hook')) return () => {};
    let render = null;
    const onNow = (e) => render?.(e.detail);
    window.addEventListener('aniroll:jf-now', onNow);
    Promise.all([import('../nowplaying.js'), import('../jellyfin.js')]).then(([np, jf]) => {
        render = (state) => np.renderNowCard(document.getElementById('jf-now-section'), state);
        render(jf.getNowState());
    });
    return () => window.removeEventListener('aniroll:jf-now', onNow);
}

function addWatchPartyFab() {
    const existing = document.querySelector('.wp-fab');
    if (existing) existing.remove();

    const fab = document.createElement('button');
    fab.className = 'wp-fab';
    fab.innerHTML = `
        <svg data-icon="live_tv" class="wp-fab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>
        </svg>
        <span class="wp-fab-label">Watch Party</span>`;
    fab.addEventListener('click', openParty);
    document.body.appendChild(fab);

    return () => {
        fab.remove();
        const picker = document.getElementById('wp-anime-picker');
        if (picker) { picker.remove(); startLenis(); }
    };
}

function showAnimePickerForParty() {
    const user = getState().user;
    if (!user) return;
    openPartyPicker({
        title: 'Start a Watch Party',
        sub: 'Pick an anime to watch with friends, from any of your lists',
        allLists: true,
        onPick: async (pick) => {
            if (!(await startPartyFromPick(pick))) return;
            toast('Watch Party started! Link copied.', 'success');
            window.location.hash = '#/watchparty';
        },
    });
}

const WEEK = 7 * 86400;
const STALLED_AFTER = 4 * WEEK;
// Aired but not watched yet
const behindOf = (e) => (e.media.nextAiringEpisode ? Math.max(0, e.media.nextAiringEpisode.episode - 1 - (e.progress || 0)) : 0);
// Untouched for four weeks while still on Watching
const stalledWeeks = (e) => {
    const idle = Date.now() / 1000 - (e.updatedAt || 0);
    return e.updatedAt && idle > STALLED_AFTER && !behindOf(e) ? Math.floor(idle / WEEK) : 0;
};

// One fact per card, the one that asks for something: what's waiting, else when the next one airs, else
// how far you are (the bar under the card shows the progress anyway)
function continueSub(e) {
    const m = e.media;
    const behind = behindOf(e);
    if (behind) return `${behind} behind`;
    const stalled = stalledWeeks(e);
    if (stalled) return `Untouched ${stalled} weeks`;
    if (m.nextAiringEpisode) return `Ep ${m.nextAiringEpisode.episode} in ${api.timeUntil(api.untilAiring(m.nextAiringEpisode))}`;
    return m.episodes ? `${e.progress}/${m.episodes} Ep` : `${e.progress} Ep`;
}

// ===== One line above Continue Watching: what aired since the last visit, and what the week asks for =====
const VISIT_KEY = 'aniroll_last_visit';
const VISIT_FROM_KEY = 'aniroll_visit_from';
// The last visit before this tab: kept for the whole tab, so coming back to Home keeps the same answer
function lastVisit() {
    let from = null;
    try {
        from = sessionStorage.getItem(VISIT_FROM_KEY);
        if (from === null) {
            from = localStorage.getItem(VISIT_KEY) || '0';
            sessionStorage.setItem(VISIT_FROM_KEY, from);
        }
        localStorage.setItem(VISIT_KEY, String(Math.floor(Date.now() / 1000)));
    } catch { /* no memory: no line */ }
    return Number(from) || 0;
}

const fmtMinutes = (min) => (min >= 60 ? `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}` : `${min} min`);

function renderCatchup(entries) {
    const el = document.getElementById('home-catchup');
    if (!el) return;
    const now = Date.now() / 1000;
    const since = lastVisit();
    // Weekly shows: the episodes before the next one aired a week apart each
    const aired = [];
    if (since) {
        for (const e of entries) {
            const next = e.media.nextAiringEpisode;
            if (!next) continue;
            for (let j = 1; next.episode - j >= 1 && next.airingAt - j * WEEK > since; j++) {
                if (next.episode - j > (e.progress || 0)) aired.push({ title: titlePref(e.media.title), ep: next.episode - j });
            }
        }
    }
    const len = (e) => e.media.duration || 24;
    const behindMin = entries.reduce((sum, e) => sum + behindOf(e) * len(e), 0);
    const weekNew = entries.filter(e => e.media.nextAiringEpisode && e.media.nextAiringEpisode.airingAt - now < WEEK);
    const weekMin = weekNew.reduce((sum, e) => sum + len(e), 0);
    const parts = [];
    if (aired.length) {
        const names = [...new Set(aired.map(a => a.title))];
        parts.push(`<strong>${aired.length} new episode${aired.length > 1 ? 's' : ''}</strong> since your last visit (${esc(names.slice(0, 3).join(', '))}${names.length > 3 ? ` and ${names.length - 3} more` : ''})`);
    }
    if (behindMin) parts.push(`${fmtMinutes(behindMin)} to catch up`);
    if (weekMin) parts.push(`${weekNew.length} new this week ≈ ${fmtMinutes(weekMin)}`);
    el.hidden = !parts.length;
    el.innerHTML = parts.join(' · ');
}

function continuePct(e) {
    return e.media.episodes ? Math.min(100, e.progress / e.media.episodes * 100) : 0;
}

const CONTINUE_STATUSES = ['CURRENT', 'REPEATING'];
const CONTINUE_EMPTY = '<div class="empty-state" style="padding:var(--space-lg)"><div class="empty-state-sub">Nothing currently watching</div></div>';
let continueListHandler = null;

// Fade + collapse a card out of the Continue Watching row
function removeContinueCard(row, card) {
    let finished = false;
    const done = () => {
        if (finished) return;
        finished = true;
        card.remove();
        if (!row.querySelector('.media-card')) row.innerHTML = CONTINUE_EMPTY;
    };
    if (typeof gsap === 'undefined') return done();
    gsap.timeline({ onComplete: done })
        .to(card, { opacity: 0, scale: 0.85, duration: 0.25, ease: 'power2.in' })
        .to(card, { flexBasis: 0, width: 0, duration: 0.3, ease: 'power2.inOut' });
    // Throttled/background tabs can stall the animation — the card must still leave
    setTimeout(done, 700);
}

const ICON_EVENT = '<svg data-icon="event" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/></svg>';

// Shows on the Planning list that haven't started yet but have a date: the next premieres, soonest first
function renderStartingSoon(planning) {
    const section = document.getElementById('starting-soon');
    const row = document.getElementById('starting-soon-row');
    if (!section || !row) return;
    const now = Date.now() / 1000;
    const soon = planning
        .filter(e => e.media.status === 'NOT_YET_RELEASED' && e.media.nextAiringEpisode?.airingAt > now)
        .sort((a, b) => a.media.nextAiringEpisode.airingAt - b.media.nextAiringEpisode.airingAt)
        .slice(0, 12);
    section.hidden = !soon.length;
    row.innerHTML = soon.map(e => {
        const m = e.media;
        const next = m.nextAiringEpisode;
        return `<div class="media-card starting-soon-card"${tintAttrs(m, 'flex:0 0 150px')} data-media-id="${m.id}" data-open="${m.id}" role="button" tabindex="0">
            <img class="media-card-img" src="${esc(m.coverImage?.large || '')}" alt="" loading="lazy">
            <div class="media-card-overlay">
                <div class="media-card-title">${esc(titlePref(m.title))}</div>
                <div class="media-card-sub starting-soon-when">${ICON_EVENT}<span><strong>Episode ${next.episode}</strong> in ${api.timeUntil(api.untilAiring(next))}</span></div>
            </div>
        </div>`;
    }).join('');
}

async function loadContinueWatching(token) {
    try {
        const user = getState().user;
        if (!user) return;
        const lists = await api.getMediaList(user.id, 'ANIME', token);
        const planning = lists.find(l => l.status === 'PLANNING')?.entries || [];
        renderStartingSoon(planning);
        // Watching and rewatching both continue here
        const entries = lists.filter(l => CONTINUE_STATUSES.includes(l.status) && !l.isCustomList)
            .flatMap(l => l.entries)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 20);
        renderCatchup(entries);

        const el = document.getElementById('continue-watching');
        if (!el) return;

        // For the M3 design's hero (js/m3.js); kept on window in case that module loads later
        window.__anirollContinue = { entries, name: user.name, planning };
        document.dispatchEvent(new CustomEvent('aniroll:continue-watching', { detail: window.__anirollContinue }));

        // AniRoll's own hero and data strip (js/home-cinema.js). "Watched episode N" goes through the card's
        // own +1, so saving and the row stay one code path; the hero follows a moment later
        const cinema = document.getElementById('ar-home');
        renderCinema(cinema, entries, user.name, planning);
        cinema?.addEventListener('click', (ev) => {
            const inc = ev.target.closest('[data-ar-inc]');
            if (!inc) return;
            el.querySelector(`.cw-inc[data-entry-id="${inc.dataset.arInc}"]`)?.click();
            setTimeout(() => renderCinema(cinema, entries, user.name, planning), 60);
        });

        if (entries.length === 0) {
            el.innerHTML = CONTINUE_EMPTY;
            return;
        }

        // The first show is Home's hero in both designs, so the row starts with the second. Its card stays in
        // the row, hidden: the hero's "Watched episode N" clicks that card's +1. Only the hero? Then no row.
        el.closest('section').hidden = entries.length === 1;
        el.innerHTML = entries.map((e, i) => {
            const m = e.media;
            return `
                <div class="media-card"${tintAttrs(m, 'flex:0 0 150px')} data-media-id="${m.id}" data-open="${m.id}"${i ? '' : ' hidden'}>
                    <img class="media-card-img" src="${m.coverImage?.large || ''}" alt="" loading="lazy">
                    ${!m.episodes || e.progress < m.episodes ? `<button class="cw-inc" data-entry-id="${e.id}" title="Mark next episode watched">+1</button>` : ''}
                    ${stalledWeeks(e) ? `<button class="cw-pause" data-pause-id="${e.id}" title="Move to Paused">Pause</button>` : ''}
                    <div class="media-card-overlay">
                        <div class="media-card-title" data-open="${m.id}" role="button" tabindex="0">${esc(titlePref(m.title))}</div>
                        <div class="media-card-sub">${continueSub(e)}</div>
                    </div>
                    <div class="progress-bar" style="position:absolute;bottom:0;left:0;right:0;border-radius:0">
                        <div class="progress-bar-fill" style="width:${continuePct(e)}%"></div>
                    </div>
                </div>`;
        }).join('');

        // "+1" on the card: capture phase so the card's own onclick (open detail) never fires
        const byId = new Map(entries.map(e => [e.id, e]));
        const chains = new Map();
        el.addEventListener('click', async (ev) => {
            const pause = ev.target.closest('.cw-pause');
            if (pause) {
                ev.stopPropagation();
                const entry = byId.get(Number(pause.dataset.pauseId));
                if (!entry) return;
                try {
                    const saved = await api.saveMediaListEntry({ id: entry.id, status: 'PAUSED' }, token, { mirror: false });
                    emitListChange({ mediaId: entry.media.id, status: saved.status, progress: saved.progress });
                    toast(`${titlePref(entry.media.title)} moved to Paused`, 'success');
                } catch (err) { toast(err.message, 'error'); }
                return;
            }
            const btn = ev.target.closest('.cw-inc');
            if (!btn) return;
            ev.stopPropagation();
            const entry = byId.get(Number(btn.dataset.entryId));
            const max = entry?.media.episodes;
            if (!entry || (max && entry.progress >= max)) return;
            if (isDemo()) { blocked(); return; }

            entry.progress++;
            emitWatched(entry.media, entry.progress);
            const card = btn.closest('.media-card');
            card.querySelector('.media-card-sub').textContent = continueSub(entry);
            card.querySelector('.progress-bar-fill').style.width = `${continuePct(entry)}%`;
            if (max && entry.progress >= max) btn.remove();

            // Serialize per entry so rapid clicks can't land out of order on AniList
            const target = entry.progress;
            chains.set(entry.id, (chains.get(entry.id) || Promise.resolve()).then(async () => {
                if (target !== entry.progress) return; // a newer click will save
                const vars = api.progressVars(entry, target, max);
                try {
                    const saved = await api.saveMediaListEntry(vars, token);
                    Object.assign(entry, { status: saved.status, startedAt: saved.startedAt, completedAt: saved.completedAt, repeat: saved.repeat });
                    if (vars.status === 'COMPLETED') {
                        toast(`Completed ${titlePref(entry.media.title)}`, 'success');
                        if (!entry.score) askFinishScore(entry, token);
                    }
                    if (!CONTINUE_STATUSES.includes(saved.status)) removeContinueCard(el, card);
                } catch (err) { toast(err.message, 'error'); }
            }));
        }, true);

        // Follow changes made elsewhere (detail panel): leave the row when no longer watching, else update progress
        window.removeEventListener(LIST_EVENT, continueListHandler);
        continueListHandler = (ev) => {
            const { mediaId, status, progress, removed } = ev.detail || {};
            const card = el.querySelector(`.media-card[data-media-id="${mediaId}"]`);
            const entry = entries.find(x => x.media.id === mediaId);
            if (!card || !entry) return;
            if (removed || (status && !CONTINUE_STATUSES.includes(status))) {
                removeContinueCard(el, card);
                return;
            }
            if (progress != null) {
                entry.progress = progress;
                card.querySelector('.media-card-sub').textContent = continueSub(entry);
                card.querySelector('.progress-bar-fill').style.width = `${continuePct(entry)}%`;
                const max = entry.media.episodes;
                if (max && progress >= max) card.querySelector('.cw-inc')?.remove();
            }
        };
        window.addEventListener(LIST_EVENT, continueListHandler);
    } catch (err) {
        console.error('Continue watching error:', err);
    }
}

// Finishing a show is the moment people rate it: one question, saved with one request
async function askFinishScore(entry, token) {
    const score = await showScorePrompt({ title: titlePref(entry.media.title), message: 'You finished it. How was it?' });
    if (!score) return;
    try {
        const saved = await api.saveMediaListEntry({ id: entry.id, scoreRaw: score }, token, { mirror: false });
        entry.score = saved.score;
        emitListChange({ mediaId: entry.media.id, status: saved.status, progress: saved.progress, score: saved.score });
        toast(`Score saved: ${score}`, 'success');
    } catch (err) { toast(err.message, 'error'); }
}

// ===== Friends: "Right now" + "Popular this week" (one feed, grouped per show) =====
const FRIENDS_TAB_KEY = 'aniroll_friends_tab';
const DAY = 86400;
let friendsData = null;

// Inline stroke icons in the style of the Watch Party FAB / Compare button — no emoji
const FR_ICONS = {
    play: '<svg data-icon="play_arrow" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l10.5-6.5z"/></svg>',
    check: '<svg data-icon="check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    bookmark: '<svg data-icon="bookmark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4h12v16l-6-4-6 4z"/></svg>',
    pause: '<svg data-icon="pause" viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1"/><rect x="13.5" y="5" width="4" height="14" rx="1"/></svg>',
    drop: '<svg data-icon="close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>',
    repeat: '<svg data-icon="repeat" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 014-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 01-4 4H4"/></svg>',
    plus: '<svg data-icon="add" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    people: '<svg data-icon="group" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6.5 6.5-6.5s6.5 2.9 6.5 6.5"/><circle cx="17" cy="9" r="2.5"/><path d="M21.5 19c0-2.5-2-4.5-4.5-4.5"/></svg>',
    chat: '<svg data-icon="chat" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 01-11.6 7.1L4 20l1.1-4.6A8 8 0 1121 12z"/></svg>',
    arrow: '<svg data-icon="arrow_forward" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg>',
};

// ListActivity.status is free text: "watched episode", "read chapter", "completed", "plans to watch", "rewatched episode", …
function activityKind(status = '') {
    const s = status.toLowerCase();
    if (s.includes('completed')) return 'completed';
    if (s.includes('plans')) return 'planning';
    if (s.includes('paused')) return 'paused';
    if (s.includes('dropped')) return 'dropped';
    if (/^re(watched|read)/.test(s)) return 'repeating';
    return 'watching';
}

const KIND_ICON = { watching: FR_ICONS.play, repeating: FR_ICONS.repeat, completed: FR_ICONS.check, planning: FR_ICONS.bookmark, paused: FR_ICONS.pause, dropped: FR_ICONS.drop };

function activityLabel(a) {
    const kind = activityKind(a.status);
    const manga = a.media?.type === 'MANGA';
    const unit = manga ? 'Ch' : 'Ep';
    const prog = a.progress ? `${unit} ${String(a.progress).replace(/\s*-\s*/, '–')}` : '';
    const text = {
        watching: prog || (manga ? 'Reading' : 'Watching'),
        repeating: prog ? `${manga ? 'Reread' : 'Rewatch'} ${prog}` : (manga ? 'Rereading' : 'Rewatching'),
        completed: 'Completed',
        planning: 'Planned',
        paused: 'Paused',
        dropped: 'Dropped',
    }[kind];
    return { kind, text };
}

// Feed is newest-first → one group per show, each friend with their newest activity
function groupByMedia(activities) {
    const map = new Map();
    for (const a of activities) {
        const m = a.media;
        if (!m?.id || !a.user?.id) continue;
        let g = map.get(m.id);
        if (!g) {
            g = { media: m, latest: a, friends: new Map() };
            map.set(m.id, g);
        }
        if (!g.friends.has(a.user.id)) g.friends.set(a.user.id, { user: a.user, activity: a });
    }
    return [...map.values()].map(g => ({ ...g, friends: [...g.friends.values()] }));
}

function renderFriendCard(g, tab) {
    const m = g.media;
    const lead = g.friends[0];
    const { kind, text } = activityLabel(lead.activity);
    const others = g.friends.length - 1;
    const entry = m.mediaListEntry;
    const unit = m.type === 'MANGA' ? 'Ch' : 'Ep';
    const mine = entry
        ? `<div class="fr-mine">${entry.status === 'PLANNING' ? 'On your list' : `You · ${unit} ${entry.progress || 0}`}</div>`
        : `<button class="fr-plan" data-media-id="${m.id}" title="Add to your Planning list">${FR_ICONS.plus}<span>Plan</span></button>`;
    const avatars = g.friends.slice(0, 4).map(f =>
        `<img class="fr-avatar fr-${activityKind(f.activity.status)}" src="${esc(f.user.avatar?.medium || '')}" alt="${esc(f.user.name)}" title="${esc(f.user.name)} · ${esc(activityLabel(f.activity).text)}" loading="lazy">`).join('');
    const line = tab === 'popular'
        ? `<span class="fr-line-icon">${FR_ICONS.people}</span><span class="fr-line-text">${g.friends.length} friend${g.friends.length > 1 ? 's' : ''}</span>`
        : `<span class="fr-line-icon fr-${kind}">${KIND_ICON[kind]}</span><span class="fr-line-text"><strong>${esc(lead.user.name)}</strong>${others ? ` +${others}` : ''} · ${esc(text)}</span>`;

    // Not a button itself: it holds one (Plan). Its title opens the show, from the keyboard too
    return `<div class="media-card fr-card"${tintAttrs(m, 'flex:0 0 150px')} data-media-id="${m.id}" data-open="${m.id}">
        <img class="media-card-img" src="${m.coverImage?.large || ''}" alt="" loading="lazy">
        ${mine}
        <div class="media-card-overlay">
            <div class="fr-avatars">${avatars}</div>
            <div class="media-card-title" data-open="${m.id}" role="button" tabindex="0">${esc(titlePref(m.title))}</div>
            <div class="fr-line">${line}</div>
            <div class="fr-time">${api.timeAgo(g.latest.createdAt)}</div>
        </div>
    </div>`;
}

function getFriendsTab() {
    try { return localStorage.getItem(FRIENDS_TAB_KEY) === 'popular' ? 'popular' : 'now'; } catch { return 'now'; }
}

function renderFriendsTab(tab, animate = true) {
    const row = document.getElementById('popular-friends-row');
    if (!row || !friendsData) return;
    document.querySelectorAll('.friends-tab').forEach(b => {
        b.classList.toggle('active', b.dataset.tab === tab);
        b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    });

    const groups = friendsData[tab];
    const html = groups.length
        ? groups.map(g => renderFriendCard(g, tab)).join('')
        : `<div class="empty-state" style="padding:var(--space-lg)"><div class="empty-state-sub">${tab === 'now' ? 'No friend activity lately' : 'Nothing popular among your friends this week'}</div></div>`;

    const collapsed = document.getElementById('popular-friends-toggle')?.classList.contains('collapsed');
    const canAnimate = animate && !collapsed && typeof gsap !== 'undefined' && row.children.length;
    if (!canAnimate) {
        row.innerHTML = html;
        row.scrollLeft = 0;
        // Keep the collapsed state's hidden cards consistent with initPopularToggle
        if (collapsed && typeof gsap !== 'undefined') gsap.set(row.children, { opacity: 0, y: 40, scale: 0.85 });
        return;
    }

    let swapped = false;
    const swap = () => {
        if (swapped) return;
        swapped = true;
        row.innerHTML = html;
        row.scrollLeft = 0;
        gsap.from(row.children, { opacity: 0, y: 12, duration: 0.35, stagger: 0.03, ease: 'power3.out' });
    };
    gsap.to(row.children, { opacity: 0, y: 8, duration: 0.15, stagger: 0.01, onComplete: swap });
    setTimeout(swap, 400); // throttled tabs can stall the fade — content must still switch
}

function initFriendsTabs() {
    document.querySelectorAll('.friends-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            if (btn.classList.contains('active')) return;
            try { localStorage.setItem(FRIENDS_TAB_KEY, tab); } catch { /* storage blocked */ }
            renderFriendsTab(tab);
        });
    });
}

// "+ Plan" on a friend card — capture phase so the card's own onclick (open detail) never fires
function initFriendsRowActions(token) {
    const row = document.getElementById('popular-friends-row');
    row?.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('.fr-plan');
        if (!btn) return;
        ev.stopPropagation();
        btn.disabled = true;
        const mediaId = Number(btn.dataset.mediaId);
        try {
            const saved = await api.saveMediaListEntry({ mediaId, status: 'PLANNING' }, token);
            for (const g of [...(friendsData?.now || []), ...(friendsData?.popular || [])]) {
                if (g.media.id === mediaId) g.media.mediaListEntry = { status: saved.status, progress: saved.progress };
            }
            btn.outerHTML = '<div class="fr-mine">On your list</div>';
            toast('Added to Planning', 'success');
            emitListChange({ mediaId, status: saved.status, progress: saved.progress });
        } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
        }
    }, true);
}

let friendsRetryTimer = null;

// A failed feed request used to hide the whole section, which looked like the feature was gone.
// Now it stays with a reason and a retry; after a rate-limit pause it retries once by itself.
function renderFriendsError(row, err, token) {
    const limited = !!err?.rateLimited;
    const wait = api.rateLimitWaitMs();
    const reason = limited
        ? `AniList is rate limiting — friend activity loads again in ${Math.max(1, Math.ceil(wait / 60000))} min`
        : err?.throttled ? 'AniRoll is holding back requests for a moment' : "Couldn't load friend activity";
    row.innerHTML = `<div class="empty-state" style="padding:var(--space-lg)">
        <div class="empty-state-sub">${reason}</div>
        <button class="glass-btn glass-btn-secondary glass-btn-sm" id="friends-retry" style="margin-top:var(--space-sm)">Try again</button>
    </div>`;
    row.querySelector('#friends-retry').addEventListener('click', () => {
        row.innerHTML = renderSkeletonCards(6);
        loadFriendAndPopular(token);
    });
    if (!limited && !err?.throttled) api.reportIssue(`Friends feed failed: ${err?.message || err}`);
    clearTimeout(friendsRetryTimer);
    if (limited && wait) {
        friendsRetryTimer = setTimeout(() => {
            if (document.getElementById('popular-friends-row') === row) loadFriendAndPopular(token);
        }, wait + 2000);
    }
}

async function loadFriendAndPopular(token) {
    const row = document.getElementById('popular-friends-row');
    if (!row) return;
    clearTimeout(friendsRetryTimer);
    let feed;
    try {
        // One page (25 activities) is enough for both tabs — a second page doubled the cost
        feed = await api.getActivityFeed(1, true, token);
    } catch (err) {
        console.warn('Friends feed failed:', err.message);
        return renderFriendsError(row, err, token);
    }
    try {
        const userId = getState().user?.id;
        const pages = [feed];
        const seen = new Set();
        const acts = pages.flatMap(p => p?.activities || [])
            .filter(a => a && a.type !== 'MESSAGE' && a.user?.id !== userId && !seen.has(a.id) && seen.add(a.id));

        const now = Date.now() / 1000;
        // Hidden shows (js/dismissed.js) stay out of these rows too
        const hidden = dismissedIds();
        const listActs = acts.filter(a => a.media && !hidden.has(a.media.id));
        let recent = listActs.filter(a => now - a.createdAt < 3 * DAY);
        if (!recent.length) recent = listActs; // quiet friends: show the latest instead of nothing

        friendsData = {
            now: groupByMedia(recent).slice(0, 15),
            popular: groupByMedia(listActs.filter(a => now - a.createdAt < 7 * DAY))
                .sort((a, b) => b.friends.length - a.friends.length || b.latest.createdAt - a.latest.createdAt)
                .slice(0, 15),
        };
        // Empty tabs render their own "nothing yet" note — the section never disappears
        renderFriendsTab(getFriendsTab(), false);

        // Text posts don't fit a cover row — point to Social instead
        const posts = acts.filter(a => a.type === 'TEXT' && now - a.createdAt < 3 * DAY).length;
        const link = document.getElementById('friends-posts-link');
        if (link && posts) {
            link.innerHTML = `${FR_ICONS.chat}<span>${posts} new post${posts > 1 ? 's' : ''} from friends</span>${FR_ICONS.arrow}`;
            link.hidden = false;
        }
    } catch (err) {
        console.error('Friends section error:', err);
        renderFriendsError(row, err, token);
    }
}

async function loadRecommendations(token) {
    try {
        const user = getState().user;
        if (!user) return;
        const recs = await api.getRecommendations(user.id, token);
        const el = document.getElementById('recommendations-row');
        if (!el) return;

        if (!recs.length) {
            el.innerHTML = '<div class="empty-state" style="padding:var(--space-lg)"><div class="empty-state-sub">Watch more anime to get recommendations</div></div>';
            return;
        }

        el.innerHTML = recs.map(r => `<div style="flex:0 0 150px">${renderMediaCard(r.media, false, { ...r, dismissable: true })}</div>`).join('');
        // "Not interested": the card goes, with a moment to take it back
        el.addEventListener('click', (ev) => {
            const btn = ev.target.closest('[data-dismiss]');
            if (!btn) return;
            ev.stopPropagation();
            const id = Number(btn.dataset.dismiss);
            const cell = btn.closest('.media-card').parentElement;
            const next = cell.nextSibling;
            setDismissed(id, true);
            cell.remove();
            toast('Not shown again', 'success', { action: { label: 'Undo', run: () => { setDismissed(id, false); el.insertBefore(cell, next); } } });
        }, true);
        // Choices made on another device arrive a moment later
        syncDismissed().then(ids => el.querySelectorAll('[data-dismiss]').forEach(b => { if (ids.has(Number(b.dataset.dismiss))) b.closest('.media-card').parentElement.remove(); }));
    } catch (err) {
        console.error('Recommendations error:', err);
        const el = document.getElementById('recommendations-row');
        if (el) el.innerHTML = '';
    }
}

function initPopularToggle() {
    const btn = document.getElementById('popular-friends-toggle');
    const row = document.getElementById('popular-friends-row');
    if (!btn || !row) return;

    let isAnimating = false;
    const spring = 'elastic.out(1, 0.5)';

    const stored = localStorage.getItem('popularFriendsCollapsed');
    if (stored === 'true') {
        gsap.set(row, { height: 0, overflow: 'hidden' });
        gsap.set(row.children, { opacity: 0, y: 40, scale: 0.85 });
        gsap.set(btn.querySelector('svg'), { rotation: -90 });
        btn.classList.add('collapsed');
    }

    btn.addEventListener('click', () => {
        if (isAnimating) return;
        isAnimating = true;
        const isCollapsed = btn.classList.contains('collapsed');
        const cards = row.children;

        if (isCollapsed) {
            const section = row.closest('.home-section');
            gsap.set(row, { height: 'auto', overflow: 'hidden' });
            const fullH = row.scrollHeight;
            gsap.set(row, { height: 0 });

            let prevH = 0;
            const needsScroll = () => section.getBoundingClientRect().bottom > window.innerHeight - 40;

            const tl = gsap.timeline({
                onComplete: () => {
                    gsap.set(row, { clearProps: 'height,overflow' });
                    isAnimating = false;
                }
            });

            tl.to(btn.querySelector('svg'), {
                rotation: 0, duration: 0.6, ease: spring
            }, 0);

            tl.to(btn, {
                scale: 1.2, duration: 0.15, ease: 'power2.out',
                yoyo: true, repeat: 1
            }, 0);

            tl.to(row, {
                height: fullH, duration: 0.55,
                ease: 'power4.out',
                onUpdate() {
                    const curH = row.offsetHeight;
                    const delta = curH - prevH;
                    prevH = curH;
                    if (delta > 0 && needsScroll()) {
                        window.scrollBy(0, delta);
                    }
                }
            }, 0);

            tl.to(cards, {
                opacity: 1, y: 0, scale: 1,
                duration: 0.6, ease: spring,
                stagger: 0.04
            }, 0.15);

            btn.classList.remove('collapsed');
        } else {
            const rowH = row.offsetHeight;
            const sectionTop = row.closest('.home-section').getBoundingClientRect().top + window.scrollY;
            gsap.set(row, { height: rowH, overflow: 'hidden' });

            const tl = gsap.timeline({
                onComplete: () => {
                    gsap.set(row, { height: 0 });
                    gsap.set(cards, { opacity: 0, y: 40, scale: 0.85 });
                    isAnimating = false;
                    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
                    if (window.scrollY > maxScroll) {
                        lenisScrollTo(Math.max(0, sectionTop - 100), { duration: 0.8 });
                    }
                }
            });

            tl.to(btn.querySelector('svg'), {
                rotation: -90, duration: 0.5, ease: 'back.out(2)'
            }, 0);

            tl.to(cards, {
                opacity: 0, y: -20, scale: 0.9,
                duration: 0.3, ease: 'power2.in',
                stagger: { each: 0.02, from: 'end' }
            }, 0);

            tl.to(row, {
                height: 0, duration: 0.45,
                ease: 'power3.inOut'
            }, 0.15);

            btn.classList.add('collapsed');
        }

        localStorage.setItem('popularFriendsCollapsed', !isCollapsed);
    });
}

function renderLanding() {
    return `<div class="page-enter lp">
        <section class="landing-hero lp-hero">
            <div class="lp-hero-text">
                <h1 class="landing-title">${renderHeadline(['Roll it.', 'Track it.', 'Watch together.'], false)}</h1>
                <p class="landing-sub">Let AniRoll pick tonight’s show from your Planning list, follow every airing, watch with friends and play from your own Jellyfin. Your AniList keeps up by itself.</p>
                <div class="lp-actions">
                    <button class="lp-btn lp-btn-filled" data-login>Get started with AniList</button>
                    <button class="lp-btn lp-btn-tonal" type="button" data-demo-start>Try the demo</button>
                    <button class="lp-btn lp-btn-tonal" type="button" data-scroll-to="lp-tour">See what’s inside</button>
                    ${vipDevice() && passkeysSupported() ? '<button class="lp-btn lp-btn-tonal" type="button" data-passkey-login>Sign in with a passkey</button>' : ''}
                </div>
            </div>
            ${renderMachine()}
        </section>
        ${renderTour()}
        ${renderDnaTry()}
        ${renderParty()}
        <div id="trending-preview">
            <div class="section-header">
                <h2 class="section-title">Trending now</h2>
            </div>
            <div id="landing-trending" class="scroll-row">${renderSkeletonCards(6)}</div>
        </div>
        <div class="landing-foot"><button type="button" class="whatsnew-link">What's new</button><a class="landing-foot-link" href="${GITHUB_URL}" target="_blank" rel="noopener">${GITHUB_ICON}Source on GitHub</a></div>
    </div>`;
}

export function loadLandingTrending() {
    // Currently airing only: movies and ONAs without a next episode have nothing to follow. Asks for more than
    // it shows because the filter drops some; falls back to the plain list if too few are airing
    api.getTrending('ANIME', 1, 40).then(all => {
        const airing = all.filter(m => m.nextAiringEpisode && m.status === 'RELEASING');
        const media = (airing.length >= 6 ? airing : all).slice(0, 15);
        const page = document.querySelector('.lp');
        if (page) fillInvite(page, media);
        const el = document.getElementById('landing-trending');
        if (el) {
            el.innerHTML = media.map(m => `<div style="flex:0 0 150px">${renderMediaCard({ ...m, title: shortTitle(m.title) })}</div>`).join('');
            // A title cut by the two-line limit is one hover away in full
            el.querySelectorAll('.media-card').forEach(card => {
                const m = media.find(x => String(x.id) === card.dataset.id);
                const t = card.querySelector('.media-card-title');
                if (m && t) t.title = shortTitle(m.title).userPreferred;
            });
        }
        setupTryRoll(media);
    }).catch(landingOffline);
}

// The shorter of the English and romaji titles (long subtitles make the card unreadable), kept in every slot
// so the card's own title setting can't bring the long one back
function shortTitle(t) {
    const names = [t?.english, t?.romaji, t?.userPreferred].filter(Boolean);
    if (!names.length) return t;
    const best = names.reduce((a, b) => (b.length < a.length ? b : a));
    return { ...t, userPreferred: best, english: best, romaji: best, native: best };
}

// AniList didn't answer: say so where the shows would be, with a way to ask again, instead of skeletons forever
function landingOffline() {
    const retry = '<button type="button" class="lp-btn lp-btn-tonal" data-landing-retry>Try again</button>';
    const row = document.getElementById('landing-trending');
    if (row) row.innerHTML = `<div class="empty-state landing-offline"><div class="empty-state-text">AniList isn’t answering right now</div>
        <div class="empty-state-sub">Trending shows appear here once it’s back.</div>${retry}</div>`;
    const box = document.getElementById('landing-try');
    if (box) {
        box.classList.add('is-offline');
        const result = box.querySelector('#try-result');
        if (result) result.innerHTML = `AniList isn’t answering right now, so there’s nothing to roll yet. ${retry}`;
    }
    document.querySelectorAll('[data-landing-retry]').forEach(btn => btn.addEventListener('click', () => {
        box?.classList.remove('is-offline');
        if (row) row.innerHTML = renderSkeletonCards(6);
        const result = box?.querySelector('#try-result');
        if (result) result.textContent = 'Can’t decide? Roll one of this week’s trending shows.';
        loadLandingTrending();
    }, { once: true }));
}

// The hero's roll, from the trending shows the page loaded anyway (no request of its own)
function setupTryRoll(media) {
    const box = document.getElementById('landing-try');
    const pool = media.filter(m => m.coverImage?.large);
    if (!box || pool.length < 3) return;
    const reel = box.querySelector('#try-reel');
    const btn = box.querySelector('#try-roll');
    // Before the first roll the window shows a cover, not an empty frame
    let shown = pool[0];
    reel.innerHTML = `<div class="roll-item"><img src="${esc(shown.coverImage.large)}" alt=""></div>`;
    // Every cover the reel can show is loaded now, not while it spins past (they flew by as empty frames)
    const loaded = pool.map(m => { const img = new Image(); img.src = m.coverImage.large; return img.decode().catch(() => {}); });
    btn.disabled = false;
    let rolling = false;
    btn.addEventListener('click', async () => {
        if (rolling) return;
        rolling = true;
        btn.disabled = true;
        box.classList.add('is-rolling');
        const winner = pool[Math.floor(Math.random() * pool.length)];
        // The reel starts on the cover it shows now, so nothing jumps
        const strip = [shown, ...Array.from({ length: 20 }, () => pool[Math.floor(Math.random() * pool.length)]), winner];
        const [{ playReel }] = await Promise.all([
            import('../reel.js'),
            // A slow connection waits a moment for the covers, but never long
            Promise.race([Promise.all(loaded), new Promise(r => setTimeout(r, 800))]),
        ]);
        playReel({
            windowEl: box.querySelector('#try-window'),
            reelEl: reel,
            covers: strip.map(m => m.coverImage.large),
            onDone: () => {
                shown = winner;
                rolling = false;
                box.classList.remove('is-rolling');
                btn.disabled = false;
                btn.textContent = 'Roll again';
                box.querySelector('#try-result').innerHTML = `Tonight: <a href="#/anime/${winner.id}">${esc(titlePref(winner.title))}</a>. Logged in, Roll picks from your own Planning list.`;
            },
        });
    });
}
