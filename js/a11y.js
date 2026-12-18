// @ts-check
// Keyboard and screen reader support that every page shares.
import { esc } from './store.js';

// ===== Dialogs =====
// An open overlay behaves as a dialog: announced as one, focus moves in and stays inside
// (Tab wraps), Escape closes the topmost one, and focus goes back to what opened it.
// Overlays stack: a confirm opened from the detail panel closes first.
const stack = [];

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), '
    + 'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(root) {
    // offsetParent is null for hidden elements (e.g. the native <select> behind enhanceSelect)
    return [...root.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null || el.getClientRects().length);
}

// Android's back button and gesture close the topmost dialog instead of leaving the page, where the
// browser has close watchers (Chromium). One watcher per step: a dialog that went deeper (the detail
// panel showing a related title) steps back once per press before it closes.
function watch(entry) {
    if (typeof window.CloseWatcher !== 'function') return;
    try {
        // @ts-ignore: not in every DOM typing yet
        const watcher = new window.CloseWatcher();
        watcher.onclose = () => {
            const i = entry.watchers.indexOf(watcher);
            if (i < 0) return;
            entry.watchers.splice(i, 1);
            entry.onBack?.();
        };
        entry.watchers.push(watcher);
    } catch { /* too many without a tap in between: the step below covers it */ }
}

// root: the element holding the dialog's content. onClose: what Escape does — it must end
// up calling the returned release(). onBack: what going back does (the back button, a swipe
// from the edge), when that is not simply closing. focus: selector of the element to focus first.
// modal: false for a panel beside the page, which stays usable: focus moves in but is not held there.
/** @param {Element} root @param {{ label?: string, onClose?: Function, onBack?: Function, focus?: string, modal?: boolean }} [options] */
export function openDialog(root, { label, onClose, onBack, focus, modal = true } = {}) {
    const open = stack.find(d => d.root === root);
    if (open) return open.release;

    root.setAttribute('role', 'dialog');
    if (modal) root.setAttribute('aria-modal', 'true');
    if (label) root.setAttribute('aria-label', label);

    const entry = { root, onClose, onBack: onBack || onClose, modal, watchers: [], returnTo: document.activeElement };
    entry.release = () => {
        const i = stack.indexOf(entry);
        if (i < 0) return;
        stack.splice(i, 1);
        entry.watchers.splice(0).forEach(w => w.destroy());
        root.removeAttribute('aria-modal');
        // Only take focus back if it is still in the dialog (or lost), not if the user moved on
        const active = document.activeElement;
        if ((!active || active === document.body || root.contains(active)) && entry.returnTo?.isConnected) {
            /** @type {HTMLElement} */ (entry.returnTo).focus({ preventScroll: true });
        }
    };
    stack.push(entry);
    watch(entry);

    requestAnimationFrame(() => {
        if (!stack.includes(entry)) return;
        let target = (focus && root.querySelector(focus)) || focusables(root)[0];
        if (!target) {
            /** @type {HTMLElement} */ (root).tabIndex = -1;
            target = root;
        }
        target.focus({ preventScroll: true });
    });
    return entry.release;
}

// The open dialog went one step deeper; going back returns to this step first
export function addDialogStep(root) {
    const entry = stack.find(d => d.root === root);
    if (entry) watch(entry);
}

export function dialogOpen() {
    return stack.length > 0;
}

// Going back while a dialog is open: one step back in the topmost one (or closing it)
export function dialogBack() {
    const top = stack.at(-1);
    if (!top) return false;
    top.watchers.pop()?.destroy();
    top.onBack?.();
    return true;
}

// Going back to another page closes whatever was open over the one being left
export function closeAllDialogs() {
    for (const entry of [...stack].reverse()) {
        if (stack.includes(entry)) entry.onClose?.();
    }
}

document.addEventListener('keydown', (e) => {
    const top = stack.at(-1);
    // Dropdowns (select.js) handle their own Escape first and mark it as handled
    if (!top || e.defaultPrevented) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        top.onClose?.();
        return;
    }
    if (e.key !== 'Tab' || !top.modal) return;
    const items = focusables(top.root);
    if (!items.length) {
        e.preventDefault();
        return;
    }
    const first = items[0];
    const last = items.at(-1);
    const active = document.activeElement;
    if (!top.root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
    }
});

// ===== Clickable cards and rows =====
// Markup declares what an element does instead of inline onclick handlers:
//   data-open="<mediaId>"   opens the detail panel   (render with role="button" tabindex="0")
//   data-go="/user/<name>"  goes to that route       (render with role="link" tabindex="0")
//   data-login              starts the AniList login
//   data-passkey-login      signs in with a VIP's passkey (js/passkeys.js)
// One listener for the whole document, so it also covers markup rendered later. Controls
// inside a card (the −/+ buttons, links in a post) keep their own behaviour.
const ACTIVATE = '[data-open], [data-go], [data-login], [data-passkey-login]';
const INNER_CONTROL = 'a, button, input, select, textarea, label, [role="button"], [role="link"]';

function activate(el) {
    if (el.hasAttribute('data-login')) {
        document.getElementById('login-btn')?.click();
    } else if (el.hasAttribute('data-passkey-login')) {
        passkeyLogin(el);
    } else if (el.hasAttribute('data-go')) {
        window.location.hash = el.dataset.go;
    } else {
        const id = Number(el.dataset.open);
        if (id) window.__openDetailPanel?.(id);
    }
}

