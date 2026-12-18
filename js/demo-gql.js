// @ts-check
// Answers AniList GraphQL queries for demo mode from the fixtures in demo-data.js, without a network.
//   answer(queryText, variables) -> the GraphQL `data` object, or null = "not mine": a public show the fixtures
//   don't hold, which the caller fetches live (tokenless).
// Three parts: a tiny selection-set parser, a resolver per root field, and a projector that prunes and fills
// the fixture objects to exactly what the query selected (missing scalar -> null, missing list -> [], missing
// object -> null). Never throws; unknown root fields resolve to null.
import { buildWorld, airingSlots, VIEWER_ID, VIEWER_NAME } from './demo-data.js';

// ===== Parser =====
// tokens: { k: 'p' punctuator | 'n' name | 'num' | 's' string, v }

/** @param {string} src */
function tokenize(src) {
    const tokens = [];
    const re = /\s+|,|#[^\n\r]*|\.\.\.|[!$&():=@[\]{|}]|"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[_A-Za-z][_0-9A-Za-z]*|\uFEFF/y;
    let i = 0;
    while (i < src.length) {
        re.lastIndex = i;
        const m = re.exec(src);
        if (!m) throw new Error(`demo-gql: unexpected character at ${i}`);
        i = re.lastIndex;
        const t = m[0];
        if (/^(\s|,|#|\uFEFF)/.test(t)) continue;
        if (t.startsWith('"""')) tokens.push({ k: 's', v: t.slice(3, -3).trim() });
        else if (t[0] === '"') tokens.push({ k: 's', v: JSON.parse(t) });
        else if (/^-?\d/.test(t)) tokens.push({ k: 'num', v: Number(t) });
        else if (/^[_A-Za-z]/.test(t)) tokens.push({ k: 'n', v: t });
        else tokens.push({ k: 'p', v: t });
    }
    return tokens;
}

/**
 * @typedef {{ name: string, args: Record<string, any> }} Directive
 * @typedef {{ kind: string, alias?: string|null, name?: any, type?: string|null, args?: Record<string, any>, directives: Directive[], sel?: any }} Sel
 * @typedef {{ operation: string, defaults: Record<string, any>, sel: Sel[] }} Op
 * @typedef {{ ops: Op[], fragments: Record<string, { type: string, sel: Sel[] }> }} Doc
 */

/**
 * Parses a GraphQL document (operations and fragments)
 * @param {string} src
 * @returns {Doc}
 */
export function parseQuery(src) {
    const toks = tokenize(String(src));
    let pos = 0;
    const peek = () => toks[pos];
    const isP = (v) => toks[pos]?.k === 'p' && toks[pos].v === v;
    const accept = (v) => { if (isP(v)) { pos++; return true; } return false; };
    const expect = (v) => { if (!accept(v)) throw new Error(`demo-gql: expected ${v}`); };
    const name = () => { const t = toks[pos++]; if (t?.k !== 'n') throw new Error('demo-gql: expected a name'); return t.v; };

    const value = () => {
        const t = toks[pos++];
        if (!t) throw new Error('demo-gql: unexpected end');
        if (t.k === 'num' || t.k === 's') return t.v;
        if (t.k === 'n') return t.v === 'true' ? true : t.v === 'false' ? false : t.v === 'null' ? null : t.v;
        if (t.v === '$') return { $var: name() };
        if (t.v === '[') { const list = []; while (!accept(']')) list.push(value()); return list; }
        if (t.v === '{') { const obj = {}; while (!accept('}')) { const k = name(); expect(':'); obj[k] = value(); } return obj; }
        throw new Error('demo-gql: bad value');
    };
    const args = () => {
        const out = {};
        if (accept('(')) while (!accept(')')) { const k = name(); expect(':'); out[k] = value(); }
        return out;
    };
    const directives = () => {
        const out = [];
        while (accept('@')) out.push({ name: name(), args: args() });
        return out;
    };
    /** @returns {Sel[]} */
    const selectionSet = () => {
        expect('{');
        const sels = [];
        while (!accept('}')) {
            if (accept('...')) {
                if (peek()?.k === 'n' && peek().v !== 'on') {
                    sels.push({ kind: 'spread', name: name(), directives: directives() });
                } else {
                    const type = peek()?.k === 'n' ? (pos++, name()) : null;
                    sels.push({ kind: 'inline', type, directives: directives(), sel: selectionSet() });
                }
                continue;
            }
            let alias = null;
            let n = name();
            if (accept(':')) { alias = n; n = name(); }
            const a = args();
            const d = directives();
            sels.push({ kind: 'field', alias, name: n, args: a, directives: d, sel: isP('{') ? selectionSet() : null });
        }
        return sels;
    };
    const skipType = () => {
        if (accept('[')) { skipType(); expect(']'); } else name();
        accept('!');
    };

    /** @type {Doc} */
    const doc = { ops: [], fragments: {} };
    while (pos < toks.length) {
        if (isP('{')) { doc.ops.push({ operation: 'query', defaults: {}, sel: selectionSet() }); continue; }
        const kw = name();
        if (kw === 'fragment') {
            const fname = name();
            if (name() !== 'on') throw new Error('demo-gql: expected on');
            const type = name();
            directives();
            doc.fragments[fname] = { type, sel: selectionSet() };
        } else {
            if (peek()?.k === 'n') name();
            /** @type {Record<string, any>} */
            const defaults = {};
            if (accept('(')) {
                while (!accept(')')) {
                    expect('$');
                    const vname = name();
                    expect(':');
                    skipType();
                    if (accept('=')) defaults[vname] = value();
                    directives();
                }
            }
            directives();
            doc.ops.push({ operation: kw, defaults, sel: selectionSet() });
        }
    }
    return doc;
}

// ===== Projector =====

/** Fields that are lists: an absent one is [] instead of null */
const LIST_NAMES = new Set(['genres', 'synonyms', 'tags', 'externalLinks', 'streamingEpisodes', 'rankings', 'edges', 'nodes',
    'entries', 'lists', 'activities', 'replies', 'likes', 'notifications', 'airingSchedules', 'following', 'followers',
    'mutualFollowers', 'users', 'mediaList', 'followRequests', 'sentFollowRequests', 'customLists', 'sectionOrder',
    'scores', 'formats', 'statuses', 'releaseYears', 'startYears', 'studios', 'voiceActors', 'scoreDistribution',
    'statusDistribution', 'countries', 'lengths', 'contexts', 'primaryOccupations', 'reviews', 'recommendations', 'characters',
    'staff', 'threads', 'images']);
const CONNECTION_FIELDS = new Set(['edges', 'nodes', 'pageInfo']);
/** Union and interface names: they match every object */
const ABSTRACT = new Set(['ActivityUnion', 'NotificationUnion', 'LikeableUnion', 'Activity', 'Notification']);

/** @typedef {{ vars: Record<string, any>, fragments: Doc['fragments'] }} Ctx */

/** @param {any} v @param {Record<string, any>} vars */
function resolveValue(v, vars) {
    if (Array.isArray(v)) return v.map(x => resolveValue(x, vars));
    if (v && typeof v === 'object') {
        if ('$var' in v) return vars[v.$var];
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveValue(x, vars)]));
    }
    return v;
}

