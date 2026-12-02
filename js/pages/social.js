import * as api from '../api.js';
import { getState, toast, esc, titlePref, emptyIcon, loginState, SKELETON, undoable } from '../store.js';
import { getToken, isLoggedIn } from '../auth.js';
import { matchDna } from '../dna.js';
import { freshMatch, keepMatch } from '../dnamatches.js';
import { parseSpoilers } from '../spoiler.js';
import { followAnswer } from './notifications.js';

// Another look can add to each post's row and draw every post as a row (js/tint.js); null for the plain one
let feedLook = null;
export function setFeedLook(look) { feedLook = look; }

export async function render({ content }) {
    const token = getToken();
    const user = getState().user;

    if (!isLoggedIn() || !user) {
        content.innerHTML = loginState(emptyIcon('user'), 'Log in to see the social feed', 'What the people you follow on AniList watch, rate and say about it.');
        return;
    }

    content.innerHTML = `<div class="page-enter">
        <h1 class="section-title" style="margin-bottom:var(--space-lg)">Social</h1>
        <div class="tab-group" style="margin-bottom:var(--space-lg)">
            <button class="tab-btn active" id="tab-following">Following</button>
            <button class="tab-btn" id="tab-global">Global</button>
            <button class="tab-btn" id="tab-friends">Friends</button>
        </div>
        <div class="genre-chips social-subtabs" id="social-subtabs" hidden></div>
        <div id="social-live" class="social-live" hidden></div>
        <div id="social-content"></div>
        <div id="load-more-social" style="text-align:center;margin-top:var(--space-xl)" hidden>
            <button class="glass-btn glass-btn-secondary" id="more-activity-btn">Load More</button>
        </div>
    </div>`;

    watchLive(token);

    let currentPage = 1;
    // Per person and show, which viewing the next older post belongs to (kept across "Load More")
    let rewatchRuns = new Map();
    let currentTab = 'following';
    // Friends: following, followers, mutuals or follow requests
    const SUBTABS = {
        friends: [['following', 'Following'], ['followers', 'Followers'], ['mutuals', 'Mutuals'], ['requests', 'Requests']],
    };
    const subTab = { friends: 'following' };
    const subtabs = content.querySelector('#social-subtabs');
    function showSubtabs() {
        const list = SUBTABS[currentTab];
        subtabs.hidden = !list;
        subtabs.innerHTML = (list || []).map(([key, label]) => `<button class="genre-chip${subTab[currentTab] === key ? ' active' : ''}" data-sub="${key}" aria-pressed="${subTab[currentTab] === key}">${label}</button>`).join('');
    }
    subtabs.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-sub]');
        if (!btn || subTab[currentTab] === btn.dataset.sub) return;
        subTab[currentTab] = btn.dataset.sub;
        showSubtabs();
        loadFeed(1);
    });

    async function loadFeed(page = 1, append = false) {
        const socialContent = document.getElementById('social-content');
        if (!socialContent) return;

        if (!append) socialContent.innerHTML = SKELETON.rows();

        try {
            if (currentTab === 'friends') {
                await loadFriendsList(socialContent);
                document.getElementById('load-more-social').hidden = true;
                return;
            }

            const result = await api.getActivityFeed(page, currentTab === 'following', token);
            if (!append) rewatchRuns = new Map();
            await countRewatches(result.activities, rewatchRuns, token);

            const html = groupByPerson(collapseRuns(result.activities.filter(a => a)))
                .map(a => (a.type === 'GROUP' ? renderGroup(a)
                    : feedLook && a.user?.id ? renderGroup({ type: 'GROUP', id: `g${a.id}`, user: a.user, createdAt: a.createdAt, items: [a] })
                    : renderActivity(a)))
                .join('');

            // Added below, not redrawn: a reply being typed further up stays
            if (append) socialContent.insertAdjacentHTML('beforeend', html);
            else socialContent.innerHTML = html || '<div class="empty-state"><div class="empty-state-sub">No activity yet</div></div>';

            document.getElementById('load-more-social').hidden = !result.pageInfo.hasNextPage;
            currentPage = page;

            socialContent.querySelectorAll('.like-btn:not([data-bound])').forEach(btn => {
                btn.dataset.bound = '1';
                btn.addEventListener('click', async () => {
                    const actId = parseInt(btn.dataset.id);
                    const type = btn.dataset.actType;
                    try {
                        const result = await api.toggleLike(actId, type, token, btn.classList.contains('liked'));
                        const isLiked = result?.isLiked;
                        btn.classList.toggle('liked', isLiked);
                        const heartSvg = btn.querySelector('svg');
                        if (heartSvg) heartSvg.setAttribute('fill', isLiked ? 'currentColor' : 'none');
                        const countEl = btn.querySelector('.like-count');
                        if (countEl) {
                            const count = parseInt(countEl.textContent) + (isLiked ? 1 : -1);
                            countEl.textContent = count;
                        }
                        const card = btn.closest('.activity-card');
                        let avatarsEl = card?.querySelector('.liker-avatars');
                        if (isLiked && user) {
                            if (!avatarsEl) {
                                avatarsEl = document.createElement('div');
                                avatarsEl.className = 'liker-avatars';
                                btn.parentElement.insertBefore(avatarsEl, btn.nextSibling);
                            }
                            if (!avatarsEl.querySelector(`[data-liker="${user.name}"]`)) {
                                const a = document.createElement('a');
                                a.href = `#/user/${user.name}`;
                                a.className = 'liker-avatar';
                                a.title = user.name;
                                a.dataset.liker = user.name;
                                a.innerHTML = `<img src="${user.avatar?.medium || ''}" alt="${esc(user.name)}" loading="lazy">`;
                                avatarsEl.appendChild(a);
                            }
                        } else if (!isLiked && avatarsEl && user) {
                            const myAvatar = avatarsEl.querySelector(`[data-liker="${user.name}"]`);
                            if (myAvatar) myAvatar.remove();
                            if (!avatarsEl.children.length) avatarsEl.remove();
                        }
                    } catch (e) { toast(e.message, 'error'); }
                });
            });

            // Media links and cards inside text posts open the detail panel (one delegated
            // listener — the container survives "load more", so bind it only once)
            if (!socialContent.dataset.mediaLinks) {
                socialContent.dataset.mediaLinks = '1';
                socialContent.addEventListener('click', (e) => {
                    // A hidden spoiler swallows the first click — nothing inside opens by accident
                    // (the outermost hidden one: a spoiler inside a hidden spoiler can't be seen yet)
                    let spoiler = e.target.closest('.activity-spoiler:not(.revealed)');
                    while (spoiler?.parentElement?.closest('.activity-spoiler:not(.revealed)')) {
                        spoiler = spoiler.parentElement.closest('.activity-spoiler:not(.revealed)');
                    }
                    if (spoiler) {
                        e.preventDefault();
                        spoiler.classList.add('revealed');
                        return;
                    }
                    const replyBtn = e.target.closest('.reply-toggle');
                    if (replyBtn) {
                        // Ahead of you on a show: the replies may give away what you have not seen; one
                        // tap says so, the next shows them
                        const card = replyBtn.closest('.activity-card');
                        if (card?.dataset.ahead && !card.dataset.shown && replyBtn.getAttribute('aria-expanded') !== 'true') {
                            card.dataset.shown = '1';
                            card.querySelector('.activity-ahead')?.classList.add('is-warning');
                            replyBtn.title = 'Replies may spoil episodes you have not seen. Tap again to show them';
                            toast('Replies may spoil episodes you have not seen yet. Tap again to show them');
                            return;
                        }
                        toggleReplies(replyBtn, token);
                        return;
                    }
                    const shield = e.target.closest('.activity-ahead');
                    if (shield) {
                        shield.closest('.activity-card')?.classList.add('is-revealed');
                        return;
                    }
                    const del = e.target.closest('.activity-delete, .activity-reply-delete');
                    if (del) {
                        removePost(del, token);
                        return;
                    }
                    const replyTo = e.target.closest('.activity-reply-to');
                    if (replyTo) {
                        mentionInReply(replyTo);
                        return;
                    }
                    const target = e.target.closest('.activity-text [data-media-id]');
                    if (!target) return;
                    e.preventDefault();
                    const id = parseInt(target.dataset.mediaId);
                    if (id && window.__openDetailPanel) window.__openDetailPanel(id);
                });
                socialContent.addEventListener('submit', (e) => {
                    const form = e.target.closest('.activity-reply-form');
                    if (!form) return;
                    e.preventDefault();
                    sendReply(form, token);
                });
            }
            hydrateEmbeds(socialContent, token);
        } catch (err) {
            socialContent.innerHTML = `<div class="empty-state"><div class="empty-state-sub">${esc(err.message)}</div></div>`;
        }
    }

    async function loadFriendsList(container, page = 1) {
        const kind = subTab.friends;
        if (kind === 'requests') return loadRequests(container);
        try {
            const result = kind === 'following'
                ? await api.getFollowing(user.id, page, token).then(r => ({ pageInfo: r.pageInfo, users: r.following }))
                : await api.getFollowers(user.id, page, token, kind === 'mutuals');
            if (kind !== subTab.friends || currentTab !== 'friends') return;
            const friends = result.users;
            const tile = (f) => friendTile(f, kind === 'following' ? '' : removeButton(f));
            if (page > 1) {
                container.querySelector('.friends-more')?.remove();
                container.querySelector('.friends-grid')?.insertAdjacentHTML('beforeend', friends.map(tile).join(''));
                if (result.pageInfo?.hasNextPage) container.insertAdjacentHTML('beforeend', moreFriends(page + 1));
                fillMatches(container, friends);
                return;
            }

            if (!friends?.length) {
                const empty = { following: 'You\'re not following anyone yet', followers: 'Nobody follows you yet', mutuals: 'Nobody you follow follows you back yet' }[kind];
                container.innerHTML = `<div class="empty-state"><div class="empty-state-sub">${empty}</div></div>`;
                return;
            }

            container.innerHTML = `<div class="friends-grid">
                ${friends.map(tile).join('')}
            </div>${result.pageInfo?.hasNextPage ? moreFriends(2) : ''}`;
            fillMatches(container, friends);
        } catch (err) {
            container.innerHTML = `<div class="empty-state"><div class="empty-state-sub">${esc(err.message)}</div></div>`;
        }
    }
    content.querySelector('#social-content').addEventListener('click', (ev) => {
        const remove = ev.target.closest('[data-remove-follower]');
        if (remove) { ev.stopPropagation(); removeFollower(remove); return; }
        const request = ev.target.closest('[data-follow-answer], [data-withdraw]');
        if (request) { ev.stopPropagation(); answerRequest(request); return; }
        const more = ev.target.closest('[data-friends-page], [data-requests-page]');
        if (!more) return;
        more.disabled = true;
        const container = ev.currentTarget;
        if (more.dataset.friendsPage) loadFriendsList(container, Number(more.dataset.friendsPage));
        else moreRequests(more);
    });

    const requestTile = (f, sent) => friendTile(f, sent
        ? `<button class="glass-btn glass-btn-secondary friend-remove" data-withdraw="${f.id}" data-privacy="${f.privacy || ''}" aria-label="Withdraw your request to ${esc(f.name)}">Withdraw</button>`
        : followAnswer(f));
    const requestsMore = (next, sent) => `<div class="friends-more" style="text-align:center;margin-top:var(--space-lg)"><button class="glass-btn glass-btn-secondary" data-requests-page="${next}"${sent ? ' data-sent' : ''}>Show more</button></div>`;

    async function loadRequests(container) {
        const [received, sent] = await Promise.all([api.getFollowRequests(1, token), api.getFollowRequests(1, token, true)]);
        if (subTab.friends !== 'requests' || currentTab !== 'friends') return;
        const section = (title, result, isSent, empty) => `<section class="follow-requests">
            <h2 class="section-title">${title}</h2>
            ${result.users.length ? `<div class="friends-grid">${result.users.map(f => requestTile(f, isSent)).join('')}</div>
                ${result.pageInfo?.hasNextPage ? requestsMore(2, isSent) : ''}` : `<div class="empty-state-sub">${empty}</div>`}
        </section>`;
        container.innerHTML = section('Waiting for your answer', received, false, 'Nobody is waiting. Requests come in when your AniList account only lets approved followers see your list.')
            + section('Sent by you', sent, true, 'You have no open requests.');
    }

    async function moreRequests(btn) {
        const sent = 'sent' in btn.dataset;
        const page = Number(btn.dataset.requestsPage);
        const section = btn.closest('.follow-requests');
        try {
            const result = await api.getFollowRequests(page, token, sent);
            section.querySelector('.friends-more')?.remove();
            section.querySelector('.friends-grid')?.insertAdjacentHTML('beforeend', result.users.map(f => requestTile(f, sent)).join(''));
            if (result.pageInfo?.hasNextPage) section.insertAdjacentHTML('beforeend', requestsMore(page + 1, sent));
        } catch (err) {
            btn.disabled = false;
            toast(err.message, 'error');
        }
    }

    async function answerRequest(btn) {
        const tile = btn.closest('.friend-tile');
        const buttons = tile.querySelectorAll('button');
        const label = btn.textContent;
        buttons.forEach(b => { b.disabled = true; });
        // The rate limit can hold a request back for a while; say that it is on its way
        btn.textContent = btn.dataset.withdraw ? 'Withdrawing…' : btn.dataset.followAnswer === 'accept' ? 'Accepting…' : 'Declining…';
        try {
            if (btn.dataset.withdraw) await api.changeFollow({ id: Number(btn.dataset.withdraw), privacy: btn.dataset.privacy }, 'requested', token);
            else await api.answerFollowRequest(Number(btn.dataset.user), btn.dataset.followAnswer === 'accept', token);
            tile.remove();
        } catch (err) {
            btn.textContent = label;
            buttons.forEach(b => { b.disabled = false; });
            toast(err.message, 'error');
        }
    }

    // Taste match next to each friend (js/dna.js): known ones at once; the rest one list at a time, a few
    // seconds apart and at most eight per page, so AniList barely notices. Kept a week (js/dnamatches.js).
    async function fillMatches(container, friends) {
        const badge = (id, match) => {
            const el = container.querySelector(`[data-match-for="${id}"]`);
            if (el) { el.textContent = `${match}% match`; el.hidden = false; }
        };
        const todo = [];
        for (const f of friends) {
            const hit = freshMatch(f.id);
            if (hit) badge(f.id, hit.match); else todo.push(f);
        }
        if (!todo.length) return;
        let mine;
        try { mine = { lists: await api.getTasteLists(user.id, token), features: new Map() }; } catch { return; }
        for (const f of todo.slice(0, 8)) {
            if (!container.isConnected) return;
            try {
                const result = matchDna(mine, { lists: await api.getTasteLists(f.id, token), features: new Map() });
                if (result) { keepMatch(f.id, f.name, result.match); badge(f.id, result.match); }
            } catch { /* a private list or AniList busy: no number */ }
            await new Promise(r => setTimeout(r, 2500));
        }
    }
    // Off your followers at once; AniList is told once "Undo" is gone
    function removeFollower(btn) {
        const tile = btn.closest('.friend-tile');
        if (!tile) return;
        const parent = tile.parentNode, next = tile.nextSibling;
        tile.remove();
        undoable(`${btn.dataset.name} removed from your followers`, {
            run: async () => {
                try { await api.removeFollower(Number(btn.dataset.removeFollower), token); }
                catch (e) { parent?.insertBefore(tile, next); toast(e.message, 'error'); }
            },
            undo: () => parent?.insertBefore(tile, next),
        });
    }
    const moreFriends = (next) => `<div class="friends-more" style="text-align:center;margin-top:var(--space-lg)"><button class="glass-btn glass-btn-secondary" data-friends-page="${next}">Show more</button></div>`;
    const removeButton = (f) => `<button class="glass-btn glass-btn-secondary friend-remove" data-remove-follower="${f.id}" data-name="${esc(f.name)}" title="Remove ${esc(f.name)} from your followers">Remove</button>`;
    const friendTile = (f, action) => `
                    <div class="friend-tile" data-go="/user/${esc(f.name)}" role="link" tabindex="0">
                        <div style="display:flex;align-items:center;gap:var(--space-md)">
                            <img src="${f.avatar?.medium || ''}" alt="${esc(f.name)}" style="width:48px;height:48px;border-radius:var(--radius-full);object-fit:cover">
                            <div class="friend-tile-info">
                                <div class="friend-tile-name"><span>${esc(f.name)}</span><span class="dna-friend-match" data-match-for="${f.id}" hidden></span></div>
                                <div style="font-size:0.75rem;color:var(--text-secondary)">
                                    ${f.statistics?.anime?.count || 0} Anime · ${f.statistics?.anime?.episodesWatched || 0} Ep · Avg ${f.statistics?.anime?.meanScore || 0}
                                </div>
                            </div>
                            ${action}
                        </div>
                    </div>`;

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentTab = btn.id.replace('tab-', '');
            showSubtabs();
            loadFeed(1);
        });
    });

    document.getElementById('more-activity-btn')?.addEventListener('click', () => {
        loadFeed(currentPage + 1, true);
    });

    loadFeed();
}