async function passkeyLogin(el) {
    if (el.disabled) return;
    el.disabled = true;
    try {
        const { signInWithPasskey } = await import('./passkeys.js');
        await signInWithPasskey();
    } catch (err) {
        // The browser's own dialog closed: nothing to say
        if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') {
            const { toast } = await import('./store.js');
            toast(err.message || 'Signing in with the passkey failed', 'error');
        }
    } finally {
        el.disabled = false;
    }
}

export function initActivation() {
    document.addEventListener('click', (e) => {
        const el = /** @type {Element} */ (e.target).closest(ACTIVATE);
        if (!el) return;
        const inner = /** @type {Element} */ (e.target).closest(INNER_CONTROL);
        if (inner && inner !== el && el.contains(inner)) return;
        activate(el);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const el = /** @type {Element} */ (e.target);
        if (!el.matches?.(ACTIVATE) || el.matches('button, a[href]')) return; // native ones click themselves
        e.preventDefault(); // Space would scroll the page
        activate(el);
    });
}

// Yes/no question as a dialog; resolves true on confirm
export function showConfirm({ title, message, confirmText = 'Confirm', cancelText = 'Cancel', danger = false }) {
    return new Promise(resolve => {
        const container = document.getElementById('modal-container');
        if (!container) return resolve(false);
        container.hidden = false;
        container.innerHTML = `<div class="modal-backdrop">
            <div class="modal-content" style="max-width:400px">
                <h3 class="modal-title">${esc(title)}</h3>
                ${message ? `<p style="font-size:0.9rem;color:var(--text-secondary);line-height:1.6;margin-bottom:var(--space-lg)">${esc(message)}</p>` : ''}
                <div style="display:flex;gap:var(--space-sm);justify-content:flex-end">
                    <button class="glass-btn glass-btn-secondary" id="modal-cancel">${esc(cancelText)}</button>
                    <button class="glass-btn ${danger ? 'glass-btn-secondary' : 'glass-btn-primary'}" id="modal-confirm" style="${danger ? 'color:var(--danger);border-color:var(--danger)' : ''}">${esc(confirmText)}</button>
                </div>
            </div>
        </div>`;
        // Focus starts on Cancel, so a stray Enter never confirms something destructive
        const release = openDialog(container.querySelector('.modal-content'), { label: title, onClose: () => close(false), focus: '#modal-cancel' });
        const close = (result) => {
            release();
            container.hidden = true;
            container.innerHTML = '';
            resolve(result);
        };
        container.querySelector('#modal-confirm').addEventListener('click', () => close(true));
        container.querySelector('#modal-cancel').addEventListener('click', () => close(false));
        container.querySelector('.modal-backdrop').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) close(false);
        });
    });
}

// A score on the 100 scale, asked in a dialog (finishing a show, the score on a list row).
// Resolves the number (0 = no score), or null when closed without saving.
export function showScorePrompt({ title, value = 0, message = '' }) {
    return new Promise(resolve => {
        const container = document.getElementById('modal-container');
        if (!container) return resolve(null);
        container.hidden = false;
        const start = Math.round(value || 0);
        container.innerHTML = `<div class="modal-backdrop">
            <div class="modal-content score-prompt" style="max-width:420px">
                <h3 class="modal-title">${esc(title)}</h3>
                ${message ? `<p class="score-prompt-text">${esc(message)}</p>` : ''}
                <div class="score-prompt-row">
                    <input type="range" class="score-prompt-range" min="0" max="100" step="1" value="${start}" aria-label="Score out of 100">
                    <output class="score-prompt-value" aria-live="polite">${start || '–'}</output>
                </div>
                <div class="score-prompt-chips" role="group" aria-label="Quick scores">
                    ${[50, 60, 70, 75, 80, 85, 90, 95, 100].map(n => `<button type="button" class="score-chip${n === start ? ' is-on' : ''}" data-score="${n}">${n}</button>`).join('')}
                </div>
                <div style="display:flex;gap:var(--space-sm);justify-content:flex-end">
                    <button class="glass-btn glass-btn-secondary" id="modal-cancel">Not now</button>
                    <button class="glass-btn glass-btn-primary" id="modal-confirm">Save score</button>
                </div>
            </div>
        </div>`;
        const range = /** @type {HTMLInputElement} */ (container.querySelector('.score-prompt-range'));
        const out = container.querySelector('.score-prompt-value');
        const paint = () => {
            out.textContent = String(Number(range.value) || '–');
            container.querySelectorAll('.score-chip').forEach((/** @type {HTMLElement} */ c) => c.classList.toggle('is-on', Number(c.dataset.score) === Number(range.value)));
        };
        const release = openDialog(container.querySelector('.modal-content'), { label: title, onClose: () => close(null), focus: '.score-prompt-range' });
        const close = (result) => {
            release();
            container.hidden = true;
            container.innerHTML = '';
            resolve(result);
        };
        range.addEventListener('input', paint);
        container.querySelector('.score-prompt-chips').addEventListener('click', (e) => {
            const chip = /** @type {HTMLElement} */ (/** @type {Element} */ (e.target).closest('[data-score]'));
            if (!chip) return;
            range.value = chip.dataset.score;
            paint();
        });
        container.querySelector('#modal-confirm').addEventListener('click', () => close(Number(range.value)));
        container.querySelector('#modal-cancel').addEventListener('click', () => close(null));
        container.querySelector('.modal-backdrop').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) close(null);
        });
    });
}
