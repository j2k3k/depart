/**
 * Standalone Full User Guide controller for `/guide`.
 *
 * - Kept completely independent of `/js/help.js` so `/help` never loads guide assets
 *   and `/guide` never loads the setup wizard.
 * - Syncs Depart's active theme, version badge, and Gate account/lock state.
 * - Provides instant multi-term search, category filtering, table-aware row filtering,
 *   XSS-safe longest-first `<mark>` highlighting, scroll-spy TOC, copy buttons,
 *   and accessible focus-trapped screenshot zoom.
 */
import { RECONNECT_URL, readSavedAccount, watchAccountSwitch } from '../../shared/lib/account-session.js';
import { applyDocumentTheme, colorSchemeQuery, readSavedThemePref } from './theme.js';

export function tokenizeQuery(raw) {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}

export function matchesTerms(haystack, terms) {
    if (!terms.length) return true;
    const text = String(haystack || '').toLowerCase();
    return terms.every(t => text.includes(t));
}

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clearHighlights(root) {
    if (!root) return;
    const marks = root.querySelectorAll('mark.dep-guide-hl');
    const parents = new Set();
    for (const m of marks) {
        const parent = m.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(m.textContent || ''), m);
        parents.add(parent);
    }
    for (const p of parents) p.normalize();
}

const SKIP_HIGHLIGHT_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'BUTTON', 'SVG', 'MARK', 'FIGCAPTION']);

function highlightTerms(root, terms) {
    if (!root || !terms.length) return;
    const safeTerms = [...new Set(terms.filter(t => t.length >= 2))]
        .sort((a, b) => b.length - a.length)
        .slice(0, 8);
    if (!safeTerms.length) return;
    const re = new RegExp(`(${safeTerms.map(escapeRegExp).join('|')})`, 'gi');
    const NF = globalThis.NodeFilter || { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
    const walker = document.createTreeWalker(root, NF.SHOW_TEXT, {
        acceptNode(node) {
            if (!node.nodeValue || !node.nodeValue.trim()) return NF.FILTER_REJECT;
            let el = node.parentElement;
            while (el && el !== root) {
                if (SKIP_HIGHLIGHT_TAGS.has(el.tagName) || el.hidden) return NF.FILTER_REJECT;
                el = el.parentElement;
            }
            return re.test(node.nodeValue) ? NF.FILTER_ACCEPT : NF.FILTER_REJECT;
        },
    });
    const nodes = [];
    let cur;
    while ((cur = walker.nextNode())) {
        re.lastIndex = 0;
        nodes.push(cur);
    }
    for (const textNode of nodes) {
        const src = textNode.nodeValue || '';
        re.lastIndex = 0;
        const frag = document.createDocumentFragment();
        let last = 0;
        let m;
        while ((m = re.exec(src)) !== null) {
            if (m.index > last) frag.appendChild(document.createTextNode(src.slice(last, m.index)));
            const mark = document.createElement('mark');
            mark.className = 'dep-guide-hl';
            mark.textContent = m[0];
            frag.appendChild(mark);
            last = m.index + m[0].length;
            if (m[0].length === 0) break;
        }
        if (last < src.length) frag.appendChild(document.createTextNode(src.slice(last)));
        textNode.parentNode?.replaceChild(frag, textNode);
    }
}

async function copyText(text, btn) {
    const clean = String(text || '').trim();
    if (!clean) return;
    let ok = false;
    try {
        await navigator.clipboard.writeText(clean);
        ok = true;
    } catch {
        try {
            const ta = document.createElement('textarea');
            ta.value = clean;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand?.('copy') ?? false;
            ta.remove();
        } catch { ok = false; }
    }
    if (ok && btn) {
        const prev = (btn.dataset.copyLabel ||= btn.textContent);
        clearTimeout(btn._copyTimer);
        btn.textContent = 'Copied';
        btn._copyTimer = setTimeout(() => { if (btn.isConnected) btn.textContent = prev; }, 1600);
    }
}

function initCopyButtons(root) {
    root.querySelectorAll('pre').forEach((pre) => {
        if (pre.parentElement?.classList.contains('dep-code-wrap')) return;
        const wrap = document.createElement('div');
        wrap.className = 'dep-code-wrap';
        pre.parentNode.insertBefore(wrap, pre);
        wrap.appendChild(pre);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dep-chip dep-code-copy';
        btn.textContent = 'Copy';
        btn.setAttribute('aria-label', 'Copy command snippet');
        btn.addEventListener('click', () => { void copyText(pre.textContent || '', btn); });
        wrap.appendChild(btn);
    });
}

function initLightbox() {
    const lb = document.getElementById('guideLightbox');
    const lbImg = document.getElementById('guideLbImg');
    const lbCap = document.getElementById('guideLbCap');
    const lbClose = document.getElementById('guideLbClose');
    const lbStage = document.getElementById('guideLbStage');
    const shell = document.querySelector('.dep-docs-shell');
    if (!lb || !lbImg) return { isOpen: () => false, close: () => {} };

    let lastTrigger = null;

    function open(img, trigger) {
        lastTrigger = trigger || null;
        lbImg.src = img.currentSrc || img.src;
        lbImg.alt = img.alt || '';
        const cap = img.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || img.alt || '';
        if (lbCap) lbCap.textContent = cap;
        if (shell) shell.inert = true;
        lb.hidden = false;
        document.body.style.overflow = 'hidden';
        lbClose?.focus();
    }

    function close() {
        if (lb.hidden) return;
        lb.hidden = true;
        lbImg.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        if (shell) shell.inert = false;
        document.body.style.overflow = '';
        lastTrigger?.focus?.();
        lastTrigger = null;
    }

    document.querySelectorAll('.dep-guide-figure-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const img = btn.querySelector('img');
            if (img) open(img, btn);
        });
    });

    lbClose?.addEventListener('click', close);
    lbStage?.addEventListener('click', (e) => {
        if (e.target === lbStage || e.target === lbImg) close();
    });
    lb.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
            e.preventDefault();
            lbClose?.focus();
        }
    });

    return { isOpen: () => !lb.hidden, close };
}

