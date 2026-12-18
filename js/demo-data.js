// @ts-check
// Fixtures for demo mode: a made-up AniList account ("demo", id 424242) with a list, friends, a feed and
// notifications, plus ~48 real anime (real AniList ids, titles, genres, tags, covers). Everything personal is
// invented: the friends are not real accounts. What airs "now" is a synthetic weekly schedule built at
// runtime from the current time (see airingSlots), so the Calendar always has a week of entries.
// Pure data and small builders; the GraphQL side lives in demo-gql.js.

import { EXTRA } from './demo-extra.js';

export const VIEWER_ID = 424242;
export const VIEWER_NAME = 'demo';

const CDN = 'https://s4.anilist.co/file/anilistcdn/';
// FALLBACK: only used for a show without a known cover file, so nothing 404s
export const FALLBACK_COVER = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="230" height="326"><rect width="230" height="326" fill="#2b2d3a"/>'
    + '<text x="115" y="170" font-family="sans-serif" font-size="20" fill="#8a8fa8" text-anchor="middle">AniRoll</text></svg>');
const AVATAR = { large: CDN + 'user/avatar/large/default.png', medium: CDN + 'user/avatar/medium/default.png' };

const DAY = 86400;
const WEEK = 7 * DAY;
const MON0 = 4 * DAY; // Monday 1970-01-05 00:00 UTC: week 0 of the airing grid

export const GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Ecchi', 'Fantasy', 'Horror', 'Mahou Shoujo', 'Mecha',
    'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller'];