/** @param {Record<string, any>} args @param {Record<string, any>} vars */
function resolveArgs(args, vars) {
    const out = {};
    for (const [k, v] of Object.entries(args || {})) {
        const r = resolveValue(v, vars);
        if (r !== undefined) out[k] = r;
    }
    return out;
}

/** @param {{ directives: Directive[] }} s @param {Ctx} ctx */
function skipped(s, ctx) {
    for (const d of s.directives || []) {
        const cond = resolveValue(d.args.if, ctx.vars);
        if (d.name === 'skip' && cond === true) return true;
        if (d.name === 'include' && cond === false) return true;
    }
    return false;
}

const typeMatches = (obj, type) => !type || !obj.__typename || obj.__typename === type || ABSTRACT.has(type);

/** AniList stores the list in the account's format; the app asks for POINT_100 and we keep it that way */
function convertScore(v, format) {
    if (typeof v !== 'number') return v;
    switch (format) {
        case 'POINT_10': return Math.round(v / 10);
        case 'POINT_10_DECIMAL': return v / 10;
        case 'POINT_5': return Math.round(v / 20);
        case 'POINT_3': return v >= 75 ? 3 : v >= 50 ? 2 : v > 0 ? 1 : 0;
        default: return v;
    }
}

const camel = (s) => s.toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());