// AniList-style rendering of a text post:
// - an anilist.co anime/manga URL alone on its line becomes a media card (filled by hydrateEmbeds),
//   which is exactly what AniList itself does — that's why the Watch Party post puts URLs there
// - [title](url) markdown links, bare URLs and @mentions become links
// Everything is escaped first; only http(s) URLs ever end up in an href.
const MEDIA_URL = /^https?:\/\/anilist\.co\/(anime|manga)\/(\d+)(?:\/\S*)?$/i;

function mediaLinkAttrs(url) {
    const m = url.match(/^https?:\/\/anilist\.co\/(?:anime|manga)\/(\d+)/i);
    return m
        ? `href="#" data-media-id="${m[1]}"`
        : `href="${url}" target="_blank" rel="noopener"`;
}

// Percent-encoded letters (Japanese titles in AniList links) as they read. ASCII stays encoded, and so do
// invisible and direction-changing characters: those could disguise the address
export function readableUrl(url) {
    return url.replace(/(?:%[89A-F][0-9A-F])+/gi, (run) => {
        try {
            const text = decodeURIComponent(run);
            return /[\p{C}\p{Z}⟦⟧]/u.test(text) ? run : text;
        } catch { return run; }
    });
}

function formatInline(line) {
    // Finished links are parked behind ⟦n⟧ markers so later passes can't rewrite them.
    // (A plain " 11 " marker would collide with text like "Episode 11 in …".)
    const tokens = [];
    const keep = (html) => `⟦${tokens.push(html) - 1}⟧`;
    let s = esc(String(line).replace(/[⟦⟧]/g, ''));
    // `code` first: nothing inside it becomes a link or emphasis
    s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code class="activity-code">${code}</code>`));
    // AniList images: img(url), img220(url), img50%(url) — https only, like every other link
    s = s.replace(/img\d*%?\((https:\/\/[^\s)⟦]+)\)/gi,
        (_, url) => keep(`<img class="activity-img" src="${url}" alt="" loading="lazy">`));
    s = s.replace(/(?:youtube|webm)\((https?:\/\/[^\s)⟦]+)\)/gi,
        (_, url) => keep(`<a class="activity-link" href="${url}" target="_blank" rel="noopener">${readableUrl(url)}</a>`));
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)⟦]+)\)/g,
        (_, label, url) => keep(`<a class="activity-link" ${mediaLinkAttrs(url)}>${label}</a>`));
    s = s.replace(/https?:\/\/[^\s<⟦]+/g,
        (url) => keep(`<a class="activity-link" ${mediaLinkAttrs(url)}>${readableUrl(url)}</a>`));
    s = s.replace(/@(\w+)/g, (_, name) => keep(`<a href="#/user/${name}" class="activity-mention">@${name}</a>`));
    // Emphasis runs last, on text only — links and mentions are already parked
    s = s.replace(/(__|\*\*)(?=\S)(.+?\S)\1/g, '<strong>$2</strong>');
    s = s.replace(/(^|[\s(])(_|\*)(?=\S)([^_*\n]+?\S)\2(?=[\s).,!?:;]|$)/g, '$1<em>$3</em>');
    return s.replace(/⟦(\d+)⟧/g, (_, i) => tokens[i]);
}

// Spoilers ~!…!~ (js/spoiler.js) can nest, carry a label and contain links or cards, so they are
// split off first and their inside is rendered like any other text, hidden until clicked.
// A block spoiler gets the full line markup inside; an inline one stays on its line.
// ~~~…~~~ centres its content the same way (AniList uses it a lot around images).
function formatActivityText(text) {
    return renderSpoilerNodes(parseSpoilers(text), false);
}

function renderSpoilerNodes(nodes, inline) {
    return nodes.map((n, i) => {
        if (n.type === 'spoiler') return renderSpoiler(n, inline);
        // A block separates itself, so the line breaks right around it would only add blank lines
        let t = n.text;
        if (nodes[i - 1]?.block) t = t.replace(/^[ \t]*\n/, '');
        if (nodes[i + 1]?.block) t = t.replace(/\n[ \t]*$/, '');
        return inline ? formatInline(t) : formatCentered(t);
    }).join('');
}

function renderSpoiler(n, inline) {
    const block = n.block && !inline;
    const tag = block ? 'div' : 'span';
    const cls = `activity-spoiler${block ? ' is-block' : ''}${n.label ? ' has-label' : ''}`;
    const label = n.label || block ? `<span class="spoiler-label">${esc(n.label || 'Spoiler')}</span>` : '';
    // Inside a block the line breaks right after the opening and before the closing are its own edges
    const children = n.children.map((c, i, all) => {
        if (!block || c.type !== 'text') return c;
        let text = c.text;
        if (i === 0) text = text.replace(/^[ \t]*\n/, '');
        if (i === all.length - 1) text = text.replace(/\n[ \t]*$/, '');
        return { ...c, text };
    });
    return `<${tag} class="${cls}" title="Spoiler — click to show">${label}<${tag} class="spoiler-body">${renderSpoilerNodes(children, !block)}</${tag}></${tag}>`;
}

function formatCentered(text) {
    // The block separates itself, so the line breaks right around it would only add blank lines
    return splitBlocks(text, /\n?~~~([\s\S]*?)~~~\n?/,
        inner => `<div class="activity-center">${formatActivityLines(inner.replace(/^\n|\n$/g, ''))}</div>`,
        formatActivityLines);
}

// Renders the parts of `text` between matches of `re` with `outside`, the captured insides with `inside`
function splitBlocks(text, re, inside, outside) {
    const parts = String(text).split(re);
    return parts.map((part, i) => (i % 2 ? inside(part) : outside(part))).join('');
}

// Line-level markdown as AniList renders it. Detected on the raw line; the content still goes
// through formatInline, which escapes it first.
const HEADING = /^(#{1,5})\s+(.+)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BULLET = /^\s*[-*+]\s+(.+)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.+)$/;
const QUOTE = /^\s*>\s?(.*)$/;

function formatActivityLines(text) {
    let html = '';
    let pendingBreak = false;
    let list = null; // 'ul' | 'ol' while list items follow each other
    let quote = null; // lines of a running blockquote
    const closeList = () => {
        if (list) html += `</${list}>`;
        list = null;
    };
    const closeQuote = () => {
        if (quote) html += `<blockquote class="activity-quote">${quote.map(formatInline).join('\n')}</blockquote>`;
        quote = null;
    };
    // Block elements separate themselves: no line break before or after them
    const block = (markup) => {
        closeList();
        closeQuote();
        html += markup;
        pendingBreak = false;
    };

    for (const line of String(text).split('\n')) {
        const bullet = line.match(BULLET);
        const numbered = !bullet && line.match(NUMBERED);
        if (bullet || numbered) {
            const kind = bullet ? 'ul' : 'ol';
            closeQuote();
            if (list !== kind) {
                closeList();
                html += `<${kind} class="activity-list">`;
                list = kind;
            }
            html += `<li>${formatInline((bullet || numbered)[1])}</li>`;
            pendingBreak = false;
            continue;
        }
        const quoted = line.match(QUOTE);
        if (quoted) {
            closeList();
            (quote ||= []).push(quoted[1]);
            pendingBreak = false;
            continue;
        }
        const heading = line.match(HEADING);
        if (heading) {
            block(`<div class="activity-heading activity-h${heading[1].length}">${formatInline(heading[2])}</div>`);
            continue;
        }
        if (RULE.test(line)) {
            block('<hr class="activity-rule">');
            continue;
        }
        const media = line.trim().match(MEDIA_URL);
        if (media) {
            // Block element: no line break around it, the card itself separates the lines
            block(`<div class="activity-embed loading" data-media-id="${media[2]}" data-type="${media[1].toLowerCase()}">
                <div class="activity-media">
                    <div class="activity-media-img"></div>
                    <div class="activity-media-info">
                        <div class="activity-embed-title">${esc(line.trim())}</div>
                    </div>
                </div>
            </div>`);
            continue;
        }
        // An empty line right after a block would show as a gap on top of the block's own margin
        if (!line.trim() && (list || quote)) {
            closeList();
            closeQuote();
            continue;
        }
        closeList();
        closeQuote();
        if (pendingBreak) html += '\n';
        html += formatInline(line);
        pendingBreak = true;
    }
    closeList();
    closeQuote();
    return html;
}

// Opens/closes the reply thread under an activity; the replies are fetched on first open only
async function toggleReplies(btn, token) {
    const box = btn.closest('.activity-card')?.querySelector(`.activity-replies[data-for="${btn.dataset.id}"]`);
    if (!box) return;
    const open = box.hidden;
    box.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (!open || box.dataset.loaded) return;

    const id = Number(btn.dataset.id);
    const form = `<form class="activity-reply-form" data-id="${id}">
        <input class="glass-input" name="text" maxlength="2000" placeholder="Write a reply" aria-label="Write a reply" autocomplete="off" data-draft required>
        <button type="submit" class="glass-btn glass-btn-primary glass-btn-sm">Reply</button>
    </form>`;

    if (!Number(btn.dataset.count)) {
        box.dataset.loaded = '1';
        box.innerHTML = form;
        box.querySelector('input')?.focus();
        return;
    }

    box.innerHTML = '<div class="activity-replies-status">Loading replies…</div>';
    try {
        const replies = await api.getActivityReplies(id, token);
        box.dataset.loaded = '1';
        box.innerHTML = (replies.length ? replies.map(renderReply).join('') : '<div class="activity-replies-status">No replies</div>') + form;
        hydrateEmbeds(box, token);
    } catch (err) {
        box.innerHTML = `<div class="activity-replies-status">${esc(err.message)}</div>`;
    }
}

export function renderReply(r) {
    return `<div class="activity-reply">
        <img class="activity-reply-avatar" src="${esc(r.user?.avatar?.medium || '')}" alt="" loading="lazy">
        <div class="activity-reply-body">
            <div class="activity-reply-head">
                <a href="#/user/${esc(r.user?.name)}" class="activity-user">${esc(r.user?.name)}</a>
                <span class="activity-time">${api.timeAgo(r.createdAt)}</span>
                ${r.user?.name ? `<button type="button" class="activity-reply-to" data-name="${esc(r.user.name)}" aria-label="Reply to ${esc(r.user.name)}">Reply</button>` : ''}
                ${r.id && r.user?.id && r.user.id === getState().user?.id ? `<button type="button" class="activity-reply-delete" data-id="${r.id}" title="Delete" aria-label="Delete reply">${TRASH}</button>` : ''}
            </div>
            <div class="activity-text">${formatActivityText(r.text || '')}</div>
        </div>
    </div>`;
}

// "Live now": the people you follow who are watching something right now and show it (their own choice,
// api/server.js "/api/friends/live"). Asked again every minute while the page is open and in view.
function watchLive(token) {
    const box = document.getElementById('social-live');
    const paint = (live) => {
        box.hidden = !live.length;
        box.innerHTML = live.length ? `<div class="social-live-title"><span class="social-live-dot" aria-hidden="true"></span>Live now</div>
            <div class="social-live-row">${live.map(l => `<div class="social-live-item" data-open="${Number(l.mediaId)}" role="button" tabindex="0"
                title="${esc(l.name)} is watching ${esc(l.title || '')}${l.episode ? `, episode ${Number(l.episode)}` : ''}${l.paused ? ' (paused)' : ''}">
                <img class="social-live-avatar" src="${esc(l.avatar || '')}" alt="" loading="lazy">
                <span class="social-live-text"><strong>${esc(l.name)}</strong><span>${esc(l.title || '')}${l.episode ? ` · E${Number(l.episode)}` : ''}${l.paused ? ' · paused' : ''}</span></span>
                ${l.cover ? `<img class="social-live-cover" src="${esc(l.cover)}" alt="" loading="lazy">` : ''}
            </div>`).join('')}</div>` : '';
    };
    const ask = async () => {
        if (!box?.isConnected) return clearInterval(timer);
        if (document.hidden) return;
        try {
            const res = await fetch('/api/friends/live', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) });
            if (res.ok) paint((await res.json()).live || []);
        } catch { /* the last answer stays */ }
    };
    const timer = setInterval(ask, 60000);
    ask();
}

// Deletes your post or reply: it goes from the page at once, AniList deletes it once "Undo" is gone,
// and a reply's count goes down
function removePost(btn, token) {
    const reply = btn.classList.contains('activity-reply-delete');
    const ids = btn.dataset.id.split(',').map(Number);
    // A binge card stands for several posts: all of them go
    const el = reply ? btn.closest('.activity-reply') : btn.closest('.activity-card');
    const group = reply ? null : btn.closest('.activity-group');
    const count = reply ? btn.closest('.activity-card')?.querySelector('.reply-toggle .reply-count') : null;
    if (!el) return;
    const parent = el.parentNode, next = el.nextSibling;
    const groupParent = group?.parentNode, groupNext = group?.nextSibling;
    el.remove();
    if (group && !group.querySelector('.activity-row')) group.remove();
    if (count) count.textContent = String(Math.max(0, Number(count.textContent) - 1));
    const putBack = () => {
        if (group && !group.isConnected) groupParent?.insertBefore(group, groupNext);
        parent?.insertBefore(el, next);
        if (count) count.textContent = String(Number(count.textContent) + 1);
    };
    undoable(reply ? 'Reply deleted' : ids.length > 1 ? 'Posts deleted' : 'Post deleted', {
        run: async () => {
            try {
                if (reply) await api.deleteActivityReply(ids[0], token);
                else for (const id of ids) await api.deleteActivity(id, token);
            } catch (e) { putBack(); toast(e.message, 'error'); }
        },
        undo: putBack,
    });
}

// "Reply" on a reply: starts the answer with @name, so AniList notifies that person too
function mentionInReply(btn) {
    const input = btn.closest('.activity-replies')?.querySelector('.activity-reply-form input');
    if (!input) return;
    const mention = `@${btn.dataset.name} `;
    if (!input.value.includes(mention.trim())) input.value = mention + input.value.replace(/^\s+/, '');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
}

// Posts a reply and shows it in place — no refetch of the thread
async function sendReply(form, token) {
    const input = form.querySelector('input');
    const button = form.querySelector('button');
    const text = input.value.trim();
    if (!text || button.disabled) return;

    button.disabled = true;
    input.disabled = true;
    try {
        const reply = await api.postActivityReply(Number(form.dataset.id), text, token, getState().user);
        form.parentElement.querySelector('.activity-replies-status')?.remove();
        form.insertAdjacentHTML('beforebegin', renderReply(reply));
        hydrateEmbeds(form.parentElement, token);
        input.value = '';

        const toggle = form.closest('.activity-card')?.querySelector(`.reply-toggle[data-id="${form.dataset.id}"]`);
        if (toggle) {
            toggle.dataset.count = String(Number(toggle.dataset.count || 0) + 1);
            const count = toggle.querySelector('.reply-count');
            if (count) count.textContent = toggle.dataset.count;
        }
    } catch (err) {
        toast(err.rateLimited ? 'AniList is rate limiting — try again in a few minutes' : err.message, 'error');
    } finally {
        button.disabled = false;
        input.disabled = false;
        input.focus();
    }
}

// Fills the media cards of everything rendered so far — one AniList request per feed page
async function hydrateEmbeds(root, token) {
    const cards = [...root.querySelectorAll('.activity-embed.loading')];
    if (!cards.length) return;
    let media;
    try {
        media = await api.getMediaCards(cards.map(c => c.dataset.mediaId), token);
    } catch {
        return; // cards keep showing the plain URL
    }
    for (const card of cards) {
        const m = media.get(Number(card.dataset.mediaId));
        if (!m) continue;
        const meta = [
            m.format ? api.formatFormat(m.format) : '',
            m.status ? api.formatMediaStatus(m.status) : '',
            m.season && m.seasonYear ? `${api.getSeasonName(m.season)} ${m.seasonYear}` : '',
            m.meanScore ? `${m.meanScore}%` : '',
        ].filter(Boolean).join(' · ');
        card.classList.remove('loading');
        card.innerHTML = `<div class="activity-media" data-media-id="${m.id}">
            <img class="activity-media-img" src="${esc(m.coverImage?.large || '')}" alt="" loading="lazy">
            <div class="activity-media-info">
                <div class="activity-embed-title">${esc(titlePref(m.title))}</div>
                ${meta ? `<div class="activity-embed-meta">${esc(meta)}</div>` : ''}
            </div>
        </div>`;
    }
}

function renderActivity(activity) {
    if (activity.type === 'TEXT') {
        return `<div class="activity-card">
            <div class="activity-header">
                <img class="activity-avatar" src="${activity.user?.avatar?.medium || ''}" alt="${esc(activity.user?.name)}" data-go="/user/${esc(activity.user?.name)}">
                <div>
                    <a href="#/user/${esc(activity.user?.name)}" class="activity-user">${esc(activity.user?.name)}</a>
                    <div class="activity-time">${api.timeAgo(activity.createdAt)}</div>
                </div>
            </div>
            <div class="activity-text">${formatActivityText(activity.text || '')}</div>
            ${renderActivityActions(activity, 'TEXT_ACTIVITY')}
        </div>`;
    }

    if (activity.type === 'ANIME_LIST' || activity.type === 'MANGA_LIST') {
        const statusText = getActivityStatusText(activity);
        const ahead = aheadOfYou(activity);
        return `<div class="activity-card${ahead ? ' is-ahead' : ''}"${ahead ? ` data-ahead="${esc(ahead)}"` : ''}>
            <div class="activity-header">
                <img class="activity-avatar" src="${activity.user?.avatar?.medium || ''}" alt="${esc(activity.user?.name)}" data-go="/user/${esc(activity.user?.name)}">
                <div>
                    <a href="#/user/${esc(activity.user?.name)}" class="activity-user">${esc(activity.user?.name)}</a>
                    <div class="activity-time">${api.timeAgo(activity.createdAt)}</div>
                </div>
            </div>
            <div class="activity-text">${statusText}</div>
            ${activity.media ? `<div class="activity-media" data-open="${activity.media.id}" role="button" tabindex="0">
                <img class="activity-media-img" src="${activity.media.coverImage?.large || ''}" alt="${esc(titlePref(activity.media.title))}" loading="lazy">
                <div class="activity-media-info">
                    <div class="activity-media-title">${esc(titlePref(activity.media.title))}</div>
                    ${activity.progress ? `<div class="activity-media-progress">${activity.type === 'ANIME_LIST' ? 'Episode' : 'Chapter'} ${esc(activity.progress)}${activity.collapsed ? ` <span class="activity-collapsed">· ${activity.collapsed} posts</span>` : ''}</div>` : ''}
                </div>
            </div>` : ''}
            ${ahead ? `<button type="button" class="activity-ahead" title="You have not got this far yet">${esc(ahead)}</button>` : ''}
            ${renderActivityActions(activity, 'ACTIVITY')}
        </div>`;
    }

    return '';
}

// "3 - 5" -> [3, 5], "7" -> [7, 7]
const progressRange = (p) => {
    const n = String(p || '').match(/\d+/g)?.map(Number) || [];
    return n.length ? [Math.min(...n), Math.max(...n)] : null;
};

// The post is about an episode past the one you are on (the feed carries your own entry for each show):
// "Ep 9 · you're on Ep 7", else ''. Not on your list, or finished: nothing to spoil
function aheadOfYou(a) {
    const mine = a.media?.mediaListEntry;
    const range = progressRange(a.progress);
    if (!mine || !range || !['CURRENT', 'PAUSED', 'REPEATING', 'PLANNING'].includes(mine.status)) return '';
    const unit = a.type === 'MANGA_LIST' ? 'Ch' : 'Ep';
    return range[1] > (mine.progress || 0) ? `${unit} ${range[1]} · you're on ${unit} ${mine.progress || 0}` : '';
}

