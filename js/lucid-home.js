// Lucid: home. Adds a count chip next to each row title (decoration only, idempotent).
window.Lucid?.register('home', ({ page }) => {
    if (!page) return;
    const rows = ['continue-watching', 'starting-soon-row', 'popular-friends-row', 'recommendations-row'];
    for (const id of rows) {
        const row = page.querySelector('#' + id);
        const head = row?.closest('.home-section')?.querySelector('.section-header');
        if (!row || !head) continue;
        const n = [...row.children].filter(c => !c.hidden && !c.matches('.skeleton, .skeleton-card, .empty-state')).length;
        let chip = head.querySelector('.lc-count');
        if (!n || row.querySelector('.empty-state')) { chip?.remove(); continue; }
        if (!chip) {
            chip = document.createElement('span');
            chip.className = 'lc-count';
            chip.setAttribute('aria-hidden', 'true');
            const t = head.querySelector('.section-title') || head.firstElementChild;
            t.insertAdjacentElement('afterend', chip);
        }
        if (chip.textContent !== String(n)) chip.textContent = n;
    }
});
