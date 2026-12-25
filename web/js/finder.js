/**
 * In-page story reader & finder overlay (`#dep_finder`).
 * Mounted directly on `document.body` (below `#gateCover` in z-index) so it tracks
 * iOS `--app-h`/`--app-y` cleanly without touching the library or model.
 */
import { classifyMessage, stripThinkingTags } from '../../shared/lib/text.js';
import { isAppLocked } from './gate-ui.js';

const PAGE = 24;
const fold = text => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s/g, ' ');
const queryText = text => fold(text.trim().replace(/\s+/g, ' ')).toLowerCase();

export function readingList(messages, writing = false) {
    const rows = [];
    for (const [i, m] of messages.entries()) {
        if (!m || m.is_system || typeof m.mes !== 'string') continue;
        if (writing && i === messages.length - 1 && !m.is_user) continue;
        if (m.extra?.depart === 'direction' || classifyMessage(m) === 'direction') continue;
        const text = stripThinkingTags(m.mes)
            .replace(/^>\s*/, '').replace(/\*\*?([^*\n]+)\*\*?/g, '$1')
            .trim().replace(/\s*\n\s*/g, '\n').replace(/[ \t]+/g, ' ');
        if (!text) continue;
        rows.push({ index: rows.length, player: !!m.is_user, text, search: fold(text).toLowerCase() });
    }
    return rows;
}

function findPassages(rows, query, scope, oldest) {
    const needle = queryText(query);
    const results = rows.filter(row => (scope === 'all' || row.player === (scope === 'player'))
        && row.search.includes(needle));
    return oldest ? results : results.reverse();
}

function putText(el, row, needle, preview) {
    const first = row.search.indexOf(needle);
    const start = preview ? Math.max(0, first - 42) : 0;
    const end = preview ? start + 144 : row.text.length;
    let from = start;
    if (start) el.append('…');
    if (needle) {
        for (let pos = first; pos >= 0 && pos < end; pos = row.search.indexOf(needle, from)) {
            const mark = document.createElement('mark');
            mark.textContent = row.text.slice(pos, Math.min(end, pos + needle.length));
            el.append(row.text.slice(from, pos), mark);
            from = pos + needle.length;
            if (from >= end) break;
        }
    }
    el.append(row.text.slice(from, end) + (end < row.text.length ? '…' : ''));
}