// id, romaji, english, format, episodes, minutes, first aired y-m-d, score, popularity, genres, tags (name:rank), studio, cover file
/** @type {any[][]} */
const ROWS = [
    [171018, "Dandadan", "DAN DA DAN", "TV", 12, 24, "2024-10-4", 83, 393236, "Action,Comedy,Drama,Romance,Sci-Fi,Supernatural", "Urban Fantasy:97,Youkai:96,Ghost:96,Aliens:94,Super Power:92,Primarily Teen Cast:88", "Science SARU", "bx171018-60q1B6GK2Ghb.jpg"],
    [151807, "Ore dake Level Up na Ken", "Solo Leveling", "TV", 12, 24, "2024-1-7", 80, 455710, "Action,Adventure,Fantasy", "Dungeon:96,Male Protagonist:93,Urban Fantasy:92,Super Power:90,Magic:89,Necromancy:85", "A-1 Pictures", "bx151807-it355ZgzquUd.png"],
    [153288, "Kaijuu 8-gou", "Kaiju No. 8", "TV", 12, 24, "2024-4-13", 81, 288269, "Action,Sci-Fi", "Kaiju:97,Monster Boy:95,Shapeshifting:88,Male Protagonist:86,Super Power:84,Henshin:80", "Production I.G", "bx153288-25FBfFJzEQ5O.jpg"],
    [177709, "SAKAMOTO DAYS", "SAKAMOTO DAYS", "ONA", 11, 24, "2025-1-11", 76, 225374, "Action,Comedy", "Assassins:96,Urban:95,Found Family:94,Konbini:87,Crime:86,Primarily Adult Cast:85", "TMS Entertainment", "bx177709-e5Qx6RlsBgD5.png"],
    [166794, "Yubisaki to Renren", "A Sign of Affection", "TV", 12, 24, "2024-1-6", 81, 142840, "Romance,Slice of Life", "Disability:97,Shoujo:96,Female Protagonist:91,Language Barrier:90,Heterosexual:84,College:76", "Ajiado", "bx166794-1MAXFMgND6qS.jpg"],
    [153152, "Boku no Kokoro no Yabai Yatsu", "The Dangers in My Heart", "TV", 12, 23, "2023-4-2", 81, 164237, "Comedy,Romance,Slice of Life", "Coming of Age:94,Heterosexual:91,Primarily Teen Cast:91,School:87,Male Protagonist:85,Female Protagonist:79", "Shin-Ei Animation", "bx153152-Xnwmx7wuoIWV.jpg"],
    [137822, "Blue Lock", "BLUE LOCK", "TV", 24, 25, "2022-10-9", 79, 330747, "Action,Drama,Sports", "Football:98,Male Protagonist:92,Shounen:92,Athletics:92,Primarily Male Cast:90,Battle Royale:90", "8-bit", "bx137822-U8naszP96vzC.png"],
    [5114, "Hagane no Renkinjutsushi: FULLMETAL ALCHEMIST", "Fullmetal Alchemist: Brotherhood", "TV", 64, 25, "2009-4-5", 90, 737485, "Action,Adventure,Drama,Fantasy", "Alchemy:97,Conspiracy:94,Military:92,War:90,Tragedy:89,Shounen:88", "bones", "bx5114-nSWCgQlmOMtj.jpg"],
    [9253, "Steins;Gate", "Steins;Gate", "TV", 24, 24, "2011-4-6", 89, 601724, "Drama,Psychological,Sci-Fi,Thriller", "Time Manipulation:98,Alternate Universe:94,Time Loop:94,Conspiracy:89,Tragedy:88,Memory Manipulation:85", "WHITE FOX", "bx9253-tIUXF2gfU8Sg.jpg"],
    [11061, "HUNTER×HUNTER (2011)", "Hunter x Hunter (2011)", "TV", 148, 24, "2011-10-2", 89, 850116, "Action,Adventure,Fantasy", "Shounen:95,Super Power:91,Male Protagonist:88,Tragedy:82,Travel:82,Philosophy:80", "MADHOUSE", "bx11061-y5gsT1hoHuHw.png"],
    [154587, "Sousou no Frieren", "Frieren: Beyond Journey’s End", "TV", 28, 24, "2023-9-29", 91, 491032, "Adventure,Drama,Fantasy", "Travel:96,Magic:95,Elf:91,Female Protagonist:85,Philosophy:84,Time Skip:82", "MADHOUSE", "bx154587-qQTzQnEJJ3oB.jpg"],
    [101348, "VINLAND SAGA", "Vinland Saga", "TV", 24, 24, "2019-7-8", 87, 553951, "Action,Adventure,Drama", "Vikings:98,Foreign:93,Revenge:93,War:91,Male Protagonist:91,Historical:91", "WIT STUDIO", "bx101348-2fhDFPCuMNiz.jpg"],
    [21507, "Mob Psycho 100", "Mob Psycho 100", "TV", 12, 24, "2016-7-12", 84, 633465, "Action,Comedy,Drama,Psychological,Slice of Life,Supernatural", "Super Power:94,Coming of Age:87,Urban Fantasy:85,Philosophy:82,Ghost:81,Primarily Teen Cast:76", "bones", "bx21507-6YUSbh2m0N1p.jpg"],
    [16498, "Shingeki no Kyojin", "Attack on Titan", "TV", 25, 24, "2013-4-7", 85, 1067593, "Action,Drama,Fantasy,Mystery", "Kaiju:93,Revenge:93,Tragedy:89,Military:88,Henshin:88,Male Protagonist:86", "WIT STUDIO", "bx16498-buvcRTBx4NSm.jpg"],
    [130003, "Bocchi the Rock!", "BOCCHI THE ROCK!", "TV", 12, 24, "2022-10-9", 87, 270343, "Comedy,Music,Slice of Life", "Band:98,Female Protagonist:94,Primarily Female Cast:93,Primarily Teen Cast:91,Rock Music:90,Cute Girls Doing Cute Things:86", "CloverWorks", "bx130003-HTDmeL4RGeJ4.png"],
    [113415, "Jujutsu Kaisen", "JUJUTSU KAISEN", "TV", 24, 24, "2020-10-3", 84, 985855, "Action,Drama,Supernatural", "Urban Fantasy:93,Shounen:92,Curses:90,Super Power:88,Youkai:87,Exorcism:85", "MAPPA", "bx113415-LHBAeoZDIsnF.jpg"],
    [127230, "Chainsaw Man", "Chainsaw Man", "TV", 12, 25, "2022-10-12", 83, 643966, "Action,Drama,Horror,Supernatural", "Demons:96,Monster Boy:96,Urban Fantasy:93,Male Protagonist:89,Gore:88,Tragedy:87", "MAPPA", "bx127230-DdP4vAdssLoz.png"],
    [21087, "One Punch Man", "One-Punch Man", "TV", 12, 24, "2015-10-5", 82, 774572, "Action,Comedy,Sci-Fi,Supernatural", "Superhero:98,Super Power:97,Parody:91,Male Protagonist:84,Satire:83,Urban Fantasy:78", "MADHOUSE", "bx21087-B5DHjqZ3kW4b.jpg"],
    [101922, "Kimetsu no Yaiba", "Demon Slayer: Kimetsu no Yaiba", "TV", 26, 24, "2019-4-6", 82, 1005869, "Action,Adventure,Drama,Fantasy,Supernatural", "Demons:96,Shounen:92,Vampire:92,Swordplay:88,Male Protagonist:82,Tragedy:78", "ufotable", "bx101922-WBsBl0ClmgYL.jpg"],
    [4181, "CLANNAD: After Story", "Clannad: After Story", "TV", 24, 24, "2008-10-3", 88, 225863, "Drama,Romance,Slice of Life,Supernatural", "Family Life:98,Coming of Age:95,Parenthood:93,Tragedy:93,Urban Fantasy:85,Marriage:82", "Kyoto Animation", "bx4181-zUKE7BZC62OF.png"],
    [20607, "Ping Pong THE ANIMATION", "Ping Pong the Animation", "TV", 11, 23, "2014-4-11", 86, 126165, "Drama,Psychological,Sports", "Coming of Age:94,Table Tennis:91,Primarily Male Cast:88,Male Protagonist:86,Seinen:86,Philosophy:85", "Tatsunoko Production", "bx20607-fIOxVISIl0HY.jpg"],
    [7785, "Yojouhan Shinwa Taikei", "The Tatami Galaxy", "TV", 11, 23, "2010-4-23", 85, 150025, "Comedy,Mystery,Psychological,Romance", "Coming of Age:93,College:92,Time Loop:91,Surreal Comedy:91,Philosophy:89,Male Protagonist:84", "MADHOUSE", "bx7785-aTjIhsYva8cJ.jpg"],
    [457, "Mushishi", "MUSHI-SHI", "TV", 26, 25, "2005-10-23", 85, 196279, "Adventure,Fantasy,Mystery,Psychological,Slice of Life,Supernatural", "Environmental:98,Iyashikei:96,Youkai:94,Mythology:91,Episodic:89,Philosophy:88", "Artland", "bx457-l6cTtNgI9Bi6.png"],
    [98444, "Yuru Camp△", "Laid-Back Camp", "TV", 12, 24, "2018-1-4", 81, 167672, "Comedy,Slice of Life", "Outdoor Activities:98,Camping:96,Iyashikei:95,Cute Girls Doing Cute Things:92,Primarily Female Cast:87,Female Protagonist:86", "C-Station", "bx98444-Vzysp1EsrzgD.jpg"],
    [2001, "Tengen Toppa Gurren Lagann", "Gurren Lagann", "TV", 27, 24, "2007-4-1", 85, 384821, "Action,Comedy,Drama,Mecha,Romance,Sci-Fi", "Super Robot:95,Coming of Age:93,Found Family:88,Male Protagonist:87,Post-Apocalyptic:85,Dystopian:84", "GAINAX", "bx2001-XwRnjzGeFWRQ.png"],
    [99088, "PLUTO", "PLUTO", "ONA", 8, 60, "2023-10-26", 84, 106957, "Action,Drama,Mecha,Mystery,Psychological,Sci-Fi,Thriller", "Robots:99,Artificial Intelligence:97,Revenge:95,Detective:94,Seinen:92,Police:88", "Studio M2", "bx99088-LTJskMD1wbbQ.png"],
    [128547, "Odd Taxi", "ODDTAXI", "TV", 13, 24, "2021-4-6", 85, 152440, "Drama,Mystery,Psychological,Thriller", "Crime:96,Anthropomorphism:94,Urban:91,Animals:89,Ensemble Cast:88,Primarily Adult Cast:86", "OLM", "bx128547-nNekWTKqmvEi.jpg"],
    [124080, "Horimiya", "Horimiya", "TV", 13, 24, "2021-1-10", 81, 549656, "Comedy,Romance,Slice of Life", "School:92,Female Protagonist:85,Family Life:84,Male Protagonist:84,Heterosexual:84,Ensemble Cast:81", "CloverWorks", "bx124080-3i22mRVPBS0T.jpg"],
    [105228, "Dorohedoro", "Dorohedoro", "TV", 12, 24, "2020-1-13", 79, 193025, "Action,Adventure,Comedy,Fantasy,Horror,Mystery", "Dystopian:96,Monster Boy:93,Anthropomorphism:90,Magic:89,Amnesia:88,CGI:88", "MAPPA", "bx105228-I4xr84QS9Pvk.jpg"],
    [132126, "Sonny Boy", "Sonny Boy", "TV", 12, 25, "2021-7-16", 78, 137911, "Drama,Mystery,Psychological,Sci-Fi,Supernatural", "Alternate Universe:98,Philosophy:95,Denpa:90,Coming of Age:85,Super Power:83,Survival:82", "MADHOUSE", "bx132126-4ugVjXMQLAps.png"],
    [339, "serial experiments lain", "Serial Experiments Lain", "TV", 13, 23, "1998-7-6", 80, 256637, "Drama,Mystery,Psychological,Sci-Fi,Supernatural", "Denpa:97,Virtual World:94,Philosophy:94,Dissociative Identities:90,Augmented Reality:89,Female Protagonist:85", "Triangle Staff", "bx339-xF2wp1NQuQ4r.png"],
    [2246, "Mononoke", "Mononoke", "TV", 12, 22, "2007-7-13", 82, 94122, "Fantasy,Horror,Mystery,Psychological,Supernatural", "Youkai:96,Demons:90,Ghost:85,Historical:83,Detective:83,Exorcism:80", "Toei Animation", "bx2246-WHkSkgyuxfgD.jpg"],
    [20722, "Barakamon", "Barakamon", "TV", 12, 22, "2014-7-6", 82, 154459, "Slice of Life", "Rural:92,Calligraphy:91,Found Family:91,Iyashikei:89,Episodic:85,Rehabilitation:78", "Kinema Citrus", "bx20722-2KAeq72E95dr.png"],
    [17549, "Non Non Biyori", "Non Non Biyori", "TV", 12, 24, "2013-10-8", 78, 121236, "Slice of Life", "Cute Girls Doing Cute Things:96,Iyashikei:95,Rural:95,Female Protagonist:92,Primarily Female Cast:89,Primarily Child Cast:84", "SILVER LINK.", "bx17549-ROdV36u4nWkU.png"],
    [143653, "Kimi wa Houkago Insomnia", "Insomniacs After School", "TV", 13, 24, "2023-4-11", 80, 111672, "Romance,Slice of Life", "Coming of Age:92,Iyashikei:89,Primarily Teen Cast:86,Heterosexual:85,Photography:85,Seinen:84", "LIDENFILMS", "bx143653-uq3motvR9kb4.png"],
    [98202, "Tsuki ga Kirei", "Tsukigakirei", "TV", 12, 25, "2017-4-7", 78, 160449, "Drama,Romance,Slice of Life", "Coming of Age:92,School:87,Heterosexual:87,Female Protagonist:84,Male Protagonist:84,Writing:76", "feel.", "bx98202-H6RtsIMZPALF.png"],
    [13601, "PSYCHO-PASS", "PSYCHO-PASS", "TV", 22, 23, "2012-10-12", 81, 359627, "Action,Psychological,Sci-Fi,Thriller", "Detective:96,Police:95,Dystopian:93,Crime:93,Cyberpunk:92,Philosophy:85", "Production I.G", "bx13601-i42VFuHpqEOJ.jpg"],
    [820, "Ginga Eiyuu Densetsu", "Legend of the Galactic Heroes", "OVA", 110, 26, "1988-1-8", 88, 86167, "Drama,Sci-Fi", "Space Opera:98,Politics:98,War:98,Military:96,Space:90,Ensemble Cast:90", "Kitty Film", "bx820-x5dNLNFeKb8B.png"],
    [132405, "Sono Bisque Doll wa Koi wo Suru", "My Dress-Up Darling", "TV", 12, 24, "2022-1-9", 80, 437243, "Comedy,Ecchi,Romance,Slice of Life", "Cosplay:98,Otaku Culture:91,Fashion:90,Male Protagonist:89,Heterosexual:87,Primarily Teen Cast:86", "CloverWorks", "bx132405-qP7FQYGmNI3d.jpg"],
    [97940, "Black Clover", "Black Clover", "TV", 170, 24, "2017-10-3", 79, 595836, "Action,Adventure,Comedy,Fantasy", "Magic:97,Shounen:95,Found Family:91,Male Protagonist:86,Super Power:84,Ensemble Cast:83", "Studio Pierrot", "bx97940-fyh8o7gNbha0.png"],
    [21355, "Re:Zero kara Hajimeru Isekai Seikatsu", "Re:ZERO -Starting Life in Another World-", "TV", 25, 25, "2016-4-4", 81, 631470, "Action,Adventure,Drama,Fantasy,Psychological,Romance,Thriller", "Time Loop:95,Time Manipulation:94,Seinen:90,Tragedy:88,Male Protagonist:85,Alternate Universe:85", "WHITE FOX", "bx21355-wRVUrGxpvIQQ.jpg"],
    [108465, "Mushoku Tensei: Isekai Ittara Honki Dasu", "Mushoku Tensei: Jobless Reincarnation", "TV", 11, 24, "2021-1-11", 82, 466703, "Adventure,Drama,Ecchi,Fantasy", "Isekai:97,Reincarnation:92,Male Protagonist:88,Magic:88,Rehabilitation:83,Coming of Age:82", "Studio Bind", "bx108465-1ANspF1EWyFx.jpg"],
    [2167, "CLANNAD", "Clannad", "TV", 23, 24, "2007-10-5", 77, 303727, "Comedy,Drama,Romance,Slice of Life,Supernatural", "Coming of Age:94,Ensemble Cast:93,School:93,Family Life:84,Male Protagonist:82,Primarily Teen Cast:81", "Kyoto Animation", "bx2167-pSDBcyc0vjej.jpg"],
    [18679, "Kill la Kill", "Kill la Kill", "TV", 24, 24, "2013-10-4", 79, 418494, "Action,Comedy,Ecchi", "Henshin:94,Female Protagonist:93,Revenge:87,Nudity:85,Surreal Comedy:84,Class Struggle:83", "TRIGGER", "b18679-lbkq7iYESoFW.png"],
    [21459, "Boku no Hero Academia", "My Hero Academia", "TV", 13, 24, "2016-4-3", 77, 883078, "Action,Adventure,Comedy", "Super Power:98,Superhero:97,Shounen:90,Primarily Teen Cast:87,Male Protagonist:86,Crime:84", "bones", "bx21459-nYh85uj2Fuwr.jpg"],
    [101280, "Tensei Shitara Slime Datta Ken", "That Time I Got Reincarnated as a Slime", "TV", 24, 24, "2018-10-2", 80, 470243, "Action,Adventure,Comedy,Fantasy", "Isekai:98,Reincarnation:91,Magic:88,Found Family:87,Kingdom Management:86,Super Power:82", "8-bit", "bx101280-tDxCVJm714nt.jpg"],
    [99263, "Tate no Yuusha no Nariagari", "The Rising of the Shield Hero", "TV", 25, 24, "2019-1-9", 76, 466146, "Action,Adventure,Fantasy", "Isekai:97,Male Protagonist:91,Conspiracy:90,Travel:88,Medieval:84,Revenge:82", "Kinema Citrus", "bx99263-LcazQwdlWzMy.jpg"],
    [141911, "Skip to Loafer", "Skip and Loafer", "TV", 12, 24, "2023-4-4", 81, 135123, "Comedy,Romance,Slice of Life", "School:96,Female Protagonist:94,Primarily Teen Cast:93,Coming of Age:91,Urban:83,Heterosexual:83", "P.A.WORKS", "bx141911-o6Jwav7hRPPM.jpg"],
];

