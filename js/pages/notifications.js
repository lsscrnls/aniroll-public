// @ts-check
import * as api from '../api.js';
import { esc, titlePref, emptyIcon, loginState, SKELETON, toast } from '../store.js';
import { getToken, isLoggedIn } from '../auth.js';
import { airingInbox, markAiringRead } from '../airing-notify.js';

const LOGIN_TEXT = ['Log in to see your notifications', 'New episodes of your shows, replies and likes from AniList, in one place.'];

// The whole page (the panel's maximize button leads here): everything at once, a button for more
export async function render({ content }) {
    if (!isLoggedIn()) {
        content.innerHTML = loginState(emptyIcon('bell'), ...LOGIN_TEXT);
        return;
    }
    content.innerHTML = `<div class="page-enter">
        <h1 class="section-title" style="margin-bottom:var(--space-lg)">Notifications</h1>
        <div class="notif-host"></div>
    </div>`;
    mount(content.querySelector('.notif-host'), false);
}

// The panel beside the page (the bell): only what is new; the earlier ones on request, then more as it scrolls
export function renderPanel(body) {
    if (!isLoggedIn()) {
        body.innerHTML = loginState(emptyIcon('bell'), ...LOGIN_TEXT);
        return;
    }
    mount(body, true);
}

function mount(host, panel) {
    const token = getToken();
    host.innerHTML = `
        <div class="notif-caught-up" hidden>Nothing new</div>
        <div class="box notif-list"${panel ? '' : ' id="notif-list"'}></div>
        <div class="notif-earlier" hidden><button class="glass-btn glass-btn-secondary">Show earlier</button></div>
        <div class="notif-more" hidden><button class="glass-btn glass-btn-secondary">Load more</button></div>`;
    const list = host.querySelector('.notif-list');
    const earlier = host.querySelector('.notif-earlier');
    const more = host.querySelector('.notif-more');
    let page = 1;
    let hasNext = false;
    let unread = 0;
    let loading = false;

    // In the panel the next page comes by itself once the end of the list scrolls into view
    const autoMore = panel && 'IntersectionObserver' in window
        ? new IntersectionObserver((seen) => { if (seen.some(e => e.isIntersecting)) loadNotifs(page + 1); }, { root: host, rootMargin: '200px' })
        : null;
    // There it is only the mark the observer watches
    more.querySelector('button').hidden = !!autoMore;

    async function loadNotifs(p) {
        if (loading || (p > 1 && !hasNext)) return;
        loading = true;
        if (p === 1) list.innerHTML = SKELETON.rows();
        try {
            const result = await api.getNotifications(p, token);
            if (!list.isConnected) return;
            if (p === 1) unread = result.unread;
            const local = p === 1 ? airingInbox() : [];
            const offset = (p - 1) * 25;
            const html = (result.notifications || []).map((n, i) => {
                const isNew = offset + i < unread;
                // The panel keeps the earlier ones back until asked for
                return renderNotification(n, isNew, panel && unread > 0 && !isNew && earlier.dataset.open !== '1');
            }).filter(Boolean).join('');
            hasNext = !!result.pageInfo?.hasNextPage;
            page = p;
            if (p === 1) {
                list.innerHTML = (local.map(airingItem).join('') + html) || '<div class="empty-state" style="padding:var(--space-lg)"><div class="empty-state-sub">No notifications</div></div>';
                host.querySelector('.notif-caught-up').hidden = !panel || unread > 0 || !html || local.some(x => x.unread);
                earlier.hidden = !(panel && unread > 0 && (list.querySelector('[data-earlier]') || hasNext));
                document.getElementById('notif-badge')?.setAttribute('hidden', '');
                markAiringRead();
                if (unread > 0) api.markNotificationsRead(token).catch(() => { /* they stay new until next time */ });
            } else {
                list.insertAdjacentHTML('beforeend', html);
            }
            more.hidden = !hasNext || !earlier.hidden;
            // Observing anew reports at once, so a list that still ends in view keeps loading
            autoMore?.disconnect();
            if (!more.hidden) autoMore?.observe(more);
        } catch (err) {
            if (p === 1) list.innerHTML = `<div class="empty-state"><div class="empty-state-sub">${esc(err.message)}</div></div>`;
            else toast(err.message, 'error');
        } finally {
            loading = false;
        }
    }

    earlier.querySelector('button').addEventListener('click', () => {
        earlier.dataset.open = '1';
        earlier.hidden = true;
        list.querySelectorAll('[data-earlier]').forEach(el => { el.hidden = false; el.removeAttribute('data-earlier'); });
        more.hidden = !hasNext;
        if (hasNext) autoMore?.observe(more);
    });
    more.querySelector('button').addEventListener('click', () => loadNotifs(page + 1));

    async function answerRequest(btn) {
        const actions = btn.parentNode;
        const accept = btn.dataset.followAnswer === 'accept';
        const label = btn.textContent;
        for (const b of actions.children) b.disabled = true;
        // The rate limit can hold a request back for a while; say that it is on its way
        btn.textContent = accept ? 'Accepting…' : 'Declining…';
        try {
            await api.answerFollowRequest(Number(btn.dataset.user), accept, token);
            actions.outerHTML = `<div class="notif-time">${accept ? 'Accepted' : 'Declined'}</div>`;
        } catch (err) {
            btn.textContent = label;
            for (const b of actions.children) b.disabled = false;
            toast(err.message, 'error');
        }
    }

    // A post's thread under its notification: the replies, and the way to the whole post on AniList
    const openThread = async (item) => {
        const box = item.querySelector('.notif-thread');
        const id = Number(item.dataset.activity);
        if (!box || !id) return;
        const open = box.hidden;
        box.hidden = !open;
        item.setAttribute('aria-expanded', String(open));
        if (!open || box.dataset.loaded) return;
        box.innerHTML = '<div class="activity-replies-status">Loading…</div>';
        try {
            const [replies, { renderReply }] = await Promise.all([api.getActivityReplies(id, token), import('./social.js')]);
            box.dataset.loaded = '1';
            box.innerHTML = (replies.length ? replies.slice(-5).map(renderReply).join('') : '<div class="activity-replies-status">No replies yet</div>')
                + `<a class="notif-thread-link" href="https://anilist.co/activity/${id}" target="_blank" rel="noopener">Open on AniList</a>`;
        } catch (err) {
            box.innerHTML = `<div class="activity-replies-status">${esc(err.message)}</div>`;
        }
    };
    list.addEventListener('click', (ev) => {
        const answer = ev.target.closest('[data-follow-answer]');
        if (answer) { ev.stopPropagation(); answerRequest(answer); return; }
        const item = ev.target.closest('.notif-activity');
        if (!item || ev.target.closest('a, button, .notif-thread')) return;
        openThread(item);
    });
    list.addEventListener('keydown', (ev) => {
        const item = ev.target.closest?.('.notif-activity');
        if (!item || ev.target !== item || (ev.key !== 'Enter' && ev.key !== ' ')) return;
        ev.preventDefault();
        openThread(item);
    });

    loadNotifs(1);
}

