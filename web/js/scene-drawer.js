/**
 * Zero-Cost Scene & Chapters Drawer.
 *
 * Surfaces rich story context ALREADY computed in RAM/metadata with ZERO extra LLM calls:
 *   - Catch-up recap (latest memory recap or storySummary)
 *   - Current World State Facts (via currentFacts)
 *   - Characters present in recent passages (with portraits & 1-tap Card/Voice jump)
 *   - User passage Bookmarks (stored in meta.bookmarks — RAM-only inside Tries!)
 *   - Auto-Chapters derived from archived memory blocks (1-tap jump to passage)
 */
import { escapeHtml, stripThinkingTags } from '../../shared/lib/text.js';
import { currentFacts, storyRecap } from '../../shared/lib/memory.js';
import { normalizeImageUrl } from './painter.js';
import { DESKTOP_DOCK_BP } from './shortcuts.js';

function snippetFor(text, max = 140) {
    const clean = stripThinkingTags(text)
        .replace(/^>\s*/, '')
        .replace(/\*\*?([^*\n]+)\*\*?/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return '';
    return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function firstSentence(text, max = 150) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const m = /^(.+?[.!?])(?:\s|$)/.exec(clean);
    const chosen = m && m[1].length >= 24 ? m[1] : clean;
    return chosen.length > max ? `${chosen.slice(0, max - 1).trimEnd()}…` : chosen;
}

function findPresentCharacters(messages, rows) {
    const recentChunks = [];
    for (let i = messages.length - 1; i >= 0 && recentChunks.length < 6; i--) {
        const m = messages[i];
        if (m && !m.is_system && typeof m.mes === 'string') recentChunks.push(m.mes.toLowerCase());
    }
    const recent = recentChunks.reverse().join('\n');
    const out = [];
    for (const row of rows) {
        const e = row?.entry || row;
        const book = row?.book || '';
        if (!e || e.disable || e.depart_type !== 'character') continue;
        const name = String(e.comment || '').trim();
        if (!name) continue;
        const terms = [name, ...(Array.isArray(e.key) ? e.key : [])]
            .map(t => String(t || '').trim().toLowerCase())
            .filter(t => t.length >= 2);
        const mentioned = recent && terms.some(t => recent.includes(t));
        if (mentioned || e.constant) {
            out.push({ entry: e, book, mentioned: !!mentioned });
        }
    }
    out.sort((a, b) => Number(b.mentioned) - Number(a.mentioned) || String(a.entry.comment || '').localeCompare(String(b.entry.comment || '')));
    return out.slice(0, 10);
}

export function createSceneDrawer({
    sheetEl,
    bodyEl,
    store,
    painter,
    onJumpPassage,
    onOpenCard,
    onOpenMemory,
    onToggleBookmark,
    onToggleOpen = null,
}) {
    let lastHtml = '';

    function render() {
        const isOpen = !!store.state.ui.sceneOpen;
        sheetEl.hidden = !isOpen;
        onToggleOpen?.(isOpen);
        if (!isOpen) {
            lastHtml = '';
            return;
        }

        const { session } = store.state;
        const hasOpen = !!(session.avatar && session.file);
        if (!hasOpen) {
            const emptyHtml = '<div class="dep-muted dep-center-pad">Open a story to view the current scene and chapters.</div>';
            if (emptyHtml === lastHtml) return;
            lastHtml = emptyHtml;
            bodyEl.innerHTML = emptyHtml;
            return;
        }

        const meta = store.getMeta();
        const messages = store.getMessages();
        const entries = typeof store.getAllBookEntries === 'function'
            ? store.getAllBookEntries()
            : Object.values(session.bookData?.entries || {}).map(entry => ({ book: '', entry }));
        const memories = Array.isArray(meta.memories) ? meta.memories : [];
        const bookmarks = Array.isArray(meta.bookmarks)
            ? meta.bookmarks.filter(b => Number.isInteger(b?.index) && b.index >= 0 && b.index < messages.length).sort((a, b) => a.index - b.index)
            : [];
        const facts = currentFacts(meta).filter(f => f?.value);
        const recap = storyRecap(meta);
        const present = findPresentCharacters(messages, entries);

        const factsHtml = facts.length
            ? `<div class="dep-scene-facts">${facts.slice(0, 10).map(f => `
                <div class="dep-scene-fact">
                    <span class="dep-scene-fact-key">${escapeHtml(f.subject || 'World')} &middot; ${escapeHtml(f.field || 'fact')}${f.topic ? ` (${escapeHtml(f.topic)})` : ''}</span>
                    <span class="dep-scene-fact-val">${escapeHtml(f.value || '')}</span>
                </div>`).join('')}</div>`
            : '<div class="dep-muted">No world state facts recorded yet.</div>';

        const castHtml = present.length
            ? `<div class="dep-stack-sm">${present.map(({ entry, book, mentioned }) => {
                const port = painter?.getCardPortrait(entry);
                const blurb = snippetFor(entry.content || entry.depart_looks || '', 95);
                return `
                <div class="dep-scene-row" data-scene-card="${escapeHtml(String(entry.uid))}" data-scene-book="${escapeHtml(book || '')}">
                    ${port?.url
                        ? `<img class="dep-portrait-mini" src="${escapeHtml(normalizeImageUrl(port.url))}" alt="" loading="lazy" />`
                        : '<div class="dep-portrait-mini dep-portrait-fallback" aria-hidden="true"></div>'}
                    <div class="dep-scene-row-text">
                        <div class="dep-card-row">
                            <strong>${escapeHtml(entry.comment)}</strong>
                            <span class="dep-chip dep-chip-xs">${mentioned ? 'In scene' : 'Always'}</span>
                        </div>
                        ${blurb ? `<div class="dep-muted dep-text-xs">${escapeHtml(blurb)}</div>` : ''}
                    </div>
                </div>`;
            }).join('')}</div>`
            : '<div class="dep-muted">No character cards matched in recent passages yet.</div>';

        const bookmarksHtml = bookmarks.length
            ? `<div class="dep-stack-sm">${bookmarks.map(b => {
                const msg = messages[b.index];
                const preview = b.label || snippetFor(msg?.mes || '', 120) || '(Empty passage)';
                return `
                <div class="dep-scene-jump-row">
                    <button type="button" class="dep-scene-jump-btn" data-jump-idx="${b.index}">
                        <span class="dep-scene-jump-meta">* Passage ${b.index + 1}</span>
                        <span class="dep-scene-jump-preview">${escapeHtml(preview)}</span>
                    </button>
                    <button type="button" class="dep-icon-mini" data-rm-bookmark="${b.index}" title="Remove bookmark" aria-label="Remove bookmark">&times;</button>
                </div>`;
            }).join('')}</div>`
            : '<div class="dep-muted">Tap any passage in the story and choose <strong>Bookmark</strong> to pin favorite moments here.</div>';

        const chaptersHtml = memories.length
            ? `<div class="dep-stack-sm">${memories.map((m, i) => {
                const from = Number.isInteger(m.from) ? m.from : 0;
                const to = Number.isInteger(m.to) ? m.to : from;
                const summary = firstSentence(m.text || '(Empty summary)', 155);
                const heading = m.title
                    ? `Chapter ${i + 1}: ${escapeHtml(m.title)} &middot; Passages ${from + 1}–${to + 1}`
                    : `Chapter ${i + 1} &middot; Passages ${from + 1}–${to + 1}`;
                return `
                <button type="button" class="dep-scene-jump-btn" data-jump-idx="${from}">
                    <span class="dep-scene-jump-meta">${heading}</span>
                    <span class="dep-scene-jump-preview">${escapeHtml(summary)}</span>
                </button>`;
            }).join('')}</div>`
            : '<div class="dep-muted">Chapters appear automatically as memories archive across longer stories.</div>';

        const nextHtml = `
            ${recap ? `
            <div class="dep-card dep-card-active">
                <div class="dep-card-row">
                    <strong>Catch-Up Recap</strong>
                    <span id="scenePassageCount" class="dep-mono dep-muted"></span>
                </div>
                <div style="font-size:13.5px; line-height:1.45;">${escapeHtml(recap)}</div>
            </div>` : ''}

            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>Now in Scene</strong>
                    <button id="btnSceneEditFacts" type="button" class="dep-chip">Edit facts</button>
                </div>
                ${factsHtml}
            </div>

            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>Cast Nearby (${present.length})</strong>
                    <button id="btnSceneAllCards" type="button" class="dep-chip">All cards</button>
                </div>
                ${castHtml}
            </div>

            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>Bookmarks (${bookmarks.length})</strong>
                    ${session.tryId ? '<span class="dep-chip dep-chip-try dep-chip-xs">Try</span>' : ''}
                </div>
                ${bookmarksHtml}
            </div>

            <div class="dep-card">
                <div class="dep-card-row">
                    <strong>Chapters (${memories.length})</strong>
                    <span class="dep-muted dep-text-xs">Tap to jump</span>
                </div>
                ${chaptersHtml}
            </div>`;
        if (nextHtml === lastHtml) {
            const countEl = bodyEl.querySelector?.('#scenePassageCount');
            if (countEl) countEl.textContent = `${messages.length} passages`;
            return;
        }
        lastHtml = nextHtml;
        bodyEl.innerHTML = nextHtml;
        const countEl = bodyEl.querySelector?.('#scenePassageCount');
        if (countEl) countEl.textContent = `${messages.length} passages`;

        bodyEl.querySelector('#btnSceneEditFacts')?.addEventListener('click', () => onOpenMemory?.());
        bodyEl.querySelector('#btnSceneAllCards')?.addEventListener('click', () => onOpenCard?.(null));
        bodyEl.querySelectorAll('[data-scene-card]').forEach(el => {
            el.addEventListener('click', () => onOpenCard?.(Number(el.dataset.sceneCard), el.dataset.sceneBook || ''));
        });
        bodyEl.querySelectorAll('[data-jump-idx]').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.jumpIdx);
                if (window.innerWidth < DESKTOP_DOCK_BP) close();
                onJumpPassage?.(idx);
            });
        });
        bodyEl.querySelectorAll('[data-rm-bookmark]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                onToggleBookmark?.(Number(btn.dataset.rmBookmark));
            });
        });
    }

    function open() {
        store.state.ui.sceneOpen = true;
        store.state.ui.toolsOpen = false;
        store.state.ui.libraryOpen = false;
        render();
    }

    function close() {
        store.state.ui.sceneOpen = false;
        render();
    }

    function clearSession() {
        lastHtml = '';
        store.state.ui.sceneOpen = false;
        if (sheetEl) sheetEl.hidden = true;
        onToggleOpen?.(false);
        bodyEl?.querySelectorAll?.('img').forEach(img => img.removeAttribute('src'));
        if (bodyEl) bodyEl.innerHTML = '';
    }

    return { open, close, clearSession, render };
}