// Shows that "air now": id -> [weekday (0 = Monday), hour UTC, minute, phase]. Episodes cycle through 1..N on a
// weekly grid, so there is always a next episode and the numbers keep moving.
const AIRING = {
    153152: [0, 16, 0, 7], 166794: [1, 17, 30, 5], 137822: [2, 12, 0, 9], 171018: [3, 15, 0, 3],
    153288: [4, 16, 0, 4], 151807: [5, 15, 30, 6], 177709: [6, 14, 0, 2],
};

// The demo list: [mediaId, score /100, repeat]
const COMPLETED = [[5114, 96, 1], [9253, 92], [11061, 91], [154587, 95], [101348, 93], [4181, 94], [130003, 92], [20607, 90],
    [7785, 89], [21507, 88], [457, 88], [2001, 87], [98444, 86], [16498, 85], [127230, 83], [21087, 81], [113415, 80], [101922, 76]];
const CURRENT = [[171018, 0], [151807, 1], [153288, 0], [177709, 0], [166794, 2], [137822, 0]]; // [id, episodes behind]
const PLANNING = [99088, 128547, 124080, 105228, 132126, 339, 2246, 20722, 17549, 143653, 98202, 13601, 820, 132405];
const PAUSED = [[97940, 62]]; // [id, progress]
const NOTES = { 154587: 'Quiet, patient, and somehow hits hardest at the small moments.', 5114: 'Rewatched with a friend.' };