/** 'COUNT_DESC' -> { key: 'count', dir: -1 }; 'MEAN_SCORE' -> { key: 'meanScore', dir: 1 } */
function sortKey(e) {
    const s = String(e);
    const desc = s.endsWith('_DESC');
    return { key: camel(s.replace(/_(DESC|ASC)$/, '')), dir: desc ? -1 : 1 };
}

const STAT_LISTS = new Set(['genres', 'tags', 'scores', 'formats', 'statuses', 'releaseYears', 'startYears', 'studios', 'lengths', 'countries']);

/** limit/sort arguments on a list field (the statistics lists), when the items carry the sort key */
function listArgs(name, list, args) {
    let out = list;
    // Only the statistics lists sort here: the resolvers sort media, entries and the rest themselves
    const sort = STAT_LISTS.has(name) ? [].concat(args.sort ?? []).filter(Boolean)[0] : null;
    if (sort) {
        const { key, dir } = sortKey(sort);
        if (out.some(x => x && typeof x === 'object' && key in x)) out = [...out].sort((a, b) => dir * (Number(a[key] > b[key]) - Number(a[key] < b[key])));
    }
    return args.limit ? out.slice(0, args.limit) : out;
}

/** Field arguments that change the value: format, limit, sort, perPage, isMain */
function applyArgs(name, raw, args) {
    if (raw == null) return raw;
    if (name === 'score' && args.format) return convertScore(raw, args.format);
    if (Array.isArray(raw)) return args.limit || args.sort ? listArgs(name, raw, args) : raw;
    if (typeof raw === 'object' && (Array.isArray(raw.nodes) || Array.isArray(raw.edges))) {
        let r = raw;
        if (name === 'studios' && args.isMain === true && Array.isArray(raw.edges)) {
            r = { ...raw, edges: raw.edges.filter(e => e.isMain), nodes: raw.edges.filter(e => e.isMain).map(e => e.node) };
        }
        if (args.perPage > 0) r = { ...r, ...(r.nodes ? { nodes: r.nodes.slice(0, args.perPage) } : {}), ...(r.edges ? { edges: r.edges.slice(0, args.perPage) } : {}) };
        return r;
    }
    return raw;
}

/** What a field the fixture doesn't have becomes */
function absent(/** @type {Sel} */ s) {
    if (s.sel?.some(c => c.kind === 'field' && CONNECTION_FIELDS.has(c.name))) return {};
    return LIST_NAMES.has(s.name) ? [] : null;
}

function merge(a, b) {
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
        for (const [k, v] of Object.entries(b)) a[k] = k in a ? merge(a[k], v) : v;
        return a;
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return a.map((x, i) => merge(x, b[i]));
    return b;
}

/** @param {any} obj @param {Sel[]} sels @param {Ctx} ctx @param {Record<string, any>} out */
function collect(obj, sels, ctx, out) {
    for (const s of sels) {
        if (skipped(s, ctx)) continue;
        if (s.kind === 'inline') {
            if (typeMatches(obj, s.type)) collect(obj, s.sel, ctx, out);
            continue;
        }
        if (s.kind === 'spread') {
            const f = ctx.fragments[s.name];
            if (f && typeMatches(obj, f.type)) collect(obj, f.sel, ctx, out);
            continue;
        }
        const key = s.alias || s.name;
        if (s.name === '__typename') { out[key] = obj.__typename ?? null; continue; }
        const args = resolveArgs(s.args, ctx.vars);
        let raw = obj[s.name];
        if (typeof raw === 'function') raw = raw(args, ctx, obj);
        raw = applyArgs(s.name, raw, args);
        if (raw === undefined) raw = absent(s);
        const value = project(raw, s.sel, ctx);
        out[key] = key in out ? merge(out[key], value) : value;
    }
}

