// Settings (#/settings): appearance, lists, Watch Party and Jellyfin, in tabs. Loaded when opened, so the
// app shell (js/app.js) stays small and a change here only needs the browser checks of this page.
import * as api from '../api.js';
import { getState, setState, applyTheme, getTheme, toast, esc, titlePref } from '../store.js';
import { CLIENT_ID, getToken, isLoggedIn } from '../auth.js';
import { showConfirm } from '../a11y.js';
import { getVariant, setVariant, VARIANTS, SEEDS, SHOW_SEED, getShowTheme, getSeed, setSeed } from '../design.js';
import { refreshJellyfinStatus } from '../status.js';
import { mountPresenceSettings } from '../presence.js';
import { accounts, switchAccount, addAccount, deleteMyData } from '../accounts.js';
import { ambientOn, setAmbient } from '../player/ambient.js';
import { soundsOn, setSounds } from '../sound.js';
import { airingAlertsOn, setAiringAlerts, permission } from '../airing-notify.js';
import { recapOn, setRecap } from '../player/recap.js';
import { accountState, saveAccountState } from '../accountstate.js';
import { isDemo } from '../demo.js';
import { hiddenList, setDismissed, syncDismissed } from '../dismissed.js';

const ALL_SETTINGS_TABS = [
    { key: 'appearance', label: 'Appearance' },
    { key: 'lists', label: 'Lists' },
    { key: 'party', label: 'Watch Party' },
    { key: 'jellyfin', label: 'Jellyfin' },
    { key: 'discord', label: 'Discord' },
    { key: 'account', label: 'Account' },
];
// The demo has no server side to set up: only the device settings stay
const DEMO_TABS = ['appearance', 'lists'];
const SETTINGS_TABS = isDemo() ? ALL_SETTINGS_TABS.filter(t => DEMO_TABS.includes(t.key)) : ALL_SETTINGS_TABS;

