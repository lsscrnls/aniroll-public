// Logged-in browser checks: every page with a (fake) AniList login against the mock in mock.js.
// Catches what the API checks cannot: errors in page code, and the keyboard/click behaviour of v79.
//   cd tools/e2e && npm ci && npx playwright install chromium && node run.js
// CHROMIUM_PATH picks a browser binary (defaults to Playwright's own). Runs in CI as the "browser" job.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { respond, VIEWER } = require('./mock');
const { mockJellyfin, JF_URL, JF_STORAGE } = require('./jellyfin-mock');

const ROOT = path.join(__dirname, '..', '..');
// The release under test and the number of changelog entries, read from the code instead of written here,
// so a release or a new changelog day needs no edit in this file
// (an entry with `from` counts once that time has come, as in the page)
const changeCount = (at = Date.now()) => [...fs.readFileSync(path.join(ROOT, 'js', 'whatsnew.js'), 'utf8').matchAll(/^\s*id: '\d{4}-[^']*',\n(?:\s*from: '([^']+)',)?/gm)]
    .filter(m => !m[1] || Date.parse(m[1]) <= at).length;
const CHANGE_COUNT = changeCount();
// The Windows helper AniRoll asks for, likewise read from the code (a new helper needs no edit here)
const HELPER_WINDOWS = /HELPER_LATEST_WINDOWS = '([0-9.]+)'/.exec(fs.readFileSync(path.join(ROOT, 'js', 'presence.js'), 'utf8'))[1];
const EXTENSION = /EXTENSION_LATEST = '([0-9.]+)'/.exec(fs.readFileSync(path.join(ROOT, 'js', 'presence.js'), 'utf8'))[1];
const HELPER = /HELPER_LATEST = '([0-9.]+)'/.exec(fs.readFileSync(path.join(ROOT, 'js', 'presence.js'), 'utf8'))[1];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json' };

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600)}`);
}

// Waiting for "done" instead of a fixed time: no request of the page in flight and nothing on it changed
// for a moment (clocks and the player's own bar left out), a video that has its metadata. `max` is the
// longest it may take, the old fixed wait. Not for pages on a fake clock, nor for waits that let the app's
// own timers run (debounces, notices that come after a delay, video time).
const QUIET_MS = 450;
const TRACK = `(() => {
    // A module as the page itself loaded it (on the deployed build with its ?h= fingerprint): any other
    // address would load a second copy, with state of its own
    window.__module = (name) => performance.getEntriesByType('resource').map(e => e.name).find(n => new URL(n).pathname === '/js/' + name) || '/js/' + name;
    let inFlight = 0, last = Date.now();
    const fetch0 = window.fetch;
    window.fetch = function (...args) { inFlight++; last = Date.now(); return fetch0.apply(this, args).finally(() => { inFlight--; last = Date.now(); }); };
    const busy = (t) => t && t.nodeType === 1 && t.closest('.pl-bottom, .ar-clock, [data-m3-until]');
    new MutationObserver(list => { if (list.some(m => !busy(m.target.nodeType === 1 ? m.target : m.target.parentElement))) last = Date.now(); })
        .observe(document, { subtree: true, childList: true, characterData: true });
    window.__e2eIdle = (quiet) => {
        const v = document.getElementById('player-video');
        if (v && v.currentSrc && v.readyState < 1 && !document.querySelector('#player-status.error')) return false;
        return inFlight === 0 && Date.now() - last >= quiet;
    };
})();`;
async function idle(page, max = 3000) {
    await page.waitForTimeout(120);
    await page.waitForFunction(q => window.__e2eIdle ? window.__e2eIdle(q) : true, QUIET_MS, { timeout: max, polling: 60 }).catch(() => { /* the old fixed wait */ });
}

// A state instead of a fixed wait, for the player checks: `until` waits in the page, `untilTrue` for what only
// the test sees (the mock's calls). Neither fails: the check that follows reports what it finds, as it did
// after the fixed wait. A wait that stays fixed is one that tests time itself (a timer, a negative result).
const until = (p, fn, arg = null, timeout = 5000) => p.waitForFunction(fn, arg, { timeout, polling: 60 }).catch(() => { /* the check reports it */ });
async function untilTrue(fn, timeout = 5000) {
    for (const end = Date.now() + timeout; Date.now() < end && !fn();) await new Promise(r => setTimeout(r, 60));
}

function staticServer() {
    const server = http.createServer((req, res) => {
        const url = decodeURIComponent(req.url.split('?')[0]);
        const file = path.join(ROOT, url === '/' ? 'index.html' : url);
        if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
            res.writeHead(404);
            return res.end();
        }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
    const server = await staticServer();
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    // Every page gets the tracker idle() reads
    const newPage = browser.newPage.bind(browser);
    browser.newPage = async (options) => { const p = await newPage(options); await p.addInitScript(TRACK); return p; };
    // Wide enough for the wider Discover pages to show
    const errors = [];
    const groups = {};

    // A page logged in to AniList with the mocked answers, and its helpers. Main's checks come in parts
    // (see the runner at the end), each on a page of its own from here
    async function mainPage() {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    const mutations = [];
    page.on('pageerror', e => errors.push(`${page.url().split('#')[1] || '/'}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${page.url().split('#')[1] || '/'}: console: ${m.text()}`); });

    await page.route('https://graphql.anilist.co/**', async route => {
        const body = route.request().postDataJSON();
        if (/^\s*mutation/.test(body.query)) mutations.push(body.query.match(/mutation[^{]*\{\s*(\w+)/)?.[1]);
        let answer;
        try { answer = respond(body); } catch (e) { answer = { errors: [{ message: 'mock: ' + e.message }] }; }
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer) });
    });
    // Our own backend: quiet defaults (no maintenance, nothing configured)
    await page.route(`${base}/api/**`, route => {
        const p = new URL(route.request().url()).pathname;
        if (p === '/api/maintenance') return route.fulfill({ contentType: 'application/json', body: '{"maintenance":false}' });
        // The account's values (js/accountstate.js): nothing kept yet; writes need a read that worked
        if (p === '/api/me/state') return route.fulfill({ contentType: 'application/json', body: route.request().method() === 'GET' ? '{"state":{}}' : '{"ok":true}' });
        route.fulfill({ status: 404, contentType: 'application/json', body: '{"configured":false,"active":false}' });
    });
    await page.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await page.addInitScript(({ id, name }) => {
        // Signed in as the test account unless a check switched to another one (js/accounts.js)
        if (!localStorage.getItem('aniroll_token') || localStorage.getItem('aniroll_token') === 'e2e-token') {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
        }
        // The one-time "things moved" notice is tested on its own below
        localStorage.setItem('aniroll_seen_changes', '9999');
    }, VIEWER);

    const settle = async (ms = 900) => {
        await idle(page, Math.max(ms, 600) * 2);
        // The test browser barely draws frames: finish animations instead of waiting for them
        await page.evaluate(() => {
            window.gsap?.globalTimeline.getChildren(true, true, false).forEach(t => t.progress(1));
            document.getAnimations().forEach(a => { try { a.finish(); } catch { /* infinite */ } });
        });
    };
    const go = async (hash) => {
        // The app allows 20 AniList requests a minute (js/api.js); a person does not open 13 pages in
        // 20 seconds, so the counter starts fresh per page instead of making the run wait for it
        await page.evaluate(h => { localStorage.removeItem('aniroll_req_times'); window.location.hash = h; }, hash);
        await settle();
    };
    const panelOpen = () => page.evaluate(() => document.getElementById('detail-panel-overlay').classList.contains('open'));
    const closePanel = async () => { await page.keyboard.press('Escape'); await settle(300); };
    return { page, mutations, settle, go, panelOpen, closePanel };
    }

    groups.main = [async () => {
    const { page, settle, go, panelOpen, closePanel } = await mainPage();
    await page.goto(base + '/#/');
    await settle(1500);
    check('logged in as the test account', await page.evaluate(() => !document.getElementById('login-btn') || document.getElementById('login-btn').hidden));

    // Every page renders without errors
    const pages = ['/', '/list', '/calendar', '/season', '/social', '/notifications', '/roll', '/watchparty',
        '/settings', '/profile', `/user/${VIEWER.name}`, '/anime/21/full', '/search'];
    for (const hash of pages) {
        const before = errors.length;
        await go('#' + hash);
        const text = await page.evaluate(() => document.querySelector('#app, main')?.innerText.trim().length || 0);
        check(`page ${hash} renders without errors`, errors.length === before && text > 20, errors.slice(before).join('\n      ') || `only ${text} characters of text`);
    }

    // Navigation: five tabs, Discover covers Browse, Season and Calendar and remembers the last one
    const navPages = await page.$$eval('.nav-links [data-page]', els => els.map(e => e.dataset.page));
    const tabPages = await page.$$eval('.mobile-tabbar [data-page]', els => els.map(e => e.dataset.page));
    const order = ['home', 'list', 'roll', 'discover', 'social'];
    check('desktop and phone nav: Home, My List, Roll, Discover, Social', JSON.stringify(navPages) === JSON.stringify(order) && JSON.stringify(tabPages) === JSON.stringify(order), { navPages, tabPages });
    for (const sub of ['search', 'season', 'calendar']) {
        await go('#/' + sub);
        const state = await page.evaluate(() => ({
            active: [...document.querySelectorAll('.nav-links .active')].map(e => e.dataset.page),
            switchLinks: [...document.querySelectorAll('.page-switch a')].map(a => a.textContent),
            current: document.querySelector('.page-switch [aria-current]')?.textContent,
        }));
        check(`#/${sub}: Discover active, switch Browse | Season | Calendar`,
            state.active.join() === 'discover' && state.switchLinks.join() === 'Browse,Season,Calendar' && !!state.current, state);
    }
    await go('#/social');
    check('Discover tab returns to the last view (Calendar)', (await page.getAttribute('.nav-links [data-page="discover"]', 'href')) === '#/calendar');

    // Settings: six tabs, ?tab= opens one, the design switch loads Material 3 Expressive and back
    await go('#/settings?tab=jellyfin');
    const settings = await page.evaluate(() => ({
        tabs: [...document.querySelectorAll('[data-settings-tab]')].map(b => b.textContent).join(','),
        visible: [...document.querySelectorAll('.settings-panel')].filter(p => !p.hidden).map(p => p.id).join(','),
    }));
    check('settings: tabs Appearance, Lists, Watch Party, Jellyfin, Discord, Account; ?tab= opens one',
        settings.tabs === 'Appearance,Lists,Watch Party,Jellyfin,Discord,Account' && settings.visible === 'settings-jellyfin', settings);
    await page.click('[data-settings-tab="appearance"]');
    await page.waitForTimeout(800);
    const m3 = await page.evaluate(() => ({
        attr: document.documentElement.dataset.design,
        primary: getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim(),
        font: getComputedStyle(document.body).fontFamily,
        variantShown: !document.getElementById('m3-variant').hidden,
    }));
    check('design: Material 3 Expressive is the default (stylesheet, generated palette, Google Sans Flex)',
        m3.attr === 'm3' && /^(#[0-9a-f]{6}|rgb\()/.test(m3.primary) && m3.font.includes('Google Sans Flex') && m3.variantShown, m3);
    await page.click('[data-variant="vibrant"]');
    // The palette tweens over: wait until it has moved off the tonal one (a fixed wait misses it under load)
    await page.waitForFunction(before => getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim() !== before,
        m3.primary, { timeout: 8000, polling: 60 }).catch(() => {});
    const vibrant = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim());
    check('design: colour style changes the palette', /^(#[0-9a-f]{6}|rgb\()/.test(vibrant) && vibrant !== m3.primary, { tonal: m3.primary, vibrant });
    // The legacy design is gone: no switch, no accent colour, and an old choice of it is forgotten
    const legacy = await page.evaluate(() => ({ toggle: !!document.getElementById('legacy-design'), accent: !!document.getElementById('accent-card') }));
    await page.evaluate(() => localStorage.setItem('aniroll_design_v2', 'aniroll'));
    await page.reload();
    await page.waitForFunction(() => localStorage.getItem('aniroll_design_v2') === null, null, { timeout: 5000 }).catch(() => {});
    const after = await page.evaluate(() => ({ attr: document.documentElement.dataset.design, stored: localStorage.getItem('aniroll_design_v2') }));
    check('design: no legacy switch or accent colour any more; an old legacy choice lands in Material 3 and is forgotten',
        !legacy.toggle && !legacy.accent && after.attr === 'm3' && after.stored === null, { legacy, after });
    await page.evaluate(() => { localStorage.removeItem('aniroll_settings_tab'); localStorage.removeItem('aniroll_m3_variant'); });
    // Skipping intros for every show: a switch under Jellyfin → Player
    await page.click('[data-settings-tab="jellyfin"]').catch(() => {});
    await settle(300);
    await page.click('#toggle-autoskip').catch(() => {});
    const autoskipAll = await page.evaluate(() => localStorage.getItem('aniroll_autoskip_all'));
    await page.evaluate(() => { localStorage.removeItem('aniroll_autoskip_all'); localStorage.removeItem('aniroll_settings_tab'); });
    check('settings: skip intros automatically, for every show', autoskipAll === 'on', autoskipAll);

    // My List → Planning offers Roll
    await go('#/list');
    const planningTab = await page.$('#list-tabs .list-tab:nth-child(2)');
    const rollHiddenFirst = await page.$eval('#list-roll', el => el.hidden);
    if (planningTab) {
        await planningTab.click();
        await settle(300);
        const planning = await page.$eval('#list-tabs .list-tab.active', el => el.textContent);
        const rollShown = await page.$eval('#list-roll', el => !el.hidden);
        check('My List: Roll offered on Planning only', rollHiddenFirst && rollShown, { planning, rollHiddenFirst, rollShown });
        await page.click('#list-roll a');
        await settle();
        check('Roll from this list opens Roll', page.url().endsWith('#/roll'));
    }
    await page.close();
    }, async () => {
    const { page, mutations, settle, go } = await mainPage();
    await page.goto(base + '/#/');
    await settle(1500);
    // Into Roll the way the part before left it: from My List's Planning tab
    await go('#/list');
    await page.click('#list-tabs .list-tab:nth-child(2)').catch(() => {});
    await settle(300);
    await page.click('#list-roll a').catch(() => {});
    await settle();

    // Roll: ticking "Include recommended titles" adds recommendations to the pool, a recommended pick
    // offers Plan to Watch and saves a new entry by mediaId
    await go('#/roll');
    const countBefore = await page.$eval('#roll-count', el => el.textContent);
    await page.evaluate(() => { const c = document.getElementById('roll-recs'); if (c.checked) c.click(); });
    await settle(300);
    const countPlanning = await page.$eval('#roll-count', el => el.textContent);
    await page.click('#roll-recs');
    await settle(1500);
    const countRecs = await page.$eval('#roll-count', el => el.textContent);
    check('Roll: "Include recommended titles" adds recommendations', /\d+ recommended/.test(countRecs) && !/recommended/.test(countPlanning), { countBefore, countPlanning, countRecs });
    // Roll until a recommended pick comes up (tiny pool, so a few tries are enough)
    let recPick = false;
    for (let i = 0; i < 12 && !recPick; i++) {
        await page.evaluate(() => { localStorage.removeItem('aniroll_req_times'); document.getElementById('roll-btn').click(); });
        // The roll is drawn frame by frame, and a busy machine draws few: a slow one fails this check, not the group
        if (!await page.waitForSelector('#roll-result:not([hidden])', { timeout: 30000 }).then(() => true, () => false)) break;
        recPick = !!(await page.$('#roll-plan'));
    }
    if (recPick) {
        const before = mutations.length;
        await page.click('#roll-plan');
        await settle(800);
        const planned = await page.$eval('#roll-plan', el => el.textContent);
        check('Roll: recommended pick → Plan to Watch saves an entry', planned.includes('Planned') && mutations.slice(before).includes('SaveMediaListEntry'), { planned, mutations: mutations.slice(before) });
    } else {
        check('Roll: a recommended pick comes up within 12 rolls', false, countRecs);
    }
    // A round of rolls hands out every show once before any comes again (a shuffle bag, remembered in
    // aniroll_roll_seen): four rolls from a fresh start, four different shows
    await page.evaluate(() => localStorage.removeItem('aniroll_roll_seen'));
    const winners = [], landings = [];
    for (let i = 0; i < 4; i++) {
        await page.evaluate(() => { localStorage.removeItem('aniroll_req_times'); document.getElementById('roll-btn').click(); });
        await page.waitForSelector('#roll-result:not([hidden])', { timeout: 15000 });
        winners.push(await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_roll_seen') || '[]').at(-1)));
        // Rolled again right away, the window is still bouncing: the reel must still stop on the winner, not past it
        landings.push(await page.evaluate(() => {
            const reel = document.getElementById('roll-reel');
            const y = new DOMMatrix(getComputedStyle(reel).transform).m42;
            const want = -(reel.children.length - 1) * parseFloat(getComputedStyle(reel.firstElementChild).height);
            return Math.round(y - want);
        }));
    }
    check('Roll: no show comes up twice until the others had their turn', new Set(winners).size === winners.length && winners.every(Boolean), winners);
    check('Roll: quick rolls in a row still land on the winner\'s cover', landings.every(d => d === 0), landings);
    await page.close();
    }, async () => {
    const { page, mutations, settle, go, panelOpen, closePanel } = await mainPage();
    await page.goto(base + '/#/');
    await settle(1500);

    // My List: −/+ changes progress and must not open the detail panel; the card itself does
    await go('#/list');
    const inc = await page.$('.list-card [data-action="inc"], .list-entry [data-action="inc"]');
    check('My List has +/- buttons', !!inc);
    if (inc) {
        const saves = mutations.length;
        await inc.click();
        await settle(1200);
        check('+ saves progress', mutations.slice(saves).includes('SaveMediaListEntry'), mutations.slice(saves).join(', ') || 'no mutation');
        check('+ does not open the detail panel', !(await panelOpen()));
        await closePanel();

        // Offline (no answer at all): the change is kept, not lost, and goes out once back online
        const offline = (route) => (route.request().postDataJSON()?.query || '').includes('SaveMediaListEntry') ? route.abort('internetdisconnected') : route.fallback();
        await page.route('https://graphql.anilist.co/**', offline);
        await page.$eval('.list-card [data-action="inc"], .list-entry [data-action="inc"]', b => b.click());
        await settle(1200);
        const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]').length);
        await page.unroute('https://graphql.anilist.co/**', offline);
        const before = mutations.length;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        // The app sends after a short pause of its own
        await page.waitForFunction(() => !JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]').length, null, { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(300);
        const sent = mutations.slice(before).includes('SaveMediaListEntry');
        const left = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]').length);
        check('offline: a + is kept and sent once back online', kept >= 1 && sent && left === 0, { kept, sent, left });

        // A + kept offline, then another + that goes through: the kept one (one episode less) is not sent
        // later over it
        await page.route('https://graphql.anilist.co/**', offline);
        await page.$eval('.list-card [data-action="inc"], .list-entry [data-action="inc"]', b => b.click());
        await settle(1200);
        const kept2 = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]').length);
        await page.unroute('https://graphql.anilist.co/**', offline);
        // AniList answers with the entry as saved
        const echo = (route) => {
            const body = route.request().postDataJSON();
            if (!/SaveMediaListEntry/.test(body?.query || '')) return route.fallback();
            const v = body.variables;
            route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { SaveMediaListEntry: {
                id: v.id, mediaId: 1, status: v.status || 'CURRENT', score: 0, progress: v.progress, progressVolumes: 0, repeat: 0, notes: null,
                startedAt: { year: null, month: null, day: null }, completedAt: { year: null, month: null, day: null } } } }) });
        };
        await page.route('https://graphql.anilist.co/**', echo);
        await page.$eval('.list-card [data-action="inc"], .list-entry [data-action="inc"]', b => b.click());
        await settle(1200);
        await page.unroute('https://graphql.anilist.co/**', echo);
        const left2 = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]'));
        check('offline: a later + that goes through drops the older kept progress', kept2 === 1 && left2.length === 0, { kept2, left2 });
    }
    // A card with −/+1 in it is not a button itself: its title is
    const card = await page.$('.list-card [role="button"][data-open], .list-card[role="button"][data-open], .list-entry-title[data-open]');
    if (card) {
        await card.focus();
        await page.keyboard.press('Enter');
        await settle(800);
        check('My List entry opens with Enter', await panelOpen());

        // Remove from list: the panel offers "Add to list" at once, "Undo" brings the entry back, AniList
        // deletes only once the note is gone (js/store.js undoable)
        const inPanel = () => page.evaluate(() => ({ add: !!document.querySelector('#detail-panel-overlay #add-to-list'), status: !!document.querySelector('#detail-panel-overlay #status-select') }));
        const remove = () => page.evaluate(() => { const s = document.querySelector('#detail-panel-overlay #status-select'); if (!s) return false; s.value = 'REMOVE'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; });
        const beforeRemove = mutations.length;
        // The panel fills in its list controls once its data is there (later under load)
        await page.waitForSelector('#detail-panel-overlay #status-select', { timeout: 8000 }).catch(() => {});
        const removable = await remove();
        await settle(400);
        const goneAtOnce = await inPanel();
        await page.locator('.toast-action', { hasText: 'Undo' }).last().click().catch(() => {});
        await settle(400);
        const backAfterUndo = await inPanel();
        await page.waitForTimeout(6500);
        const keptAfterUndo = !mutations.slice(beforeRemove).includes('DeleteMediaListEntry');
        await remove();
        await page.waitForTimeout(6500);
        const deletedLater = mutations.slice(beforeRemove).includes('DeleteMediaListEntry');
        check('detail: Remove from list with Undo instead of asking', removable && goneAtOnce.add && !goneAtOnce.status && backAfterUndo.status && keptAfterUndo && deletedLater,
            { removable, goneAtOnce, backAfterUndo, keptAfterUndo, deletedLater });
        await closePanel();
    }

    // Calendar and notifications: keyboard opens the panel
    for (const [hash, selector] of [['#/calendar', '.calendar-week-item[data-open], .calendar-entry[data-open], .calendar-entry-img[data-open], .schedule-item[data-open]'],
        ['#/notifications', '.notif-item[data-open]']]) {
        await go(hash);
        const el = await page.$(selector);
        check(`${hash}: has entries that open the panel`, !!el);
        if (!el) continue;
        await el.focus();
        await page.keyboard.press('Enter');
        await settle(800);
        check(`${hash}: Enter opens the panel`, await panelOpen());
        await closePanel();
    }

    // Calendar: week by default, switch to month and back, remembered
    await page.evaluate(() => localStorage.removeItem('aniroll_cal_view'));
    await go('#/calendar');
    const week = await page.evaluate(() => ({ columns: document.querySelectorAll('.calendar-week-day').length, today: !!document.querySelector('.calendar-week-day.today'), label: document.getElementById('cal-month').textContent }));
    check('calendar: week view by default, 7 days, today marked', week.columns === 7 && week.today && /–/.test(week.label), week);
    const room = await page.evaluate(() => {
        const heights = [...document.querySelectorAll('.calendar-week-day')].map(d => Math.round(d.getBoundingClientRect().height));
        const controls = document.querySelector('.calendar-controls').getBoundingClientRect();
        const week = document.querySelector('.calendar-week').getBoundingClientRect();
        return { width: Math.round(week.width), home: 1200, aligned: Math.abs(controls.left - week.left) < 1 && Math.abs(controls.right - week.right) < 1, heights: [...new Set(heights)] };
    });
    check('calendar week: wider than other pages, lined up with its controls, days equally tall', room.width > room.home && room.aligned && room.heights.length === 1, room);
    await page.click('[data-view="month"]');
    await settle();
    const month = await page.evaluate(() => ({ grid: !!document.querySelector('.calendar-grid'), label: document.getElementById('cal-month').textContent, stored: localStorage.getItem('aniroll_cal_view') }));
    check('calendar: Month shows the grid and is remembered', month.grid && !/–/.test(month.label) && month.stored === 'month', month);
    await page.click('#cal-next');
    await settle();
    check('calendar: Today button after moving away', await page.$eval('#cal-today', b => !b.hidden));
    await page.click('#cal-today');
    await settle();
    await page.click('[data-view="week"]');
    await settle();
    check('calendar: back to the week with today', await page.evaluate(() => !!document.querySelector('.calendar-week-day.today')));
    // Back and forth quickly: the week before answers late, the week on screen keeps its own schedule
    const thisWeek = await page.evaluate(() => document.getElementById('cal-grid').innerHTML);
    const lateWeek = async (route) => {
        const body = route.request().postDataJSON();
        if (/airingSchedules/.test(body?.query || '') && !lateWeek.seen) { lateWeek.seen = true; await new Promise(r => setTimeout(r, 1500)); }
        return route.fallback();
    };
    await page.route('https://graphql.anilist.co/**', lateWeek);
    await page.click('#cal-prev');
    await page.waitForTimeout(100);
    await page.click('#cal-next');
    await page.waitForTimeout(2000);
    await page.unroute('https://graphql.anilist.co/**', lateWeek);
    const keptWeek = await page.evaluate(() => document.getElementById('cal-grid').innerHTML);
    check('calendar: a late answer for the week before leaves this week as it is', lateWeek.seen && keptWeek === thisWeek, { seen: lateWeek.seen, same: keptWeek === thisWeek });
    // A week across two months: dates run on, the label names both months
    await page.evaluate(() => sessionStorage.setItem('aniroll_cal_anchor', String(new Date(2026, 8, 28).getTime())));
    await go('#/season');
    await go('#/calendar');
    const across = await page.evaluate(() => ({
        label: document.getElementById('cal-month').textContent,
        days: [...document.querySelectorAll('.calendar-week-head strong')].map(e => e.textContent).join(','),
    }));
    check('calendar: week across months (28 Sep – 4 Oct)', across.days === '28,29,30,1,2,3,4' && /Sep.* – 4 Oct 2026/.test(across.label), across);
    await page.evaluate(() => sessionStorage.removeItem('aniroll_cal_anchor'));

    // Social: markdown renders, replies open, "Reply" mentions the author
    await go('#/social');
    check('social: list markup in a post', !!(await page.$('.activity-text .activity-list li')));
    // Spoilers: the label stands in for hidden text, nested ones open from the outside in, a block is a box
    const spoil = await page.evaluate(() => {
        const post = [...document.querySelectorAll('.activity-text')].find(e => e.querySelector('.activity-spoiler.is-block'));
        if (!post) return null;
        const labelled = post.querySelector('.activity-spoiler.has-label');
        const outer = [...post.querySelectorAll('.activity-spoiler')].find(s => s.querySelector('.activity-spoiler'));
        const inner = outer?.querySelector('.activity-spoiler');
        const block = post.querySelector('.activity-spoiler.is-block');
        const shown = (el) => el.checkVisibility({ visibilityProperty: true });
        const r = {
            label: labelled?.querySelector('.spoiler-label')?.textContent,
            labelShown: labelled && shown(labelled.querySelector('.spoiler-label')),
            bodyHidden: labelled && !shown(labelled.querySelector('.spoiler-body')),
            blockTag: block?.tagName, blockHidden: block && !shown(block.querySelector('.spoiler-body')),
        };
        inner?.click();
        r.outerFirst = outer?.classList.contains('revealed') && !inner.classList.contains('revealed');
        inner?.click();
        r.innerSecond = inner?.classList.contains('revealed');
        labelled?.click();
        r.labelOpens = labelled && shown(labelled.querySelector('.spoiler-body')) && !shown(labelled.querySelector('.spoiler-label'));
        return r;
    });
    check('social: spoilers (label, nesting, block)', spoil?.label === 'Ending' && spoil.labelShown && spoil.bodyHidden && spoil.blockTag === 'DIV'
        && spoil.blockHidden && spoil.outerFirst && spoil.innerSecond && spoil.labelOpens, spoil);
    const toggle = await page.$('.reply-toggle');
    if (toggle) {
        await toggle.click();
        await settle(1000);
        const replyTo = await page.$('.activity-reply-to');
        check('social: replies show a Reply button', !!replyTo);
        if (replyTo) {
            const name = await replyTo.getAttribute('data-name');
            await replyTo.click();
            const value = await page.$eval('.activity-reply-form input', i => i.value);
            check('social: Reply puts @name into the field', value.startsWith(`@${name} `), value);
            // Something typed and not sent: leaving asks first, "Keep writing" stays, "Discard" moves on
            await page.fill('.activity-reply-form input', `@${name} nice one`);
            await page.evaluate(() => { location.hash = '#/list'; });
            await page.waitForSelector('.draft-confirm [data-keep]', { timeout: 10000 }).catch(() => {});
            const leaveAsk = { dialog: !!(await page.$('.draft-confirm')), hash: await page.evaluate(() => location.hash) };
            await page.click('.draft-confirm [data-keep]').catch(() => {});
            await settle(200);
            const kept = { hash: await page.evaluate(() => location.hash), text: await page.$eval('.activity-reply-form input', i => i.value).catch(() => null) };
            check('social: leaving with an unsent reply asks first; Keep writing stays on the page with the text',
                leaveAsk.dialog && leaveAsk.hash === '#/social' && kept.hash === '#/social' && kept.text === `@${name} nice one`, { leaveAsk, kept });
            await page.evaluate(() => { location.hash = '#/list'; });
            await page.waitForSelector('.draft-confirm [data-discard]', { timeout: 10000 }).catch(() => {});
            await page.click('.draft-confirm [data-discard]').catch(() => {});
            await page.waitForFunction(() => location.hash === '#/list', null, { timeout: 10000 }).catch(() => {});
            check('social: Discard moves on', await page.evaluate(() => location.hash === '#/list' && !document.querySelector('.draft-confirm')));
            await go('#/social');
        }
    } else {
        check('social: posts have a reply toggle', false);
    }
    // One person's updates in a row: one post, a row per show, each row with its own likes and replies
    const mixed = await page.evaluate(() => {
        const g = document.querySelector('.activity-group');
        return g && { user: g.querySelector('.activity-user')?.textContent, rows: g.querySelectorAll('.activity-row').length,
            text: g.querySelectorAll('.activity-row.is-text .activity-text').length };
    });
    check('social: an episode and a text post in a row by the same person are one post too (a row each)',
        mixed?.user === 'tester' && mixed.rows === 2 && mixed.text === 1, mixed);
    const grouped = await page.evaluate(() => {
        const g = [...document.querySelectorAll('.activity-group')].find(x => x.querySelector('.activity-user')?.textContent === 'binger');
        return g && { user: g.querySelector('.activity-user')?.textContent, rows: g.querySelectorAll('.activity-row').length,
            summary: g.querySelector('.activity-time')?.textContent, likes: g.querySelectorAll('.activity-row .like-btn').length,
            labels: [...g.querySelectorAll('.activity-row-label')].map(l => l.textContent.trim()) };
    });
    if (process.env.E2E_SHOT) await page.locator('#social-content').screenshot({ path: process.env.E2E_SHOT.replace(/\.png$/, '-feed.png') });
    check('social: one person\'s updates in a row become one post with a row per show, each with its own like',
        grouped?.user === 'binger' && grouped.rows === 2 && grouped.likes === 2 && /^2 updates|^Watched 2|^Read 2/.test(grouped.summary || '') && grouped.labels.every(Boolean), grouped);

    // Friends: following, followers, mutuals
    const socialAsks = [];
    const watchAsk = req => { if (/graphql\.anilist/.test(req.url())) socialAsks.push(req.postDataJSON()); };
    page.on('request', watchAsk);
    await page.click('#tab-friends');
    await settle(800);
    const followingTiles = await page.evaluate(() => ({ tiles: document.querySelectorAll('.friend-tile').length, remove: document.querySelectorAll('.friend-remove').length }));
    await page.click('#social-subtabs [data-sub="mutuals"]').catch(() => {});
    await settle(800);
    const mutuals = await page.evaluate(() => ({ tiles: document.querySelectorAll('.friend-tile').length, remove: document.querySelectorAll('.friend-remove').length }));
    await page.click('#social-subtabs [data-sub="followers"]').catch(() => {});
    await settle(800);
    const mutBefore = mutations.length;
    const tiles = await page.$$eval('.friend-tile', t => t.length);
    await page.click('.friend-remove').catch(() => {});
    await settle(300);
    const gone = await page.$$eval('.friend-tile', t => t.length);
    await page.locator('.toast-action', { hasText: 'Undo' }).last().click().catch(() => {});
    await settle(300);
    const undone = await page.$$eval('.friend-tile', t => t.length);
    page.off('request', watchAsk);
    check('social Friends: Following without Remove, Mutuals and Followers with it; Remove takes the tile off, Undo puts it back, AniList not asked',
        followingTiles.tiles > 0 && !followingTiles.remove && mutuals.tiles > 0 && mutuals.remove === mutuals.tiles
            && socialAsks.some(b => /mutualFollowers\(/.test(b.query || '')) && socialAsks.some(b => /\bfollowers\(/.test(b.query || ''))
            && gone === tiles - 1 && undone === tiles && !mutations.slice(mutBefore).includes('DeleteFollower'),
        { followingTiles, mutuals, tiles, gone, undone });
    await page.click('#tab-following');
    await settle(800);
    // Back as the checks below expect it: the first post's replies open
    await page.click('.reply-toggle').catch(() => {});
    await settle(1000);

    // Your own posts and replies have a bin: gone from the page at once, "Undo" brings them back, AniList
    // deletes them only once the note is gone (js/store.js undoable)
    const ownBins = await page.evaluate(() => ({ posts: document.querySelectorAll('.activity-delete').length, replies: document.querySelectorAll('.activity-reply-delete').length,
        cards: document.querySelectorAll('.activity-card').length }));
    const beforeDelete = mutations.length;
    // (the last bin: the first one's post holds the replies opened above)
    await page.locator('.activity-delete').last().click().catch(() => {});
    const goneAtOnce = await page.evaluate(() => document.querySelectorAll('.activity-card').length);
    await page.locator('.toast-action', { hasText: 'Undo' }).last().click().catch(() => {});
    const backAfterUndo = await page.evaluate(() => document.querySelectorAll('.activity-card').length);
    await page.waitForTimeout(6500);
    const keptAfterUndo = mutations.length === beforeDelete;
    await page.locator('.activity-delete').last().click().catch(() => {});
    await page.click('.activity-reply-delete').catch(() => {});
    const askedLater = mutations.length === beforeDelete;
    await page.waitForTimeout(6500);
    const afterDelete = await page.evaluate(() => ({ cards: document.querySelectorAll('.activity-card').length, replies: document.querySelectorAll('.activity-reply-delete').length }));
    const deleted = mutations.slice(beforeDelete);
    check('social: own posts and replies can be deleted, with Undo instead of asking',
        ownBins.posts >= 1 && ownBins.replies >= 1 && goneAtOnce === ownBins.cards - 1 && backAfterUndo === ownBins.cards && keptAfterUndo && askedLater
        && deleted.includes('DeleteActivity') && deleted.includes('DeleteActivityReply')
        && afterDelete.cards === ownBins.cards - 1 && afterDelete.replies === ownBins.replies - 1, { ownBins, goneAtOnce, backAfterUndo, keptAfterUndo, askedLater, deleted, afterDelete });

    // Follow from someone's profile
    await go('#/user/someone');
    const followBtn = await page.$eval('#profile-follow', b => b.textContent.trim()).catch(() => null);
    const followsYou = await page.$eval('.profile-name-row .profile-follows-you', b => b.textContent.trim()).catch(() => null);
    if (process.env.E2E_SHOT) await page.locator('.profile-header').screenshot({ path: process.env.E2E_SHOT });
    const beforeFollow = mutations.length;
    await page.click('#profile-follow').catch(() => {});
    await settle(600);
    check('profile: Follow back on someone else\'s profile asks AniList, "Follows you" beside the name',
        followBtn === 'Follow back' && followsYou === 'Follows you' && mutations.slice(beforeFollow).includes('ToggleFollow'), { followBtn, followsYou, sent: mutations.slice(beforeFollow) });
    await go('#/profile');
    check('profile: no Follow button on your own profile', !(await page.$('#profile-follow')));

    // Accounts that approve their followers: ask, withdraw, and no list until then
    let asked = false;
    const approves = route => {
        const body = route.request().postDataJSON();
        const answer = data => route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
        if (/ToggleFollow|CancelFollowRequest/.test(body.query)) {
            mutations.push(body.query.match(/ToggleFollow|CancelFollowRequest/)[0]);
            asked = /ToggleFollow/.test(body.query);
            return answer({ data: { ToggleFollow: { id: 1, isFollowing: false, isFollowRequested: asked }, CancelFollowRequest: { id: 1 } } });
        }
        if (/isFollowRequested privacy/.test(body.query)) {
            const data = respond(body);
            Object.assign(data.data.User, { privacy: 'FOLLOWER_REQUESTS', isFollowing: false, isFollowRequested: asked });
            return answer(data);
        }
        return route.fallback();
    };
    await page.route('https://graphql.anilist.co/**', approves);
    await go('#/user/careful');
    const followText = () => page.$eval('#profile-follow', b => b.textContent.trim()).catch(() => null);
    const lockedAt = { label: await followText(), note: !!(await page.$('#profile-locked')), list: !!(await page.$('a[href="#/list/careful"]')) };
    const beforeAsk = mutations.length;
    await page.click('#profile-follow').catch(() => {});
    await settle(600);
    const afterAsk = await followText();
    await page.click('#profile-follow').catch(() => {});
    await settle(600);
    const afterWithdraw = await followText();
    check('profile: an account that approves followers is asked, the request can be withdrawn, its list stays closed',
        lockedAt.label === 'Request to follow' && lockedAt.note && !lockedAt.list && afterAsk === 'Requested' && afterWithdraw === 'Request to follow'
        && mutations.slice(beforeAsk).join() === 'ToggleFollow,CancelFollowRequest', { lockedAt, afterAsk, afterWithdraw, sent: mutations.slice(beforeAsk) });
    await page.unroute('https://graphql.anilist.co/**', approves);

    // A follow kept while offline: shown as asked, taken back by the next press, and not toggled off when already so
    const queuedFollow = await page.evaluate(async () => {
        const api = await import(document.querySelector('script[type="module"]').src.replace('app.js', 'api.js'));
        const token = 'e2e-token', who = { id: 777, privacy: 'FOLLOWER_REQUESTS' };
        const queue = () => JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]');
        const real = window.fetch;
        const sent = [];
        localStorage.removeItem('aniroll_req_times');
        localStorage.removeItem('aniroll_pending_saves');
        window.fetch = () => Promise.reject(new TypeError('offline'));
        try {
            const first = await api.changeFollow(who, 'none', token);
            const kept = queue().length;
            const second = await api.changeFollow(who, first, token);
            const dropped = queue().length;
            await api.changeFollow(who, 'none', token);
            window.fetch = async (url, init) => {
                sent.push(JSON.parse(init.body).query);
                return new Response(JSON.stringify({ data: { User: { isFollowing: false, isFollowRequested: true } } }));
            };
            await api.flushPendingSaves(token);
            return { first, kept, second, dropped, left: queue().length, asked: sent.some(q => /isFollowRequested/.test(q)), toggled: sent.some(q => /ToggleFollow/.test(q)) };
        } finally {
            window.fetch = real;
            localStorage.removeItem('aniroll_pending_saves');
        }
    });
    check('follow requests: one kept offline reads as asked, is taken back by a second press, and never turns an existing one off',
        queuedFollow.first === 'requested' && queuedFollow.kept === 1 && queuedFollow.second === 'none' && queuedFollow.dropped === 0
        && queuedFollow.left === 0 && queuedFollow.asked && !queuedFollow.toggled, queuedFollow);

    // The notifications: a request can be answered right there, one that was answered has no buttons
    const requestNotes = route => {
        const body = route.request().postDataJSON();
        if (!/FollowRequestNotification/.test(body.query)) return route.fallback();
        const user = name => ({ id: name.length, name, avatar: { medium: '' } });
        const createdAt = Math.floor(Date.now() / 1000) - 60;
        route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, notifications: [
            { id: 1, type: 'FOLLOW_REQUEST', pending: true, user: user('asker'), createdAt },
            { id: 2, type: 'FOLLOW_REQUEST', pending: false, user: user('answered'), createdAt },
            { id: 3, type: 'FOLLOW_REQUEST_ACCEPTED', user: user('kind'), createdAt }] } } }) });
    };
    await page.route('https://graphql.anilist.co/**', requestNotes);
    await go('#/notifications');
    const notes = await page.$$eval('#notif-list .notif-text', els => els.map(e => e.textContent.trim()));
    const answerable = await page.$$eval('#notif-list [data-follow-answer="accept"]', els => els.length);
    const beforeAnswer = mutations.length;
    await page.click('#notif-list [data-follow-answer="accept"]').catch(() => {});
    await settle(600);
    const answered = { hash: await page.evaluate(() => location.hash), sent: mutations.slice(beforeAnswer), buttons: (await page.$$('#notif-list [data-follow-answer]')).length };
    check('notifications: a follow request can be accepted there, without opening the profile',
        notes.join('|') === 'asker wants to follow you|answered wants to follow you|kind accepted your follow request' && answerable === 1
        && answered.hash === '#/notifications' && answered.sent.join() === 'ApproveFollowRequest' && answered.buttons === 0, { notes, answerable, answered });
    await page.unroute('https://graphql.anilist.co/**', requestNotes);

    // The bell opens a panel beside the page: only the two new ones, the earlier ones on request; read once shown
    let markedRead = 0;
    const panelNotes = route => {
        const body = route.request().postDataJSON();
        if (/resetNotificationCount: true/.test(body.query)) { markedRead++; return route.fulfill({ contentType: 'application/json', body: '{"data":{"Page":{"notifications":[]}}}' }); }
        if (!/FollowRequestNotification/.test(body.query)) return route.fallback();
        const createdAt = Math.floor(Date.now() / 1000) - 60;
        const note = (id, name) => ({ id, type: 'FOLLOWING', user: { id, name, avatar: { medium: '' } }, createdAt });
        route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { Viewer: { unreadNotificationCount: 2 },
            Page: { pageInfo: { hasNextPage: false }, notifications: [note(1, 'new1'), note(2, 'new2'), note(3, 'old1'), note(4, 'old2')] } } }) });
    };
    await page.route('https://graphql.anilist.co/**', panelNotes);
    await go('#/social');
    await page.click('#notif-btn');
    await page.waitForSelector('#notif-panel-body .notif-item', { timeout: 5000 }).catch(() => {});
    const shownNames = () => page.$$eval('#notif-panel-body .notif-item:not([hidden]) strong', els => els.map(e => e.textContent));
    const bell = { first: (await shownNames()).join(), earlier: await page.isVisible('#notif-panel-body .notif-earlier button') };
    await page.click('#notif-panel-body .notif-earlier button').catch(() => {});
    bell.all = (await shownNames()).join();
    bell.read = markedRead;
    bell.page = await page.evaluate(() => ({ hash: location.hash, modal: document.querySelector('.notif-panel').getAttribute('aria-modal'),
        // Beside the page nothing covers it: just left of the panel is the page itself
        free: !document.elementFromPoint(document.querySelector('.notif-panel').getBoundingClientRect().left - 20, innerHeight / 2)?.closest('.detail-panel-overlay') }));
    await page.click('#notif-panel-full-btn').catch(() => {});
    await settle(400);
    bell.full = await page.evaluate(() => ({ hash: location.hash, open: document.getElementById('notif-panel-overlay').classList.contains('open') }));
    check('notifications: the bell opens a panel beside the page with only the new ones, the earlier ones on request; maximize opens the page',
        bell.first === 'new1,new2' && bell.earlier && bell.read === 1 && bell.all === 'new1,new2,old1,old2'
        && bell.page.hash === '#/social' && bell.page.modal === null && bell.page.free
        && bell.full.hash === '#/notifications' && !bell.full.open, bell);
    await page.unroute('https://graphql.anilist.co/**', panelNotes);

    // Social → Friends → Requests
    await go('#/social');
    await page.click('#tab-friends');
    await settle(600);
    await page.click('[data-sub="requests"]').catch(() => {});
    await settle(600);
    const requestTiles = async () => ({ answer: (await page.$$('[data-follow-answer="decline"]')).length, withdraw: (await page.$$('[data-withdraw]')).length });
    const tilesBefore = await requestTiles();
    const beforeTiles = mutations.length;
    await page.click('[data-follow-answer="decline"]').catch(() => {});
    await settle(500);
    await page.click('[data-withdraw]').catch(() => {});
    await settle(500);
    const tilesAfter = await requestTiles();
    check('social: follow requests are answered and withdrawn under Friends → Requests',
        tilesBefore.answer === 2 && tilesBefore.withdraw === 1 && tilesAfter.answer === 1 && tilesAfter.withdraw === 0
        && mutations.slice(beforeTiles).join() === 'DeclineFollowRequest,CancelFollowRequest', { tilesBefore, tilesAfter, sent: mutations.slice(beforeTiles) });

    const links = await page.evaluate(async () => {
        const { readableUrl } = await import(document.querySelector('script[type="module"]').src.replace('app.js', 'pages/social.js'));
        return ['https://anilist.co/anime/440/%E5%B0%91%E5%A5%B3/', 'https://x.y/%3Cb%3E%22', 'https://x.y/%E2%80%AEgpj', 'https://x.y/%E5%B0'].map(readableUrl);
    });
    check('social: links read as they are meant; markup, invisible and broken characters stay encoded',
        links.join('|') === 'https://anilist.co/anime/440/少女/|https://x.y/%3Cb%3E%22|https://x.y/%E2%80%AEgpj|https://x.y/%E5%B0', links);

    // One browser, two accounts: cached answers and queued saves never cross over (js/api.js)
    const isolation = await page.evaluate(async () => {
        const api = await import(document.querySelector('script[type="module"]').src.replace('app.js', 'api.js'));
        const me = localStorage.getItem('aniroll_user');
        const as = (id) => localStorage.setItem('aniroll_user', JSON.stringify({ ...JSON.parse(me), id }));
        const q = 'query { Page(perPage: 1) { media(search: "isolation") { id mediaListEntry { status } } } }';
        localStorage.removeItem('aniroll_req_times');
        as(111); const a = await api.cachedQuery(q, {}, 'e2e-token', 60000);
        as(222); const b = await api.cachedQuery(q, {}, 'e2e-token', 60000);
        as(111); const a2 = await api.cachedQuery(q, {}, 'e2e-token', 60000);
        localStorage.setItem('aniroll_pending_saves', JSON.stringify([
            { key: 'x1', user: 111, vars: { mediaId: 1, progress: 1 }, ts: 1 },
            { key: 'x2', vars: { mediaId: 2, progress: 1 }, ts: 1 },  // from before accounts: would add a show, dropped
            { key: 'x3', vars: { id: 3, progress: 1 }, ts: 1 },       // from before accounts: an entry id, only its owner can save
        ]));
        as(222); const countB = api.pendingSaveCount();
        as(111); const countA = api.pendingSaveCount();
        localStorage.removeItem('aniroll_pending_saves');
        localStorage.setItem('aniroll_user', me);
        return { separate: a !== b, reused: a === a2, countA, countB };
    });
    check('without the "reduce motion" setting smooth scrolling stays on', await page.evaluate(() => document.documentElement.classList.contains('lenis')));
    check("accounts: another account never gets this one's cached answers or queued saves",
        isolation.separate && isolation.reused && isolation.countA === 2 && isolation.countB === 1, isolation);

    // ===== v134 =====
    // My List: an "All" tab, filters, the score as a button, and a change in the detail panel shows at once
    await go('#/list');
    const listUi = await page.evaluate(() => ({
        tabs: [...document.querySelectorAll('#list-tabs .list-tab')].map(t => t.textContent.trim().split(' ')[0]),
        behind: !!document.getElementById('list-behind'), genre: !!document.querySelector('#list-toolbar .glass-menu'),
        exportBtn: !!document.getElementById('list-export'), current: document.querySelector('#list-tabs [aria-pressed="true"]')?.textContent || '',
    }));
    check('My List: status lists first, an All tab last, Behind and genre filters, export', listUi.tabs.at(-1) === 'All' && listUi.behind && listUi.genre && listUi.exportBtn && !!listUi.current, listUi);
    await page.click('#list-tabs .list-tab:last-child');
    await settle(300);
    const firstCard = await page.$eval('#list-content [data-media-id]', el => Number(el.dataset.mediaId)).catch(() => null);
    if (firstCard) {
        await page.evaluate((id) => window.dispatchEvent(new CustomEvent('aniroll:list-changed', { detail: { mediaId: id, removed: true } })), firstCard);
        await settle(300);
        const gone = await page.evaluate((id) => !document.querySelector(`#list-content [data-media-id="${id}"]`), firstCard);
        check('My List: an entry removed elsewhere leaves the list at once', gone);
    }

    // Search: your own shows from the first letter, without asking AniList
    await page.evaluate(() => document.getElementById('search-btn').click());
    await settle(300);
    const reqBefore = await page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.includes('graphql')).length);
    await page.fill('#search-input', 'Sh');
    await page.waitForTimeout(400);
    const own = await page.evaluate(() => ({ group: document.querySelector('.search-group-title')?.textContent, rows: document.querySelectorAll('#search-results .search-result-item').length,
        status: !!document.querySelector('.search-result-status') }));
    const reqAfter = await page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.includes('graphql')).length);
    check('search: your own shows at once, with their status, no request', own.group === 'On your list' && own.rows > 0 && own.status && reqAfter === reqBefore, { ...own, reqBefore, reqAfter });
    // An answer that comes late, for text typed before, leaves the results of the newer text alone
    const slow = async (route) => {
        if (route.request().postDataJSON()?.variables?.search === 'Slowshow') await new Promise(r => setTimeout(r, 1500));
        return route.fallback();
    };
    await page.route('https://graphql.anilist.co/**', slow);
    await page.fill('#search-input', 'Slowshow');
    await page.waitForTimeout(500);
    await page.fill('#search-input', 'Sh');
    const shBefore = await page.evaluate(() => document.getElementById('search-results').innerHTML);
    await page.waitForTimeout(1800);
    const shAfter = await page.evaluate(() => document.getElementById('search-results').innerHTML);
    await page.unroute('https://graphql.anilist.co/**', slow);
    check('search: a late answer for older text does not replace the results', shBefore === shAfter && shBefore.length > 0, { same: shBefore === shAfter });
    // People: only names that start with the query, in the same request, and a row leads to the profile
    const peopleAsked = [];
    const withPeople = async (route) => {
        const { query, variables } = route.request().postDataJSON();
        if (!query.includes('users(search')) return route.fallback();
        peopleAsked.push(variables);
        const users = ['Someone', 'notsomeone', 'someoneelse'].map((name, i) => ({ id: 9000 + i, name, avatar: { medium: '' } }));
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { Page: { pageInfo: {}, media: [] }, ...(variables.people && { people: { users } }) } }) });
    };
    await page.route('https://graphql.anilist.co/**', withPeople);
    await page.fill('#search-input', 'someone two');
    await page.waitForFunction(() => document.querySelector('#search-results .empty-state'), null, { timeout: 5000 }).catch(() => {});
    await page.fill('#search-input', 'someone');
    await page.waitForSelector('#search-results a.search-result-item', { timeout: 5000 }).catch(() => {});
    const people = await page.$$eval('#search-results a.search-result-item', els => els.map(el => el.getAttribute('href')));
    await page.click('#search-results a.search-result-item').catch(() => {});
    await settle(300);
    const personPage = await page.evaluate(() => ({ hash: location.hash, closed: document.getElementById('search-overlay').hidden }));
    await page.unroute('https://graphql.anilist.co/**', withPeople);
    check('search: AniList accounts by name, and they lead to the profile', people.join() === '#/user/Someone,#/user/someoneelse'
        && peopleAsked.map(v => v.people).join() === 'false,true' && personPage.hash === '#/user/Someone' && personPage.closed, { people, peopleAsked, personPage });
    await page.keyboard.press('Escape');
    await settle(300);

    // Season: format chips and "Not on my list"; a page heading names the tab and takes focus
    await go('#/season');
    const season = await page.evaluate(() => ({ chips: document.querySelectorAll('#season-formats [data-format]:not([hidden])').length,
        notListed: !document.getElementById('season-not-listed').hidden, title: document.title, focus: document.activeElement?.tagName }));
    check('season: format chips and Not on my list; the tab says which page', season.chips >= 1 && season.notListed && /Season · AniRoll/.test(season.title), season);

    // Hide on a show's page (the mock answers every page with one show): the button and the list follow; a show hidden
    // with Season open leaves its grid at once; Settings → Lists names it and "Show again" brings it back
    const hideId = await page.evaluate(() => Number(document.querySelector('#season-grid .media-card')?.dataset.id || 0));
    const beforeHide = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_not_interested') || '[]'));
    await go(`#/anime/${hideId}`);
    await page.click('#detail-hide').catch(() => {});
    await settle(300);
    const hideBtn = await page.evaluate(() => ({ text: document.getElementById('detail-hide')?.textContent.trim(), pressed: document.getElementById('detail-hide')?.getAttribute('aria-pressed') }));
    const afterHide = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_not_interested') || '[]'));
    const pageId = afterHide.find(id => !beforeHide.includes(id));
    await page.click('#detail-hide').catch(() => {});
    await page.keyboard.press('Escape');
    await go('#/season');
    await page.evaluate(async id => (await import('/js/dismissed.js')).setDismissed(id, true), hideId);
    await settle(200);
    const stillInSeason = await page.evaluate(id => !!document.querySelector(`#season-grid .media-card[data-id="${id}"]`), hideId);
    await go('#/settings');
    await page.click('[data-settings-tab="lists"]').catch(() => {});
    await page.waitForSelector(`.hidden-anime-row[data-hidden-id="${hideId}"]`, { timeout: 5000 }).catch(() => {});
    const listed = await page.evaluate(id => document.querySelector(`.hidden-anime-row[data-hidden-id="${id}"] .hidden-anime-title`)?.textContent.trim() || '', hideId);
    await page.click(`[data-unhide="${hideId}"]`).catch(() => {});
    await settle(300);
    const after = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_not_interested') || '[]'));
    check('hide: Hide on a show\'s page keeps it, a click again undoes it; Season drops a hidden show at once; Settings lists it and Show again brings it back',
        hideId > 0 && hideBtn.text === 'Hidden' && hideBtn.pressed === 'true' && pageId > 0 && !after.includes(pageId)
        && !stillInSeason && listed.length > 0 && !after.includes(hideId), { hideId, pageId, hideBtn, stillInSeason, listed, after });

    // Calendar: the week as a calendar file
    await go('#/calendar');
    const download = page.waitForEvent('download', { timeout: 5000 }).catch(() => null);
    await page.click('#cal-ics').catch(() => {});
    const file = await download;
    let ics = '';
    if (file) { const pathOnDisk = await file.path(); ics = pathOnDisk ? fs.readFileSync(pathOnDisk, 'utf8') : ''; }
    check('calendar: Add to my calendar downloads the episodes as an .ics file', /BEGIN:VCALENDAR/.test(ics) && /BEGIN:VEVENT/.test(ics) && /#\/anime\/\d+/.test(ics), ics.slice(0, 200));

    // Calendar → Friends: only people who share, their faces on the shows they watch, one chip each
    const friendsList = async route => {
        const body = route.request().postDataJSON();
        if (!/status_in: \[CURRENT, REPEATING\]/.test(body.query)) return route.fallback();
        const [first] = body.variables.users;
        route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false },
            mediaList: [101, 102, 103, 104, 105, 106].map(mediaId => ({ userId: first, mediaId, progress: 2 })) } } }) });
    };
    let sharedAsked = '';
    const sharedRoute = route => {
        const ids = new URL(route.request().url()).searchParams.get('ids') || '';
        sharedAsked = ids;
        route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ids: ids.split(',').slice(0, 1).map(Number) }) });
    };
    await page.route('https://graphql.anilist.co/**', friendsList);
    await page.route(`${base}/api/calendar/shared*`, sharedRoute);
    await go('#/calendar');
    await page.click('[data-filter="friends"]');
    await page.waitForSelector('.calendar-friend-chip[data-friend]:not([data-friend=""])', { timeout: 5000 }).catch(() => {});
    await settle(300);
    const friendsCal = await page.evaluate(() => ({ chips: document.querySelectorAll('.calendar-friend-chip').length,
        faces: document.querySelectorAll('.calendar-week-item .calendar-friends img').length,
        items: document.querySelectorAll('.calendar-week-item').length }));
    check('calendar Friends: asks who shares, shows only their shows with faces and a chip per person',
        sharedAsked.split(',').length >= 2 && friendsCal.chips === 2 && friendsCal.items > 0 && friendsCal.faces === friendsCal.items, { sharedAsked, ...friendsCal });
    await page.click('.calendar-friend-chip[data-friend]:not([data-friend=""])');
    check('calendar Friends: a chip picks that person', await page.$eval('.calendar-friend-chip.active', b => b.dataset.friend !== ''));
    // The month shows the faces too, small, in the day cells
    await page.click('[data-view="month"]').catch(() => {});
    await settle(400);
    const monthFaces = await page.evaluate(() => ({ faces: document.querySelectorAll('.calendar-cell .calendar-friends img').length,
        entries: document.querySelectorAll('.calendar-cell .calendar-entry, .calendar-cell .calendar-entry-img').length,
        size: document.querySelector('.calendar-cell .calendar-friends img')?.getBoundingClientRect().width }));
    check('calendar Friends: the month view shows small faces on the shows too', monthFaces.entries > 0 && monthFaces.faces > 0 && monthFaces.size <= 15, monthFaces);
    await page.click('[data-view="week"]').catch(() => {});
    await settle(300);
    await page.unroute('https://graphql.anilist.co/**', friendsList);
    await page.unroute(`${base}/api/calendar/shared*`, sharedRoute);
    // Sharing is off until turned on, and kept with the account
    await go('#/settings?tab=lists');
    const shareOff = await page.$eval('#toggle-calshare', b => !b.checked).catch(() => null);
    const sharePut = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/api/me/state'), { timeout: 3000 }).catch(() => null);
    await page.click('#toggle-calshare');
    const shareBody = (await sharePut)?.postDataJSON();
    check('settings: sharing the calendar starts off and is saved with the account', shareOff === true && shareBody?.key === 'calshare' && shareBody.value === true, { shareOff, shareBody });
    // Showing what you watch: off until turned on, kept with the account
    const liveOff = await page.$eval('#toggle-liveshare', b => !b.checked).catch(() => null);
    const livePut = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/api/me/state'), { timeout: 3000 }).catch(() => null);
    await page.click('#toggle-liveshare');
    const liveBody = (await livePut)?.postDataJSON();
    check('settings: showing what you watch starts off and is saved with the account', liveOff === true && liveBody?.key === 'liveshare' && liveBody.value === true, { liveOff, liveBody });

    // Social → Live now: who you follow is watching right now, a tap opens the show
    const liveRoute = route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ live: [
        { userId: 7, name: 'friendly', avatar: '', mediaId: 102, title: 'Show 2', cover: '', episode: 4, paused: false }] }) });
    await page.route(`${base}/api/friends/live`, liveRoute);
    await go('#/social');
    await page.waitForSelector('.social-live-item', { timeout: 4000 }).catch(() => {});
    const liveNow = await page.evaluate(() => ({ shown: !document.getElementById('social-live')?.hidden, text: document.querySelector('.social-live-item')?.textContent.replace(/\s+/g, ' ').trim(),
        open: document.querySelector('.social-live-item')?.dataset.open }));
    await page.click('.social-live-item').catch(() => {});
    await settle(600);
    check('social: Live now shows who is watching what, a tap opens the show', liveNow.shown && /friendly/.test(liveNow.text || '') && /Show 2 · E4/.test(liveNow.text || '') && liveNow.open === '102' && await panelOpen(), liveNow);
    await closePanel();
    await page.unroute(`${base}/api/friends/live`, liveRoute);

    // "?" shows the keys (not while typing), Escape closes it
    await page.keyboard.press('?');
    await settle(300);
    const keys = await page.evaluate(() => ({ title: document.querySelector('#modal-container .modal-title')?.textContent, rows: document.querySelectorAll('.keyhelp-row').length,
        player: [...document.querySelectorAll('.keyhelp-head')].some(h => h.textContent === 'Player') }));
    await page.keyboard.press('Escape');
    await settle(300);
    const keysClosed = await page.evaluate(() => document.getElementById('modal-container')?.hidden);
    check('keys: ? lists the shortcuts (no player ones outside the player), Escape closes', keys.title === 'Keyboard shortcuts' && keys.rows >= 4 && !keys.player && keysClosed, { ...keys, keysClosed });

    // Profile: where your scores and AniList's differ most
    // The test account carries no statistics: give the cached one some, as AniList's Viewer would
    await page.evaluate((v) => import(window.__module('store.js')).then(st => st.setState({ user: { ...st.getState().user, statistics: { anime: {
        count: 40, minutesWatched: 30000, episodesWatched: 500, meanScore: 78,
        genres: [{ genre: 'Action', count: 20, meanScore: 80 }, { genre: 'Drama', count: 10, meanScore: 70 }],
        tags: [{ tag: { name: 'Isekai' }, count: 8, meanScore: 72 }],
        scores: [{ score: 80, count: 10 }], formats: [{ format: 'TV', count: 30 }],
        releaseYears: [{ releaseYear: 2024, count: 9 }, { releaseYear: 2025, count: 12 }], startYears: [{ startYear: 2025, count: 20 }], studios: [],
    } } } })));
    await go('#/profile');
    await settle(600);
    const takes = await page.evaluate(() => ({ title: [...document.querySelectorAll('#hot-takes .section-title')].map(h => h.textContent).join(), rows: document.querySelectorAll('.hot-take').length,
        charts: [...document.querySelectorAll('.stat-chart-title')].map(t => t.textContent) }));
    check('profile: tags, averages per genre and the release years are shown', takes.charts.includes('Top tags') && takes.charts.includes('Your era (release year)'), takes);

    // Login: the page you were on comes back after AniList's login
    const back = await page.evaluate(async (v) => {
        const auth = await import(window.__module('auth.js'));
        const keep = localStorage.getItem('aniroll_token');
        history.replaceState(null, '', '#/watchparty?host=Friend');
        auth.rememberReturn();
        history.replaceState(null, '', '#access_token=new-token&token_type=Bearer');
        const ok = auth.handleOAuthCallback();
        const hash = location.hash;
        // A token nobody here asked for (a link made up elsewhere) is dropped, the login stays as it was
        history.replaceState(null, '', '#access_token=planted-token&token_type=Bearer');
        const planted = auth.handleOAuthCallback();
        const after = { token: localStorage.getItem('aniroll_token'), hash: location.hash };
        localStorage.setItem('aniroll_token', keep);
        history.replaceState(null, '', '#/');
        return { ok, hash, planted, after };
    });
    check('login: back on the page where Log in was pressed (a party invite)', back.ok && back.hash === '#/watchparty?host=Friend', back);
    check('login: a token in a link without a login started here is ignored',
        back.planted === false && back.after.token === 'new-token' && back.after.hash === '#/', back);

    // Toasts are read out; the skip link is the first stop
    await go('#/list');
    const a11y = await page.evaluate(() => ({ live: document.getElementById('toast-container').getAttribute('aria-live'),
        skip: document.querySelector('a.skip-link')?.getAttribute('href'), current: document.querySelector('.nav-links [aria-current="page"]')?.dataset.page,
        title: document.title }));
    check('a11y: toasts in a live region, a skip link, the current page marked in the nav and the tab title',
        a11y.live === 'polite' && a11y.skip === '#content' && a11y.current === 'list' && /My List · AniRoll/.test(a11y.title), a11y);

    await page.close();
    }];

    groups.party = async () => {
    // Watch Party as a guest: the invite link shows the host's party, joining starts the sync; then the
    // host's own view. Runs against the obfuscated build too (scripts/deploy.sh), where joining once broke
    const wp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    wp.on('pageerror', e => errors.push(`watch party: ${e.message}`));
    const party = { hostName: 'Hosty', mediaId: 21, mediaTitle: 'One Piece', active: true, members: [], hostProgress: 3, hostProgressAt: Date.now(), startedAt: Date.now(), startEp: 2,
        coverImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/21.jpg' };
    await wp.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
    await wp.route(`${base}/api/**`, route => {
        const p = new URL(route.request().url()).pathname;
        // The live stream: one event per connection, the browser comes back for the next after `retry`
        if (p.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: `retry: 1000\ndata: ${JSON.stringify(party)}\n\n` });
        if (p.startsWith('/api/party/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(party) });
        route.fulfill({ status: p === '/api/maintenance' ? 200 : 404, contentType: 'application/json', body: '{"maintenance":false}' });
    });
    await wp.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await wp.addInitScript(({ id, name }) => {
        localStorage.setItem('aniroll_token', 'e2e-token');
        localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
        localStorage.setItem('aniroll_user_ts', String(Date.now()));
        localStorage.setItem('aniroll_seen_changes', '9999');
    }, VIEWER);
    // Discord status on, with a stand-in for the extension that keeps what the page sends
    await wp.addInitScript(() => {
        localStorage.setItem('aniroll_discord', 'on');
        window.__activities = [];
        window.addEventListener('message', (e) => { if (e.data?.aniroll === 'presence' && e.data.type === 'activity') window.__activities.push(e.data.activity); });
    });
    const wpText = () => wp.evaluate(() => document.getElementById('content').innerText.replace(/\s+/g, ' '));
    await wp.goto(base + '/#/watchparty?host=Hosty&anime=21');
    await idle(wp, 3000);
    const invited = await wpText();
    // Clicked only when there: a broken page must fail this check, not stop the whole run
    const joinBtn = wp.locator('button:has-text("Join Watch Party")');
    if (await joinBtn.count()) {
        await joinBtn.first().click();
        await wp.waitForTimeout(1000);
        if (process.env.E2E_SHOT) await wp.locator('#modal-container .modal-content').screenshot({ path: process.env.E2E_SHOT.replace(/\.png$/, '-join.png') });
        if (await wp.locator('#wp-bg-open').count()) await wp.click('#wp-bg-open');
        await wp.waitForTimeout(2500);
    }
    const joined = await wpText();
    check('watch party: an invite shows the host, joining starts the sync',
        /Host progress/.test(invited) && /Auto-sync active/.test(joined) && !/is not a function/.test(invited + joined), { invited: invited.slice(0, 160), joined: joined.slice(0, 160) });
    // The host moves on: the live stream brings it in seconds (the regular sync would take 20)
    party.hostProgress = 7;
    const pushed = await wp.waitForFunction(() => document.getElementById('wp-host-ep')?.textContent === '7', null, { timeout: 5000 })
        .then(() => true, () => false);
    check('watch party: the host\'s next episode arrives live, not with the next poll', pushed,
        await wp.evaluate(() => document.getElementById('wp-host-ep')?.textContent));
    // A guest's Discord status, away from the player: the show, the episode the party is on, the cover, like the host's
    await wp.waitForFunction(() => /^Episode 8/.test(window.__activities.at(-1)?.state || ''), null, { timeout: 3000 }).catch(() => {});
    const guestStatus = await wp.evaluate(() => window.__activities.at(-1));
    check('discord: a party guest shows the show, the party\'s episode and its cover, with a link to the show',
        guestStatus?.details?.length >= 2 && /^Episode 8( of \d+)? · Watch Party with \S+$/.test(guestStatus.state || '')
        && /s4\.anilist\.co/.test(guestStatus.assets?.large_image || '') && guestStatus.assets?.large_text === guestStatus.details
        && /^https:\/\/aniroll\.app\/a\/\d+$/.test(guestStatus.buttons?.at(-1)?.url || ''), guestStatus);
    Object.assign(party, { hostName: VIEWER.name, hostKey: 'k' });
    await wp.evaluate(n => {
        localStorage.setItem('aniroll_watchparty', JSON.stringify({ hostName: n, mediaId: 21, hostKey: 'k', mediaTitle: 'One Piece', startEp: 2 }));
        location.hash = `/watchparty?host=${n}&anime=21`;
    }, VIEWER.name);
    await idle(wp, 3000);
    const hosting = await wpText();
    check("watch party: the host's view with its episode counter", /You are the host/.test(hosting) && /EPISODE COUNTER/i.test(hosting), hosting.slice(0, 160));
    await wp.close();

    // The host switches to another show: the guest is asked (not moved along), says yes and lands on the new
    // show, which tells what the party watched before and with whom
    {
        const sw = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        sw.on('pageerror', e => errors.push(`watch party switch: ${e.message}`));
        // The mock AniList answers every show with the same media: any id but the new show's is the first show
        const parties = { first: { ...party, hostName: 'Hosty', hostKey: undefined, active: true, members: [], hostProgress: 3 } };
        await sw.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
        await sw.route(`${base}/api/**`, route => {
            const p = new URL(route.request().url()).pathname;
            const m = p.match(/^\/api\/party\/[^/]+\/(\d+)/);
            const at = p.startsWith('/api/party/') ? (m?.[1] === '101' ? parties[101] : parties.first) : null;
            if (p.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: `retry: 500\ndata: ${JSON.stringify(at || { active: false })}\n\n` });
            if (at) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(at) });
            route.fulfill({ status: p === '/api/maintenance' ? 200 : 404, contentType: 'application/json', body: '{"maintenance":false}' });
        });
        await sw.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await sw.addInitScript(({ id, name }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
        }, VIEWER);
        await sw.goto(base + '/#/watchparty?host=Hosty&anime=21');
        await idle(sw, 3000);
        if (await sw.locator('button:has-text("Join Watch Party")').count()) {
            await sw.locator('button:has-text("Join Watch Party")').first().click();
            await sw.waitForTimeout(1000);
            if (await sw.locator('#wp-bg-open').count()) await sw.click('#wp-bg-open');
            await sw.waitForFunction(() => !!localStorage.getItem('aniroll_joined_party'), null, { timeout: 8000 }).catch(() => {});
        }
        parties[101] = { hostName: 'Hosty', mediaId: 101, mediaTitle: 'Next Show', active: true, members: [], hostProgress: 0, startedAt: Date.now(), startEp: 0,
            evening: [{ mediaId: 21, mediaTitle: 'One Piece', coverImage: '', members: [{ name: VIEWER.name, avatar: '' }, { name: 'Kim', avatar: '' }] }] };
        parties.first = { hostName: 'Hosty', mediaId: 21, mediaTitle: 'One Piece', active: false, next: 101, members: [] };
        await sw.waitForSelector('#modal-confirm', { timeout: 8000 }).catch(() => {});
        const asked = await sw.evaluate(() => ({ text: document.querySelector('#modal-container')?.innerText.replace(/\s+/g, ' ') || '',
            stillOld: JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.mediaId }));
        await sw.click('#modal-confirm').catch(() => {});
        // The mock AniList gives the new show the same id as the old one: from here on both are the new party
        await sw.waitForFunction(() => JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.mediaId === 101, null, { timeout: 8000 }).catch(() => {});
        parties.first = parties[101];
        await sw.waitForFunction(() => /anime=101/.test(location.hash), null, { timeout: 8000 }).catch(() => {});
        await sw.waitForFunction(() => /Kim/.test(document.getElementById('wp-guest-evening')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
        const after = await sw.evaluate(() => ({ hash: location.hash, joined: JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.mediaId,
            evening: document.getElementById('wp-guest-evening')?.innerText.replace(/\s+/g, ' ') || '' }));
        check('watch party switch: the guest is asked before moving on, says yes, the new show tells what the party watched before and with whom',
            /moves on/i.test(asked.text) && /switched from .+ to Next Show/.test(asked.text) && /Come along/.test(asked.text) && asked.stillOld && asked.stillOld !== 101
            && after.joined === 101 && /anime=101/.test(after.hash) && /Earlier in this party/i.test(after.evening) && /One Piece/.test(after.evening) && /Kim/.test(after.evening),
            { asked, after });
        await sw.close();
    }

    // Same switch for a guest who ticked "Come along when the host switches shows" when joining: moved at once, no question,
    // also with the tab hidden and without syncing in the background (watching in the Jellyfin app); the server hears "follow"
    {
        const sw = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        sw.on('pageerror', e => errors.push(`watch party follow: ${e.message}`));
        const joins = [];
        sw.on('request', r => { if (r.method() === 'POST' && /\/join$/.test(r.url())) joins.push({ url: r.url(), body: r.postDataJSON() }); });
        // The mock AniList answers every show with the same media: any id but the new show's is the first show
        const parties = { first: { ...party, hostName: 'Hosty', hostKey: undefined, active: true, members: [], hostProgress: 3 } };
        await sw.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
        await sw.route(`${base}/api/**`, route => {
            const p = new URL(route.request().url()).pathname;
            const m = p.match(/^\/api\/party\/[^/]+\/(\d+)/);
            const at = p.startsWith('/api/party/') ? (m?.[1] === '101' ? parties[101] : parties.first) : null;
            if (p.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: `retry: 500\ndata: ${JSON.stringify(at || { active: false })}\n\n` });
            if (at) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(at) });
            route.fulfill({ status: p === '/api/maintenance' ? 200 : 404, contentType: 'application/json', body: '{"maintenance":false}' });
        });
        await sw.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await sw.addInitScript(({ id, name }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
        }, VIEWER);
        await sw.goto(base + '/#/watchparty?host=Hosty&anime=21');
        await idle(sw, 3000);
        if (await sw.locator('button:has-text("Join Watch Party")').count()) {
            await sw.locator('button:has-text("Join Watch Party")').first().click();
            await sw.waitForTimeout(1000);
            await sw.locator('#wp-follow').check().catch(() => {});
            if (await sw.locator('#wp-bg-open').count()) await sw.click('#wp-bg-open');
            await sw.waitForFunction(() => !!localStorage.getItem('aniroll_joined_party'), null, { timeout: 8000 }).catch(() => {});
        }
        const bgSync = await sw.evaluate(() => JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.bgSync);
        await sw.evaluate(() => {
            Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
            Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
        });
        parties[101] = { hostName: 'Hosty', mediaId: 101, mediaTitle: 'Next Show', active: true, members: [], hostProgress: 0, startedAt: Date.now(), startEp: 0,
            evening: [{ mediaId: 21, mediaTitle: 'One Piece', coverImage: '', members: [{ name: VIEWER.name, avatar: '' }, { name: 'Kim', avatar: '' }] }] };
        parties.first = { hostName: 'Hosty', mediaId: 21, mediaTitle: 'One Piece', active: false, next: 101, members: [] };
        const followSaved = await sw.evaluate(() => JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.follow);
        await sw.waitForFunction(() => JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.mediaId === 101, null, { timeout: 10000 }).catch(() => {});
        const moved = await sw.evaluate(() => ({ joined: JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null'),
            asked: /moves on/i.test(document.querySelector('#modal-container')?.innerText || '') }));
        const joinedNext = joins.find(j => /\/101\/join$/.test(j.url));
        check('watch party follow: a guest who ticked "Come along" moves to the next show without being asked, tab hidden and no background sync too',
            followSaved === true && bgSync === false && moved.joined?.mediaId === 101 && moved.joined.follow === true && !moved.asked
            && joins[0]?.body?.follow === true && joinedNext?.body?.follow === true, { followSaved, bgSync, moved, joins: joins.map(j => ({ url: j.url.split('/api/')[1], follow: j.body?.follow })) });
        await sw.close();
    }

    // A "Come along" guest stays when our server is briefly down (a deploy), and when they come back after the
    // switch's pointer expired (laptop shut over an hour): the host's running party still lists them, so they move there
    {
        const sw = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        sw.on('pageerror', e => errors.push(`watch party follow, gone: ${e.message}`));
        let mode = 'up';
        const first = { ...party, hostName: 'Hosty', hostKey: undefined, active: true, members: [], hostProgress: 3 };
        const next = { hostName: 'Hosty', mediaId: 101, mediaTitle: 'Next Show', active: true, members: [{ name: VIEWER.name, avatar: '', follow: true }],
            hostProgress: 0, startedAt: Date.now(), startEp: 0, evening: [] };
        await sw.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
        await sw.route(`${base}/api/**`, route => {
            const p = new URL(route.request().url()).pathname;
            if (!p.startsWith('/api/party/')) return route.fulfill({ status: p === '/api/maintenance' ? 200 : 404, contentType: 'application/json', body: '{"maintenance":false}' });
            if (mode === 'down') return route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' });
            const id = p.match(/^\/api\/party\/[^/]+\/(\d+)/)?.[1];
            const at = mode === 'up' ? first : (id === '101' || !id ? next : null);
            if (p.endsWith('/events')) return route.fulfill({ status: at ? 200 : 404, contentType: 'text/event-stream', body: at ? `retry: 500\ndata: ${JSON.stringify(at)}\n\n` : '' });
            route.fulfill({ status: at ? 200 : 404, contentType: 'application/json', body: JSON.stringify(at || { active: false }) });
        });
        await sw.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await sw.addInitScript(({ id, name }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
        }, VIEWER);
        await sw.goto(base + '/#/watchparty?host=Hosty&anime=21');
        await idle(sw, 3000);
        if (await sw.locator('button:has-text("Join Watch Party")').count()) {
            await sw.locator('button:has-text("Join Watch Party")').first().click();
            await sw.waitForTimeout(1000);
            await sw.locator('#wp-follow').check().catch(() => {});
            if (await sw.locator('#wp-bg-open').count()) await sw.click('#wp-bg-open');
            await sw.waitForFunction(() => !!localStorage.getItem('aniroll_joined_party'), null, { timeout: 8000 }).catch(() => {});
        }
        const looked = () => sw.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        const joined = () => sw.evaluate(() => JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null'));
        const before = await joined();
        mode = 'down';
        for (let i = 0; i < 4; i++) { await looked(); await sw.waitForTimeout(400); }
        const afterDown = await joined();
        mode = 'gone';
        for (let i = 0; i < 4; i++) { await looked(); await sw.waitForTimeout(400); }
        await sw.waitForFunction(() => JSON.parse(localStorage.getItem('aniroll_joined_party') || 'null')?.mediaId === 101, null, { timeout: 8000 }).catch(() => {});
        const afterGone = await joined();
        check('watch party follow: a "Come along" guest stays through a server outage and finds the party after the switch pointer expired',
            before?.follow === true && afterDown?.mediaId === before.mediaId && afterDown.mediaId !== 101 && afterGone?.mediaId === 101,
            { afterDown: afterDown && { mediaId: afterDown.mediaId, follow: afterDown.follow }, afterGone: afterGone && { mediaId: afterGone.mediaId } });
        await sw.close();
    }

    // Home's Watch Party button picks from every list, like Switch anime: a show from Planning goes on Watching
    {
        const fp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        fp.on('pageerror', e => errors.push(`watch party button: ${e.message}`));
        const saves = [];
        let created = null;
        await fp.route('https://graphql.anilist.co/**', route => {
            const body = route.request().postDataJSON();
            if (/SaveMediaListEntry/.test(body?.query || '')) saves.push(body.variables);
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(body)) });
        });
        await fp.route(`${base}/api/**`, route => {
            const p = new URL(route.request().url()).pathname;
            if (route.request().method() === 'PUT' && /^\/api\/party\/[^/]+\/\d+$/.test(p)) {
                created = p;
                return route.fulfill({ contentType: 'application/json', body: '{"hostKey":"k","active":true,"members":[]}' });
            }
            route.fulfill({ status: p === '/api/maintenance' ? 200 : 404, contentType: 'application/json', body: '{"maintenance":false}' });
        });
        await fp.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await fp.addInitScript(({ id, name }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
        }, VIEWER);
        await fp.goto(base + '/#/');
        await fp.waitForSelector('.wp-fab', { timeout: 8000 }).catch(() => {});
        // The button floats in with an animation that never settles for Playwright's click: clicked in the page
        await fp.evaluate(() => document.querySelector('.wp-fab')?.click());
        await fp.waitForSelector('.wp-picker-tabs .tab-btn', { timeout: 5000 }).catch(() => {});
        const tabs = await fp.evaluate(() => [...document.querySelectorAll('.wp-picker-tabs .tab-btn')].map(b => b.textContent.replace(/ \(\d+\)$/, '')));
        await fp.evaluate(() => [...document.querySelectorAll('.wp-picker-tabs .tab-btn')].find(b => /^Planning/.test(b.textContent))?.click());
        const pickedStatus = await fp.evaluate(() => document.querySelector('.wp-picker-card')?.dataset.status);
        await fp.evaluate(() => document.querySelector('.wp-picker-card')?.click());
        await fp.waitForFunction(() => /#\/watchparty/.test(location.hash), null, { timeout: 8000 }).catch(() => {});
        check('watch party button: picks from every list; a show from Planning goes on Watching and the party starts',
            tabs[0] === 'Watching' && tabs.includes('Planning') && pickedStatus === 'PLANNING' && saves.some(v => v.status === 'CURRENT') && !!created, { tabs, pickedStatus, saves, created });
        await fp.close();
    }

    // Kick and undo: the host removes a member who forgot to leave; a guest whose list a party moved while
    // they were away gets a toast on start, the dialog, and the undo puts the entry back and deletes the posts
    {
        const kp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        kp.on('pageerror', e => errors.push(`watch party kick/undo: ${e.message}`));
        const hosted = { hostName: VIEWER.name, hostKey: 'k', mediaId: 21, mediaTitle: 'One Piece', active: true, hostProgress: 5, hostProgressAt: Date.now(),
            startedAt: Date.now(), startEp: 2, coverImage: '', members: [{ name: 'Forgetful', id: 77, avatar: '', progress: 5 }] };
        const undoItems = [{ mediaId: 21, title: 'One Piece', cover: '', host: 'Hosty', joinedAt: Date.now() - 3600e3, lastAt: Date.now() - 600e3,
            until: Date.now() + 23 * 3600e3, before: { exists: true, status: 'PLANNING', progress: 1, repeat: 0, startedAt: null, completedAt: null },
            after: 99999, kicked: false, missed: { from: 3, to: 5 }, offer: true }];
        const kicks = [];
        const marks = [];
        const gql = [];
        await kp.route('https://graphql.anilist.co/**', route => {
            const body = route.request().postDataJSON();
            gql.push(body);
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(body)) });
        });
        await kp.route(`${base}/api/**`, route => {
            const req = route.request();
            const p = new URL(req.url()).pathname;
            if (p === '/api/parties/undo') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: undoItems }) });
            if (p.startsWith('/api/parties/undo/')) {
                marks.push({ path: p, ...req.postDataJSON() });
                return route.fulfill({ contentType: 'application/json', body: '{"items":[]}' });
            }
            if (p.endsWith('/kick')) {
                kicks.push({ key: req.headers()['x-host-key'], ...req.postDataJSON() });
                hosted.members = [];
                hosted.kicked = [{ name: 'Forgetful', at: Date.now() }];
                return route.fulfill({ contentType: 'application/json', body: JSON.stringify(hosted) });
            }
            if (p.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: `retry: 60000\ndata: ${JSON.stringify(hosted)}\n\n` });
            if (p === '/api/parties/mine' || p.startsWith('/api/party/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(hosted) });
            route.fulfill({ status: p === '/api/maintenance' ? 200 : 404, contentType: 'application/json', body: '{"maintenance":false}' });
        });
        await kp.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await kp.addInitScript(({ id, name }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
            localStorage.setItem('aniroll_watchparty', JSON.stringify({ hostName: name, mediaId: 21, hostKey: 'k', mediaTitle: 'One Piece', startEp: 2 }));
        }, VIEWER);
        await kp.goto(base + `/#/watchparty?host=${VIEWER.name}&anime=21`);
        await kp.waitForSelector('[data-kick="Forgetful"]', { timeout: 8000 }).catch(() => {});
        await kp.evaluate(() => document.querySelector('[data-kick="Forgetful"]')?.click());
        await kp.waitForSelector('#modal-confirm', { timeout: 3000 }).catch(() => {});
        await kp.evaluate(() => document.getElementById('modal-confirm')?.click());
        await kp.waitForFunction(() => !document.querySelector('[data-kick="Forgetful"]'), null, { timeout: 3000 }).catch(() => {});
        const leftIn = await kp.evaluate(() => !!document.querySelector('[data-kick="Forgetful"]'));
        check('watch party: the host removes a member (× and confirm), with the host key',
            kicks.length === 1 && kicks[0].name === 'Forgetful' && kicks[0].key === 'k' && !leftIn, { kicks, leftIn });

        // On start: the toast offers the undo, Review opens the dialog
        const review = kp.locator('.toast-action:has-text("Review")');
        await review.first().waitFor({ timeout: 6000 }).catch(() => {});
        const toastText = await kp.evaluate(() => document.getElementById('toast-container')?.innerText || '');
        await kp.evaluate(() => [...document.querySelectorAll('.toast-action')].find(b => b.textContent === 'Review')?.click());
        await kp.waitForSelector('.wp-undo-item', { timeout: 4000 }).catch(() => {});
        const dialog = await kp.evaluate(() => document.querySelector('#modal-container .modal-content')?.innerText.replace(/\s+/g, ' ') || '');
        if (process.env.E2E_SHOT) await kp.locator('#modal-container .modal-content').screenshot({ path: process.env.E2E_SHOT.replace(/\.png$/, '-undo.png') }).catch(() => {});
        gql.length = 0;
        await kp.evaluate(() => document.querySelector('[data-undo="21"]')?.click());
        await kp.waitForFunction(() => /back the way it was/.test(document.getElementById('toast-container')?.innerText || ''), null, { timeout: 6000 }).catch(() => {});
        const save = gql.find(b => /SaveMediaListEntry/.test(b.query || ''));
        const askedPosts = gql.find(b => /activities\(userId/.test(b.query || ''));
        check('watch party undo: offered on start for steps while away, the dialog says before and after',
            /moved One Piece to episode 5/.test(toastText) && /Moved while you were away: episode 3 → 5/.test(dialog) && /Before: Planning, episode 1/.test(dialog),
            { toastText, dialog: dialog.slice(0, 300) });
        check('watch party undo: the entry goes back (status, episode, dates), the posts since joining are looked up, the server is told',
            save?.variables?.status === 'PLANNING' && save.variables.progress === 1 && save.variables.startedAt?.year === null
            && askedPosts?.variables?.mediaId === 21 && askedPosts.variables.since === Math.floor(undoItems[0].joinedAt / 1000) - 60
            && marks.some(m => m.path === '/api/parties/undo/21' && m.action === 'done'),
            { save: save?.variables, posts: askedPosts?.variables, marks });
        await kp.close();
    }

    };

    groups.discover = async () => {
    // What came from comparing notes with a friend's app: shows from Planning that start soon (Home), format
    // chips (My List), studios as cards with a page of their own and related shows as covers (detail)
    const nx = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    nx.on('pageerror', e => errors.push(`new pieces: ${e.message}`));
    await nx.route('https://graphql.anilist.co/**', route => {
        const answer = respond(route.request().postDataJSON());
        // The mock has every show airing and every show on TV: one planned show premieres in 8 days, one is a movie
        for (const list of answer.data?.MediaListCollection?.lists || []) {
            if (list.status === 'PLANNING' && list.entries[0]) {
                Object.assign(list.entries[0].media, { status: 'NOT_YET_RELEASED', nextAiringEpisode: { episode: 1, airingAt: Math.floor(Date.now() / 1000) + 8 * 86400 + 3600, timeUntilAiring: 8 * 86400 + 3600 } });
            }
            if (list.status === 'CURRENT' && list.entries[1]) list.entries[1].media.format = 'MOVIE';
        }
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer) });
    });
    await nx.route(`${base}/api/**`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"maintenance":false}' }));
    await nx.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await nx.addInitScript(({ id, name }) => {
        localStorage.setItem('aniroll_token', 'e2e-token');
        localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
        localStorage.setItem('aniroll_user_ts', String(Date.now()));
        localStorage.setItem('aniroll_seen_changes', '9999');
    }, VIEWER);
    const nxGo = async (hash) => { await nx.evaluate(h => { localStorage.removeItem('aniroll_req_times'); location.hash = h; }, hash); await idle(nx, 2500); };
    await nx.goto(base + '/#/');
    await idle(nx, 3000);
    const soon = await nx.evaluate(() => ({ shown: !document.getElementById('starting-soon')?.hidden,
        text: document.querySelector('#starting-soon-row .starting-soon-when')?.textContent.replace(/\s+/g, ' ').trim() }));
    check('home: a planned show that premieres soon, with its date', soon.shown && /^Episode 1 in 8d/.test(soon.text || ''), soon);
    // The countdown widget (Material 3): the cover, the ring, when it airs; the last hour counts seconds
    const clock = await nx.evaluate(() => {
        const w = document.querySelector('.m3-widget-clock');
        return w && { cover: !!w.querySelector('.m3-clock-cover'), ring: w.querySelector('.m3-clock-ring-fill')?.style.strokeDashoffset,
            when: w.querySelector('.m3-clock-when')?.textContent, chip: !!w.querySelector('.m3-clock-chip'), num: w.querySelector('.m3-widget-clock-num')?.textContent };
    });
    check('home: the countdown widget shows the cover, a ring and when it airs', !clock || (clock.cover && clock.ring && /, \d/.test(clock.when || '') && /\d/.test(clock.num || '')), clock);

    // Nothing being watched airs any more: the countdown on Home turns to the next premiere from Planning
    const quiet = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    quiet.on('pageerror', e => errors.push(`premiere countdown: ${e.message}`));
    await quiet.route('https://graphql.anilist.co/**', route => {
        const answer = respond(route.request().postDataJSON());
        for (const list of answer.data?.MediaListCollection?.lists || []) {
            if (list.status === 'PLANNING' && list.entries[0]) {
                Object.assign(list.entries[0].media, { status: 'NOT_YET_RELEASED', nextAiringEpisode: { episode: 1, airingAt: Math.floor(Date.now() / 1000) + 3 * 86400, timeUntilAiring: 3 * 86400 } });
            }
            if (list.status === 'CURRENT') for (const e of list.entries) Object.assign(e.media, { status: 'FINISHED', nextAiringEpisode: null });
        }
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer) });
    });
    await quiet.route(`${base}/api/**`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"maintenance":false}' }));
    await quiet.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await quiet.addInitScript(({ id, name }) => {
        localStorage.setItem('aniroll_token', 'e2e-token');
        localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
        localStorage.setItem('aniroll_user_ts', String(Date.now()));
        localStorage.setItem('aniroll_seen_changes', '9999');
    }, VIEWER);
    await quiet.goto(base + '/#/');
    await idle(quiet, 3500);
    const premiereClock = await quiet.evaluate(() => {
        const w = document.querySelector('.m3-widget-clock');
        return { label: w?.querySelector('.m3-widget-label')?.textContent, num: w?.querySelector('.m3-widget-clock-num')?.textContent.replace(/\s+/g, ''),
            sub: w?.querySelector('.m3-widget-sub')?.textContent };
    });
    check('home: nothing airing, the countdown shows the next premiere from Planning',
        /^Starts in( Premiere)?$/.test(premiereClock.label || '') && /^[23]d\d\dh$/.test(premiereClock.num || '') && /· Ep 1$/.test(premiereClock.sub || ''), premiereClock);
    await quiet.close();

    await nxGo('#/list');
    const chips = await nx.evaluate(() => Object.fromEntries([...document.querySelectorAll('#list-formats [data-format]')].map(b => [b.dataset.format, !b.hidden])));
    const count = () => nx.evaluate(() => document.querySelectorAll('#list-content [data-media-id]').length);
    const all = await count();
    await nx.click('#list-formats [data-format="MOVIE"]');
    const movies = await count();
    await nx.click('#list-formats [data-format="MOVIE"]');
    const again = await count();
    check('my list: format chips only for formats on the list; one filters, clicked again shows all',
        chips.TV && chips.MOVIE && !chips.OVA && movies === 1 && all > 1 && again === all, { chips, all, movies, again });

    await nxGo('#/anime/101/full');
    await nx.waitForSelector('.detail-related-item[data-open]', { timeout: 8000 }).catch(() => {});
    const detail = await nx.evaluate(() => ({ studios: [...document.querySelectorAll('.detail-studio')].map(a => a.getAttribute('href')),
        related: document.querySelectorAll('.detail-related-item[data-open]').length }));
    check('detail: studios as cards that open their page, related shows as covers',
        detail.studios.length > 0 && detail.studios.every(h => /^#\/studio\/\d+$/.test(h)) && detail.related > 0, detail);
    await nx.click('.detail-studio');
    await idle(nx, 2500);
    const studio = await nx.evaluate(() => ({ hash: location.hash, title: document.getElementById('studio-title')?.textContent.trim(),
        cards: document.querySelectorAll('#studio-grid .media-card').length, discover: document.querySelector('.nav-links [data-page="discover"]')?.classList.contains('active') }));
    // From the side panel: the studio page opens and the panel goes
    await nx.evaluate(() => window.__openDetailPanel(101));
    await idle(nx, 2500);
    await nx.click('#detail-panel-overlay .detail-studio');
    await idle(nx, 2000);
    const fromPanel = await nx.evaluate(() => ({ hash: location.hash, panelOpen: document.getElementById('detail-panel-overlay').classList.contains('open') }));
    check('detail panel: a studio card opens the studio page and closes the panel', /^#\/studio\//.test(fromPanel.hash) && !fromPanel.panelOpen, fromPanel);
    check('studio page: its name and its anime, under Discover', /^#\/studio\/\d+$/.test(studio.hash) && !!studio.title && studio.cards > 0 && studio.discover, studio);
    await nx.close();

    };

    // Jellyfin player. A page logged in to AniList and to Jellyfin (a friend's sign-in, not an API key)
    async function playerPage(jellyfinUp, signedIn = true, jfMock = {}, pageOpts = {}) {
        const p = await browser.newPage({ viewport: { width: 1280, height: 800 }, ...pageOpts });
        const pageErrors = [];
        p.on('pageerror', e => pageErrors.push(e.message));
        p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) pageErrors.push(m.text()); });
        const saves = [];
        await p.route('https://graphql.anilist.co/**', route => {
            const body = route.request().postDataJSON();
            if (/^\s*mutation/.test(body.query) && /SaveMediaListEntry/.test(body.query)) saves.push(body.variables);
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(body)) });
        });
        await p.route(`${base}/api/**`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"maintenance":false,"configured":false}' }));
        // An empty account (per-show tracks and the upload go there)
        await p.route(`${base}/api/me/state`, route => route.fulfill({ contentType: 'application/json', body: route.request().method() === 'GET' ? '{"state":{}}' : '{"ok":true}' }));
        await p.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        // The stack switched off: every request to Jellyfin fails the way a dead host does
        const calls = jellyfinUp ? await mockJellyfin(p, jfMock) : [];
        if (!jellyfinUp) await p.route(`${JF_URL}/**`, route => route.abort('connectionrefused'));
        await p.addInitScript(({ id, name, jf }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
            for (const [k, v] of Object.entries(jf)) localStorage.setItem(k, v);
        }, { ...VIEWER, jf: signedIn ? JF_STORAGE : {} });
        return { p, pageErrors, saves, calls };
    }

    // The player's checks in four parts of similar length that run side by side (each on pages of its own)
    groups.player = [async () => {
    // Watch Party: "Play episode N" right on the party page — the one after the host's counter
    {
        const { p, pageErrors } = await playerPage(true);
        const party = { hostName: 'Hosty', mediaId: 101, mediaTitle: 'Show', active: true, members: [], hostProgress: 1, startedAt: Date.now(), startEp: 0 };
        await p.route(`${base}/api/party/**`, route => route.request().url().endsWith('/events')
            ? route.fulfill({ contentType: 'text/event-stream', body: `retry: 1000\ndata: ${JSON.stringify(party)}\n\n` })
            : route.fulfill({ contentType: 'application/json', body: JSON.stringify(party) }));
        await p.goto(base + '/#/watchparty?host=Hosty&anime=101');
        await p.waitForSelector('.wp-play', { timeout: 8000 }).catch(() => {});
        const play = await p.evaluate(() => {
            const a = document.querySelector('.wp-play');
            return a ? { href: a.getAttribute('href'), text: a.textContent.trim(), episodes: !!document.querySelector('.wp-episodes') } : null;
        });
        check('watch party: Play the episode the group watches next, straight from the party', /^#\/play\/\d+\/2$/.test(play?.href || '')
            && /Play episode 2/.test(play.text) && play.episodes && !pageErrors.length, { play, pageErrors });
        await p.close();
    }

    // Discord status: Settings shows the three steps (a stand-in for the extension answers here), and once it
    // is on, the player's episode goes out with its time left, paused without it, and a link to the show
    {
        const { p, pageErrors } = await playerPage(true);
        await p.addInitScript(({ extension, helperVersion }) => {
            window.__activities = [];
            window.addEventListener('message', (e) => {
                const m = e.data;
                if (m?.aniroll !== 'presence') return;
                if (m.type === 'activity') window.__activities.push(m.activity);
                window.postMessage({ aniroll: 'presence-ext', type: 'status', extension, helper: true, helperVersion, helperAuto: true, discord: true }, location.origin);
            });
        }, { extension: EXTENSION, helperVersion: HELPER });
        await p.goto(base + '/#/settings?tab=discord');
        await p.waitForSelector('.dc-step.is-done', { timeout: 5000 }).catch(() => {});
        const steps = await p.evaluate(() => [...document.querySelectorAll('.dc-step')].map(s => s.classList.contains('is-done')));
        const helperTitle = await p.evaluate(() => document.querySelectorAll('.dc-step-title')[1]?.textContent || '');
        const remove = await p.evaluate(() => [...document.querySelectorAll('.dc-remove')].at(-1)?.querySelector('code')?.textContent || '');
        await p.click('#dc-toggle').catch(() => {});
        const stored = await p.evaluate(() => localStorage.getItem('aniroll_discord'));
        await p.goto(base + '/#/play/101/3');
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        await p.evaluate(() => document.getElementById('player-video').play().catch(() => {}));
        await p.waitForFunction(() => window.__activities.some(a => a?.timestamps), null, { timeout: 5000 }).catch(() => {});
        const playingNow = await p.evaluate(() => window.__activities.filter(a => a?.timestamps).at(-1));
        await p.evaluate(() => document.getElementById('player-video').pause());
        await p.waitForTimeout(800); // the app's Discord activity follows pause after a delay of its own: a time the test must let pass
        const paused = await p.evaluate(() => window.__activities.at(-1));
        // On Home, away from any show: still a link, to the site itself
        await p.evaluate(() => { location.hash = '#/'; });
        await p.waitForFunction(() => window.__activities.at(-1)?.details === 'Browsing', null, { timeout: 5000 }).catch(() => {});
        const browsing = await p.evaluate(() => window.__activities.at(-1));
        // Rolling: the member list shows "Rolling for an anime" instead of "AniRoll"
        await p.evaluate(() => { location.hash = '#/roll'; });
        await p.waitForFunction(() => window.__activities.at(-1)?.details === 'Rolling for an anime', null, { timeout: 5000 }).catch(() => {});
        const rolling = await p.evaluate(() => window.__activities.at(-1));
        check('discord: rolling shows in the member list, with a link', rolling?.status_display_type === 2 && rolling.buttons?.length >= 1, rolling);
        check('discord: on Home, without a show, the status links to the site', browsing?.details === 'Browsing' && browsing.buttons?.length === 1
            && browsing.buttons[0].url === 'https://aniroll.app' && browsing.buttons[0].label === 'Try AniRoll', browsing);
        check('discord: Settings ticks the steps, tells how to remove it, the switch turns it on; the episode with time left, paused without, a link to the show',
            steps.length === 3 && steps.every(Boolean) && helperTitle.includes(`${HELPER} · updates itself`) && stored === 'on' && /uninstall\.sh \| sh$/.test(remove)
            && playingNow?.name === `AniRoll: ${playingNow?.details}`
            && playingNow?.type === 3 && /^Episode 3( of \d+)?$/.test(playingNow.state || '') && playingNow.details?.length >= 2
            && playingNow.timestamps.end > playingNow.timestamps.start && /^https:\/\/aniroll\.app\/a\/\d+$/.test(playingNow.buttons?.[0]?.url || '')
            && /Paused$/.test(paused?.state || '') && !paused?.timestamps && !pageErrors.length, { steps, helperTitle, remove, stored, playingNow, paused, pageErrors });
        await p.close();
    }

    // An older helper: pointed out once per version (a note with the way to Settings), and Settings asks
    // for the update in step 2
    {
        const { p, pageErrors } = await playerPage(true);
        await p.addInitScript(() => {
            localStorage.setItem('aniroll_discord', 'on');
            window.addEventListener('message', (e) => {
                if (e.data?.aniroll !== 'presence') return;
                window.postMessage({ aniroll: 'presence-ext', type: 'status', extension: '1.0.1', helper: true, helperVersion: '1.0.0', discord: true }, location.origin);
            });
        });
        await p.goto(base + '/#/home');
        await p.waitForSelector('.toast', { timeout: 5000 }).catch(() => {});
        const first = await p.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.textContent).join('|'));
        await p.reload();
        await p.waitForTimeout(1500); // nothing may show after the reload: a negative result needs the time to pass
        const again = await p.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.textContent).join('|'));
        // The Chrome Web Store has the newest version by now: Settings sends there instead of the download
        await p.route(`${base}/api/discord/store`, route => route.fulfill({ contentType: 'application/json', body: '{"chrome":"1.0.2"}' }));
        await p.goto(base + '/#/settings?tab=discord');
        await p.waitForSelector('.dc-step a[href*="chromewebstore.google.com"]', { timeout: 5000 }).catch(() => {});
        await p.waitForSelector('.dc-step', { timeout: 5000 }).catch(() => {});
        await until(p, () => document.querySelectorAll('.dc-step-title')[1]?.textContent);
        const step = await p.evaluate(() => ({ title: document.querySelectorAll('.dc-step-title')[1]?.textContent || '', done: document.querySelectorAll('.dc-step')[1]?.classList.contains('is-done'),
            extTitle: document.querySelectorAll('.dc-step-title')[0]?.textContent || '', extDone: document.querySelectorAll('.dc-step')[0]?.classList.contains('is-done'),
            store: !!document.querySelector('.dc-step a[href*="chromewebstore.google.com"]'), zip: !!document.querySelector('.dc-step a[href$=".zip"]') }));
        check('discord: an older extension and helper are pointed out once, Settings asks to set both up again, from the Chrome Web Store once it has the newest',
            /update for the browser extension and its helper/.test(first) && !/update for/.test(again) && /update for the helper \(1\.0\.0 → /.test(step.title) && !step.done
            && /update for the extension \(1\.0\.1 → /.test(step.extTitle) && !step.extDone && step.store && !step.zip && !pageErrors.length,
            { first, again, step, pageErrors });
        await p.close();
    }

    // Windows: the helper is set up with a line for PowerShell (no .exe any more), and the .exe helper of
    // 1.0.x counts as old there
    {
        const { p, pageErrors } = await playerPage(true);
        await p.addInitScript(() => {
            Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36' });
            window.addEventListener('message', (e) => {
                if (e.data?.aniroll !== 'presence') return;
                window.postMessage({ aniroll: 'presence-ext', type: 'status', extension: '1.0.2', helper: true, helperVersion: '1.0.2', discord: true }, location.origin);
            });
        });
        await p.goto(base + '/#/settings?tab=discord');
        await p.waitForSelector('.dc-step', { timeout: 5000 }).catch(() => {});
        await until(p, () => document.querySelectorAll('.dc-step-title')[1]?.textContent);
        const win = await p.evaluate(() => ({ title: document.querySelectorAll('.dc-step-title')[1]?.textContent || '',
            install: document.querySelectorAll('.dc-step')[1]?.querySelector('code')?.textContent || '',
            remove: [...document.querySelectorAll('.dc-remove')].at(-1)?.querySelector('code')?.textContent || '',
            auto: [...document.querySelectorAll('.dc-remove')][0]?.querySelector('code')?.textContent || '', exe: !!document.querySelector('a[href$=".exe"]') }));
        check('discord: Windows sets the helper up with a line for PowerShell and removes it the same way; the .exe helper counts as old',
            win.title.includes(`update for the helper (1.0.2 → ${HELPER_WINDOWS})`) && /^\$env:ANIROLL_AUTO_UPDATE='on'; irm https:\/\/aniroll\.app\/downloads\/discord\/install\.ps1 \| iex$/.test(win.install)
            && win.auto === '& "$env:LOCALAPPDATA\\AniRoll Discord\\aniroll-discord.bat" auto-update on'
            && /uninstall\.ps1 \| iex$/.test(win.remove) && !win.exe && !pageErrors.length, { win, pageErrors });
        await p.close();
    }

    // Ambient light (A), the menu's pages, and "Previously on": episode 8 was last played weeks ago, so episode 9
    // starts with its last moments up to its ending, in a video of its own: no report to Jellyfin about episode 8,
    // nothing saved to AniList, the episode itself waits and then plays
    {
        const { p, pageErrors, saves, calls } = await playerPage(true);
        const reportsBefore = calls.length;
        // The pages share one browser: an episode watched by an earlier check would count as recent
        await p.addInitScript(() => localStorage.removeItem('aniroll_last_watched'));
        // The mock dates every list entry an hour ago; here the list was last touched weeks ago too
        await p.route('https://graphql.anilist.co/**', route => {
            const answer = respond(route.request().postDataJSON());
            const old = (o) => { if (o && typeof o === 'object') for (const k of Object.keys(o)) { if (k === 'updatedAt') o[k] = 1785614400; else old(o[k]); } };
            old(answer);
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer) });
        });
        // …and no cached copy of the show from earlier checks (the cache lives in IndexedDB)
        await p.goto(base + '/move/index.html');
        await p.evaluate(() => new Promise(r => { const q = indexedDB.deleteDatabase('aniroll_cache'); q.onsuccess = q.onerror = q.onblocked = r; }));
        await p.goto(base + '/#/play/101/9');
        await p.waitForSelector('.pl-recap', { timeout: 10000 }).catch(() => {});
        const recap = await p.evaluate(() => ({ kicker: document.querySelector('.pl-recap-kicker')?.textContent, sub: document.querySelector('.pl-recap-sub')?.textContent,
            mainPaused: document.getElementById('player-video').paused }));
        await p.waitForFunction(() => { const v = document.querySelector('.pl-recap-video'); return v && v.currentTime > 2; }, null, { timeout: 8000 }).catch(() => {});
        await p.keyboard.press('ArrowRight'); // the player's keys sleep during the recap
        // Its menu: subtitles and quality (audio with a choice); a quality picked there asks both episodes again
        await p.click('.pl-recap-btn[data-act="menu"]').catch(() => {});
        await p.waitForSelector('.pl-recap-menu:not([hidden])', { timeout: 3000 }).catch(() => {});
        const recapMenu = await p.$$eval('.pl-recap-menu .pl-menu-title', els => els.map(e => e.textContent.trim()).join());
        const beforeQ = calls.length;
        await p.click('.pl-recap-menu [data-quality="4000000"]').catch(() => {});
        await p.waitForFunction(() => { const v = document.querySelector('.pl-recap-video'); return v && !v.paused && v.currentTime > 1; }, null, { timeout: 8000 }).catch(() => {});
        await untilTrue(() => calls.slice(beforeQ).some(c => c.type === 'PlaybackInfo'));
        await p.waitForTimeout(800); // the recap stream reloads under the new quality: no state of its own to watch
        const recapQuality = { asked: calls.slice(beforeQ).filter(c => c.type === 'PlaybackInfo').map(c => `${c.item}:${c.bitrate}`).sort().join(),
            kept: await p.evaluate(() => localStorage.getItem('aniroll_player_quality')) };
        await p.evaluate(() => localStorage.removeItem('aniroll_player_quality'));
        // Pause (K) and the buttons for subtitles and full screen
        await p.keyboard.press('k');
        await p.waitForFunction(() => document.querySelector('.pl-recap-btn[data-act="play"]')?.getAttribute('aria-label') === 'Play', null, { timeout: 3000 }).catch(() => {});
        const paused = await p.evaluate(() => ({ paused: document.querySelector('.pl-recap-video').paused,
            label: document.querySelector('.pl-recap-btn[data-act="play"]')?.getAttribute('aria-label'),
            buttons: [...document.querySelectorAll('.pl-recap-btn')].map(b => b.dataset.act).join() }));
        await p.keyboard.press('k');
        const mainTime = await p.evaluate(() => document.getElementById('player-video').currentTime);
        await p.waitForFunction(() => !document.querySelector('.pl-recap'), null, { timeout: 15000 }).catch(() => {});
        await p.waitForFunction(() => !document.getElementById('player-video').paused, null, { timeout: 5000 }).catch(() => {});
        const after = await p.evaluate(() => ({ gone: !document.querySelector('.pl-recap'), playing: !document.getElementById('player-video').paused }));
        const ep8Reports = calls.slice(reportsBefore).filter(c => /^Playing/.test(c.type) && c.body?.ItemId === 'ep8').length;
        check('player: "Previously on" plays episode 8 up to its ending first, keys asleep, its menu picks quality for both, nothing reported or saved for it, then episode 9',
            recap.kicker === 'Previously on' && paused.paused && paused.label === 'Play' && paused.buttons === 'play,subs,menu,fullscreen' && /Subtitles,Quality$/.test(recapMenu)
            && recapQuality.asked === 'ep8:4000000,ep9:4000000' && recapQuality.kept === '4000000' && /^Episode 8 · watched \d+ (days|months) ago$/.test(recap.sub || '') && recap.mainPaused && mainTime < 1
            && after.gone && after.playing && ep8Reports === 0 && !saves.some(s => s.progress === 8) && !pageErrors.length,
            { recap, paused, recapMenu, recapQuality, mainTime, after, ep8Reports, saves, pageErrors });

        // Ambient light: on by default, A switches it off and on, and it is kept
        const amb = await p.evaluate(() => ({ on: document.getElementById('player').classList.contains('has-ambient'), canvas: !!document.querySelector('.pl-ambient') }));
        await p.keyboard.press('a');
        const off = await p.evaluate(() => ({ on: document.getElementById('player').classList.contains('has-ambient'), kept: localStorage.getItem('aniroll_ambient') }));
        await p.keyboard.press('a');
        // The menu: rows open their page, Escape goes back to the main page and then closes
        await p.mouse.move(640, 500);
        await p.click('[data-act="settings"]').catch(() => {});
        await p.click('[data-page="speed"]').catch(() => {});
        const speeds = await p.$$eval('[data-speed]', els => els.map(e => e.textContent.trim()));
        await p.keyboard.press('Escape');
        const backMain = await p.evaluate(() => document.querySelector('.pl-menu')?.dataset.page);
        await p.keyboard.press('Escape');
        const closedMenu = await p.evaluate(() => document.querySelector('.pl-menu')?.hidden);
        check('player: ambient light on, A switches it and keeps it; menu rows open pages, Escape steps back and closes',
            amb.on && amb.canvas && !off.on && off.kept === 'off' && speeds.includes('Normal') && speeds.length >= 4 && backMain === 'main' && closedMenu && !pageErrors.length,
            { amb, off, speeds, backMain, closedMenu, pageErrors });
        // On a 21:9 screen the small canvas, blurred at its own size, is scaled up over the whole player
        await p.setViewportSize({ width: 2560, height: 1080 });
        await p.waitForFunction(() => document.getElementById('player').classList.contains('ambient-bars')
            && document.querySelector('.pl-ambient').getBoundingClientRect().width >= document.getElementById('player').clientWidth - 1, null, { timeout: 5000 }).catch(() => {});
        const wide = await p.evaluate(() => {
            const c = document.querySelector('.pl-ambient').getBoundingClientRect(), r = document.getElementById('player').getBoundingClientRect();
            // The canvas reaches a margin past the player on every side (against a blur that dims the bars' ends)
            const covers = c.left <= r.left + 1 && c.top <= r.top + 1 && c.right >= r.right - 1 && c.bottom >= r.bottom - 1;
            return { bars: document.getElementById('player').classList.contains('ambient-bars'), covers, past: Math.round(r.left - c.left),
                veil: getComputedStyle(document.querySelector('.pl-ambient-veil')).opacity,
                blur: getComputedStyle(document.querySelector('.pl-ambient')).getPropertyValue('--amb-blur') };
        });
        if (process.env.E2E_SHOT) await p.screenshot({ path: process.env.E2E_SHOT });
        check('player: ambient light on 21:9 covers the player from a small blurred canvas, the veil over it',
            wide.bars && wide.covers && wide.past > 0 && wide.past < 400 && wide.veil === '1' && parseFloat(wide.blur) > 0 && parseFloat(wide.blur) < 5, wide);
        await p.close();
    }

    // The connection breaks off mid-episode (js/pages/play.js engine 'error'): one quiet try from the same
    // second, nothing said; a second break within two minutes is shown, and Try again goes on from there too.
    // The break is the video element's own: MEDIA_ERR_NETWORK, as the browser reports a dropped stream
    {
        const { p, pageErrors, calls } = await playerPage(true);
        await p.goto(base + '/#/play/101/3');
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2 && v.duration > 15; }, null, { timeout: 10000 }).catch(() => {});
        await p.click('[data-resume="restart"]', { timeout: 3000 }).catch(() => {});
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 6; return v.play(); }).catch(() => {});
        await p.waitForFunction(() => document.getElementById('player-video').currentTime >= 6, null, { timeout: 5000, polling: 60 }).catch(() => {});
        // stop: a real break stops the picture too; the faked one would play on behind the message
        const drop = (stop = false) => p.evaluate(stop => {
            const v = document.getElementById('player-video');
            if (stop) v.pause();
            const at = v.currentTime;
            Object.defineProperty(v, 'error', { configurable: true, get: () => ({ code: 2, message: '' }) });
            v.dispatchEvent(new Event('error'));
            delete v.error; // the next load starts clean
            return at;
        }, stop);
        const infos = () => calls.filter(c => c.type === 'PlaybackInfo' && c.item === 'ep3');
        // Status text while it reconnects, and whether it ever showed an error
        await p.evaluate(() => {
            const box = document.getElementById('player-status');
            window.__said = [];
            new MutationObserver(() => { if (!box.hidden) window.__said.push({ text: box.textContent.trim(), error: box.classList.contains('error') }); })
                .observe(box, { attributes: true, childList: true, subtree: true });
        });
        const infosBefore = infos().length;
        const droppedAt = await drop();
        await p.waitForFunction(() => document.getElementById('player-status').hidden && !document.getElementById('player-video').paused, null, { timeout: 10000, polling: 60 }).catch(() => {});
        const quiet = await p.evaluate(() => ({ said: window.__said, playing: !document.getElementById('player-video').paused, at: document.getElementById('player-video').currentTime }));
        const asked = infos().slice(infosBefore);
        const askedFrom = asked.length ? asked[asked.length - 1].body.StartTimeTicks / 1e7 : null;
        check('player: the connection breaking off reconnects by itself from the same second, saying only "Reconnecting…"',
            asked.length === 1 && Math.abs(askedFrom - droppedAt) < 1 && quiet.playing && quiet.at >= droppedAt - 1
            && quiet.said.length > 0 && quiet.said.every(s => !s.error && /Reconnecting/.test(s.text)), { droppedAt, askedFrom, asked: asked.length, ...quiet });

        // Again within two minutes: said at once, and Try again goes on from there
        const infosBeforeSecond = infos().length;
        const secondAt = await drop(true);
        await p.waitForSelector('#player-status.error [data-retry]', { timeout: 5000 }).catch(() => {});
        const shown = await p.evaluate(() => ({ error: document.getElementById('player-status').classList.contains('error'),
            text: document.querySelector('#player-status .player-error-text')?.textContent || '' }));
        const askedOnError = infos().length - infosBeforeSecond;
        await p.click('#player-status [data-retry]').catch(() => {});
        await p.waitForFunction(() => document.getElementById('player-status').hidden, null, { timeout: 10000, polling: 60 }).catch(() => {});
        const retried = infos().slice(infosBeforeSecond);
        const retriedFrom = retried.length ? retried[retried.length - 1].body.StartTimeTicks / 1e7 : null;
        const after = await p.evaluate(() => ({ hidden: document.getElementById('player-status').hidden, at: document.getElementById('player-video').currentTime }));
        check('player: a second break within two minutes is shown at once; Try again goes on from the same second',
            shown.error && /connection to the server broke off/i.test(shown.text) && askedOnError === 0
            && retried.length === 1 && Math.abs(retriedFrom - secondAt) < 1 && after.hidden && after.at >= secondAt - 1 && !pageErrors.length,
            { secondAt, shown, askedOnError, retried: retried.length, retriedFrom, after, pageErrors });
        await p.close();
    }

    // Songs: the opening named as the intro starts, the episode's songs in the menu, and "What's this song?":
    // 12 s of the video's sound, only a signature goes to our server, the answer as a card with links
    {
        const { p, pageErrors } = await playerPage(true);
        await p.route(`${base}/api/songs/themes/101`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ themes: [
            { type: 'OP', n: 1, title: 'First Song', artist: 'Singer A', episodes: '1-12' },
            { type: 'OP', n: 2, title: 'Later Song', artist: 'Singer C', episodes: '13-24' },
            { type: 'ED', n: 1, title: 'End Song', artist: 'Singer B', episodes: null },
        ] }) }));
        let asked = null;
        await p.route(`${base}/api/songs/identify`, route => {
            asked = { body: route.request().postDataJSON(), auth: route.request().headers().authorization };
            route.fulfill({ contentType: 'application/json', body: JSON.stringify({ song: { title: 'buddy', artist: 'kensuke ushio',
                cover: '', shazam: 'https://www.shazam.com/track/1/buddy', youtube: 'https://music.youtube.com/search?q=buddy', spotify: '' } }) });
        });
        await p.goto(base + '/#/play/101/3');
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        // Episode 3 stopped part-way before: start over
        await p.click('[data-resume="restart"]', { timeout: 3000 }).catch(() => {});
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.muted = false; v.volume = 1; v.currentTime = 1; return v.play(); }).catch(() => {});
        await p.waitForFunction(() => !document.querySelector('.pl-song')?.hidden, null, { timeout: 5000 }).catch(() => {});
        const opening = await p.evaluate(() => document.querySelector('.pl-song')?.innerText.replace(/\s+/g, ' ').trim());
        await p.mouse.move(640, 400);
        await p.click('[data-act="settings"]');
        const row = await p.evaluate(() => document.querySelector('.pl-menu [data-page="songs"]')?.innerText.replace(/\s+/g, ' ').trim());
        await p.click('.pl-menu [data-page="songs"]');
        const list = await p.evaluate(() => [...document.querySelectorAll('.pl-menu-song')].map(b => b.innerText.replace(/\s+/g, ' ').trim()));
        const menuIdentify = await p.evaluate(() => !!document.querySelector('.pl-menu [data-identify]'));
        await p.keyboard.press('Escape');
        // From the start again: menus are slow under load, and 12 s from late in the clip would run into its end
        await p.evaluate(() => { document.getElementById('player-video').currentTime = 1; });
        await p.click('[data-act="identify"]');
        const listeningNow = await p.evaluate(() => /listening/i.test(document.querySelector('.pl-song')?.innerText || ''));
        // 12 s of sound, recorded in real time: on a busy machine the clip stalls and it takes longer
        await p.waitForFunction(() => /buddy/.test(document.querySelector('.pl-song')?.innerText || ''), null, { timeout: 40000, polling: 100 }).catch(() => {});
        const card = await p.evaluate(() => ({ text: document.querySelector('.pl-song')?.innerText.replace(/\s+/g, ' ').trim(),
            links: [...document.querySelectorAll('.pl-song a.pl-song-link')].map(a => a.textContent) }));
        check('player songs: the opening named as the intro starts, the episode\'s songs in the menu (not the later opening)',
            /Opening/i.test(opening || '') && /First Song/.test(opening) && /Singer A/.test(opening)
            && row === 'Songs OP · ED ›' && list.length === 2 && /^OP First Song Singer A$/.test(list[0]) && /^ED End Song Singer B$/.test(list[1]),
            { opening, row, list });
        check('player songs: What\'s this song? (its own button, also in the menu) listens, sends only a signature with the spot, shows the answer with links',
            menuIdentify && listeningNow && /^data:audio\/vnd\.shazam\.sig;base64,/.test(asked?.body?.uri || '') && asked.body.samplems === 12000
            && asked.body.media === 101 && asked.body.episode === 3 && asked.body.at >= 1 && asked.auth === 'Bearer e2e-token'
            && !('audio' in asked.body) && /Recognized/i.test(card.text) && /buddy/.test(card.text) && card.links.join() === 'Shazam,YouTube Music'
            && !pageErrors.length, { listeningNow, asked: asked && { ...asked.body, uri: asked.body.uri?.slice(0, 50) }, card, pageErrors });
        await p.close();
    }

    // A finger on the picture: a double tap on the right goes 10 s forward, on the left back (a further quick
    // tap 10 s more), in the middle fullscreen; none of them pauses or plays
    {
        const { p, pageErrors } = await playerPage(true, true, {}, { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });
        await p.goto(base + '/#/play/101/3');
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2 && v.duration > 15; }, null, { timeout: 10000 }).catch(() => {});
        // (episode 3 asks where to go on first)
        await p.click('[data-resume="continue"]', { timeout: 3000 }).catch(() => {});
        await until(p, () => !document.querySelector('.pl-resume'));
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.pause(); v.currentTime = 2; });
        const box = await p.$eval('#player-video', v => { const r = v.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
        // Taps dispatched in the page, back to back: under load, taps sent one by one from here can arrive
        // further apart than a person's double tap
        const taps = async (at, n) => {
            await p.evaluate(({ at, n }) => {
                const v = document.getElementById('player-video');
                const r = v.getBoundingClientRect();
                const pos = { clientX: r.x + r.width * at, clientY: r.y + r.height / 2, bubbles: true };
                for (let i = 0; i < n; i++) {
                    v.dispatchEvent(new PointerEvent('pointerup', { ...pos, pointerType: 'touch' }));
                    v.dispatchEvent(new MouseEvent('click', pos));
                }
            }, { at, n });
            await p.waitForTimeout(500); // a double tap is told from a single one by the player's own tap timer
        };
        const doubleTap = (at) => taps(at, 2);
        const state = () => p.evaluate(() => ({ t: Math.round(document.getElementById('player-video').currentTime), paused: document.getElementById('player-video').paused,
            osd: document.querySelector('.pl-osd:not([hidden])')?.textContent || '', full: !!document.fullscreenElement }));
        await doubleTap(0.85);
        const fwd = await state();
        await doubleTap(0.15);
        const back = await state();
        await p.evaluate(() => { document.getElementById('player-video').currentTime = 15; });
        await p.waitForTimeout(400); // the taps add up inside the player's own window: a gap is what the test needs
        await taps(0.15, 3);
        const more = await state();
        check('player: double tap with a finger, right +10 s, left −10 s, a third tap 10 s more, without pausing or playing',
            fwd.t === 12 && /\+10 s/.test(fwd.osd) && back.t === 2 && /−10 s/.test(back.osd) && more.t === 0 && /−20 s/.test(more.osd)
            && fwd.paused && back.paused && more.paused && !pageErrors.length, { fwd, back, more, pageErrors });
        await p.close();
    }
    }, async () => {

    // Episodes in the player: E (or the button) lists them, the one playing marked; another one plays right
    // there, the one playing just closes the list, and the player's keys stay off while it is open
    {
        const { p, pageErrors } = await playerPage(true);
        await p.goto(base + '/#/play/101/3');
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        const button = await p.evaluate(() => !document.getElementById('player-episodes')?.hidden);
        await p.keyboard.press('e');
        await p.waitForSelector('.ep-row.is-current', { timeout: 5000 }).catch(() => {});
        // The dialog takes focus on the next frame, which a busy test browser draws late: a key before that
        // lands on the page (where the player has it) and the check below fails for the wrong reason
        await p.waitForFunction(() => document.activeElement?.closest('.ep-dialog'), null, { timeout: 3000 }).catch(() => {});
        const shown = await p.evaluate(() => {
            const cur = document.querySelector('.ep-row.is-current');
            return { href: cur?.getAttribute('href'), label: cur?.querySelector('.ep-next')?.textContent, time: document.getElementById('player-video').currentTime };
        });
        await p.keyboard.press('ArrowRight');
        const kept = await p.evaluate(t => Math.abs(document.getElementById('player-video').currentTime - t) < 5, shown.time);
        await p.evaluate(() => document.querySelector('.ep-row.is-current')?.click());
        await p.waitForTimeout(300); // clicking the current episode must do nothing: a negative result needs the time to pass
        const same = await p.evaluate(() => ({ open: !!document.querySelector('.ep-dialog'), hash: location.hash }));
        await p.evaluate(() => document.getElementById('player-episodes')?.click());
        await p.waitForSelector('.ep-row[href$="/4"]', { timeout: 5000 }).catch(() => {});
        await p.evaluate(() => document.querySelector('.ep-row[href$="/4"]')?.click());
        await p.waitForFunction(() => /Episode 4/.test(document.getElementById('player-episode')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
        const other = await p.evaluate(() => ({ open: !!document.querySelector('.ep-dialog'), hash: location.hash,
            title: document.getElementById('player-episode')?.textContent, playerOpen: document.body.classList.contains('player-open') }));
        check('player: Episodes (E) marks the one playing, keeps the player keys off, plays another right there',
            button && /^#\/play\/\d+\/3$/.test(shown.href || '') && shown.label === 'Playing' && kept && !same.open && same.hash === '#/play/101/3'
            && !other.open && /^#\/play\/\d+\/4$/.test(other.hash) && /Episode 4/.test(other.title || '') && other.playerOpen && !pageErrors.length, { button, shown, kept, same, other, pageErrors });
        await p.close();
    }

    // Leaving while the player still asks where to continue: the player closes with the page (it used to
    // keep running unseen, the page kept the player's look and Space played its sound)
    {
        const { p, pageErrors } = await playerPage(true);
        await p.goto(base + '/#/play/101/3');
        await p.waitForSelector('.pl-resume', { timeout: 10000 }).catch(() => {});
        const asked = await p.evaluate(() => !!document.querySelector('.pl-resume'));
        await p.evaluate(() => { window.__plays = 0; HTMLMediaElement.prototype.play = function () { window.__plays++; return Promise.resolve(); }; });
        await p.evaluate(() => { location.hash = '#/search'; });
        await p.waitForFunction(() => !document.getElementById('player'), null, { timeout: 5000 }).catch(() => {});
        await p.keyboard.press('Escape');
        await p.keyboard.press(' ');
        await p.waitForTimeout(300); // nothing may play after leaving: a negative result needs the time to pass
        const left = await p.evaluate(() => ({ playerOpen: document.body.classList.contains('player-open'), plays: window.__plays }));
        check('player: leaving during the resume question closes the player (no player look, no sound from it)',
            asked && !left.playerOpen && left.plays === 0 && !pageErrors.length, { asked, left, pageErrors });
        await p.close();
    }

    // Watch Party from the player: one click starts it for the show being watched, the link goes to the clipboard
    {
        const { p, pageErrors } = await playerPage(true);
        await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
        let created = null;
        await p.route(`${base}/api/party/**`, route => {
            const req = route.request();
            if (req.method() === 'PUT' && /\/api\/party\/[^/]+\/\d+$/.test(new URL(req.url()).pathname)) created = req.postDataJSON();
            if (req.method() === 'DELETE') ended = true;
            // Three members: in step with the host, one episode behind, two behind
            const state = { hostKey: 'k', active: true, hostProgress: 3, members: [
                { name: 'inStep', avatar: '', progress: 3 }, { name: 'oneBehind', avatar: '', progress: 2 }, { name: 'twoBehind', avatar: '', progress: 1 }] };
            if (req.url().endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: `retry: 60000\ndata: ${JSON.stringify(state)}\n\n` });
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(state) });
        });
        let ended = false;
        await p.goto(base + '/#/play/101/3');
        await p.waitForSelector('#player-party', { timeout: 8000 }).catch(() => {});
        // Clicked once the episode plays
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        // A DOM click: the resume question keeps the controls coming and going, which a real click waits out
        await p.evaluate(() => document.getElementById('player-party')?.click());
        await p.waitForFunction(() => localStorage.getItem('aniroll_watchparty'), null, { timeout: 5000 }).catch(() => {});
        await until(p, async () => !!(await navigator.clipboard.readText().catch(() => '')));
        const res = await p.evaluate(async () => ({ stored: JSON.parse(localStorage.getItem('aniroll_watchparty') || 'null'),
            clip: await navigator.clipboard.readText().catch(() => ''), hash: location.hash }));
        check('player: Watch Party button starts a party for this show, link in the clipboard, playback stays',
            created?.startEp === 2 && res.stored?.startEp === 2 && /#\/watchparty\?host=/.test(res.clip) && res.hash === '#/play/101/3' && !pageErrors.length,
            { created, res, pageErrors });
        const note = await p.evaluate(() => document.querySelector('.pl-party-note')?.textContent);
        check('player: starting the party says so at the top of the player', /Watch Party started/.test(note || ''), { note });

        // Clicked again: who is in (orange one behind, red two behind), End stops playback and asks End or End & Post
        await p.evaluate(() => document.getElementById('player-party')?.click());
        await p.waitForSelector('.pl-party-member', { timeout: 5000 }).catch(() => {});
        const panel = await p.evaluate(() => [...document.querySelectorAll('.pl-party-member')].map(li => li.querySelector('.pl-party-name').textContent + ':' + li.className.replace('pl-party-member', '').trim()));
        await p.evaluate(() => document.querySelector('[data-party="end"]')?.click());
        await p.waitForSelector('[data-end="post"]', { timeout: 3000 }).catch(() => {});
        const asked = await p.evaluate(() => ({ paused: document.getElementById('player-video').paused, panel: !!document.querySelector('.pl-party-panel'),
            buttons: [...document.querySelectorAll('[data-end]')].map(b => b.textContent.trim()) }));
        await p.evaluate(() => document.querySelector('[data-end="end"]')?.click());
        await p.waitForFunction(() => !localStorage.getItem('aniroll_watchparty'), null, { timeout: 5000 }).catch(() => {});
        const after = await p.evaluate(() => ({ note: document.querySelector('.pl-party-note')?.textContent, hash: location.hash }));
        check('player: party panel lists members, marks who is behind, End pauses and offers End Party or End Party & Post',
            panel.join() === 'inStep:,oneBehind:is-behind,twoBehind:is-off' && asked.paused && !asked.panel
            && asked.buttons.join() === 'End Party,End Party & Post' && ended && after.note === 'Watch Party ended' && after.hash === '#/play/101/3' && !pageErrors.length,
            { panel, asked, ended, after, pageErrors });
        await p.close();
    }

    // Hosting a party on another show: once an episode here plays, the party follows without a question
    {
        const { p, pageErrors } = await playerPage(true);
        let switched = null;
        await p.route(`${base}/api/party/**`, route => {
            const req = route.request();
            if (req.method() === 'PUT' && /\/switch$/.test(req.url())) switched = { url: new URL(req.url()).pathname, body: req.postDataJSON() };
            const state = { hostName: VIEWER.name, hostKey: 'k', active: true, mediaId: switched ? switched.body.mediaId : 21, hostProgress: 0, members: [] };
            if (req.url().endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: `retry: 60000\ndata: ${JSON.stringify(state)}\n\n` });
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(state) });
        });
        await p.addInitScript(n => {
            if (!sessionStorage.getItem('e2e_party_set')) {
                sessionStorage.setItem('e2e_party_set', '1');
                localStorage.setItem('aniroll_watchparty', JSON.stringify({ hostName: n, mediaId: 21, hostKey: 'k', mediaTitle: 'One Piece', startEp: 2 }));
            }
        }, VIEWER.name);
        await p.goto(base + '/#/play/101/3');
        // Episode 3 asks where to continue first: nothing switches until it plays
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        const early = await p.evaluate(() => JSON.parse(localStorage.getItem('aniroll_watchparty') || 'null')?.mediaId);
        await p.evaluate(() => document.getElementById('player-video').play()).catch(() => {});
        // The mock AniList answers with its own id for the show: any id but the old show's is the move
        await p.waitForFunction(() => (JSON.parse(localStorage.getItem('aniroll_watchparty') || 'null')?.mediaId || 21) !== 21, null, { timeout: 12000 }).catch(() => {});
        await p.waitForSelector('.pl-party-note', { timeout: 3000 }).catch(() => {});
        const res = await p.evaluate(() => ({ stored: JSON.parse(localStorage.getItem('aniroll_watchparty') || 'null'),
            note: document.querySelector('.pl-party-note')?.textContent || '', modal: !!document.querySelector('#modal-confirm'), hash: location.hash }));
        check('player: hosting a party on another show, playing an episode moves the party here by itself, no question, a note says so',
            early === 21 && /\/api\/party\/[^/]+\/21\/switch$/.test(switched?.url || '') && switched.body.mediaId !== 21 && res.stored?.mediaId === switched.body.mediaId
            && res.stored.history?.at(-1)?.mediaId === 21 && /Watch Party moved to/.test(res.note) && !res.modal && res.hash === '#/play/101/3' && !pageErrors.length,
            { early, switched, res, pageErrors });
        await p.close();
    }

    // Friends connect with a Quick Connect code: no password field, the code shown, connected once confirmed
    {
        const { p, pageErrors, calls } = await playerPage(true, false);
        await p.goto(base + '/#/settings?tab=jellyfin');
        await p.waitForSelector('#jf-connect', { timeout: 8000 });
        const form = await p.evaluate(() => ({ password: !!document.querySelector('#jf-settings input[type=password]'), button: document.getElementById('jf-connect').textContent }));
        await p.fill('#jf-url', 'https://jellyfin.e2e.test');
        await p.click('#jf-connect');
        await p.waitForSelector('.jf-qc-code', { timeout: 5000 }).catch(() => {});
        const code = await p.evaluate(() => document.querySelector('.jf-qc-code')?.textContent);
        await p.waitForFunction(() => /Connected/.test(document.getElementById('jf-settings-state')?.textContent || ''), null, { timeout: 12000 }).catch(() => {});
        const done = await p.evaluate(() => ({ state: document.getElementById('jf-settings-state')?.textContent, kind: localStorage.aniroll_jf_kind,
            token: localStorage.aniroll_jf_apikey, local: !!document.getElementById('jf-local') }));
        check('jellyfin: Quick Connect code instead of a password, connected once confirmed',
            !form.password && /Quick Connect/.test(form.button) && code === '482913' && /Connected/.test(done.state || '') && done.kind === 'user'
            && done.token === 'qc-token' && done.local && calls.some(c => c.type === 'qcAuth' && c.body?.Secret === 'qc-secret') && !pageErrors.length,
            { form, code, done, pageErrors });
        await p.close();
    }

    // An episode Jellyfin only half read in (it stopped during the import): an admin gets "Refresh in Jellyfin",
    // the player waits for the episode and starts it; a friend without admin rights never sees the button
    {
        const { p, pageErrors, calls } = await playerPage(true, true, { admin: true, halfRead: 12 });
        await p.goto(base + '/#/play/101/12');
        await p.waitForSelector('[data-jf-refresh]:not([hidden])', { timeout: 10000 }).catch(() => {});
        const before = await p.evaluate(() => ({ text: document.getElementById('player-status')?.textContent.trim(),
            button: !!document.querySelector('[data-jf-refresh]:not([hidden])') }));
        check('player, half-read episode: says it is not in Jellyfin, an admin gets Refresh in Jellyfin',
            /not in your Jellyfin/.test(before.text || '') && before.button, before);
        await p.click('[data-jf-refresh]').catch(() => {});
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 12000 }).catch(() => {});
        const after = await p.evaluate(() => ({ ready: document.getElementById('player-video')?.readyState || 0,
            label: document.getElementById('player-episode')?.textContent || '' }));
        const asked = calls.filter(c => c.type === 'refresh');
        check('player, half-read episode: Refresh asks Jellyfin for missing metadata of the series, then the episode plays',
            asked.length === 1 && asked[0].item === 'series1' && asked[0].query.Recursive === 'true' && asked[0].query.ReplaceAllMetadata === 'false'
                && after.ready >= 2 && /Episode 12/.test(after.label), { asked, after });
        await p.click('#player-episodes').catch(() => {});
        const epBtn = await p.waitForSelector('.ep-refresh:not([hidden])', { timeout: 4000 }).then(() => true, () => false);
        check('player, admin: the episode list has Refresh metadata', epBtn, epBtn);
        check('player, half-read episode: no errors', !pageErrors.length, pageErrors);
        await p.close();
    }
    // The next episode is not in Jellyfin (the newest one is watched): no Play, but Episodes stays for a rewatch
    {
        const { p, pageErrors } = await playerPage(true, true, { without: [2] });
        await p.goto(base + '/#/anime/101/full');
        await p.waitForSelector('.detail-episodes', { timeout: 8000 }).catch(() => {});
        const btns = await p.evaluate(() => ({ play: !!document.querySelector('.detail-play'), episodes: !!document.querySelector('.detail-episodes'),
            slotHidden: document.getElementById('detail-play')?.hidden }));
        await p.click('.detail-episodes').catch(() => {});
        await p.waitForSelector('.ep-row', { timeout: 5000 }).catch(() => {});
        const rows = await p.evaluate(() => document.querySelectorAll('.ep-row').length);
        check('detail: next episode not in Jellyfin yet: no Play button, Episodes still opens the list',
            !btns.play && btns.episodes && btns.slotHidden === false && rows === 10 && !pageErrors.length, { btns, rows, pageErrors });
        await p.close();
    }

    // Settings: an admin refreshes every library (each one as its own item) or scans for new files
    {
        const { p, pageErrors, calls } = await playerPage(true, true, { admin: true });
        await p.goto(base + '/#/settings?tab=jellyfin');
        const shown = await p.waitForSelector('#jf-maint:not([hidden])', { timeout: 10000 }).then(() => true, () => false);
        await p.click('#jf-maint [data-refresh="missing"]').catch(() => {});
        await idle(p, 1500);
        await p.click('#jf-maint [data-refresh="scan"]').catch(() => {});
        await idle(p, 1500);
        const libs = calls.filter(c => c.type === 'refresh').map(c => `${c.item}:${c.query.ReplaceAllMetadata}`);
        check('settings, Jellyfin admin: Find missing metadata refreshes every library, Scan for new files scans',
            shown && libs.join() === 'lib-anime:false,lib-movies:false' && calls.some(c => c.type === 'scan') && !pageErrors.length, { shown, libs, pageErrors });
        await p.close();
    }
    {
        const { p, pageErrors, calls } = await playerPage(true, true, { halfRead: 12 });
        await p.goto(base + '/#/play/101/12');
        await p.waitForSelector('#player-status.error', { timeout: 10000 }).catch(() => {});
        await idle(p, 1500);
        const friend = await p.evaluate(() => ({ text: document.getElementById('player-status')?.textContent.trim(),
            button: !!document.querySelector('[data-jf-refresh]:not([hidden])') }));
        await p.click('#player-episodes').catch(() => {});
        await until(p, () => !!document.querySelector('.ep-refresh:not([hidden])'), null, 2000);
        const epBtn = await p.evaluate(() => !!document.querySelector('.ep-refresh:not([hidden])'));
        await p.goto(base + '/#/settings?tab=jellyfin');
        await p.waitForSelector('#jf-settings-dot.jf-dot-on', { timeout: 10000 }).catch(() => {});
        friend.settings = await p.evaluate(() => !document.getElementById('jf-maint')?.hidden);
        check('player, not an admin: no refresh buttons, nothing sent to Jellyfin',
            /not in your Jellyfin/.test(friend.text || '') && !friend.button && !epBtn && friend.settings === false && !calls.some(c => c.type === 'refresh') && !pageErrors.length,
            { friend, epBtn, pageErrors });
        await p.close();
    }

    // Stack off (required): the app starts as always, no Play button, no error, no waiting
    {
        const { p, pageErrors } = await playerPage(false);
        const t0 = Date.now();
        await p.goto(base + '/#/anime/101/full');
        await p.waitForSelector('.detail-title', { timeout: 10000 });
        const shownAfter = Date.now() - t0;
        await p.waitForTimeout(4000); // longer than the reachability timeout
        const off = await p.evaluate(() => ({
            play: !!document.querySelector('.detail-play'),
            slotHidden: document.getElementById('detail-play')?.hidden,
            title: document.querySelector('.detail-title')?.textContent,
        }));
        check('player, Jellyfin off: detail page as always, no Play button, no errors',
            !off.play && off.slotHidden === true && !!off.title && shownAfter < 4000 && !pageErrors.length, { ...off, shownAfter, pageErrors });
        await p.evaluate(() => { location.hash = '#/play/101/2'; });
        await idle(p, 2500);
        const msg = await p.evaluate(() => document.getElementById('player-status')?.textContent.trim());
        check('player, Jellyfin off: #/play says the server cannot be reached', /cannot be reached/.test(msg || ''), msg);
        await p.close();
    }

    // Library check: Jellyfin names the show differently, the TVDB id from our server's anime map finds it.
    // The mock's detail id comes from a hash: a first look without a map tells which id the page asks for.
    {
        const { p, pageErrors, calls } = await playerPage(true, true, { library: [{ Id: 'series1', Name: 'Other Name', Type: 'Series', ProviderIds: { Tvdb: '4242' } }] });
        const asked = [];
        let mapFor = null;
        await p.route(`${base}/api/animemap`, route => {
            asked.push(route.request().postDataJSON());
            const entries = mapFor ? [{ a: mapFor, tvdb: 4242, ts: 1, to: 0, tmdb: null, ms: null, mo: 0, movie: [] }] : [];
            route.fulfill({ contentType: 'application/json', body: JSON.stringify({ at: Date.now(), entries }) });
        });
        await p.goto(base + '/#/anime/101/full');
        await p.waitForFunction(() => /missing/.test(localStorage.aniroll_jf_match3 || ''), null, { timeout: 8000 }).catch(() => {});
        mapFor = Number(await p.evaluate(() => Object.keys(JSON.parse(localStorage.aniroll_jf_match3 || '{}').map || {})[0]));
        const before = await p.evaluate(() => !!document.querySelector('.detail-play'));
        // Jellyfin was off and is back: the profile menu's status check runs the library check again
        await p.evaluate(() => {
            const s = JSON.parse(localStorage.aniroll_jf_animemap);
            localStorage.aniroll_jf_animemap = JSON.stringify({ ...s, online: false });
        });
        await p.reload();
        await p.waitForSelector('.detail-play', { timeout: 8000 }).catch(() => {});
        const button = await p.evaluate(() => document.querySelector('.detail-play')?.getAttribute('href') || null);
        check('player: a show Jellyfin names differently is found by its TVDB id, checked again once Jellyfin is back',
            !before && new RegExp(`^#/play/${mapFor}/2$`).test(button || '')
            && asked.length >= 2 && asked.every(b => b.tvdb?.includes(4242)) && calls.some(c => c.type === 'libraryList')
            && !pageErrors.length, { before, mapFor, button, asked, pageErrors });
        await p.close();
    }

    // My List with a Jellyfin library: "On Jellyfin" keeps the shows it has (season 1 on disk counts, a second
    // season of the same series with nothing on disk does not), a mark on their covers, "Recently downloaded" to sort by
    {
        const { p, pageErrors } = await playerPage(true, true, { library: [
            { Id: 'series1', Name: 'Other Name', Type: 'Series', ProviderIds: { Tvdb: '4242' }, DateCreated: '2026-10-01T10:00:00Z' },
            { Id: 'season1', Type: 'Season', SeriesId: 'series1', IndexNumber: 1, ChildCount: 12, DateLastMediaAdded: '2026-10-20T10:00:00Z' }] });
        await p.route(`${base}/api/animemap`, route => {
            // 101 and 102: season 1 (on disk); 103: season 2 of the same series (not on disk)
            const entries = [{ a: 101, tvdb: 4242, ts: 1, to: 0 }, { a: 102, tvdb: 4242, ts: 1, to: 0 }, { a: 103, tvdb: 4242, ts: 2, to: 0 }]
                .map(e => ({ tmdb: null, ms: null, mo: 0, movie: [], ...e }));
            route.fulfill({ contentType: 'application/json', body: JSON.stringify({ at: Date.now(), entries }) });
        });
        await p.goto(base + '/#/list');
        await p.waitForFunction(() => !!JSON.parse(localStorage.aniroll_jf_animemap || '{}').have, null, { timeout: 8000 }).catch(() => {});
        await p.waitForSelector('#list-jf:not([hidden])', { timeout: 5000 }).catch(() => {});
        const have = await p.evaluate(() => JSON.parse(localStorage.aniroll_jf_animemap || '{}').have || null);
        const before = await p.evaluate(() => ({ cards: document.querySelectorAll('.list-card').length, marked: [...document.querySelectorAll('.list-card')].filter(c => c.querySelector('.list-card-jf')).map(c => Number(c.dataset.mediaId)),
            sort: [...document.querySelectorAll('#list-sort option')].some(o => o.value === 'downloaded') }));
        await p.click('#list-jf').catch(() => {});
        await p.waitForTimeout(300);
        const after = await p.evaluate(() => [...new Set([...document.querySelectorAll('#list-content .list-card')].map(c => Number(c.dataset.mediaId)))].sort());
        await p.evaluate(() => localStorage.setItem('aniroll_list_jf', 'off'));
        check('my list: "On Jellyfin" keeps the shows the library has (by season), marks their covers, sorts by download',
            have && '101' in have && '102' in have && !('103' in have) && have['101'] === Date.parse('2026-10-20T10:00:00Z')
            && before.cards > after.length && before.marked.length > 0 && before.marked.every(id => id === 101 || id === 102) && before.sort
            && after.length > 0 && after.every(id => id === 101 || id === 102) && !pageErrors.length, { have, before, after, pageErrors });
        await p.close();
    }
    }, async () => {

    // Stack on: Play button, direct play from the stream URL, reports to Jellyfin, AniList exactly once at 90%
    {
        const { p, pageErrors, saves, calls } = await playerPage(true);
        await p.goto(base + '/#/anime/101/full');
        await p.waitForSelector('.detail-play', { timeout: 8000 }).catch(() => {});
        const button = await p.evaluate(() => {
            const a = document.querySelector('.detail-play');
            return a ? { href: a.getAttribute('href'), text: a.textContent.trim() } : null;
        });
        check('player: Play button for the next episode when Jellyfin has it', /^#\/play\/\d+\/2$/.test(button?.href || '') && /Play episode 2/.test(button.text), button);
        // Home's Up next hero: Play beside "Watched episode N", which steps back to a secondary button
        await p.evaluate(() => { location.hash = '#/'; });
        await p.waitForSelector('.hero-play', { timeout: 8000 }).catch(() => {});
        const hero = await p.evaluate(() => {
            const a = document.querySelector('.hero-play');
            const w = document.querySelector('[data-hero-inc], [data-ar-inc]');
            return a ? { href: a.getAttribute('href'), text: a.textContent.trim(), watched: w?.className } : { slot: !!document.querySelector('[data-hero-play]'), title: document.querySelector('.m3-hero-title, .ar-home-head .detail-title')?.textContent, jf: localStorage.aniroll_jf_url };
        });
        check('home: the Up next hero plays the next episode from Jellyfin', /^#\/play\/\d+\/\d+$/.test(hero?.href || '')
            && /Play episode \d+|Resume episode \d+/.test(hero.text) && /glass-btn-secondary/.test(hero.watched || ''), hero);
        await p.goto(base + '/#/anime/101/full');
        await p.waitForSelector('.detail-play', { timeout: 8000 }).catch(() => {});

        // Episodes: every episode Jellyfin has, the next one marked, watched and started ones told apart;
        // the sequel's chip switches the list over (the mock Jellyfin has none of its episodes)
        await p.click('.detail-episodes').catch(() => {});
        await p.waitForSelector('.ep-row', { timeout: 5000 }).catch(() => {});
        const eps = await p.evaluate(() => {
            const rows = [...document.querySelectorAll('.ep-row')];
            return { rows: rows.length, next: document.querySelector('.ep-row.is-next')?.getAttribute('href'),
                watched: rows[0]?.classList.contains('is-watched'), started: !!rows[2]?.querySelector('.ep-progress'),
                thumb: rows[0]?.querySelector('img')?.getAttribute('src') || '', play: rows[3]?.getAttribute('href'),
                chip: document.querySelector('.ep-seasons [data-season]')?.dataset.season || null };
        });
        await p.click('.ep-seasons [data-season]').catch(() => {});
        await until(p, h => { const f = document.querySelector('.ep-row')?.getAttribute('href'); return (f && f.split('/')[2] !== h.split('/')[2]) || /None of its episodes/.test(document.querySelector('.ep-list')?.textContent || ''); }, eps.next || '', 3000);
        const switched = await p.evaluate(() => ({ first: document.querySelector('.ep-row')?.getAttribute('href') || null,
            empty: /None of its episodes/.test(document.querySelector('.ep-list')?.textContent || '') }));
        await p.keyboard.press('Escape');
        await until(p, () => !document.querySelector('.ep-dialog'), null, 2000);
        const epsClosed = await p.evaluate(() => !document.querySelector('.ep-dialog'));
        check('player: Episodes lists every episode, marks the next, watched and started; seasons switch; Escape closes',
            eps.rows === 11 && /^#\/play\/\d+\/2$/.test(eps.next || '') && eps.watched && eps.started && /\/Items\/ep1\/Images\/Primary/.test(eps.thumb)
            && /^#\/play\/\d+\/4$/.test(eps.play || '') && eps.chip && (switched.empty || (!!switched.first && switched.first.split('/')[2] !== (eps.next || '').split('/')[2])) && epsClosed, { ...eps, ...switched, epsClosed });

        const playHash = button?.href || '#/play/101/2';
        await p.click('.detail-play').catch(() => p.evaluate(h => { location.hash = h; }, playHash));
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        await until(p, () => document.getElementById('player-method')?.textContent && [...document.querySelectorAll('.pl-subs-text > div')].filter(d => d.textContent).length >= 2);
        const playing = await p.evaluate(() => {
            const v = document.getElementById('player-video');
            return { src: v?.currentSrc || '', ready: v?.readyState, tracks: v ? [...v.textTracks].map(t => `${t.label}:${t.mode}`) : [],
                lines: [...document.querySelectorAll('.pl-subs-text > div')].map(d => d.textContent),
                italic: !!document.querySelector('.pl-subs-bottom .pl-subs-line i'),
                status: document.getElementById('player-status')?.hidden, method: document.getElementById('player-method')?.textContent,
                open: document.body.classList.contains('player-open') };
        });
        const info = calls.find(c => c.type === 'PlaybackInfo');
        const profile = info?.body?.DeviceProfile;
        check('player: PlaybackInfo with this browser\'s profile (VP9 direct, no 10-bit H.264, Auto: the bitrate the line measured)',
            info?.item === 'ep2' && profile?.DirectPlayProfiles?.some(d => /webm/.test(d.Container) && /vp9/.test(d.VideoCodec))
            && JSON.stringify(profile.CodecProfiles).includes('VideoBitDepth') && profile.MaxStreamingBitrate > 0 && profile.MaxStreamingBitrate <= 120000000
            && calls.some(c => c.type === 'bitrateTest'), profile);
        check('player: direct play from the static stream, subtitles drawn by AniRoll (sign up top, italics kept), full screen',
            /\/Videos\/ep2\/stream\?static=true/.test(playing.src) && playing.ready >= 2 && playing.tracks.join() === 'English:hidden'
            && playing.lines.join('|') === 'A sign up top|Hello from Jellyfin' && playing.italic
            && playing.status === true && playing.method === 'Direct play' && playing.open, playing);
        const start = calls.find(c => c.type === 'Playing');
        check('player: Jellyfin gets the start report with this device', start?.body?.ItemId === 'ep2' && start.body.PlaySessionId === 'ps-ep2'
            && /Client="AniRoll".*DeviceId="[^"]+".*Token="e2e-jf-token"/.test(start.auth), start);

        const savesBefore = saves.length;
        // Stays on episode 2 at its end: Up next is cancelled each time it comes up
        const stay = () => p.evaluate(() => document.querySelector('[data-act="cancelNext"]')?.click());
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 18.5; v.play(); });
        await until(p, () => !!document.querySelector('[data-act="cancelNext"]'));
        await stay();
        await p.waitForTimeout(2100); // the clip runs out and the card must not move on: real playing time, nothing to wait for
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 2; });
        await until(p, () => { const v = document.getElementById('player-video'); return !v.seeking && v.currentTime >= 1.9; });
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 19; });
        await until(p, () => !!document.querySelector('[data-act="cancelNext"]'));
        await stay();
        await p.waitForTimeout(1100); // lets the app write twice if it would: a negative result needs the time to pass
        const written = saves.slice(savesBefore);
        check('player: AniList gets episode 2 exactly once, past 90%', written.length === 1 && written[0].progress === 2, written);

        // Skip intro from Jellyfin's media segments: shown inside the intro, jumps to its end
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 3; return v.play(); }).catch(() => {});
        await until(p, () => !document.querySelector('.pl-skip-segment').hidden);
        const skip = await p.evaluate(() => { const b = document.querySelector('.pl-skip-segment'); return { shown: b && !b.hidden, text: b?.textContent }; });
        // After 8 s of the intro it goes, controls or not; seeking back to where it came up brings it again
        await p.evaluate(() => { document.getElementById('player-video').currentTime = 11.5; });
        await until(p, () => document.querySelector('.pl-skip-segment').hidden);
        const faded = await p.evaluate(() => ({ gone: document.querySelector('.pl-skip-segment').hidden,
            nextBtn: !document.querySelector('[data-act="nextEp"]').hidden }));
        await p.evaluate(() => { document.getElementById('player-video').currentTime = 2.5; });
        await until(p, () => !document.querySelector('.pl-skip-segment').hidden);
        faded.back = await p.evaluate(() => !document.querySelector('.pl-skip-segment').hidden);
        check('player: Skip intro goes by itself after 8 s and comes back when seeking back; a Next episode button',
            faded.gone && faded.back && faded.nextBtn, faded);
        // A line long enough to run under Skip intro moves out of its way (js/player/subdodge.js)
        await p.mouse.move(640, 300);
        await p.evaluate(() => {
            const tr = [...document.getElementById('player-video').textTracks].find(t => t.mode === 'hidden');
            const t = document.getElementById('player-video').currentTime;
            tr.addCue(new VTTCue(t, t + 4, 'A line of dialogue that is long enough to reach the button'));
        });
        await p.waitForFunction(() => {
            const s = document.querySelector('.pl-subs-bottom'), a = s.getBoundingClientRect(), b = document.querySelector('.pl-skip-segment').getBoundingClientRect();
            return (a.right <= b.left || a.bottom <= b.top) && !!s.style.translate;
        }, null, { timeout: 5000, polling: 60 }).catch(() => {});
        const dodged = await p.evaluate(() => {
            const a = document.querySelector('.pl-subs-bottom').getBoundingClientRect();
            const b = document.querySelector('.pl-skip-segment').getBoundingClientRect();
            const apart = a.right <= b.left || a.bottom <= b.top;
            return { apart, translate: document.querySelector('.pl-subs-bottom').style.translate, sub: [a.left, a.right, a.top, a.bottom].map(Math.round), btn: [b.left, b.top].map(Math.round) };
        });
        check('player: text subtitles move out from under Skip intro', dodged.apart && !!dodged.translate, dodged);
        await p.click('.pl-skip-segment').catch(() => {});
        await until(p, () => document.getElementById('player-video').currentTime >= 13.9);
        const skipped = await p.evaluate(() => ({ t: document.getElementById('player-video').currentTime, hidden: document.querySelector('.pl-skip-segment').hidden }));
        check('player: Skip intro from the media segments, jumps past it', skip.shown && skip.text === 'Skip intro' && skipped.t >= 13.9 && skipped.hidden, { skip, skipped });

        // Own M3 controls: no native ones, Space pauses, the wave follows, ← jumps back 10 s, C switches subtitles off
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 12; return v.play(); }).catch(() => {});
        await until(p, () => { const v = document.getElementById('player-video'); return !v.paused && v.currentTime >= 12; });
        await p.mouse.move(640, 400);
        await p.keyboard.press('Space');
        await until(p, () => document.getElementById('player-video').paused && document.getElementById('player').classList.contains('is-paused'));
        const ui = await p.evaluate(() => {
            const v = document.getElementById('player-video');
            return { native: v.controls, paused: v.paused, cls: document.getElementById('player').classList.contains('is-paused'),
                label: document.querySelector('.pl-play').getAttribute('aria-label'), now: Number(document.querySelector('.pl-seek').getAttribute('aria-valuenow')),
                pos: getComputedStyle(document.getElementById('player')).getPropertyValue('--pl-pos') };
        });
        await p.keyboard.press('ArrowLeft');
        await p.keyboard.press('c');
        await until(p, () => { const v = document.getElementById('player-video'); return v.currentTime < 4 && [...v.textTracks].every(t => t.mode === 'disabled'); });
        const after = await p.evaluate(() => ({ t: document.getElementById('player-video').currentTime, subs: [...document.getElementById('player-video').textTracks].map(t => t.mode).join() }));
        check('player: own controls — Space pauses, the wave follows, ← back 10 s, C toggles subtitles',
            !ui.native && ui.paused && ui.cls && ui.label === 'Play' && ui.now >= 11 && parseFloat(ui.pos) > 50 && after.t < 4 && after.subs === 'disabled', { ui, after });
        // Off with C is kept for the show; the next checks start from Jellyfin's pick again
        const offKept = await p.evaluate(() => { const v = Object.values(JSON.parse(localStorage.getItem('aniroll_subs_pref') || '{}'))[0]; localStorage.removeItem('aniroll_subs_pref'); return v; });
        check('player: subtitles switched off are remembered for the show', offKept?.off === true, offKept);

        await p.evaluate(() => { location.hash = '#/anime/101/full'; });
        await untilTrue(() => calls.some(c => c.type === 'Playing/Stopped')); await until(p, () => !document.body.classList.contains('player-open'));
        const stopped = calls.find(c => c.type === 'Playing/Stopped');
        check('player: leaving reports where it stopped and frees the page', stopped?.body?.ItemId === 'ep2' && stopped.body.PositionTicks > 0
            && !(await p.evaluate(() => document.body.classList.contains('player-open'))), stopped);

        // Stopped half-way before (episode 3 in the mock): Continue or Start over, playing only once chosen
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/3'));
        await p.waitForSelector('.pl-resume', { timeout: 8000 }).catch(() => {});
        const resume = await p.evaluate(() => ({ shown: !!document.querySelector('.pl-resume'),
            label: document.querySelector('[data-resume="continue"]')?.textContent.trim(), paused: document.getElementById('player-video')?.paused,
            focused: document.activeElement?.dataset.resume }));
        await p.click('[data-resume="restart"]').catch(() => {});
        await until(p, () => !document.querySelector('.pl-resume') && !document.getElementById('player-video').paused);
        const restarted = await p.evaluate(() => ({ gone: !document.querySelector('.pl-resume'), t: document.getElementById('player-video').currentTime,
            playing: !document.getElementById('player-video').paused }));
        check('player: a started episode asks Continue at 0:10 or Start over; Start over plays from the beginning',
            resume.shown && resume.label === 'Continue at 0:10' && resume.paused && resume.focused === 'continue'
            && restarted.gone && restarted.t < 3 && restarted.playing, { resume, restarted });

        // N (or the button next to the time) goes straight to the next episode
        await p.evaluate(h => { location.hash = h; }, playHash);
        await idle(p, 2500);
        await p.mouse.move(640, 420);
        await p.keyboard.press('n');
        await idle(p, 1500);
        const viaN = await p.evaluate(() => location.hash);
        check('player: N plays the next episode', /\/3$/.test(viaN), viaN);

        // Up next: from the last seconds a card counts down; Cancel keeps the episode, going back and
        // forward brings it again, Play now opens the next one. Halfway, the next subtitles are unpacked ahead
        await p.evaluate(h => { location.hash = h; }, playHash);
        await idle(p, 2500);
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 18.6; v.play(); });
        // Conditions instead of fixed times: on a busy machine the clip runs on while the test waits
        await p.waitForFunction(() => !document.querySelector('.pl-next').hidden, null, { timeout: 5000 }).catch(() => {});
        const upNext = await p.evaluate(() => ({ shown: !document.querySelector('.pl-next').hidden,
            title: document.querySelector('.pl-next-title').textContent, label: document.querySelector('.pl-next-label').textContent }));
        // Paused for the click: under load it can take longer than the clip has left, and the end would move on
        await p.evaluate(() => document.getElementById('player-video').pause());
        await p.click('[data-act="cancelNext"]');
        // Watch credits: the card goes, and no Skip credits button takes its place
        const cancelled = await p.evaluate(() => document.querySelector('.pl-next').hidden && document.querySelector('.pl-skip-segment').hidden);
        await p.evaluate(() => document.getElementById('player-video').play());
        // Watched the credits to the end: the card asks once more instead of leaving at once
        // Read the moment it ends: the card counts down from there and, on a busy machine, may move on before a later look
        const atEnd = await p.waitForFunction(() => {
            const v = document.getElementById('player-video');
            return v.ended && !document.querySelector('.pl-next').hidden ? { ended: true, shown: true, hash: location.hash } : null;
        }, null, { timeout: 8000, polling: 50 }).then(h => h.jsonValue()).catch(() => p.evaluate(() => ({
            ended: document.getElementById('player-video').ended, shown: !document.querySelector('.pl-next').hidden, hash: location.hash })));
        if (!/\/2$/.test(await p.evaluate(() => location.hash))) {
            await p.evaluate(h => { location.hash = h; }, playHash);
            await idle(p, 2500);
        }
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 5; });
        await until(p, () => { const v = document.getElementById('player-video'); return !v.seeking && v.currentTime >= 4.9; });
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 18.6; v.play(); });
        await p.waitForFunction(() => !document.querySelector('.pl-next').hidden, null, { timeout: 5000 }).catch(() => {});
        // Paused, so the clip cannot reach its end and move on by itself before the click lands
        await p.evaluate(() => document.getElementById('player-video').pause());
        const again = await p.evaluate(() => !document.querySelector('.pl-next').hidden);
        await p.click('[data-act="playNext"]', { timeout: 5000 }).catch(() => {});
        await p.waitForFunction(() => /\/3$/.test(location.hash), null, { timeout: 5000 }).catch(() => {});
        await idle(p, 2500);
        const moved = await p.evaluate(() => location.hash);
        const askedOnUpNext = await p.evaluate(() => !!document.querySelector('.pl-resume'));
        check('player: Up next counts down from the end, Watch credits hides it until the very end, Play now opens the next episode, its subtitles warmed',
            upNext.shown && upNext.title === 'Episode 3' && /^Play now · \d+$/.test(upNext.label) && cancelled
            && atEnd.ended && atEnd.shown && /\/2$/.test(atEnd.hash) && again
            && /\/3$/.test(moved) && calls.some(c => c.type === 'PlaybackInfo' && c.item === 'ep3') && calls.some(c => c.type === 'vtt' && c.item === 'ep3')
            && !askedOnUpNext, { upNext, cancelled, atEnd, again, moved, askedOnUpNext });

        // Styled ASS: drawn by JASSUB on its canvas with the MKV's fonts, listed in the menu
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/3'));
        await idle(p, 4000);
        const ass = await p.evaluate(() => {
            const c = document.querySelector('.pl-subs-canvas');
            return { canvas: !!c, shown: c && !c.hidden, w: c?.width || 0, textTracks: [...document.getElementById('player-video').textTracks].map(t => t.mode).join() };
        });
        await p.mouse.move(640, 500);
        await p.click('[data-act="subs"]', { timeout: 5000 }).catch(() => {});
        await p.waitForSelector('.pl-menu-item:not(.pl-menu-back)', { timeout: 3000 }).catch(() => {});
        const menuItems = await p.$$eval('.pl-menu-item:not(.pl-menu-back)', els => els.map(e => e.textContent.trim()));
        await p.keyboard.press('Escape');
        // Its bottom-right line would sit under Skip intro: the canvas moves left (the sign with it, for those seconds)
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 3; return v.play(); }).catch(() => {});
        await p.mouse.move(640, 300);
        await p.waitForFunction(() => !document.querySelector('.pl-skip-segment').hidden
            && /^-\d+px( 0px)?$/.test([...document.querySelectorAll('.pl-subs-canvas')].find(c => !c.hidden)?.style.translate || ''),
            null, { timeout: 5000, polling: 60 }).catch(() => {});
        const assDodge = await p.evaluate(() => ({ skip: !document.querySelector('.pl-skip-segment').hidden,
            translate: [...document.querySelectorAll('.pl-subs-canvas')].find(c => !c.hidden)?.style.translate || '' }));
        check('player: styled subtitles move left out from under Skip intro', assDodge.skip && /^-\d+px( 0px)?$/.test(assDodge.translate), assDodge);
        // The mock's script has a line up top (late in the clip, so the other checks on this episode keep the canvas
        // as it was) and one at the bottom: one canvas cannot move two ways, so while the controls show libass gets
        // wider margins instead (spreadMargins) and the canvas stays (data-lift=""). The lowest drawn row tells: it
        // rises while the margins are open and comes back when the controls hide. The clip loops inside those
        // seconds, as libass draws only while frames come
        await p.evaluate(() => {
            const v = document.getElementById('player-video');
            v.currentTime = 16.6;
            window.__spreadLoop = setInterval(() => { if (v.currentTime > 17.8) v.currentTime = 16.6; }, 100);
            return v.play();
        });
        await p.mouse.move(640, 320);
        await until(p, () => [...document.querySelectorAll('.pl-subs-canvas')].find(c => !c.hidden)?.dataset.lift === '', null, 5000);
        await p.evaluate(() => {
            window.__lowest = () => {
                const c = [...document.querySelectorAll('.pl-subs-canvas')].find(x => !x.hidden);
                if (!c || !c.width) return -1;
                const k = document.createElement('canvas');
                k.width = c.width; k.height = c.height;
                const g = k.getContext('2d');
                g.drawImage(c, 0, 0);
                const px = g.getImageData(0, 0, c.width, c.height).data;
                for (let y = c.height - 1; y >= 0; y--) for (let x = 0; x < c.width; x++) if (px[(y * c.width + x) * 4 + 3] > 40) return y;
                return -1;
            };
        });
        // The lowest row once it has stopped moving (the margins glide over the canvas's transition time)
        const settled = () => p.evaluate(async () => {
            let last = -2;
            for (let i = 0; i < 30; i++) {
                const r = window.__lowest();
                if (r > 0 && r === last) return r;
                last = r;
                await new Promise(res => setTimeout(res, 200));
            }
            return last;
        });
        const spreadState = await p.evaluate(() => ({ lift: [...document.querySelectorAll('.pl-subs-canvas')].find(c => !c.hidden)?.dataset.lift,
            idle: document.getElementById('player').classList.contains('is-idle') }));
        const spreadOpen = await settled();
        // The controls hide (their own timer, set by hand here): the margins close again
        await p.evaluate(() => document.getElementById('player').classList.add('is-idle'));
        await until(p, o => window.__lowest() > o + 10, spreadOpen, 4000);
        const spreadClosed = await settled();
        await p.evaluate(() => document.getElementById('player').classList.remove('is-idle'));
        await p.mouse.move(600, 320);
        await until(p, c => window.__lowest() < c - 10, spreadClosed, 4000);
        const spreadBack = await settled();
        await p.evaluate(() => { clearInterval(window.__spreadLoop); document.getElementById('player-video').pause(); });
        check('player: styled subtitles with lines at both ends open libass margins while the controls show, and close them when they hide',
            spreadState.lift === '' && !spreadState.idle && spreadOpen > 0 && spreadClosed > spreadOpen + 20 && spreadBack < spreadClosed - 20,
            { spreadState, spreadOpen, spreadClosed, spreadBack });
        check('player: styled ASS through JASSUB with the embedded font, text tracks stay off',
            ass.canvas && ass.shown && ass.w > 0 && ass.textTracks === 'disabled' && calls.some(c => c.type === 'ass') && calls.some(c => c.type === 'font' && /Token=/.test(c.auth))
            && menuItems.join('|') === 'Off|English|English (Signs & Songs)', { ...ass, menuItems });

        // Firefox (by its user agent) is told once a session that styled subtitles may flicker; Chromium is not
        const flickerToast = () => [...document.querySelectorAll('#toast-container .toast')].find(t => /flicker in Firefox/.test(t.textContent));
        const noHint = await p.evaluate(`!(${flickerToast})()`);
        await p.evaluate(() => Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', configurable: true }));
        await p.evaluate(h => { location.hash = h; }, playHash);
        await idle(p, 1500);
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/3'));
        await p.waitForFunction(`!!(${flickerToast})()`, null, { timeout: 8000 }).catch(() => {});
        if (process.env.E2E_SHOT) await p.screenshot({ path: process.env.E2E_SHOT.replace(/\.png$/, '-ff-hint.png') });
        const ffHint = await p.evaluate(`(() => { const h = (${flickerToast})(); const r = h?.getBoundingClientRect(); h?.querySelector('.toast-close')?.click(); return { shown: !!h, text: h?.textContent || '', right: r ? innerWidth - r.right : -1, top: r?.top ?? -1 }; })()`);
        await p.evaluate(h => { location.hash = h; }, playHash);
        await idle(p, 1500);
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/3'));
        await idle(p, 3000);
        const ffAgain = await p.evaluate(`!!(${flickerToast})()`);
        await p.evaluate(() => { delete navigator.userAgent; sessionStorage.removeItem('aniroll_ff_ass_hint'); });
        check('player: Firefox hears once a session that styled subtitles may flicker, top right; Chromium does not',
            noHint && ffHint.shown && /flicker in Firefox/.test(ffHint.text) && ffHint.right < 60 && ffHint.top < 200 && !ffAgain, { noHint, ffHint, ffAgain });

        // Blu-ray subtitles (PGS): libpgs draws the picture on its own canvas, at the place the disc puts it
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/4'));
        // libpgs draws in a worker (its requests are not the page's): wait for the picture itself
        await p.waitForFunction(() => [...document.querySelectorAll('.pl-subs-canvas')].some(c => !c.hidden && c.width > 300), null, { timeout: 8000 }).catch(() => {});
        await until(p, () => { const c = [...document.querySelectorAll('.pl-subs-canvas')].find(x => !x.hidden); if (!c) return false; const k = document.createElement('canvas'); k.width = c.width; k.height = c.height; const g = k.getContext('2d'); g.drawImage(c, 0, 0); return g.getImageData(Math.round(960 * c.width / 1920), Math.round(990 * c.height / 1080), 1, 1).data[3] > 200; }, null, 4000);
        const pgs = await p.evaluate(() => {
            const v = document.getElementById('player-video');
            const c = [...document.querySelectorAll('.pl-subs-canvas')].find(x => !x.hidden);
            if (!c) return { canvas: false };
            // Sample the middle of the bar (x 960, y 990 on the 1920x1080 picture) from a copy of the canvas
            const copy = document.createElement('canvas');
            copy.width = c.width;
            copy.height = c.height;
            const g = copy.getContext('2d');
            g.drawImage(c, 0, 0);
            const at = (x, y) => [...g.getImageData(Math.round(x * c.width / 1920), Math.round(y * c.height / 1080), 1, 1).data];
            return { canvas: true, w: c.width, h: c.height, bar: at(960, 990), above: at(960, 500), time: v.currentTime,
                noteGone: document.querySelector('.pl-subs-note')?.hidden === true,
                textTracks: [...v.textTracks].map(t => t.mode).join() };
        });
        await p.mouse.move(640, 500);
        await p.click('[data-act="subs"]').catch(() => {});
        await p.waitForSelector('.pl-menu-item:not(.pl-menu-back)', { timeout: 3000 }).catch(() => {});
        const pgsMenu = await p.$$eval('.pl-menu-item:not(.pl-menu-back)', els => els.map(e => e.textContent.trim()));
        await p.keyboard.press('Escape');
        check('player: Blu-ray subtitles (PGS) drawn by libpgs where the disc places them, the loading note gone',
            pgs.canvas && pgs.noteGone && pgs.bar?.[3] > 200 && pgs.bar[0] > 200 && pgs.above?.[3] === 0 && pgs.textTracks === 'disabled'
            && calls.some(c => c.type === 'pgs') && pgsMenu.join('|') === 'Off|English|English [PGS]', { ...pgs, pgsMenu });

        // Subtitles chosen in one episode stay for the next of the show: plain English on episode 4 (whose
        // default is Blu-ray), then episode 3 starts with plain English instead of its ASS default
        await p.waitForTimeout(300); // the menu that Escape closed glides out; clicking before it is gone would toggle it
        await p.mouse.move(640, 500);
        await p.click('[data-act="subs"]').catch(() => {});
        await p.waitForSelector('[data-track="2"]', { timeout: 3000 }).catch(() => {});
        const tracksPut = p.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/api/me/state') && r.postDataJSON()?.key === 'tracks', { timeout: 3000 }).catch(() => null);
        await p.click('[data-track="2"]').catch(() => {});
        const sentSubs = Object.values((await tracksPut)?.postDataJSON()?.value?.s || {}).at(-1);
        await until(p, () => Object.values(JSON.parse(localStorage.getItem('aniroll_subs_pref') || '{}'))[0]?.label === 'English');
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/3'));
        await idle(p, 3000);
        const keptSubs = await p.evaluate(() => ({
            text: [...document.getElementById('player-video').textTracks].map(t => `${t.label}:${t.mode}`).join(),
            pictures: [...document.querySelectorAll('.pl-subs-canvas')].some(c => !c.hidden),
            pref: Object.values(JSON.parse(localStorage.getItem('aniroll_subs_pref') || '{}'))[0],
        }));
        await p.evaluate(() => localStorage.removeItem('aniroll_subs_pref'));
        check('player: the subtitles picked carry over to the next episode and go to the account', keptSubs.text === 'English:hidden' && !keptSubs.pictures && keptSubs.pref?.label === 'English'
            && sentSubs?.label === 'English', { ...keptSubs, sentSubs });
        if (pageErrors.length) errors.push(...pageErrors.map(e => `player: ${e}`));
        await p.close();
    }
    }, async () => {
    // Stack on, from audio tracks on: a page of its own, on the show's page first like the part before
    {
        const { p, pageErrors, saves, calls } = await playerPage(true);
        await p.goto(base + '/#/anime/101/full');
        await idle(p, 3000);
        const playHash = '#/play/101/2';

        // Audio tracks: a second section in the menu; picking the dub asks Jellyfin again with that track and
        // goes on from the same spot; the next episode of the show starts with the dub
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/6'));
        await idle(p, 3000);
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 6; });
        await until(p, () => { const v = document.getElementById('player-video'); return !v.seeking && v.currentTime >= 5.9; });
        await p.mouse.move(640, 500);
        await p.click('[data-act="subs"]').catch(() => {});
        await p.waitForSelector('[data-audio]', { timeout: 3000 }).catch(() => {});
        const audioMenu = await p.evaluate(() => ({
            titles: [...document.querySelectorAll('.pl-menu-title')].map(e => e.textContent),
            audio: [...document.querySelectorAll('[data-audio]')].map(e => `${e.textContent.trim()}:${e.getAttribute('aria-checked')}`),
        }));
        await p.click('[data-audio="5"]').catch(() => {});
        await idle(p, 2500);
        const dubbed = await p.evaluate(() => ({ time: document.getElementById('player-video').currentTime,
            pref: JSON.parse(localStorage.getItem('aniroll_audio_pref') || '{}') }));
        const asked = calls.filter(c => c.type === 'PlaybackInfo' && c.item === 'ep6').map(c => c.audio);
        await p.mouse.move(600, 500);
        await p.click('[data-act="subs"]').catch(() => {});
        await p.waitForSelector('[data-audio="5"][aria-checked="true"]', { timeout: 3000 }).catch(() => {});
        const checkedAfter = await p.evaluate(() => document.querySelector('[data-audio][aria-checked="true"]')?.dataset.audio);
        await p.keyboard.press('Escape');
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/7'));
        await idle(p, 3000);
        const nextAsked = calls.filter(c => c.type === 'PlaybackInfo' && c.item === 'ep7').map(c => c.audio);
        const reportedAudio = calls.filter(c => c.type === 'Playing' && c.body?.ItemId === 'ep7').map(c => c.body.AudioStreamIndex);
        // A track other than the file's first: never the file as it is (the browser would play the first),
        // Jellyfin repackages it with that track — on the switch and when the next episode starts with the dub
        const remuxed = calls.filter(c => c.type === 'remux').map(c => `${c.item}:${c.audio}`);
        const noDirect = calls.filter(c => c.type === 'PlaybackInfo' && c.body?.EnableDirectPlay === false).map(c => `${c.item}:${c.audio}`);
        const nextMethod = await p.evaluate(() => document.getElementById('player-method')?.textContent);
        check('player: audio tracks in the menu, switching asks Jellyfin for that track from the same spot, the show remembers the dub',
            audioMenu.titles.join() === 'Audio,Subtitles,Timing,Size' && audioMenu.audio.join('|') === 'Japanese - Opus - Stereo:true|English - Opus - Stereo:false'
            && asked.join() === ',5' && dubbed.time > 4 && checkedAfter === '5'
            && Object.values(dubbed.pref).some(v => v.lang === 'eng') && reportedAudio.includes(5) && !reportedAudio.includes(1),
            { audioMenu, asked, dubbed, checkedAfter, nextAsked, reportedAudio });
        check('player: the dub (not the first track) is repackaged by Jellyfin, never played from the file as it is',
            remuxed.includes('ep6:5') && remuxed.includes('ep7:5') && noDirect.join() === 'ep6:5,ep7:5'
            && nextAsked.join() === ',5' && nextMethod === 'Server repackages the file',
            { remuxed, noDirect, nextAsked, nextMethod });

        // Quality & stats: Auto (measured), Maximum and Jellyfin's bitrate steps; a step asks Jellyfin again under that
        // bitrate from the same spot and is kept; I shows the stats for nerds
        await p.mouse.move(640, 500);
        await p.click('[data-act="settings"]').catch(() => {});
        await p.waitForSelector('[data-page="quality"]', { timeout: 3000 }).catch(() => {});
        const mainRows = await p.$$eval('.pl-menu-row .pl-menu-row-label', els => els.map(e => e.textContent));
        await p.click('[data-page="quality"]').catch(() => {});
        await p.waitForSelector('[data-quality]', { timeout: 3000 }).catch(() => {});
        const qMenu = await p.$$eval('[data-quality]', els => els.map(e => `${e.textContent.trim()}:${e.getAttribute('aria-checked')}`));
        const before7 = calls.filter(c => c.type === 'PlaybackInfo' && c.item === 'ep7').length;
        await p.click('[data-quality="4000000"]').catch(() => {});
        await idle(p, 2500);
        const asked7 = calls.filter(c => c.type === 'PlaybackInfo' && c.item === 'ep7').slice(before7).map(c => c.bitrate);
        const kept = await p.evaluate(() => localStorage.getItem('aniroll_player_quality'));
        await p.keyboard.press('i');
        await until(p, () => [...document.querySelectorAll('.pl-stats-row')].find(r => r.firstElementChild.textContent === 'Quality')?.lastElementChild.textContent === '4 Mbps', null, 3000);
        const nerd = await p.evaluate(() => ({ shown: !document.querySelector('.pl-stats').hidden,
            titles: [...document.querySelectorAll('.pl-stats-title')].map(e => e.textContent),
            quality: [...document.querySelectorAll('.pl-stats-row')].find(r => r.firstElementChild.textContent === 'Quality')?.lastElementChild.textContent }));
        await p.keyboard.press('i');
        const nerdGone = await p.evaluate(() => document.querySelector('.pl-stats').hidden);
        await p.evaluate(() => localStorage.removeItem('aniroll_player_quality'));
        check('player: quality menu (Auto measured, Maximum, bitrate steps) asks Jellyfin under the bitrate and keeps it; I toggles the stats',
            mainRows.includes('Quality') && mainRows.includes('Speed') && /^Auto \(\d/.test(qMenu[0] || '') && qMenu[0].endsWith(':true') && /^Maximum \(120 Mbps\)/.test(qMenu[1] || '') && qMenu.some(q => q.startsWith('4 Mbps'))
            && asked7.join() === '4000000' && kept === '4000000' && calls.some(c => c.type === 'bitrateTest')
            && nerd.shown && nerd.titles.join() === 'Playback,Source,Stream,This browser' && nerd.quality === '4 Mbps' && nerdGone,
            { qMenu: qMenu.slice(0, 3), asked7, kept, nerd, nerdGone });

        // Away from home in Auto: with the server's upload set to 20 Mbit/s, a file averaging 18 has no room for its
        // peaks, so Jellyfin is asked again a step lower (15); buffering three times then steps down once more (10),
        // kept for this server, and picking Auto again forgets that
        await p.evaluate((url) => localStorage.setItem('aniroll_jf_upload', JSON.stringify({ url, bps: 20e6 })), JF_URL);
        const beforeUp = calls.length;
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/6'));
        await idle(p, 3000);
        const upAsked = calls.slice(beforeUp).filter(c => c.type === 'PlaybackInfo' && c.item === 'ep6').map(c => c.bitrate);
        await p.evaluate(() => document.getElementById('player-video').play().catch(() => {}));
        await p.waitForTimeout(5500); // Auto steps down only after the clip has really played for a while (the app's own clock)
        const beforeStall = calls.length;
        await p.evaluate(() => { const v = document.getElementById('player-video'); for (let i = 0; i < 3; i++) v.dispatchEvent(new Event('waiting')); });
        await idle(p, 2500);
        const stallAsked = calls.slice(beforeStall).filter(c => c.type === 'PlaybackInfo' && c.item === 'ep6').map(c => c.bitrate);
        const fallback = await p.evaluate(() => JSON.parse(localStorage.getItem('aniroll_player_fallback') || '{}'));
        await p.mouse.move(640, 500);
        await p.click('[data-act="settings"]').catch(() => {});
        await p.waitForSelector('[data-page="quality"]', { timeout: 3000 }).catch(() => {});
        await p.click('[data-page="quality"]').catch(() => {});
        await p.waitForSelector('[data-quality]', { timeout: 3000 }).catch(() => {});
        const autoLabel = await p.$eval('[data-quality="auto"]', e => e.textContent.trim()).catch(() => '');
        await p.click('[data-quality="auto"]').catch(() => {});
        await idle(p, 2500);
        const forgotten = await p.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('aniroll_player_fallback') || '{}')).length);
        await p.keyboard.press('Escape');
        await p.evaluate(() => localStorage.removeItem('aniroll_jf_upload'));
        check('player: away from home Auto leaves room for peaks under the upload set, steps down after buffering, kept per server, Auto again forgets it',
            // twice: the show plays the dub, so the file as it is first, then repackaged with that track
            upAsked.join() === '20000000,15000000,20000000,15000000' && stallAsked.join() === '10000000' && Object.values(fallback)[0]?.bps === 10e6
            && /^Auto \(10 Mbps\)/.test(autoLabel) && forgotten === 0, { upAsked, stallAsked, fallback, autoLabel, forgotten });

        // Test speed in the Quality menu: three downloads from Jellyfin, the result as a note; stuttering five
        // times in one episode offers the test once a session
        const toastWith = (re) => p.evaluate(src => [...document.querySelectorAll('#toast-container .toast')].map(t => t.textContent).find(t => new RegExp(src).test(t)) || '', re.source);
        const beforeTest = calls.length;
        await p.mouse.move(640, 500);
        await p.click('[data-act="settings"]').catch(() => {});
        await p.waitForSelector('[data-page="quality"]', { timeout: 3000 }).catch(() => {});
        await p.click('[data-page="quality"]').catch(() => {});
        await p.waitForSelector('[data-speedtest]', { timeout: 3000 }).catch(() => {});
        await p.click('[data-speedtest]').catch(() => {});
        await p.waitForFunction(() => [...document.querySelectorAll('#toast-container .toast')].some(t => /Jellyfin to this device/.test(t.textContent)), null, { timeout: 8000 }).catch(() => {});
        const tested = { sizes: calls.slice(beforeTest).filter(c => c.type === 'bitrateTest').map(c => c.size), note: await toastWith(/Jellyfin to this device/) };
        await p.evaluate(() => document.querySelectorAll('#toast-container .toast').forEach(t => t.remove()));
        await p.click('[data-act="settings"]').catch(() => {});
        await p.waitForSelector('[data-page="quality"]', { timeout: 3000 }).catch(() => {});
        await p.click('[data-page="quality"]').catch(() => {});
        await p.waitForSelector('[data-quality="4000000"]', { timeout: 3000 }).catch(() => {});
        await p.click('[data-quality="4000000"]').catch(() => {});
        await idle(p, 2500);
        // Stutters right after the switch don't count, and that quiet time starts only once the new stream loads:
        // one at a time until the offer comes, instead of five after a guessed wait
        await p.waitForTimeout(5000); // the app ignores stutters for a while after a switch (its own timer), the loop below handles the rest
        await p.evaluate(async () => {
            const v = document.getElementById('player-video');
            const offered = () => [...document.querySelectorAll('#toast-container .toast')].some(t => /Stuttering\?/.test(t.textContent));
            for (let i = 0; i < 60 && !offered(); i++) {
                if (v.paused) await v.play().catch(() => {});
                v.dispatchEvent(new Event('waiting'));
                await new Promise(r => setTimeout(r, 250));
            }
        });
        const stutterNote = await toastWith(/Stuttering\?/);
        await p.evaluate(() => { document.querySelectorAll('#toast-container .toast').forEach(t => t.remove()); localStorage.removeItem('aniroll_player_quality'); });
        check('player: Test speed in the Quality menu measures three times and says what plays smoothly; five stutters offer it',
            tested.sizes.join() === '1000000,8000000,8000000' && /about [\d.]+ Mbps\. Up to [\d.]+ Mbps should play smoothly/.test(tested.note)
            && /Test speed$/.test(stutterNote), { ...tested, stutterNote });

        // Connected with an API key, Jellyfin keeps nothing for the user by itself: AniRoll writes the spot
        // where it stopped, and "played" from 90 %, for the user
        await p.evaluate(() => localStorage.setItem('aniroll_jf_kind', 'key'));
        const before = calls.length;
        await p.evaluate(h => { location.hash = h; }, playHash);
        await idle(p, 3000);
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 9; });
        await until(p, () => { const v = document.getElementById('player-video'); return !v.seeking && v.currentTime >= 8.9; });
        await p.evaluate(() => { location.hash = '#/anime/101/full'; });
        await untilTrue(() => calls.some(c => c.type === 'userData' && c.item === 'ep2' && c.body?.PlaybackPositionTicks > 0));
        await p.evaluate(h => { location.hash = h; }, playHash);
        await idle(p, 3000);
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 18.3; return v.play(); }).catch(() => {});
        await until(p, () => document.getElementById('player-video').currentTime > 18.5);
        await p.evaluate(() => { location.hash = '#/anime/101/full'; });
        await untilTrue(() => calls.some(c => c.type === 'userData' && c.item === 'ep2' && c.body?.Played === true));
        await p.evaluate(() => localStorage.setItem('aniroll_jf_kind', 'user'));
        const userData = calls.slice(before).filter(c => c.type === 'userData' && c.item === 'ep2');
        const resumeAt = userData.find(c => c.body?.PlaybackPositionTicks > 0 && !c.body.Played);
        const played = userData.filter(c => c.body?.Played === true);
        check('player: with an API key, the resume spot and "played" (once) go to Jellyfin for the user',
            !!resumeAt && Math.abs(resumeAt.body.PlaybackPositionTicks / 1e7 - 9) < 1.5 && played.length === 1 && played[0].item === 'ep2' && !!played[0].user,
            userData.map(c => ({ item: c.item, user: !!c.user, body: c.body })));

        // The last episode Jellyfin has: a card instead of a black frame, with what is next and a way back
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/12'));
        await idle(p, 3000);
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 19; return v.play(); }).catch(() => {});
        await until(p, () => { const b = document.querySelector('.pl-end'); return !!b && !b.hidden; }, null, 8000);
        const endCard = await p.evaluate(() => { const b = document.querySelector('.pl-end');
            return { shown: !!b && !b.hidden, kicker: b?.querySelector('.pl-next-kicker')?.textContent, title: b?.querySelector('.pl-end-title')?.textContent,
                back: !!b?.querySelector('a[href^="#/anime/"]') }; });
        check('player: the last episode ends on a card saying what is next, with a way back', endCard.shown && !!endCard.kicker && !!endCard.title && endCard.back, endCard);

        // The server cannot convert (graphics card full): a clear message, no endless spinner, the conversion ended
        await p.evaluate(h => { location.hash = h; }, playHash.replace(/\/2$/, '/5'));
        await idle(p, 3500);
        const failed = await p.evaluate(() => ({ text: document.getElementById('player-status')?.textContent.trim(), error: document.getElementById('player-status')?.classList.contains('error') }));
        const segTries = calls.filter(c => c.type === 'segment').length;
        check('player: a failed conversion says so at once (no endless retrying), with Try again',
            failed.error && /could not convert/.test(failed.text || '') && /Try again/.test(failed.text || '') && segTries <= 2, { ...failed, segTries });
        check('player: no errors', !pageErrors.length, pageErrors);
        await p.close();
    }

    // v134: a double episode, the keys and what they show, the media keys, segments on the wave, intros
    // skipped by themselves, and the AniList progress mirrored to Jellyfin season by season
    {
        const { p, pageErrors, saves, calls } = await playerPage(true);
        await p.goto(base + '/#/play/101/10');
        await p.waitForFunction(() => { const v = document.getElementById('player-video'); return v && v.readyState >= 2; }, null, { timeout: 10000 }).catch(() => {});
        await until(p, () => document.querySelector('.pl-seek-seg') && document.querySelector('.pl-next-title')?.textContent);
        const dbl = await p.evaluate(() => ({
            label: document.getElementById('player-episode')?.textContent || '',
            title: document.title,
            next: document.querySelector('.pl-next-title')?.textContent || '',
            thumb: !document.querySelector('.pl-next-thumb')?.hidden,
            session: navigator.mediaSession?.metadata ? { title: navigator.mediaSession.metadata.title, artist: navigator.mediaSession.metadata.artist } : null,
            segs: [...document.querySelectorAll('.pl-seek-seg')].map(x => x.dataset.type),
        }));
        check('player: a double-episode file plays as episodes 10–11, Up next is 12 with its picture, the tab and media keys know it',
            /Episodes 10–11/.test(dbl.label) && /Episodes 10–11/.test(dbl.title) && /Episode 12/.test(dbl.next) && dbl.thumb
            && /Episodes 10–11/.test(dbl.session?.title || '') && !!dbl.session?.artist, dbl);
        check('player: the intro shows as a stretch on the wave', dbl.segs.join() === 'Intro', dbl.segs);

        // The label over the wave names the intro when the pointer is in it
        const seek = await p.$('.pl-seek');
        const box = await seek.boundingBox();
        await p.mouse.move(box.x + box.width * (5 / 20), box.y + box.height / 2);
        await until(p, () => document.querySelector('.pl-seek-hover-seg')?.textContent === 'Intro', null, 3000);
        const hover = await p.evaluate(() => ({ seg: document.querySelector('.pl-seek-hover-seg')?.textContent, hidden: document.querySelector('.pl-seek-hover-seg')?.hidden,
            time: document.querySelector('.pl-seek-hover-time')?.textContent }));
        check('player: hovering the intro says so next to the time', hover.seg === 'Intro' && !hover.hidden && /^0:0[45]$/.test(hover.time || ''), hover);
        // Chapters from the file: a mark where one starts (none at 0), its name in the label
        await p.mouse.move(box.x + box.width * (17 / 20), box.y + box.height / 2);
        await until(p, () => document.querySelector('.pl-seek-hover-seg')?.textContent === 'Part B', null, 3000);
        const chap = await p.evaluate(() => ({ marks: document.querySelectorAll('.pl-seek-chapter').length,
            left: document.querySelector('.pl-seek-chapter')?.style.left, label: document.querySelector('.pl-seek-hover-seg')?.textContent }));
        check('player: chapters from the file as marks on the wave, the name when hovering', chap.marks === 1 && /^7[45]/.test(chap.left || '') && chap.label === 'Part B', chap);
        // Jellyfin's trickplay pictures over the wave: the 320 px set, picture 2 of the first tile at 17 s
        const thumb = await p.evaluate(() => { const t = document.querySelector('.pl-seek-thumb'); return { hidden: t?.hidden, bg: t?.style.backgroundImage, pos: t?.style.backgroundPosition, size: t?.style.backgroundSize }; });
        check('player: preview pictures from Jellyfin over the wave', !thumb.hidden && /\/Trickplay\/320\/0\.jpg\?mediaSourceId=/.test(thumb.bg || '') && thumb.pos === '-160px 0px' && thumb.size === '1600px auto', thumb);

        // Keys: volume shows its number, ] speeds up, 5 jumps to half
        await p.mouse.move(640, 300);
        await p.keyboard.press('ArrowDown');
        await until(p, () => !document.querySelector('.pl-osd')?.hidden, null, 3000);
        const osd = await p.evaluate(() => ({ text: document.querySelector('.pl-osd')?.textContent, shown: !document.querySelector('.pl-osd')?.hidden }));
        await p.keyboard.press(']');
        await p.keyboard.press('5');
        await until(p, () => { const v = document.getElementById('player-video'); return v.playbackRate === 1.25 && v.currentTime >= v.duration / 2 - 1.5; }, null, 3000);
        const keys = await p.evaluate(() => { const v = document.getElementById('player-video'); return { rate: v.playbackRate, t: v.currentTime, d: v.duration }; });
        check('player: keys answer on screen — volume, ] for speed, 5 for half way', osd.shown && /^Volume \d+ %$/.test(osd.text || '') && keys.rate === 1.25 && Math.abs(keys.t - keys.d / 2) < 1.5, { osd, keys });
        await p.keyboard.press('[');

        // Past 90 %: AniList gets 11, the file's last episode, not 10
        const before = saves.length;
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 18.8; return v.play(); }).catch(() => {});
        await untilTrue(() => saves.length > before);
        const written = saves.slice(before);
        check('player: a double episode saves its last episode to AniList', written.length === 1 && written[0].progress === 11, written);

        // Intros skip themselves once switched on for the show, with a way back. The video above ran into its
        // last second: stop it there first, or the end card covers the settings button and the click misses
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.pause(); v.currentTime = 1; });
        await p.waitForFunction(() => !document.getElementById('player-video').ended, null, { timeout: 2000 }).catch(() => {});
        await p.click('[data-act="settings"]');
        await p.waitForSelector('[data-autoskip]', { timeout: 3000 }).catch(() => {});
        await p.click('[data-autoskip]').catch(() => {});
        await p.waitForFunction(() => JSON.parse(localStorage.getItem('aniroll_autoskip') || '{}').m101 === 1, null, { timeout: 3000 }).catch(() => {});
        await p.evaluate(() => { const v = document.getElementById('player-video'); v.currentTime = 1.2; return v.play(); }).catch(() => {});
        // Waits for the jump itself: under load the video reaches the intro later
        await p.waitForFunction(() => document.getElementById('player-video').currentTime >= 13.9, null, { timeout: 8000 }).catch(() => {});
        const auto = await p.evaluate(() => ({ t: document.getElementById('player-video').currentTime, osd: document.querySelector('.pl-osd')?.textContent || '',
            undo: !!document.querySelector('.pl-osd-act'), kept: JSON.parse(localStorage.getItem('aniroll_autoskip') || '{}') }));
        check('player: intros skip themselves for a show once asked, with Undo', auto.t >= 13.9 && /Skipped intro/.test(auto.osd) && auto.undo && auto.kept.m101 === 1, auto);

        // AniList progress mirrored to Jellyfin: only season 1, up to that episode, not what was played already
        await p.route('https://graphql.anilist.co/**', route => {
            const body = route.request().postDataJSON();
            if (/^\s*mutation/.test(body.query) && /SaveMediaListEntry/.test(body.query)) {
                return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { SaveMediaListEntry: {
                    id: 5, mediaId: 101, status: 'CURRENT', score: 0, progress: 3, progressVolumes: 0, repeat: 0, notes: null, startedAt: null, completedAt: null } } }) });
            }
            return route.fallback();
        });
        const playedBefore = calls.filter(c => c.type === 'played').length;
        await p.evaluate((v) => import(window.__module('api.js')).then(api => api.saveMediaListEntry({ id: 5, progress: 3 }, 'e2e-token')));
        await untilTrue(() => calls.filter(c => c.type === 'played').length >= playedBefore + 2);
        const scoreOnly = calls.filter(c => c.type === 'played').length;
        await p.evaluate((v) => import(window.__module('api.js')).then(api => api.saveMediaListEntry({ id: 5, scoreRaw: 80 }, 'e2e-token')));
        await p.waitForTimeout(1200); // a score change must touch nothing: a negative result needs the time to pass
        const marked = calls.filter(c => c.type === 'played').map(c => c.item);
        check('jellyfin: progress 3 marks episodes 2 and 3 of the right season played, a score change touches nothing',
            marked.slice(playedBefore).join() === 'ep2,ep3' && calls.filter(c => c.type === 'played').length === scoreOnly, { marked });
        check('player v134: no errors', !pageErrors.length, pageErrors);
        await p.close();
    }

    // Leaving before the first picture: the conversion Jellyfin started must still be ended
    {
        const { p } = await playerPage(true);
        const ended = [];
        const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
        // Registered after the mock, so these answer first: the playlist never arrives, the end of the conversion is noted
        await p.route(/\/videos\/ep5\/master\.m3u8/, () => { /* stays pending */ });
        await p.route(/\/Videos\/ActiveEncodings/, route => {
            if (route.request().method() === 'DELETE') ended.push(new URL(route.request().url()).searchParams.get('playSessionId'));
            return route.fulfill({ status: 204, headers: CORS });
        });
        await p.goto(base + '/#/play/101/5');
        await p.waitForTimeout(1500); // the session has to be started for leaving to end it: not visible from the page
        await p.goto(base + '/#/');
        await untilTrue(() => ended.includes('ps-ep5'), 3000);
        check('player: leaving while the stream is still loading ends the conversion', ended.includes('ps-ep5'), { ended });
        await p.close();
    }
    }];

    groups.seats = async () => {
    // A full house: logged in, the app waits on the waiting page with the place in line, nothing of the app
    // underneath, and lets the person in by itself once the server has a seat; logout gives the seat back
    {
        const sq = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        sq.on('pageerror', e => errors.push(`seats: ${e.message}`));
        const seatCalls = [];
        await sq.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
        await sq.route(`${base}/api/**`, route => {
            const p = new URL(route.request().url()).pathname;
            if (p === '/api/admin/stats') {
                const now = Date.now();
                return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ now, max: 100, seats: 1, vip: 1, queue: 1, watching: 0, parties: 0,
                    samples: Array.from({ length: 90 }, (_, i) => ({ t: now - (90 - i) * 60000, seats: i % 7, vip: 1, queue: 0, req: 20 + i, watching: 0 })),
                    vips: [{ id: 6649000, name: 'tester' }], maintenance: null, online: [{ key: 'vip:6649000', name: 'tester', vip: true, seen: now }],
                    waiting: [{ key: 'u:5', name: 'someone', since: now }], accounts: { backgroundSync: 1, jellyfin: 1, webhooks: 0 },
                    anilist: { syncPausedFor: 0, verifyPausedFor: 0, browsersPausedNow: 1, serverCallsLastMin: 4, serverBudget: 30,
                        hour: { sync: 0, verify: 0, browser: 1 }, day: { sync: 0, verify: 0, browser: 2 }, last: { sync: 0, verify: 0, browser: now - 60000 },
                        recent: [{ at: now - 60000, kind: 'browser', status: 429 }] }, errors: { count: 0, latest: [] }, server: { uptime: 60000, rss: 1e8, node: 'v24' } }) });
            }
            if (p !== '/api/seat') return route.fulfill({ contentType: 'application/json', body: '{"maintenance":false}' });
            seatCalls.push({ method: route.request().method(), auth: route.request().headers().authorization || '' });
            const posts = seatCalls.filter(c => c.method === 'POST').length;
            const body = posts <= 2 ? { seat: false, position: posts === 1 ? 3 : 1, waiting: 3, max: 100 } : { seat: true, vip: false, max: 100 };
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
        });
        await sq.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await sq.addInitScript(({ id, name }) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
        }, VIEWER);
        await sq.clock.install();
        await sq.goto(base + '/#/');
        await sq.waitForTimeout(1500);
        const full = await sq.evaluate(() => ({ page: !!document.getElementById('seat-wait'), line: document.querySelector('.seat-wait-line')?.textContent.trim(),
            app: !!document.querySelector('.home-section, #continue-watching') }));
        await sq.clock.runFor(16000);
        await sq.waitForTimeout(300);
        const next = await sq.evaluate(() => document.querySelector('.seat-wait-line')?.textContent.trim());
        await sq.clock.runFor(16000);
        await sq.waitForTimeout(2500);
        const inside = await sq.evaluate(() => ({ page: !!document.getElementById('seat-wait'), app: !!document.querySelector('.home-section, #continue-watching') }));
        check('seats: a full house shows the waiting page and the place in line, then lets in by itself',
            full.page && /number 3 in line/.test(full.line || '') && !full.app && /next in line/.test(next || '') && !inside.page && inside.app
            && seatCalls.every(c => c.auth === 'Bearer e2e-token'), { full, next, inside, calls: seatCalls.length });
        // The mock account is the owner's id: the link shows, the page draws the numbers
        const adminView = await sq.evaluate(async () => {
            const link = document.getElementById('admin-link')?.hidden === false;
            location.hash = '#/admin';
            await new Promise(r => setTimeout(r, 50));
            return link;
        });
        await sq.clock.runFor(2000);
        await sq.waitForTimeout(1200);
        const adminPage = await sq.evaluate(() => ({ tiles: document.querySelectorAll('.adm-tile').length, charts: document.querySelectorAll('.adm-chart svg').length,
            online: document.querySelector('#adm-online')?.textContent || '', letIn: !!document.querySelector('[data-let-in]'),
            anilist: document.querySelector('#adm-anilist')?.textContent.replace(/\s+/g, ' ') || '' }));
        check('admin: the owner sees tiles, four charts, who is online and who waits, and whether AniList limits AniRoll',
            adminView && adminPage.tiles === 7 && adminPage.charts === 4 && /tester/.test(adminPage.online) && adminPage.letIn
            && /1 browser rate limited/.test(adminPage.anilist) && /A browser/.test(adminPage.anilist), { adminView, ...adminPage });
        await sq.evaluate((v) => import(window.__module('auth.js')).then(m => m.logout()));
        await sq.waitForTimeout(800);
        check('seats: logout gives the seat back', seatCalls.some(c => c.method === 'DELETE'), seatCalls.map(c => c.method));
        await sq.close();
    }

    // Anyone else: no Admin link, and #/admin shows no numbers (the server would refuse them too)
    {
        const na = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        na.on('pageerror', e => errors.push(`admin, not owner: ${e.message}`));
        await na.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
        await na.route(`${base}/api/**`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"maintenance":false}' }));
        await na.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await na.addInitScript(() => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            localStorage.setItem('aniroll_user', JSON.stringify({ id: 1, name: 'someone', avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
            localStorage.setItem('aniroll_user_ts', String(Date.now()));
            localStorage.setItem('aniroll_seen_changes', '9999');
        });
        await na.goto(base + '/#/admin');
        await idle(na, 2500);
        const other = await na.evaluate(() => ({ link: document.getElementById('admin-link')?.hidden, text: document.querySelector('.adm-page')?.textContent || '',
            tiles: document.querySelectorAll('.adm-tile').length }));
        check('admin: no link and no numbers for anyone but the owner', other.link === true && /only for AniRoll/.test(other.text) && !other.tiles, other);
        await na.close();
    }

    };

    // "What's new": returning visitors get everything they have not confirmed, on every visit until "Got it";
    // new visitors never get a pop-up
    async function visitor(storage, time) {
        const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        if (time) await p.clock.install({ time });
        await p.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
        await p.route(`${base}/api/**`, route => route.fulfill({ contentType: 'application/json', body: '{"maintenance":false}' }));
        await p.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
        await p.addInitScript(entries => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); for (const [k, v] of entries) localStorage.setItem(k, v); } }, Object.entries(storage));
        p.on('pageerror', e => errors.push(`whatsnew: ${e.message}`));
        await p.goto(base + '/#/');
        if (time) await p.clock.runFor(4000); else await p.waitForTimeout(4000);
        return p;
    }
    const dialogTitle = (p) => p.evaluate(() => document.querySelector('.whatsnew .modal-title')?.textContent || null);

    // In two parts that run side by side
    groups.misc = [async () => {
    // "Reduce motion": no smooth scrolling (Lenis marks <html>), no cards flying in, no count-up
    const calm = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    await calm.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
    await calm.route(`${base}/api/**`, route => route.fulfill({ contentType: 'application/json', body: '{"maintenance":false}' }));
    await calm.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await calm.goto(base + '/#/');
    await idle(calm, 1500);
    const motion = await calm.evaluate(() => ({
        lenis: document.documentElement.classList.contains('lenis'),
        hiddenCards: [...document.querySelectorAll('.media-card, .landing-feature')].filter(el => getComputedStyle(el).opacity !== '1').length,
        transition: getComputedStyle(document.querySelector('.glass-btn') || document.body).transitionDuration,
    }));
    check('reduced motion: no smooth scrolling, no fly-in, no transitions',
        !motion.lenis && motion.hiddenCards === 0 && motion.transition.split(',').every(t => parseFloat(t) < 0.001), motion);
    await calm.close();


    // The move's notice ran until 1 November 2026 (notifyUntil): seen from before then
    const back = await visitor({ aniroll_theme: 'dark' }, new Date(2026, 9, 30, 12, 0));
    const both = await back.evaluate(() => [...document.querySelectorAll('.whatsnew .whatsnew-heading')].map(h => h.textContent));
    check('returning visitor who confirmed nothing: every change, oldest (the move) first',
        (await dialogTitle(back)) === 'A few things changed' && both[0] === 'A few things moved' && both.length === CHANGE_COUNT && both[2].startsWith('Roll recommendations') && both[3].startsWith('Material 3') && both[4].startsWith('A new Home') && both[5].startsWith('Starting soon') && both[6].startsWith('Material 3 for everyone') && both[7].startsWith('Browse by tag') && both[8].startsWith('Next episode'), both);
    const demoTabs = await back.$$eval('.whatsnew-bar [data-k]', els => els.map(e => e.dataset.k).join(','));
    check('notice: animation ends on the new tab order', demoTabs === 'home,list,roll,discover,social', demoTabs);
    await back.click('.whatsnew [data-close]');
    const after = await back.evaluate(() => ({
        stored: localStorage.getItem('aniroll_seen_changes'),
        hint: document.querySelectorAll('.whatsnew-hint').length,
        open: !!document.querySelector('.whatsnew'),
    }));
    check('notice: closes, remembers, points at the real tabs', !after.open && after.stored && after.hint >= 2, after);
    await back.reload();
    await back.waitForTimeout(3000);
    check('notice: gone once confirmed', (await dialogTitle(back)) === null);
    await back.close();

    // Confirmed the move with "Got it" already: only what came after it
    const confirmed = await visitor({ aniroll_theme: 'dark', aniroll_seen_changes: '2026-09-22' });
    const only = await confirmed.evaluate(() => ({ title: document.querySelector('.whatsnew .modal-title')?.textContent, demo: !!document.querySelector('.whatsnew-demo'), sections: document.querySelectorAll('.whatsnew .whatsnew-entry').length }));
    check('returning visitor who confirmed the move: only what came after, no tab animation', only.title === 'A few things changed' && !only.demo && only.sections === CHANGE_COUNT - 1, only);
    await confirmed.close();

    const fresh = await visitor({});
    check('new visitor: no notice', (await dialogTitle(fresh)) === null);
    // Landing: headline in words, a roll to try in the hero, a tour whose tabs switch the clip, Watch Party as an invite
    const landing = await fresh.evaluate(async () => {
        const words = document.querySelectorAll('.landing-title .lw').length;
        // The hero's roll gets its covers from the trending shows the page loads anyway
        for (let i = 0; i < 40 && document.getElementById('try-roll')?.disabled; i++) await new Promise(r => setTimeout(r, 100));
        const machine = { window: !!document.querySelector('.lp-hero #try-window .roll-item img'), ready: document.getElementById('try-roll')?.disabled === false };
        const items = [...document.querySelectorAll('.landing-tour-item')];
        items[1]?.click();
        const navTop = document.getElementById('navbar').classList.contains('is-scrolled');
        window.scrollTo(0, 400);
        await new Promise(r => setTimeout(r, 300));
        const navScrolled = document.getElementById('navbar').classList.contains('is-scrolled') && !navTop;
        const invite = document.querySelector('.lp-invite-title')?.textContent;
        const also = document.querySelectorAll('.lp-also p').length;
        const oldCards = document.querySelectorAll('.landing-feature, .landing-stage, .landing-try').length;
        return { words, machine, invite, also, oldCards, items: items.length, active: document.querySelector('.landing-tour-frame video.active')?.dataset.tour,
            selected: items[1]?.getAttribute('aria-selected'), navScrolled };
    });
    check('landing: headline words, a roll ready in the hero with a cover showing, tour switches clips (the player included)',
        landing.words === 6 && landing.machine.window && landing.machine.ready && landing.items === 4 && landing.active === 'calendar' && landing.selected === 'true', landing);
    check('landing: nav frosted once scrolled; Watch Party as an invite, a compact row for the rest, no old cards',
        landing.navScrolled && landing.invite === 'Mika is hosting a Watch Party' && landing.also === 4 && landing.oldCards === 0, landing);
    // The roll stops exactly on the winner: every cover is the window's size, none of the next one shows
    const tryRoll = await fresh.evaluate(async () => {
        const btn = document.getElementById('try-roll');
        btn.click();
        for (let i = 0; i < 80 && btn.textContent !== 'Roll again'; i++) await new Promise(r => setTimeout(r, 100));
        const win = document.getElementById('try-window').getBoundingClientRect();
        const items = [...document.querySelectorAll('#try-reel .roll-item')].map(el => el.getBoundingClientRect());
        const last = items[items.length - 1];
        return { done: btn.textContent === 'Roll again', items: items.length, offset: Math.abs(last.top - win.top),
            sizes: items.every(r => Math.abs(r.height - win.height) < 0.5) };
    });
    check('landing: the roll stops on one whole cover, each cover the window’s size',
        tryRoll.done && tryRoll.items > 3 && tryRoll.offset < 0.5 && tryRoll.sizes, tryRoll);
    // Material 3 only: shaped tiles with trending covers, the colour section with its clip, no design switch
    const m3landing = await fresh.evaluate(() => ({ design: document.documentElement.dataset.design, tiles: document.querySelectorAll('.lp-tile').length,
        colour: document.querySelectorAll('.lp-also [data-preview-seed]').length > 1, tryDesign: !!document.querySelector('[data-try-design], .landing-designs') }));
    // The colour shapes: the page in that palette for a look, nothing stored, back with "From the show"
    const palette = await fresh.evaluate(async () => {
        const primary = () => getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim();
        const before = primary();
        document.querySelector('[data-preview-seed="#006a6a"]').click();
        for (let i = 0; i < 80 && primary() === before; i++) await new Promise(r => setTimeout(r, 100));
        const picked = primary();
        const pressed = document.querySelector('[data-preview-seed="#006a6a"]').getAttribute('aria-pressed');
        const stored = localStorage.getItem('aniroll_m3_seed');
        document.querySelector('[data-preview-seed=""]').click();
        // The way back is a tween too: wait until it lands (up to 8 s, it takes longer with several groups at once)
        for (let i = 0; i < 80 && primary() !== before; i++) await new Promise(r => setTimeout(r, 100));
        return { before, picked, pressed, stored, after: primary() };
    });
    check('landing: a colour shape turns the page into its palette, keeps nothing, and goes back',
        palette.picked !== palette.before && palette.pressed === 'true' && palette.stored === null && palette.after === palette.before, palette);
    check('landing: Material 3 only, shapes behind the roll, the colours section, no design switch',
        m3landing.design === 'm3' && m3landing.tiles === 2 && m3landing.colour && !m3landing.tryDesign, m3landing);

    // Anime DNA: example viewers drawn in the page, and an own list by name (the server's answer stands in here)
    const sampleLists = JSON.parse(fs.readFileSync(path.join(ROOT, 'media', 'dna-samples.json'), 'utf8'))[1].lists;
    const dnaPosts = [];
    await fresh.route(`${base}/api/dna/try`, route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { open: true, left: 1, again: 0 } });
        dnaPosts.push(route.request().postDataJSON());
        return route.fulfill({ json: { name: 'Someone', lists: sampleLists, left: 0 } });
    });
    await fresh.evaluate(() => document.querySelector('.lp-dna').scrollIntoView());
    await fresh.waitForSelector('.lp-dna-stage svg', { timeout: 10000 }).catch(() => {});
    const dnaFirst = await fresh.evaluate(() => ({ tabs: document.querySelectorAll('.lp-dna-tabs [role="tab"]').length,
        type: document.querySelector('.lp-dna-stage .dna-type')?.textContent, petals: document.querySelectorAll('.lp-dna-stage .dna-petal').length }));
    await fresh.click('[data-sample="2"]');
    const dnaThird = await fresh.evaluate(() => document.querySelector('.lp-dna-stage .dna-type')?.textContent);
    await fresh.waitForFunction(() => !document.querySelector('.lp-dna-field input').disabled, null, { timeout: 5000 }).catch(() => {});
    await fresh.fill('#lp-dna-name', 'Someone');
    await fresh.click('.lp-dna-form button');
    await fresh.waitForFunction(() => /Someone/.test(document.querySelector('.lp-dna-note')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const dnaOwn = await fresh.evaluate(() => ({ type: document.querySelector('.lp-dna-stage .dna-type')?.textContent,
        closed: document.querySelector('.lp-dna-field input').disabled, note: document.querySelector('.lp-dna-note').textContent }));
    check('landing: Anime DNA of three example viewers, then an own list by name, and the field closes after it',
        dnaFirst.tabs === 3 && dnaFirst.petals > 3 && dnaFirst.type && dnaThird && dnaThird !== dnaFirst.type
        && dnaPosts.length === 1 && dnaPosts[0].name === 'Someone' && dnaOwn.type && dnaOwn.closed && /Log in with AniList/.test(dnaOwn.note),
        { dnaFirst, dnaThird, dnaPosts, dnaOwn });
    await fresh.close();

    }, async () => {
    // Confirmed today's entry before it grew: its new id brings it back, on its own
    const grown = await visitor({ aniroll_theme: 'dark', aniroll_seen_changes: '2026-09-25', aniroll_design_v2: 'aniroll' });
    const grownHeads = await grown.evaluate(() => [...document.querySelectorAll('.whatsnew .whatsnew-heading')].map(h => h.textContent));
    check("a day's entry that grew after going live pops up again", grownHeads[0]?.startsWith('Roll recommendations'), grownHeads);

    // Confirmed the first release of a day: the pop-up shows only what the later releases added
    // (the newest day that grew after its first release: a day still on its first one has nothing "since")
    // (an entry whose later items still wait for their `from` does not count yet)
    const today = fs.readFileSync(path.join(ROOT, 'js', 'whatsnew.js'), 'utf8').split(/(?=^\s*id: ')/m)
        .map(block => [block.match(/^\s*id: '(\d{4}-\d\d-\d\d)\.(?:[2-9]|\d{2,})'/)?.[1], [...block.matchAll(/from: '([^']+)'/g)].every(m => Date.parse(m[1]) <= Date.now())])
        .find(([id, due]) => id && due)?.[0];
    if (today) {
        const later = await visitor({ aniroll_theme: 'dark', aniroll_seen_changes: today, aniroll_design_v2: 'aniroll' });
        const shown = await later.evaluate(() => [...document.querySelectorAll('.whatsnew .whatsnew-list li')].map(li => li.textContent));
        check('a day confirmed earlier shows only the items added since', shown.length >= 1 && !shown.some(t => /^The player answers every key/.test(t)), shown);
        await later.close();
    }
    check('logged out: always Material 3, even with the old legacy choice kept', await grown.evaluate(() => document.documentElement.dataset.design === 'm3'));
    await grown.close();

    const lateAt = new Date(2026, 10, 1, 9, 0);
    const late = await visitor({ aniroll_theme: 'dark' }, lateAt);
    const lateNotice = await late.evaluate(() => ({ title: document.querySelector('.whatsnew .modal-title')?.textContent, demo: !!document.querySelector('.whatsnew-demo'),
        headings: [...document.querySelectorAll('.whatsnew .whatsnew-heading')].map(h => h.textContent) }));
    check('from November: still a pop-up, with changelog wording and without the tab animation',
        lateNotice.title === 'A few things changed' && !lateNotice.demo && lateNotice.headings[0] === 'Navigation and calendar', lateNotice);
    const unread = await late.evaluate(() => document.documentElement.classList.contains('whatsnew-unread') && getComputedStyle(document.querySelector('.landing-foot .whatsnew-link'), '::after').content !== 'none');
    await late.click('.whatsnew [data-close]');
    await late.clock.runFor(300);
    await late.click('.landing-foot .whatsnew-link');
    await late.clock.runFor(500);
    const log = await late.evaluate(() => ({ hash: location.hash, title: document.querySelector('.whatsnew-page h1')?.textContent, entries: document.querySelectorAll('.whatsnew-page .whatsnew-entry').length,
        back: document.querySelector('.whatsnew-back')?.textContent.trim(), dialog: !!document.querySelector('[aria-modal="true"]'), unread: document.documentElement.classList.contains('whatsnew-unread') }));
    check('changelog: still there, marked unread, opens as its own page with all entries and the version',
        unread && log.hash === '#/whatsnew' && /^What's new AniRoll \d+(\.\d+){2,3}$/.test(log.title || '') && log.entries === changeCount(lateAt.getTime()) && !log.dialog && !log.unread, { unread, ...log });
    await late.click('.whatsnew-back');
    await late.clock.runFor(500);
    const backTo = await late.evaluate(() => ({ hash: location.hash || '#/', landing: !!document.querySelector('.landing-foot') }));
    check("changelog: 'Back' returns to the page it was opened from", backTo.hash === '#/' && backTo.landing && log.back === 'Back to Home', { back: log.back, ...backTo });

    // An entry with a clip: it sits behind "See it in action"; opening it widens the dialog
    const clipped = await visitor({ aniroll_theme: 'dark', aniroll_seen_changes: '2026-09-26' });
    const teaser = await clipped.evaluate(() => ({ heads: [...document.querySelectorAll('.whatsnew .whatsnew-heading')].map(h => h.textContent), teaser: !!document.querySelector('.whatsnew-watch') }));
    await clipped.click('.whatsnew-watch');
    await clipped.waitForFunction(() => { const w = document.querySelector('.whatsnew');
        return w?.classList.contains('is-wide') && w.getBoundingClientRect().width > 600; }, null, { timeout: 8000, polling: 60 }).catch(() => {});
    const played = await clipped.evaluate(() => ({ wide: document.querySelector('.whatsnew').classList.contains('is-wide'), video: document.querySelector('.whatsnew-video')?.getAttribute('src'),
        width: Math.round(document.querySelector('.whatsnew').getBoundingClientRect().width) }));
    check("what's new: today's clip behind 'See it in action', the dialog widens to play it",
        teaser.heads.some(h => h.startsWith('A new Home')) && teaser.teaser && played.wide && played.video === 'media/design-aniroll.mp4' && played.width > 600, { ...teaser, ...played });
    await clipped.close();
    await late.close();

    }, async () => {
    // The installed app (iOS: navigator.standalone) on a phone: a back button once there is a page to go back to,
    // a swipe from the left edge; both step back through the detail panel first and never leave the app
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    phone.on('pageerror', e => errors.push(`installed app: ${e.message}`));
    await phone.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
    await phone.route(`${base}/api/**`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"maintenance":false}' }));
    await phone.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await phone.addInitScript(({ id, name }) => {
        localStorage.setItem('aniroll_token', 'e2e-token');
        localStorage.setItem('aniroll_user', JSON.stringify({ id, name, avatar: { medium: '' }, options: {}, mediaListOptions: { scoreFormat: 'POINT_100' } }));
        localStorage.setItem('aniroll_user_ts', String(Date.now()));
        localStorage.setItem('aniroll_seen_changes', '9999');
        Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true });
    }, VIEWER);
    const cdp = await phone.context().newCDPSession(phone);
    const swipe = async (to = 160) => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 6, y: 420 }] });
        for (const x of [20, 40, 80, 120, to]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 422 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await idle(phone, 2000);
    };
    const state = () => phone.evaluate(() => ({ hash: location.hash, back: !document.getElementById('nav-back').hidden,
        panel: document.getElementById('detail-panel-overlay').classList.contains('open') ? document.getElementById('detail-panel-overlay').dataset.mediaId : null }));
    const phoneGo = async (hash) => { await phone.evaluate(h => { localStorage.removeItem('aniroll_req_times'); location.hash = h; }, hash); await idle(phone, 2500); };

    await phone.goto(base + '/#/');
    await idle(phone, 3000);
    const start = await state();
    await swipe();
    const stayed = await state();
    await phoneGo('#/list');
    await phoneGo('#/anime/21/full');
    const deep = await state();
    await phone.click('#nav-back');
    await idle(phone, 2500);
    const once = await state();
    check('installed app: no back button on the first page, and a swipe there stays in the app; one per page deeper, it goes back a page',
        start.hash === '#/' && !start.back && stayed.hash === '#/' && deep.back && once.hash === '#/list' && once.back, { start, stayed, deep, once });

    await phone.evaluate(() => window.__openDetailPanel(21));
    await idle(phone, 2500);
    const related = await phone.evaluate(() => [...document.querySelectorAll('#detail-panel-body .detail-related-item[data-open]')].map(b => b.dataset.open).find(id => id !== '21'));
    if (related) await phone.click(`#detail-panel-body .detail-related-item[data-open="${related}"]`);
    // The related show's panel loads its own data: wait for it instead of a capped quiet time (slow under load)
    await phone.waitForFunction(id => document.getElementById('detail-panel-overlay').dataset.mediaId === id, related, { timeout: 8000, polling: 60 }).catch(() => {});
    await idle(phone, 2500);
    const second = await state();
    await swipe();
    const stepped = await state();
    await swipe(60);
    const short = await state();
    await swipe();
    const closed = await state();
    await swipe();
    const home = await state();
    check('installed app: a swipe from the edge steps back through the detail panel, closes it, then goes back a page (a short one does nothing)',
        !!related && second.panel === related && stepped.panel === '21' && short.panel === '21' && closed.panel === null && closed.hash === '#/list'
        && home.hash === '#/' && !home.back, { related, second, stepped, short, closed, home });
    await phone.close();

    // In a browser tab the browser has its own back: no button
    const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await tab.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
    await tab.route(`${base}/api/**`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"maintenance":false}' }));
    await tab.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
    await tab.goto(base + '/#/');
    await idle(tab, 2500);
    await tab.evaluate(() => { location.hash = '#/search'; });
    await idle(tab, 2500);
    check('browser tab: no back button of our own', await tab.evaluate(() => document.getElementById('nav-back').hidden));
    await tab.close();

    }];

    // Accounts: the menu names who is signed in and lists the others; switching parks one account's values and
    // brings the other's back; "Delete all my AniRoll data" asks the server, then clears this browser
    groups.main.push(async () => {
        const { page, settle, go } = await mainPage();
        await page.addInitScript(() => {
            if (sessionStorage.getItem('e2e_accounts')) return;
            sessionStorage.setItem('e2e_accounts', '1');
            localStorage.setItem('aniroll_accounts', JSON.stringify([{ id: 777, name: 'Alt', avatar: '', token: 'alt-token' }]));
            localStorage.setItem('aniroll_parked_777', JSON.stringify({ aniroll_jf_url: '"alt-url"', aniroll_user: JSON.stringify({ id: 777, name: 'Alt', avatar: {} }), aniroll_user_ts: String(Date.now()) }));
            localStorage.setItem('aniroll_jf_url', '"main-url"');
        });
        let wiped = null;
        await page.route(`${base}/api/me`, route => { wiped = route.request().method(); route.fulfill({ contentType: 'application/json', body: '{"ok":true}' }); });
        await page.goto(base + '/#/');
        await settle(1500);
        await page.click('#user-btn');
        const menu = await page.evaluate(() => ({
            name: document.getElementById('um-name')?.textContent,
            others: [...document.querySelectorAll('#um-accounts [data-account]')].map(b => b.textContent.replace(/\s+/g, ' ').trim()),
            add: !!document.querySelector('#um-accounts [data-add-account]'),
            note: [...document.querySelectorAll('.toast')].some(t => /Settings → Account/.test(t.textContent)),
        }));
        check('accounts: the menu shows who is signed in, the other account and Add account; a one-time note says where to delete your data',
            menu.name && menu.name !== 'Profile' && menu.others.length === 1 && /Alt/.test(menu.others[0]) && menu.add && menu.note, menu);
        const me = await page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_user')).id);
        // Add account: AniList in a window of its own, back with a token; the window hands it over and closes.
        // (The mocked AniList knows one viewer only, so this comes back as the account already signed in)
        await page.context().route('https://anilist.co/**', route => route.fulfill({ status: 302, headers: { location: `${base}/#access_token=popup-token&token_type=Bearer` } }));
        const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#um-accounts [data-add-account]')]);
        await popup.waitForEvent('close', { timeout: 8000 }).catch(() => {});
        await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(t => /the account you are signed in with/.test(t.textContent)), null, { timeout: 8000 }).catch(() => {});
        const added = await page.evaluate(() => ({
            closedNote: [...document.querySelectorAll('.toast')].some(t => /the account you are signed in with/.test(t.textContent)),
            token: localStorage.getItem('aniroll_token'),
        }));
        check('accounts: Add account opens AniList in a window that hands the token back and closes, the page stays',
            popup.isClosed() && added.closedNote && added.token === 'popup-token', { closed: popup.isClosed(), added });
        // The note about the wrong AniList account stays until it is dismissed
        await page.waitForTimeout(7000);
        const hint = () => page.evaluate(() => [...document.querySelectorAll('.toast')].filter(t => /Sign out there first/.test(t.textContent)).length);
        const hintLater = await hint();
        await page.click('.toast:has-text("Sign out there first") .toast-close');
        await page.waitForTimeout(500);
        const hintGone = await hint();
        check('accounts: the wrong-account note stays (once) until dismissed', hintLater === 1 && hintGone === 0, { hintLater, hintGone });
        await page.evaluate(() => localStorage.setItem('aniroll_token', 'e2e-token'));
        await page.click('#user-btn');
        await page.click('#um-accounts [data-account="777"]');
        await page.waitForLoadState('load');
        await page.waitForTimeout(800);
        const switched = await page.evaluate((me) => ({
            token: localStorage.getItem('aniroll_token'),
            url: localStorage.getItem('aniroll_jf_url'),
            parked: JSON.parse(localStorage.getItem('aniroll_parked_' + me) || '{}'),
            listed: JSON.parse(localStorage.getItem('aniroll_accounts')).map(a => a.id),
        }), me);
        check('accounts: switching brings the other account\'s values and parks this one\'s',
            switched.token === 'alt-token' && switched.url === '"alt-url"' && switched.parked.aniroll_jf_url === '"main-url"'
            && switched.parked.aniroll_token === 'e2e-token' && switched.listed.includes(777) && switched.listed.includes(me), switched);
        // Back to the test account (the mock answers its token), then delete its data
        await page.evaluate((me) => {
            localStorage.setItem('aniroll_token', 'e2e-token');
            const parked = JSON.parse(localStorage.getItem('aniroll_parked_' + me));
            for (const [k, v] of Object.entries(parked)) localStorage.setItem(k, v);
            localStorage.removeItem('aniroll_parked_' + me);
            localStorage.setItem('aniroll_parked_777', JSON.stringify({ aniroll_jf_url: '"alt-url"', aniroll_user: JSON.stringify({ id: 777, name: 'Alt', avatar: {} }), aniroll_user_ts: String(Date.now()) }));
        }, me);
        await go('#/settings?tab=account');
        await page.reload();
        await settle(1200);
        await page.click('[data-delete-data]');
        await page.click('#modal-confirm');
        await page.waitForLoadState('load');
        await page.waitForTimeout(1000);
        const after = await page.evaluate((me) => ({
            token: localStorage.getItem('aniroll_token'),
            url: localStorage.getItem('aniroll_jf_url'),
            listed: JSON.parse(localStorage.getItem('aniroll_accounts') || '[]').map(a => a.id),
            theme: localStorage.getItem('aniroll_theme'),
        }), me);
        check('delete my data: the server is asked, this account\'s values and list entry go, the other account takes over',
            wiped === 'DELETE' && after.token === 'alt-token' && after.url === '"alt-url"' && !after.listed.includes(me), { wiped, after });
        await page.close();
    });

    // AniList down for a day (2026-10-21): details from TMDB, replies and likes kept and sent later, VIP-only passkeys
    groups.main.push(async () => {
        const { page, settle, go, mutations } = await mainPage();
        const tmdbMedia = { id: 990001, title: { userPreferred: 'Fallback Show', english: 'Fallback Show', romaji: 'Fallback Show', native: null },
            coverImage: { large: '', extraLarge: '', color: null }, bannerImage: null, format: 'TV', status: 'FINISHED', episodes: 12, meanScore: 80,
            genres: ['Action'], startDate: { year: 2020, month: 1, day: 1 }, endDate: {}, description: 'From TMDB', type: 'ANIME', mediaListEntry: null,
            recommendations: { nodes: [] }, studios: { edges: [] }, relations: { edges: [] }, characters: { edges: [] }, reviews: { nodes: [] },
            stats: { scoreDistribution: [], statusDistribution: [] }, tags: [], externalLinks: [], fallback: 'tmdb', tmdb: { kind: 'tv', id: 1 } };
        let vip = true;
        const pkCalls = [];
        const keys = [{ id: 'pk1', label: 'Linux, Chrome', created: Date.now() - 86400000, used: null, current: true, sealed: 'passkey' }];
        await page.route(`${base}/api/**`, route => {
            const p = new URL(route.request().url()).pathname;
            if (p.startsWith('/api/fallback/media/')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ media: tmdbMedia }) });
            // One passkey from before (sealed by its PRF): the card turns it into a server-sealed one at once
            if (p === '/api/passkey' && route.request().method() === 'PATCH') { pkCalls.push({ rename: route.request().postDataJSON() }); keys[0].label = route.request().postDataJSON().label; return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' }); }
            if (p === '/api/passkey/reseal') { pkCalls.push({ reseal: route.request().postDataJSON()?.id }); keys[0].sealed = 'server'; return route.fulfill({ contentType: 'application/json', body: '{"ok":true}' }); }
            if (p === '/api/passkey') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ vip, passkeys: keys }) });
            // The mock names this show by an id of its own: it becomes the middle part
            if (p.startsWith('/api/watchorder/')) {
                const me = Number(p.split('/').pop());
                const part = (id, n, year) => ({ id, title: { userPreferred: `Part ${n}`, romaji: `Part ${n}` }, format: 'TV', episodes: 12, startDate: { year }, cover: null });
                return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ release: [1, me, 2], story: [2, 1, me], same: false,
                    media: { 1: part(1, 20, 2010), [me]: part(me, 21, 2012), 2: part(2, 22, 2015) } }) });
            }
            route.fallback();
        });
        // Down the way it was: a 403 page that is no AniList answer
        const down = (route) => route.fulfill({ status: 403, contentType: 'text/html', headers: { 'Access-Control-Allow-Origin': '*' }, body: '<h1>temporarily disabled</h1>' });

        await page.goto(base + '/#/');
        await settle(1500);

        // Watch order: release order first, story order a tab away, this show marked
        await go('#/anime/21/full');
        const names = () => page.$$eval('#detail-order .detail-order-name', els => els.map(e => e.textContent));
        const release = await names();
        const here = await page.$eval('#detail-order .is-here .detail-order-name', e => e.textContent).catch(() => null);
        await page.click('#detail-order [data-order="story"]').catch(() => {});
        const story = await names();
        check('watch order: release and story order on the anime page, this one marked',
            release.join() === 'Part 20,Part 21,Part 22' && story.join() === 'Part 22,Part 20,Part 21' && here === 'Part 21', { release, story, here });

        await go('#/social');
        const toggle = await page.$('.reply-toggle');
        if (toggle) { await toggle.click(); await settle(800); }
        await page.route('https://graphql.anilist.co/**', down);
        const queue = () => page.evaluate(() => JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]').map(i => i.kind || 'list'));
        await page.fill('.activity-reply-form input', 'sent later');
        await page.$eval('.activity-reply-form', f => f.requestSubmit());
        await settle(800);
        const standIn = await page.$$eval('.activity-reply .activity-text', els => els.some(e => e.textContent.includes('sent later')));
        const like = await page.$('.like-btn');
        await like?.click(); await settle(400);
        const afterOne = await queue();
        await like?.click(); await settle(400);
        const afterTwo = await queue();
        check('AniList down: a reply is kept and shown, a like pressed twice cancels itself',
            standIn && afterOne.includes('reply') && afterOne.includes('like') && afterTwo.includes('reply') && !afterTwo.includes('like'), { standIn, afterOne, afterTwo });

        await go('#/anime/990001/full');
        const fb = await page.evaluate(() => ({ note: !!document.querySelector('.detail-fallback'), title: document.querySelector('.detail-title')?.textContent }));
        check('AniList down: a show not seen before comes from TMDB, with a note saying so', fb.note && fb.title === 'Fallback Show', fb);

        await page.unroute('https://graphql.anilist.co/**', down);
        const before = mutations.length;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForFunction(() => !JSON.parse(localStorage.getItem('aniroll_pending_saves') || '[]').length, null, { timeout: 8000 }).catch(() => {});
        check('AniList back: the kept reply goes out', mutations.slice(before).includes('SaveActivityReply') && !(await queue()).length,
            { sent: mutations.slice(before), left: await queue() });

        // Passkeys: a card for VIPs only
        await go('#/settings?tab=account');
        await page.waitForSelector('#passkeys', { timeout: 3000 }).catch(() => {});
        const vipCard = !!(await page.$('#passkeys'));
        // Rename: the name becomes a field, Enter saves it
        await page.click('[data-pk-rename="pk1"]').catch(() => {});
        await page.fill('.pk-name-input', 'Proton Pass').catch(() => {});
        await page.keyboard.press('Enter');
        await settle(300);
        const pkName = await page.evaluate(() => document.querySelector('[data-pk-row="pk1"] .pk-label')?.textContent);
        check('passkeys: an old one is made to work everywhere at once; Rename gives it a name of your own',
            pkCalls.some(c => c.reseal === 'pk1') && pkCalls.some(c => c.rename?.id === 'pk1' && c.rename.label === 'Proton Pass') && pkName === 'Proton Pass', { pkCalls, pkName });
        vip = false;
        await page.reload(); await settle();
        await go('#/settings?tab=account');
        await page.waitForTimeout(800);
        check('passkeys: the Settings card shows for VIPs only', vipCard && !(await page.$('#passkeys')), { vipCard });
        await page.close();

        // The start page offers the passkey only in a browser a VIP used before
        const landing = async (storage) => {
            const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
            await p.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
            await p.route(`${base}/api/**`, route => route.fulfill({ contentType: 'application/json', body: '{"maintenance":false}' }));
            await p.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
            await p.addInitScript(entries => { for (const [k, v] of entries) localStorage.setItem(k, v); }, Object.entries({ aniroll_seen_changes: '9999', ...storage }));
            await p.goto(base + '/#/');
            await idle(p, 2500);
            const has = !!(await p.$('[data-passkey-login]'));
            await p.close();
            return has;
        };
        const vipBrowser = await landing({ aniroll_vip_device: '1' });
        const anyBrowser = await landing({});
        check('passkeys: the start page offers one only where a VIP signed in before', vipBrowser && !anyBrowser, { vipBrowser, anyBrowser });
    });

    // Demo mode: a logged-out visitor tries the app read-only (js/demo.js). Pages here start without an account and
    // seed their storage once per tab (sessionStorage), so the demo's reload and its exit are not undone by the seeding
    groups.main.push(async () => {
        const DEMO_MSG = 'Demo is read-only. Log in to save.';
        const demoPage = async (storage = {}, viewport = { width: 1280, height: 900 }) => {
            const p = await browser.newPage({ viewport });
            const seen = { gql: [], api: [] };
            p.on('request', req => {
                const url = req.url();
                const headers = req.headers();
                if (url.startsWith('https://graphql.anilist.co')) {
                    let query = '';
                    try { query = req.postDataJSON()?.query || ''; } catch { /* a preflight has no body */ }
                    seen.gql.push({ auth: headers.authorization || null, mutation: /^\s*mutation/.test(query) });
                } else if (url.startsWith(`${base}/api/`)) seen.api.push({ url, auth: headers.authorization || null });
            });
            p.on('pageerror', e => errors.push(`demo: ${e.message}`));
            await p.route('https://graphql.anilist.co/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(respond(route.request().postDataJSON())) }));
            await p.route(`${base}/api/**`, route => route.fulfill({ contentType: 'application/json', body: '{"maintenance":false}' }));
            await p.route(/cdn|googleapis|gstatic|aniskip/, route => route.abort());
            await p.addInitScript(entries => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); for (const [k, v] of entries) localStorage.setItem(k, v); } },
                Object.entries({ aniroll_seen_changes: '9999', aniroll_theme: 'dark', ...storage }));
            return { p, seen };
        };
        const stored = (p, keys) => p.evaluate(ks => Object.fromEntries(ks.map(k => [k, localStorage.getItem(k)])), keys);
        const toasts = (p) => p.evaluate(() => [...document.querySelectorAll('.toast span')].map(s => s.textContent));
        const finishAnimations = (p) => p.evaluate(() => { document.getAnimations().forEach(a => { try { a.finish(); } catch { /* infinite */ } }); });

        // (1) Entering with #/demo
        const { p: page, seen } = await demoPage();
        await page.goto(base + '/#/demo');
        await page.waitForSelector('#demo-banner', { state: 'visible', timeout: 15000 }).catch(() => { /* the check reports it */ });
        await idle(page, 3000);
        const entered = await page.evaluate(() => ({
            flag: localStorage.getItem('aniroll_demo'),
            token: localStorage.getItem('aniroll_token'),
            user: JSON.parse(localStorage.getItem('aniroll_user') || '{}'),
            text: document.querySelector('#demo-banner .demo-banner-text')?.textContent,
            buttons: [...document.querySelectorAll('#demo-banner button')].map(b => b.textContent.trim()),
            name: document.getElementById('um-name')?.textContent,
            hash: location.hash,
        }));
        check('demo: #/demo on a fresh visit sets the demo session and shows the banner with its text and buttons',
            entered.flag === '1' && entered.token === 'demo' && entered.user.id === 424242 && entered.user.name === 'demo'
            && entered.text === 'Demo – log in to save' && entered.buttons.join() === 'Log in,Exit demo' && entered.hash === '#/', entered);
        check('demo: the header shows the user "demo"', entered.name === 'demo', entered.name);
        check('demo: no AniList request carries an Authorization header, nothing to /api/ carries the demo token',
            seen.gql.every(r => !r.auth) && seen.api.every(r => !/Bearer demo/i.test(r.auth || '')), { gql: seen.gql.filter(r => r.auth), api: seen.api.filter(r => r.auth) });

        // (2) A change is refused: one toast, nothing moves, nothing queued, no mutation sent
        const cw = await page.waitForSelector('.cw-inc', { state: 'attached', timeout: 8000 }).catch(() => null);
        check('demo: Home has Continue Watching with +1', !!cw, cw ? undefined : await page.evaluate(() => ({ hash: location.hash, text: document.querySelector('#content')?.innerText.replace(/\s+/g, ' ').slice(0, 300), html: document.querySelector('#content')?.innerHTML.slice(0, 300) })));
        if (cw) {
            const cardText = () => page.evaluate(() => document.querySelector('.cw-inc')?.closest('.media-card')?.innerText);
            const before = await cardText();
            await cw.evaluate(b => b.click()); // the +1 shows on hover only
            await page.waitForFunction(m => [...document.querySelectorAll('.toast span')].some(s => s.textContent === m), DEMO_MSG, { timeout: 5000, polling: 60 }).catch(() => { /* the check reports it */ });
            await cw.evaluate(b => b.click()); // the +1 shows on hover only
            const shown = (await toasts(page)).filter(t => t === DEMO_MSG).length;
            const after = await cardText();
            const pending = await stored(page, ['aniroll_pending_saves']);
            check('demo: +1 on Continue Watching shows the read-only toast once, changes nothing and queues nothing',
                shown === 1 && after === before && !JSON.parse(pending.aniroll_pending_saves || '[]').length && !seen.gql.some(r => r.mutation), { shown, before, after, pending, mutations: seen.gql.filter(r => r.mutation).length });
        }
        await page.evaluate(() => { location.hash = '#/list'; });
        const inc = await page.waitForSelector('.list-card [data-action="inc"], .list-entry [data-action="inc"]', { timeout: 8000 }).catch(() => null);
        check('demo: My List has +/- buttons', !!inc);
        if (inc) {
            // The toast of the first block may still be up (3 s); the same message is shown once either way
            const rowText = () => page.evaluate(() => (document.querySelector('.list-card [data-action="inc"], .list-entry [data-action="inc"]')?.closest('[data-entry-id]'))?.innerText);
            const before = await rowText();
            // The first block's toast and its 2 s pause are over once no toast is left
            await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 8000, polling: 60 }).catch(() => { /* the check reports it */ });
            await inc.click();
            await page.waitForFunction(m => [...document.querySelectorAll('.toast span')].some(s => s.textContent === m), DEMO_MSG, { timeout: 5000, polling: 60 }).catch(() => { /* the check reports it */ });
            const shown = (await toasts(page)).filter(t => t === DEMO_MSG).length;
            const after = await rowText();
            const pending = await stored(page, ['aniroll_pending_saves']);
            check('demo: + on My List shows the read-only toast once, changes nothing and queues nothing',
                shown === 1 && after === before && !JSON.parse(pending.aniroll_pending_saves || '[]').length && !seen.gql.some(r => r.mutation), { shown, before, after, pending });
        }

        // (4) Settings: only the device tabs
        await page.evaluate(() => { location.hash = '#/settings?tab=jellyfin'; });
        await page.waitForSelector('[data-settings-tab]', { timeout: 8000 }).catch(() => { /* the check reports it */ });
        const settingsDemo = await page.evaluate(() => ({
            tabs: [...document.querySelectorAll('[data-settings-tab]')].map(b => b.textContent).join(','),
            visible: [...document.querySelectorAll('.settings-panel')].filter(p => !p.hidden).map(p => p.id).join(','),
            panels: [...document.querySelectorAll('.settings-panel')].map(p => p.id).join(','),
        }));
        check('demo: Settings has Appearance and Lists only (no Watch Party, Jellyfin, Discord, Account); ?tab=jellyfin falls back',
            settingsDemo.tabs === 'Appearance,Lists' && settingsDemo.visible === 'settings-appearance', settingsDemo);

        // (4b) A show's page in the demo is full: banner, cast, studios, related shows; changes on it are refused
        await page.evaluate(() => { location.hash = '#/anime/154587/full'; });
        await page.waitForSelector('[role="tab"]', { timeout: 10000 }).catch(() => { /* the check reports it */ });
        const showPage = await page.evaluate(() => ({
            tabs: [...document.querySelectorAll('[role="tab"]')].map(b => b.textContent.trim()).join(','),
            banner: !!document.querySelector('.detail-banner-img'),
            cast: document.querySelectorAll('.char-grid > *').length,
            studios: document.querySelectorAll('.detail-studios > *').length,
            recs: document.querySelectorAll('.detail-recs .media-card').length,
        }));
        check('demo: a show page has a banner, a cast, studios, recommendations and a trailer tab',
            showPage.banner && showPage.cast >= 5 && showPage.studios >= 1 && showPage.recs >= 3 && /Characters/.test(showPage.tabs) && /Trailer/.test(showPage.tabs), showPage);
        check('demo: no AniList request on the way carried an Authorization header',
            seen.gql.every(r => !r.auth) && !seen.gql.some(r => r.mutation), { gql: seen.gql.filter(r => r.auth || r.mutation) });

        // (5) Exit demo: the session and the account's own keys go, the device's settings stay, the start page shows
        await page.evaluate(() => { localStorage.setItem('aniroll_roll_seen', '[1]'); localStorage.setItem('aniroll_e2e_own', 'x'); });
        await page.click('#demo-banner [data-demo-exit]');
        await page.waitForSelector('[data-demo-start]', { timeout: 15000 }).catch(() => { /* the check reports it */ });
        const left = await page.evaluate(() => ({
            keys: ['aniroll_demo', 'aniroll_token', 'aniroll_user', 'aniroll_roll_seen', 'aniroll_e2e_own'].filter(k => localStorage.getItem(k) !== null),
            theme: localStorage.getItem('aniroll_theme'),
            landing: !!document.querySelector('[data-demo-start]') && !!document.querySelector('[data-login]'),
            banner: !!document.getElementById('demo-banner'),
            demoAttr: 'demo' in document.documentElement.dataset,
        }));
        check('demo: Exit demo removes the demo session and own keys, keeps aniroll_theme, and lands on the start page',
            left.keys.length === 0 && left.theme === 'dark' && left.landing && !left.banner && !left.demoAttr, left);
        await page.close();

        // (3) The start page offers the demo next to the login button, and it starts the demo
        const { p: start } = await demoPage();
        await start.goto(base + '/#/');
        await start.waitForSelector('[data-demo-start]', { timeout: 15000 }).catch(() => { /* the check reports it */ });
        const offer = await start.evaluate(() => {
            const demoBtn = document.querySelector('[data-demo-start]');
            const login = document.querySelector('[data-login]');
            return { text: demoBtn?.textContent.trim(), sameRow: !!demoBtn && !!login && demoBtn.parentElement === login.parentElement,
                next: login?.nextElementSibling === demoBtn, token: localStorage.getItem('aniroll_token') };
        });
        check('demo: the start page shows "Try the demo" right after the login button, without a session yet',
            offer.text === 'Try the demo' && offer.sameRow && offer.next && offer.token === null, offer);
        await start.click('[data-demo-start]');
        await start.waitForSelector('#demo-banner', { state: 'visible', timeout: 15000 }).catch(() => { /* the check reports it */ });
        const viaButton = await stored(start, ['aniroll_demo', 'aniroll_token']);
        check('demo: "Try the demo" enters the demo', viaButton.aniroll_demo === '1' && viaButton.aniroll_token === 'demo' && !!(await start.$('#demo-banner')), viaButton);
        await start.close();

        // (6) A real login does not inherit the demo: a stale flag next to a real token is cleaned at boot
        const { p: real } = await demoPage({ aniroll_demo: '1', aniroll_token: 'abc', aniroll_roll_seen: '[1]' });
        await real.goto(base + '/#/');
        await until(real, name => document.getElementById('um-name')?.textContent === name, VIEWER.name, 10000);
        await idle(real, 3000);
        const realState = await real.evaluate(() => ({
            flag: localStorage.getItem('aniroll_demo'), token: localStorage.getItem('aniroll_token'), seen: localStorage.getItem('aniroll_roll_seen'),
            banner: !!document.getElementById('demo-banner'), demoAttr: 'demo' in document.documentElement.dataset,
        }));
        check('demo: a real token next to a leftover demo flag clears the flag and the demo keys and shows no banner',
            realState.flag === null && realState.token === 'abc' && realState.seen === null && !realState.banner && !realState.demoAttr, realState);
        await real.close();

        // (7) On a phone the banner sits above the bar, not over it
        const { p: phone } = await demoPage({}, { width: 390, height: 844 });
        await phone.goto(base + '/#/demo');
        await phone.waitForSelector('#demo-banner', { state: 'visible', timeout: 15000 }).catch(() => { /* the check reports it */ });
        await idle(phone, 3000);
        await finishAnimations(phone);
        const boxes = await phone.evaluate(() => {
            const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom }; };
            return { banner: r(document.getElementById('demo-banner')), nav: r(document.getElementById('navbar')), tabbar: r(document.getElementById('tabbar')), width: innerWidth,
                buttons: [...document.querySelectorAll('#demo-banner button')].map(b => r(b)) };
        });
        const overlap = (a, b) => !!a && !!b && a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0 && a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;
        check('demo: at 390 px the banner is visible, inside the screen, and does not overlap the nav bar or the tab bar',
            !!boxes.banner && boxes.banner.h > 0 && boxes.banner.x >= 0 && boxes.banner.right <= boxes.width + 0.5 && boxes.nav?.h > 0
            && !overlap(boxes.banner, boxes.nav) && !overlap(boxes.banner, boxes.tabbar) && boxes.buttons.every(b => b.right <= boxes.width + 0.5 && b.h > 0), boxes);
        await phone.close();
    });

    // Checks kept out of the published source, when present
    const extra = path.join(__dirname, 'private.js');
    if (fs.existsSync(extra)) groups.private = [require(extra)].flat().map(run => () => run({ browser, base, check, respond, VIEWER, errors, idle }));

    // The groups share nothing but the browser: several run at once, each in its own tabs (E2E_WORKERS,
    // default 8, fewer on a smaller machine). A group that is a list runs as parts of its own, side by side like groups. E2E_ONLY=player,private
    // runs just those (handy while working on one part; the deploy always runs everything). The longest go first.
    const only = (process.env.E2E_ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
    const unknown = only.filter(n => !groups[n]);
    if (unknown.length) throw new Error(`E2E_ONLY: no group ${unknown.join(', ')} (there are ${Object.keys(groups).join(', ')})`);
    const order = ['private', 'misc', 'player', 'main', 'seats', 'discover', 'party'].filter(n => groups[n] && (!only.length || only.includes(n)));
    const jobs = order.flatMap(n => [groups[n]].flat().map((run, i, all) => ({ name: all.length > 1 ? `${n} ${i + 1}/${all.length}` : n, run })));
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Number(process.env.E2E_WORKERS) || Math.min(8, os.availableParallelism())) }, async () => {
        while (next < jobs.length) {
            const { name, run } = jobs[next++];
            const t0 = Date.now();
            try { await run(); } catch (e) { check(`${name}: the group runs to its end`, false, e.stack || e.message); }
            // How long each took: the longest part sets the length of the whole run
            console.error(`${name}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        }
    }));

    check('no errors on any page', !errors.length, errors.join('\n      '));
    await browser.close();
    server.close();
    process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exit(1); });