// A local alert from airing-notify.js: the same row as AniList's own "Episode N is now available"
const airingItem = (x) => `<div class="notif-item${x.unread ? ' unread' : ''}" data-open="${x.mediaId}" role="button" tabindex="0">
    <img class="notif-cover" src="${esc(x.cover)}" alt="">
    <div>
        <div class="notif-text"><strong>${esc(x.title)}</strong> — ${esc(x.text)}</div>
        <div class="notif-time">${api.timeAgo(x.at)}</div>
    </div>
</div>`;

export const followAnswer = (user) => `<div class="follow-answer">
    <button class="glass-btn glass-btn-primary" data-follow-answer="accept" data-user="${user.id}" aria-label="Accept ${esc(user.name)}'s follow request">Accept</button>
    <button class="glass-btn glass-btn-secondary" data-follow-answer="decline" data-user="${user.id}" aria-label="Decline ${esc(user.name)}'s follow request">Decline</button>
</div>`;

// isNew: one of the unread ones. held: kept back in the panel until "Show earlier"
function renderNotification(n, isNew, held) {
    const html = notificationHtml(n);
    return html && html.replace('class="notif-item', `${held ? 'hidden data-earlier ' : ''}class="notif-item${isNew ? ' unread' : ''}`);
}

function notificationHtml(n) {
    if (!n) return '';

    if (n.type === 'AIRING') {
        return `<div class="notif-item" data-open="${n.media?.id}" role="button" tabindex="0">
            <img class="notif-cover" src="${n.media?.coverImage?.large || ''}" alt="">
            <div>
                <div class="notif-text"><strong>${esc(titlePref(n.media?.title))}</strong> — Episode ${n.episode} is now available</div>
                <div class="notif-time">${api.timeAgo(n.createdAt)}</div>
            </div>
        </div>`;
    }

    const ABOUT_FOLLOWING = {
        FOLLOWING: 'started following you',
        FOLLOW_REQUEST: 'wants to follow you',
        FOLLOW_REQUEST_ACCEPTED: 'accepted your follow request',
    };
    if (ABOUT_FOLLOWING[n.type]) {
        return `<div class="notif-item" data-go="/user/${esc(n.user?.name)}" role="link" tabindex="0">
            <div class="notif-icon">
                <img src="${n.user?.avatar?.medium || ''}" alt="">
            </div>
            <div>
                <div class="notif-text"><strong>${esc(n.user?.name)}</strong> ${ABOUT_FOLLOWING[n.type]}</div>
                <div class="notif-time">${api.timeAgo(n.createdAt)}</div>
                ${n.type === 'FOLLOW_REQUEST' && n.pending && n.user ? followAnswer(n.user) : ''}
            </div>
        </div>`;
    }

    // Everything about one of your posts: a tap opens its thread right here
    const ABOUT_ACTIVITY = {
        ACTIVITY_LIKE: 'liked your activity',
        ACTIVITY_REPLY: 'replied to your activity',
        ACTIVITY_MENTION: 'mentioned you',
        ACTIVITY_REPLY_SUBSCRIBED: 'replied to an activity you follow',
        ACTIVITY_REPLY_LIKE: 'liked your reply',
    };
    if (ABOUT_ACTIVITY[n.type]) {
        return `<div class="notif-item notif-activity" data-activity="${n.activityId || ''}" role="button" tabindex="0" aria-expanded="false">
            <div class="notif-icon">
                <img src="${n.user?.avatar?.medium || ''}" alt="">
            </div>
            <div class="notif-body">
                <div class="notif-text"><strong>${esc(n.user?.name)}</strong> ${ABOUT_ACTIVITY[n.type]}</div>
                <div class="notif-time">${api.timeAgo(n.createdAt)}</div>
                <div class="notif-thread" hidden></div>
            </div>
        </div>`;
    }

    if (n.type === 'RELATED_MEDIA_ADDITION') {
        return `<div class="notif-item" data-open="${n.media?.id}" role="button" tabindex="0">
            <img class="notif-cover" src="${n.media?.coverImage?.large || ''}" alt="">
            <div>
                <div class="notif-text">New related entry: <strong>${esc(titlePref(n.media?.title))}</strong></div>
                <div class="notif-time">${api.timeAgo(n.createdAt)}</div>
            </div>
        </div>`;
    }

    if (n.type === 'MEDIA_DATA_CHANGE') {
        return `<div class="notif-item" data-open="${n.media?.id}" role="button" tabindex="0">
            <img class="notif-cover" src="${n.media?.coverImage?.large || ''}" alt="">
            <div>
                <div class="notif-text"><strong>${esc(titlePref(n.media?.title))}</strong> was updated${n.reason ? `: ${esc(n.reason)}` : ''}</div>
                <div class="notif-time">${api.timeAgo(n.createdAt)}</div>
            </div>
        </div>`;
    }

    return '';
}