export async function render({ content, query }) {
    const theme = getTheme();

    const loggedIn = isLoggedIn();
    const variant = getVariant();
    const titleLang = localStorage.getItem('aniroll_title_lang') || 'romaji';
    const choice = (attr, value, current, label) =>
        `<button class="glass-btn ${value === current ? 'glass-btn-primary' : 'glass-btn-secondary'}" data-${attr}="${value}">${label}</button>`;
    const card = (title, sub, body, extra = '') => `<section class="settings-card"${extra}>
            <h3 class="settings-card-title">${title}</h3>
            ${sub ? `<p class="dot-label settings-card-sub">${sub}</p>` : ''}
            ${body}
        </section>`;

    // Grouped into tabs (last one remembered, ?tab= links straight to one)
    const tab = SETTINGS_TABS.some(t => t.key === query?.tab) ? query.tab
        : SETTINGS_TABS.some(t => t.key === localStorage.getItem('aniroll_settings_tab')) ? localStorage.getItem('aniroll_settings_tab') : 'appearance';

    content.innerHTML = `<div class="page-enter settings-page">
        <h1 class="section-title settings-title">Settings</h1>
        <div class="list-tabs settings-tabs" role="tablist" aria-label="Settings">
            ${SETTINGS_TABS.map(t => `<button class="list-tab${t.key === tab ? ' active' : ''}" role="tab" id="settings-tab-${t.key}" aria-controls="settings-${t.key}" aria-selected="${t.key === tab}" tabindex="${t.key === tab ? 0 : -1}" data-settings-tab="${t.key}">${t.label}</button>`).join('')}
        </div>

        <div class="settings-panel" id="settings-appearance" role="tabpanel" aria-labelledby="settings-tab-appearance" ${tab === 'appearance' ? '' : 'hidden'}>
            ${card('Colours', 'Material 3 Expressive, in the colours you pick', `
                <div class="settings-sub-block" id="m3-variant">
                    <div class="settings-sub-label">Palette</div>
                    <p class="settings-hint">“From your show” takes its colours from the show you watched last. Or pick your own.</p>
                    <div class="m3-seeds" role="radiogroup" aria-label="Palette">${SEEDS.map(x => `<button class="m3-seed${x.hex === SHOW_SEED ? ' m3-seed-show' : ''}${x.hex === getSeed() ? ' active' : ''}" role="radio" aria-checked="${x.hex === getSeed()}" data-seed="${x.hex}" style="${x.hex === SHOW_SEED ? `--cover:url('${esc(getShowTheme()?.cover || '')}')` : `--seed:${x.hex}`}" title="${x.name}" aria-label="${x.name}"></button>`).join('')}</div>
                    ${hexField('m3-hex', getSeed() === SHOW_SEED ? '' : getSeed())}
                    <div class="settings-sub-label" style="margin-top:var(--space-md)">Colour style</div>
                    <div class="settings-choices">${VARIANTS.map(v => choice('variant', v.key, variant, v.label)).join('')}</div>
                </div>`, ' id="m3-card"')}
            ${card('Theme', '', `<div class="settings-choices">${choice('theme', 'system', theme, 'System')}${choice('theme', 'light', theme, 'Light')}${choice('theme', 'dark', theme, 'Dark')}</div>`)}
            ${card('Sounds', '', `
                <label class="settings-choice"><input type="checkbox" id="toggle-sounds" ${soundsOn() ? 'checked' : ''}>
                    <span>Sounds<small>A short tone when something is saved, goes wrong or a roll lands. Never while a video plays.</small></span></label>`)}
            ${card('Title Language', 'Choose how anime and manga titles are displayed', `
                <div class="settings-choices">${choice('titlelang', 'romaji', titleLang, 'Romaji')}${choice('titlelang', 'english', titleLang, 'English')}${choice('titlelang', 'native', titleLang, 'Native')}</div>`)}
        </div>

        <div class="settings-panel" id="settings-lists" role="tabpanel" aria-labelledby="settings-tab-lists" ${tab === 'lists' ? '' : 'hidden'}>
            ${card('Friends Status', "Show friends' progress and scores on anime/manga detail pages", `
                <label class="settings-choice"><input type="checkbox" id="toggle-friends-status" ${localStorage.getItem('aniroll_friends_status') !== 'off' ? 'checked' : ''}>
                    <span>Show friends' status in detail view</span></label>`)}
            ${isLoggedIn() ? card('Share my calendar', 'Off unless you turn it on', `
                <label class="settings-choice"><input type="checkbox" id="toggle-calshare">
                    <span>People who follow you see what you are watching in their calendar (Calendar → Friends)</span></label>`) : ''}
            ${isLoggedIn() ? card('Airing alerts', 'Only while AniRoll is open in a tab', `
                <label class="settings-choice"><input type="checkbox" id="toggle-airing" ${airingAlertsOn() ? 'checked' : ''}>
                    <span>Tell me when an episode of a show on my Watching or Planning list is about to air or has just aired<small id="airing-hint">${airingHint()}</small></span></label>`) : ''}
            ${isLoggedIn() ? card('Show when I\'m watching', 'Off unless you turn it on', `
                <label class="settings-choice"><input type="checkbox" id="toggle-liveshare">
                    <span>While you watch in AniRoll or Jellyfin, people who follow you see the show and episode under Live now on Social</span></label>`) : ''}
            ${isLoggedIn() ? card('Hidden anime', 'Hidden on a show\'s page or "Not interested" on Home: kept out of Home, Roll, Season, Browse and the calendar. A search still finds them.', '<div id="hidden-anime"></div>') : ''}
            ${card('MAL Import', 'Import your MyAnimeList export to AniList', `
                <div class="settings-choices">
                    <label class="glass-btn glass-btn-primary glass-btn-sm" style="cursor:pointer">
                        Upload MAL export (.xml / .gz)
                        <input type="file" id="mal-xml-upload" accept=".xml,.gz" hidden>
                    </label>
                    <a href="https://myanimelist.net/panel.php?go=export" target="_blank" rel="noopener" class="settings-link">Get it at myanimelist.net &rarr; Export</a>
                </div>
                <div id="mal-content" style="margin-top:var(--space-md)"></div>`)}
        </div>

        <div class="settings-panel" id="settings-party" role="tabpanel" aria-labelledby="settings-tab-party" ${tab === 'party' ? '' : 'hidden'}>
            ${card('Watch Party', 'How your episode counter follows the host after you join a party', '<div id="party-sync-settings"></div>')}
        </div>

        <div class="settings-panel" id="settings-jellyfin" role="tabpanel" aria-labelledby="settings-tab-jellyfin" ${tab === 'jellyfin' ? '' : 'hidden'}>
            ${card('Jellyfin', 'Plays episodes from your own Jellyfin server and keeps it in step with AniList', '<div id="jf-settings"></div><div id="jf-live"></div>')}
            ${card('Player', 'How episodes play in AniRoll', `
                <label class="settings-choice"><input type="checkbox" id="toggle-autoskip" ${localStorage.getItem('aniroll_autoskip_all') === 'on' ? 'checked' : ''}>
                    <span>Skip intros and recaps automatically</span></label>
                <p class="settings-hint">For every show. In the player (settings button) you can still switch it for one show; that choice wins.</p>
                <label class="settings-choice"><input type="checkbox" id="toggle-ambient" ${ambientOn() ? 'checked' : ''}>
                    <span>Ambient light<small>The picture glows out into the room around it, scene by scene (A in the player).</small></span></label>
                <label class="settings-choice"><input type="checkbox" id="toggle-recap" ${recapOn() ? 'checked' : ''}>
                    <span>“Previously on” after a long break<small>Back to a show after two weeks or more: the last minute of the episode before plays first. It never counts as watched.</small></span></label>`)}
        </div>

        <div class="settings-panel" id="settings-discord" role="tabpanel" aria-labelledby="settings-tab-discord" ${tab === 'discord' ? '' : 'hidden'}>
            ${card('Discord', 'Your Discord status shows what you watch in AniRoll', '<div id="discord-settings"></div>')}
        </div>

        <div class="settings-panel" id="settings-account" role="tabpanel" aria-labelledby="settings-tab-account" ${tab === 'account' ? '' : 'hidden'}>
            ${loggedIn ? accountCards(card) : card('Account', '', '<p class="settings-hint">Log in with AniList to manage your accounts and your data.</p>')}
        </div>
    </div>`;

    if (loggedIn) initAccountTab(content);

    // Tabs: click, arrow keys
    const tabs = [...content.querySelectorAll('[data-settings-tab]')];
    const showTab = (key, focus = false) => {
        tabs.forEach(b => {
            const on = b.dataset.settingsTab === key;
            b.classList.toggle('active', on);
            b.setAttribute('aria-selected', String(on));
            b.tabIndex = on ? 0 : -1;
            if (on && focus) b.focus();
        });
        content.querySelectorAll('.settings-panel').forEach(p => { p.hidden = p.id !== `settings-${key}`; });
        try { localStorage.setItem('aniroll_settings_tab', key); } catch { /* storage blocked */ }
    };
    tabs.forEach((b, i) => {
        b.addEventListener('click', () => showTab(b.dataset.settingsTab));
        b.addEventListener('keydown', (e) => {
            const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
            if (!d) return;
            e.preventDefault();
            showTab(tabs[(i + d + tabs.length) % tabs.length].dataset.settingsTab, true);
        });
    });

    const markSeed = (hex) => content.querySelectorAll('.m3-seed').forEach(b => {
        b.classList.toggle('active', b.dataset.seed === hex);
        b.setAttribute('aria-checked', String(b.dataset.seed === hex));
    });
    content.querySelectorAll('.m3-seed').forEach(btn => {
        btn.addEventListener('click', async () => {
            markSeed(btn.dataset.seed);
            setHexField(content.querySelector('#m3-hex'), btn.dataset.seed === SHOW_SEED ? '' : btn.dataset.seed);
            await setSeed(btn.dataset.seed, isLoggedIn());
        });
    });
    // Own colour: the scheme is generated per colour, so wait until the picker settles
    let seedTimer = 0;
    bindHexField(content.querySelector('#m3-hex'), (hex) => {
        markSeed(hex);
        clearTimeout(seedTimer);
        seedTimer = setTimeout(() => setSeed(hex, isLoggedIn()), 120);
    });
    content.querySelectorAll('[data-variant]').forEach(btn => {
        btn.addEventListener('click', async () => {
            content.querySelectorAll('[data-variant]').forEach(b => {
                b.className = `glass-btn ${b === btn ? 'glass-btn-primary' : 'glass-btn-secondary'}`;
            });
            await setVariant(btn.dataset.variant, isLoggedIn());
        });
    });

    content.querySelectorAll('[data-theme]').forEach(btn => {
        btn.addEventListener('click', () => {
            const t = btn.dataset.theme;
            applyTheme(t);
            localStorage.setItem('aniroll_theme', t);
            setState({ theme: t });
            content.querySelectorAll('[data-theme]').forEach(b => {
                b.className = `glass-btn ${b.dataset.theme === t ? 'glass-btn-primary' : 'glass-btn-secondary'}`;
            });
            toast('Theme saved', 'success');
        });
    });

    content.querySelectorAll('[data-titlelang]').forEach(btn => {
        btn.addEventListener('click', () => {
            const lang = btn.dataset.titlelang;
            localStorage.setItem('aniroll_title_lang', lang);
            content.querySelectorAll('[data-titlelang]').forEach(b => {
                b.className = `glass-btn ${b.dataset.titlelang === lang ? 'glass-btn-primary' : 'glass-btn-secondary'}`;
            });
            toast(`Titles set to ${btn.textContent}`, 'success');
        });
    });

    // Kept on the server with the account: a friend's calendar asks whether you share yours, Social whether
    // you show what you are watching. A click before the answer came wins over the stored value
    const accountSwitch = (id, key, on, off) => {
        const box = document.getElementById(id);
        if (!box) return;
        let touched = false;
        accountState().then(state => { if (!touched) box.checked = state[key] === true; });
        box.addEventListener('change', async () => {
            touched = true;
            const want = box.checked;
            if (await saveAccountState(key, want)) return toast(want ? on : off, 'success');
            box.checked = !want;
            toast('AniRoll\'s server isn\'t answering, try again in a moment', 'error');
        });
    };
    accountSwitch('toggle-calshare', 'calshare', 'Your calendar is shared with the people who follow you', 'Your calendar is no longer shared');
    accountSwitch('toggle-liveshare', 'liveshare', 'People who follow you see what you are watching', 'What you watch is no longer shown');

    document.getElementById('toggle-airing')?.addEventListener('change', async (e) => {
        await setAiringAlerts(e.target.checked);
        const hint = document.getElementById('airing-hint');
        if (hint) hint.textContent = airingHint();
    });
    document.getElementById('toggle-friends-status')?.addEventListener('change', (e) => {
        localStorage.setItem('aniroll_friends_status', e.target.checked ? 'on' : 'off');
        toast(e.target.checked ? 'Friends status enabled' : 'Friends status disabled', 'success');
    });

    content.querySelector('#toggle-ambient')?.addEventListener('change', (e) => setAmbient(e.target.checked));
    content.querySelector('#toggle-sounds')?.addEventListener('change', (e) => setSounds(e.target.checked));
    content.querySelector('#toggle-recap')?.addEventListener('change', (e) => setRecap(e.target.checked));
    content.querySelector('#toggle-autoskip')?.addEventListener('change', (e) => {
        try { localStorage.setItem('aniroll_autoskip_all', e.target.checked ? 'on' : 'off'); } catch { /* not kept */ }
        toast(e.target.checked ? 'Intros are skipped automatically' : 'Intros play again', 'success');
    });

    document.getElementById('mal-xml-upload')?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        import('./mal-import.js').then(m => m.startXMLImport(file));
    });

    renderJellyfinSettings();
    renderPartySyncSettings();
    mountPresenceSettings(/** @type {HTMLElement} */ (document.getElementById('discord-settings')));
    mountHidden(document.getElementById('hidden-anime'));
    renderJellyfinLive();
}

// ===== Watch Party sync preference =====
async function renderPartySyncSettings() {
    const box = document.getElementById('party-sync-settings');
    if (!box) return;
    if (!isLoggedIn()) {
        box.innerHTML = '<p class="dot-label">Log in to change this.</p>';
        return;
    }
    const bg = await import('../background.js');
    const mode = bg.getPartySyncMode();
    box.innerHTML = `
        <label class="settings-choice"><input type="radio" name="party-sync" value="open" ${mode === 'open' ? 'checked' : ''}>
            <span>Sync only while AniRoll is open<small>Your counter follows the host while AniRoll is on screen and catches up when you come back.</small></span></label>
        <label class="settings-choice"><input type="radio" name="party-sync" value="background" ${mode === 'background' ? 'checked' : ''}>
            <span>Keep syncing in the background and when closed<small>AniRoll updates your AniList for you until you leave the party.</small></span></label>
        <label class="settings-choice"><input type="checkbox" id="party-sync-ask" ${bg.askOnJoin() ? 'checked' : ''}>
            <span>Ask every time I join a party</span></label>
        <div class="bg-access" id="bg-access"></div>`;

    const paintAccess = async () => {
        const line = box.querySelector('#bg-access');
        if (!line) return;
        let enabled;
        try {
            enabled = await bg.getBackgroundAccess();
        } catch {
            line.innerHTML = '<span class="jf-meta">Background access could not be checked right now</span>';
            return;
        }
        line.innerHTML = enabled
            ? `<span class="jf-meta">AniRoll may update your AniList while it is closed (Watch Party and Jellyfin live tracking).</span>
               <button class="glass-btn glass-btn-secondary glass-btn-sm" id="bg-remove">Remove access</button>`
            : '<span class="jf-meta">AniRoll has no access to your AniList while it is closed.</span>';
        line.querySelector('#bg-remove')?.addEventListener('click', async () => {
            const ok = await showConfirm({
                title: 'Remove background access',
                message: 'AniRoll forgets its access to your AniList. Watch Parties then sync only while AniRoll is open, and Jellyfin episodes are saved the next time you open it.',
                confirmText: 'Remove access',
                danger: true,
            });
            if (!ok) return;
            try {
                await bg.removeBackgroundAccess();
                bg.setPartySyncMode('open');
                toast('Background access removed', 'success');
            } catch (err) {
                toast(err.message, 'error');
            }
            renderPartySyncSettings();
            renderJellyfinLive();
        });
    };

    box.querySelectorAll('input[name="party-sync"]').forEach(radio => radio.addEventListener('change', async () => {
        if (radio.value === 'open') {
            bg.setPartySyncMode('open');
            toast('Watch Parties sync only while AniRoll is open', 'success');
            return;
        }
        try {
            await bg.allowBackgroundAccess();
            bg.setPartySyncMode('background');
            toast('Watch Parties keep syncing when AniRoll is closed', 'success');
        } catch (err) {
            box.querySelector('input[value="open"]').checked = true;
            toast('Background sync didn’t turn on. Parties still sync while AniRoll is open.', 'error');
        }
        paintAccess();
    }));
    box.querySelector('#party-sync-ask').addEventListener('change', (e) => bg.setAskOnJoin(e.target.checked));
    paintAccess();
}

// ===== Jellyfin live tracking (webhook) =====
async function renderJellyfinLive() {
    const box = document.getElementById('jf-live');
    if (!box) return;
    if (!isLoggedIn()) {
        box.innerHTML = '';
        return;
    }
    const [jf, bg, np] = await Promise.all([
        import('../jellyfin.js'), import('../background.js'), import('../nowplaying.js'),
    ]);
    const head = `<h4 class="jf-live-title">Live tracking</h4>
        <p class="dot-label">See what you are watching right in AniRoll, and finished episodes and movies land on your AniList within seconds, even when AniRoll is closed. Uses the Webhook plugin of your Jellyfin server.</p>`;

    let hook;
    try {
        hook = await jf.loadHook();
    } catch (err) {
        box.innerHTML = `<div class="jf-live">${head}<p class="jf-meta">${esc(err.message)}</p></div>`;
        return;
    }

    if (!hook.enabled) {
        box.innerHTML = `<div class="jf-live">${head}
            <button class="glass-btn glass-btn-primary glass-btn-sm" id="jf-live-setup">Set up live tracking</button>
            <p class="dot-label jf-hint">This allows AniRoll to update your AniList while it is closed. You can remove that access in the Watch Party section at any time.</p>
        </div>`;
        box.querySelector('#jf-live-setup').addEventListener('click', async (ev) => {
            ev.target.disabled = true;
            try {
                await bg.allowBackgroundAccess();
                await jf.createHook();
                jf.startNowPlaying();
                renderJellyfinLive();
                renderPartySyncSettings();
            } catch (err) {
                toast(err.message, 'error');
                ev.target.disabled = false;
            }
        });
        return;
    }

    box.innerHTML = `<div class="jf-live">${head}
        <div class="jf-row"><span class="jf-dot jf-dot-checking" id="jf-live-dot"></span><span id="jf-live-state"></span></div>
        <div class="jf-meta jf-live-now" id="jf-live-now" hidden></div>
        ${hook.background ? '' : `<div class="bg-access"><span class="jf-meta">AniRoll has no access to your AniList while it is closed, so episodes are saved the next time you open it.</span>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-live-allow">Allow</button></div>`}
        <ol class="jf-steps">
            <li>In Jellyfin open <b>Dashboard → Plugins → Catalog</b>, install <b>Webhook</b> and restart the server.</li>
            <li>Open <b>Dashboard → Plugins → Webhook</b> and click <b>Add Generic Destination</b>.</li>
            <li>Paste this as <b>Webhook Url</b>:
                <div class="jf-copy"><input class="glass-input" id="jf-live-url" value="${esc(hook.url)}" readonly><button class="glass-btn glass-btn-secondary glass-btn-sm" data-copy="jf-live-url">Copy</button></div></li>
            <li>Tick the notification types <b>Playback Start</b>, <b>Playback Progress</b> and <b>Playback Stop</b>, the item types <b>Episodes</b> and <b>Movies</b>, and select your user. Leave <b>Send All Properties</b> off.</li>
            <li>Paste this as <b>Template</b>:
                <div class="jf-copy"><textarea id="jf-live-template" readonly rows="4">${esc(hook.template)}</textarea><button class="glass-btn glass-btn-secondary glass-btn-sm" data-copy="jf-live-template">Copy</button></div></li>
            <li>Add a request header <b>Content-Type</b> with the value <b>application/json</b>, save, and play something to test.</li>
        </ol>
        <p class="dot-label jf-hint">The link works like a password for your watch activity: anyone who has it can report episodes to your account. Keep it private and create a new one if it leaks.</p>
        <div class="jf-actions">
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-live-renew">New link</button>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-live-off" style="color:var(--danger)">Turn off</button>
        </div>
    </div>`;

    const paint = (state) => {
        const dot = box.querySelector('#jf-live-dot');
        const label = box.querySelector('#jf-live-state');
        const nowLine = box.querySelector('#jf-live-now');
        if (!dot || !label) return;
        const last = state?.lastEventAt || hook.lastEventAt;
        dot.className = `jf-dot ${last ? 'jf-dot-on' : 'jf-dot-checking'}`;
        label.textContent = last
            ? `Receiving events from Jellyfin · last one ${api.timeAgo(Math.floor(last / 1000))}`
            : 'Waiting for the first event from Jellyfin';
        const playing = state?.sessions?.find(s => !s.stopped);
        nowLine.hidden = !playing;
        if (playing) nowLine.textContent = `${playing.paused ? 'Paused' : 'Now watching'}: ${np.nowLabel(playing)} on ${playing.device || 'Jellyfin'}`;
    };
    paint(jf.getNowState());
    const onNow = (e) => {
        if (!document.body.contains(box)) return window.removeEventListener(jf.NOW_EVENT, onNow);
        paint(e.detail);
    };
    window.addEventListener(jf.NOW_EVENT, onNow);

    box.querySelectorAll('[data-copy]').forEach(btn => btn.addEventListener('click', async () => {
        const field = box.querySelector(`#${btn.dataset.copy}`);
        try {
            await navigator.clipboard.writeText(field.value);
            toast('Copied', 'success');
        } catch {
            field.select();
            toast('Press Ctrl+C to copy', 'info');
        }
    }));

    box.querySelector('#jf-live-allow')?.addEventListener('click', async (ev) => {
        ev.target.disabled = true;
        try {
            await bg.allowBackgroundAccess();
            toast('AniRoll now saves Jellyfin episodes while it is closed', 'success');
            renderJellyfinLive();
            renderPartySyncSettings();
        } catch (err) {
            toast(err.message, 'error');
            ev.target.disabled = false;
        }
    });

    box.querySelector('#jf-live-renew').addEventListener('click', async () => {
        const ok = await showConfirm({
            title: 'Create a new link',
            message: 'The current link stops working right away. Paste the new one into the Webhook plugin afterwards.',
            confirmText: 'New link',
        });
        if (!ok) return;
        try {
            await jf.createHook();
            jf.startNowPlaying();
            toast('New link created, update it in Jellyfin', 'success');
        } catch (err) {
            toast(err.message, 'error');
        }
        renderJellyfinLive();
    });
    box.querySelector('#jf-live-off').addEventListener('click', async () => {
        const ok = await showConfirm({
            title: 'Turn off live tracking',
            message: 'The link stops working and AniRoll no longer shows or saves what you watch in Jellyfin. You can remove the destination in the Webhook plugin.',
            confirmText: 'Turn off',
            danger: true,
        });
        if (!ok) return;
        try {
            await jf.removeHook();
            jf.startNowPlaying();
            toast('Live tracking turned off', 'success');
        } catch (err) {
            toast(err.message, 'error');
        }
        renderJellyfinLive();
    });
}