// Invented friends: id, name, about, then their list as [mediaId, status, score, episodes behind]
/** @type {{ id: number, name: string, about: string, list: any[][] }[]} */
const FRIENDS = [
    { id: 424243, name: 'cinder_tea', about: 'Seasonal anime, strong tea. (demo account)', list: [[171018, 'CURRENT', 0, 0], [151807, 'CURRENT', 0, 1],
        [5114, 'COMPLETED', 90], [9253, 'COMPLETED', 95], [154587, 'COMPLETED', 92], [130003, 'COMPLETED', 88]] },
    { id: 424244, name: 'paperlantern', about: 'Slice of life and a long backlog. (demo account)', list: [[153288, 'CURRENT', 0, 0], [177709, 'CURRENT', 0, 0],
        [101348, 'COMPLETED', 85], [21507, 'COMPLETED', 90], [113415, 'COMPLETED', 78], [128547, 'PLANNING', 0]] },
    { id: 424245, name: 'quietharbor', about: 'Mostly older shows and the odd sports anime. (demo account)', list: [[166794, 'CURRENT', 0, 1], [137822, 'CURRENT', 0, 0],
        [154587, 'COMPLETED', 97], [20607, 'COMPLETED', 91], [7785, 'COMPLETED', 87], [457, 'COMPLETED', 90]] },
];