// A binge fills the feed with one post per episode: posts in a row by the same person on the same show,
// each a plain "watched episode", become one card "Episode 3 - 7" (the newest post's likes and replies)
function collapseRuns(activities) {
    const out = [];
    const plain = (a) => (a.type === 'ANIME_LIST' || a.type === 'MANGA_LIST') && /^(watched episode|read chapter)/i.test(a.status || '') && progressRange(a.progress);
    for (const a of activities) {
        const last = out.at(-1);
        if (last && plain(a) && plain(last) && last.user?.id === a.user?.id && last.media?.id === a.media?.id) {
            const [lo1, hi1] = progressRange(last.progress);
            const [lo2, hi2] = progressRange(a.progress);
            last.progress = `${Math.min(lo1, lo2)} - ${Math.max(hi1, hi2)}`;
            last.collapsed = (last.collapsed || 1) + 1;
            last.ids = [...(last.ids || [last.id]), a.id];
            continue;
        }
        out.push(a);
    }
    return out;
}

// Someone active several times in a row (one evening: episodes of two shows, then the Watch Party post)
// becomes one post with a row each, instead of a post each: list and text posts in a row by the same
// person, each at most GROUP_GAP after the next. Messages stay alone (two people in them).
// Every row keeps its own likes, replies and bin (AniList knows only the single posts).
const GROUP_GAP = 6 * 3600;
function groupByPerson(activities) {
    const out = [];
    const own = (a) => a.user?.id && ((a.type === 'ANIME_LIST' || a.type === 'MANGA_LIST') ? !!a.media : a.type === 'TEXT');
    for (const a of activities) {
        const last = out.at(-1);
        const prev = last?.type === 'GROUP' ? last.items.at(-1) : last;
        if (prev && own(a) && own(prev) && prev.user.id === a.user.id && Math.abs((prev.createdAt || 0) - (a.createdAt || 0)) <= GROUP_GAP) {
            if (last.type === 'GROUP') last.items.push(a);
            else out[out.length - 1] = { type: 'GROUP', id: `g${last.id}`, user: last.user, createdAt: last.createdAt, items: [last, a] };
            continue;
        }
        out.push(a);
    }
    return out;
}