/**
 * Prunes a fixture value to a selection set. Never returns undefined.
 * @param {any} value @param {Sel[]|null} sels @param {Ctx} ctx
 */
export function project(value, sels, ctx) {
    if (value == null) return null;
    if (Array.isArray(value)) return value.map(v => project(v, sels, ctx));
    if (typeof value !== 'object') return value;
    if (!sels) return value; // a JSON scalar (customLists, sectionOrder)
    const out = {};
    collect(value, sels, ctx, out);
    return out;
}

// ===== Resolvers =====

/** Thrown by a resolver when the request is about something the fixtures don't hold: answer() returns null */
const NOT_MINE = { notMine: true };

/** @type {(ReturnType<typeof buildWorld> & { builtAt: number }) | null} */
let cached = null;
let unreadCleared = false;

function world() {
    if (!cached || Date.now() - cached.builtAt > 30000) {
        cached = { ...buildWorld(), builtAt: Date.now() };
    }
    cached.viewer.unreadNotificationCount = unreadCleared ? 0 : 2;
    return cached;
}

/** Forgets the cached world and state (tests) */
export function resetDemo() { cached = null; unreadCleared = false; }

const num = (v) => (v == null || v === '' ? null : Number(v));
const list = (v) => (v == null ? null : [].concat(v));
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const MAIN_STATUS = ['CURRENT', 'REPEATING', 'PLANNING', 'COMPLETED', 'PAUSED', 'DROPPED'];
const LIST_NAME = { CURRENT: 'Watching', REPEATING: 'Rewatching', PLANNING: 'Planning', COMPLETED: 'Completed', PAUSED: 'Paused', DROPPED: 'Dropped' };

/** Titles a search matches against, normalised */
const titles = (m) => [m.title.romaji, m.title.english, ...(m.synonyms || [])].filter(Boolean).map(norm);

/** @param {any} w @param {Record<string, any>} a */
function findUser(w, a) {
    const id = num(a.userId ?? a.id);
    const name = a.userName ?? a.name;
    return w.users.find(u => (id != null && u.id === id) || (name != null && String(name).toLowerCase() === u.name.toLowerCase())) || null;
}

/** All list entries of one user */
const entriesOf = (w, user) => (user.id === VIEWER_ID ? w.entries : w.friendEntries.filter(e => e.userId === user.id));

/** @param {any[]} entries @param {any} sort */
function sortEntries(entries, sort) {
    const keys = list(sort)?.map(sortKey) ?? [{ key: 'updatedTime', dir: -1 }];
    const field = { updatedTime: 'updatedAt', addedTime: 'createdAt', score: 'score', progress: 'progress', mediaId: 'mediaId', status: 'status', id: 'id' };
    return [...entries].sort((a, b) => {
        for (const { key, dir } of keys) {
            const f = field[key];
            if (!f) continue;
            const d = dir * (Number(a[f] > b[f]) - Number(a[f] < b[f]));
            if (d) return d;
        }
        return 0;
    });
}

