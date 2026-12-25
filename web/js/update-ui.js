/**
 * In-App Update Modal & XSS-Safe Linear-Time Patch Notes Renderer.
 * Outbound GitHub checks run ONLY when the user opens this modal or clicks Re-check.
 */
import { escapeHtml } from '../../shared/lib/text.js';
import { isAppLocked } from './gate-ui.js';
import { html, setHtml } from './html.js';

const MAX_PATCH_NOTES_CHARS = 16 * 1024;
const MAX_PATCH_NOTES_LINES = 300;

function safeHttps(raw) {
    try {
        const u = new URL(String(raw || '').trim());
        if (u.protocol !== 'https:' || u.username || u.password) return '';
        return u.toString();
    } catch { return ''; }
}

function safeGitHubUrl(raw) {
    try {
        const u = new URL(String(raw || '').trim());
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || (u.port && u.port !== '443') || u.username || u.password) {
            return '';
        }
        return u.toString();
    } catch { return ''; }
}

/**
 * Strictly O(N) linear single-pass inline Markdown parser:
 *  - Handles `code`, **bold**, and [label](https://...) with zero regex backtracking.
 *  - Guarantees properly nested tags so HTML5 Adoption Agency cannot bleed links/bold.
 */
function inlineMd(text, allowLinks = true, allowBold = true) {
    const s = String(text || '');
    const n = s.length;
    let out = '', i = 0;
    let nextTick = -1, nextBold = -1, nextCloseBr = -1, nextOpenBr = -1, nextClosePar = -1;
    while (i < n) {
        const ch = s[i];
        if (ch === '`') {
            if (nextTick <= i) {
                const pos = s.indexOf('`', i + 1);
                nextTick = pos < 0 ? n : pos;
            }
            if (nextTick < n && nextTick > i + 1) {
                out += `<code>${escapeHtml(s.slice(i + 1, nextTick))}</code>`;
                i = nextTick + 1;
                continue;
            }
        }
        if (allowBold && ch === '*' && s[i + 1] === '*') {
            if (nextBold <= i + 1) {
                const pos = s.indexOf('**', i + 2);
                nextBold = pos < 0 ? n : pos;
            }
            if (nextBold < n && nextBold > i + 2) {
                out += `<strong>${inlineMd(s.slice(i + 2, nextBold), allowLinks, false)}</strong>`;
                i = nextBold + 2;
                continue;
            }
        }
        if (allowLinks && ch === '[') {
            if (nextCloseBr <= i) {
                const pos = s.indexOf(']', i + 1);
                nextCloseBr = pos < 0 ? n : pos;
            }
            if (nextOpenBr <= i) {
                const pos = s.indexOf('[', i + 1);
                nextOpenBr = pos < 0 ? n : pos;
            }
            if (nextCloseBr < n && nextCloseBr > i + 1 && nextOpenBr > nextCloseBr && s[nextCloseBr + 1] === '(') {
                if (nextClosePar <= nextCloseBr + 1) {
                    const pos = s.indexOf(')', nextCloseBr + 2);
                    nextClosePar = pos < 0 ? n : pos;
                }
                if (nextClosePar < n && nextClosePar > nextCloseBr + 2) {
                    const urlRaw = s.slice(nextCloseBr + 2, nextClosePar);
                    if (!/[\s"'<>]/.test(urlRaw)) {
                        const href = safeHttps(urlRaw);
                        const labelHtml = inlineMd(s.slice(i + 1, nextCloseBr), false, allowBold);
                        out += href
                            ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`
                            : labelHtml;
                        i = nextClosePar + 1;
                        continue;
                    }
                }
            }
        }
        out += escapeHtml(ch);
        i++;
    }
    return out;
}

export function renderPatchNotesHtml(markdown) {
    const raw = String(markdown || '').replace(/\r\n?/g, '\n').trim();
    if (!raw) return '<p class="dep-muted">No patch notes included with this build.</p>';
    const capped = raw.length > MAX_PATCH_NOTES_CHARS ? `${raw.slice(0, MAX_PATCH_NOTES_CHARS)}\n\n…(truncated)` : raw;
    const allLines = capped.split('\n');
    const lines = allLines.length > MAX_PATCH_NOTES_LINES ? [...allLines.slice(0, MAX_PATCH_NOTES_LINES), '…(truncated)'] : allLines;
    const out = [];
    let inList = false, para = [];
    const flush = () => { if (para.length) { out.push(`<p>${inlineMd(para.join(' '))}</p>`); para = []; } };
    const endList = () => { if (inList) { out.push('</ul>'); inList = false; } };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) { flush(); endList(); continue; }
        const h = /^(#{1,4})\s+(.+)$/.exec(line);
        if (h) { flush(); endList(); out.push(`<h5>${inlineMd(h[2])}</h5>`); continue; }
        const b = /^[-*•]\s+(.+)$/.exec(line);
        if (b) { flush(); if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${inlineMd(b[1])}</li>`); continue; }
        endList();
        para.push(line);
    }
    flush();
    endList();
    return out.join('');
}

export function openUpdateModal({ api, store, openModal, toast, gateUi = null, onUpdateState = null, initialResult = null }) {
    if (isAppLocked()) return;
    let bodyRef = null, ctrls = null, closed = false, modalCtl = null;
    let phase = 'checking', result = null, message = 'Checking GitHub for updates…', canReload = false, opSeq = 0;

    const syncStore = (res) => {
        if (!store?.state) return;
        const prev = store.state.update || {};
        store.state.update = res
            ? {
                ...prev,
                version: res.currentVersion || prev.version || '',
                shortCommit: res.currentShortCommit || prev.shortCommit || '',
                isGitCheckout: Boolean(res.isGitCheckout),
                autoCheck: res.autoCheck !== undefined ? Boolean(res.autoCheck) : Boolean(prev.autoCheck),
                available: res.updateAvailable ? { title: res.title || '', latestVersion: res.latestVersion || '' } : null,
            }
            : { ...prev, available: null };
        onUpdateState?.(res);
    };

    async function runCheck() {
        const seq = ++opSeq;
        phase = 'checking'; message = 'Checking GitHub for updates…'; render();
        try {
            const next = await api.checkForUpdates(modalCtl?.signal);
            if (closed || seq !== opSeq) return;
            result = next;
            syncStore(result);
            phase = 'ready';
            render();
        } catch (err) {
            if (closed || seq !== opSeq || err?.name === 'AbortError') return;
            phase = 'error'; message = err?.message || 'Could not check GitHub for updates.'; render();
        }
    }

    async function runInstall() {
        if (phase === 'installing' || phase === 'restarting') return;
        if (!result?.planId) { toast?.('Update session expired — checking again…', 'info'); return runCheck(); }
        if (store.state.session?.tryId) { toast?.('Finish or discard your active Try before updating.', 'error'); return; }
        const seq = ++opSeq;
        phase = 'installing'; message = 'Downloading and installing update… Keep this tab open.'; render();
        const keepalive = setInterval(() => {
            if (!closed && phase === 'installing') api.touchGate?.({ force: true });
        }, 45_000);
        try {
            let applied;
            try {
                applied = await api.applyUpdate(result.planId, modalCtl?.signal);
            } catch (err) {
                if (!closed && seq === opSeq && err?.status === 403 && err?.data?.code === 'reauth-required' && typeof gateUi?.confirmFresh === 'function') {
                    message = 'Confirm your passkey or password to install this update…';
                    render();
                    const confirmed = await gateUi.confirmFresh('Confirm your passkey or password to install this update.');
                    if (closed || seq !== opSeq) return;
                    if (!confirmed) {
                        phase = 'ready';
                        render();
                        return;
                    }
                    message = 'Downloading and installing update… Keep this tab open.';
                    render();
                    applied = await api.applyUpdate(result.planId, modalCtl?.signal);
                } else {
                    throw err;
                }
            }
            clearInterval(keepalive);
            if (closed || seq !== opSeq) return;
            syncStore(null);
            if (!applied?.restarting) {
                phase = 'ready';
                toast?.(`Updated Depart to v${applied.version}. Restart the server to load it.`, 'ok', 6000);
                ctrls?.close?.({ force: true });
                return;
            }
            const previousBootId = String(applied.previousBootId || '');
            const expectedHandle = String(store?.state?.account?.handle || '').trim();
            phase = 'restarting';
            canReload = false;
            message = `Updated to v${applied.version}. Restarting Depart (your local AI stays warm)…`;
            render();
            const showBtn = setTimeout(() => { if (!closed && phase === 'restarting') { canReload = true; render(); } }, 12_000);
            try {
                await new Promise(r => setTimeout(r, 1100));
                const end = Date.now() + 45_000;
                let sawDownOrLock = false;
                while (!closed && Date.now() < end) {
                    try {
                        if (typeof api.pingNoRetry === 'function') {
                            const res = await api.pingNoRetry(modalCtl?.signal);
                            if (res.status === 401 && res.headers?.get?.('x-depart-gate') === 'locked') {
                                if (sawDownOrLock || !previousBootId) {
                                    message = 'Restart complete — reconnecting…'; render();
                                    setTimeout(() => globalThis.location?.replace?.('/?reconnect=1'), 300);
                                    return;
                                }
                            } else if (res.ok) {
                                const data = await res.json().catch(() => null);
                                const isNewBoot = !previousBootId || (data?.bootId && data.bootId !== previousBootId);
                                if (data?.ok && isNewBoot) {
                                    if (expectedHandle && data.user?.handle && data.user.handle !== expectedHandle) {
                                        globalThis.location?.replace?.('/?reconnect=1');
                                        return;
                                    }
                                    message = 'Restart complete — reloading…'; render();
                                    setTimeout(() => globalThis.location?.reload?.(), 300);
                                    return;
                                }
                            } else {
                                sawDownOrLock = true;
                            }
                        } else {
                            const data = await api.ping(modalCtl?.signal);
                            if (data?.ok && (!previousBootId || data.bootId !== previousBootId)) {
                                message = 'Restart complete — reloading…'; render();
                                setTimeout(() => globalThis.location?.reload?.(), 300);
                                return;
                            }
                        }
                    } catch {
                        sawDownOrLock = true;
                    }
                    await new Promise(r => setTimeout(r, 850));
                }
                if (!closed) { canReload = true; message = 'Update finished. Click Reload now if the page did not refresh.'; render(); }
            } finally { clearTimeout(showBtn); }
        } catch (err) {
            clearInterval(keepalive);
            if (closed || seq !== opSeq || err?.name === 'AbortError') return;
            if (err?.status === 401 && err?.headers?.get?.('x-depart-gate') === 'locked') {
                phase = 'ready';
                render();
                await gateUi?.handleGateLocked?.();
                toast?.('Session unlocked — click Install Update again to confirm.', 'info', 5000);
                return;
            }
            phase = 'error'; message = err?.message || 'Failed to install update.'; render();
        }
    }

    function render() {
        if (closed || !bodyRef) return;
        const isTry = Boolean(store.state.session?.tryId);
        const btns = phase === 'checking' ? [{ label: 'Cancel', onClick: c => c() }]
            : phase === 'installing' ? [{ label: 'Installing…', disabled: true }]
            : phase === 'restarting' ? [canReload ? { label: 'Reload now', primary: true, onClick: () => globalThis.location?.reload?.() } : { label: 'Restarting…', disabled: true }]
            : phase === 'error' ? [{ label: 'Close', onClick: c => c() }, { label: 'Try again', primary: true, onClick: () => { void runCheck(); } }]
            : (result?.updateAvailable && !result.isGitCheckout)
                ? [{ label: 'Not now', onClick: c => c() }, { label: 'Install Update', primary: true, disabled: isTry || !result.planId, onClick: () => { void runInstall(); } }]
                : [{ label: 'Close', primary: true, onClick: c => c() }];
        ctrls?.setButtons?.(btns);

        if (phase !== 'ready') {
            setHtml(bodyRef, html`<div class="dep-card dep-card-compact ${phase === 'error' ? 'dep-update-warn' : ''}">
                <div class="dep-row" style="align-items:center;">
                    ${phase !== 'error' && html`<span class="dep-update-spinner" aria-hidden="true"></span>`}
                    <strong>${phase === 'error' ? 'Update failed' : (phase === 'checking' ? 'Checking for updates' : (phase === 'installing' ? 'Installing update' : 'Restarting Depart'))}</strong>
                </div>
                <div class="dep-muted dep-text-xs">${message}</div>
            </div>`);
            return;
        }

        const cur = `v${result.currentVersion || '0.1.0'}${result.currentShortCommit ? ` (${result.currentShortCommit})` : ''}`;
        const next = result.kind === 'release' ? (result.latestTag || `v${result.latestVersion}`) : `v${result.latestVersion || '0.1.0'}${result.latestShortCommit ? ` (${result.latestShortCommit})` : ''}`;
        const href = safeGitHubUrl(result.releaseUrl);
        setHtml(bodyRef, html`
            <div class="dep-card dep-card-compact">
                <div class="dep-card-row">
                    <strong>${result.updateAvailable ? (result.title || 'Update available') : 'You are up to date'}</strong>
                    <span class="dep-update-badge ${result.updateAvailable ? 'is-new' : 'is-ok'}">${result.updateAvailable ? 'Update available' : 'Up to date'}</span>
                </div>
                <div class="dep-row-wrap dep-muted dep-text-xs">
                    <span>Installed: <code class="dep-mono">${cur}</code></span>
                    ${result.updateAvailable && html`<span>&rarr; New: <code class="dep-mono">${next}</code></span>`}
                    ${href && html`<a class="dep-inline-link" href="${href}" target="_blank" rel="noopener noreferrer">View on GitHub</a>`}
                </div>
            </div>
            ${result.updateAvailable && isTry && html`<div class="dep-card dep-card-compact dep-update-warn"><div class="dep-muted dep-text-xs">Finish or discard your active Try before updating.</div></div>`}
            ${result.updateAvailable && result.isGitCheckout && html`<div class="dep-card dep-card-compact dep-update-warn"><div class="dep-muted dep-text-xs">Git checkout detected — run <code class="dep-mono">git pull</code> to update.</div></div>`}
            <div class="dep-card dep-card-compact">
                <div class="dep-card-row"><strong>Patch Notes</strong><button id="btnUpdateRecheck" type="button" class="dep-chip">Re-check</button></div>
                <div id="updatePatchNotes" class="dep-patch-notes"></div>
            </div>
            ${result.updateAvailable && !result.isGitCheckout && html`<div class="dep-muted dep-text-xs">Your stories, models, voices, and settings stay untouched. Depart restarts briefly while keeping your local AI loaded.</div>`}
        `);
        const slot = bodyRef.querySelector('#updatePatchNotes');
        if (slot) slot.innerHTML = renderPatchNotesHtml(result.notes);
        bodyRef.querySelector('#btnUpdateRecheck')?.addEventListener('click', () => { void runCheck(); });
    }

    openModal({
        title: 'Update Depart',
        bodyHtml: '<div class="dep-muted">Checking GitHub for updates…</div>',
        buttons: [{ label: 'Cancel', onClick: c => c() }],
        canClose: () => phase !== 'installing' && phase !== 'restarting',
        onMount: (body, c) => {
            closed = false; bodyRef = body; ctrls = c || null; modalCtl = new AbortController();
            if (initialResult?.ok && (!initialResult.updateAvailable || initialResult.planId)) { result = initialResult; phase = 'ready'; render(); }
            else void runCheck();
        },
        onClose: () => {
            closed = true;
            try { modalCtl?.abort?.(); } catch { /* ignore */ }
            modalCtl = null; bodyRef = null; ctrls = null;
        },
    });
}