// ===== Jellyfin =====
// The series linked to AniList by hand (js/jflinks.js), each with a way to undo it
function linksHtml() {
    let all = {};
    try { all = JSON.parse(localStorage.getItem('aniroll_jf_links') || '{}') || {}; } catch { /* none */ }
    const rows = Object.entries(all).filter(([, v]) => Array.isArray(v));
    if (!rows.length) return '';
    return `<div class="jf-links"><div class="jf-local-label">Linked by hand</div>${rows.map(([key, v]) => {
        const [series, season] = key.split('|');
        return `<div class="jf-link-row"><span>${esc(series)}${Number(season) > 1 ? ` · S${esc(season)}` : ''} → <a href="#/anime/${v[0]}">AniList ${v[0]}</a>${v[1] ? ` · from Jellyfin episode ${v[1] + 1}` : ''}</span>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" data-unlink="${esc(key)}">Remove</button></div>`;
    }).join('')}</div>`;
}

async function renderJellyfinSettings() {
    const box = document.getElementById('jf-settings');
    if (!box) return;
    const jf = await import('../jellyfin.js');
    await jf.loadAccountConfig();
    const cfg = jf.getConfig();

    if (!cfg) {
        // Most people have a Jellyfin account, not an API key: Quick Connect is the usual way
        const mode = box.dataset.mode === 'key' ? 'key' : 'code';
        box.innerHTML = `
            <div class="jf-form">
                <input type="text" class="glass-input" id="jf-url" placeholder="Server URL, e.g. https://jellyfin.example.com" autocomplete="url">
                ${mode === 'key' ? `
                <input type="password" class="glass-input" id="jf-apikey" placeholder="API key (Jellyfin: Dashboard, API Keys)" autocomplete="off">
                <input type="text" class="glass-input" id="jf-user" placeholder="Jellyfin username" autocomplete="username">` : ''}
                <button class="glass-btn glass-btn-primary" id="jf-connect">${mode === 'key' ? 'Connect' : 'Get a Quick Connect code'}</button>
                <div class="jf-qc" id="jf-qc" hidden></div>
                <button type="button" class="jf-mode" id="jf-mode">${mode === 'key' ? 'Connect with a Quick Connect code instead' : 'Server admin? Use an API key instead'}</button>
            </div>
            <p class="dot-label jf-hint">${mode === 'key'
                ? 'Needs a Jellyfin this browser can reach. A plain http server on your home network cannot be used from the https page.'
                : 'You confirm the code in a Jellyfin app you are signed in to. AniRoll never sees your password.'}</p>`;

        let polling = null;
        const stopPolling = () => { clearTimeout(polling); polling = null; };
        box.querySelector('#jf-mode').addEventListener('click', () => {
            stopPolling();
            box.dataset.mode = mode === 'key' ? 'code' : 'key';
            renderJellyfinSettings();
        });
        // An invite link from a friend (#/settings?tab=jellyfin&server=…), or signing in again after the
        // old sign-in expired: the address is filled in. Only for the own server is the code asked for right
        // away. A link's server is whoever made the link, and Quick Connect is approved by that same server,
        // so connecting to it waits for a click and a yes that names it.
        const own = box.dataset.prefill || '';
        const invited = own || new URLSearchParams(location.hash.split('?')[1] || '').get('server') || '';
        let linkHost = '';
        if (invited && /^https?:\/\//i.test(invited)) {
            box.querySelector('#jf-url').value = invited;
            delete box.dataset.prefill;
            if (!own) { try { linkHost = new URL(invited).host; } catch { /* not a URL: connect says so */ } }
            if (own && mode === 'code' && !box.dataset.autoAsked) {
                box.dataset.autoAsked = '1';
                setTimeout(() => box.querySelector('#jf-connect')?.click(), 0);
            }
        }
        const connected = (info) => {
            toast(`Connected to ${info.serverName}`, 'success');
            if (info.scope === 'device') toast('Stored in this browser only — could not save it for your account', 'error');
            renderJellyfinSettings();
            refreshJellyfinStatus(true);
        };
        const btn = box.querySelector('#jf-connect');

        btn.addEventListener('click', async () => {
            stopPolling();
            let host = '';
            try { host = new URL(box.querySelector('#jf-url').value).host; } catch { /* connect says so */ }
            if (linkHost && host === linkHost) {
                const ok = await showConfirm({
                    title: 'Connect to this Jellyfin server?',
                    message: `${host} came from a link. Connect only if it is your own server or one you trust: it then sees what you watch, and AniRoll moves your AniList list by what it reports.`,
                    confirmText: 'Connect',
                });
                if (!ok) return;
                linkHost = '';
            }
            btn.disabled = true;
            btn.textContent = mode === 'key' ? 'Connecting…' : 'Asking Jellyfin…';
            try {
                if (mode === 'key') {
                    connected(await jf.connect(box.querySelector('#jf-url').value, box.querySelector('#jf-apikey').value, box.querySelector('#jf-user').value));
                    return;
                }
                const qc = await jf.startQuickConnect(box.querySelector('#jf-url').value);
                const panel = box.querySelector('#jf-qc');
                panel.hidden = false;
                panel.innerHTML = `
                    <div class="jf-qc-code" aria-label="Quick Connect code">${esc(qc.code)}</div>
                    <p class="jf-qc-how">In a Jellyfin app where you are signed in: your profile, <strong>Quick Connect</strong>, enter this code.</p>
                    <p class="jf-qc-wait" role="status"><span class="jf-dot jf-dot-checking"></span> Waiting for Jellyfin…</p>`;
                btn.disabled = false;
                btn.textContent = 'New code';
                const started = Date.now();
                const poll = async () => {
                    if (!box.isConnected || !panel.isConnected) return stopPolling();
                    try {
                        if (await jf.quickConnectApproved(qc.url, qc.secret)) {
                            stopPolling();
                            connected(await jf.finishQuickConnect(qc.url, qc.secret));
                            return;
                        }
                    } catch (err) {
                        stopPolling();
                        panel.querySelector('.jf-qc-wait').textContent = err.message;
                        return;
                    }
                    // Jellyfin keeps a code for a few minutes; stop asking before that
                    if (Date.now() - started > 5 * 60 * 1000) {
                        panel.querySelector('.jf-qc-wait').textContent = 'The code expired — get a new one';
                        return stopPolling();
                    }
                    polling = setTimeout(poll, 2500);
                };
                polling = setTimeout(poll, 2500);
            } catch (err) {
                toast(err.message, 'error');
                btn.disabled = false;
                btn.textContent = mode === 'key' ? 'Connect' : 'Get a Quick Connect code';
            }
        });
        return;
    }

    const scope = jf.getScope();
    const player = await import('../player/availability.js');
    const localUrl = player.getLocalUrl();
    const upload = await player.syncUpload();
    box.innerHTML = `
        <div class="jf-row"><span class="jf-dot jf-dot-checking" id="jf-settings-dot"></span><span id="jf-settings-state">Checking…</span></div>
        <div class="jf-meta">${esc(cfg.serverName)} · ${esc(cfg.url)}${cfg.userName ? ` · ${esc(cfg.userName)}` : ''}</div>
        <div class="jf-meta">${scope === 'account'
            ? 'Saved for your AniList account, so it works on all your devices'
            : 'Saved in this browser only — the copy for your account could not be written'}</div>
        <label class="roll-check jf-pull-toggle"><input type="checkbox" id="jf-pull" ${jf.isPullEnabled() ? 'checked' : ''}> Also take watched episodes from Jellyfin into AniList</label>
        <div class="jf-local">
            <label class="jf-local-label" for="jf-local">Local address on this device (optional)</label>
            <div class="jf-local-row">
                <input type="text" class="glass-input" id="jf-local" placeholder="e.g. http://localhost:8096" value="${esc(localUrl)}" autocomplete="off">
                <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-local-save">Save</button>
            </div>
            <p class="dot-label jf-hint">The player tries it first — at home it skips the detour through the internet and plays big files at full quality.</p>
        </div>
        <div class="jf-local">
            <label class="jf-local-label" for="jf-upload">Upload of your server's internet line, in Mbps (optional)</label>
            <div class="jf-local-row">
                <input type="number" class="glass-input" id="jf-upload" min="0" max="1000" step="1" inputmode="numeric" placeholder="e.g. 20" value="${upload ? +(upload / 1e6).toFixed(1) : ''}">
                <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-upload-save">Save</button>
            </div>
            <p class="dot-label jf-hint">Away from home the player stays below it, so a file with big jumps in its bitrate is converted instead of stuttering. Saved for your account.</p>
        </div>
        ${linksHtml()}
        <div class="jf-local" id="jf-maint" hidden>
            <div class="jf-local-label">Library metadata</div>
            <div class="jf-actions">
                <button class="glass-btn glass-btn-secondary glass-btn-sm" data-refresh="scan">Scan for new files</button>
                <button class="glass-btn glass-btn-secondary glass-btn-sm" data-refresh="missing">Find missing metadata</button>
                <button class="glass-btn glass-btn-secondary glass-btn-sm" data-refresh="all">Replace all metadata</button>
            </div>
            <p class="dot-label jf-hint">For every library on the server. Missing metadata also reads episodes in again that Jellyfin only half took in, for example when it stopped during an import. Jellyfin works on it in the background; one show at a time is in the player's episode list.</p>
        </div>
        <div class="jf-actions">
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-sign-in-again" hidden>Sign in again</button>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-invite" title="A link for a friend: it opens AniRoll's Jellyfin settings with this server filled in">Invite a friend</button>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-pull-now">Sync from Jellyfin</button>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-recheck">Test again</button>
            ${scope === 'device' ? '<button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-to-account">Save to account</button>' : ''}
            <button class="glass-btn glass-btn-secondary glass-btn-sm" id="jf-disconnect" style="color:var(--danger)">Disconnect</button>
        </div>`;

    const paint = (status) => {
        const dot = box.querySelector('#jf-settings-dot');
        const label = box.querySelector('#jf-settings-state');
        if (!dot || !label) return;
        dot.className = `jf-dot jf-dot-${status.state === 'connected' ? 'on' : 'off'}`;
        label.textContent = status.state === 'connected'
            ? `Connected${status.version ? ` · Jellyfin ${status.version}` : ''}`
            : `Not connected · ${status.error}`;
        const again = box.querySelector('#jf-sign-in-again');
        if (again) again.hidden = !status.expired;
        const maint = box.querySelector('#jf-maint');
        if (maint) maint.hidden = !(status.state === 'connected' && status.admin);
    };
    box.querySelector('#jf-maint')?.addEventListener('click', async (ev) => {
        const btn = /** @type {HTMLButtonElement | null} */ (ev.target.closest('[data-refresh]'));
        if (!btn) return;
        const mode = /** @type {'scan' | 'missing' | 'all'} */ (btn.dataset.refresh);
        if (mode === 'all') {
            const ok = await showConfirm({
                title: 'Replace all metadata?',
                message: 'Jellyfin fetches titles, descriptions and episode names for every show and movie again and overwrites what it has, including changes made by hand. On a big library this takes a long time. Images stay.',
                confirmText: 'Replace all',
            });
            if (!ok) return;
        }
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Asking Jellyfin…';
        try {
            const n = await jf.refreshLibrary(mode);
            toast(mode === 'scan' ? 'Jellyfin is scanning your libraries'
                : `Jellyfin is refreshing ${n} ${n === 1 ? 'library' : 'libraries'} in the background`, 'success');
            // A show added by the scan: the player looks up the ones it had not found again
            if (mode === 'scan') (await import('../player/library.js')).refreshMatches([]);
        } catch (err) {
            toast(err.message, 'error');
        }
        btn.disabled = false;
        btn.textContent = label;
    });
    box.querySelector('#jf-sign-in-again')?.addEventListener('click', async () => {
        box.dataset.prefill = cfg.url;
        box.dataset.mode = 'code';
        delete box.dataset.autoAsked;
        await jf.clearConfig();
        renderJellyfinSettings();
    });
    box.querySelector('#jf-invite')?.addEventListener('click', async () => {
        const link = `${location.origin}/#/settings?tab=jellyfin&server=${encodeURIComponent(cfg.url)}`;
        try {
            if (navigator.share) await navigator.share({ title: 'Watch with me on AniRoll', url: link });
            else { await navigator.clipboard.writeText(link); toast('Invite link copied: your friend signs in with a Quick Connect code', 'success'); }
        } catch { /* share sheet closed */ }
    });
    box.querySelector('.jf-links')?.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('[data-unlink]');
        if (!btn) return;
        const { removeLink } = await import('../jflinks.js');
        removeLink(btn.dataset.unlink);
        btn.closest('.jf-link-row')?.remove();
        toast('Link removed', 'success');
    });
    paint(await jf.getStatus(true));

    box.querySelector('#jf-local-save').addEventListener('click', async (ev) => {
        const btn = ev.target;
        const url = player.setLocalUrl(box.querySelector('#jf-local').value);
        box.querySelector('#jf-local').value = url;
        if (!url) return toast('Local address removed', 'success');
        btn.disabled = true;
        const avail = await player.availability(true);
        btn.disabled = false;
        toast(avail?.local ? 'Local address works — the player uses it on this device' : 'Saved, but it does not answer right now — the player uses the public address', avail?.local ? 'success' : 'error');
    });

    box.querySelector('#jf-upload-save').addEventListener('click', () => {
        const input = /** @type {HTMLInputElement} */ (box.querySelector('#jf-upload'));
        const mbps = Math.min(1000, Math.max(0, Number(input.value) || 0));
        const bps = player.setUpload(mbps);
        input.value = bps ? String(+(bps / 1e6).toFixed(1)) : '';
        toast(bps ? `Away from home the player stays below ${input.value} Mbps` : 'Upload removed — the player measures the line itself', 'success');
    });

    box.querySelector('#jf-recheck').addEventListener('click', async (ev) => {
        ev.target.disabled = true;
        paint(await jf.getStatus(true));
        refreshJellyfinStatus(true);
        ev.target.disabled = false;
    });

    box.querySelector('#jf-pull')?.addEventListener('change', (ev) => {
        jf.setPullEnabled(ev.target.checked);
        toast(ev.target.checked ? 'Jellyfin progress will be pulled in' : 'Pulling from Jellyfin switched off', 'success');
    });

    box.querySelector('#jf-pull-now')?.addEventListener('click', async (ev) => {
        const btn = ev.target;
        btn.disabled = true;
        btn.textContent = 'Checking Jellyfin…';
        try {
            const res = await jf.pullFromJellyfin(getState().user, getToken());
            if (res.skipped === 'rate-limited') toast('AniList is busy right now. Try again in a few minutes.', 'error');
            else if (!res.updated) toast('Nothing to pull — AniList is already up to date', 'success');
            else {
                for (const c of res.changes) toast(`${c.title}: episode ${c.from} to ${c.to}`, 'success');
            }
        } catch (err) {
            toast(err.message, 'error');
        }
        btn.disabled = false;
        btn.textContent = 'Sync from Jellyfin';
    });

    box.querySelector('#jf-to-account')?.addEventListener('click', async (ev) => {
        ev.target.disabled = true;
        const ok = await jf.saveToAccount();
        toast(ok ? 'Saved for your AniList account' : 'Saved in this browser only. Your account didn’t take it.', ok ? 'success' : 'error');
        renderJellyfinSettings();
    });

    box.querySelector('#jf-disconnect').addEventListener('click', async () => {
        const ok = await showConfirm({
            title: 'Disconnect Jellyfin',
            message: cfg.kind === 'user'
                ? 'AniRoll stops marking episodes watched and signs out of Jellyfin.'
                : 'AniRoll stops marking episodes watched, and the API key is removed from this browser.',
            confirmText: 'Disconnect',
            danger: true
        });
        if (!ok) return;
        await jf.clearConfig();
        toast('Jellyfin disconnected', 'success');
        renderJellyfinSettings();
        refreshJellyfinStatus(true);
    });
}