/** @param {any} w @param {Record<string, any>} a */
function filterMedia(w, a) {
    if (a.type === 'MANGA') return [];
    let out = w.media;
    const ids = list(a.id_in) ?? (a.id != null ? [a.id] : null);
    if (ids) {
        // A show we don't hold: the whole answer comes live
        if (ids.some(id => !w.mediaById.has(Number(id)))) throw NOT_MINE;
        out = ids.map(id => w.mediaById.get(Number(id)));
    }
    if (a.idMal != null || a.idMal_in != null) throw NOT_MINE;
    if (a.id_not_in) out = out.filter(m => !a.id_not_in.includes(m.id));
    const q = a.search != null ? norm(a.search) : '';
    if (q) {
        out = out.filter(m => titles(m).some(t => t.includes(q)));
        if (!out.length) throw NOT_MINE;
    }
    const isIn = (val, one, many) => { const want = list(many) ?? (one != null ? [one] : null); return !want || want.includes(val); };
    out = out.filter(m => isIn(m.format, a.format, a.format_in) && isIn(m.status, a.status, a.status_in) && isIn(m.season, a.season, null));
    if (a.seasonYear != null) out = out.filter(m => m.seasonYear === Number(a.seasonYear));
    if (a.isAdult === true) out = out.filter(m => m.isAdult);
    const genres = list(a.genre_in) ?? list(a.genre);
    if (genres?.length) out = out.filter(m => genres.some(g => m.genres.includes(g)));
    if (a.tag_in?.length) out = out.filter(m => a.tag_in.some(t => m.tags.some(x => x.name === t)));
    if (a.startDate_like != null) {
        const like = String(a.startDate_like).replace(/%/g, '');
        out = out.filter(m => `${m.startDate.year}${String(m.startDate.month).padStart(2, '0')}${String(m.startDate.day).padStart(2, '0')}`.startsWith(like.replace(/-/g, '')));
    }
    if (a.averageScore_greater != null) out = out.filter(m => m.averageScore > a.averageScore_greater);
    if (a.onList != null) out = out.filter(m => !!m.mediaListEntry === !!a.onList);

    const keys = list(a.sort) ?? [q ? 'SEARCH_MATCH' : 'POPULARITY_DESC'];
    const start = (m) => m.startDate.year * 10000 + m.startDate.month * 100 + m.startDate.day;
    const match = (m) => { const t = titles(m); return t.includes(q) ? 0 : t.some(x => x.startsWith(q)) ? 1 : 2; };
    /** @type {Record<string, (m: any) => number>} */
    const by = {
        POPULARITY_DESC: m => -m.popularity, POPULARITY: m => m.popularity,
        SCORE_DESC: m => -m.averageScore, SCORE: m => m.averageScore,
        TRENDING_DESC: m => -((m.nextAiringEpisode ? 1e7 : 0) + m.popularity), TRENDING: m => (m.nextAiringEpisode ? 1e7 : 0) + m.popularity,
        FAVOURITES_DESC: m => -m.favourites, START_DATE_DESC: m => -start(m), START_DATE: m => start(m),
        ID: m => m.id, ID_DESC: m => -m.id, SEARCH_MATCH: m => match(m), EPISODES_DESC: m => -(m.episodes || 0),
        TITLE_ROMAJI: m => 0,
    };
    const fns = keys.map(k => by[k]).filter(Boolean);
    return [...out].sort((x, y) => {
        for (const f of fns) { const d = f(x) - f(y); if (d) return d; }
        return y.popularity - x.popularity;
    });
}

/** Airings in a time range, for every airing show (or those asked for) */
function airingRows(w, a) {
    const now = w.now;
    const ids = list(a.mediaId_in) ?? (a.mediaId != null ? [a.mediaId] : null);
    const from = a.airingAt_greater ?? (a.notYetAired ? now : now - 7 * 86400);
    const to = Math.min(a.airingAt_lesser ?? from + 14 * 86400, from + 70 * 86400);
    let rows = [];
    for (const m of w.airing) {
        if (ids && !ids.map(Number).includes(m.id)) continue;
        for (const s of airingSlots(m.id, m.episodes, from, to)) {
            rows.push({ id: (m.id * 31 + s.episode * 7919 + Math.floor(s.airingAt / 3600)) % 900000000, airingAt: s.airingAt, episode: s.episode, timeUntilAiring: s.airingAt - now, mediaId: m.id, media: m });
        }
    }
    if (a.notYetAired) rows = rows.filter(r => r.airingAt > now);
    if (a.episode != null) rows = rows.filter(r => r.episode === a.episode);
    const desc = [].concat(a.sort || []).some(s => String(s).endsWith('_DESC'));
    return rows.sort((x, y) => (desc ? -1 : 1) * (x.airingAt - y.airingAt));
}

