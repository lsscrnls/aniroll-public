// Demo mode's GraphQL answerer: parser, projector and the shape of the answers to api.js's critical queries
// (hand-copied, minimal versions of them). Run with TZ=Europe/Berlin like the others.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answer, parseQuery, project, resetDemo } from '../../js/demo-gql.js';
import { buildWorld, airingSlots, FALLBACK_COVER, VIEWER_ID } from '../../js/demo-data.js';
import { buildTasteProfile, tasteMatch } from '../../js/taste.js';

resetDemo();
const nowSec = () => Math.floor(Date.now() / 1000);

// Every value is defined, recursively (JSON would silently drop undefined)
function assertDefined(v, path = 'data') {
    assert.notEqual(v, undefined, `${path} is undefined`);
    if (Array.isArray(v)) v.forEach((x, i) => assertDefined(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) assertDefined(x, `${path}.${k}`);
}

const MEDIA_CARD = `
fragment mediaCard on Media {
    id title { userPreferred english romaji native } coverImage { large extraLarge color }
    format status episodes chapters meanScore season seasonYear
    nextAiringEpisode { episode timeUntilAiring airingAt }
    mediaListEntry { id status score(format: POINT_100) progress }
    type genres isAdult
}`;

const MEDIA_FIELDS = `
fragment mediaFields on Media {
    id idMal title { romaji english native userPreferred } coverImage { large extraLarge color } bannerImage
    format status episodes chapters volumes meanScore weightedScore popularity genres season seasonYear
    startDate { year month day } endDate { year month day }
    nextAiringEpisode { airingAt episode timeUntilAiring }
    mediaListEntry { id status score(format: POINT_100) progress repeat notes updatedAt startedAt { year month day } completedAt { year month day } }
    type description(asHtml: false) source duration countryOfOrigin isAdult trailer { id site }
}`;

test('parser: aliases, arguments, variables with defaults, fragments, directives', () => {
    const doc = parseQuery(`query Q($a: Int = 3, $b: [String!]!) { x: Page(page: $a, perPage: 5) { media(genre_in: ["Drama"], sort: [ID_DESC]) { ...f } } }
        fragment f on Media { id # comment
            title { romaji } ... on Media { genres } }`);
    assert.equal(doc.ops.length, 1);
    assert.deepEqual(doc.ops[0].defaults, { a: 3 });
    const page = doc.ops[0].sel[0];
    assert.equal(page.alias, 'x');
    assert.equal(page.name, 'Page');
    assert.deepEqual(page.args, { page: { $var: 'a' }, perPage: 5 });
    assert.deepEqual(page.sel[0].args, { genre_in: ['Drama'], sort: ['ID_DESC'] });
    assert.ok(doc.fragments.f);
    assert.throws(() => parseQuery('{ a { '));
});

test('projector prunes to the selection and fills what is missing', () => {
    const doc = parseQuery(`{ a { id extra tags { name } list edges { x } obj { y } name: id ... on Other { hidden } ... on Thing { shown } __typename } }`);
    const value = { __typename: 'Thing', id: 7, secret: 'no', shown: 1, hidden: 2 };
    const out = project(value, doc.ops[0].sel[0].sel, { vars: {}, fragments: {} });
    assert.deepEqual(out, { id: 7, extra: null, tags: [], list: null, edges: [], obj: null, name: 7, shown: 1, __typename: 'Thing' });
    assert.equal(project(null, doc.ops[0].sel[0].sel, { vars: {}, fragments: {} }), null);
});

test('@include / @skip are honoured', () => {
    const d = answer(`query ($on: Boolean!, $off: Boolean!) { GenreCollection @include(if: $on)  b: GenreCollection @include(if: $off) c: GenreCollection @skip(if: $on) }`, { on: true, off: false });
    assert.ok(Array.isArray(d.GenreCollection));
    assert.ok(!('b' in d));
    assert.ok(!('c' in d));
});

test('Viewer is never null and has what getViewer reads', () => {
    const d = answer(`query { Viewer {
        id name avatar { large medium } bannerImage about
        statistics { anime { count minutesWatched episodesWatched meanScore
            genres(sort: [COUNT_DESC], limit: 10) { genre count meanScore minutesWatched }
            tags(sort: [COUNT_DESC], limit: 10) { tag { name } count meanScore }
            scores(sort: [MEAN_SCORE]) { score count meanScore }
            formats(sort: [COUNT_DESC]) { format count } statuses(sort: [COUNT_DESC]) { status count }
            releaseYears(sort: [COUNT_DESC], limit: 10) { releaseYear count } startYears(sort: [COUNT_DESC], limit: 10) { startYear count }
            studios(sort: [COUNT_DESC], limit: 10) { studio { id name } count meanScore } }
          manga { count chaptersRead volumesRead meanScore genres(sort: [COUNT_DESC], limit: 10) { genre count } scores(sort: [MEAN_SCORE]) { score count } } }
        options { titleLanguage displayAdultContent includeAdultContentInSearch includeAdultContentInQuickSearch displayAdultActivities profileColor }
        mediaListOptions { scoreFormat animeList { customLists sectionOrder } mangaList { customLists sectionOrder } }
        unreadNotificationCount siteUrl } }`);
    assert.ok(d && d.Viewer);
    assertDefined(d);
    assert.equal(d.Viewer.id, VIEWER_ID);
    assert.equal(d.Viewer.name, 'demo');
    assert.equal(d.Viewer.options.titleLanguage, 'ROMAJI');
    assert.equal(d.Viewer.mediaListOptions.scoreFormat, 'POINT_100');
    assert.equal(d.Viewer.unreadNotificationCount, 2);
    const a = d.Viewer.statistics.anime;
    assert.ok(a.count >= 30 && a.minutesWatched > 0);
    assert.ok(a.genres.length > 0 && a.genres.length <= 10);
    assert.ok(a.genres[0].count >= a.genres[a.genres.length - 1].count);
    assert.ok(a.scores.every(s => s.score <= 100));
    assert.equal(d.Viewer.statistics.manga.count, 0);
    // with no selection at all, still not null
    assert.deepEqual(answer(`{ Viewer { id } }`), { Viewer: { id: VIEWER_ID } });
});

const LIST_QUERY = `query ($userId: Int, $type: MediaType) {
    MediaListCollection(userId: $userId, type: $type, sort: [UPDATED_TIME_DESC]) {
        lists { name status isCustomList entries {
            id mediaId status score(format: POINT_100) progress progressVolumes repeat notes
            startedAt { year month day } completedAt { year month day } updatedAt
            media { id idMal title { userPreferred english romaji native } coverImage { large extraLarge color } bannerImage
                episodes chapters volumes format status duration startDate { year month day }
                nextAiringEpisode { episode timeUntilAiring airingAt } meanScore genres } } } } }`;

test('MediaListCollection: the demo list, scores out of 100', () => {
    const d = answer(LIST_QUERY, { userId: VIEWER_ID, type: 'ANIME' });
    assertDefined(d);
    const lists = d.MediaListCollection.lists;
    const by = Object.fromEntries(lists.map(l => [l.status, l]));
    assert.ok(by.PLANNING.entries.length >= 12, 'planning pool for Roll');
    assert.ok(by.COMPLETED.entries.length >= 10);
    assert.ok(by.CURRENT.entries.length >= 4);
    assert.equal(by.PAUSED.entries.length, 1);
    const all = lists.flatMap(l => l.entries);
    assert.ok(all.every(e => e.score >= 0 && e.score <= 100 && Number.isInteger(e.score)));
    assert.ok(by.COMPLETED.entries.every(e => e.score > 0 && e.progress === e.media.episodes));
    assert.ok(by.CURRENT.entries.every(e => e.media.nextAiringEpisode && e.progress < e.media.nextAiringEpisode.episode));
    assert.ok(all.every(e => e.media.id === e.mediaId && e.media.title.userPreferred));
    assert.equal(new Set(all.map(e => e.mediaId)).size, all.length);
    // the planning pool varies: formats, lengths, genres
    const planning = by.PLANNING.entries.map(e => e.media);
    assert.ok(new Set(planning.map(m => m.format)).size >= 2);
    assert.ok(Math.max(...planning.map(m => m.episodes)) > 50 && Math.min(...planning.map(m => m.episodes)) <= 13);
    assert.ok(new Set(planning.flatMap(m => m.genres)).size >= 8);
    // newest change first
    for (const l of lists) for (let i = 1; i < l.entries.length; i++) assert.ok(l.entries[i - 1].updatedAt >= l.entries[i].updatedAt);
    // manga: nothing; unknown user: not mine
    assert.deepEqual(answer(LIST_QUERY, { userId: VIEWER_ID, type: 'MANGA' }).MediaListCollection.lists, []);
    assert.equal(answer(LIST_QUERY, { userId: 1, type: 'ANIME' }), null);
});

test('the taste query: the demo list builds a taste profile and Roll can match', () => {
    const d = answer(`query ($userId: Int) { MediaListCollection(userId: $userId, type: ANIME) { lists { entries {
        score(format: POINT_100) status media { id genres tags { name rank } popularity studios(isMain: true) { nodes { name isAnimationStudio } } } } } } }`, { userId: VIEWER_ID });
    assertDefined(d);
    const entries = d.MediaListCollection.lists.flatMap(l => l.entries);
    assert.ok(entries.every(e => e.media.tags.length > 0 && e.media.studios.nodes.length >= 1));
    const profile = buildTasteProfile(entries);
    assert.ok(profile, 'enough list for a profile');
    const planned = entries.filter(e => e.status === 'PLANNING').map(e => tasteMatch(profile, e.media)?.match);
    assert.ok(planned.every(m => Number.isFinite(m) && m >= 0 && m <= 100));
    assert.ok(new Set(planned).size > 3, 'the match differs between shows');
});

test('Media by id: the full detail query, with the list entry and recommendations', () => {
    const q = `${MEDIA_FIELDS} query ($id: Int) { Media(id: $id) { ...mediaFields
        recommendations(page: 1, perPage: 10, sort: [RATING_DESC]) { nodes { rating mediaRecommendation { id title { userPreferred english romaji native } coverImage { large } meanScore format type episodes mediaListEntry { status } } } }
        studios { edges { isMain node { id name isAnimationStudio } } }
        relations { edges { relationType(version: 2) node { id title { userPreferred } coverImage { large } format type status meanScore mediaListEntry { status } } } }
        characters(page: 1, perPage: 12, sort: [ROLE, RELEVANCE]) { edges { role voiceActors(language: JAPANESE, sort: [RELEVANCE]) { id name { full } image { medium } } node { id name { full } image { medium } } } }
        reviews(page: 1, perPage: 5, sort: [RATING_DESC]) { nodes { id summary rating ratingAmount score user { id name avatar { medium } } } }
        stats { scoreDistribution { score amount } statusDistribution { status amount } }
        tags { id name rank isMediaSpoiler isAdult } externalLinks { id url site icon color type language } } }`;
    const d = answer(q, { id: 5114 });
    assert.ok(d);
    assertDefined(d);
    const m = d.Media;
    assert.equal(m.id, 5114);
    assert.equal(m.mediaListEntry.status, 'COMPLETED');
    assert.equal(m.mediaListEntry.score, 96);
    assert.equal(m.nextAiringEpisode, null);
    assert.ok(m.recommendations.nodes.length >= 5 && m.recommendations.nodes.length <= 10);
    assert.ok(m.recommendations.nodes.every(n => n.mediaRecommendation.id !== 5114));
    assert.ok(m.studios.edges[0].isMain && m.studios.edges[0].node.name);
    assert.ok(m.tags.length > 0 && m.stats.scoreDistribution.length === 10);
    assert.ok(m.characters.edges.length >= 5 && m.characters.edges.every(e => e.node.name.full && e.role));
    assert.ok(m.description.length > 100 && m.bannerImage && m.trailer?.site === 'youtube' && m.externalLinks.length >= 1);
    // a show we hold that airs now has a next episode
    const airing = answer(q, { id: 171018 }).Media;
    assert.ok(airing.nextAiringEpisode.airingAt > nowSec() && airing.status === 'RELEASING');
    // not in the fixtures: the whole answer goes live
    assert.equal(answer(q, { id: 1 }), null);
    assert.equal(answer(`query ($id: Int) { Media(id: $id) { id } }`, { id: 99999999 }), null);
});

test('Page media: trending, search, genre, season, sort, paging', () => {
    const trending = answer(`${MEDIA_CARD} query ($type: MediaType, $page: Int, $perPage: Int) { Page(page: $page, perPage: $perPage) {
        media(type: $type, sort: [TRENDING_DESC], isAdult: false) { ...mediaCard } } }`, { type: 'ANIME', page: 1, perPage: 20 });
    assertDefined(trending);
    const media = trending.Page.media;
    assert.equal(media.length, 20);
    assert.ok(media[0].nextAiringEpisode, 'what airs now leads trending');
    assert.ok(media.every(m => m.title.userPreferred && m.coverImage.large && m.genres.length));

    const browse = (vars) => answer(`${MEDIA_CARD} query ($page: Int, $perPage: Int, $type: MediaType, $sort: [MediaSort], $genre_in: [String], $season: MediaSeason, $seasonYear: Int, $format: MediaFormat, $status: MediaStatus, $search: String, $year: String, $isAdult: Boolean) {
        Page(page: $page, perPage: $perPage) { pageInfo { total currentPage lastPage hasNextPage }
            media(type: $type, sort: $sort, genre_in: $genre_in, season: $season, seasonYear: $seasonYear, format: $format, status: $status, search: $search, startDate_like: $year, isAdult: $isAdult) { ...mediaCard } } }`,
        { page: 1, perPage: 10, type: 'ANIME', isAdult: false, ...vars });

    const pop = browse({ sort: ['POPULARITY_DESC'] }).Page;
    assert.equal(pop.media.length, 10);
    assert.equal(pop.pageInfo.currentPage, 1);
    assert.ok(pop.pageInfo.total >= 35 && pop.pageInfo.hasNextPage && pop.pageInfo.lastPage === Math.ceil(pop.pageInfo.total / 10));
    const page2 = browse({ sort: ['POPULARITY_DESC'], page: 2 }).Page;
    assert.equal(page2.pageInfo.currentPage, 2);
    assert.ok(page2.media.every(m => !pop.media.some(p => p.id === m.id)));

    const score = browse({ sort: ['SCORE_DESC'] }).Page.media;
    assert.ok(score.every((m, i) => i === 0 || score[i - 1].meanScore >= m.meanScore));
    const recent = browse({ sort: ['START_DATE_DESC'], perPage: 50 }).Page.media;
    assert.ok(recent.length >= 35);

    const drama = browse({ genre_in: ['Sports'], perPage: 50 }).Page;
    assert.ok(drama.media.length >= 1 && drama.media.every(m => m.genres.includes('Sports')) && drama.pageInfo.total === drama.media.length);
    assert.deepEqual(browse({ genre_in: ['Mahou Shoujo'] }).Page.media, []);

    const found = browse({ search: 'frieren', sort: ['SEARCH_MATCH'] }).Page.media;
    assert.equal(found[0].id, 154587);
    assert.equal(browse({ search: 'qqqq no such show' }), null, 'a search we cannot answer goes live');

    const releasing = browse({ status: 'RELEASING', perPage: 50 }).Page.media;
    assert.ok(releasing.length >= 7 && releasing.every(m => m.nextAiringEpisode));
    const w = buildWorld();
    const cur = releasing[0];
    const full = w.mediaById.get(cur.id);
    const season = browse({ season: full.season, seasonYear: full.seasonYear, perPage: 50 }).Page.media;
    assert.ok(season.some(m => m.id === cur.id) && season.every(m => m.season === full.season));
    assert.equal(browse({ format: 'MOVIE' }).Page.media.length, 0);

    // id_in (post cards): all held -> answered, one missing -> live
    const cards = (ids) => answer(`query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids) { id type format meanScore title { userPreferred } coverImage { large } } } }`, { ids });
    assert.deepEqual(cards([5114, 154587]).Page.media.map(m => m.id).sort((a, b) => a - b), [5114, 154587]);
    assert.equal(cards([5114, 2]), null);
});

test('airingSchedules: a week of entries, always, and mediaId_in', () => {
    const q = `query ($page: Int, $airingAtGreater: Int, $airingAtLesser: Int, $mediaIds: [Int]) {
        Page(page: $page, perPage: 50) { pageInfo { hasNextPage }
            airingSchedules(airingAt_greater: $airingAtGreater, airingAt_lesser: $airingAtLesser, mediaId_in: $mediaIds, sort: TIME) {
                airingAt episode media { id title { userPreferred english romaji native } coverImage { large } format episodes status endDate { year month day } mediaListEntry { status } } } } }`;
    const now = nowSec();
    for (const shift of [0, 86400 * 3, 86400 * 40]) { // any week, now or later
        const from = now + shift;
        const d = answer(q, { page: 1, airingAtGreater: from, airingAtLesser: from + 7 * 86400 });
        assertDefined(d);
        const rows = d.Page.airingSchedules;
        assert.ok(rows.length >= 7, `a week has entries (${rows.length})`);
        assert.ok(rows.every(r => r.airingAt > from && r.airingAt <= from + 7 * 86400 && r.episode >= 1 && r.media.episodes >= r.episode));
        assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].airingAt <= r.airingAt));
        assert.ok(new Set(rows.map(r => new Date(r.airingAt * 1000).getUTCDay())).size >= 6, 'spread over the week');
    }
    // episode numbers keep advancing week by week
    const next = airingSlots(171018, 12, now, now + 14 * 86400);
    assert.equal(next.length, 2);
    assert.equal(next[1].episode, (next[0].episode % 12) + 1);
    // mine: only the shows asked for
    const mine = answer(q, { page: 1, airingAtGreater: now - 86400, airingAtLesser: now + 20 * 86400, mediaIds: [171018] }).Page.airingSchedules;
    assert.ok(mine.length >= 2 && mine.every(r => r.media.id === 171018));
    // nextAiringEpisode on the media agrees with the schedule
    const m = answer(`query { Media(id: 171018) { nextAiringEpisode { airingAt episode timeUntilAiring } } }`).Media.nextAiringEpisode;
    const first = answer(q, { page: 1, airingAtGreater: now, airingAtLesser: now + 8 * 86400, mediaIds: [171018] }).Page.airingSchedules[0];
    assert.equal(m.airingAt, first.airingAt);
    assert.equal(m.episode, first.episode);
});