// Connection status in the avatar menu

// ===== Colour by hex code: a swatch that opens the system colour picker, and the code to type =====
function hexField(id, value) {
    const v = /^#[0-9a-f]{6}$/i.test(value || '') ? value.toLowerCase() : '';
    return `<div class="hex-field">
        <label class="hex-swatch" style="--c:${v || 'transparent'}" title="Pick a colour">
            <input type="color" value="${v || '#6750a4'}" aria-label="Pick a colour">
        </label>
        <input type="text" class="glass-input hex-input" id="${id}" value="${v}" placeholder="#rrggbb" maxlength="7" spellcheck="false" autocomplete="off" aria-label="Colour as hex code">
    </div>`;
}

function setHexField(input, hex) {
    if (!input) return;
    const v = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex.toLowerCase() : '';
    input.value = v;
    input.classList.remove('invalid');
    const field = input.closest('.hex-field');
    field.querySelector('.hex-swatch').style.setProperty('--c', v || 'transparent');
    if (v) field.querySelector('input[type="color"]').value = v;
}

// "a1b", "#A1B2C3", "a1b2c3" all work; calls onPick with "#a1b2c3" once it is a colour
function bindHexField(input, onPick) {
    if (!input) return;
    const field = input.closest('.hex-field');
    const picker = field.querySelector('input[type="color"]');
    const parse = (text) => {
        let t = text.trim().replace(/^#/, '').toLowerCase();
        if (/^[0-9a-f]{3}$/.test(t)) t = t.split('').map(c => c + c).join('');
        return /^[0-9a-f]{6}$/.test(t) ? `#${t}` : null;
    };
    input.addEventListener('input', () => {
        const hex = parse(input.value);
        input.classList.toggle('invalid', !!input.value.trim() && !hex);
        if (!hex) return;
        field.querySelector('.hex-swatch').style.setProperty('--c', hex);
        picker.value = hex;
        onPick(hex);
    });
    input.addEventListener('blur', () => { const hex = parse(input.value); if (hex) input.value = hex; });
    picker.addEventListener('input', () => {
        setHexField(input, picker.value);
        onPick(picker.value.toLowerCase());
    });
}

// ===== Account: the AniList accounts of this browser, and deleting what AniRoll keeps =====
function accountCards(card) {
    const me = getState().user;
    const rows = accounts().map(a => `<div class="acct-row${a.id === me?.id ? ' current' : ''}">
            ${a.avatar ? `<img class="acct-pic" src="${esc(a.avatar)}" alt="">` : `<span class="acct-pic um-initial" aria-hidden="true">${esc((a.name || '?')[0].toUpperCase())}</span>`}
            <span class="acct-name">${esc(a.name)}</span>
            ${a.id === me?.id ? '<span class="acct-badge">Signed in</span>'
                : `<button class="glass-btn glass-btn-secondary glass-btn-sm" type="button" data-switch="${a.id}">Switch</button>`}
        </div>`).join('');
    return card('Accounts', 'Several AniList accounts in this browser, one tap apart', `
            <div class="acct-list">${rows}</div>
            <button class="glass-btn glass-btn-secondary" type="button" data-add-account>Add account</button>
            <p class="settings-hint">AniList opens in a small window. If it shows the account you already have, sign out there and sign in with the other one.</p>`)
        + '<div id="passkey-slot"></div>'
        + card('Your data', 'Everything AniRoll keeps for this account, gone in one step', `
            <p class="settings-hint">On AniRoll's server: your Jellyfin connection and its key, the token for syncing in the background,
            live tracking with its queue, the settings that follow your account, your Anime DNA card and its link, your place in
            Watch Parties. In this browser: everything AniRoll keeps for this account, and changes not yet saved to AniList.</p>
            <p class="settings-hint">Your list, posts and follows are on AniList and stay there. To also take AniRoll's access away, remove
            it under <a href="https://anilist.co/settings/apps" target="_blank" rel="noopener">AniList → Settings → Apps</a>.</p>
            <button class="glass-btn glass-btn-danger" type="button" data-delete-data>Delete all my AniRoll data</button>`,
            ' id="your-data"');
}

// VIPs only (the server says who is one): passkeys to sign in while AniList's login is down (js/passkeys.js).
// Each one has a name of the user's own (Rename, and right after Add); a passkey from before is turned into
// one that works in every browser as soon as this card sees it
async function mountPasskeys(panel, renameId = null, migrated = false) {
    const slot = panel.querySelector('#passkey-slot');
    const pk = await import('../passkeys.js');
    if (!slot || !pk.passkeysSupported()) return;
    const info = await pk.listPasskeys().catch(() => null);
    if (!info?.vip) return;
    const old = info.passkeys.filter(p => p.sealed === 'passkey');
    if (old.length && !migrated) {
        const done = await Promise.all(old.map(p => pk.resealPasskey(p.id).then(() => true, () => false)));
        if (done.some(Boolean)) return mountPasskeys(panel, renameId, true);
    }
    const day = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const rows = info.passkeys.map(p => `<div class="acct-row" data-pk-row="${esc(p.id)}">
            <span class="acct-name"><span class="pk-label">${esc(p.label)}</span><span class="settings-hint" style="display:block;margin:0">Made ${day(p.created)}${p.used ? `, last used ${day(p.used)}` : ''}${p.current ? '' : ' · holds an older login'}</span></span>
            ${p.current ? '' : `<button class="glass-btn glass-btn-secondary glass-btn-sm" type="button" data-pk-reseal="${esc(p.id)}">Update</button>`}
            <button class="glass-btn glass-btn-secondary glass-btn-sm" type="button" data-pk-rename="${esc(p.id)}">Rename</button>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" type="button" data-pk-remove="${esc(p.id)}">Remove</button>
        </div>`).join('');
    slot.innerHTML = `<section class="settings-card" id="passkeys">
            <h3 class="settings-card-title">Passkeys</h3>
            <p class="dot-label settings-card-sub">For VIPs: a way in while AniList’s login is down</p>
            ${rows ? `<div class="acct-list">${rows}</div>` : ''}
            <button class="glass-btn glass-btn-secondary" type="button" data-pk-add>Add a passkey</button>
            <p class="settings-hint">A passkey works wherever your password manager has it: another browser, your phone, its app. AniRoll keeps
            your AniList login encrypted on its server for it, like your Jellyfin key. On a new device, sign in with it from the start page
            or at aniroll.app/#/passkey.</p>
            <p class="settings-hint">As a VIP, AniRoll also keeps a copy of your list on its server, so it’s there while AniList is down.
            “Delete all my AniRoll data” removes it with your passkeys.</p>
        </section>`;

    // The name turns into a field: Enter or leaving it saves, Escape keeps the old one
    const rename = (id) => {
        const label = slot.querySelector(`[data-pk-row="${CSS.escape(id)}"] .pk-label`);
        if (!label) return;
        const before = label.textContent || '';
        const input = document.createElement('input');
        input.className = 'glass-input pk-name-input';
        input.value = before;
        input.maxLength = 60;
        input.setAttribute('aria-label', 'Name of this passkey');
        label.replaceWith(input);
        input.focus();
        input.select();
        let finished = false;
        const finish = async (save) => {
            if (finished) return;
            finished = true;
            const name = input.value.trim();
            if (save && name && name !== before) {
                try { await pk.renamePasskey(id, name); label.textContent = name; toast('Passkey renamed', 'success'); }
                catch (err) { toast(err.message, 'error'); }
            }
            input.replaceWith(label);
        };
        input.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
            if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); }
        });
        input.addEventListener('blur', () => finish(true));
    };
    if (renameId) rename(renameId);

    slot.onclick = async (e) => {
        const el = /** @type {HTMLElement} */ (e.target);
        const btn = /** @type {HTMLButtonElement | null} */ (el.closest('[data-pk-add], [data-pk-remove], [data-pk-reseal], [data-pk-rename]'));
        if (!btn) return;
        if (btn.dataset.pkRename) return rename(btn.dataset.pkRename);
        btn.disabled = true;
        try {
            let added = null;
            if (btn.dataset.pkRemove) {
                if (!(await showConfirm({ title: 'Remove this passkey?', message: 'You can’t sign in with it any more. Remove it from the device or password manager too.', confirmText: 'Remove', danger: true }))) return;
                await pk.removePasskey(btn.dataset.pkRemove);
                toast('Passkey removed');
            } else if (btn.dataset.pkReseal) {
                await pk.resealPasskey(btn.dataset.pkReseal);
                toast('Passkey updated', 'success');
            } else {
                added = await pk.addPasskey();
                toast('Passkey added. Give it a name you’ll recognize', 'success');
            }
            mountPasskeys(panel, added);
        } catch (err) {
            // Closing the browser's own dialog is not an error worth a red toast
            if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') return;
            toast(err?.name === 'InvalidStateError' ? 'This device already has a passkey for AniRoll' : err.message, 'error');
        } finally {
            btn.disabled = false;
        }
    };
}