/** @param {any} w @param {Record<string, any>} a */
function mediaListRows(w, a) {
    const ids = list(a.userId_in) ?? (a.userId != null ? [a.userId] : null);
    let rows;
    if (ids) {
        for (const id of ids) if (!w.users.some(u => u.id === Number(id))) throw NOT_MINE;
        rows = [...w.entries, ...w.friendEntries].filter(e => ids.map(Number).includes(e.userId));
    } else if (a.userName != null) {
        const u = findUser(w, { name: a.userName });
        if (!u) throw NOT_MINE;
        rows = entriesOf(w, u);
    } else rows = a.isFollowing ? w.friendEntries : [...w.entries, ...w.friendEntries];
    if (a.type === 'MANGA') return [];
    const statuses = list(a.status_in) ?? (a.status ? [a.status] : null);
    const mediaIds = list(a.mediaId_in) ?? (a.mediaId != null ? [a.mediaId] : null);
    if (statuses) rows = rows.filter(e => statuses.includes(e.status));
    if (mediaIds) rows = rows.filter(e => mediaIds.map(Number).includes(e.mediaId));
    return sortEntries(rows, a.sort);
}

/** @param {any} w @param {Record<string, any>} a */
function activityRows(w, a) {
    let rows = w.activities;
    if (a.userId != null) rows = rows.filter(x => x.userId === Number(a.userId));
    if (a.mediaId != null) rows = rows.filter(x => x.media?.id === Number(a.mediaId));
    const types = list(a.type_in) ?? (a.type ? [a.type] : null);
    if (types) rows = rows.filter(x => types.includes(x.type));
    if (a.createdAt_greater != null) rows = rows.filter(x => x.createdAt > a.createdAt_greater);
    return [...rows].sort((x, y) => y.id - x.id);
}

/** Pagination arguments of the enclosing Page, and one resolver per list field it can hold */
function resolvePage(w, a, field) {
    const perPage = Math.min(Math.max(num(a.perPage) || 25, 1), 50);
    const pageNo = Math.max(num(a.page) || 1, 1);
    const userList = (users) => [...users].sort((x, y) => x.name.localeCompare(y.name));
    const knownUser = (args) => { const u = findUser(w, args); if (!u) throw NOT_MINE; return u; };
    /** @type {Record<string, (args: Record<string, any>) => any[]>} */
    const full = {
        media: args => filterMedia(w, args),
        mediaList: args => mediaListRows(w, args),
        activities: args => activityRows(w, args),
        notifications: args => {
            if (args.resetNotificationCount === true) unreadCleared = true;
            const types = list(args.type_in);
            return types ? w.notifications.filter(n => types.includes(n.type)) : w.notifications;
        },
        airingSchedules: args => airingRows(w, args),
        following: args => { const u = knownUser(args); return userList(u.id === VIEWER_ID ? w.friends : []); },
        followers: args => { const u = knownUser(args); return userList(u.id === VIEWER_ID ? w.friends : []); },
        mutualFollowers: args => { const u = knownUser(args); return userList(u.id === VIEWER_ID ? w.friends : []); },
        users: args => {
            const q = args.search != null ? norm(args.search) : '';
            return w.users.filter(u => !q || norm(u.name).includes(q));
        },
        followRequests: () => [], sentFollowRequests: () => [], recommendations: () => [], reviews: () => [],
        threads: () => [], staff: () => [], characters: () => [], studios: () => [],
    };
    const first = field.sel?.find(s => s.kind === 'field' && s.name in full && !skipped(s, { vars: w.vars, fragments: {} }));
    const page = {
        pageInfo: (_a, ctx) => {
            const args = first ? resolveArgs(first.args, ctx.vars) : {};
            const total = first ? full[first.name](args).length : 0;
            return { total, perPage, currentPage: pageNo, lastPage: Math.max(1, Math.ceil(total / perPage)), hasNextPage: pageNo * perPage < total };
        },
    };
    for (const [name, fn] of Object.entries(full)) page[name] = (args) => fn(args).slice((pageNo - 1) * perPage, pageNo * perPage);
    return page;
}

/** The viewer's (or a friend's) list as AniList's MediaListCollection */
function collection(w, a) {
    const user = a.userId == null && a.userName == null ? w.viewer : findUser(w, a);
    if (!user) throw NOT_MINE;
    const entries = a.type === 'MANGA' ? [] : sortEntries(entriesOf(w, user), a.sort);
    const only = a.status ? [a.status] : null;
    const lists = MAIN_STATUS.filter(s => !only || only.includes(s)).map(status => ({
        name: LIST_NAME[status], status, isCustomList: false, isSplitCompletedList: false, entries: entries.filter(e => e.status === status),
    })).filter(l => l.entries.length);
    return { lists, user, hasNextChunk: false };
}