/** @param {string} s */
export function hash(s) {
    let h = 0;
    for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0;
    return Math.abs(h);
}

const seasonOf = (month) => month <= 3 ? 'WINTER' : month <= 6 ? 'SPRING' : month <= 9 ? 'SUMMER' : 'FALL';
const fuzzy = (sec) => { const d = new Date(sec * 1000); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }; };
const NO_DATE = { year: null, month: null, day: null };
const dateSec = (y, m, d) => Math.floor(Date.UTC(y, m - 1, d) / 1000);

/** Airing time of grid week k for a show */
function slotTime(slot, k) { return MON0 + k * WEEK + slot[0] * DAY + slot[1] * 3600 + slot[2] * 60; }
/** Episode that airs in grid week k */
function slotEpisode(slot, episodes, k) { return ((((k + slot[3]) % episodes) + episodes) % episodes) + 1; }

/**
 * Every airing of one show between two timestamps (seconds)
 * @param {number} id @param {number} episodes @param {number} fromSec @param {number} toSec
 * @returns {{ airingAt: number, episode: number }[]}
 */
export function airingSlots(id, episodes, fromSec, toSec) {
    const slot = AIRING[id];
    if (!slot || !episodes) return [];
    const out = [];
    for (let k = Math.floor((fromSec - MON0) / WEEK) - 1; slotTime(slot, k) <= toSec; k++) {
        const at = slotTime(slot, k);
        if (at > fromSec) out.push({ airingAt: at, episode: slotEpisode(slot, episodes, k) });
    }
    return out;
}

/** The airing grid, for demo-gql: ids of every airing show */
export const AIRING_IDS = Object.keys(AIRING).map(Number);

function tagList(str) {
    return (str ? str.split(',') : []).map(t => {
        const [name, rank] = t.split(':');
        return { id: 1000 + (hash(name) % 9000), name, rank: Number(rank), isMediaSpoiler: false, isGeneralSpoiler: false, isAdult: false, category: null };
    });
}