function initAccountTab(content) {
    const panel = content.querySelector('#settings-account');
    mountPasskeys(panel);
    panel.addEventListener('click', async (e) => {
        const el = /** @type {HTMLElement} */ (e.target);
        const sw = /** @type {HTMLElement | null} */ (el.closest('[data-switch]'));
        if (sw) return switchAccount(Number(sw.dataset.switch));
        if (el.closest('[data-add-account]')) {
            const result = await addAccount(CLIENT_ID).catch(err => { toast('That account didn’t sign in. Try adding it again.', 'error'); return null; });
            if (result === 'same') toast('That is the account you are signed in with', 'info');
            return;
        }
        const del = /** @type {HTMLButtonElement | null} */ (el.closest('[data-delete-data]'));
        if (!del) return;
        const unsaved = api.pendingSaveCount();
        const ok = await showConfirm({
            title: 'Delete all your AniRoll data?',
            message: `Everything AniRoll keeps for ${getState().user?.name || 'this account'} is deleted and you are signed out here.`
                + (unsaved ? ` ${unsaved} change${unsaved > 1 ? 's' : ''} not yet saved to AniList ${unsaved > 1 ? 'are' : 'is'} lost too.` : '')
                + ' Your AniList account and list stay as they are. This cannot be undone.',
            confirmText: 'Delete everything',
            danger: true,
        });
        if (!ok) return;
        del.disabled = true;
        try {
            await deleteMyData();
        } catch (err) {
            del.disabled = false;
            toast('Your data wasn’t deleted. Try again in a moment.', 'error');
        }
    });
}

