// A stand-in for a Jellyfin 12 server, for the player checks: one series ("Show 1", 12 episodes),
// a 20-second VP9/Opus clip for every episode (the test browser has no H.264), WebVTT subtitles.
// Episode 5 needs converting and the server fails at it — the graphics card being full, as measured
// on the real server. Every playback report is recorded in `calls`.
const fs = require('fs');
const path = require('path');

const JF_URL = 'https://jellyfin.e2e.test';
const JF_USER = 'jf-user-1';
const CLIP = fs.readFileSync(path.join(__dirname, 'media', 'clip.webm'));
// A white bar from 0.5 s to 15 s, drawn as a Blu-ray (PGS) subtitle; made by media/make-sup.py
const SUP = fs.readFileSync(path.join(__dirname, 'media', 'sub.sup'));
// The repository (deploy.sh points this at the obfuscated copy)
const ROOT = path.join(__dirname, '..', '..');
// Any font does for the embedded-font path: JASSUB's own default face
const FONT = fs.readFileSync(path.join(ROOT, 'js', 'vendor', 'jassub-2.5.18p4', 'default.woff2'));
// Any picture does for the episode thumbnails
const THUMB = fs.readFileSync(path.join(ROOT, 'og-image-v4.jpg'));
const ASS_SCRIPT = `[Script Info]\nScriptType: v4.00+\nPlayResX: 640\nPlayResY: 360\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Liberation Sans,36,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:19.00,Default,,0,0,0,,{\\an8\\pos(320,60)}A styled sign\nDialogue: 0,0:00:00.00,0:00:19.00,Default,,0,0,0,,{\\an3}Down right\nDialogue: 0,0:00:16.50,0:00:19.00,Default,,0,0,0,,{\\an8}Up top\n`;
const RUNTIME = 20 * 10_000_000;
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

// Episode 10 is a double episode in one file ("E10-E11"), so there is no episode 11 of its own
function episode(n) {
    return { Id: `ep${n}`, Name: `Episode ${n}`, SeriesName: 'Show 1', IndexNumber: n, ParentIndexNumber: 1,
        ...(n === 10 ? { IndexNumberEnd: 11 } : {}),
        RunTimeTicks: RUNTIME, ImageTags: { Primary: `t${n}` },
        // Episode 1 watched, episode 3 half-way
        UserData: { Played: n === 1, PlaybackPositionTicks: n === 3 ? RUNTIME / 2 : 0,
            // Episode 8 last played weeks ago: episode 9 starts with "Previously on"
            ...(n === 8 ? { Played: true, LastPlayedDate: '2026-08-01T20:00:00.0000000Z' } : {}) } };
}
const SEASON_1 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12].map(episode);
// A second season of the same series, none played: marking season 1 must never touch it
const SEASON_2 = [1, 2, 3].map(n => ({ Id: `s2e${n}`, Name: `Episode ${n}`, SeriesName: 'Show 1', IndexNumber: n, ParentIndexNumber: 2,
    RunTimeTicks: RUNTIME, UserData: { Played: false, PlaybackPositionTicks: 0 } }));

