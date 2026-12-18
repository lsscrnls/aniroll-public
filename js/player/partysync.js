// @ts-check
// Watch Party playback in step (server: api/playsync.js, decisions: js/player/syncplan.js).
// The player announces every episode it opens (`aniroll:playing`, js/app.js loads this then); when that show is the one of
// the party this browser hosts or has joined, this takes the player's <video>:
//  - host: tells the server what it does (play, pause, seek, speed, buffering), at once and every 10 s while playing
//  - guest: asks for the host's state (a waiting request: the answer comes as soon as the host does something)
//    and follows: a small gap is closed by playing a little faster or slower, a large one by a jump; the host
//    pausing or buffering pauses the guest. A guest's own buffering holds up no one else.
// A pill on the player says how it stands; on a guest's it also holds the "Follow host" switch (kept per browser).
import { decide, clockOffset, expectedPosition, hostStateOf, syncLabel, nextSeekGap, SEEK_FROM_S } from './syncplan.js';
import { getToken } from '../auth.js';

const BASE = '/api/playsync';
const HOST_KEY = 'aniroll_watchparty';
const GUEST_KEY = 'aniroll_joined_party';
export const FOLLOW_KEY = 'aniroll_party_follow';
const HEARTBEAT_MS = 10000;
const SEND_GAP_MS = 500;
const TICK_MS = 500;
const WAIT_MS = 25000;
const CALIBRATE_MS = 2 * 60 * 1000;

let current = null;

export function followHost() {
    try { return localStorage.getItem(FOLLOW_KEY) !== '0'; } catch { return true; }
}

function setFollowHost(on) {
    try { if (on) localStorage.removeItem(FOLLOW_KEY); else localStorage.setItem(FOLLOW_KEY, '0'); } catch { /* this visit only */ }
}