test('notifications: unread count and two notification kinds', () => {
    resetDemo();
    const d = answer(`query ($page: Int) { Viewer { unreadNotificationCount }
        Page(page: $page, perPage: 25) { pageInfo { total currentPage lastPage hasNextPage }
            notifications(resetNotificationCount: false) {
                ... on AiringNotification { id type animeId episode contexts media { id title { userPreferred english romaji native } coverImage { large } } createdAt }
                ... on FollowingNotification { id type userId user { id name avatar { medium } } createdAt }
                ... on FollowRequestNotification { id type userId pending user { id name } createdAt }
                ... on ActivityLikeNotification { id type userId activityId user { id name } createdAt } } } }`, { page: 1 });
    assertDefined(d);
    assert.equal(d.Viewer.unreadNotificationCount, 2);
    const n = d.Page.notifications;
    assert.ok(n.length >= 2 && n.length <= 3);
    assert.equal(d.Page.pageInfo.total, n.length);
    const types = new Set(n.map(x => x.type));
    assert.ok(types.has('AIRING') && types.has('FOLLOWING'));
    for (const x of n) {
        // only the matching fragment's fields are there, nothing of the other kinds
        if (x.type === 'AIRING') assert.ok(x.media.id === x.animeId && x.episode >= 1 && !('userId' in x));
        else assert.ok(x.user.name && !('animeId' in x));
        assert.ok(x.createdAt <= nowSec());
    }
    // reading them marks them read
    answer(`query { Page(perPage: 1) { notifications(resetNotificationCount: true) { __typename } } }`);
    assert.equal(answer(`{ Viewer { unreadNotificationCount } }`).Viewer.unreadNotificationCount, 0);
    resetDemo();
});