function syncGateAndVersion() {
    let expectedHandle = readSavedAccount()?.handle || '';
    const onAccountChanged = () => globalThis.location?.replace?.(RECONNECT_URL);

    watchAccountSwitch({
        getExpectedHandle: () => expectedHandle,
        onChanged: onAccountChanged,
    });

    const probeSession = () => fetch('/api/ping', { cache: 'no-store', credentials: 'same-origin' })
        .then((r) => {
            if (r.status === 401 || r.status === 403) {
                onAccountChanged();
                return null;
            }
            return r.ok ? r.json() : null;
        })
        .then((data) => {
            if (!data) return;
            const liveHandle = String(data.account?.handle || '').trim();
            if (expectedHandle && liveHandle && liveHandle !== expectedHandle) {
                onAccountChanged();
                return;
            }
            if (liveHandle) expectedHandle = liveHandle;
            const ver = typeof data?.version === 'string' && data.version.trim() ? `v${data.version.trim()}` : '';
            if (!ver) return;
            const badge = document.getElementById('guideVersion');
            const foot = document.getElementById('aboutFooterVer');
            if (badge) badge.textContent = ver;
            if (foot) foot.textContent = ver;
        })
        .catch(() => {});

    void probeSession();
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) void probeSession();
    });
    window.addEventListener('pageshow', (e) => {
        if (e.persisted) void probeSession();
    });
}