// One person's run of updates: who and when once, then a row per show (cover, title, what happened)
function renderGroup(group) {
    const items = group.items;
    const plain = items.every(a => a.type !== 'TEXT' && /^(watched episode|read chapter)/i.test(a.status || ''));
    const manga = items.every(a => a.type === 'MANGA_LIST');
    const summary = items.length < 2 ? '' : plain ? `${manga ? 'Read' : 'Watched'} ${items.length} ${manga ? 'titles' : 'shows'}` : `${items.length} updates`;
    return `<div class="activity-group">
        <div class="activity-header">
            <img class="activity-avatar" src="${group.user?.avatar?.medium || ''}" alt="${esc(group.user?.name)}" data-go="/user/${esc(group.user?.name)}">
            <div>
                <a href="#/user/${esc(group.user?.name)}" class="activity-user">${esc(group.user?.name)}</a>
                <div class="activity-time">${summary ? `${summary} · ` : ''}${api.timeAgo(group.createdAt)}</div>
            </div>
        </div>
        <div class="activity-rows">${items.map(a => renderRow(a, api.timeAgo(group.createdAt))).join('')}</div>
    </div>`;
}

// What happened to one show, in a few words (the title stands beside it)
function rowLabel(a) {
    const status = (a.status || '').toLowerCase();
    const manga = a.type === 'MANGA_LIST';
    const range = progressRange(a.progress);
    const units = range ? `${manga ? 'Chapter' : 'Episode'}${range[0] !== range[1] ? 's' : ''} ${esc(a.progress)}` : '';
    const rewatch = rewatchKind(a.status);
    if (status.includes('plan')) return `Plans to ${manga ? 'read' : 'watch'}`;
    if (rewatch === 'done') return `${manga ? 'Reread' : 'Rewatched'}${a.rewatchNo ? ` a ${ordinal(a.rewatchNo)} time` : ''}`;
    if (rewatch) return `${manga ? 'Rereading' : 'Rewatching'}${a.rewatchNo ? ` (${ordinal(a.rewatchNo)} time)` : ''}${units ? ` · ${units}` : ''}`;
    if (status.includes('complet')) return 'Completed';
    if (status.includes('drop')) return `Dropped${units ? ` at ${units.toLowerCase()}` : ''}`;
    if (status.includes('paus')) return `Paused${units ? ` at ${units.toLowerCase()}` : ''}`;
    return units || esc(status);
}

