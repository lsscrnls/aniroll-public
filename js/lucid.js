// Surface-language runtime (css/lucid*.css). Standalone: imports nothing from the app, only decorates the DOM.
// Off: Lucid.disable() or localStorage.aniroll_lucid = '0' (reload). Remove: css/lucid*.css, js/lucid*.js and their tags in index.html.
(() => {
    const root = document.documentElement;
    if (localStorage.getItem('aniroll_lucid') === '0') return;
    root.setAttribute('data-lucid', '');
    const active = () => root.hasAttribute('data-lucid') && root.getAttribute('data-design') === 'm3';

    /** Page modules register here: Lucid.register('home', ({ page, hash }) => { ... }) — run after the page content changes. */
    const modules = [];
    const Lucid = window.Lucid = {
        register(name, fn) { modules.push({ name, fn }); run(); },
        disable() { localStorage.setItem('aniroll_lucid', '0'); root.removeAttribute('data-lucid'); },
        enable() { localStorage.removeItem('aniroll_lucid'); root.setAttribute('data-lucid', ''); },
    };
    let queued = false;
    function run() {
        if (queued) return; queued = true;
        requestAnimationFrame(() => {
            queued = false;
            if (!active()) return;
            for (const m of modules) { try { m.fn({ page: document.querySelector('.page-enter'), hash: location.hash }); } catch (e) { console.warn('[lucid]', m.name, e); } }
        });
    }
    // Only the page content is watched (not the player, not the top strip): modules decorate pages, nothing else
    function watch() {
        const content = document.getElementById('content');
        if (!content) return false;
        new MutationObserver(run).observe(content, { childList: true, subtree: true });
        run();
        return true;
    }
    addEventListener('hashchange', run);

    // Clock in the top strip: built once, text written only when it changes
    function clock() {
        const inner = document.querySelector('.glass-nav .nav-inner');
        if (!inner) return false;
        let c = inner.querySelector('.lc-clock');
        if (!c) {
            c = document.createElement('div'); c.className = 'lc-clock'; c.setAttribute('aria-hidden', 'true');
            c.innerHTML = '<b></b><span></span>';
            const sp = document.createElement('div'); sp.className = 'lc-spacer';
            const actions = inner.querySelector('.nav-actions');
            inner.insertBefore(sp, actions); inner.insertBefore(c, sp);
        }
        const d = new Date();
        const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        const day = d.toLocaleDateString('en-GB', { weekday: 'long' }) + '<br>' + d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
        const b = c.querySelector('b'), s = c.querySelector('span');
        if (b.textContent !== time) b.textContent = time;
        if (s.dataset.day !== day) { s.dataset.day = day; s.innerHTML = day; }
        return true;
    }

    function start() {
        if (!watch()) { requestAnimationFrame(start); return; }
        clock();
        setInterval(clock, 15000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