function bootGuidePage() {
    const applyTheme = () => applyDocumentTheme(readSavedThemePref(), { setBackground: true });
    applyTheme();
    colorSchemeQuery?.addEventListener?.('change', applyTheme);
    syncGateAndVersion();

    const contentEl = document.getElementById('guideContent');
    const searchEl = document.getElementById('guideSearch');
    const clearBtn = document.getElementById('guideSearchClear');
    const hintEl = document.getElementById('guideSearchHint');
    const catsEl = document.getElementById('guideCategories');
    const countEl = document.getElementById('guideCount');
    const emptyEl = document.getElementById('guideEmpty');
    const resetEmptyBtn = document.getElementById('guideResetEmpty');
    if (!contentEl) return;

    const shellEl = document.querySelector('.dep-docs-shell');
    const toolbarEl = document.querySelector('.dep-guide-toolbar');
    const syncToolbarHeight = () => {
        if (!shellEl || !toolbarEl) return 0;
        const h = Math.ceil(toolbarEl.getBoundingClientRect().height);
        if (h > 0) shellEl.style.setProperty('--guide-toolbar-h', `${h}px`);
        return h;
    };
    if (shellEl && toolbarEl) {
        syncToolbarHeight();
        if (typeof globalThis.ResizeObserver === 'function') {
            new globalThis.ResizeObserver(syncToolbarHeight).observe(toolbarEl);
        }
        window.addEventListener('resize', syncToolbarHeight);
    }

    initCopyButtons(contentEl);
    const lightbox = initLightbox();

    const chapters = [...contentEl.querySelectorAll('.dep-guide-chapter')].map((el) => {
        const tables = [...el.querySelectorAll('.dep-guide-table-wrap')].map((wrap) => {
            const prev = wrap.previousElementSibling;
            const heading = prev?.tagName === 'H3' ? prev : null;
            const rows = [...wrap.querySelectorAll('tbody tr')].map((tr) => ({
                el: tr,
                text: tr.textContent || '',
            }));
            return { wrap, heading, rows };
        });
        const rows = tables.flatMap(t => t.rows);
        const fullText = `${el.dataset.keywords || ''} ${el.textContent || ''}`;
        const headingText = `${el.querySelector('h2')?.textContent || ''} ${el.dataset.keywords || ''}`;
        return {
            el,
            id: el.id,
            cat: el.dataset.cat || 'play',
            tables,
            rows,
            fullText,
            headingText,
            partiallyFiltered: false,
        };
    });

    const tocLinks = [...document.querySelectorAll('.dep-guide-toc-link')];
    const tocById = new Map(tocLinks.map(a => [a.getAttribute('href')?.replace(/^#/, '') || '', a]));
    let activeCat = 'all';

    function applyFilter() {
        clearHighlights(contentEl);
        const rawQuery = searchEl?.value || '';
        const terms = tokenizeQuery(rawQuery);
        const hasQuery = terms.length > 0;

        if (clearBtn) clearBtn.hidden = !hasQuery;
        if (hintEl) hintEl.hidden = hasQuery;

        let shownChapters = 0;
        let matchedRows = 0;

        for (const ch of chapters) {
            const catOk = activeCat === 'all' || ch.cat === activeCat;
            const queryOk = !hasQuery || matchesTerms(ch.fullText, terms);
            const visible = catOk && queryOk;
            ch.el.hidden = !visible;
            ch.partiallyFiltered = false;

            const tocLink = tocById.get(ch.id);
            if (tocLink) tocLink.classList.toggle('is-dim', !visible);

            if (!visible) continue;
            shownChapters++;

            if (hasQuery && ch.rows.length) {
                const headingHit = matchesTerms(ch.headingText, terms);
                let chapterRowHits = 0;
                for (const r of ch.rows) {
                    if (matchesTerms(r.text, terms)) chapterRowHits++;
                }
                if (chapterRowHits > 0) {
                    ch.partiallyFiltered = chapterRowHits < ch.rows.length;
                    for (const t of ch.tables) {
                        let tableHits = 0;
                        for (const r of t.rows) {
                            const hit = matchesTerms(r.text, terms);
                            r.el.hidden = !hit;
                            if (hit) tableHits++;
                        }
                        t.wrap.hidden = tableHits === 0;
                        if (t.heading) t.heading.hidden = tableHits === 0;
                    }
                    matchedRows += chapterRowHits;
                } else {
                    for (const t of ch.tables) {
                        t.wrap.hidden = false;
                        if (t.heading) t.heading.hidden = false;
                        for (const r of t.rows) r.el.hidden = false;
                    }
                    if (headingHit) matchedRows += ch.rows.length;
                }
            } else {
                for (const t of ch.tables) {
                    t.wrap.hidden = false;
                    if (t.heading) t.heading.hidden = false;
                    for (const r of t.rows) r.el.hidden = false;
                }
            }

            if (hasQuery) highlightTerms(ch.el, terms);
        }

        if (emptyEl) emptyEl.hidden = shownChapters > 0;
        if (countEl) {
            if (!hasQuery && activeCat === 'all') {
                countEl.textContent = `${chapters.length} chapters · every control documented`;
            } else if (shownChapters === 0) {
                countEl.textContent = 'No matching controls or topics';
            } else if (hasQuery && matchedRows > 0) {
                countEl.textContent = `${shownChapters} ${shownChapters === 1 ? 'chapter' : 'chapters'} · ${matchedRows} matching ${matchedRows === 1 ? 'control' : 'controls'}`;
            } else {
                countEl.textContent = `Showing ${shownChapters} of ${chapters.length} chapters`;
            }
        }
        syncToolbarHeight();
    }

    function resetFilters() {
        activeCat = 'all';
        if (searchEl) searchEl.value = '';
        catsEl?.querySelectorAll('[data-guide-cat]').forEach((b) => {
            const on = b.dataset.guideCat === 'all';
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
        });
        applyFilter();
    }

    let searchDebounce = 0;
    searchEl?.addEventListener('input', () => {
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(applyFilter, 60);
    });

    clearBtn?.addEventListener('click', () => {
        if (searchEl) {
            searchEl.value = '';
            searchEl.focus();
        }
        applyFilter();
    });

    resetEmptyBtn?.addEventListener('click', () => {
        resetFilters();
        searchEl?.focus();
    });

    catsEl?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-guide-cat]');
        if (!btn) return;
        activeCat = btn.dataset.guideCat || 'all';
        catsEl.querySelectorAll('[data-guide-cat]').forEach((b) => {
            const on = b === btn;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
        });
        applyFilter();
    });

    // Clicking a TOC or in-guide anchor link to a filtered-out or partially filtered chapter resets filters so the target displays
    const chaptersById = new Map(chapters.map(ch => [ch.id, ch]));
    document.querySelectorAll('.dep-guide-toc-link, .dep-guide-mobile-toc-list a, .dep-guide-content a[href^="#"]').forEach((a) => {
        a.addEventListener('click', () => {
            const id = a.getAttribute('href')?.replace(/^#/, '') || '';
            const targetEl = id ? document.getElementById(id) : null;
            const ch = chaptersById.get(id) || chaptersById.get(targetEl?.closest?.('.dep-guide-chapter')?.id || '');
            if ((ch && (ch.el.hidden || ch.partiallyFiltered)) || targetEl?.hidden) resetFilters();
            const mobToc = document.getElementById('guideMobileToc');
            if (mobToc?.open) mobToc.open = false;
        });
    });

    // Keyboard shortcuts: `/` or `Cmd/Ctrl+K` focuses search; `Escape` closes lightbox or clears search
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (lightbox.isOpen()) {
                e.preventDefault();
                lightbox.close();
                return;
            }
            if (searchEl && searchEl.value) {
                e.preventDefault();
                searchEl.value = '';
                applyFilter();
                return;
            }
            if (document.activeElement === searchEl) searchEl.blur();
            return;
        }
        if (lightbox.isOpen()) return;
        const tag = document.activeElement?.tagName;
        const typing = tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable;
        if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') || (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '/')) {
            if (searchEl) {
                e.preventDefault();
                searchEl.focus();
                searchEl.select();
            }
        }
    });

    // Scroll-spy active TOC highlight
    if (typeof IntersectionObserver === 'function' && tocLinks.length) {
        const setActiveToc = (id) => {
            for (const a of tocLinks) {
                a.classList.toggle('is-active', a.getAttribute('href') === `#${id}`);
            }
        };
        const observer = new IntersectionObserver((entries) => {
            const visible = entries
                .filter(en => en.isIntersecting && !en.target.hidden)
                .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
            if (visible.length) setActiveToc(visible[0].target.id);
        }, { rootMargin: '-120px 0px -65% 0px', threshold: 0 });
        for (const ch of chapters) observer.observe(ch.el);
    }

    // Hydrate `?q=` query param if deep-linked
    try {
        const q = new URLSearchParams(globalThis.location?.search || '').get('q');
        if (q && searchEl) searchEl.value = q;
    } catch { /* ignore */ }

    applyFilter();

    const alignHashTarget = () => {
        let hashId = '';
        try { hashId = decodeURIComponent(String(globalThis.location?.hash || '').replace(/^#/, '')); } catch { return; }
        if (!hashId) return;
        const targetEl = document.getElementById(hashId);
        if (!targetEl || targetEl.hidden) return;
        syncToolbarHeight();
        const toolbarBottom = toolbarEl ? Math.ceil(toolbarEl.getBoundingClientRect().bottom) : 0;
        const targetTop = targetEl.getBoundingClientRect().top;
        if (toolbarBottom > 0 && targetTop > -toolbarBottom && targetTop < toolbarBottom + 8) {
            targetEl.scrollIntoView({ block: 'start' });
        }
    };
    alignHashTarget();
    if (typeof globalThis.requestAnimationFrame === 'function') {
        globalThis.requestAnimationFrame(alignHashTarget);
    }
    window.addEventListener('load', alignHashTarget, { once: true });
    window.addEventListener('hashchange', () => {
        if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(alignHashTarget);
        else alignHashTarget();
    });
}

if (typeof document !== 'undefined' && document.getElementById('guideContent')) {
    bootGuidePage();
}