// Every row is built alike, whatever it is: what it is about on the left (a cover, or a speech bubble
// for a text post), its time and likes, replies and bin on the right, its replies under it. The time
// shows only where it differs from the post's own
function renderRow(a, groupTime) {
    const time = api.timeAgo(a.createdAt);
    const when = time !== groupTime ? `<span class="activity-row-time">${time}</span>` : '';
    if (a.type === 'TEXT') {
        return `<div class="activity-card activity-row is-text">
            <div class="activity-row-main">
                <span class="activity-row-lead" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>
                <div class="activity-text">${formatActivityText(a.text || '')}</div>
            </div>
            ${when}
            ${feedLook?.extra(a) || ''}
            ${renderActivityActions(a, 'TEXT_ACTIVITY')}
        </div>`;
    }
    const ahead = aheadOfYou(a);
    const title = esc(titlePref(a.media.title));
    return `<div class="activity-card activity-row${ahead ? ' is-ahead' : ''}"${ahead ? ` data-ahead="${esc(ahead)}"` : ''}>
        <div class="activity-row-main" data-open="${a.media.id}" role="button" tabindex="0" aria-label="${title}">
            <img class="activity-row-lead" src="${a.media.coverImage?.large || ''}" alt="" loading="lazy">
            <div class="activity-row-info">
                <div class="activity-row-title">${title}</div>
                <div class="activity-row-label">${rowLabel(a)}${a.collapsed ? ` <span class="activity-collapsed">· ${a.collapsed} posts</span>` : ''}</div>
            </div>
        </div>
        ${when}
        ${feedLook?.extra(a) || ''}
        ${ahead ? `<button type="button" class="activity-ahead" title="You have not got this far yet">${esc(ahead)}</button>` : ''}
        ${renderActivityActions(a, 'ACTIVITY')}
    </div>`;
}