function buildMedia(now) {
    const studios = new Map();
    const media = ROWS.map(([id, romaji, english, format, episodes, duration, first, score, popularity, genres, tags, studio, file]) => {
        const [y, m, d] = first.split('-').map(Number);
        const airing = AIRING[id];
        let start = dateSec(y, m, d);
        let next = null;
        let status = 'FINISHED';
        if (airing) {
            status = 'RELEASING';
            const slots = airingSlots(id, episodes, now, now + 2 * WEEK);
            const at = slots[0];
            // Episode 1 of the current run aired (episode - 1) weeks before the next one
            start = at.airingAt - (at.episode - 1) * WEEK;
            next = { airingAt: at.airingAt, episode: at.episode, timeUntilAiring: at.airingAt - now };
        }
        const sd = fuzzy(start);
        const end = airing ? NO_DATE : fuzzy(start + Math.max(0, (format === 'TV' ? episodes - 1 : 0)) * WEEK);
        if (!studios.has(studio)) studios.set(studio, { id: 100 + studios.size * 7, name: studio, isAnimationStudio: true, siteUrl: null });
        const st = studios.get(studio);
        const cover = file ? CDN + 'media/anime/cover/' : null;
        const genreList = genres.split(',');
        return {
            __typename: 'Media', id, idMal: null, type: 'ANIME',
            title: { romaji, english, native: null, userPreferred: romaji },
            // coverImage.color is left out on purpose: the real value is not known for every cover
            coverImage: cover
                ? { medium: `${cover}medium/${file}`, large: `${cover}large/${file}`, extraLarge: `${cover}large/${file}`, color: null }
                : { medium: FALLBACK_COVER, large: FALLBACK_COVER, extraLarge: FALLBACK_COVER, color: null },
            bannerImage: null, format, status, episodes, chapters: null, volumes: null, duration,
            meanScore: score, averageScore: score, weightedScore: score, popularity, favourites: Math.round(popularity / 18), trending: Math.round(popularity / 4000),
            genres: genreList, synonyms: [], season: seasonOf(sd.month), seasonYear: sd.year, startDate: sd, endDate: end,
            nextAiringEpisode: next, source: null, countryOfOrigin: 'JP', isAdult: false, isLicensed: true, hashtag: null,
            description: `${english || romaji} (${sd.year}): ${genreList.slice(0, 3).join(', ').toLowerCase()}. ${format === 'TV' ? `${episodes} episodes` : format} of about ${duration} minutes.`,
            trailer: null, siteUrl: `https://anilist.co/anime/${id}`, mediaListEntry: null,
            tags: tagList(tags),
            studios: { nodes: [st], edges: [{ isMain: true, node: st }] },
            externalLinks: [], streamingEpisodes: [], rankings: [], reviews: { nodes: [] },
            characters: { pageInfo: { total: 0, hasNextPage: false }, edges: [], nodes: [] },
            relations: { edges: [] },
            recommendations: { pageInfo: { total: 0 }, nodes: [], edges: [] },
            stats: {
                scoreDistribution: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map(s => ({ score: s, amount: Math.round(popularity / 40 * Math.exp(-(((s - score) / 18) ** 2))) })),
                statusDistribution: ['CURRENT', 'PLANNING', 'COMPLETED', 'DROPPED', 'PAUSED'].map((s, i) => ({ status: s, amount: Math.round(popularity * [0.2, 0.9, 1.1, 0.12, 0.08][i]) })),
            },
        };
    });
    // What the show pages show beyond the table above (banner, cast, tags, studios, links, numbers)
    const register = (node) => {
        if (!studios.has(node.name)) studios.set(node.name, { id: node.id, name: node.name, isAnimationStudio: !!node.isAnimationStudio, siteUrl: null });
        return studios.get(node.name);
    };
    for (const m of media) {
        const x = EXTRA[m.id];
        if (!x) continue;
        if (x.banner) m.bannerImage = x.banner;
        if (x.description) m.description = x.description;
        if (x.trailer) m.trailer = x.trailer;
        if (x.tags?.length) m.tags = x.tags.map(t => ({ ...t, isGeneralSpoiler: false, isAdult: false, category: null }));
        if (x.studios?.length) {
            const edges = [...x.studios].sort((a, b) => (b.isMain && b.node.isAnimationStudio) - (a.isMain && a.node.isAnimationStudio))
                .map(e => ({ isMain: e.isMain, node: register(e.node) }));
            // Some shows have no studio flagged as the main one: the first animation studio then is
            if (!edges.some(e => e.isMain)) edges[0] = { ...edges[0], isMain: true };
            m.studios = { nodes: edges.map(e => e.node), edges };
        }
        if (x.characters?.length) {
            const edges = x.characters.map(e => ({ role: e.role, node: { __typename: 'Character', ...e.node }, voiceActors: e.voiceActors }));
            m.characters = { pageInfo: { total: edges.length, hasNextPage: false }, edges, nodes: edges.map(e => e.node) };
        }
        if (x.links?.length) m.externalLinks = x.links.map(l => ({ ...l, icon: null }));
        if (x.stats) m.stats = x.stats;
    }
    return { media, studios: [...studios.values()] };
}

// Related shows: [from, to, type of to for from, type of from for to]
/** @type {[number, number, string, string][]} */
const RELATIONS = [[2167, 4181, 'SEQUEL', 'PREQUEL']];

function addRelationsAndRecs(media, onList) {
    const byId = new Map(media.map(m => [m.id, m]));
    const sum = (m) => ({ id: m.id, title: m.title, coverImage: m.coverImage, format: m.format, type: m.type, status: m.status, meanScore: m.meanScore, mediaListEntry: m.mediaListEntry });
    // A related show that is one of the fixtures is that very object (so it carries the list entry); any other
    // one is the slim copy read from AniList
    const known = (n) => byId.get(n.id) || { __typename: 'Media', ...n, mediaListEntry: null };
    for (const [a, b, ab, ba] of RELATIONS) {
        if (!EXTRA[a]?.relations?.length) byId.get(a)?.relations.edges.push({ id: a * 10 + 1, relationType: ab, node: byId.get(b) });
        if (!EXTRA[b]?.relations?.length) byId.get(b)?.relations.edges.push({ id: b * 10 + 1, relationType: ba, node: byId.get(a) });
    }
    for (const m of media) {
        const x = EXTRA[m.id];
        if (x?.relations?.length) m.relations = { edges: x.relations.map((e, i) => ({ id: m.id * 10 + i, relationType: e.relationType, node: known(e.node) })) };
    }
    for (const m of media) {
        const real = (EXTRA[m.id]?.recommendations || []).map((r, i) => ({ id: m.id * 100000 + i, rating: r.rating, mediaRecommendation: known(r.mediaRecommendation), media: sum(m) }));
        if (real.length >= 3) {
            m.recommendations = { pageInfo: { total: real.length, hasNextPage: false }, nodes: real, edges: real.map(node => ({ node })) };
            continue;
        }
        const scored = media.filter(o => o.id !== m.id).map(o => {
            const shared = o.genres.filter(g => m.genres.includes(g)).length * 3
                + o.tags.filter(t => m.tags.some(x => x.name === t.name)).length * 2
                + (onList.has(o.id) ? 0 : 5) + (hash(`${m.id}:${o.id}`) % 4);
            return { o, shared };
        }).sort((x, y) => y.shared - x.shared || x.o.id - y.o.id).slice(0, 8);
        const nodes = scored.map(({ o, shared }) => ({ id: m.id * 100000 + o.id % 100000, rating: 8 + shared * 3 + (hash(`${o.id}`) % 7), mediaRecommendation: o, media: sum(m) }));
        m.recommendations = { pageInfo: { total: nodes.length, hasNextPage: false }, nodes, edges: nodes.map(node => ({ node })) };
    }
}

/**
 * Library statistics as AniList reports them, from a list of entries ({ status, score, progress, media })
 * @param {any[]} entries
 */