const ACTIVITY_FIELDS = `
    ... on TextActivity { id type text userId user { id name avatar { medium } } likes { id name avatar { medium } } likeCount isLiked createdAt replyCount }
    ... on ListActivity { id type status progress user { id name avatar { medium } }
        media { id title { userPreferred english romaji native } coverImage { large } type format episodes chapters isAdult mediaListEntry { status progress } }
        likes { id name avatar { medium } } likeCount isLiked createdAt replyCount }`;

test('activities: a mixed feed, text and list posts', () => {
    const d = answer(`query ($page: Int, $isFollowing: Boolean) { Page(page: $page, perPage: 25) {
        pageInfo { total currentPage lastPage hasNextPage }
        activities(sort: [ID_DESC], isFollowing: $isFollowing, type_in: [TEXT, ANIME_LIST, MANGA_LIST]) { ${ACTIVITY_FIELDS} } } }`, { page: 1, isFollowing: true });
    assertDefined(d);
    const acts = d.Page.activities;
    assert.ok(acts.length >= 3 && acts.length <= 5);
    assert.ok(acts.some(a => a.type === 'TEXT' && a.text) && acts.some(a => a.type === 'ANIME_LIST' && a.media.id));
    assert.ok(acts.every((a, i) => i === 0 || acts[i - 1].id > a.id), 'newest first');
    assert.ok(acts.every(a => a.createdAt <= nowSec() && a.user.name));
    for (const a of acts) assert.ok(a.type === 'TEXT' ? !('media' in a) : !('text' in a));
    const own = answer(`query ($userId: Int, $mediaId: Int, $since: Int) { Page(perPage: 50) { activities(userId: $userId, mediaId: $mediaId, type: ANIME_LIST, createdAt_greater: $since, sort: [ID_DESC]) {
        ... on ListActivity { id createdAt status progress replyCount } } } }`, { userId: VIEWER_ID, mediaId: 177709, since: 0 });
    assert.ok(own.Page.activities.length >= 1);
    const replies = answer(`query ($id: Int) { Activity(id: $id) { ... on TextActivity { id replies { id text createdAt likeCount isLiked user { id name avatar { medium } } } } ... on ListActivity { id replies { id } } } }`, { id: 8800004 });
    assert.equal(replies.Activity.replies.length, 1);
    assert.equal(answer(`query ($id: Int) { Activity(id: $id) { id } }`, { id: 12 }), null);
});

