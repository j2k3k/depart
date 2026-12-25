/**
 * Standalone Scene Painting, Character Portraits, Picture Cards & 5× Zoom Lightbox.
 *
 * Non-negotiable Try invariants:
 *  - Every Try image URL lives under /api/relay/memory/<tryId>/...
 *  - Deleting a Try image ALWAYS routes to /api/relay/memory/images/delete.
 *  - Switching stories, discarding a Try, or locking Gate immediately aborts paint polling,
 *    closes the Lightbox, and clears img.src so no image pixel lingers in DOM.
 *  - Image model/style/quality and Picture Card edits during a Try stay strictly in RAM.
 */
import { MEMORY_PICTURE_PREFIX } from '../../shared/lib/constants.js';
import {
    matchPictureCards,
    refTags,
    withoutAbsent,
    matchDetailTriggers,
    narratorDeclined,
    isPaintedPicture,
    buildDirectPrompt,
} from '../../shared/lib/pictures.js';
import { transactBookEntry, transactMeta, transactPassage } from './persistence.js';
import { anySignal } from './api.js';
import { createLightboxController } from './lightbox.js';
import { createPictureCardsController } from './picture-cards.js';

export const PAINT_STYLES = Object.freeze({
    cinematic: { label: 'Cinematic', prefix: 'Cinematic film still, natural atmospheric lighting, shallow depth of field, rich realistic texture' },
    painterly: { label: 'Painterly', prefix: 'Painterly storybook oil illustration, expressive brushwork, warm atmospheric lighting' },
    dark: { label: 'Dark fantasy', prefix: 'Dark fantasy oil painting, dramatic chiaroscuro lighting, brooding richly detailed atmosphere' },
    anime: { label: 'Anime', prefix: 'High-detail anime key visual illustration, crisp linework, dramatic lighting, expressive color' },
});

const PHASE_LABELS = {
    composing: 'Describing scene…',
    queued: 'Queued for painting…',
    'waiting-for-turn': 'Waiting for story reply…',
    'freeing-memory': 'Freeing host memory for painter…',
    'loading-painter': 'Loading image model…',
    painting: 'Painting picture…',
    restoring: 'Restoring story model…',
    'loading-narrator': 'Restoring story model…',
    stopping: 'Cancelling picture…',
};

function formatPaintError(err, fallback = 'Could not paint picture') {
    if (err instanceof TypeError) {
        return 'Connection lost while painting — check your connection and try again.';
    }
    return err?.message || fallback;
}

function waitWhileHiddenOrDelay(ms, signal, { waitForVisible = false } = {}) {
    if (signal?.aborted) return Promise.resolve();
    const doc = globalThis.document;
    const win = globalThis.window;
    const hiddenNow = Boolean(waitForVisible && doc?.hidden);
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            doc?.removeEventListener?.('visibilitychange', onVis);
            win?.removeEventListener?.('online', onWake);
            signal?.removeEventListener?.('abort', finish);
            resolve();
        };
        const onVis = () => { if (!doc?.hidden) finish(); };
        const onWake = () => { if (!waitForVisible || !doc?.hidden) finish(); };
        doc?.addEventListener?.('visibilitychange', onVis);
        win?.addEventListener?.('online', onWake);
        signal?.addEventListener?.('abort', finish, { once: true });
        if (!hiddenNow) {
            timer = setTimeout(finish, ms);
            timer?.unref?.();
        }
    });
}

