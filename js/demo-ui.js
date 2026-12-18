// Demo mode chrome: the banner, the "read-only" toast and the relabelled logout. Everything that
// can be hidden is hidden in css/lucid-demo.css (`:root[data-demo]`); only what needs text or
// events lives here.
import { toast } from './store.js';
import { exitDemo } from './demo.js';

const TOAST_GAP_MS = 2000;
let lastToast = 0;
let listening = false;

function onBlocked() {
    const now = Date.now();
    if (now - lastToast < TOAST_GAP_MS) return;
    lastToast = now;
    toast('Demo is read-only. Log in to save.', 'info');
}

function mountBanner() {
    if (document.getElementById('demo-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'demo-banner';
    bar.className = 'demo-banner';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Demo mode');
    bar.innerHTML = `<span class="demo-banner-text">Demo – log in to save</span>
        <span class="demo-banner-actions">
            <button type="button" class="demo-banner-btn demo-banner-btn-filled" data-demo-login>Log in</button>
            <button type="button" class="demo-banner-btn demo-banner-btn-tonal" data-demo-exit>Exit demo</button>
        </span>`;
    bar.addEventListener('click', (e) => {
        const btn = /** @type {HTMLElement} */ (e.target).closest('button');
        if (!btn) return;
        if (btn.hasAttribute('data-demo-login')) exitDemo({ login: true });
        else if (btn.hasAttribute('data-demo-exit')) exitDemo();
    });
    document.body.prepend(bar);
}

function relabelLogout() {
    const label = document.querySelector('#logout-btn span');
    if (label) label.textContent = 'Exit demo';
    document.getElementById('logout-btn')?.setAttribute('aria-label', 'Exit demo');
}

export function mountDemoUi() {
    document.documentElement.dataset.demoUi = '';
    mountBanner();
    relabelLogout();
    if (!listening) {
        listening = true;
        window.addEventListener('aniroll:demo-blocked', onBlocked);
    }
}