test('friends, followers, users, follow requests', () => {
    const page = (field, extra = '') => answer(`query ($userId: Int!, $page: Int) { Page(page: $page, perPage: 25) { pageInfo { total currentPage lastPage hasNextPage }
        ${field}(userId: $userId${extra}) { id name avatar { medium } bannerImage statistics { anime { count minutesWatched episodesWatched meanScore } } } } }`, { userId: VIEWER_ID, page: 1 });
    const following = page('following', ', sort: [USERNAME]');
    assertDefined(following);
    assert.equal(following.Page.pageInfo.total, 3);
    assert.deepEqual(following.Page.following.map(u => u.name), following.Page.following.map(u => u.name).sort());
    assert.ok(following.Page.following.every(u => u.id !== VIEWER_ID && u.statistics.anime.count > 0));
    assert.equal(page('followers').Page.followers.length, 3);
    assert.equal(page('mutualFollowers').Page.mutualFollowers.length, 3);
    const req = answer(`query ($page: Int) { Page(page: $page, perPage: 25) { pageInfo { hasNextPage } followRequests { id name } sentFollowRequests { id name } } }`, { page: 1 });
    assert.deepEqual(req.Page.followRequests, []);
    const people = answer(`query ($search: String, $people: Boolean!) { people: Page(perPage: 10) @include(if: $people) { users(search: $search, sort: [SEARCH_MATCH]) { id name avatar { medium } } } }`, { search: 'cinder', people: true });
    assert.deepEqual(people.people.users.map(u => u.name), ['cinder_tea']);
    // a friend's profile and list; a stranger goes live
    const prof = answer(`query ($name: String) { User(name: $name) { id name isFollowing isFollower isFollowRequested privacy mediaListOptions { scoreFormat }
        favourites { anime(page: 1, perPage: 10) { nodes { id title { userPreferred } coverImage { large } } } manga(page: 1, perPage: 10) { nodes { id } } characters(page: 1, perPage: 10) { nodes { id name { full } image { medium } } } } } }`, { name: 'cinder_tea' });
    assertDefined(prof);
    assert.ok(prof.User.isFollowing && prof.User.isFollower && prof.User.favourites.anime.nodes.length >= 1);
    assert.deepEqual(prof.User.favourites.manga.nodes, []);
    assert.equal(answer(`query ($name: String) { User(name: $name) { id } }`, { name: 'someone_real' }), null);
    assert.equal(answer(`query { User(name: "DEMO") { id } }`).User.id, VIEWER_ID);
    const friendList = answer(LIST_QUERY, { userId: 424243, type: 'ANIME' });
    assert.ok(friendList.MediaListCollection.lists.length >= 2);
});