function readParty(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

// Which party this player belongs to, if any: hosting wins over a joined one
function roleFor(mediaId) {
    const hosted = readParty(HOST_KEY);
    if (hosted?.hostName && hosted.hostKey && String(hosted.mediaId) === String(mediaId)) {
        return { host: true, hostName: hosted.hostName, hostKey: hosted.hostKey };
    }
    const joined = readParty(GUEST_KEY);
    if (joined?.hostName && String(joined.mediaId) === String(mediaId)) return { host: false, hostName: joined.hostName };
    return null;
}

/** A player opened an episode (`aniroll:playing` on document, see js/app.js) */
export function startPartySync(detail) {
    current?.stop();
    current = null;
    const { media, episode } = detail || {};
    const root = document.getElementById('player');
    const video = /** @type {HTMLVideoElement|null} */ (document.getElementById('player-video'));
    if (!media?.id || !(episode > 0) || !root || !video || !video.isConnected) return;
    const role = roleFor(media.id);
    if (!role) return;
    const url = `${BASE}/${encodeURIComponent(role.hostName)}/${media.id}`;
    current = role.host ? hostSync({ root, video, episode, url, hostKey: role.hostKey })
        : guestSync({ root, video, episode, mediaId: media.id, url });
}

// Shared: the pill, timing the server's clock, stopping when the player goes
function base({ root, video }) {
    const samples = [];
    const offs = [];
    let stopped = false;
    const pill = document.createElement('div');
    pill.className = 'pl-sync';
    pill.innerHTML = `<button type="button" class="pl-sync-pill" aria-expanded="false"><span class="pl-sync-dot" aria-hidden="true"></span><span class="pl-sync-text" role="status"></span></button>`
        + '<button type="button" class="pl-sync-act" hidden></button>'
        + '<label class="pl-sync-follow" hidden><input type="checkbox"> Follow host</label>';
    // Clicks here are not clicks on the picture (no play/pause underneath)
    for (const type of ['click', 'dblclick', 'pointerdown', 'pointerup']) pill.addEventListener(type, (e) => e.stopPropagation());
    root.appendChild(pill);
    const on = (target, type, fn, capture = false) => { target.addEventListener(type, fn, capture); offs.push(() => target.removeEventListener(type, fn, capture)); };
    const ctx = {
        pill,
        on,
        get stopped() { return stopped || !video.isConnected; },
        offset: 0,
        sample(sent, received, server) {
            if (!(server > 0) || received - sent > 3000) return;
            samples.push({ sent, received, server });
            if (samples.length > 8) samples.shift();
            ctx.offset = clockOffset(samples);
        },
        show(status, text, action = null) {
            pill.dataset.status = status;
            const t = pill.querySelector('.pl-sync-text');
            if (t.textContent !== text) t.textContent = text;
            const act = /** @type {HTMLButtonElement} */ (pill.querySelector('.pl-sync-act'));
            act.hidden = !action;
            if (action && act.textContent !== action) act.textContent = action;
        },
        stop() {
            if (stopped) return;
            stopped = true;
            offs.forEach(f => f());
            pill.remove();
        },
    };
    return ctx;
}

function hostSync({ root, video, episode, url, hostKey }) {
    const ctx = base({ root, video });
    let buffering = false;
    let lastSent = 0;
    let trailing = 0;
    let beat = 0;
    let published = false;
    let done = false;
    let pausedUntil = 0;
    ctx.show('hosting', syncLabel({ status: 'hosting' }));

    const headers = () => {
        const h = { 'Content-Type': 'application/json', 'X-Host-Key': hostKey };
        const token = getToken();
        if (token) h.Authorization = `Bearer ${token}`;
        return h;
    };
    const body = (state) => JSON.stringify({ episode, pos: video.currentTime || 0, rate: video.playbackRate || 1, state, sentAt: Date.now() + ctx.offset });

    const send = async () => {
        clearTimeout(trailing);
        trailing = 0;
        if (ctx.stopped || Date.now() < pausedUntil || video.readyState < 1) return;
        lastSent = Date.now();
        const sent = Date.now();
        try {
            const res = await fetch(url, { method: 'PUT', headers: headers(), body: body(hostStateOf({ paused: video.paused, ended: video.ended, buffering })) });
            const got = await res.json().catch(() => null);
            ctx.sample(sent, Date.now(), got?.now);
            if (res.ok) published = true;
            // No longer the host here (another device took over, the party ended): leave it alone
            if (res.status === 403 || res.status === 404) return stop({ quiet: true });
            if (res.status === 429) pausedUntil = Date.now() + 10000;
        } catch { /* the next event or heartbeat tries again */ }
    };
    // Bursts (a seek is pause+seeking+seeked+play) go out as one message
    const publish = () => {
        if (ctx.stopped) return;
        const wait = SEND_GAP_MS - (Date.now() - lastSent);
        if (wait <= 0) return void send();
        if (!trailing) trailing = setTimeout(send, wait);
    };
    for (const type of ['play', 'pause', 'seeked', 'ratechange', 'ended', 'loadedmetadata']) ctx.on(video, type, publish);
    ctx.on(video, 'waiting', () => { if (!video.seeking && !video.paused) { buffering = true; publish(); } });
    ctx.on(video, 'playing', () => { if (buffering) { buffering = false; } publish(); });
    beat = setInterval(() => { if (!video.paused) publish(); }, HEARTBEAT_MS);
    publish();

    function stop({ quiet = false } = {}) {
        if (done) return;
        done = true;
        clearInterval(beat);
        clearTimeout(trailing);
        // Left the player: the guests wait instead of playing on alone
        if (published && !quiet) {
            fetch(url, { method: 'PUT', headers: headers(), body: body('stopped'), keepalive: true }).catch(() => {});
        }
        ctx.stop();
    }
    ctx.on(window, 'hashchange', () => stop());
    return { stop };
}

function guestSync({ root, video, episode, mediaId, url }) {
    const ctx = base({ root, video });
    const ctrl = new AbortController();
    let host = null;
    let seq = null;
    let held = false;
    let nudging = false;
    let buffering = false;
    let lastSeekAt = 0;
    let seekGap = 0;
    let seekLead = 0.3;
    let seekStarted = 0;
    let checkSeek = false;
    let going = false;
    let selfPause = 0;
    let selfPlay = 0;
    let selfRate = 0;
    let lastCalibrate = 0;
    let lastStep = null;
    let open = false;
    let lastGesture = 0;

    const follow = /** @type {HTMLLabelElement} */ (ctx.pill.querySelector('.pl-sync-follow'));
    const box = /** @type {HTMLInputElement} */ (follow.querySelector('input'));
    const toggle = /** @type {HTMLButtonElement} */ (ctx.pill.querySelector('.pl-sync-pill'));
    box.checked = followHost();
    ctx.on(toggle, 'click', () => {
        open = !open;
        follow.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
    });
    ctx.on(box, 'change', () => {
        setFollowHost(box.checked);
        held = false;
        lastSeekAt = 0;
        tick();
    });
    ctx.on(ctx.pill.querySelector('.pl-sync-act'), 'click', () => {
        if (lastStep?.status === 'episode' && lastStep.episode) return goTo(lastStep.episode);
        held = false;
        lastSeekAt = 0;
        tick();
    });

    const busy = () => root.classList.contains('has-resume') || root.classList.contains('is-loading') || root.classList.contains('has-error');
    const serverNow = () => Date.now() + ctx.offset;

    const goTo = (n) => {
        if (going) return;
        going = true;
        location.replace(`#/play/${mediaId}/${n}`);
    };

    // Own play/pause against the host: the guest goes their own way until "Sync" (or doing what the host does).
    // Only a press or a key counts: the player starting by itself (autoplay, another quality) is no choice
    const gesture = () => { lastGesture = Date.now(); };
    ctx.on(document, 'pointerdown', gesture, true);
    ctx.on(document, 'keydown', gesture, true);
    const chosen = () => Date.now() - lastGesture < 1500;
    ctx.on(video, 'pause', () => {
        if (Date.now() - selfPause < 1500) { selfPause = 0; return; }
        if (video.ended || busy() || !followHost() || !chosen()) return;
        if (host?.state === 'playing') { held = true; tick(); }
    });
    ctx.on(video, 'play', () => {
        if (Date.now() - selfPlay < 1500) { selfPlay = 0; return; }
        if (!followHost() || !host || !chosen()) return;
        held = host.state !== 'playing';
        lastSeekAt = 0;
        tick();
    });
    ctx.on(video, 'ratechange', () => {
        if (Date.now() - selfRate < 1500) selfRate = 0;
        else nudging = false;
    });
    ctx.on(video, 'waiting', () => { if (!video.paused) buffering = true; });
    ctx.on(video, 'playing', () => { buffering = false; tick(); });
    ctx.on(video, 'seeking', () => { if (!seekStarted) seekStarted = Date.now(); });
    ctx.on(video, 'seeked', () => {
        // How long a jump takes here: the next jump lands that far ahead of the host
        if (seekStarted && checkSeek) seekLead = Math.min(2, Math.max(0, (Date.now() - seekStarted) / 1000 + 0.1));
        seekStarted = 0;
        tick();
    });
    ctx.on(video, 'loadedmetadata', () => tick());
    ctx.on(document, 'visibilitychange', () => { if (!document.hidden) { poll(true).catch(() => {}); tick(); } });

    function local() {
        return {
            time: video.currentTime || 0,
            paused: video.paused,
            rate: video.playbackRate || 1,
            buffering: buffering || (!video.paused && video.readyState < 3),
            ended: video.ended,
            duration: Number.isFinite(video.duration) ? video.duration : 0,
            episode,
            ready: video.readyState >= 1,
        };
    }

    function tick() {
        if (ctx.stopped) return stop();
        const l = local();
        const now = Date.now();
        // Did the last jump bring the guest into step? If not, the next one waits longer
        if (checkSeek && host && !video.seeking && now - lastSeekAt > 1000 && host.episode === episode) {
            checkSeek = false;
            const off = Math.abs(Math.min(expectedPosition(host, serverNow()), l.duration || Infinity) - l.time);
            seekGap = nextSeekGap(seekGap, off < SEEK_FROM_S / 2);
        }
        const step = decide({ host, serverNow: serverNow(), local: l, follow: followHost(), held, hidden: document.hidden,
            busy: busy() || video.seeking, nudging, now, lastSeekAt, seekGap, seekLead });
        lastStep = step;
        nudging = !!step.nudging;
        if (step.rate != null && Math.abs(video.playbackRate - step.rate) > 0.0005) {
            selfRate = now;
            video.playbackRate = step.rate;
        }
        if (step.seekTo != null) {
            lastSeekAt = now;
            seekStarted = now;
            checkSeek = true;
            video.currentTime = step.seekTo;
        }
        if (step.pause && !video.paused) {
            selfPause = now;
            video.pause();
        }
        if (step.play && video.paused) {
            selfPlay = now;
            video.play().catch(() => {
                // The browser wants a press first: the "Sync" button is one
                held = true;
                paint({ status: 'held' });
            });
        }
        if (step.status === 'episode' && step.go && followHost()) goTo(step.episode);
        paint(step);
    }

    function paint(step) {
        const action = step.status === 'held' ? 'Sync' : step.status === 'episode' && step.episode ? 'Go' : null;
        ctx.show(step.status, syncLabel(step), action);
    }

    async function poll(quick = false) {
        const calibrate = quick || Date.now() - lastCalibrate > CALIBRATE_MS;
        const q = seq == null || calibrate ? '' : `?after=${seq}&wait=${WAIT_MS}`;
        if (calibrate) lastCalibrate = Date.now();
        const sent = Date.now();
        const res = await fetch(url + q, { signal: ctrl.signal, cache: 'no-store' });
        const got = await res.json().catch(() => null);
        ctx.sample(sent, Date.now(), got?.now);
        if (res.status === 404) return { gone: true };
        if (!res.ok || !got) throw new Error(String(res.status));
        const changed = got.seq !== seq;
        if (changed) {
            seq = got.seq;
            const before = host;
            host = got.state || null;
            // Doing what the host does now ends going one's own way
            if (held && host && before && (host.state === 'playing') === !video.paused) held = false;
            tick();
        }
        return { changed, took: Date.now() - sent };
    }

    (async () => {
        let errors = 0;
        while (!ctx.stopped) {
            try {
                const got = await poll();
                if (got.gone) { stop(); return; }
                errors = 0;
                // Answered at once without anything new (a busy server, a clock check): not again right away
                if (!got.changed && got.took < 1000) await new Promise(r => setTimeout(r, 1500));
            } catch (e) {
                if (ctx.stopped || e?.name === 'AbortError') return;
                errors++;
                await new Promise(r => setTimeout(r, Math.min(30000, 2000 * 2 ** Math.min(errors, 4))));
            }
        }
    })();

    const timer = setInterval(tick, TICK_MS);
    paint({ status: followHost() ? 'waiting' : 'off' });

    function stop() {
        clearInterval(timer);
        ctrl.abort();
        // Speed back to normal if a catch-up was running
        if (nudging && video.isConnected) video.playbackRate = host?.rate || 1;
        ctx.stop();
    }
    ctx.on(window, 'hashchange', stop);
    return { stop };
}