function mediaSource(id) {
    if (id === 'ep5') {
        return { Id: id, Container: 'mkv', SupportsDirectPlay: false, SupportsDirectStream: false,
            TranscodingUrl: `/videos/${id}/master.m3u8?MediaSourceId=${id}&TranscodeReasons=VideoCodecNotSupported&ApiKey=x`,
            MediaStreams: [] };
    }
    return {
        // 18 Mbit/s on average, like a Blu-ray episode
        Id: id, Container: 'webm', SupportsDirectPlay: true, SupportsDirectStream: true, RunTimeTicks: RUNTIME, Bitrate: 18_000_000,
        MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'vp9' },
            { Type: 'Audio', Index: 1, Codec: 'opus', Language: 'jpn', DisplayTitle: 'Japanese - Opus - Stereo', Title: 'Japanese' },
            // Episodes 6 and 7: dual audio, Japanese first, an English dub second
            ...(id === 'ep6' || id === 'ep7' ? [{ Type: 'Audio', Index: 5, Codec: 'opus', Language: 'eng', DisplayTitle: 'English - Opus - Stereo', Title: 'English' }] : []),
            { Type: 'Subtitle', Index: 2, Codec: 'subrip', Language: 'eng', DisplayTitle: 'English', IsTextSubtitleStream: true, IsDefault: id !== 'ep3' },
            // Episode 3: styled ASS with an embedded font, as in most fansub and BD releases
            ...(id === 'ep3' ? [{ Type: 'Subtitle', Index: 3, Codec: 'ass', Language: 'eng', DisplayTitle: 'English (Signs & Songs)', IsTextSubtitleStream: true, IsDefault: true }] : []),
            // Episode 4: Blu-ray pictures (PGS), as in BD remuxes
            ...(id === 'ep4' ? [{ Type: 'Subtitle', Index: 3, Codec: 'PGSSUB', Language: 'eng', DisplayTitle: 'English [PGS]', IsTextSubtitleStream: false, IsDefault: true }] : []),
        ],
        MediaAttachments: id === 'ep3' ? [{ Index: 4, FileName: 'LiberationSans.woff2', MimeType: 'font/woff2' }] : [],
        DefaultAudioStreamIndex: 1,
        DefaultSubtitleStreamIndex: id === 'ep3' || id === 'ep4' ? 3 : 2,
    };
}