test('mediaList: the viewer, friends of a show, rewatch counts, who watches what', () => {
    const watching = answer(`query ($users: [Int], $page: Int) { Page(page: $page, perPage: 50) { pageInfo { hasNextPage }
        mediaList(userId_in: $users, type: ANIME, status_in: [CURRENT, REPEATING]) { userId mediaId progress } } }`, { users: [424243, 424244, 424245], page: 1 });
    assertDefined(watching);
    assert.ok(watching.Page.mediaList.length >= 4 && watching.Page.mediaList.every(e => [424243, 424244, 424245].includes(e.userId)));
    const friends = answer(`query ($mediaId: Int!) { Page(perPage: 25) { mediaList(mediaId: $mediaId, isFollowing: true, sort: [UPDATED_TIME_DESC]) {
        user { id name avatar { medium } } status score(format: POINT_100) progress updatedAt } } }`, { mediaId: 154587 });
    assert.ok(friends.Page.mediaList.length >= 2 && friends.Page.mediaList.every(e => e.user.name && e.score <= 100));
    assert.equal(answer(`query ($userId: Int, $mediaId: Int) { MediaList(userId: $userId, mediaId: $mediaId) { id status progress } }`, { userId: VIEWER_ID, mediaId: 5114 }).MediaList.status, 'COMPLETED');
    assert.equal(answer(`query ($userId: Int, $mediaId: Int) { MediaList(userId: $userId, mediaId: $mediaId) { id } }`, { userId: VIEWER_ID, mediaId: 2167 }).MediaList, null);
});