// Rewatches, as AniRoll shows them (AniList itself only says "rewatched"): a post either finishes a
// viewing ("rewatched"/"reread") or is an episode of one ("rewatched episode"/"reread chapter").
const rewatchKind = (status) => {
    const s = (status || '').toLowerCase();
    if (s === 'rewatched' || s === 'reread') return 'done';
    if (/^(rewatched|reread) /.test(s)) return 'part';
    return null;
};

// Which rewatch each rewatch post was, from the person's list entry: `repeat` counts finished
// rewatches (AniList and AniRoll raise it when one ends). Walking the posts newest first, a finished
// rewatch before the current run closes it, the next older one belongs to the viewing before; a
// plain "completed"/"watched" post is the first viewing, so older posts get no number.
// The entries cost one request per feed page, and only when the page has a rewatch on it.
async function countRewatches(activities, runs, token) {
    const lists = (activities || []).filter(a => a?.media && a.user && (a.type === 'ANIME_LIST' || a.type === 'MANGA_LIST'));
    const rewatches = lists.filter(a => rewatchKind(a.status));
    const unknown = rewatches.filter(a => !runs.has(`${a.user.id}:${a.media.id}`));
    if (unknown.length) {
        let entries = [];
        try {
            entries = await api.getRewatchCounts([...new Set(unknown.map(a => a.user.id))], [...new Set(unknown.map(a => a.media.id))], token);
        } catch { /* the posts read "Rewatched" without a number */ }
        for (const a of unknown) {
            const key = `${a.user.id}:${a.media.id}`;
            if (runs.has(key)) continue;
            const e = entries.find(x => x.userId === a.user.id && x.mediaId === a.media.id);
            // REPEATING: the viewing going on is repeat + 2, any finished one before it repeat + 1
            runs.set(key, !e ? { stop: true }
                : e.status === 'REPEATING' ? { run: (e.repeat || 0) + 2, closed: true }
                : { run: (e.repeat || 0) + 1, closed: false });
        }
    }
    for (const a of lists) {
        const key = `${a.user.id}:${a.media.id}`;
        const kind = rewatchKind(a.status);
        // A plain post newer than any rewatch: the numbers cannot be told apart from there on
        if (!runs.has(key)) { if (!kind) runs.set(key, { stop: true }); continue; }
        const state = runs.get(key);
        if (state.stop) continue;
        if (!kind) { state.stop = true; continue; }
        if (kind === 'done') {
            if (state.closed) state.run -= 1;
            state.closed = true;
        }
        // The number is the rewatch's, not the viewing's: the first rewatch is the second viewing and
        // stays a plain "Rewatched"; from the second rewatch on it says which one
        if (state.run >= 2) { if (state.run >= 3) a.rewatchNo = state.run - 1; }
        else state.stop = true;
    }
}