export function computeStats(entries) {
    const mean = (xs) => { const s = xs.filter(x => x > 0); return s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length * 10) / 10 : 0; };
    const minutes = (e) => (e.progress || 0) * (e.media.duration || 24);
    /** @returns {any[]} */
    const group = (keyOf, make = (k, es) => ({})) => {
        /** @type {Map<any, any[]>} */
        const m = new Map();
        for (const e of entries) for (const k of [].concat(keyOf(e) ?? [])) m.set(k, [...(m.get(k) || []), e]);
        return [...m].map(([k, es]) => ({ ...make(k, es), count: es.length, meanScore: mean(es.map(e => e.score)), minutesWatched: es.reduce((s, e) => s + minutes(e), 0) }));
    };
    const byCount = (a, b) => b.count - a.count;
    return {
        count: entries.length,
        minutesWatched: entries.reduce((s, e) => s + minutes(e), 0),
        episodesWatched: entries.reduce((s, e) => s + (e.progress || 0), 0),
        meanScore: mean(entries.map(e => e.score)),
        standardDeviation: 0,
        genres: group(e => e.media.genres, (genre) => ({ genre })).sort(byCount),
        tags: group(e => e.media.tags.filter(t => t.rank >= 60).map(t => t.name), (name) => ({ tag: { name } })).sort(byCount),
        scores: group(e => e.score > 0 ? Math.max(10, Math.floor(e.score / 10) * 10) : [], (score) => ({ score })).sort((a, b) => a.score - b.score),
        formats: group(e => e.media.format, (format) => ({ format })).sort(byCount),
        statuses: group(e => e.status, (status) => ({ status })).sort(byCount),
        releaseYears: group(e => e.media.startDate.year, (releaseYear) => ({ releaseYear })).sort(byCount),
        startYears: group(e => e.startedAt?.year || [], (startYear) => ({ startYear })).sort(byCount),
        studios: group(e => e.media.studios.nodes[0]?.name, (name, es) => ({ studio: es[0].media.studios.nodes[0] })).sort(byCount),
    };
}

const EMPTY_MANGA = { count: 0, chaptersRead: 0, volumesRead: 0, meanScore: 0, genres: [], scores: [], formats: [], statuses: [] };

function makeUser(id, name, about, entries, extra = {}) {
    return {
        __typename: 'User', id, name, about, avatar: AVATAR, bannerImage: null, siteUrl: `https://anilist.co/user/${name}`,
        isFollowing: false, isFollower: false, isFollowRequested: false, privacy: null,
        statistics: { anime: computeStats(entries), manga: EMPTY_MANGA },
        options: { titleLanguage: 'ROMAJI', displayAdultContent: false, includeAdultContentInSearch: false, includeAdultContentInQuickSearch: false, displayAdultActivities: false, profileColor: 'blue' },
        mediaListOptions: { scoreFormat: 'POINT_100', animeList: { customLists: [], sectionOrder: [] }, mangaList: { customLists: [], sectionOrder: [] } },
        favourites: { anime: { nodes: [] }, manga: { nodes: [] }, characters: { nodes: [] }, staff: { nodes: [] }, studios: { nodes: [] } },
        unreadNotificationCount: null,
        ...extra,
    };
}

/**
 * The whole demo world as of `nowMs`: media, the viewer and their list, friends, feed, notifications.
 * Call again later for fresh airing times.
 * @param {number} [nowMs]
 */
