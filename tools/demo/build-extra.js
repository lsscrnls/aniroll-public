// Writes js/demo-extra.js: what the demo's show pages need on top of js/demo-data.js (banner, trailer, a
// description, tags, studios, cast, related shows, recommendations, links and the score/status numbers).
// Read once from AniList's public API (no token, one request every few seconds) for the shows listed in
// js/demo-data.js; the result is committed, so the demo itself never needs this. Run by hand: node tools/demo/build-extra.js
// Reviews are left out on purpose: they are other people's writing.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const data = fs.readFileSync(path.join(root, 'js', 'demo-data.js'), 'utf8');
const ids = [...data.matchAll(/^\s*\[(\d+), "/gm)].map(m => Number(m[1]));
// Characters whose name matches this pattern are left out (DEMO_OMIT_NAMES, a regular expression, e.g. for names
// the public mirror must not carry); empty: none
const OMIT = new RegExp(process.env.DEMO_OMIT_NAMES || '(?!)', 'i');
if (ids.length < 30) throw new Error(`found only ${ids.length} show ids in demo-data.js`);

const QUERY = `query ($id: Int) { Media(id: $id, type: ANIME) {
    id bannerImage description(asHtml: false) trailer { id site }
    tags { id name rank isMediaSpoiler isAdult }
    studios { edges { isMain node { id name isAnimationStudio } } }
    relations { edges { relationType(version: 2) node { id title { romaji english native userPreferred } coverImage { medium large } format type status meanScore isAdult } } }
    characters(page: 1, perPage: 8, sort: [ROLE, RELEVANCE]) { edges { role voiceActors(language: JAPANESE, sort: [RELEVANCE]) { id name { full } image { medium } } node { id name { full } image { medium } } } }
    recommendations(page: 1, perPage: 6, sort: [RATING_DESC]) { nodes { rating mediaRecommendation { id title { romaji english native userPreferred } coverImage { medium large } meanScore format type episodes isAdult } } }
    externalLinks { id url site color type language }
    stats { scoreDistribution { score amount } statusDistribution { status amount } }
} }`;

// A description as plain text: no markup, no spoiler blocks, no "(Source: ...)" tail, cut at a sentence
function describe(raw) {
    let t = String(raw || '')
        .replace(/~!.*?!~/gs, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/\(Source:[^)]*\)/gi, '')
        .replace(/\[Written by[^\]]*\]/gi, '')
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (t.length > 520) {
        const cut = t.slice(0, 520);
        const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
        t = end > 200 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '…';
    }
    return t;
}

const slim = (m) => m && { id: m.id, title: m.title, coverImage: m.coverImage, format: m.format, type: m.type, status: m.status ?? null, meanScore: m.meanScore ?? null, episodes: m.episodes ?? null };

async function fetchShow(id) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const res = await fetch('https://graphql.anilist.co', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query: QUERY, variables: { id } }),
        });
        if (res.status === 429) { await new Promise(r => setTimeout(r, 65000)); continue; }
        const body = await res.json();
        if (body.data?.Media) return body.data.Media;
        throw new Error(`${id}: ${res.status} ${JSON.stringify(body.errors || body).slice(0, 200)}`);
    }
    throw new Error(`${id}: rate limited`);
}

(async () => {
    const out = {};
    for (const id of ids) {
        const m = await fetchShow(id);
        out[id] = {
            banner: m.bannerImage || null,
            description: describe(m.description),
            trailer: m.trailer?.site === 'youtube' ? { id: m.trailer.id, site: 'youtube' } : null,
            tags: (m.tags || []).filter(t => !t.isAdult).slice(0, 14).map(t => ({ id: t.id, name: t.name, rank: t.rank, isMediaSpoiler: !!t.isMediaSpoiler })),
            studios: (m.studios?.edges || []).slice(0, 5).map(e => ({ isMain: !!e.isMain, node: e.node })),
            relations: (m.relations?.edges || []).filter(e => e.node && !e.node.isAdult).slice(0, 8)
                .map(e => ({ relationType: e.relationType, node: slim(e.node) })),
            characters: (m.characters?.edges || []).filter(e => !OMIT.test(`${e.node?.name?.full} ${e.voiceActors?.[0]?.name?.full}`))
                .map(e => ({ role: e.role, node: e.node, voiceActors: (e.voiceActors || []).slice(0, 1) })),
            recommendations: (m.recommendations?.nodes || []).filter(n => n.mediaRecommendation && !n.mediaRecommendation.isAdult)
                .map(n => ({ rating: n.rating, mediaRecommendation: slim(n.mediaRecommendation) })),
            links: (m.externalLinks || []).filter(l => l.type === 'STREAMING' || l.site === 'Official Site').slice(0, 6)
                .map(l => ({ id: l.id, url: l.url, site: l.site, color: l.color, type: l.type, language: l.language })),
            stats: m.stats,
        };
        console.error(`${id} ok (${Object.keys(out).length}/${ids.length})`);
        await new Promise(r => setTimeout(r, 3500));
    }
    const lines = Object.entries(out).map(([id, v]) => `    ${id}: ${JSON.stringify(v)},`);
    fs.writeFileSync(path.join(root, 'js', 'demo-extra.js'),
        `// @ts-check\n// Generated by tools/demo/build-extra.js from AniList's public API: what the demo's show pages show beyond\n// js/demo-data.js. Do not edit by hand.\n/** @type {Record<number, any>} */\nexport const EXTRA = {\n${lines.join('\n')}\n};\n`);
    console.error('written', Object.keys(out).length);
})().catch(e => { console.error(e); process.exit(1); });