// Installs the mock on a Playwright page. Returns what the app sent, to check against.
// anyTitle: every search finds the series (screenshots with real show names)
// library: what a listing of the whole library answers; searches then find nothing (a title Jellyfin names differently)
// admin: the signed-in user is a Jellyfin admin (may refresh metadata)
// halfRead: this episode of season 1 was only half read in (Jellyfin stopped during the import): no number,
// no season, until the series is refreshed
// without: episodes of season 1 Jellyfin does not have (the next one not out yet)
async function mockJellyfin(page, { anyTitle = false, library = null, admin = false, halfRead = 0, without = [] } = {}) {
    const calls = [];
    let refreshed = false;
    let lastAudio = null; // the track Jellyfin "remembers" from the reports
    await page.route(`${JF_URL}/**`, async route => {
        const req = route.request();
        const url = new URL(req.url());
        const p = url.pathname;
        const json = (body, status = 200) => route.fulfill({ status, headers: CORS, contentType: 'application/json', body: JSON.stringify(body) });
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });

        if (p === '/System/Info/Public') return json({ Id: 'e2e', ServerName: 'E2E Jellyfin', Version: '12.1.0' });
        // Quick Connect: the second question after the code finds it confirmed
        if (p === '/QuickConnect/Initiate') {
            calls.push({ type: 'qcInitiate', auth: req.headers().authorization || '' });
            return json({ Code: '482913', Secret: 'qc-secret', Authenticated: false });
        }
        if (p === '/QuickConnect/Connect') {
            const asked = calls.filter(c => c.type === 'qcConnect').length;
            calls.push({ type: 'qcConnect' });
            return json({ Authenticated: asked >= 1, Secret: url.searchParams.get('secret') });
        }
        if (p === '/Users/AuthenticateWithQuickConnect') {
            calls.push({ type: 'qcAuth', body: req.postDataJSON() });
            return json({ AccessToken: 'qc-token', User: { Id: JF_USER, Name: 'friend', ServerName: 'E2E Jellyfin' } });
        }
        if (p === '/Users/Me') return json({ Id: JF_USER, Name: 'friend', Policy: { IsAdministrator: admin } });
        if (p === '/Library/VirtualFolders') return admin ? json([{ Name: 'Anime', ItemId: 'lib-anime' }, { Name: 'Movies', ItemId: 'lib-movies' }]) : route.fulfill({ status: 403, headers: CORS });
        if (p === '/Library/Refresh' && req.method() === 'POST') {
            calls.push({ type: 'scan' });
            return route.fulfill({ status: admin ? 204 : 403, headers: CORS });
        }
        const refresh = p.match(/^\/Items\/([^/]+)\/Refresh$/);
        if (refresh && req.method() === 'POST') {
            calls.push({ type: 'refresh', item: refresh[1], query: Object.fromEntries(url.searchParams) });
            if (!admin) return route.fulfill({ status: 403, headers: CORS });
            if (refresh[1] === 'series1') refreshed = true;
            return route.fulfill({ status: 204, headers: CORS });
        }
        if (p === `/Users/${JF_USER}/Items`) {
            // Like Jellyfin 12: an unknown provider filter is ignored and the whole library comes back
            if (url.searchParams.get('AnyProviderIdEquals')) return json({ Items: [{ Id: 'wrong-series', Name: 'Black Torch', ProviderIds: {} }, { Id: 'series1', Name: 'Show 1', ProviderIds: {} }] });
            if (library) {
                if (!url.searchParams.get('searchTerm')) calls.push({ type: 'libraryList', types: url.searchParams.get('IncludeItemTypes') });
                // Seasons only when asked for them (the library check asks once for series and films, once for seasons)
                const types = (url.searchParams.get('IncludeItemTypes') || '').split(',');
                return json({ Items: url.searchParams.get('searchTerm') ? [] : library.filter(i => types.includes(i.Type || 'Series')) });
            }
            const term = (url.searchParams.get('searchTerm') || '').toLowerCase();
            return json({ Items: term === 'show 1' || anyTitle ? [{ Id: 'series1', Name: anyTitle ? url.searchParams.get('searchTerm') : 'Show 1', ProductionYear: anyTitle ? null : 2026 }] : [] });
        }
        // Like Jellyfin: ?season= narrows to that season, without it every season comes back
        if (p === '/Shows/series1/Episodes') {
            const season = Number(url.searchParams.get('season'));
            const all = [...SEASON_1.filter(e => !without.includes(e.IndexNumber)), ...SEASON_2].map(e => halfRead && !refreshed && e.ParentIndexNumber === 1 && e.IndexNumber === halfRead
                ? { ...e, Name: 'Show 1', IndexNumber: undefined, ParentIndexNumber: undefined, RunTimeTicks: undefined } : e);
            return json({ Items: season ? all.filter(e => e.ParentIndexNumber === season) : all });
        }
        // "Played" set by AniRoll (the AniList progress mirrored to Jellyfin)
        if (new RegExp(`^/Users/${JF_USER}/PlayedItems/[^/]+$`).test(p) && req.method() === 'POST') {
            calls.push({ type: 'played', item: p.split('/').pop() });
            return json({ Played: true });
        }
        // Auto quality measures the way to the server: 2 MB, answered at once (a fast line)
        if (p === '/Playback/BitrateTest') {
            calls.push({ type: 'bitrateTest', size: Number(url.searchParams.get('Size')) });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'application/octet-stream', body: Buffer.alloc(Math.min(Number(url.searchParams.get('Size')) || 0, 3_000_000)) });
        }
        if (/^\/Items\/ep\d+\/Images\/Primary$/.test(p)) {
            return route.fulfill({ status: 200, headers: CORS, contentType: 'image/jpeg', body: THUMB });
        }
        // One item with its chapters, the way newer servers ask for it: a named one at 15 s
        const one = p.match(/^\/Items\/(ep\d+)$/);
        // ... and its trickplay pictures: one every 10 s, 10 x 10 in a tile, in two widths
        if (one) return json({ ...episode(Number(one[1].slice(2))), Chapters: [{ Name: 'Chapter 1', StartPositionTicks: 0 }, { Name: 'Part B', StartPositionTicks: 15 * 10_000_000 }],
            Trickplay: { [one[1]]: { 120: { Width: 120, Height: 68, TileWidth: 10, TileHeight: 10, ThumbnailCount: 3, Interval: 10000 },
                320: { Width: 320, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 3, Interval: 10000 } } } });
        if (/^\/Videos\/ep\d+\/Trickplay\/\d+\/\d+\.jpg$/.test(p)) {
            calls.push({ type: 'trickplay', path: p });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'image/jpeg', body: THUMB });
        }
        const item = p.match(new RegExp(`^/Users/${JF_USER}/Items/(ep\\d+)$`));
        if (item) return json({ ...episode(Number(item[1].slice(2))), MediaSources: [mediaSource(item[1])] });
        const info = p.match(/^\/Items\/(ep\d+)\/PlaybackInfo$/);
        if (info) {
            // Like Jellyfin 12: the audio track counts only from the query; without it, the one last reported
            const asked = url.searchParams.get('AudioStreamIndex');
            calls.push({ type: 'PlaybackInfo', item: info[1], body: req.postDataJSON(), audio: asked == null ? null : Number(asked),
                bitrate: Number(url.searchParams.get('MaxStreamingBitrate')) || null });
            const source = mediaSource(info[1]);
            const audio = asked != null ? Number(asked) : lastAudio;
            if (audio != null && source.MediaStreams.some(s => s.Type === 'Audio' && s.Index === audio)) source.DefaultAudioStreamIndex = audio;
            // Direct play turned off: the file repackaged into HLS, with the track asked for
            if (req.postDataJSON()?.EnableDirectPlay === false && !source.TranscodingUrl) {
                source.TranscodingUrl = `/videos/${info[1]}/remux/master.m3u8?MediaSourceId=${info[1]}&AudioStreamIndex=${source.DefaultAudioStreamIndex}&VideoCodec=vp9&TranscodeReasons=DirectPlayError&ApiKey=x`;
            }
            return json({ MediaSources: [source], PlaySessionId: `ps-${info[1]}` });
        }
        if (/^\/Videos\/ep\d+\/stream$/.test(p)) {
            calls.push({ type: 'stream', item: p.split('/')[2], query: Object.fromEntries(url.searchParams) });
            // Range requests, like the real server: without them the browser cannot seek
            const range = /bytes=(\d+)-(\d*)/.exec(req.headers().range || '');
            if (!range) return route.fulfill({ status: 200, headers: { ...CORS, 'Accept-Ranges': 'bytes' }, contentType: 'video/webm', body: CLIP });
            const from = Number(range[1]);
            const to = range[2] ? Math.min(Number(range[2]), CLIP.length - 1) : CLIP.length - 1;
            return route.fulfill({ status: 206, contentType: 'video/webm', body: CLIP.subarray(from, to + 1),
                headers: { ...CORS, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${from}-${to}/${CLIP.length}` } });
        }
        if (/\/Subtitles\/\d+\/0\/Stream\.ass$/.test(p)) {
            calls.push({ type: 'ass' });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'text/x-ssa', body: ASS_SCRIPT });
        }
        if (/\/Subtitles\/\d+\/0\/Stream\.pgssub$/.test(p)) {
            calls.push({ type: 'pgs' });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'application/octet-stream', body: SUP });
        }
        if (/\/Attachments\/\d+$/.test(p)) {
            calls.push({ type: 'font', auth: req.headers().authorization || '' });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'font/woff2', body: FONT });
        }
        if (/\/Subtitles\/\d+\/0\/Stream\.vtt$/.test(p)) {
            calls.push({ type: 'vtt', item: p.split('/')[2] });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'text/vtt', body: 'WEBVTT\n\n00:00:00.000 --> 00:00:19.000\nHello from <i>Jellyfin</i>\n\n00:00:00.000 --> 00:00:19.000\n{\\an8}A sign up top\n' });
        }
        // The file repackaged (dual audio, another track than the first): a real fMP4 HLS of the clip
        if (/^\/videos\/ep\d+\/remux\/master\.m3u8$/.test(p)) {
            calls.push({ type: 'remux', item: p.split('/')[2], audio: Number(url.searchParams.get('AudioStreamIndex')) });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'application/vnd.apple.mpegurl',
                body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="vp09.00.10.08,opus",RESOLUTION=320x180\nmain.m3u8\n' });
        }
        const remuxFile = p.match(/^\/videos\/ep\d+\/remux\/(main\.m3u8|init\.mp4|\d\.mp4)$/);
        if (remuxFile) {
            return route.fulfill({ status: 200, headers: CORS, contentType: remuxFile[1].endsWith('m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
                body: fs.readFileSync(path.join(__dirname, 'media', 'remux', remuxFile[1])) });
        }
        // The playlists come back fine, the first segment fails with 500 — as when ffmpeg finds no GPU memory
        if (/\/master\.m3u8$/.test(p)) {
            calls.push({ type: 'master', item: p.split('/')[2] });
            return route.fulfill({ status: 200, headers: CORS, contentType: 'application/vnd.apple.mpegurl',
                body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640029,mp4a.40.2",RESOLUTION=1920x1080\nmain.m3u8\n' });
        }
        if (/\/main\.m3u8$/.test(p)) {
            return route.fulfill({ status: 200, headers: CORS, contentType: 'application/vnd.apple.mpegurl',
                body: '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI="hls1/main/-1.mp4"\n#EXTINF:3,\nhls1/main/0.mp4\n#EXTINF:3,\nhls1/main/1.mp4\n#EXT-X-ENDLIST\n' });
        }
        if (/\/hls1\/main\/-?\d+\.mp4$/.test(p)) {
            calls.push({ type: 'segment', path: p });
            return route.fulfill({ status: 500, headers: CORS, body: '' });
        }
        // The Intro Skipper plugin's intro: 2 s to 14 s (long enough for Skip intro to step back)
        if (/^\/MediaSegments\/ep\d+$/.test(p)) {
            // Episode 8's ending starts at 12 s: the recap before episode 9 runs up to there
            if (p.endsWith('/ep8')) return json({ Items: [{ Id: 's8', ItemId: 'ep8', Type: 'Outro', StartTicks: 12 * 10_000_000, EndTicks: 18 * 10_000_000 }], TotalRecordCount: 1 });
            return json({ Items: [{ Id: 's1', ItemId: p.split('/')[2], Type: 'Intro', StartTicks: 2 * 10_000_000, EndTicks: 14 * 10_000_000 }], TotalRecordCount: 1 });
        }
        if (p.startsWith('/Sessions/Playing')) {
            calls.push({ type: p.replace('/Sessions/', ''), body: req.postDataJSON(), auth: req.headers().authorization || '' });
            if (req.postDataJSON()?.AudioStreamIndex != null) lastAudio = req.postDataJSON().AudioStreamIndex;
            return route.fulfill({ status: 204, headers: CORS });
        }
        // Played / resume position written for the user (connected with an API key)
        if (/^\/UserItems\/[^/]+\/UserData$/.test(p) && req.method() === 'POST') {
            calls.push({ type: 'userData', item: p.split('/')[2], user: url.searchParams.get('userId'), body: req.postDataJSON() });
            return json({ Played: !!req.postDataJSON()?.Played });
        }
        if (p === '/Videos/ActiveEncodings' && req.method() === 'DELETE') {
            calls.push({ type: 'stopEncoding', query: Object.fromEntries(url.searchParams) });
            return route.fulfill({ status: 204, headers: CORS });
        }
        return json({ error: `mock: ${req.method()} ${p}` }, 404);
    });
    return calls;
}

// localStorage for a signed-in Jellyfin user (a friend's account, not an API key)
const JF_STORAGE = {
    aniroll_jf_url: JF_URL,
    aniroll_jf_apikey: 'e2e-jf-token',
    aniroll_jf_userid: JF_USER,
    aniroll_jf_username: 'friend',
    aniroll_jf_servername: 'E2E Jellyfin',
    aniroll_jf_kind: 'user',
    aniroll_jf_scope: 'device',
};

module.exports = { mockJellyfin, JF_URL, JF_STORAGE };