export function openFinder(rows, stillHere, onClose = () => {}, { query = '', returnTo, recap = '' } = {}) {
    const panel = document.createElement('section');
    panel.id = 'dep_finder';
    panel.className = 'dep-sheet';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Find in story');
    panel.setAttribute('aria-modal', 'true');
    panel.innerHTML = '<header class="dep-sheet-header"><h2>Find in story</h2>'
        + '<button type="button" class="dep-btn dep-btn-sm dep-find-back" hidden>&lt; Results</button>'
        + '<div class="dep-sheet-header-actions">'
        + '<button type="button" class="dep-btn dep-btn-sm dep-find-catchup">Catch up</button>'
        + '<button type="button" class="dep-btn dep-btn-sm dep-find-close">Close</button></div></header>'
        + '<div class="dep-find-controls">'
        + '<div class="dep-find-query"><svg class="dep-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>'
        + '<input type="text" inputmode="search" enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" '
        + 'maxlength="100" aria-label="Search this story" placeholder="Name, phrase or detail">'
        + '<button type="button" aria-label="Clear search" class="dep-find-clear" hidden>×</button></div>'
        + '<div role="group" aria-label="Show passages" class="dep-row-wrap dep-find-scopes">'
        + '<button type="button" class="dep-chip" data-scope="all">All</button><button type="button" class="dep-chip" data-scope="player">My turns</button>'
        + '<button type="button" class="dep-chip" data-scope="narrator">Narrator</button></div>'
        + '<div class="dep-card-row dep-find-count"><span role="status" class="dep-muted dep-text-xs"></span><button type="button" class="dep-chip dep-find-order">Newest first</button></div></div>'
        + '<div class="dep-sheet-body dep-find-scroll" tabindex="0"></div>'
        + '<article class="dep-sheet-body" tabindex="0" hidden></article><div class="dep-find-step" hidden>'
        + '<button type="button" class="dep-btn dep-btn-sm dep-find-prev">&lt; Earlier</button><button type="button" class="dep-btn dep-btn-sm dep-find-next">Later &gt;</button></div>';
    const get = selector => panel.querySelector(selector);
    const field = get('input');
    const list = get('.dep-find-scroll');
    const detail = get('article');
    const order = get('.dep-find-order');
    const clear = get('.dep-find-clear');
    const back = get('.dep-find-back');
    const catchup = get('.dep-find-catchup');
    catchup.hidden = !rows.length;
    field.value = query.slice(0, field.maxLength);
    const previous = get('.dep-find-prev');
    const next = get('.dep-find-next');
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'dep-btn dep-btn-sm dep-find-more';
    let scope = 'all', oldest = false, matches = [], shown = 0, current = -1, fromList = 0;
    const usable = () => panel.isConnected
        && !panel.inert
        && !isAppLocked()
        && !document.body.classList.contains('dgate-locked')
        && stillHere();
    const label = row => (row.player ? 'Your turn' : 'Narrator') + ' · ' + (row.index + 1);
    const focus = el => el?.focus({ preventScroll: true });
    const vv = window.visualViewport;
    function fit() {
        if (!vv || !vv.height || vv.scale > 1.01) return;
        const appH = document.documentElement.style.getPropertyValue('--app-h');
        if (appH && appH.endsWith('px')) {
            panel.style.height = '';
            panel.style.top = '';
            return;
        }
        panel.style.height = Math.min(vv.height, window.innerHeight) + 'px';
        panel.style.top = Math.max(0, Math.min(-document.body.getBoundingClientRect().top, window.innerHeight - vv.height)) + 'px';
    }
    function close() {
        vv?.removeEventListener('resize', fit);
        vv?.removeEventListener('scroll', fit);
        window.removeEventListener('keydown', keys, true);
        field.value = '';
        query = recap = '';
        rows = matches = [];
        panel.remove();
        panel.replaceChildren();
        list.replaceChildren();
        detail.replaceChildren();
        onClose();
    }
    function appendPage() {
        const needle = queryText(field.value);
        const fragment = document.createDocumentFragment();
        const end = Math.min(shown + PAGE, matches.length);
        while (shown < end) {
            const row = matches[shown++];
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.passage = row.index;
            const head = document.createElement('small');
            head.textContent = label(row);
            const preview = document.createElement('span');
            putText(preview, row, needle, true);
            button.append(head, preview);
            fragment.append(button);
        }
        if (shown < matches.length) {
            more.textContent = 'Show more (' + (matches.length - shown) + ' left)';
            fragment.append(more);
        } else more.remove();
        list.append(fragment);
    }
    function filter() {
        matches = findPassages(rows, field.value, scope, oldest);
        shown = 0;
        clear.hidden = !field.value;
        order.textContent = oldest ? 'Oldest first' : 'Newest first';
        for (const el of panel.querySelectorAll('[data-scope]')) {
            const active = scope === el.dataset.scope;
            el.setAttribute('aria-pressed', String(active));
            el.classList.toggle('is-active', active);
        }
        get('[role="status"]').textContent = matches.length + (matches.length === 1 ? ' passage' : ' passages');
        list.replaceChildren();
        if (matches.length) appendPage();
        else {
            const hint = document.createElement('p');
            hint.textContent = rows.length ? 'No matching passages. Try fewer words or a different filter.' : 'No passages to read yet.';
            list.append(hint);
        }
        list.scrollTop = 0;
    }
    function openDetail() {
        if (detail.hidden) {
            fromList = list.scrollTop;
            catchup.hidden = get('h2').hidden = get('.dep-find-controls').hidden = list.hidden = true;
            detail.hidden = back.hidden = false;
        }
    }
    function catchUp() {
        openDetail();
        current = -1;
        get('.dep-find-step').hidden = true;
        detail.replaceChildren();
        const add = (title, value) => {
            const head = document.createElement('small');
            head.textContent = title;
            const text = document.createElement('p');
            text.textContent = value;
            detail.append(head, text);
        };
        if (recap) add('Earlier memories', recap);
        const turn = rows.findLast(row => row.player);
        if (turn) add('Your last turn', turn.text);
        const recent = rows.slice(Math.max((turn?.index ?? -1) + 1, rows.length - 2));
        for (const row of recent) add(row === rows.at(-1) ? 'Latest passage' : label(row), row.text);
        focus(detail);
        detail.scrollTop = 0;
    }
    function read(index) {
        if (!rows[index] || !usable()) return;
        openDetail();
        get('.dep-find-step').hidden = false;
        current = index;
        const row = rows[index];
        previous.disabled = !index;
        next.disabled = index === rows.length - 1;
        const head = document.createElement('small');
        head.textContent = label(row) + ' of ' + rows.length;
        const text = document.createElement('p');
        putText(text, row, queryText(field.value), false);
        detail.replaceChildren(head, text);
        focus(detail);
        detail.scrollTop = 0;
        const hit = detail.querySelector('mark');
        if (hit) {
            const offset = hit.getBoundingClientRect().top - detail.getBoundingClientRect().top;
            if (offset > detail.clientHeight * 0.8) detail.scrollTop = offset - detail.clientHeight * 0.28;
        }
    }
    function results() {
        catchup.hidden = !rows.length;
        get('h2').hidden = get('.dep-find-controls').hidden = list.hidden = false;
        detail.hidden = back.hidden = get('.dep-find-step').hidden = true;
        detail.replaceChildren();
        list.scrollTop = fromList;
        focus(list);
    }
    function keys(e) {
        if (!usable() || e.isComposing) return;
        if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
            get('.dep-find-close').click();
        } else if (e.key === 'Escape') {
            if (!detail.hidden) results();
            else get('.dep-find-close').click();
        } else if (e.key === 'Enter' && e.target === field) {
            focus(list.querySelector('[data-passage]') || list);
        } else if (!detail.hidden && current >= 0 && e.key === 'ArrowLeft') read(current - 1);
        else if (!detail.hidden && current >= 0 && e.key === 'ArrowRight') read(current + 1);
        else if (e.key === 'Tab') {
            const items = [...panel.querySelectorAll('button:enabled, input, [tabindex="0"]')].filter(el => el.getClientRects().length);
            const i = items.indexOf(document.activeElement);
            focus(items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length]);
        } else {
            if (!panel.contains(e.target)) e.stopImmediatePropagation();
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
    }
    field.addEventListener('input', filter);
    panel.addEventListener('click', e => {
        const button = e.target.closest('button');
        if (!button || !usable()) return;
        if (button === get('.dep-find-close')) {
            close();
            focus(returnTo?.isConnected ? returnTo : document.getElementById('btnMore'));
        } else if (button === catchup) catchUp();
        else if (button === back) results();
        else if (button === previous) read(current - 1);
        else if (button === next) read(current + 1);
        else if (button.dataset.passage !== undefined) read(Number(button.dataset.passage));
        else if (button === more) {
            const first = shown;
            appendPage();
            focus(list.children[first]);
        } else {
            if (button === order) oldest = !oldest;
            if (button.dataset.scope) scope = button.dataset.scope;
            if (button === clear) {
                field.value = '';
                focus(field);
            }
            filter();
        }
    });
    panel.addEventListener('keydown', e => e.stopPropagation());
    window.addEventListener('keydown', keys, true);
    (document.getElementById('app') || document.body).append(panel);
    vv?.addEventListener('resize', fit);
    vv?.addEventListener('scroll', fit);
    fit();
    filter();
    focus(query ? list : field);
    return close;
}