test('recommendations: the personal ones are not already on the list', () => {
    const d = answer(`query ($userId: Int) { Page(perPage: 25) { mediaList(userId: $userId, type: ANIME, status_in: [COMPLETED, CURRENT, REPEATING], sort: [SCORE_DESC, UPDATED_TIME_DESC]) {
        score(format: POINT_100) status media { id title { userPreferred english romaji native } genres
            recommendations(perPage: 6, sort: RATING_DESC) { nodes { rating mediaRecommendation { ...mediaCard tags { name rank isMediaSpoiler } } } } } } } }
        ${MEDIA_CARD}`, { userId: VIEWER_ID });
    assertDefined(d);
    const rows = d.Page.mediaList;
    assert.ok(rows.length >= 20 && rows[0].score >= rows[1].score);
    const cand = new Map();
    for (const e of rows) {
        assert.ok(e.media.recommendations.nodes.length <= 6);
        for (const n of e.media.recommendations.nodes) if (!n.mediaRecommendation.mediaListEntry) cand.set(n.mediaRecommendation.id, n);
    }
    assert.ok(cand.size >= 5, `enough fresh recommendations (${cand.size})`);
});

test('studio and genres', () => {
    const g = answer(`{ GenreCollection }`);
    assert.ok(g.GenreCollection.includes('Action') && g.GenreCollection.length >= 15);
    const studioId = answer(`{ Media(id: 5114) { studios { nodes { id } } } }`).Media.studios.nodes[0].id;
    const s = answer(`query ($id: Int, $page: Int) { Studio(id: $id) { id name isAnimationStudio media(page: $page, perPage: 30, sort: [POPULARITY_DESC]) { pageInfo { hasNextPage total } edges { isMainStudio node { id title { userPreferred } } } } } }`, { id: studioId, page: 1 });
    assertDefined(s);
    assert.ok(s.Studio.media.edges.length >= 1 && s.Studio.media.pageInfo.total === s.Studio.media.edges.length);
    assert.equal(answer(`query { Studio(id: 1) { id } }`), null);
    assert.equal(answer(`query { Staff(id: 95000) { id } }`), null);
});