/** @type {Record<string, (w: any, a: Record<string, any>, field: any) => any>} */
const ROOTS = {
    Viewer: w => w.viewer,
    User: (w, a) => { const u = findUser(w, a); if (!u) throw NOT_MINE; return u; },
    MediaListCollection: collection,
    MediaList: (w, a) => {
        const u = a.userId == null && a.userName == null ? w.viewer : findUser(w, a);
        if (!u) throw NOT_MINE;
        return entriesOf(w, u).find(e => e.mediaId === Number(a.mediaId)) || null;
    },
    Media: (w, a) => {
        if (a.id != null) { const m = w.mediaById.get(Number(a.id)); if (!m) throw NOT_MINE; return m; }
        const found = filterMedia(w, a)[0];
        if (!found) throw NOT_MINE;
        return found;
    },
    Page: (w, a, field) => resolvePage(w, a, field),
    GenreCollection: w => w.genres,
    MediaTagCollection: w => {
        const seen = new Map();
        for (const m of w.media) for (const t of m.tags) if (!seen.has(t.name)) seen.set(t.name, { id: t.id, name: t.name, category: 'Theme', isAdult: false, isGeneralSpoiler: false });
        return [...seen.values()];
    },
    Studio: (w, a) => {
        const s = w.studios.find(x => x.id === Number(a.id));
        if (!s) throw NOT_MINE;
        const shows = w.media.filter(m => m.studios.nodes[0]?.id === s.id).sort((x, y) => y.popularity - x.popularity);
        return { ...s, media: { pageInfo: { total: shows.length, currentPage: 1, lastPage: 1, hasNextPage: false, perPage: 30 }, edges: shows.map(m => ({ isMainStudio: true, node: m })), nodes: shows } };
    },
    Staff: () => { throw NOT_MINE; }, // people are not in the fixtures: their pages come live
    Character: () => { throw NOT_MINE; },
    Activity: (w, a) => { const x = w.activities.find(y => y.id === Number(a.id)); if (!x) throw NOT_MINE; return x; },
    AiringSchedule: (w, a) => airingRows(w, { ...a, notYetAired: a.notYetAired ?? true })[0] || null,
};

/** The Query selection with fragments and directives flattened into plain fields */
function rootFields(sels, ctx) {
    const out = [];
    for (const s of sels) {
        if (skipped(s, ctx)) continue;
        if (s.kind === 'field') out.push(s);
        else out.push(...rootFields(s.kind === 'inline' ? s.sel : ctx.fragments[s.name]?.sel || [], ctx));
    }
    return out;
}

/**
 * Demo mode's answer to one GraphQL request.
 * @param {string} queryText
 * @param {Record<string, any>} [variables]
 * @returns {Record<string, any> | null} the `data` object; null = not covered, fetch it live
 */
export function answer(queryText, variables = {}) {
    try {
        const doc = parseQuery(queryText);
        const op = doc.ops[0];
        if (!op || op.operation !== 'query') return {}; // writes never reach the demo
        const w = world();
        const vars = { ...op.defaults, ...(variables || {}) };
        w.vars = vars;
        const ctx = { vars, fragments: doc.fragments };
        /** @type {Record<string, any>} */
        const data = {};
        for (const f of rootFields(op.sel, ctx)) {
            const key = f.alias || f.name;
            if (f.name === '__typename') { data[key] = 'Query'; continue; }
            try {
                const resolve = ROOTS[f.name];
                data[key] = resolve ? project(resolve(w, resolveArgs(f.args, vars), f), f.sel, ctx) : null;
            } catch (err) {
                if (err === NOT_MINE) return null;
                data[key] = null;
            }
        }
        return data;
    } catch {
        return {};
    }
}

export { VIEWER_ID, VIEWER_NAME };