// Settings → Lists → Hidden anime: newest first, 50 at a time (one AniList request each), "Show again" per show
async function mountHidden(box) {
    if (!box) return;
    await syncDismissed().catch(() => {});
    let shown = 0;
    const row = (m) => `<div class="hidden-anime-row" data-hidden-id="${m.id}">
            <img src="${esc(m.coverImage?.large || '')}" alt="" loading="lazy">
            <a href="#/anime/${m.id}" class="hidden-anime-title">${esc(titlePref(m.title))}</a>
            <button class="glass-btn glass-btn-secondary glass-btn-sm" data-unhide="${m.id}">Show again</button>
        </div>`;
    const more = async () => {
        const ids = hiddenList().slice(shown, shown + 50);
        box.querySelector('.hidden-anime-more')?.remove();
        if (!ids.length) {
            if (!shown) box.innerHTML = '<p class="dot-label">Nothing hidden</p>';
            return;
        }
        let cards;
        try { cards = await api.getMediaCards(ids, getToken()); } catch (err) {
            box.insertAdjacentHTML('beforeend', `<p class="dot-label">${esc(err.message)}</p>`);
            return;
        }
        shown += ids.length;
        box.insertAdjacentHTML('beforeend', ids.map(id => row(cards.get(id) || { id, title: { userPreferred: `Anime ${id}` } })).join(''));
        if (hiddenList().length > shown) box.insertAdjacentHTML('beforeend', '<button class="glass-btn glass-btn-secondary glass-btn-sm hidden-anime-more">Show more</button>');
    };
    box.addEventListener('click', (ev) => {
        const t = /** @type {HTMLElement} */ (ev.target);
        if (t.closest('.hidden-anime-more')) { more(); return; }
        const btn = /** @type {HTMLElement | null} */ (t.closest('[data-unhide]'));
        if (!btn) return;
        const id = Number(btn.dataset.unhide);
        setDismissed(id, false);
        btn.closest('.hidden-anime-row')?.remove();
        shown--;
        if (!box.querySelector('.hidden-anime-row') && !box.querySelector('.hidden-anime-more')) box.innerHTML = '<p class="dot-label">Nothing hidden</p>';
        toast('It shows up again', 'success');
    });
    await more();
}

// What the airing alerts will do on this browser, as far as it can tell
function airingHint() {
    const p = permission();
    if (p === 'granted') return 'Also as a system notification while the tab is in the background.';
    if (p === 'denied') return 'System notifications are blocked for this site: alerts show here and in your notifications only.';
    if (p === 'unsupported') return 'This browser has no system notifications: alerts show here and in your notifications only.';
    return 'The browser asks once whether it may show system notifications.';
}
