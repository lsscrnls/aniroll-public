import { jfAuth } from '../jellyfin.js';
import { toast } from '../store.js';
import { dodgeFor, parseAss, assBox, assLift } from './subdodge.js';

// Every subtitle of a file behind one list, whatever draws it:
//   ASS/SSA  -> JASSUB (libass in WebAssembly) with the fonts embedded in the MKV — typesetting, signs,
//               karaoke as the release intended. Loaded only when such a track is chosen.
//   SRT, mov_text, WebVTT -> a <track> with Jellyfin's WebVTT conversion; AniRoll draws its lines itself
//               (white, outlined, no grey box) instead of the browser's small boxed cues
//   PGS (Blu-ray pictures) -> libpgs on a canvas; Jellyfin hands the track out as is (Stream.pgssub,
//               Stream.sup answers 400). The first request waits while Jellyfin extracts every track (~25 s).
//   DVD/DVB pictures      -> not offered (one file in the library)
//   manager = { list(), current(), select(id | null), delay(), setDelay(seconds), destroy() }; `pick` chooses the first track
//   card: the card at the bottom right while it shows (a DOMRect, else null); lines keep clear of it
//   delay: seconds the lines come later (negative: earlier), for a release timed off by a bit
const JASSUB_URL = '../vendor/jassub-2.5.18p4/jassub.js';
const LIBPGS_URL = '../vendor/libpgs-0.9.0/libpgs.js';
// For a test on Windows, where JASSUB draws in 2D and in sync (tools/vendor/jassub.sh): localStorage aniroll_jassub
// "webgl", "desync" or "webgl desync" turns that part back on (the worker reads it from its URL)
const JASSUB_TEST = (() => { try { return localStorage.getItem('aniroll_jassub') || ''; } catch { return ''; } })();
const JASSUB_WORKER = JASSUB_TEST
    ? new URL(`../vendor/jassub-2.5.18p4/worker/worker.js?r=${encodeURIComponent(JASSUB_TEST)}`, import.meta.url).href : undefined;
const LIBPGS_WORKER = new URL('../vendor/libpgs-0.9.0/libpgs.worker.js', import.meta.url).href;
const ASS = new Set(['ass', 'ssa']);
const PGS = new Set(['pgssub', 'pgs']);
const PICTURE = new Set(['dvdsub', 'dvbsub', 'vobsub']);
const kindOf = (codec) => {
    const c = String(codec).toLowerCase();
    return ASS.has(c) ? 'ass' : PGS.has(c) ? 'pgs' : 'text';
};

// Styled tracks fail quietly otherwise: the user only sees lines that never come
function subtitleFailed(kind, err) {
    console.warn(`${kind} subtitles failed:`, err.message);
    toast(`${kind} subtitles could not be loaded`, 'error');
}