test('never throws: unknown roots, writes, junk', () => {
    assert.deepEqual(answer(`mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }`, { id: 1 }), {});
    assert.deepEqual(answer(`query { Nope { id } Viewer { id } }`), { Nope: null, Viewer: { id: VIEWER_ID } });
    assert.deepEqual(answer('not graphql {{'), {});
    assert.deepEqual(answer(''), {});
    assert.deepEqual(answer(undefined), {});
    assert.deepEqual(answer(`query { Page { media(search: "zzqq") { id } } }`, null), null);
    const odd = answer(`query { Page(page: 0, perPage: 9999) { pageInfo { total perPage } mystery { id } media(sort: [WHATEVER], format: TV) { id } } }`);
    assertDefined(odd);
    assert.ok(odd.Page.pageInfo.perPage <= 50);
    assert.deepEqual(odd.Page.mystery, null);
    // other score formats convert from the stored /100
    const s = answer(`{ MediaList(userId: ${VIEWER_ID}, mediaId: 5114) { a: score(format: POINT_10) b: score(format: POINT_5) c: score(format: POINT_10_DECIMAL) d: score } }`).MediaList;
    assert.deepEqual(s, { a: 10, b: 5, c: 9.6, d: 96 });
});

test('fixtures only point at s4.anilist.co (or data: URIs)', () => {
    const w = buildWorld();
    const seen = new WeakSet();
    const urls = [];
    (function walk(v, key = '') {
        if (typeof v === 'string') {
            // siteUrl and the url of an external link are hrefs the visitor may follow, never loaded: only a cover, banner or avatar is
            if (key !== 'siteUrl' && key !== 'url' && /^(https?:|data:|\/\/)/i.test(v)) urls.push(v);
        } else if (v && typeof v === 'object' && !seen.has(v)) {
            seen.add(v);
            for (const [k, x] of Object.entries(v)) walk(x, k);
        }
    })(w);
    assert.ok(urls.length > 100);
    for (const u of urls) {
        if (u.startsWith('data:')) continue;
        assert.equal(new URL(u).host, 's4.anilist.co', u);
        assert.ok(u.startsWith('https://'), u);
    }
    assert.ok(FALLBACK_COVER.startsWith('data:image/svg+xml,'));
    assert.ok(w.media.every(m => m.coverImage.large && m.coverImage.extraLarge));
});

test('fixtures: sizes and sanity', () => {
    const w = buildWorld();
    assert.ok(w.media.length >= 35);
    assert.equal(new Set(w.media.map(m => m.id)).size, w.media.length);
    assert.ok(w.media.every(m => m.title.romaji && m.format && m.genres.length && m.averageScore <= 100 && m.popularity > 0));
    assert.ok(w.entries.every(e => e.score >= 0 && e.score <= 100));
    assert.equal(w.entries.filter(e => e.status === 'PLANNING').length >= 12, true);
    assert.equal(w.viewer.name, 'demo');
    assert.equal(w.viewer.unreadNotificationCount, 2);
    assert.ok(w.friends.length >= 2 && w.friends.length <= 3);
    // the schedule a month ahead is never empty
    assert.ok(w.airing.length >= 7);
    for (const id of w.airing.map(m => m.id)) assert.ok(airingSlots(id, 12, nowSec(), nowSec() + 28 * 86400).length >= 3);
});
