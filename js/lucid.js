// Surface-language runtime (css/lucid*.css). Standalone: imports nothing from the app, only decorates the DOM.
// Off: Lucid.disable() or localStorage.aniroll_lucid = '0' (reload). Remove: css/lucid*.css, js/lucid*.js and their tags in index.html.
(() => {
    const root = document.documentElement;
    if (localStorage.getItem('aniroll_lucid') === '0') return;
    root.setAttribute('data-lucid', '');
    const active = () => root.hasAttribute('data-lucid') && root.getAttribute('data-design') === 'm3';

    /** Feature modules register here: Lucid.register('home', ({ page, hash }) => { ... }) — run after every route change. */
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
    new MutationObserver(run).observe(document.documentElement, { childList: true, subtree: true });
    addEventListener('hashchange', run);

    // Clock in the top strip
    Lucid.register('clock', () => {
        const inner = document.querySelector('.glass-nav .nav-inner');
        if (!inner) return;
        let c = inner.querySelector('.lc-clock');
        if (!c) {
            c = document.createElement('div'); c.className = 'lc-clock'; c.setAttribute('aria-hidden', 'true');
            c.innerHTML = '<b></b><span></span>';
            const sp = document.createElement('div'); sp.className = 'lc-spacer';
            const actions = inner.querySelector('.nav-actions');
            inner.insertBefore(sp, actions); inner.insertBefore(c, sp);
        }
        tick(c);
    });
    function tick(c) {
        const d = new Date();
        c.querySelector('b').textContent = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        c.querySelector('span').innerHTML = d.toLocaleDateString('en-GB', { weekday: 'long' }) + '<br>' + d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
    }
    setInterval(() => { const c = document.querySelector('.lc-clock'); if (c) tick(c); }, 15000);
})();
