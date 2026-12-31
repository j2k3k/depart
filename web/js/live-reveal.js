/**
 * Append-only, paced live text reveal controller & static prose markdown formatter.
 *
 * Modes:
 *  - 'sentences' (default): reveals complete sentence chunks with a 550ms ease-out fade and smooth scroll glide.
 *  - 'words': elastic 120Hz rAF word stream.
 *  - 'instant': zero-animation live DOM updates.
 *
 * Both static formatting and live streaming share the same inline markdown grammar
 * (`**bold**`, `*em*`, single-newline `<br>`), rendering `<strong>` and `<em>`
 * incrementally during streaming so there is zero post-turn DOM swap or reflow flash.
 */
import { escapeHtml, findSentenceBreaks } from '../../shared/lib/text.js';

const CONTINUATION_RE = /^[.!?…"'”’*)\]_~\s]+$/;
const WORD_SENTENCE_END_RE = /[.!?…]["”’'*)\]_~]*\s*$/;
const SENTENCE_GAP_MS = 240;
const SENTENCE_GAP_DONE_MS = 130;
const SENTENCE_FADE_MS = 550;

const OPEN_BEFORE_RE = /^$|[\s([{"'“‘—–*\n-]/;
const CLOSE_AFTER_RE = /^$|[\s.,!?;:)\]}"'”’—–*\n-]/;
const IS_SPACE_RE = /[\s\n]/;

function createInlineState() {
    return {
        strong: false,
        em: false,
        strongHasText: false,
        emHasText: false,
        prevChar: '',
        pendingStars: '',
        strongNodes: [],
        emNodes: [],
    };
}

function hasClosingStrong(text, from) {
    for (let j = from; j < text.length - 1; j++) {
        if (text[j] === '\n') return false;
        if (text[j] === '*' && text[j + 1] === '*' && j > from && !IS_SPACE_RE.test(text[j - 1])) {
            return true;
        }
    }
    return false;
}

function hasClosingEm(text, from) {
    for (let j = from; j < text.length; j++) {
        if (text[j] === '\n') return false;
        if (text[j] === '*' && j > from && !IS_SPACE_RE.test(text[j - 1])) {
            const next = text[j + 1] || '';
            if (next === '*' && text[j + 2] === '*' && CLOSE_AFTER_RE.test(text[j + 3] || '')) return true;
            if (next !== '*' && CLOSE_AFTER_RE.test(next)) return true;
        }
    }
    return false;
}

/**
 * Single-pass O(n) inline markdown tokenizer shared by static formatting and live reveal.
 * Supports `**bold**`, `*em*`, nested `***both***`, and `\n` -> `<br>`.
 */
function tokenizeInlineSegment(text, state, { streaming = false } = {}) {
    const ops = [];
    let buf = '';
    const appendPlain = (str) => {
        buf += str;
        if (state.strong) state.strongHasText = true;
        if (state.em) state.emHasText = true;
    };
    const flushBuf = () => {
        if (!buf) return;
        ops.push({ type: 'text', text: buf, strong: state.strong, em: state.em });
        buf = '';
    };

    const src = (state.pendingStars || '') + String(text || '');
    state.pendingStars = '';
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '\n') {
            flushBuf();
            ops.push({ type: 'br' });
            state.prevChar = '\n';
            i++;
            continue;
        }

        if (ch === '*' && src[i + 1] === '*') {
            const third = src[i + 2] || '';
            // Combined closing *** when both strong and em are active
            if (state.strong && state.em && state.strongHasText && state.emHasText
                && third === '*' && !IS_SPACE_RE.test(state.prevChar || ' ') && CLOSE_AFTER_RE.test(src[i + 3] || '')) {
                flushBuf();
                ops.push({ type: 'close-em' }, { type: 'close-strong' });
                state.em = false;
                state.strong = false;
                state.emHasText = false;
                state.strongHasText = false;
                state.prevChar = '*';
                i += 3;
                continue;
            }
            if (state.strong && state.strongHasText && !IS_SPACE_RE.test(state.prevChar || ' ')) {
                flushBuf();
                ops.push({ type: 'close-strong' });
                state.strong = false;
                state.strongHasText = false;
                state.prevChar = '*';
                i += 2;
                continue;
            }
            if (!state.strong) {
                const afterStars = third === '*' ? (src[i + 3] || '') : third;
                if (afterStars && !IS_SPACE_RE.test(afterStars) && (streaming || hasClosingStrong(src, i + 2))) {
                    flushBuf();
                    ops.push({ type: 'open-strong' });
                    state.strong = true;
                    state.strongHasText = false;
                    state.prevChar = '*';
                    i += 2;
                    continue;
                }
                // Buffer trailing bare '**' across incremental chunks; flushed literally on paragraph finalize
                if (streaming && !third) {
                    state.pendingStars = '**';
                    break;
                }
            }
            appendPlain('**');
            state.prevChar = '*';
            i += 2;
            continue;
        }

        if (ch === '*') {
            const next = src[i + 1] || '';
            if (state.em && state.emHasText && !IS_SPACE_RE.test(state.prevChar || ' ') && CLOSE_AFTER_RE.test(next)) {
                flushBuf();
                ops.push({ type: 'close-em' });
                state.em = false;
                state.emHasText = false;
                state.prevChar = '*';
                i++;
                continue;
            }
            if (!state.em && OPEN_BEFORE_RE.test(state.prevChar)) {
                if (next && next !== '*' && !IS_SPACE_RE.test(next) && (streaming || hasClosingEm(src, i + 1))) {
                    flushBuf();
                    ops.push({ type: 'open-em' });
                    state.em = true;
                    state.emHasText = false;
                    state.prevChar = '*';
                    i++;
                    continue;
                }
                if (streaming && !next) {
                    state.pendingStars = '*';
                    break;
                }
            }
            appendPlain('*');
            state.prevChar = '*';
            i++;
            continue;
        }

        appendPlain(ch);
        state.prevChar = ch;
        i++;
    }
    flushBuf();
    return ops;
}

function renderStaticInlineHtml(text) {
    const state = createInlineState();
    const ops = tokenizeInlineSegment(text, state, { streaming: false });
    let out = '';
    for (const op of ops) {
        if (op.type === 'br') {
            out += '<br>';
        } else if (op.type === 'text') {
            let chunk = escapeHtml(op.text);
            if (op.em) chunk = `<em>${chunk}</em>`;
            if (op.strong) chunk = `<strong>${chunk}</strong>`;
            out += chunk;
        }
    }
    return out;
}

export function formatStaticProseHtml(text) {
    const clean = String(text || '').trim();
    if (!clean) return '';
    return clean
        .split(/\n{2,}/)
        .filter(p => p.trim())
        .map(p => `<p>${renderStaticInlineHtml(p.trim())}</p>`)
        .join('');
}

function unwrapStyledNodes(nodes, marker) {
    if (!nodes.length) return;
    let prepended = false;
    for (const el of nodes) {
        const parent = el?.parentNode;
        if (!parent) continue;
        if (!prepended) {
            parent.insertBefore(document.createTextNode(marker), el);
            prepended = true;
        }
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
    }
    nodes.length = 0;
}

function appendInlineDom(targetEl, text, mdState, { streaming = true } = {}) {
    const ops = tokenizeInlineSegment(text, mdState, { streaming });
    for (const op of ops) {
        if (op.type === 'close-strong') {
            mdState.strongNodes.length = 0;
        } else if (op.type === 'close-em') {
            mdState.emNodes.length = 0;
        } else if (op.type === 'br') {
            targetEl.appendChild(document.createElement('br'));
        } else if (op.type === 'text') {
            let node = document.createTextNode(op.text);
            if (op.em) {
                const em = document.createElement('em');
                em.appendChild(node);
                if (streaming) mdState.emNodes.push(em);
                node = em;
            }
            if (op.strong) {
                const strong = document.createElement('strong');
                strong.appendChild(node);
                if (streaming) mdState.strongNodes.push(strong);
                node = strong;
            }
            targetEl.appendChild(node);
        }
    }
}

function finalizeInlineDom(mdState, targetEl = null) {
    if (!mdState) return;
    if (mdState.pendingStars) {
        const last = targetEl?.lastChild;
        const host = last?.nodeType === 1
            && (last.classList?.contains?.('dep-sentence-in') || last.classList?.contains?.('dep-word-in'))
            ? last
            : targetEl;
        host?.appendChild?.(document.createTextNode(mdState.pendingStars));
        mdState.prevChar = '*';
        mdState.pendingStars = '';
    }
    if (mdState.em) {
        unwrapStyledNodes(mdState.emNodes, '*');
        mdState.em = false;
        mdState.emHasText = false;
    } else {
        mdState.emNodes.length = 0;
    }
    if (mdState.strong) {
        unwrapStyledNodes(mdState.strongNodes, '**');
        mdState.strong = false;
        mdState.strongHasText = false;
    } else {
        mdState.strongNodes.length = 0;
    }
}

export function createLiveReveal({ container, scrollEl = null, mode = 'sentences', initialText = '', onProgress = null } = {}) {
    const effectiveMode = mode === 'words' || mode === 'smooth'
        ? 'words'
        : (mode === 'instant' ? 'instant' : 'sentences');
    let paragraphs = [];
    let queue = [];
    let queuedChars = 0;
    let rafId = 0;
    let waitTimer = 0;
    let fallbackTimer = 0;
    let lastFrameAt = 0;
    let lastTickAt = 0;
    let charBudget = 0;
    let currentRate = 48;
    let pauseUntil = 0;
    let sentenceNextAt = 0;
    let lastShownAt = 0;
    let paused = false;
    let finished = false;
    let finishWaiters = [];
    let settleTimer = null;
    let destroyed = false;
    const gapFromBottom = () => (scrollEl ? Math.max(0, scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) : 0);
    let following = !scrollEl || gapFromBottom() < 60;
    let touching = false;
    let userScrolledAt = 0;
    let lastScrollTop = scrollEl ? scrollEl.scrollTop : 0;
    let autoScrollTop = -1;
    let autoScrollAt = 0;

    function writeAutoScroll(nextTop) {
        if (!scrollEl) return;
        scrollEl.scrollTop = nextTop;
        autoScrollTop = scrollEl.scrollTop;
        autoScrollAt = performance.now();
        lastScrollTop = scrollEl.scrollTop;
    }

    const onTouchStart = () => {
        touching = true;
        if (scrollEl) lastScrollTop = scrollEl.scrollTop;
    };
    const onTouchEnd = () => { touching = false; };
    const onScroll = () => {
        if (!scrollEl) return;
        const top = scrollEl.scrollTop;
        // Ignore the browser scroll event caused by our own glideScroll / flushNow write.
        if (autoScrollTop >= 0 && Math.abs(top - autoScrollTop) <= 2 && (performance.now() - autoScrollAt) < 400) {
            lastScrollTop = top;
            return;
        }
        autoScrollTop = -1;
        userScrolledAt = Date.now();
        const movedUp = top < lastScrollTop - 2;
        const movedDown = top > lastScrollTop + 2;
        lastScrollTop = top;
        const gap = gapFromBottom();
        if (movedUp && gap > 4) {
            // Any upward scroll (finger drag, iOS momentum, wheel, scrollbar, PageUp) immediately detaches.
            following = false;
        } else if (gap > 60) {
            following = false;
        } else if (movedDown && gap <= 24) {
            // Re-attach only when the user scrolls all the way back to the bottom.
            following = true;
        }
    };
    const onWheel = (e) => {
        if (!scrollEl) return;
        userScrolledAt = Date.now();
        if (e && e.deltaY < 0 && gapFromBottom() > 4) following = false;
        else if (gapFromBottom() > 60) following = false;
    };
    scrollEl?.addEventListener('touchstart', onTouchStart, { passive: true });
    scrollEl?.addEventListener('touchend', onTouchEnd, { passive: true });
    scrollEl?.addEventListener('touchcancel', onTouchEnd, { passive: true });
    scrollEl?.addEventListener('wheel', onWheel, { passive: true });
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });

    function ensureDots() {
        if (!container || paragraphs.length) return;
        if (!container.querySelector('.dep-dots')) {
            container.innerHTML = '<div class="dep-dots" aria-label="Writing"><span></span><span></span><span></span></div>';
        }
    }

    function clearDots() {
        container?.querySelector('.dep-dots')?.remove();
    }

    function ensurePara(paraIdx) {
        while (paragraphs.length <= paraIdx) {
            clearDots();
            const p = document.createElement('p');
            container.appendChild(p);
            paragraphs.push({
                el: p,
                committedLen: 0,
                complete: false,
                lastInstantRaw: '',
                instantComplete: false,
                md: createInlineState(),
            });
        }
        return paragraphs[paraIdx];
    }

    function hasQueuedForPara(paraIdx) {
        return queue.some(q => q.paraIdx === paraIdx);
    }

    function appendSegment(paraIdx, text, kind) {
        if (!text || !container) return;
        const slot = ensurePara(paraIdx);
        if (kind === 'static') {
            appendInlineDom(slot.el, text, slot.md, { streaming: true });
        } else {
            const span = document.createElement('span');
            span.className = kind === 'sentence' ? 'dep-sentence-in' : 'dep-word-in';
            appendInlineDom(span, text, slot.md, { streaming: true });
            slot.el.appendChild(span);
        }
        if (slot.complete && !hasQueuedForPara(paraIdx)) {
            finalizeInlineDom(slot.md, slot.el);
        }
        lastShownAt = performance.now();
    }

    function renderInstantPara(slot, text, paraComplete) {
        if (slot.lastInstantRaw === text && (!paraComplete || slot.instantComplete)) return;
        slot.el.textContent = '';
        const md = createInlineState();
        appendInlineDom(slot.el, text, md, { streaming: !paraComplete });
        if (paraComplete) finalizeInlineDom(md, slot.el);
        slot.lastInstantRaw = text;
        slot.instantComplete = paraComplete;
        slot.committedLen = text.length;
    }

    function resolveWaiters(waitFade = false) {
        if (!finished || queue.length) return;
        if (!finishWaiters.length) return;
        if (waitFade && effectiveMode !== 'instant') {
            const fadeMs = effectiveMode === 'sentences' ? SENTENCE_FADE_MS : 260;
            const elapsed = lastShownAt ? (performance.now() - lastShownAt) : fadeMs;
            const remaining = Math.max(0, Math.round(fadeMs - elapsed));
            if (remaining > 16) {
                if (!settleTimer) {
                    settleTimer = setTimeout(() => {
                        settleTimer = null;
                        const list = finishWaiters.splice(0);
                        for (const fn of list) fn();
                    }, remaining);
                }
                return;
            }
        }
        const list = finishWaiters.splice(0);
        for (const fn of list) fn();
    }

    function glideScroll(dt) {
        if (!scrollEl || !following || touching || Date.now() - userScrolledAt < 220) return false;
        const target = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        const gap = target - scrollEl.scrollTop;
        if (gap <= 1) {
            if (gap > 0) writeAutoScroll(target);
            return false;
        }
        const move = Math.max(0.75, gap * (1 - Math.pow(0.002, dt)));
        writeAutoScroll(Math.min(target, scrollEl.scrollTop + move));
        return true;
    }

    let finishFlushTimer = 0;

    function clearTimers({ keepFinishFlush = false } = {}) {
        if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
        }
        if (waitTimer) {
            clearTimeout(waitTimer);
            waitTimer = 0;
        }
        if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = 0;
        }
        if (!keepFinishFlush && finishFlushTimer) {
            clearTimeout(finishFlushTimer);
            finishFlushTimer = 0;
        }
    }

    function armFallback() {
        if (destroyed || fallbackTimer || !rafId) return;
        fallbackTimer = setTimeout(() => {
            fallbackTimer = 0;
            if (destroyed || !rafId) return;
            const now = performance.now();
            if (now - lastTickAt >= 75) {
                cancelAnimationFrame(rafId);
                rafId = 0;
                tick(now);
            } else {
                armFallback();
            }
        }, 100);
    }

    function tick(now) {
        rafId = 0;
        lastTickAt = now;
        if (destroyed) return;
        if (paused) {
            lastFrameAt = 0;
            return;
        }
        const dt = lastFrameAt ? Math.min(0.05, Math.max(0.001, (now - lastFrameAt) / 1000)) : 0.016;
        lastFrameAt = now;

        let didAppend = false;
        if (effectiveMode === 'sentences') {
            if (queue.length && now >= sentenceNextAt) {
                const item = queue.shift();
                queuedChars = Math.max(0, queuedChars - item.text.length);
                appendSegment(item.paraIdx, item.text, 'sentence');
                didAppend = true;
                sentenceNextAt = now + (finished ? SENTENCE_GAP_DONE_MS : SENTENCE_GAP_MS);
            }
        } else if (effectiveMode === 'words') {
            if (queue.length && now >= pauseUntil) {
                const lag = finished ? 0.20 : 0.28;
                const floor = finished ? 72 : 34;
                const targetRate = Math.max(floor, Math.min(260, queuedChars / lag));
                currentRate += (targetRate - currentRate) * (1 - Math.exp(-9 * dt));
                charBudget = Math.min(charBudget + currentRate * dt, 48);

                let emitted = 0;
                while (queue.length && emitted < 3) {
                    const next = queue[0];
                    const cost = Math.max(2, next.text.length);
                    if (emitted > 0 && charBudget < cost) break;
                    if (emitted === 0 && charBudget < Math.min(cost, 4)) break;
                    queue.shift();
                    queuedChars = Math.max(0, queuedChars - next.text.length);
                    charBudget = Math.max(0, charBudget - cost);
                    appendSegment(next.paraIdx, next.text, 'word');
                    emitted++;
                    if (next.pauseMs > 0 && !finished && queuedChars < 180) {
                        pauseUntil = now + next.pauseMs;
                        break;
                    }
                }
                if (emitted > 0) didAppend = true;
            }
        }
        if (didAppend) onProgress?.();

        const stillGliding = glideScroll(dt);
        if (stillGliding) {
            scheduleFrame();
        } else if (queue.length) {
            const wakeAt = effectiveMode === 'sentences' ? sentenceNextAt : pauseUntil;
            const waitMs = wakeAt - now;
            if (waitMs > 16) {
                lastFrameAt = 0;
                if (!waitTimer) {
                    waitTimer = setTimeout(() => {
                        waitTimer = 0;
                        if (!destroyed && !paused && queue.length) scheduleFrame();
                    }, Math.round(waitMs));
                }
            } else {
                scheduleFrame();
            }
        } else {
            lastFrameAt = 0;
            clearTimers();
            resolveWaiters(true);
        }
    }

    function scheduleFrame() {
        if (destroyed || paused || rafId) return;
        if (waitTimer) {
            clearTimeout(waitTimer);
            waitTimer = 0;
        }
        if (typeof globalThis.requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(tick);
            armFallback();
        } else {
            flushNow();
        }
    }

    function setPaused(on) {
        paused = !!on;
        if (paused) {
            clearTimers({ keepFinishFlush: true });
            lastFrameAt = 0;
        } else if (queue.length) {
            scheduleFrame();
        }
    }

    function flushNow() {
        if (destroyed) return;
        paused = false;
        clearTimers();
        if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
        }
        let didAppend = false;
        while (queue.length) {
            const item = queue.shift();
            queuedChars = Math.max(0, queuedChars - item.text.length);
            appendSegment(item.paraIdx, item.text, 'static');
            didAppend = true;
        }
        for (const slot of paragraphs) {
            if (finished || slot.complete) finalizeInlineDom(slot.md, slot.el);
        }
        if (didAppend) onProgress?.();
        if (scrollEl && following) {
            writeAutoScroll(Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight));
        }
        resolveWaiters(false);
    }

    function follow() {
        following = true;
        userScrolledAt = 0;
        autoScrollTop = -1;
        if (scrollEl) lastScrollTop = scrollEl.scrollTop;
    }

    if (initialText && container) {
        const initParas = String(initialText).split(/\n{2,}/);
        initParas.forEach((pText, idx) => {
            const trimmed = pText.trimEnd();
            if (!trimmed && idx === initParas.length - 1) return;
            const slot = ensurePara(idx);
            if (effectiveMode === 'instant') {
                renderInstantPara(slot, trimmed, idx < initParas.length - 1);
            } else {
                appendInlineDom(slot.el, trimmed, slot.md, { streaming: false });
                finalizeInlineDom(slot.md, slot.el);
                slot.committedLen = trimmed.length;
                slot.complete = idx < initParas.length - 1;
            }
        });
    } else {
        ensureDots();
    }

    function enqueue(paraIdx, text, kind, pauseMs = 0) {
        if (!text) return;
        queue.push({ paraIdx, text, kind, pauseMs });
        queuedChars += text.length;
    }

    function update(rawText, isFinal = false) {
        if (destroyed || !container) return;
        const clean = String(rawText || '').replace(/^\s+/, '');
        if (!clean) {
            if (!paragraphs.length) ensureDots();
            if (isFinal) {
                finished = true;
                resolveWaiters(false);
            }
            return;
        }

        const rawParas = clean.split(/\n{2,}/);
        if (effectiveMode === 'instant') {
            rawParas.forEach((paraText, idx) => {
                const text = paraText.trim();
                if (!text) return;
                const slot = ensurePara(idx);
                const paraComplete = isFinal || idx < rawParas.length - 1;
                renderInstantPara(slot, text, paraComplete);
            });
            onProgress?.();
            scheduleFrame();
            if (isFinal) {
                finished = true;
                resolveWaiters(false);
            }
            return;
        }

        rawParas.forEach((paraRaw, idx) => {
            const paraText = paraRaw.replace(/^\s+/, '');
            if (!paraText) return;
            const slot = ensurePara(idx);
            const isLastPara = idx === rawParas.length - 1;
            const paraComplete = isFinal || !isLastPara;
            if (paraComplete) slot.complete = true;

            if (slot.committedLen >= paraText.length) {
                if (paraComplete && !hasQueuedForPara(idx)) finalizeInlineDom(slot.md, slot.el);
                return;
            }
            const remainder = paraText.slice(slot.committedLen);

            if (effectiveMode === 'words') {
                const cut = paraComplete ? remainder.length : (remainder.lastIndexOf(' ') + 1);
                if (cut <= 0) return;
                const slice = remainder.slice(0, cut);
                const tokens = slice.match(/\S+\s*|\s+/g) || [];
                tokens.forEach((tok, ti) => {
                    const isEndOfPara = paraComplete && ti === tokens.length - 1 && !isLastPara;
                    const pauseMs = isEndOfPara ? 110 : (WORD_SENTENCE_END_RE.test(tok) ? 65 : 0);
                    enqueue(idx, tok, 'word', pauseMs);
                });
                slot.committedLen += cut;
                return;
            }

            let cursor = 0;
            const prefix = paraText.slice(0, slot.committedLen);
            for (const rawEnd of findSentenceBreaks(remainder, { prefix, complete: paraComplete })) {
                let end = rawEnd;
                while (end < remainder.length && remainder[end] === ' ') end++;
                if (end <= cursor) continue;
                const piece = remainder.slice(cursor, end);
                if (CONTINUATION_RE.test(piece)) {
                    const tail = queue.at(-1);
                    if (tail && tail.paraIdx === idx) {
                        tail.text += piece;
                        queuedChars += piece.length;
                    } else if (slot.el.lastElementChild?.classList.contains('dep-sentence-in')) {
                        appendInlineDom(slot.el.lastElementChild, piece, slot.md, { streaming: true });
                    } else {
                        enqueue(idx, piece, 'sentence', 0);
                    }
                } else {
                    enqueue(idx, piece, 'sentence', 0);
                }
                cursor = end;
            }
            if (paraComplete && cursor < remainder.length) {
                const tailPiece = remainder.slice(cursor);
                if (CONTINUATION_RE.test(tailPiece) && slot.el.lastElementChild?.classList.contains('dep-sentence-in') && !hasQueuedForPara(idx)) {
                    appendInlineDom(slot.el.lastElementChild, tailPiece, slot.md, { streaming: true });
                } else {
                    enqueue(idx, tailPiece, 'sentence', 0);
                }
                cursor = remainder.length;
            }
            slot.committedLen += cursor;
            if (paraComplete && !hasQueuedForPara(idx)) finalizeInlineDom(slot.md, slot.el);
        });

        if (isFinal) finished = true;
        if (queue.length) {
            if (!lastFrameAt && !paused && queue.length) {
                const first = queue.shift();
                queuedChars = Math.max(0, queuedChars - first.text.length);
                appendSegment(first.paraIdx, first.text, first.kind);
                lastFrameAt = performance.now();
                if (effectiveMode === 'sentences') sentenceNextAt = lastFrameAt + (finished ? SENTENCE_GAP_DONE_MS : SENTENCE_GAP_MS);
                else if (first.pauseMs) pauseUntil = lastFrameAt + first.pauseMs;
            }
            scheduleFrame();
        } else if (isFinal) {
            resolveWaiters(true);
        }
    }

    function finish(finalText) {
        update(finalText, true);
        if (!queue.length) {
            return new Promise((resolve) => {
                finishWaiters.push(resolve);
                resolveWaiters(true);
            });
        }
        return new Promise((resolve) => {
            finishWaiters.push(resolve);
            if (finishFlushTimer) clearTimeout(finishFlushTimer);
            finishFlushTimer = setTimeout(() => {
                finishFlushTimer = 0;
                flushNow();
            }, 2800);
        });
    }

    function destroy() {
        destroyed = true;
        scrollEl?.removeEventListener('touchstart', onTouchStart);
        scrollEl?.removeEventListener('touchend', onTouchEnd);
        scrollEl?.removeEventListener('touchcancel', onTouchEnd);
        scrollEl?.removeEventListener('wheel', onWheel);
        scrollEl?.removeEventListener('scroll', onScroll);
        clearTimers();
        if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
        }
        queue = [];
        queuedChars = 0;
        const list = finishWaiters.splice(0);
        for (const fn of list) fn();
    }

    return { update, finish, flushNow, setPaused, follow, isFollowing: () => following, destroy };
}