export function buildWorld(nowMs = Date.now()) {
    const now = Math.floor(nowMs / 1000);
    const { media, studios } = buildMedia(now);
    const byId = new Map(media.map(m => [m.id, m]));
    const brief = (u) => ({ id: u.id, name: u.name, avatar: u.avatar });

    // Progress of a show that airs now: the episodes out so far, minus how far behind the viewer is
    const aired = (id) => (byId.get(id)?.nextAiringEpisode?.episode ?? 1) - 1;
    /** @param {number} userId @param {any} user @param {number} mediaId @param {string} status @param {number} score @param {number} progress @param {number} age seconds since last change @param {any} [more] */
    const entry = (userId, user, mediaId, status, score, progress, age, more = {}) => {
        const media = byId.get(mediaId);
        if (!media) throw new Error(`demo fixture: unknown media ${mediaId}`);
        const updatedAt = now - age;
        const started = status === 'PLANNING' ? NO_DATE : fuzzy(updatedAt - Math.max(1, Math.ceil(progress / 3)) * DAY);
        return {
            id: 9000000 + (userId - VIEWER_ID) * 1000000 + mediaId, userId, mediaId, status, score, progress, progressVolumes: 0, repeat: 0, notes: null,
            private: false, hiddenFromStatusLists: false, priority: 0, customLists: null, advancedScores: null,
            startedAt: started, completedAt: status === 'COMPLETED' ? fuzzy(updatedAt) : NO_DATE,
            updatedAt, createdAt: updatedAt - 12 * DAY, user, media, ...more,
        };
    };

    // Friends are created first (their user objects carry their entries for the stats)
    /** @type {any[]} */
    const friendEntries = [];
    const friends = FRIENDS.map((f, fi) => {
        const user = makeUser(f.id, f.name, f.about, [], { isFollowing: true, isFollower: true });
        f.list.forEach(([id, status, score, behind], i) => {
            const m = byId.get(id);
            const progress = status === 'COMPLETED' ? (m?.episodes || 1) : status === 'PLANNING' ? 0 : Math.max(0, aired(id) - (behind || 0));
            friendEntries.push(entry(f.id, brief(user), id, status, score, progress, (fi * 3 + i + 1) * 7000 + i * 86400 * (status === 'COMPLETED' ? 6 : 0)));
        });
        user.statistics.anime = computeStats(friendEntries.filter(e => e.userId === f.id));
        return user;
    });

    // The demo list
    const viewerBrief = { id: VIEWER_ID, name: VIEWER_NAME, avatar: AVATAR };
    /** @type {any[]} */
    const entries = [];
    COMPLETED.forEach(([id, score, repeat], i) => {
        const m = byId.get(id);
        entries.push(entry(VIEWER_ID, viewerBrief, id, 'COMPLETED', score, m?.episodes || 12, (i * 19 + 20) * DAY / 3 + 5 * DAY, { repeat: repeat || 0, notes: NOTES[id] || null }));
    });
    CURRENT.forEach(([id, behind], i) => entries.push(entry(VIEWER_ID, viewerBrief, id, 'CURRENT', 0, Math.max(0, aired(id) - behind), (i * 5 + 1) * 3600 + 900)));
    PLANNING.forEach((id, i) => entries.push(entry(VIEWER_ID, viewerBrief, id, 'PLANNING', 0, 0, (i + 2) * 2 * DAY)));
    PAUSED.forEach(([id, progress]) => entries.push(entry(VIEWER_ID, viewerBrief, id, 'PAUSED', 0, progress, 40 * DAY)));
    for (const e of entries) {
        const { media: _m, user: _u, ...plain } = e;
        byId.get(e.mediaId).mediaListEntry = plain;
    }
    const onList = new Set(entries.map(e => e.mediaId));
    addRelationsAndRecs(media, onList);

    const favs = [154587, 5114, 9253, 20607, 130003].map(id => byId.get(id));
    const viewer = makeUser(VIEWER_ID, VIEWER_NAME, 'A demo account: the list, friends and feed here are made up. Shows and covers are real AniList titles.', entries, {
        unreadNotificationCount: 2, favourites: { anime: { nodes: favs }, manga: { nodes: [] }, characters: { nodes: [] }, staff: { nodes: [] }, studios: { nodes: [] } },
    });
    for (const f of friends) f.favourites.anime.nodes = [byId.get(154587)];

    // The feed (newest first). likes/replies are small and invented.
    const [cinder, lantern, harbor] = friends;
    const ep = (id) => Math.max(1, aired(id));
    const like = (u) => brief(u);
    const activities = [
        { __typename: 'ListActivity', id: 8800005, type: 'ANIME_LIST', status: 'watched episode', progress: String(ep(171018)), userId: cinder.id, user: brief(cinder), media: byId.get(171018), likes: [like(lantern)], likeCount: 1, isLiked: false, createdAt: now - 2400, replyCount: 0, replies: [] },
        { __typename: 'TextActivity', id: 8800004, type: 'TEXT', text: 'Planning a weekend marathon. Has anyone seen Odd Taxi? Worth the hype?', userId: lantern.id, user: brief(lantern), likes: [like(cinder), like(harbor), like(viewer)], likeCount: 3, isLiked: true, createdAt: now - 3 * 3600, replyCount: 1,
            replies: [{ id: 8900001, text: 'Yes. Go in blind, it pays off.', createdAt: now - 2 * 3600, likeCount: 1, isLiked: false, user: brief(harbor) }] },
        { __typename: 'ListActivity', id: 8800003, type: 'ANIME_LIST', status: 'watched episode', progress: String(Math.max(1, ep(177709) - 1)), userId: VIEWER_ID, user: viewerBrief, media: byId.get(177709), likes: [like(harbor)], likeCount: 1, isLiked: false, createdAt: now - 7 * 3600, replyCount: 0, replies: [] },
        { __typename: 'ListActivity', id: 8800002, type: 'ANIME_LIST', status: 'completed', progress: null, userId: harbor.id, user: brief(harbor), media: byId.get(20607), likes: [like(viewer), like(cinder)], likeCount: 2, isLiked: true, createdAt: now - 26 * 3600, replyCount: 0, replies: [] },
        { __typename: 'TextActivity', id: 8800001, type: 'TEXT', text: 'Finally finished Steins;Gate again. The pacing of the second half still gets me.', userId: VIEWER_ID, user: viewerBrief, likes: [like(cinder), like(lantern)], likeCount: 2, isLiked: false, createdAt: now - 3 * DAY, replyCount: 0, replies: [] },
    ];

    // Notifications: two unread (the viewer's unreadNotificationCount), one older
    const lastAired = (id) => {
        const m = byId.get(id);
        const slots = airingSlots(id, m.episodes, now - 2 * WEEK, now);
        return slots[slots.length - 1] || { airingAt: now - 3600, episode: 1 };
    };
    const airingNote = (nid, id, age) => {
        const slot = lastAired(id);
        return { __typename: 'AiringNotification', id: nid, type: 'AIRING', animeId: id, episode: slot.episode, contexts: ['Episode ', ' of ', ' aired.'], media: byId.get(id), createdAt: Math.min(slot.airingAt, now - age) };
    };
    const notifications = [
        airingNote(7700003, 171018, 600),
        { __typename: 'FollowingNotification', id: 7700002, type: 'FOLLOWING', userId: harbor.id, user: brief(harbor), createdAt: now - 5 * 3600 },
        airingNote(7700001, 177709, 9 * 3600),
    ].sort((a, b) => b.createdAt - a.createdAt);

    return {
        now, media, mediaById: byId, studios, genres: GENRES, viewer, friends, users: [viewer, ...friends], entries, friendEntries,
        activities, notifications,
        // Every media of the airing grid, for the schedule
        airing: AIRING_IDS.map(id => byId.get(id)),
    };
}