const ordinal = (n) => {
    const t = n % 100;
    return `${n}${t >= 11 && t <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
};

function getActivityStatusText(activity) {
    const status = (activity.status || '').toLowerCase();
    const mediaName = esc(titlePref(activity.media?.title));
    const manga = activity.media?.type === 'MANGA';

    if (status.includes('plan')) return `Plans to ${manga ? 'read' : 'watch'} ${mediaName}`;
    const rewatch = rewatchKind(activity.status);
    if (rewatch === 'done') return `${manga ? 'Reread' : 'Rewatched'} ${mediaName}${activity.rewatchNo ? ` a ${ordinal(activity.rewatchNo)} time` : ''}`;
    if (rewatch) return `${manga ? 'Rereading' : 'Rewatching'} ${mediaName}${activity.rewatchNo ? ` (${ordinal(activity.rewatchNo)} time)` : ''}`;
    if (status.includes('complet')) return `Completed ${mediaName}`;
    if (status.includes('drop')) return `Dropped ${mediaName}`;
    if (status.includes('paus')) return `Paused ${mediaName}`;
    if (status.includes('watch') || status.includes('read') || status === 'current') return `${manga ? 'Read' : 'Watched'} ${mediaName}`;
    return `${esc(status)} ${mediaName}`;
}

// Yours to delete: your own posts
function isMine(activity) {
    const me = getState().user?.id;
    return !!me && activity.user?.id === me;
}

const TRASH = '<svg data-icon="delete" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>';

function renderActivityActions(activity, likeType) {
    const likerAvatars = (activity.likes || []).slice(0, 5);
    const extraLikers = (activity.likeCount || 0) - likerAvatars.length;

    return `<div class="activity-actions">
        <button class="activity-action-btn like-btn ${activity.isLiked ? 'liked' : ''}" data-id="${activity.id}" data-act-type="${likeType}">
            <svg data-icon="favorite" viewBox="0 0 24 24" fill="${activity.isLiked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
            <span class="like-count">${activity.likeCount || 0}</span>
        </button>
        ${likerAvatars.length ? `<div class="liker-avatars">
            ${likerAvatars.map(u => `<a href="#/user/${esc(u.name)}" class="liker-avatar" title="${esc(u.name)}" data-liker="${esc(u.name)}"><img src="${u.avatar?.medium || ''}" alt="${esc(u.name)}" loading="lazy"></a>`).join('')}
            ${extraLikers > 0 ? `<span class="liker-extra">+${extraLikers}</span>` : ''}
        </div>` : ''}
        <button class="activity-action-btn reply-toggle" data-id="${activity.id}" data-count="${activity.replyCount || 0}" aria-expanded="false" title="${activity.replyCount ? 'Show replies' : 'Reply'}">
            <svg data-icon="chat_bubble" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            <span class="reply-count">${activity.replyCount || 0}</span>
        </button>
        ${isMine(activity) ? `<button class="activity-action-btn activity-delete" data-id="${(activity.ids || [activity.id]).join(',')}" title="Delete" aria-label="${activity.ids ? `Delete these ${activity.ids.length} posts` : 'Delete post'}">${TRASH}</button>` : ''}
    </div>
    <div class="activity-replies" data-for="${activity.id}" hidden></div>`;
}