export function createSubtitles({ video, base, cfg, itemId, source, pick = () => undefined, onChange = () => {}, onLoading = () => {}, onAss = () => {}, card = () => null }) {
    const streams = (source.MediaStreams || []).filter(s => s.Type === 'Subtitle');
    const url = (s, ext) => `${base}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(source.Id)}/Subtitles/${s.Index}/0/Stream.${ext}?ApiKey=${encodeURIComponent(cfg.apiKey)}`;

    const tracks = streams
        .filter(s => !PICTURE.has(String(s.Codec).toLowerCase()))
        .map(s => ({
            id: s.Index,
            label: s.DisplayTitle || s.Title || s.Language || `Track ${s.Index}`,
            kind: kindOf(s.Codec),
            stream: s,
        }));

    let active = null;
    let jassub = null;
    let fontsPromise = null;
    let pgs = null;
    let pgsFrame = 0;
    let closed = false;
    let pending = 0;
    let offset = 0;

    // WebVTT: every cue moved by the delay, from the times the file gave it
    function shiftCues(t) {
        const cues = t?.el?.track?.cues;
        if (!cues) return;
        for (const cue of cues) {
            if (cue.aniStart === undefined) { cue.aniStart = cue.startTime; cue.aniEnd = cue.endTime; }
            cue.startTime = Math.max(0, cue.aniStart + offset);
            cue.endTime = Math.max(0, cue.aniEnd + offset);
        }
    }

    // Text lines: the track stays 'hidden' (cues still run), the active ones are drawn in a layer over the video.
    // Lines placed up top ({\an8} or a WebVTT line near the top) go there, the rest sit at the bottom.
    let layer = null;
    const ASS_TAG = /\{\\[^}]*\}/g;
    const atTop = (cue) => /\{\\an[789]\}/.test(cue.text)
        || (typeof cue.line === 'number' && (cue.snapToLines ? cue.line >= 0 : cue.line < 40));
    function lineOf(cue) {
        const el = document.createElement('div');
        el.className = 'pl-subs-line';
        el.append(cue.getCueAsHTML ? cue.getCueAsHTML() : cue.text);
        // Override tags some SRT files carry ({\an8}, {\i1}) are not for reading
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.data.includes('{\\')) n.data = n.data.replace(ASS_TAG, '');
        el.normalize();
        return el.textContent.trim() ? el : null;
    }
    function paintText() {
        if (!layer) return;
        const cues = active?.kind === 'text' ? [...(active.el.track.activeCues || [])] : [];
        const [top, bottom] = layer.children;
        top.replaceChildren(...cues.filter(atTop).map(lineOf).filter(Boolean));
        bottom.replaceChildren(...cues.filter(c => !atTop(c)).map(lineOf).filter(Boolean));
        dodge();
    }

    // ----- Out of the way of the card at the bottom right (js/player/subdodge.js) -----
    const dodges = new Map(); // element -> [x, y] it is moved by
    let textShown = false;
    let assScript = null;
    function place(el, box, { keep = false, now = false } = {}) {
        const [x0, y0] = dodges.get(el) || [0, 0];
        const c = card();
        let next = [0, 0];
        if (c && box) next = dodgeFor({ left: box.left - x0, right: box.right - x0, top: box.top - y0, bottom: box.bottom - y0 }, c, video.getBoundingClientRect());
        else if (c && keep) return; // no lines for now: the next ones come where the last ones went
        const [x, y] = next.map(Math.round);
        if (x === x0 && y === y0) return;
        dodges.set(el, [x, y]);
        // Lines that just came up are put there at once, not seen gliding out from under the card
        if (now) el.style.transition = 'none';
        el.style.translate = x || y ? `${x}px ${y}px` : '';
        if (now) { void el.offsetWidth; el.style.transition = ''; }
    }
    function dodge() {
        if (closed) return;
        if (layer) {
            const bottom = layer.children[1];
            const has = active?.kind === 'text' && bottom.childElementCount > 0;
            place(bottom, has ? bottom.getBoundingClientRect() : null, { keep: true, now: has && !textShown });
            textShown = has;
        }
        const canvas = jassub?._canvas;
        if (canvas) {
            // A line about to start counts already: timeupdate comes 4 times a second
            const box = active?.kind === 'ass' && !canvas.hidden && assScript?.track === active && card()
                ? assBox(assScript, video.currentTime - offset, canvas.getBoundingClientRect(), 0.3) : null;
            place(canvas, box);
            // While the controls show, the canvas moves out of their way (css .pl-subs-canvas[data-lift]): up for
            // lines at the bottom, down for lines up top, which rising would push under the top bar. Until the
            // script is read it rises, as before
            const lift = active?.kind === 'ass' && assScript?.track === active
                ? assLift(assScript, video.currentTime - offset, 0.3) : 'up';
            // Lines at both ends: one canvas cannot move two ways, so libass gets wider margins instead. That holds
            // until the controls hide, else lines leaving would hand back to the canvas mid-way and jump
            const spread = active?.kind === 'ass' && !player?.classList.contains('is-idle') && (spreading || lift === '');
            if (spread !== spreading) {
                spreading = spread;
                // A canvas already moved glides home while the margins open: lines it moved the right way stay put
                if (spread) canvas.dataset.lift = '';
                spreadMargins(spread);
            }
            if (!spreading && lift !== null && canvas.dataset.lift !== lift) canvas.dataset.lift = lift;
        }
    }
    const player = video.closest('.player');
    let spreading = false;
    let ownStyles = null; // the track's styles as the release wrote them
    let spreadTicket = 0;
    let spreadBy = 0; // script units the margins are open by right now
    // The canvas's own curve (--m3-gentle, evenly spaced points), so both kinds of moving look alike
    function ease(canvas, p) {
        const pts = getComputedStyle(canvas).getPropertyValue('--m3-gentle').match(/-?\d*\.?\d+/g)?.map(Number);
        if (!pts || pts.length < 2) return 1 - (1 - p) ** 3;
        const at = p * (pts.length - 1);
        const k = Math.min(pts.length - 2, Math.floor(at));
        return pts[k] + (pts[k + 1] - pts[k]) * (at - k);
    }
    // Glides frame by frame over the canvas's transition time; a new call takes over from wherever this one got
    async function spreadMargins(on) {
        const ticket = ++spreadTicket;
        const j = jassub;
        const canvas = j?._canvas;
        if (!canvas || !assScript) return;
        // The renderer only exists once the worker is ready, and goes when the player closes: hold this
        // instance, not the variable, and stop quietly when the player was torn down meanwhile
        const gone = () => ticket !== spreadTicket || closed || j !== jassub || !j.renderer;
        try {
            await j.ready;
            if (gone()) return;
            ownStyles ||= await j.renderer.getStyles();
            if (gone()) return;
            await glide(j, canvas, on, ticket, gone);
        } catch (err) {
            if (!gone()) throw err;
        }
    }
    async function glide(jassub, canvas, on, ticket, gone) {
        // The same distance the canvas moves (css .pl-subs-canvas): clamp(28px, 6vh, 72px), in script units
        const px = Math.min(72, Math.max(28, innerHeight * 0.06));
        const to = on ? Math.round(px * assScript.resY / (canvas.getBoundingClientRect().height || innerHeight)) : 0;
        const from = spreadBy;
        const d = getComputedStyle(canvas).transitionDuration.split(',')[0].trim();
        const ms = parseFloat(d) * (d.endsWith('ms') ? 1 : 1000) || 0;
        const start = performance.now();
        for (;;) {
            const p = ms ? Math.min(1, (performance.now() - start) / ms) : 1;
            const by = Math.round(from + (to - from) * ease(canvas, p));
            if (by !== spreadBy) {
                spreadBy = by;
                await Promise.all(ownStyles.map((s, i) => jassub.renderer.setStyle({ ...s, MarginV: s.MarginV + by }, i)));
                if (gone()) return;
                // libass keeps laying lines out from the old styles until its frame size changes: one pixel off and
                // back (resize() puts it back and draws, which paused nothing else would)
                const { width, height } = canvas;
                await jassub.renderer._resizeCanvas(width, height + 1, jassub._videoWidth || width, jassub._videoHeight || height);
                await jassub.resize();
            }
            if (p === 1) return;
            await new Promise(requestAnimationFrame);
            if (gone()) return;
        }
    }
    const controlsSeen = new MutationObserver(dodge);
    if (player) controlsSeen.observe(player, { attributes: true, attributeFilter: ['class'] });
    video.addEventListener('timeupdate', dodge);
    window.addEventListener('resize', dodge);

    // One chosen track at a time: loading ends when it is there, fails, or another is chosen
    let loadingFor = null;
    const loading = (t) => { loadingFor = t; onLoading(!!t); };
    const loaded = (t) => { if (loadingFor === t) loading(null); };

    // <track> elements for the text subtitles, all switched off until chosen
    for (const t of tracks.filter(t => t.kind === 'text')) {
        if (!layer) {
            layer = document.createElement('div');
            layer.className = 'pl-subs-text';
            layer.setAttribute('aria-hidden', 'true');
            layer.innerHTML = '<div class="pl-subs-top"></div><div class="pl-subs-bottom"></div>';
            video.after(layer);
        }
        const el = document.createElement('track');
        el.kind = 'subtitles';
        el.label = t.label;
        if (t.stream.Language) el.srclang = t.stream.Language;
        el.src = url(t.stream, 'vtt');
        video.append(el);
        t.el = el;
        el.track.mode = 'disabled';
        el.track.addEventListener('cuechange', () => { if (active === t) paintText(); });
        el.addEventListener('load', () => { shiftCues(t); loaded(t); });
        el.addEventListener('error', () => loaded(t));
    }

    // The MKV's fonts: without them signs and styled lines fall back to a plain face
    function fonts() {
        fontsPromise ||= Promise.all((source.MediaAttachments || [])
            .filter(a => /font|ttf|otf|woff/i.test(`${a.MimeType} ${a.FileName}`))
            .map(async (a) => {
                try {
                    const res = await fetch(`${base}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(source.Id)}/Attachments/${a.Index}`,
                        { headers: jfAuth(cfg.apiKey), signal: AbortSignal.timeout(20000) });
                    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
                } catch {
                    return null;
                }
            })).then(list => list.filter(Boolean));
        return fontsPromise;
    }

    async function showAss(t) {
        const ticket = ++pending;
        const [{ default: JASSUB }, subContent, fontData] = await Promise.all([
            import(JASSUB_URL),
            // Typeset tracks reach ~18 MB; away from home they share the upload with the video
            fetch(url(t.stream, 'ass'), { signal: AbortSignal.timeout(120000) }).then(r => {
                if (!r.ok) throw new Error(`subtitle ${r.status}`);
                return r.text();
            }),
            fonts(),
        ]);
        if (closed || ticket !== pending || active !== t) return;
        // Read once the player is idle: typeset tracks are large
        assScript = null;
        (window.requestIdleCallback || setTimeout)(() => {
            if (!closed && active === t) assScript = { ...parseAss(subContent), track: t };
        });
        if (jassub) {
            await jassub.ready;
            spreadTicket++;
            spreading = false;
            ownStyles = null;
            spreadBy = 0;
            await jassub.renderer.setTrack(subContent);
            return;
        }
        jassub = new JASSUB({
            video,
            subContent,
            fonts: fontData,
            timeOffset: -offset,
            // No "allow fonts" prompt: embedded fonts and the default face are enough
            queryFonts: false,
            workerUrl: JASSUB_WORKER,
        });
        jassub._canvas.classList.add('pl-subs-canvas');
        onAss();
    }

    function hideAss() {
        if (jassub?._canvas) jassub._canvas.hidden = true;
    }

    // libpgs only redraws on timeupdate (4 times a second); every video frame keeps a sign's
    // appearance and removal on the frame the release timed it to
    function followFrames() {
        if (!video.requestVideoFrameCallback || pgsFrame) return;
        const tick = (_, meta) => {
            pgsFrame = 0;
            if (closed || active?.kind !== 'pgs' || !pgs) return;
            pgs.renderAtTimestamp(meta.mediaTime - offset);
            pgsFrame = video.requestVideoFrameCallback(tick);
        };
        pgsFrame = video.requestVideoFrameCallback(tick);
    }

    async function showPgs(t) {
        const ticket = ++pending;
        const { PgsRenderer } = await import(LIBPGS_URL);
        if (closed || ticket !== pending || active !== t) return;
        const subUrl = url(t.stream, 'pgssub');
        if (pgs) {
            pgs.renderAtTimestamp(-1);
            pgs.loadFromUrl(subUrl);
        } else {
            pgs = new PgsRenderer({ video, subUrl, workerUrl: LIBPGS_WORKER, aspectRatio: 'contain', timeOffset: -offset });
            pgs.canvas.classList.add('pl-subs-canvas', 'pl-subs-pgs');
        }
        pgs.canvas.hidden = false;
        followFrames();
        await pgs.ready;
        if (!closed && active === t) pgs.renderAtTimestamp(video.currentTime - offset);
    }

    function hidePgs() {
        if (pgs?.canvas) pgs.canvas.hidden = true;
        if (pgsFrame) video.cancelVideoFrameCallback?.(pgsFrame);
        pgsFrame = 0;
    }

    function select(id) {
        const t = tracks.find(x => x.id === id) || null;
        active = t;
        for (const x of tracks) if (x.el) x.el.track.mode = x === t ? 'hidden' : 'disabled';
        pending++;
        // A <track> already loaded does not fire again
        loading(t && !(t.el && t.el.readyState === 2) ? t : null);
        if (t?.kind !== 'ass') hideAss();
        if (t?.kind !== 'pgs') hidePgs();
        if (t?.kind === 'text') shiftCues(t);
        paintText();
        if (t?.kind === 'ass') {
            if (jassub?._canvas) jassub._canvas.hidden = false;
            showAss(t).catch(err => subtitleFailed('ASS', err)).finally(() => loaded(t));
        } else if (t?.kind === 'pgs') {
            showPgs(t).catch(err => subtitleFailed('PGS', err)).finally(() => loaded(t));
        }
        onChange(t ? t.id : null);
    }

    // Jellyfin's pick (the user's language settings), else forced, default, English, first
    const def = source.DefaultSubtitleStreamIndex;
    const first = (def != null && def >= 0 && tracks.find(t => t.id === def))
        || tracks.find(t => t.stream.IsForced) || tracks.find(t => t.stream.IsDefault)
        || tracks.find(t => /^(eng|en)$/i.test(t.stream.Language || '')) || tracks[0] || null;
    // pick: the track chosen for this show before (null: none), undefined leaves it to Jellyfin
    const list = () => tracks.map(t => ({ id: t.id, label: t.label, lang: t.stream.Language || '', title: t.stream.Title || '', forced: !!t.stream.IsForced }));
    const picked = pick(list());
    if (picked !== undefined) { if (picked != null) select(picked); }
    else if (first && def !== -1) select(first.id);

    return {
        list,
        current: () => active?.id ?? null,
        // What draws the track, for the stats
        kind: (id) => ({ ass: 'libass', pgs: 'libpgs', text: 'WebVTT' })[tracks.find(t => t.id === id)?.kind] || '',
        select,
        delay: () => offset,
        setDelay(seconds) {
            offset = Math.round(Math.max(-30, Math.min(30, Number(seconds) || 0)) * 10) / 10;
            for (const t of tracks) if (t.kind === 'text') shiftCues(t);
            paintText();
            if (jassub) jassub.timeOffset = -offset;
            if (pgs) {
                pgs.timeOffset = -offset;
                if (active?.kind === 'pgs') pgs.renderAtTimestamp(video.currentTime - offset);
            }
            return offset;
        },
        destroy() {
            closed = true;
            controlsSeen.disconnect();
            video.removeEventListener('timeupdate', dodge);
            window.removeEventListener('resize', dodge);
            loading(null);
            layer?.remove();
            layer = null;
            try { jassub?.destroy(); } catch { /* already gone */ }
            jassub = null;
            hidePgs();
            try { pgs?.dispose(); } catch { /* already gone */ }
            pgs = null;
        },
    };
}
