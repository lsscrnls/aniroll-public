// Rubber-band at the ends of scrolling: carousels (.scroll-row, sideways) and the page (up and down).
// Pushing past the end stretches the content a little, letting go springs it back. Wheel/trackpad for both axes,
// touch for carousels (the page keeps the phone's own bounce). Uses the `translate` property, so card hover
// transforms are untouched; the property is cleared at rest so nothing keeps a containing block.
// Off with the rest of the surface look: html[data-lucid] absent, or prefers-reduced-motion.
(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const root = document.documentElement;
    const MAX = 70;          // px the content may stretch at most
    const IDLE = 90;         // ms without input = let go

    /** One stretch state per element: { s: px (+ pulls content towards the start), raf, timer } */
    const states = new WeakMap();
    const st = (el) => { let s = states.get(el); if (!s) states.set(el, s = { s: 0, v: 0, raf: 0, timer: 0 }); return s; };

    function paint(el, axis, s) {
        const targets = axis === 'x' ? el.children : [el];
        const value = Math.abs(s) < 0.2 ? '' : (axis === 'x' ? `${s}px 0` : `0 ${s}px`);
        for (const t of targets) { if (t.style) t.style.translate = value; }
    }

    // Damped push: the further out, the harder it gets (like the real thing)
    const resist = (cur, delta) => Math.max(-MAX, Math.min(MAX, cur + delta * (1 - Math.abs(cur) / MAX) * 0.4));

    function release(el, axis) {
        const k = st(el);
        cancelAnimationFrame(k.raf);
        let last = performance.now();
        const step = (now) => {
            const dt = Math.min(0.032, (now - last) / 1000); last = now;
            // Spring with a slight overshoot: stiffness 110, damping 14
            k.v += (-110 * k.s - 14 * k.v) * dt;
            k.s += k.v * dt;
            if (Math.abs(k.s) < 0.2 && Math.abs(k.v) < 2) { k.s = 0; k.v = 0; paint(el, axis, 0); return; }
            paint(el, axis, k.s);
            k.raf = requestAnimationFrame(step);
        };
        k.raf = requestAnimationFrame(step);
    }

    function push(el, axis, delta) {
        const k = st(el);
        cancelAnimationFrame(k.raf); clearTimeout(k.timer);
        k.v = 0; k.s = resist(k.s, delta);
        paint(el, axis, k.s);
        k.timer = setTimeout(() => release(el, axis), IDLE);
    }

    const atStartX = (el) => el.scrollLeft <= 0;
    const atEndX = (el) => el.scrollLeft >= el.scrollWidth - el.clientWidth - 1;

    // --- Wheel and trackpad ---
    addEventListener('wheel', (e) => {
        if (!root.hasAttribute('data-lucid') || e.ctrlKey) return;
        const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) || (e.shiftKey && e.deltaY);
        if (horizontal) {
            const row = e.target.closest?.('.scroll-row');
            if (!row || row.scrollWidth <= row.clientWidth + 1) return;
            const d = e.deltaX || e.deltaY;
            // Pushing past the start (d < 0) pulls the cards right (+), past the end (d > 0) left (-)
            if ((d < 0 && atStartX(row)) || (d > 0 && atEndX(row))) push(row, 'x', -d);
            else if (st(row).s) { st(row).s = 0; paint(row, 'x', 0); }
            return;
        }
        // Vertical: the page itself, unless something inside is still scrolling
        let n = e.target;
        while (n && n !== document.body && n !== root) {
            if (n.nodeType === 1 && n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY)) {
                // An inner scroller that can still move in this direction owns the wheel
                const up = e.deltaY < 0;
                if (up ? n.scrollTop > 0 : n.scrollTop < n.scrollHeight - n.clientHeight - 1) return;
            }
            n = n.parentElement;
        }
        if (document.querySelector('.modal-overlay.open, .modal-overlay:not([hidden]) .modal')) return;
        const main = document.getElementById('content');
        if (!main) return;
        const max = Math.max(0, root.scrollHeight - innerHeight);
        const y = scrollY;
        if ((e.deltaY < 0 && y <= 0) || (e.deltaY > 0 && y >= max - 1)) push(main, 'y', -e.deltaY);
        else if (st(main).s) { st(main).s = 0; paint(main, 'y', 0); }
    }, { passive: true, capture: true });

    // --- Touch: carousels only ---
    let touch = null;
    addEventListener('touchstart', (e) => {
        const row = e.target.closest?.('.scroll-row');
        if (!row || e.touches.length !== 1 || row.scrollWidth <= row.clientWidth + 1) { touch = null; return; }
        touch = { row, x: e.touches[0].clientX, pulling: false };
        cancelAnimationFrame(st(row).raf);
    }, { passive: true });
    addEventListener('touchmove', (e) => {
        if (!touch || !root.hasAttribute('data-lucid')) return;
        const { row } = touch;
        const x = e.touches[0].clientX, dx = x - touch.x; touch.x = x;
        const k = st(row);
        if ((dx > 0 && atStartX(row)) || (dx < 0 && atEndX(row)) || k.s) {
            // Finger moves right at the start: cards follow right. Same direction as the finger.
            const next = resist(k.s, dx * 1.6);
            // Moving back against the stretch brings it home before the row scrolls again
            k.s = (k.s > 0 && dx < 0) || (k.s < 0 && dx > 0) ? (Math.abs(next) < 1 ? 0 : next) : next;
            k.v = 0; paint(row, 'x', k.s); touch.pulling = true;
        }
    }, { passive: true });
    const end = () => { if (touch?.pulling) release(touch.row, 'x'); touch = null; };
    addEventListener('touchend', end, { passive: true });
    addEventListener('touchcancel', end, { passive: true });
})();