export function normalizeImageUrl(url) {
    const raw = String(url || '').trim();
    if (!raw || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return '';
    const clean = raw.startsWith('/') ? raw : `/${raw}`;
    if (clean.startsWith('/user/images/') || clean.startsWith(`/${MEMORY_PICTURE_PREFIX}`)) {
        return clean;
    }
    return '';
}

export function getPassageMedia(msg) {
    const arr = Array.isArray(msg?.extra?.media) ? msg.extra.media.filter(m => m && m.url) : [];
    const idx = Number.isInteger(msg?.extra?.media_index)
        ? Math.max(0, Math.min(arr.length - 1, msg.extra.media_index))
        : Math.max(0, arr.length - 1);
    return { list: arr, index: idx, current: arr[idx] || null };
}

export function createPainterController({
    store,
    api,
    toast,
    openModal = null,
    bannerEl,
    bannerTextEl,
    bannerCancelBtn,
    lightboxEl,
    runFaithfulHelper,
    persistStory,
    persistBook,
    persistSettings,
    onRender,
    reportEvent = () => {},
    pollMs = 900,
}) {
    let activeJob = null; // { id, controller, generation, tryId }
    let deletingImage = false;
    let imageModels = { available: false, checked: false, standard: [], nsfw: [], defaultStandard: '', defaultNsfw: '' };

    const lightbox = createLightboxController({ lightboxEl, normalizeImageUrl });
    const pictureCardsCtrl = createPictureCardsController({ store, toast, persistStory, persistSettings, onRender });
    const applicablePictureCards = () => pictureCardsCtrl.applicablePictureCards();

    /* -------------------------------------------------------------- */
    /* Portrait lookup (Story Card single source + player portrait)   */
    /* -------------------------------------------------------------- */
    function getCardPortrait(entry) {
        if (!entry) return null;
        return entry.depart_portrait?.url ? entry.depart_portrait : null;
    }

    function getPlayerPortrait() {
        const metaPorts = store.state.session.lines.length ? store.getMeta().portraits : null;
        if (metaPorts?.player?.url) return metaPorts.player;
        return null;
    }

    function collectCharacterLooksAndRefs(sceneText) {
        const { session } = store.state;
        const meta = session.lines.length ? store.getMeta() : {};
        const entries = (typeof store.getAllBookEntries === 'function'
            ? store.getAllBookEntries().map(r => r.entry)
            : Object.values(session.bookData?.entries || {})).filter(e => e && !e.disable);
        const looks = [];
        const people = [];
        const lower = String(sceneText || '').toLowerCase();

        const playerName = String(meta.playerName || store.activeSettings().userName || 'You').trim();
        if (meta.playerLooks?.trim()) {
            looks.push(`${playerName}: ${meta.playerLooks.trim()}`);
        }
        const playerPort = getPlayerPortrait();
        if (playerPort?.url) {
            people.push({ name: playerName, url: String(playerPort.url).replace(/^\/+/, ''), first: true });
        }

        for (const e of entries) {
            const name = String(e.comment || '').trim();
            if (!name) continue;
            const keys = [name, ...(e.key || [])].map(k => String(k || '').trim().toLowerCase()).filter(k => k.length >= 2);
            const mentioned = keys.some(k => lower.includes(k));
            if (mentioned && e.depart_looks?.trim()) {
                looks.push(`${name}: ${e.depart_looks.trim()}`);
            }
            const port = getCardPortrait(e);
            if (port?.url) {
                const isPlayer = name.toLowerCase() === playerName.toLowerCase();
                if (!people.some(p => p.url === String(port.url).replace(/^\/+/, ''))) {
                    people.push({ name, url: String(port.url).replace(/^\/+/, ''), first: isPlayer });
                }
            }
        }
        return { looks, people };
    }

    /* -------------------------------------------------------------- */
    /* Image Model Catalog                                            */
    /* -------------------------------------------------------------- */
    async function refreshImageModels() {
        try {
            const [data, ping] = await Promise.all([
                api.listImageModels(),
                typeof api.paintPing === 'function' ? api.paintPing().catch(() => null) : Promise.resolve(null),
            ]);
            const standard = Array.isArray(data?.standard) ? data.standard : [];
            const nsfw = Array.isArray(data?.nsfw) ? data.nsfw : [];
            imageModels = {
                available: ping ? Boolean(ping.available) : (standard.length > 0 || nsfw.length > 0),
                checked: true,
                standard,
                nsfw,
                defaultStandard: standard[0]?.id || 'auto',
                defaultNsfw: nsfw[0]?.id || '',
            };
        } catch {
            imageModels = { available: false, checked: true, standard: [], nsfw: [], defaultStandard: 'auto', defaultNsfw: '' };
        }
        return imageModels;
    }

    function resolvePainterDetailTriggers() {
        const wr = store.state.session.lines.length ? store.getMeta()?.worldRules : null;
        return (wr?.enabled && Array.isArray(wr.painter?.detailTriggers)) ? wr.painter.detailTriggers : [];
    }

    /* -------------------------------------------------------------- */
    /* Prompt Composition (Normal via LLM vs NSFW Direct Z-Image)     */
    /* -------------------------------------------------------------- */
    async function composeVisualPrompt({ passageText, seeText = '', mature = false, signal = null }) {
        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const recent = store.getMessages()
            .slice(-4)
            .filter(m => m && !m.is_system && !m.is_user)
            .map(m => String(m.mes || '').trim())
            .join('\n\n')
            .slice(-1800);
        const contextText = [seeText, passageText, recent].filter(Boolean).join('\n');
        const matchedPicCards = matchPictureCards(applicablePictureCards(), contextText, [seeText, passageText].filter(Boolean).join('\n'));
        const { looks: cardLooks, people } = collectCharacterLooksAndRefs(contextText);

        const allLooks = [...matchedPicCards.map(c => c.line), ...cardLooks];
        const hints = matchedPicCards.map(c => c.hint).filter(Boolean);
        const triggers = resolvePainterDetailTriggers();
        for (const h of matchDetailTriggers([seeText, passageText].join(' '), triggers)) {
            hints.push(h);
        }

        if (mature) {
            const direct = buildDirectPrompt({
                stylePrefix: style.prefix,
                seeText,
                passage: passageText,
                looks: allLooks,
                hints,
            });
            if (!direct) throw new Error('Describe what you want to see first.');
            return { prompt: direct, slot: 'mature', refs: false };
        }

        // Standard mode: ask the faithful local LLM to distill a concrete visual scene description
        const player = store.getMeta().playerName || s.userName || 'the player';
        const sys = 'You write vivid, concrete single-paragraph image prompts for a local illustrator. Describe only what is visible in the frame: subjects, clothing, expressions, poses, setting, lighting, composition. No preamble, no markdown, no refusal lecturing.';
        const promptParts = [
            `Write one concise visual scene description (60–110 words) illustrating this moment. In the story, "you" is ${player}.`,
            seeText && `Focus specifically on: ${seeText}`,
            passageText && `Scene passage:\n${passageText.slice(-1800)}`,
            allLooks.length && `Established visual appearances (follow accurately):\n${allLooks.slice(0, 6).join('\n')}`,
            hints.length && `Visual details: ${hints.join('; ')}`,
            'Reply with ONLY the visual description paragraph.',
        ].filter(Boolean).join('\n\n');

        const raw = await runFaithfulHelper({ systemPrompt: sys, prompt: promptParts, responseLength: 260, signal });
        const declined = narratorDeclined(raw);
        if (declined) {
            throw Object.assign(new Error('The narrator declined to describe this scene. Switch on the NSFW chip in See mode to paint directly.'), { declined: true });
        }
        let body = withoutAbsent(raw || seeText || passageText.slice(0, 600)).replace(/\s+/g, ' ').trim();
        if (!body) body = String(seeText || passageText).slice(0, 500).trim();

        // Attach character portrait reference tags on saved stories when characters appear in the description
        const refs = !store.state.session.tryId && people.length ? refTags(body, people, 4) : [];
        const combined = [style.prefix, body, ...hints, ...refs].filter(Boolean).join(', ').slice(0, 1980);
        return { prompt: combined, slot: 'standard', refs: !store.state.session.tryId };
    }

    /* -------------------------------------------------------------- */
    /* Live Banner & Job Polling (Single Source of Truth: store.state.painting) */
    /* -------------------------------------------------------------- */
    function formatPaintBanner(status) {
        const base = PHASE_LABELS[status.phase] || 'Painting…';
        const subject = activeJob?.label ? `${activeJob.label}` : '';
        const labeled = (status.phase === 'painting' || status.phase === 'queued') && subject
            ? (status.phase === 'queued' ? `Queued ${subject}…` : `Painting ${subject}…`)
            : base;
        const eta = Number(status.etaSeconds) > 0 ? ` (~${status.etaSeconds}s)` : '';
        return `${labeled}${eta}`;
    }

    function updateBanner(status = null) {
        if (!status) {
            if (store?.state) store.state.painting = null;
            if (bannerEl) bannerEl.hidden = true;
            store?.notify?.('painting');
            return;
        }
        const text = formatPaintBanner(status);
        if (store?.state) {
            store.state.painting = {
                phase: status.phase || 'queued',
                etaSeconds: Number(status.etaSeconds) || 0,
                text,
                kind: activeJob?.kind || '',
                label: activeJob?.label || '',
            };
        }
        if (bannerTextEl) bannerTextEl.textContent = text;
        if (bannerEl) bannerEl.hidden = false;
        store?.notify?.('painting');
    }

    async function cancelActivePaint() {
        if (!activeJob) return;
        const job = activeJob;
        activeJob = null;
        try { job.controller.abort(); } catch { /* ignore */ }
        updateBanner(null);
        if (job.id) {
            try { await api.paintCancel?.(job.id); } catch { /* ignore */ }
        }
        reportEvent('paint', 'paint_cancelled');
    }

    /**
     * Centralized commit + orphan cleanup for newly painted images.
     * Any non-'saved' outcome (error, conflict, stale session switch, cancel) cleans up
     * the newly created `newUrl` (never deleting an already-referenced live image).
     */
    async function commitPaintedImage({
        newUrl,
        tryId,
        save,
        getReplacedUrl = () => '',
        onSaved = null,
        onConflicted = null,
    }) {
        let out;
        try {
            out = await save();
        } catch (err) {
            if (newUrl) api.deleteImage?.({ path: newUrl, tryId })?.catch?.(() => {});
            throw err;
        }
        if (out?.status !== 'saved') {
            if (newUrl) api.deleteImage?.({ path: newUrl, tryId })?.catch?.(() => {});
            if (out?.status === 'conflicted') onConflicted?.(out);
            return out;
        }
        const replacedOldUrl = getReplacedUrl();
        if (replacedOldUrl && replacedOldUrl !== newUrl) {
            api.deleteImage?.({ path: replacedOldUrl, tryId })?.catch?.(() => {});
        }
        onSaved?.(out);
        return out;
    }

    bannerCancelBtn?.addEventListener('click', () => {
        cancelActivePaint();
        toast('Painting cancelled', 'info');
    });

    function notifyPainterUnavailable(err) {
        if (!openModal || store.state.account?.isAdmin === false) {
            return toast(formatPaintError(err, 'Could not paint picture'), 'error');
        }
        openModal({
            title: 'Set up Scene Painting?',
            bodyHtml: '<div class="dep-muted">Scene Painting is an optional local image generator and isn’t installed or connected on this computer yet.</div>'
                + '<div class="dep-card dep-card-compact dep-mt-sm"><strong>Guided setup on the Help page</strong>'
                + '<div class="dep-muted dep-text-xs">Connect KoboldCpp Built-In SD, Forge / Automatic1111, OpenAI Images, or Apple Silicon mflux in a few clicks — or skip it and keep playing without pictures.</div></div>',
            buttons: [
                { label: 'Not now', onClick: close => close() },
                { label: 'Set up Scene Painting', primary: true, onClick: (close) => { close(); if (globalThis.location) globalThis.location.href = '/help?step=painting#setup'; } },
            ],
        });
    }

    async function runPaintBatch({ items, onFinished, jobCtrl: existingCtrl = null, kind = '', label = '' }) {
        const { session } = store.state;
        if (!session.avatar || !session.file) return;
        if (!existingCtrl && activeJob) {
            toast('A picture is already being painted.', 'info');
            return;
        }
        const gen = session.generation;
        const tryId = session.tryId || '';
        const s = store.activeSettings();
        const jobCtrl = existingCtrl || new AbortController();
        const combined = anySignal([session.controller.signal, jobCtrl.signal]);

        activeJob = { id: '', controller: jobCtrl, generation: gen, tryId, kind: kind || activeJob?.kind || '', label: label || activeJob?.label || '' };
        updateBanner({ phase: 'queued', etaSeconds: 0 });
        reportEvent('paint', 'paint_start');

        try {
            const started = await api.paintStart({
                avatar: session.avatar,
                chat: session.file,
                character: session.character?.name || 'Depart Narrator',
                tryId: tryId || undefined,
                standardModel: s.paintStandardModel || undefined,
                nsfwModel: s.paintNsfwModel || undefined,
                items,
            }, combined);

            const jobId = typeof started?.job === 'string' ? started.job : started?.job?.id;
            if (!jobId) throw new Error('Painter did not return a job id');
            if (!activeJob || activeJob.controller !== jobCtrl) return;
            activeJob.id = jobId;

            let consecutiveErrors = 0;
            while (!combined.aborted) {
                if (globalThis.document?.hidden) {
                    await waitWhileHiddenOrDelay(0, combined, { waitForVisible: true });
                    if (!store.isCurrent(gen) || combined.aborted) return;
                    consecutiveErrors = 0;
                }
                let status;
                try {
                    status = await api.paintStatus({ job: jobId, tryId }, combined);
                    consecutiveErrors = 0;
                } catch (pollErr) {
                    if (combined.aborted) return;
                    if (pollErr?.status === 404) throw pollErr;
                    if (globalThis.document?.hidden) {
                        await waitWhileHiddenOrDelay(0, combined, { waitForVisible: true });
                        consecutiveErrors = 0;
                        continue;
                    }
                    if (++consecutiveErrors > 12) throw pollErr;
                    await waitWhileHiddenOrDelay(Math.min(4000, 900 * consecutiveErrors), combined);
                    continue;
                }
                if (!store.isCurrent(gen) || combined.aborted) return;
                updateBanner(status);
                if (status.endedAt || ['done', 'failed'].includes(status.phase)) {
                    if (status.results?.length) {
                        reportEvent('paint', 'paint_done');
                        await onFinished(status.results);
                    } else {
                        const errMsg = status.error || status.failed?.[0]?.message || 'Painting failed';
                        reportEvent('paint', 'paint_failed');
                        toast(errMsg, 'error');
                    }
                    return;
                }
                await waitWhileHiddenOrDelay(pollMs, combined);
            }
        } catch (err) {
            if (!combined.aborted) {
                reportEvent('paint', 'paint_error');
                if (err?.status === 503) notifyPainterUnavailable(err);
                else toast(formatPaintError(err, 'Could not paint picture'), 'error');
            }
        } finally {
            if (activeJob?.controller === jobCtrl) {
                activeJob = null;
                updateBanner(null);
            }
        }
    }

    /* -------------------------------------------------------------- */
    /* Public Painting Operations                                     */
    /* -------------------------------------------------------------- */
    async function checkPaintReady(gen) {
        if (typeof api.paintPing !== 'function') return true;
        const ping = await api.paintPing(store.state.session.controller.signal).catch(() => null);
        if (!store.isCurrent(gen) || activeJob) return false;
        if (ping?.available === false) {
            imageModels = { ...imageModels, available: false, checked: true };
            notifyPainterUnavailable(new Error(ping.problems?.[0] || 'Scene Painting is not configured yet.'));
            return false;
        }
        return true;
    }

    async function paintPassage(msgIndex, { seeText = '', mature = false, replaceIndex = null } = {}) {
        if (activeJob) return toast('A picture is already being painted.', 'info');
        const { session } = store.state;
        const msgs = store.getMessages();
        const idx = Number.isInteger(msgIndex) ? msgIndex : msgs.length - 1;
        if (idx < 0 || idx >= msgs.length) {
            toast('No passage to illustrate yet.', 'info');
            return;
        }
        const target = session.lines[idx + 1];
        if (!target) return;
        const gen = session.generation;
        const s = store.activeSettings();
        const prevItem = Number.isInteger(replaceIndex) ? target.extra?.media?.[replaceIndex] : null;
        const effectiveSeeText = seeText || (prevItem?.title && prevItem.title !== 'Scene picture' ? prevItem.title : '');
        const effectiveMature = mature || (seeText ? !!s.seeNsfw : prevItem?.slot === 'mature');
        if (!(await checkPaintReady(gen))) return;
        const jobCtrl = new AbortController();
        activeJob = { id: '', controller: jobCtrl, generation: gen, tryId: session.tryId || '', kind: 'passage', label: 'scene' };

        updateBanner({ phase: 'composing', etaSeconds: 0 });
        const composeOpts = {
            passageText: String(target.mes || ''),
            seeText: effectiveSeeText,
            mature: effectiveMature,
            signal: jobCtrl.signal,
        };
        let built;
        try {
            try {
                built = await composeVisualPrompt(composeOpts);
            } catch (firstErr) {
                if (jobCtrl.signal.aborted || !store.isCurrent(gen) || !(firstErr instanceof TypeError)) {
                    throw firstErr;
                }
                await waitWhileHiddenOrDelay(900, jobCtrl.signal, { waitForVisible: true });
                if (jobCtrl.signal.aborted || !store.isCurrent(gen)) throw firstErr;
                built = await composeVisualPrompt(composeOpts);
            }
        } catch (err) {
            if (activeJob?.controller === jobCtrl) {
                activeJob = null;
                updateBanner(null);
            }
            if (!jobCtrl.signal.aborted && store.isCurrent(gen)) {
                toast(formatPaintError(err, 'Could not describe scene'), 'error');
            }
            return;
        }
        if (!store.isCurrent(gen) || jobCtrl.signal.aborted || activeJob?.controller !== jobCtrl) {
            if (activeJob?.controller === jobCtrl) {
                activeJob = null;
                updateBanner(null);
            }
            return;
        }

        const steps = Number(s.paintSteps) > 0 ? Number(s.paintSteps) : undefined;
        await runPaintBatch({
            jobCtrl,
            items: [{
                id: `p-${idx}-${Date.now().toString(36)}`,
                prompt: built.prompt,
                width: 896,
                height: 1152,
                ...(steps !== undefined ? { steps } : {}),
                slot: built.slot,
                refs: built.refs,
            }],
            onFinished: async (results) => {
                if (!store.isCurrent(gen)) return;
                const r = results[0];
                if (!r?.url) return;
                const tryId = session.tryId || '';
                let replacedOldUrl = '';
                const applyPaintedImage = (msg) => {
                    msg.extra ||= {};
                    msg.extra.media = Array.isArray(msg.extra.media) ? msg.extra.media : [];
                    const item = {
                        url: r.url,
                        type: 'image',
                        title: effectiveSeeText || 'Scene picture',
                        depart: true,
                        prompt: built.prompt,
                        seed: r.seed,
                        engine: r.engine || '',
                        slot: built.slot,
                        createdAt: Date.now(),
                    };
                    const repIdx = prevItem ? msg.extra.media.findIndex(m => m === prevItem || (prevItem.url && m?.url === prevItem.url)) : -1;
                    if (repIdx >= 0) {
                        replacedOldUrl = msg.extra.media[repIdx].url || '';
                        msg.extra.media[repIdx] = item;
                        msg.extra.media_index = repIdx;
                    } else {
                        msg.extra.media.push(item);
                        msg.extra.media_index = msg.extra.media.length - 1;
                    }
                };
                await commitPaintedImage({
                    newUrl: r.url,
                    tryId,
                    save: async () => {
                        let out = await transactPassage(store, persistStory, idx, applyPaintedImage, {
                            targetRef: target,
                            toast,
                            errorMessage: 'Could not save picture',
                            quietConflict: true,
                        });
                        if (out.status === 'conflicted' && store.isCurrent(gen)) {
                            const refreshed = store.state.session.lines || [];
                            const targetMes = String(target?.mes || '');
                            const targetDate = target?.send_date || '';
                            const targetIsUser = !!target?.is_user;
                            let rebasedLineIdx = -1;
                            if (targetDate) {
                                rebasedLineIdx = refreshed.findIndex((m, li) => li >= 1 && m && !!m.is_user === targetIsUser && m.send_date === targetDate && String(m.mes || '') === targetMes);
                                if (rebasedLineIdx < 1) {
                                    rebasedLineIdx = refreshed.findIndex((m, li) => li >= 1 && m && !!m.is_user === targetIsUser && m.send_date === targetDate);
                                }
                            }
                            if (rebasedLineIdx < 1) {
                                const atSame = refreshed[idx + 1];
                                if (atSame && !!atSame.is_user === targetIsUser && String(atSame.mes || '') === targetMes) {
                                    rebasedLineIdx = idx + 1;
                                }
                            }
                            if (rebasedLineIdx >= 1) {
                                replacedOldUrl = '';
                                out = await transactPassage(store, persistStory, rebasedLineIdx - 1, applyPaintedImage, {
                                    targetRef: refreshed[rebasedLineIdx],
                                    toast,
                                    errorMessage: 'Could not save picture',
                                });
                            }
                        }
                        return out;
                    },
                    getReplacedUrl: () => replacedOldUrl,
                    onConflicted: () => {
                        toast('Could not attach picture — the story changed on another device.', 'error');
                        onRender?.();
                    },
                    onSaved: () => {
                        onRender?.();
                        toast('Picture ready', 'ok');
                    },
                });
            },
        });
    }

    async function flipPassageImage(msgIndex, delta) {
        const msg = store.state.session.lines[msgIndex + 1];
        if (!msg?.extra?.media?.length) return;
        await transactPassage(store, persistStory, msgIndex, (curMsg) => {
            if (!curMsg?.extra?.media?.length) return false;
            const len = curMsg.extra.media.length;
            const cur = Number.isInteger(curMsg.extra.media_index) ? curMsg.extra.media_index : len - 1;
            curMsg.extra.media_index = (cur + delta + len) % len;
            onRender?.();
        }, {
            targetRef: msg,
            toast,
            errorMessage: 'Could not switch picture',
            onRollback: () => onRender?.(),
        });
    }

    async function deletePassageImage(msgIndex, mediaIndex) {
        if (deletingImage) return;
        const { session } = store.state;
        const gen = session.generation;
        const msg = session.lines[msgIndex + 1];
        const targetItem = msg?.extra?.media?.[mediaIndex];
        if (!targetItem) return;
        deletingImage = true;
        try {
            if (!globalThis.confirm?.('Delete this picture?')) return;
            if (!store.isCurrent(gen)) return;
            let removed = null;
            const out = await transactPassage(store, persistStory, msgIndex, (curMsg) => {
                const idx = Array.isArray(curMsg?.extra?.media) ? curMsg.extra.media.indexOf(targetItem) : -1;
                if (idx < 0) return false;
                removed = curMsg.extra.media[idx];
                curMsg.extra.media.splice(idx, 1);
                if (!curMsg.extra.media.length) {
                    delete curMsg.extra.media;
                    delete curMsg.extra.media_index;
                } else {
                    curMsg.extra.media_index = Math.max(0, Math.min(curMsg.extra.media.length - 1, idx));
                }
                onRender?.();
            }, {
                targetRef: msg,
                toast,
                errorMessage: 'Could not update story',
                onRollback: () => onRender?.(),
            });
            if (out.status === 'conflicted') {
                if (lightbox.isOpen) lightbox.close();
                onRender?.();
                return;
            }
            if (out.status !== 'saved' || !removed) return;
            if (lightbox.isOpen) lightbox.close();
            try {
                await api.deleteImage({ path: removed.url, tryId: session.tryId || '' });
            } catch (err) {
                // Story reference is already removed safely; file may be shared or missing
                toast(`Picture removed from story (${err.message})`, 'info');
                return;
            }
            toast('Picture deleted', 'ok');
        } finally {
            deletingImage = false;
        }
    }

    async function runPortraitPaint({ kind, idPrefix, name, looks, emptyMessage, onUpdated, savePortrait }) {
        if (!looks) return toast(emptyMessage, 'info');
        const { session } = store.state;
        if (!session.avatar || !session.file) return;
        if (activeJob) return toast('A picture is already being painted.', 'info');
        const gen = session.generation;
        if (!(await checkPaintReady(gen))) return;
        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const prompt = `${style.prefix}, clear head-and-shoulders character portrait of ${name}, ${looks}, neutral uncluttered background, sharp focus on face`.slice(0, 1980);
        const steps = Number(s.paintSteps) > 0 ? Number(s.paintSteps) : undefined;

        await runPaintBatch({
            kind,
            label: `${name} portrait`,
            items: [{
                id: `${idPrefix}-${Date.now().toString(36)}`,
                prompt,
                width: 768,
                height: 1024,
                ...(steps !== undefined ? { steps } : {}),
                slot: 'standard',
                refs: false,
            }],
            onFinished: async (results) => {
                if (!store.isCurrent(gen)) return;
                const r = results[0];
                if (!r?.url) return;
                const rec = { url: r.url, prompt, seed: r.seed, createdAt: Date.now() };
                let oldUrl = '';
                await commitPaintedImage({
                    newUrl: r.url,
                    tryId: session.tryId || '',
                    save: () => savePortrait(rec, (url) => { oldUrl = url; }),
                    getReplacedUrl: () => oldUrl,
                    onConflicted: () => onUpdated?.(),
                    onSaved: () => {
                        toast(`Portrait ready for ${name}`, 'ok');
                        onUpdated?.();
                    },
                });
            },
        });
    }

    async function paintPortrait(cardUid, onUpdated, { bookName = '' } = {}) {
        const { session } = store.state;
        const isExtra = Boolean(bookName && bookName !== session.book);
        if (isExtra && session.tryId) {
            toast('Shared Story Card books are read-only inside a Try.', 'info');
            return;
        }
        const targetBookData = typeof store.getBookData === 'function' ? store.getBookData(bookName) : session.bookData;
        const entry = targetBookData?.entries?.[cardUid];
        if (!entry) return;
        await runPortraitPaint({
            kind: 'portrait',
            idPrefix: `portrait-${cardUid}`,
            name: String(entry.comment || 'Character').trim(),
            looks: String(entry.depart_looks || entry.content || '').replace(/\s+/g, ' ').trim(),
            emptyMessage: 'Add an Appearance or description before painting a portrait.',
            onUpdated,
            savePortrait: (rec, setOldUrl) => transactBookEntry(store, persistBook, cardUid, (entries) => {
                const targetEntry = (entries[cardUid] ||= entry);
                setOldUrl(getCardPortrait(targetEntry)?.url || '');
                targetEntry.depart_portrait = rec;
            }, { bookName, toast, errorMessage: 'Could not save portrait' }),
        });
    }

    async function paintPlayerPortrait(onUpdated, overrides = null) {
        const { session } = store.state;
        if (!session.lines.length) return;
        const meta = store.getMeta();
        const s = store.activeSettings();
        await runPortraitPaint({
            kind: 'player-portrait',
            idPrefix: 'portrait-player',
            name: String(overrides?.playerName || meta.playerName || s.userName || 'You').trim(),
            looks: String((overrides && overrides.playerLooks !== undefined ? overrides.playerLooks : meta.playerLooks) || '').replace(/\s+/g, ' ').trim(),
            emptyMessage: 'Add a Player Appearance in Plot before painting your portrait.',
            onUpdated,
            savePortrait: (rec, setOldUrl) => transactMeta(store, persistStory, (curMeta) => {
                setOldUrl(curMeta.portraits?.player?.url || '');
                curMeta.portraits ||= {};
                curMeta.portraits.player = rec;
            }, { toast, errorMessage: 'Could not save portrait' }),
        });
    }

    /** Privacy-safe UI hide for screen lock / app switch (NEVER cancels active host paint job!). */
    function hideUi() {
        lightbox.close();
    }

    function clearSession() {
        void cancelActivePaint();
        updateBanner(null);
        lightbox.close();
    }

    return {
        PAINT_STYLES,
        get imageModels() { return imageModels; },
        get isPainting() { return !!activeJob; },
        get lightboxOpen() { return lightbox.isOpen; },
        refreshImageModels,
        paintPassage,
        flipPassageImage,
        deletePassageImage,
        paintPortrait,
        paintPlayerPortrait,
        getCardPortrait,
        getPlayerPortrait,
        openLightbox: lightbox.open,
        closeLightbox: lightbox.close,
        hideUi,
        cancelActivePaint,
        clearSession,
        renderPictureCardsSection: pictureCardsCtrl.renderSection,
        isPaintedPicture,
    };
}
