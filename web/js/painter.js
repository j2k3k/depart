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
    shownPictureCards,
    resolveExpressionSlots,
    resolveRefCapabilities,
    resolveShotCast,
    entryIdentityText,
    formatRefTag,
    formatPortraitFraming,
    withoutAbsent,
    matchDetailTriggers,
    narratorDeclined,
    isPaintedPicture,
    buildDirectPrompt,
    assemblePaintPrompt,
    stripRefTags,
    extractRefTags,
    applyGuidedNoteToPrompt,
    resolveScenePortraitRefs,
} from '../../shared/lib/pictures.js';
import { escapeRegex, wordBoundaryRegex } from '../../shared/lib/text.js';

const STAGED_IMG_RE = /^\/api\/relay\/paint\/staged\/[0-9a-f]{32}\.(?:jpe?g|png|webp)$/i;
const RASTER_IMG_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif)$/i;
const TRY_PORTRAIT_COPY = 'Exit Try to paint, tweak, or upload portraits.';
const shortSlotLabel = (label) => String(label || '').split(' / ')[0].trim();
import { transactBookEntry, transactMeta, transactPassage } from './persistence.js';
import { anySignal } from './api.js';
import { createLightboxController } from './lightbox.js';
import { createPictureCardsController } from './picture-cards.js';

export const PAINT_STYLES = Object.freeze({
    cinematic: { label: 'Cinematic', prefix: 'Candid 35mm motion-picture film still, live-action cinema photography, subtle natural film grain, unretouched realistic skin and fabric textures, natural atmospheric lighting, shallow depth of field' },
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

export function describeRefOffReason(offReason, modelFallback) {
    if (offReason === 'provider') {
        return "Your image server doesn't support painting from a reference. Repaint or upload a photo instead.";
    }
    if (offReason === 'auto-no-ref') {
        return 'Tweak and Expressions need a reference-capable mflux model (Qwen-Image-2.1 or FLUX.2-klein) installed. Repaint or upload a photo instead.';
    }
    return modelFallback || "Your image model can't paint from a reference. Set Standard image model to Auto in the AI tab.";
}

export function normalizeImageUrl(url) {
    const raw = String(url || '').trim();
    if (!raw || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return '';
    if (/[\x00-\x1f\x7f\\?#]/.test(raw)) return '';
    const clean = raw.startsWith('/') ? raw : `/${raw}`;
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(clean) || /%2e|%2f|%5c/i.test(clean)) return '';
    if (STAGED_IMG_RE.test(clean)) return clean;
    if ((clean.startsWith('/user/images/') || clean.startsWith(`/${MEMORY_PICTURE_PREFIX}`)) && RASTER_IMG_EXT_RE.test(clean)) {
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
    flipSaveDelayMs = pollMs === 0 ? 0 : 900,
}) {
    let activeJob = null; // { id, controller, generation, tryId }
    let deletingImage = false;
    const deletingImages = new Set();
    let pendingFlip = null; // { gen, msgIndex, msg, savedIdx, timer }
    let imageModels = { available: false, checked: false, standard: [], nsfw: [], defaultStandard: '', defaultNsfw: '' };
    // Cached ping capabilities (refreshed on story open / World Rules save) so previewNextShot() stays synchronous.
    let paintCaps = { provider: '', autoSupportsRefs: undefined, autoMaxRefs: 0, loraChars: [] };
    // Unkept in-RAM relay candidates: `${book}::${uid}` -> { [slotKey]: { url, prompt, seed } | { failed, message } }
    const stagedPoses = new Map();
    const pendingStaged = new Set();
    const sessionHooks = new Set();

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

    function getCardPosePortraits(entry) {
        const raw = entry?.depart_pose_portraits;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const out = {};
        for (const [k, v] of Object.entries(raw)) {
            if (k && v && typeof v === 'object' && typeof v.url === 'string' && v.url.trim()) {
                out[k] = v;
            }
        }
        return out;
    }

    function currentPainterRules() {
        const wr = store.state.session.lines.length ? store.getMeta()?.worldRules : null;
        return wr?.enabled && wr.painter && typeof wr.painter === 'object' ? wr.painter : null;
    }

    function getExpressionSlots() {
        const rules = currentPainterRules();
        return resolveExpressionSlots(
            Array.isArray(rules?.poseStates) ? rules.poseStates : [],
            Array.isArray(rules?.moodWords) ? rules.moodWords : [],
        );
    }

    function getBookEntry(bookName, cardUid) {
        const data = typeof store.getBookData === 'function' ? store.getBookData(bookName) : store.state.session.bookData;
        return data?.entries?.[cardUid] || null;
    }

    function allEntryRows() {
        return typeof store.getAllBookEntries === 'function'
            ? store.getAllBookEntries()
            : Object.values(store.state.session.bookData?.entries || {}).map(entry => ({ book: '', isPrimary: true, entry }));
    }

    function refCaps({ mature = false } = {}) {
        const tryId = store.state.session.tryId || '';
        if (tryId) return { refsEnabled: false, maxRefs: 0, offReason: 'try' };
        if (mature) return { refsEnabled: false, maxRefs: 0, offReason: 'nsfw' };
        const selectedStandardModel = store.activeSettings().paintStandardModel || 'auto';
        const hasCapInfo = imageModels.checked
            || typeof paintCaps.autoSupportsRefs === 'boolean'
            || Boolean(paintCaps.provider)
            || (selectedStandardModel && selectedStandardModel !== 'auto' && imageModels.standard.length > 0);
        if (!hasCapInfo) return { refsEnabled: true, maxRefs: 6, offReason: '' };
        return resolveRefCapabilities({
            tryId,
            mature,
            selectedStandardModel,
            ping: paintCaps,
            imageModels,
        });
    }

    function updatePaintCapsFromPing(ping) {
        if (!ping || typeof ping !== 'object') return;
        paintCaps = {
            provider: typeof ping.provider === 'string' ? ping.provider : paintCaps.provider,
            autoSupportsRefs: typeof ping.autoSupportsRefs === 'boolean' ? ping.autoSupportsRefs : paintCaps.autoSupportsRefs,
            autoMaxRefs: Number(ping.autoMaxRefs) > 0
                ? Number(ping.autoMaxRefs)
                : (ping.autoSupportsRefs === false ? 0 : paintCaps.autoMaxRefs),
            loraChars: Array.isArray(ping.loraChars) ? ping.loraChars : paintCaps.loraChars,
        };
    }

    /** Story Card portrait-button gating: `{ offline, refsEnabled, offReason }` (offline = painter missing). */
    function portraitRefState() {
        const caps = refCaps({ mature: false });
        let offReason = caps.offReason;
        if (!caps.refsEnabled && offReason === 'model') {
            const selected = String(store.activeSettings().paintStandardModel || 'auto').trim();
            const hasAnyRefModel = Boolean(paintCaps.autoSupportsRefs) || imageModels.standard.some(m => m?.supportsRefs);
            if (paintCaps.provider && paintCaps.provider !== 'mflux') offReason = 'provider';
            else if (paintCaps.provider === 'mflux' && (!hasAnyRefModel || !selected || selected === 'auto')) offReason = 'auto-no-ref';
            else if (!paintCaps.provider && !hasAnyRefModel) offReason = 'provider';
        }
        return { offline: Boolean(imageModels.checked && !imageModels.available), refsEnabled: caps.refsEnabled, offReason };
    }

    function getPlayerPortrait() {
        const metaPorts = store.state.session.lines.length ? store.getMeta().portraits : null;
        if (metaPorts?.player?.url) return metaPorts.player;
        return null;
    }

    /**
     * Collects `[ref: Name = url]` tags for characters explicitly named in `text`,
     * optionally resolving expression portraits matching moods in `text`.
     */
    function collectMentionedPortraitRefs(
        text,
        {
            maxExtra = 2,
            excludeNames = [],
            excludeUrls = [],
            excludeCardUid = null,
            excludeBook = '',
            includePlayer = false,
            matchMoods = false,
        } = {},
    ) {
        const cleanText = String(text || '').trim();
        if (!cleanText || maxExtra <= 0) return [];
        const seenNames = new Set((excludeNames || []).map(n => String(n || '').trim().toLowerCase()).filter(Boolean));
        const seenUrls = new Set((excludeUrls || []).map(u => String(u || '').replace(/^\/+/, '').trim()).filter(Boolean));
        const candidates = [];
        if (includePlayer) {
            const meta = store.state.session.lines.length ? store.getMeta() : {};
            const s = store.activeSettings();
            const playerName = String(meta.playerName || s.userName || '').trim();
            const playerUrl = String(getPlayerPortrait()?.url || '').replace(/^\/+/, '').trim();
            if (playerName.length >= 2 && playerUrl && !seenNames.has(playerName.toLowerCase()) && !seenUrls.has(playerUrl)) {
                if (wordBoundaryRegex([playerName], 'iu').test(cleanText)) {
                    seenNames.add(playerName.toLowerCase());
                    seenUrls.add(playerUrl);
                    candidates.push({ name: playerName, url: playerUrl, posePortraits: null, moodWords: null });
                }
            }
        }
        for (const row of allEntryRows()) {
            if (candidates.length >= maxExtra) break;
            const e = row?.entry;
            if (!e || e.disable || e.depart_type === 'location') continue;
            if (excludeCardUid !== null && Number(e.uid) === Number(excludeCardUid) && (row.book || '') === excludeBook) continue;
            const otherName = String(e.comment || '').trim();
            const otherUrl = String(getCardPortrait(e)?.url || '').replace(/^\/+/, '').trim();
            if (!otherName || otherName.length < 2 || !otherUrl || seenUrls.has(otherUrl)) continue;
            if (seenNames.has(otherName.toLowerCase())) continue;
            if (wordBoundaryRegex([otherName], 'iu').test(cleanText)) {
                seenNames.add(otherName.toLowerCase());
                seenUrls.add(otherUrl);
                candidates.push({
                    name: otherName,
                    url: otherUrl,
                    posePortraits: matchMoods ? getCardPosePortraits(e) : null,
                    moodWords: matchMoods ? (e.depart_mood_words || null) : null,
                });
            }
        }
        if (!candidates.length) return [];
        const resolved = matchMoods
            ? resolveScenePortraitRefs(cleanText, candidates, getExpressionSlots(), [], { singleFallback: candidates.length === 1 })
            : candidates;
        return resolved
            .slice(0, maxExtra)
            .map(c => formatRefTag(c.name, c.url))
            .filter(Boolean);
    }

    function buildShotCast({ passageText = '', seeText = '', priorNarration = '', seeBackground = '', mature = false, overrides = null } = {}) {
        const { session } = store.state;
        const meta = session.lines.length ? store.getMeta() : {};
        const s = store.activeSettings();
        const playerName = String(meta.playerName || s.userName || 'You').trim();
        const playerPort = getPlayerPortrait();
        return resolveShotCast({
            seeText,
            passageText,
            priorNarration,
            seeBackground,
            player: {
                name: playerName,
                looks: meta.playerLooks || '',
                portraitUrl: playerPort?.url || '',
            },
            entries: allEntryRows(),
            pictureCards: applicablePictureCards(),
            loraChars: paintCaps.loraChars,
            painterRules: currentPainterRules(),
            refCaps: refCaps({ mature }),
            overrides,
        });
    }

    /** 100% synchronous live cast & mood preview for `See` composer (0 network/LLM calls). */
    function previewNextShot({ seeText = '', mature = false, overrides = null } = {}) {
        const { session } = store.state;
        if (!session.avatar || !session.file || (imageModels.checked && !imageModels.available)) {
            return { available: false, cast: [], activeCast: [], slots: [], refCaps: refCaps({ mature }) };
        }
        const msgs = store.getMessages();
        let targetIdx = msgs.length - 1;
        while (targetIdx >= 0 && msgs[targetIdx]?.is_user) targetIdx--;
        if (targetIdx < 0) targetIdx = msgs.length - 1;
        const target = targetIdx >= 0 ? session.lines[targetIdx + 1] : null;
        const shot = buildShotCast({
            passageText: String(target?.mes || ''),
            seeText,
            mature,
            overrides,
        });
        return {
            available: true,
            ...shot,
            cast: shot.cast.map(m => ({ ...m, avatarUrl: normalizeImageUrl(m.displayPortraitUrl || m.portraitUrl) })),
        };
    }

    function buildKindMembers(picCards, entries) {
        const members = {};
        const norm = (v) => String(v || '').toLowerCase().replace(/[-\s]+/g, ' ');
        for (const card of Array.isArray(picCards) ? picCards : []) {
            if (!card || card.off || card.named) continue;
            const cardName = String(card.name || card.keys?.[0] || '').trim();
            const keys = (Array.isArray(card.keys) ? card.keys : []).map(k => norm(k).trim()).filter(k => k.length >= 2);
            if (!cardName || !keys.length) continue;
            const re = wordBoundaryRegex(keys, 'u');
            const names = [];
            for (const item of entries || []) {
                const e = item?.entry || item;
                const ename = String(e?.comment || '').trim();
                if (!ename || e?.depart_type === 'location') continue;
                // Check only appearance + opening identity/species lines so mentioning pets or other
                // creatures later in a character's biography never misclassifies them as that species.
                const hay = norm(entryIdentityText(e));
                if (hay && re.test(hay)) names.push(ename);
            }
            if (names.length) members[cardName] = [...new Set(names)];
        }
        return members;
    }

    const SEE_STOPWORDS = new Set([
        'the', 'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'near', 'next', 'beside',
        'outside', 'inside', 'behind', 'front', 'through', 'across', 'toward', 'towards', 'looking',
        'looks', 'look', 'standing', 'stands', 'stand', 'sitting', 'sits', 'sit', 'walking', 'walks',
        'holding', 'holds', 'watching', 'watches', 'staring', 'stares', 'window', 'door', 'room',
        'house', 'family', 'his', 'her', 'their', 'this', 'that', 'them', 'they', 'there', 'where',
        'when', 'while', 'about', 'around', 'against', 'above', 'below', 'between', 'after', 'before',
        'close', 'wide', 'shot', 'view', 'scene', 'show', 'showing', 'draw', 'paint', 'picture',
    ]);

    function collectSeeBackground(seeText, alreadyIncludedText) {
        const cleanSee = String(seeText || '').trim();
        if (!cleanSee) return '';
        const rawTokens = cleanSee.match(/[A-Za-z][A-Za-z'-]{2,}/g) || [];
        const terms = [...new Set(rawTokens.map(w => w.replace(/^'+|'+$/g, '').toLowerCase()))]
            .filter(w => w.length >= 3 && !SEE_STOPWORDS.has(w))
            .filter(w => !wordBoundaryRegex(w, 'iu').test(String(alreadyIncludedText || '')));
        if (!terms.length) return '';
        const termRe = wordBoundaryRegex(terms, 'iu');
        const snippets = [];
        const seen = new Set();
        const pushSnippet = (text) => {
            const clean = String(text || '').replace(/\s+/g, ' ').trim();
            if (!clean || seen.has(clean)) return;
            seen.add(clean);
            snippets.push(clean);
        };
        const meta = store.state.session.lines.length ? store.getMeta() : {};
        for (const sent of String(meta.storySummary || '').split(/(?<=[.!?])\s+|\r?\n/)) {
            if (sent && termRe.test(sent)) pushSnippet(sent);
        }
        for (const mem of (Array.isArray(meta.memories) ? meta.memories.slice(-12) : [])) {
            const txt = String(mem?.text || mem?.summary || '');
            for (const sent of txt.split(/(?<=[.!?])\s+|\r?\n/)) {
                if (sent && termRe.test(sent)) pushSnippet(sent);
            }
        }
        const recent = store.getMessages().filter(m => m && !m.is_system).slice(-45);
        for (let i = recent.length - 1; i >= 0 && snippets.length < 8; i--) {
            const mes = String(recent[i].mes || '');
            if (!termRe.test(mes)) continue;
            for (const sent of mes.split(/(?<=[.!?])\s+|\r?\n/)) {
                if (sent && termRe.test(sent)) {
                    pushSnippet(sent.slice(0, 260));
                    if (snippets.length >= 8) break;
                }
            }
        }
        return snippets.slice(0, 6).join(' ').slice(0, 1200);
    }

    /* -------------------------------------------------------------- */
    /* Image Model Catalog                                            */
    /* -------------------------------------------------------------- */
    async function refreshImageModels() {
        const lorasFile = currentPainterRules()?.lorasFile || '';
        try {
            const [data, ping] = await Promise.all([
                api.listImageModels(),
                typeof api.paintPing === 'function' ? api.paintPing(lorasFile).catch(() => null) : Promise.resolve(null),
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
            if (ping) {
                paintCaps = {
                    provider: typeof ping.provider === 'string' ? ping.provider : '',
                    autoSupportsRefs: typeof ping.autoSupportsRefs === 'boolean' ? ping.autoSupportsRefs : undefined,
                    autoMaxRefs: Number(ping.autoMaxRefs) > 0 ? Number(ping.autoMaxRefs) : 0,
                    loraChars: Array.isArray(ping.loraChars) ? ping.loraChars : [],
                };
            } else {
                paintCaps = { provider: '', autoSupportsRefs: undefined, autoMaxRefs: 0, loraChars: [] };
            }
        } catch {
            imageModels = { available: false, checked: true, standard: [], nsfw: [], defaultStandard: 'auto', defaultNsfw: '' };
            paintCaps = { provider: '', autoSupportsRefs: undefined, autoMaxRefs: 0, loraChars: [] };
        }
        return imageModels;
    }

    function resolvePainterDetailTriggers() {
        const rules = currentPainterRules();
        return Array.isArray(rules?.detailTriggers) ? rules.detailTriggers : [];
    }

    /* -------------------------------------------------------------- */
    /* Prompt Composition (Normal via LLM vs NSFW Direct Z-Image)     */
    /* -------------------------------------------------------------- */
    async function composeVisualPrompt({ passageText, seeText = '', mature = false, seeOverrides = null, guideNote = '', sourcePrompt = '', signal = null }) {
        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const picCards = applicablePictureCards();
        const targetTrim = String(passageText || '').trim();
        const cleanGuide = String(guideNote || '').replace(/\s+/g, ' ').trim().slice(0, 400);
        const combinedSeeText = [String(seeText || '').trim(), cleanGuide].filter(Boolean).join('. ');
        const hasSee = Boolean(combinedSeeText);
        const priorNarration = store.getMessages()
            .filter(m => m && !m.is_system && !m.is_user && String(m.mes || '').trim() !== targetTrim)
            .slice(-3)
            .map(m => String(m.mes || '').trim())
            .join('\n\n')
            .slice(-3600);
        const seeBackground = hasSee ? collectSeeBackground(combinedSeeText, [passageText, priorNarration].filter(Boolean).join('\n')) : '';
        const shot = buildShotCast({ passageText, seeText: combinedSeeText, priorNarration, seeBackground, mature, overrides: seeOverrides });
        const triggers = resolvePainterDetailTriggers();
        const playerName = String(store.getMeta().playerName || s.userName || 'the player').trim();

        if (mature) {
            const members = buildKindMembers(picCards, shot.matchedEntries);
            const activeCards = shownPictureCards(picCards, combinedSeeText || passageText, { members });
            const matureHints = [
                ...(activeCards.length ? activeCards : shot.matchedPicCards).map(c => c.hint).filter(Boolean),
                ...matchDetailTriggers([combinedSeeText, passageText].filter(Boolean).join(' '), triggers),
            ];
            const direct = buildDirectPrompt({
                stylePrefix: style.prefix,
                seeText: combinedSeeText,
                passage: passageText,
                looks: shot.allLooks,
                hints: matureHints,
            });
            if (!direct) throw new Error('Describe what you want to see first.');
            return { prompt: direct, slot: 'mature', refs: false, excludeNames: [], poseOverrides: {} };
        }

        // Standard mode: ask the faithful local LLM to distill a concrete visual scene description
        const sys = 'You write vivid, candid single-paragraph live-action movie still descriptions for a local illustrator. Start with the camera angle and setting, matching the camera perspective naturally to the action (for example, an over-the-shoulder or three-quarter rear angle when someone looks out a window or gazes into the distance — never force characters to stare stiffly at the camera or line up in a row). Give each visible subject a clear, natural position in the frame (left, center, right, foreground, background) so characters never blend together. Clearly convey relative size whenever tiny pets, small children, or towering figures share the frame. When a specific Focus request is given, frame ONLY that requested moment and subjects — do not insert unrelated characters from the surrounding passage. Describe only what is visibly present: subjects, concise defining physical traits (age, hair, species, size, fur or ears, muzzle/face, clothing), natural expressions, candid poses, and imperfect natural lighting. Always refer to named characters by their exact names from the story (never replace a named character with only "the man" or "the creature") so portrait references stay linked. Never write negative traits like "no tail" or "not human" — describe only what IS there. No preamble, no markdown, no refusal lecturing.';
        const activeNames = shot.activeCast.map(m => m.name);
        const cleanPrevVisual = cleanGuide ? stripRefTags(sourcePrompt).slice(0, 900) : '';
        const promptParts = [
            `Write one concise visual scene description (80–130 words) illustrating this moment. In the story, "you" is ${playerName}.`,
            String(seeText || '').trim() && `Focus specifically on (PRIMARY SHOT — show ONLY this requested moment and subjects): ${String(seeText).trim()}`,
            cleanPrevVisual && `Previous visual description (keep what already works and change only what the adjustment note asks for):\n${cleanPrevVisual}`,
            cleanGuide && `Requested adjustment (apply clearly and visibly): ${cleanGuide}`,
            seeBackground && `Relevant story context for people/places mentioned above:\n${seeBackground}`,
            passageText && (hasSee
                ? `Current passage context (use ONLY for consistent setting/lighting/clothes; omit characters not in the Focus above):\n${passageText.slice(-1400)}`
                : `Scene passage:\n${passageText.slice(-2000)}`),
            activeNames.length && `Characters in frame (refer to each by exact name): ${activeNames.join(', ')}`,
            shot.excludedNames.length && `Omit from frame: ${shot.excludedNames.join(', ')}`,
            shot.allLooks.length && `Established visual appearances (include key defining traits for each subject shown):\n${shot.allLooks.slice(0, 10).join('\n')}`,
            'Reply with ONLY the visual description paragraph.',
        ].filter(Boolean).join('\n\n');

        const raw = await runFaithfulHelper({ systemPrompt: sys, prompt: promptParts, responseLength: 360, signal });
        const declined = narratorDeclined(raw);
        if (declined) {
            throw Object.assign(new Error('The narrator declined to describe this scene. Switch on the NSFW chip in See mode to paint directly.'), { declined: true });
        }
        let body = withoutAbsent(raw || combinedSeeText || passageText.slice(0, 600)).replace(/\s+/g, ' ').trim();
        if (!body) body = String(combinedSeeText || passageText).slice(0, 500).trim();

        // Post-LLM Picture Card & detail trigger matching against the actual composed visual description (`body`):
        // guarantees species/character notes & LoRA triggers attach when shown (even via member names) and never leak when absent.
        const allEntries = allEntryRows().map(r => r.entry).filter(e => e && !e.disable);
        const members = buildKindMembers(picCards, allEntries);
        const shownCards = shownPictureCards(picCards, body, { members });
        const finalHints = [...new Set([
            ...shownCards.map(c => c.hint).filter(Boolean),
            ...matchDetailTriggers([combinedSeeText, passageText, body].filter(Boolean).join(' '), triggers),
        ])];

        // Zero-drift handoff: emit portrait ref tags and pose_overrides directly from resolveShotCast()
        // so LLM paraphrasing never drops a previewed ref or switches a locked mood.
        const useRefs = Boolean(shot.refCaps.refsEnabled && !store.state.session.tryId);
        const refs = useRefs ? shot.refTags : [];
        const combined = assemblePaintPrompt({
            stylePrefix: style.prefix,
            body,
            hints: finalHints,
            refs,
            maxLen: 2950,
        });
        return {
            prompt: combined,
            slot: 'standard',
            refs: useRefs,
            excludeNames: useRefs ? shot.excludedNames : [],
            poseOverrides: useRefs ? shot.poseOverrides : {},
        };
    }

    /* -------------------------------------------------------------- */
    /* Live Banner & Job Polling (Single Source of Truth: store.state.painting) */
    /* -------------------------------------------------------------- */
    function formatPaintBanner(status) {
        const base = PHASE_LABELS[status.phase] || 'Painting…';
        const batchTotal = Number(activeJob?.batchTotal) || 0;
        const doneInChunk = (Number(status.done) || 0) + (Array.isArray(status.failed) ? status.failed.length : 0);
        const curIdx = batchTotal > 1 ? Math.min(batchTotal - 1, (activeJob?.doneOffset || 0) + doneInChunk) : 0;
        const itemLabel = batchTotal > 1 ? (activeJob?.itemLabels?.[curIdx] || activeJob?.label || '') : (activeJob?.label || '');
        const countTag = batchTotal > 1 ? ` (${curIdx + 1} of ${batchTotal})` : '';
        const labeled = (status.phase === 'painting' || status.phase === 'queued') && (itemLabel || countTag)
            ? `${status.phase === 'queued' ? 'Queued' : 'Painting'}${itemLabel ? ` ${itemLabel}` : ''}${countTag}…`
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

    async function cancelActivePaint({ discardPartial = false } = {}) {
        if (!activeJob) return { ok: true, results: [] };
        const job = activeJob;
        activeJob = null;
        job.cancelled = true;
        if (discardPartial) job.discardOnCancel = true;
        let resolveCancel;
        job.cancelDone = new Promise(r => { resolveCancel = r; });
        try { job.controller.abort(); } catch { /* ignore */ }
        updateBanner(null);
        let cancelRes = { ok: false, results: [] };
        try {
            if (job.id) cancelRes = (await api.paintCancel?.(job.id)) || { ok: false, results: [] };
        } catch { /* ignore */ }
        if (Array.isArray(cancelRes?.results)) job.cancelResults = cancelRes.results;
        resolveCancel(cancelRes);
        reportEvent('paint', 'paint_cancelled');
        return cancelRes;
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

    async function runPaintBatch({
        items,
        onFinished = null,
        jobCtrl: existingCtrl = null,
        kind = '',
        label = '',
        ephemeral = false,
        busyKey = '',
        busySlots = null,
        silentErrors = false,
        onStart = null,
        onProgress = null,
        onChunkDone = null,
    }) {
        const empty = { results: [], failed: [], cancelled: false, error: '', unavailable: false };
        const { session } = store.state;
        if (!session.avatar || !session.file || !Array.isArray(items) || !items.length) return empty;
        if (!existingCtrl && activeJob) {
            toast('A picture is already being painted.', 'info');
            return empty;
        }
        const gen = session.generation;
        const tryId = session.tryId || '';
        const s = store.activeSettings();
        const jobCtrl = existingCtrl || new AbortController();
        const combined = anySignal([session.controller.signal, jobCtrl.signal]);
        const chunkSize = store.state.account?.isAdmin === false ? 4 : 8;
        const chunks = [];
        for (let i = 0; i < items.length; i += chunkSize) chunks.push(items.slice(i, i + chunkSize));

        const jobRef = {
            id: '',
            controller: jobCtrl,
            generation: gen,
            tryId,
            kind: kind || activeJob?.kind || '',
            label: label || activeJob?.label || '',
            batchTotal: items.length,
            doneOffset: 0,
            itemLabels: items.map(it => String(it._label || '')),
            busyKey,
            busySlots: Array.isArray(busySlots) ? [...busySlots] : [],
            ephemeral: Boolean(ephemeral),
            cancelled: false,
            discardOnCancel: false,
            cancelResults: [],
            cancelDone: null,
        };
        activeJob = jobRef;
        updateBanner({ phase: 'queued', etaSeconds: 0 });
        onStart?.();
        reportEvent('paint', 'paint_start');

        const allResults = [];
        const allFailed = [];
        const seenResultIds = new Set();
        const recordResult = (r) => {
            if (!r?.url) return;
            const rk = r.id ? `${r.id}::${r.url}` : r.url;
            if (seenResultIds.has(rk)) return;
            seenResultIds.add(rk);
            if (ephemeral) pendingStaged.add(String(r.url).replace(/^\/+/, ''));
            allResults.push(r);
        };
        let lastError = '';
        let unavailable = false;
        let toastedError = false;

        try {
            for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
                const chunk = chunks[chunkIdx];
                if (!store.isCurrent(gen) || combined.aborted || activeJob !== jobRef) break;
                const wireItems = chunk.map(({ _label, _slotKey, ...wire }) => wire);
                const started = await api.paintStart({
                    avatar: session.avatar,
                    chat: session.file,
                    character: session.character?.name || 'Depart Narrator',
                    tryId: tryId || undefined,
                    ephemeral: ephemeral ? true : undefined,
                    standardModel: s.paintStandardModel || undefined,
                    nsfwModel: s.paintNsfwModel || undefined,
                    items: wireItems,
                }, combined);

                const jobId = typeof started?.job === 'string' ? started.job : started?.job?.id;
                if (!jobId) throw new Error('Painter did not return a job id');
                if (activeJob !== jobRef || combined.aborted) break;
                jobRef.id = jobId;

                let consecutiveErrors = 0;
                let chunkFatal = false;
                while (!combined.aborted) {
                    if (globalThis.document?.hidden) {
                        await waitWhileHiddenOrDelay(0, combined, { waitForVisible: true });
                        if (!store.isCurrent(gen) || combined.aborted) break;
                        consecutiveErrors = 0;
                    }
                    let status;
                    try {
                        status = await api.paintStatus({ job: jobId, tryId }, combined);
                        consecutiveErrors = 0;
                    } catch (pollErr) {
                        if (combined.aborted) break;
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
                    if (!store.isCurrent(gen) || combined.aborted) break;
                    const chunkEnded = Boolean(status.endedAt || ['done', 'failed'].includes(status.phase));
                    const hasMoreChunks = chunkIdx < chunks.length - 1;
                    if (!(chunkEnded && hasMoreChunks)) updateBanner(status);
                    const doneInChunk = (Number(status.done) || 0) + (Array.isArray(status.failed) ? status.failed.length : 0);
                    onProgress?.({
                        done: jobRef.doneOffset + doneInChunk,
                        total: items.length,
                        etaSeconds: Number(status.etaSeconds) || 0,
                        phase: status.phase || 'painting',
                    });
                    if (chunkEnded) {
                        const chunkResults = Array.isArray(status.results) ? status.results : [];
                        const chunkFailed = Array.isArray(status.failed) ? status.failed : [];
                        for (const r of chunkResults) recordResult(r);
                        for (const f of chunkFailed) allFailed.push(f);
                        if (status.error) lastError = status.error;
                        else if (chunkFailed[0]?.message && !lastError) lastError = chunkFailed[0].message;

                        if (jobRef.busySlots.length) {
                            const doneKeys = new Set(
                                chunk.filter(it =>
                                    chunkResults.some(r => r.id && r.id === it.id)
                                    || chunkFailed.some(f => f.id && f.id === it.id),
                                ).map(it => it._slotKey).filter(Boolean),
                            );
                            if (doneKeys.size) jobRef.busySlots = jobRef.busySlots.filter(k => !doneKeys.has(k));
                        }
                        onChunkDone?.(chunkResults, chunkFailed);
                        if (!chunkResults.length && !chunkFailed.length && status.phase === 'failed') {
                            chunkFatal = true;
                        }
                        break;
                    }
                    await waitWhileHiddenOrDelay(pollMs, combined);
                }
                jobRef.id = '';
                jobRef.doneOffset += chunk.length;
                if (chunkFatal || combined.aborted || !store.isCurrent(gen)) break;
            }
        } catch (err) {
            if (!combined.aborted) {
                lastError = formatPaintError(err, 'Could not paint picture');
                reportEvent('paint', 'paint_error');
                if (err?.status === 503) {
                    unavailable = true;
                    toastedError = true;
                    notifyPainterUnavailable(err);
                } else if (!silentErrors) {
                    toastedError = true;
                    toast(lastError, 'error');
                }
            }
        } finally {
            if (jobRef.cancelDone) {
                try { await jobRef.cancelDone; } catch { /* ignore */ }
                for (const r of jobRef.cancelResults) recordResult(r);
            }
            if (activeJob === jobRef) {
                activeJob = null;
                updateBanner(null);
            }
        }

        const cancelled = Boolean(jobRef.cancelled || combined.aborted);
        if (jobRef.discardOnCancel || !store.isCurrent(gen)) {
            if (ephemeral && allResults.length) discardStaged(allResults.map(r => r.url));
            return { results: [], failed: allFailed, cancelled: true, error: lastError, unavailable };
        }
        if (onFinished && !cancelled) {
            if (allResults.length) {
                reportEvent('paint', 'paint_done');
                await onFinished(allResults, { failed: allFailed });
            } else if (!toastedError && !silentErrors) {
                const errMsg = lastError || allFailed[0]?.message || 'Painting failed';
                reportEvent('paint', 'paint_failed');
                toast(errMsg, 'error');
            }
        } else if (allResults.length) {
            reportEvent('paint', 'paint_done');
        } else if (!cancelled) {
            reportEvent('paint', 'paint_failed');
        }
        return { results: allResults, failed: allFailed, cancelled, error: lastError, unavailable };
    }

    /* -------------------------------------------------------------- */
    /* Public Painting Operations                                     */
    /* -------------------------------------------------------------- */
    async function checkPaintReady(gen) {
        if (typeof api.paintPing !== 'function') return true;
        const lorasFile = currentPainterRules()?.lorasFile || '';
        const ping = await api.paintPing(lorasFile, store.state.session.controller.signal).catch(() => null);
        if (!store.isCurrent(gen) || activeJob) return false;
        if (ping) updatePaintCapsFromPing(ping);
        if (ping?.available === false) {
            imageModels = { ...imageModels, available: false, checked: true };
            notifyPainterUnavailable(new Error(ping.problems?.[0] || 'Scene Painting is not configured yet.'));
            return false;
        }
        return true;
    }

    function canSceneTweakItem(sourceItem, effectiveMature) {
        if (store.state.session.tryId || effectiveMature) return false;
        const srcUrl = String(sourceItem?.url || '').replace(/^\/+/, '').trim();
        if (!srcUrl.startsWith('user/images/') || !/\.(?:jpe?g|png|webp)$/i.test(srcUrl)) return false;
        const caps = refCaps({ mature: false });
        return Boolean(caps.refsEnabled && caps.maxRefs > 0);
    }

    function openGuidedPaintModal(msgIndex, sourceIndex = 0) {
        if (activeJob) {
            toast('A picture is already being painted.', 'info');
            return false;
        }
        const { session } = store.state;
        const msgs = store.getMessages();
        const idx = Number.isInteger(msgIndex) ? msgIndex : msgs.length - 1;
        if (idx < 0 || idx >= msgs.length) return false;
        const target = session.lines[idx + 1];
        const mediaList = Array.isArray(target?.extra?.media) ? target.extra.media : [];
        const srcIdx = Number.isInteger(sourceIndex) && sourceIndex >= 0 && sourceIndex < mediaList.length ? sourceIndex : 0;
        const sourceItem = mediaList[srcIdx];
        if (!sourceItem || !openModal) return false;

        const effectiveMature = sourceItem.slot === 'mature';
        const allowSceneEdit = canSceneTweakItem(sourceItem, effectiveMature);
        const rawSourcePrompt = typeof sourceItem.prompt === 'string' ? sourceItem.prompt.trim() : '';
        const baseEditablePrompt = stripRefTags(rawSourcePrompt);
        let selectedMode = allowSceneEdit ? 'edit' : 'new';

        const modeToggleHtml = allowSceneEdit
            ? '<div class="dep-seg-row">'
                + '<span class="dep-muted dep-text-xs">Mode</span>'
                + '<div class="dep-seg" role="radiogroup" aria-label="Tweak mode">'
                + '<button type="button" class="dep-seg-btn is-active" data-guide-mode="edit" role="radio" aria-checked="true">Edit this picture</button>'
                + '<button type="button" class="dep-seg-btn" data-guide-mode="new" role="radio" aria-checked="false">New shot with note</button>'
                + '</div></div>'
                + '<div class="dep-muted dep-text-xs" id="guidedPaintModeHint">Keeps this composition and applies your note directly.</div>'
            : `<div class="dep-muted dep-text-xs">${
                session.tryId
                    ? 'Try mode paints a fresh shot from this scene prompt with your note (no saved portraits).'
                    : (effectiveMature
                        ? 'Mature mode paints a fresh shot from this prompt with your note.'
                        : 'Paints a fresh shot from this scene prompt with your note.')
            }</div>`;

        const aiRewriteHtml = !effectiveMature
            ? '<label class="dep-toggle-row"><span>Rewrite full prompt with story AI</span>'
                + '<input type="checkbox" id="guidedPaintRewriteAi" /></label>'
                + '<small>Optional. Uses the story model to rewrite the description; slower while the image model is warm.</small>'
            : '';

        const bodyHtml = `${modeToggleHtml}`
            + '<div class="dep-field">'
            + '<label for="guidedPaintNote">What should change?</label>'
            + '<textarea id="guidedPaintNote" name="guided_paint_note" class="dep-input" rows="3" autocomplete="off" autocapitalize="sentences" data-form-type="other" data-lpignore="true" data-1p-ignore="true" placeholder="e.g. warmer firelight, softer smile, move the lantern to the table"></textarea>'
            + '</div>'
            + '<details class="dep-studio-box">'
            + '<summary>Advanced: prompt options</summary>'
            + '<div class="dep-studio-inner">'
            + '<div class="dep-field">'
            + '<label for="guidedPaintPrompt">Scene prompt</label>'
            + '<textarea id="guidedPaintPrompt" name="guided_paint_prompt" class="dep-input" rows="4" autocomplete="off" data-form-type="other" data-lpignore="true" data-1p-ignore="true"></textarea>'
            + '<small>Editing this directly paints a new shot with your text (portrait links stay attached when allowed).</small>'
            + '</div>'
            + aiRewriteHtml
            + '</div></details>';

        let noteEl = null;
        let promptEl = null;
        let rewriteEl = null;

        const submit = (close, replaceIdx) => {
            const note = String(noteEl?.value || '').trim();
            const editedPrompt = String(promptEl?.value || '').trim();
            const promptChanged = editedPrompt !== baseEditablePrompt;
            const rewriteWithAi = Boolean(rewriteEl?.checked);
            if (!note && !promptChanged && !rewriteWithAi) {
                toast('Describe what should change, or edit the prompt in Advanced.', 'info');
                return;
            }
            const guideMode = (allowSceneEdit && selectedMode === 'edit' && !promptChanged && !rewriteWithAi) ? 'edit' : 'new';
            close();
            void paintPassage(idx, {
                replaceIndex: replaceIdx,
                sourceIndex: srcIdx,
                guideNote: note,
                guideMode,
                customPrompt: promptChanged ? editedPrompt : '',
                rewriteWithAi,
            });
        };

        return openModal({
            title: 'Tweak picture',
            bodyHtml,
            buttons: [
                { label: 'Cancel', onClick: close => close() },
                { label: 'Replace current', onClick: close => submit(close, srcIdx) },
                { label: 'Paint another (+)', primary: true, onClick: close => submit(close, null) },
            ],
            onMount: (body, { close }) => {
                noteEl = body.querySelector('#guidedPaintNote');
                promptEl = body.querySelector('#guidedPaintPrompt');
                rewriteEl = body.querySelector('#guidedPaintRewriteAi');
                const modeBtns = [...body.querySelectorAll('[data-guide-mode]')];
                const modeHint = body.querySelector('#guidedPaintModeHint');

                if (promptEl) {
                    promptEl.value = baseEditablePrompt;
                    if (!baseEditablePrompt) {
                        promptEl.placeholder = 'No saved prompt on this picture -- leave blank to compose from the passage.';
                    }
                }
                const onShortcut = (e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        submit(close, null);
                    }
                };
                noteEl?.addEventListener('keydown', onShortcut);
                promptEl?.addEventListener('keydown', onShortcut);

                const setMode = (next) => {
                    selectedMode = next === 'edit' && allowSceneEdit ? 'edit' : 'new';
                    for (const btn of modeBtns) {
                        const active = btn.dataset.guideMode === selectedMode;
                        btn.classList.toggle('is-active', active);
                        btn.setAttribute('aria-checked', active ? 'true' : 'false');
                    }
                    if (modeHint) {
                        modeHint.textContent = selectedMode === 'edit'
                            ? 'Keeps this composition and applies your note directly.'
                            : 'Paints a fresh composition steered by your note.';
                    }
                };

                for (const btn of modeBtns) {
                    btn.addEventListener('click', () => {
                        const next = btn.dataset.guideMode;
                        if (next === 'edit' && rewriteEl) rewriteEl.checked = false;
                        setMode(next);
                    });
                }
                promptEl?.addEventListener('input', () => {
                    if (selectedMode === 'edit' && promptEl.value.trim() !== baseEditablePrompt) setMode('new');
                });
                rewriteEl?.addEventListener('change', () => {
                    if (rewriteEl.checked && selectedMode === 'edit') setMode('new');
                });
            },
        });
    }

    async function paintPassage(
        msgIndex,
        {
            seeText = '',
            mature = false,
            replaceIndex = null,
            sourceIndex = null,
            seeOverrides = null,
            guided = false,
            guideNote = '',
            guideMode = '',
            customPrompt = '',
            rewriteWithAi = false,
        } = {},
    ) {
        const { session } = store.state;
        const msgs = store.getMessages();
        const idx = Number.isInteger(msgIndex) ? msgIndex : msgs.length - 1;
        if (guided) {
            const srcIdx = Number.isInteger(sourceIndex) ? sourceIndex : (Number.isInteger(replaceIndex) ? replaceIndex : 0);
            openGuidedPaintModal(idx, srcIdx);
            return;
        }
        if (activeJob) return toast('A picture is already being painted.', 'info');
        if (idx < 0 || idx >= msgs.length) {
            toast('No passage to illustrate yet.', 'info');
            return;
        }
        const target = session.lines[idx + 1];
        if (!target) return;
        const gen = session.generation;
        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const prevItem = Number.isInteger(replaceIndex) ? target.extra?.media?.[replaceIndex] : null;
        const sourceItem = prevItem || (Number.isInteger(sourceIndex) ? target.extra?.media?.[sourceIndex] : null);
        const effectiveSeeText = seeText || (sourceItem?.title && sourceItem.title !== 'Scene picture' ? sourceItem.title : '');
        const effectiveMature = mature || (seeText ? !!s.seeNsfw : sourceItem?.slot === 'mature');
        if (!(await checkPaintReady(gen))) return;
        const jobCtrl = new AbortController();
        activeJob = { id: '', controller: jobCtrl, generation: gen, tryId: session.tryId || '', kind: 'passage', label: 'scene' };

        const cleanGuideNote = String(guideNote || '').replace(/\s+/g, ' ').trim().slice(0, 400);
        const cleanCustomPrompt = String(customPrompt || '').trim();
        const rawSourcePrompt = typeof sourceItem?.prompt === 'string' ? sourceItem.prompt.trim() : '';
        const slot = effectiveMature ? 'mature' : (sourceItem?.slot === 'mature' ? 'mature' : 'standard');
        const allowSourceRefs = Boolean(slot !== 'mature' && !session.tryId && sourceItem?.refs !== false);
        const srcUrl = String(sourceItem?.url || '').replace(/^\/+/, '').trim();
        const caps = refCaps({ mature: slot === 'mature' });

        let built = null;
        if (guideMode === 'edit' && cleanGuideNote && !cleanCustomPrompt && !rewriteWithAi && canSceneTweakItem(sourceItem, slot === 'mature')) {
            const maxExtra = Math.min(2, Math.max(0, caps.maxRefs - 1));
            const extraRefs = collectMentionedPortraitRefs(cleanGuideNote, {
                maxExtra,
                excludeUrls: [srcUrl],
                includePlayer: true,
                matchMoods: true,
            });
            const editPrompt = assemblePaintPrompt({
                stylePrefix: '',
                body: cleanGuideNote,
                refs: [formatRefTag('Scene', srcUrl), ...extraRefs].filter(Boolean),
                maxLen: 2950,
            });
            const savedPrompt = rawSourcePrompt
                ? applyGuidedNoteToPrompt(rawSourcePrompt, cleanGuideNote, {
                    stylePrefix: style.prefix,
                    extraRefs,
                    stripRefs: false,
                    maxLen: 2950,
                })
                : cleanGuideNote;
            built = {
                prompt: editPrompt,
                savedPrompt,
                editMode: 'scene_tweak',
                slot: 'standard',
                refs: true,
                excludeNames: Array.isArray(sourceItem?.excludeNames) ? [...sourceItem.excludeNames] : [],
                poseOverrides: sourceItem?.poseOverrides && typeof sourceItem.poseOverrides === 'object'
                    ? { ...sourceItem.poseOverrides }
                    : {},
            };
        } else if (!rewriteWithAi && (cleanGuideNote || cleanCustomPrompt)) {
            const maxLen = slot === 'mature' ? 1990 : 2950;
            const sourceTags = allowSourceRefs ? extractRefTags(rawSourcePrompt) : [];
            const keptSourceTags = cleanCustomPrompt
                ? sourceTags.filter((tag) => {
                    const m = /^\[ref:\s*([^=[\]]+?)\s*=/i.exec(tag);
                    const tagName = m ? m[1].trim() : '';
                    return tagName && wordBoundaryRegex([tagName], 'iu').test(cleanCustomPrompt);
                })
                : sourceTags;
            const baseText = cleanCustomPrompt || stripRefTags(rawSourcePrompt);
            if (baseText) {
                const usedUrls = keptSourceTags.map((tag) => {
                    const m = /=\s*([^\]]+?)\s*\]$/.exec(tag);
                    return m ? m[1].trim() : '';
                }).filter(Boolean);
                const usedNames = keptSourceTags.map((tag) => {
                    const m = /^\[ref:\s*([^=[\]]+?)\s*=/i.exec(tag);
                    return m ? m[1].trim() : '';
                }).filter(Boolean);
                const refHeadroom = allowSourceRefs && caps.refsEnabled ? Math.max(0, caps.maxRefs - keptSourceTags.length) : 0;
                const extraRefs = refHeadroom > 0
                    ? collectMentionedPortraitRefs([cleanGuideNote, cleanCustomPrompt].filter(Boolean).join(' '), {
                        maxExtra: refHeadroom,
                        excludeNames: usedNames,
                        excludeUrls: usedUrls,
                        includePlayer: true,
                        matchMoods: true,
                    })
                    : [];
                const baseWithRefs = [baseText, ...keptSourceTags].filter(Boolean).join(' ');
                const steered = applyGuidedNoteToPrompt(baseWithRefs, cleanGuideNote, {
                    stylePrefix: style.prefix,
                    extraRefs,
                    stripRefs: !allowSourceRefs,
                    maxLen,
                });
                if (steered) {
                    built = {
                        prompt: steered,
                        savedPrompt: steered,
                        slot,
                        refs: allowSourceRefs,
                        excludeNames: allowSourceRefs && Array.isArray(sourceItem?.excludeNames) ? [...sourceItem.excludeNames] : [],
                        poseOverrides: allowSourceRefs && sourceItem?.poseOverrides && typeof sourceItem.poseOverrides === 'object'
                            ? { ...sourceItem.poseOverrides }
                            : {},
                    };
                }
            }
        } else if (!seeText && !seeOverrides && !rewriteWithAi && rawSourcePrompt) {
            // Reuse the saved visual prompt directly for + ("Paint another") and Repaint when available:
            // preserves the exact scene/See prompt (including inside a Try) and avoids waking the LLM while painter is warm.
            const reusedPrompt = allowSourceRefs ? rawSourcePrompt : stripRefTags(rawSourcePrompt).trim();
            if (reusedPrompt) {
                built = {
                    prompt: reusedPrompt,
                    slot,
                    refs: allowSourceRefs,
                    excludeNames: allowSourceRefs && Array.isArray(sourceItem.excludeNames) ? [...sourceItem.excludeNames] : [],
                    poseOverrides: allowSourceRefs && sourceItem.poseOverrides && typeof sourceItem.poseOverrides === 'object'
                        ? { ...sourceItem.poseOverrides }
                        : {},
                };
            }
        }

        if (!built) {
            updateBanner({ phase: 'composing', etaSeconds: 0 });
            const composeOpts = {
                passageText: String(target.mes || ''),
                seeText: effectiveSeeText,
                mature: effectiveMature,
                seeOverrides,
                guideNote: cleanGuideNote,
                sourcePrompt: rawSourcePrompt,
                signal: jobCtrl.signal,
            };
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
                ...(built.editMode ? { edit_mode: built.editMode } : {}),
                ...(built.excludeNames?.length ? { exclude_names: built.excludeNames } : {}),
                ...(built.poseOverrides && Object.keys(built.poseOverrides).length ? { pose_overrides: built.poseOverrides } : {}),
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
                    clearPendingFlip();
                    const item = {
                        url: r.url,
                        type: 'image',
                        title: effectiveSeeText || 'Scene picture',
                        depart: true,
                        prompt: built.savedPrompt || built.prompt,
                        seed: r.seed,
                        engine: r.engine || '',
                        slot: built.slot,
                        refs: Boolean(built.refs),
                        ...(built.excludeNames?.length ? { excludeNames: built.excludeNames } : {}),
                        ...(built.poseOverrides && Object.keys(built.poseOverrides).length ? { poseOverrides: built.poseOverrides } : {}),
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

    function clearPendingFlip() {
        if (!pendingFlip) return;
        if (pendingFlip.timer) clearTimeout(pendingFlip.timer);
        pendingFlip = null;
    }

    async function flushPendingFlip() {
        const pf = pendingFlip;
        if (!pf) return;
        pendingFlip = null;
        if (pf.timer) clearTimeout(pf.timer);
        const { gen, msgIndex, msg, savedIdx } = pf;
        if (!store.isCurrent(gen) || !msg?.extra?.media?.length) return;
        const targetIdx = msg.extra.media_index;
        if (targetIdx === savedIdx) return;
        await transactPassage(store, persistStory, msgIndex, (curMsg) => {
            if (!curMsg?.extra?.media?.length) return false;
            curMsg.extra.media_index = targetIdx;
        }, {
            targetRef: msg,
            toast,
            errorMessage: 'Could not switch picture',
            quietConflict: true,
            onRollback: () => {
                if (msg?.extra) msg.extra.media_index = savedIdx;
                onRender?.(msgIndex);
            },
        });
    }

    function flipPassageImage(msgIndex, delta) {
        const { session } = store.state;
        const msg = session.lines[msgIndex + 1];
        if (!msg?.extra?.media?.length) return Promise.resolve();
        if (pendingFlip && pendingFlip.msg !== msg) void flushPendingFlip();
        const len = msg.extra.media.length;
        const cur = Number.isInteger(msg.extra.media_index) ? msg.extra.media_index : len - 1;
        const next = (cur + delta + len) % len;
        const savedIdx = (pendingFlip && pendingFlip.msg === msg) ? pendingFlip.savedIdx : cur;
        if (pendingFlip?.timer) clearTimeout(pendingFlip.timer);
        msg.extra.media_index = next;
        onRender?.(msgIndex);
        if (next === savedIdx) {
            pendingFlip = null;
            return Promise.resolve();
        }
        const gen = session.generation;
        if (!flipSaveDelayMs) {
            pendingFlip = { gen, msgIndex, msg, savedIdx, timer: 0 };
            return flushPendingFlip();
        }
        const timer = setTimeout(() => { void flushPendingFlip(); }, flipSaveDelayMs);
        timer?.unref?.();
        pendingFlip = { gen, msgIndex, msg, savedIdx, timer };
        return Promise.resolve();
    }

    async function deletePassageImage(msgIndex, mediaIndex) {
        if (deletingImage) return;
        const { session } = store.state;
        const gen = session.generation;
        const msg = session.lines[msgIndex + 1];
        const targetItem = msg?.extra?.media?.[mediaIndex];
        if (!targetItem || deletingImages.has(targetItem)) return;
        deletingImage = true;
        deletingImages.add(targetItem);
        let removed = null;
        try {
            try {
                if (!globalThis.confirm?.('Delete this picture?')) return;
                if (!store.isCurrent(gen)) return;
                clearPendingFlip();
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
                    onRender?.(msgIndex);
                }, {
                    targetRef: msg,
                    toast,
                    errorMessage: 'Could not update story',
                    onRollback: () => onRender?.(msgIndex),
                });
                if (out.status === 'conflicted') {
                    if (lightbox.isOpen) lightbox.close();
                    onRender?.();
                    return;
                }
                if (out.status !== 'saved' || !removed) return;
                if (lightbox.isOpen) lightbox.close();
            } finally {
                deletingImage = false;
            }
            try {
                await api.deleteImage({ path: removed.url, tryId: session.tryId || '' });
            } catch (err) {
                // Story reference is already removed safely; file may be shared or missing
                toast(`Picture removed from story (${err.message})`, 'info');
                return;
            }
            toast('Picture deleted', 'ok');
        } finally {
            deletingImages.delete(targetItem);
        }
    }

    const NON_REF_MODEL_COPY = "Your image model can't paint from a reference. Set Standard image model to Auto in the AI tab.";
    const stagedKey = (bookName, cardUid) => `${String(bookName || '')}::${Number(cardUid)}`;

    function getStagedPoses(bookName, cardUid) {
        const m = stagedPoses.get(stagedKey(bookName, cardUid));
        return m ? Object.assign(Object.create(null), m) : Object.create(null);
    }

    function busyPoseKeys(bookName, cardUid) {
        return activeJob?.busyKey === stagedKey(bookName, cardUid) ? [...(activeJob.busySlots || [])] : [];
    }

    function discardStaged(urls = []) {
        const clean = [...new Set((Array.isArray(urls) ? urls : [urls]).map(u => String(u || '').replace(/^\/+/, '')).filter(Boolean))];
        for (const u of clean) pendingStaged.delete(u);
        if (clean.length) void api.paintDiscardStaged?.(clean);
    }

    function discardStagedPoses(bookName, cardUid, slotKeys = null) {
        const key = stagedKey(bookName, cardUid);
        const map = stagedPoses.get(key);
        if (!map) return;
        const keys = Array.isArray(slotKeys) ? slotKeys : Object.keys(map);
        const urls = [];
        for (const k of keys) {
            if (Object.hasOwn(map, k) && map[k]?.url) urls.push(map[k].url);
            delete map[k];
        }
        if (!Object.keys(map).length) stagedPoses.delete(key);
        if (urls.length) discardStaged(urls);
    }

    function discardStagedForCard(bookName, cardUid) {
        if (cardUid === null || cardUid === undefined || Number.isNaN(Number(cardUid))) return;
        const key = stagedKey(bookName, cardUid);
        if (activeJob?.busyKey === key) {
            void cancelActivePaint({ discardPartial: true }).then((res) => {
                const urls = (res?.results || []).map(r => r?.url).filter(Boolean);
                if (urls.length) discardStaged(urls);
            });
        }
        discardStagedPoses(bookName, cardUid);
    }

    function onSessionClear(fn) {
        if (typeof fn !== 'function') return () => {};
        sessionHooks.add(fn);
        return () => sessionHooks.delete(fn);
    }

    function resolveCardPortraitLooks(entry, { includeSpeciesCards = true } = {}) {
        const name = String(entry.comment || 'Character').trim();
        const trimTrail = (t) => String(t || '').replace(/\s+/g, ' ').replace(/[.,;:\s]+$/, '').trim();
        const cardLooks = trimTrail(entry.depart_looks);
        const identity = entryIdentityText(entry);
        // Match Picture Cards only against appearance + opening identity/species lines (never full backstory)
        // so mentioning pets or companions of another species never contaminates a solo portrait.
        const matchedPic = matchPictureCards(
            applicablePictureCards(),
            [name, identity].filter(Boolean).join('\n'),
            name,
        ).filter(c => includeSpeciesCards || c.named);
        const picLookText = matchedPic
            .map(c => trimTrail(c.line.replace(new RegExp(`^${escapeRegex(name)}:\\s*`, 'i'), '')))
            .filter(Boolean)
            .join('; ');
        // Solo portraits intentionally omit depart_scale / depart_scale_note so tiny characters fill the frame.
        const looks = [cardLooks, picLookText].filter(Boolean).join('; ')
            || trimTrail(identity);
        const hints = matchedPic.map(c => c.hint).filter(Boolean);
        return { name, looks, hints };
    }

    async function runPortraitPaint({ kind, idPrefix, name, looks, hints = [], refTagsList = [], useRefs = false, editMode = '', framing = 'chest-up', bodyOverride = '', emptyMessage, onUpdated, savePortrait }) {
        if (!looks && !bodyOverride) return toast(emptyMessage, 'info');
        const { session } = store.state;
        if (!session.avatar || !session.file) return;
        if (activeJob) return toast('A picture is already being painted.', 'info');
        const gen = session.generation;
        if (!(await checkPaintReady(gen))) return;
        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const body = bodyOverride || `${formatPortraitFraming(framing, name)}, ${looks}, neutral uncluttered background, sharp focus on face`;
        const prompt = assemblePaintPrompt({ stylePrefix: style.prefix, body, hints, refs: refTagsList, maxLen: 2950 });
        const steps = Number(s.paintSteps) > 0 ? Number(s.paintSteps) : undefined;
        const refs = Boolean(useRefs && refTagsList.length);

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
                refs,
                ...(refs && editMode ? { edit_mode: editMode } : {}),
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

    async function readImageFileAsDataUrl(file) {
        if (!file) throw new Error('Choose an image file first.');
        if (file.size > 12 * 1024 * 1024) throw new Error('Image is too large (max 12 MB).');
        if (file.type && !/^image\/(?:png|jpe?g|webp)$/i.test(file.type)) {
            throw new Error('Please choose a PNG, JPEG, or WebP image.');
        }
        if (typeof globalThis.FileReader === 'function') {
            return new Promise((resolve, reject) => {
                const reader = new globalThis.FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = () => reject(new Error('Could not read image file.'));
                reader.readAsDataURL(file);
            });
        }
        if (typeof file.arrayBuffer === 'function') {
            const bytes = new Uint8Array(await file.arrayBuffer());
            let bin = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            }
            const mime = file.type || 'image/jpeg';
            return `data:${mime};base64,${globalThis.btoa(bin)}`;
        }
        throw new Error('Image upload is not supported in this browser.');
    }

    async function uploadPortraitFile(file) {
        const data = await readImageFileAsDataUrl(file);
        const character = store.state.session.character?.name || 'Depart Narrator';
        const res = await api.uploadImage({ character, data }, store.state.session.controller.signal);
        if (!res?.url) throw new Error('Server did not return an image URL.');
        return res.url;
    }

    async function uploadCardPortrait(cardUid, file, onUpdated, { bookName = '', poseKey = '', poseLabel = '' } = {}) {
        const { session } = store.state;
        if (session.tryId) {
            toast('Exit Try to upload saved portrait photos.', 'info');
            return;
        }
        const gen = session.generation;
        const targetBookData = typeof store.getBookData === 'function' ? store.getBookData(bookName) : session.bookData;
        const entry = targetBookData?.entries?.[cardUid];
        if (!entry) return;
        let url = '';
        try {
            url = await uploadPortraitFile(file);
        } catch (err) {
            if (store.isCurrent(gen)) toast(err?.message || 'Could not upload portrait', 'error');
            return;
        }
        if (!store.isCurrent(gen)) {
            api.deleteImage?.({ path: url })?.catch?.(() => {});
            return;
        }
        const rec = { url, uploaded: true, ...(poseLabel ? { label: poseLabel } : {}), createdAt: Date.now() };
        let oldUrl = '';
        await commitPaintedImage({
            newUrl: url,
            tryId: '',
            save: () => transactBookEntry(store, persistBook, cardUid, (entries) => {
                const targetEntry = (entries[cardUid] ||= entry);
                if (poseKey) {
                    targetEntry.depart_pose_portraits ||= {};
                    oldUrl = targetEntry.depart_pose_portraits[poseKey]?.url || '';
                    targetEntry.depart_pose_portraits[poseKey] = rec;
                } else {
                    oldUrl = getCardPortrait(targetEntry)?.url || '';
                    targetEntry.depart_portrait = rec;
                }
            }, { bookName, toast, errorMessage: 'Could not save portrait' }),
            getReplacedUrl: () => oldUrl,
            onConflicted: () => onUpdated?.(),
            onSaved: () => {
                toast(poseLabel ? `${poseLabel} photo saved` : 'Portrait photo saved', 'ok');
                onUpdated?.();
            },
        });
    }

    async function removeCardPortrait(cardUid, onUpdated, { bookName = '', poseKey = '' } = {}) {
        const { session } = store.state;
        const isExtra = Boolean(bookName && bookName !== session.book);
        if (isExtra && session.tryId) {
            toast('Shared Story Card books are read-only inside a Try.', 'info');
            return;
        }
        let oldUrl = '';
        const out = await transactBookEntry(store, persistBook, cardUid, (entries) => {
            const targetEntry = entries[cardUid];
            if (!targetEntry) return false;
            if (poseKey) {
                oldUrl = targetEntry.depart_pose_portraits?.[poseKey]?.url || '';
                if (!oldUrl) return false;
                delete targetEntry.depart_pose_portraits[poseKey];
                if (!Object.keys(targetEntry.depart_pose_portraits).length) delete targetEntry.depart_pose_portraits;
            } else {
                oldUrl = getCardPortrait(targetEntry)?.url || '';
                if (!oldUrl) return false;
                delete targetEntry.depart_portrait;
            }
        }, { bookName, toast, errorMessage: 'Could not remove portrait' });
        if (out.status === 'conflicted') { onUpdated?.(); return; }
        if (out.status !== 'saved') return;
        if (oldUrl) api.deleteImage?.({ path: oldUrl, tryId: session.tryId || '' })?.catch?.(() => {});
        toast(poseKey ? 'Expression portrait removed' : 'Portrait removed', 'ok');
        onUpdated?.();
    }

    async function paintPosePortrait(cardUid, poseSlot, onUpdated, { bookName = '' } = {}) {
        const { session } = store.state;
        if (session.tryId) {
            toast(TRY_PORTRAIT_COPY, 'info');
            return;
        }
        const entry = getBookEntry(bookName, cardUid);
        if (!entry || !poseSlot?.key) return;
        const basePort = getCardPortrait(entry);
        if (!basePort?.url) {
            toast('Paint or upload a portrait first.', 'info');
            return;
        }
        const name = String(entry.comment || 'Character').trim();
        const baseUrl = String(basePort.url).replace(/^\/+/, '');
        const cues = String(entry.depart_expression_cues || '').replace(/\s+/g, ' ').trim();
        const body = `${formatPortraitFraming('chest-up', name)}, ${poseSlot.paintPrompt || poseSlot.label}${cues ? `, ${cues}` : ''}, neutral uncluttered background, sharp focus on face`;
        await runPortraitPaint({
            kind: 'pose-portrait',
            idPrefix: `pose-${cardUid}-${poseSlot.key}`,
            name: `${name} (${poseSlot.label})`,
            looks: poseSlot.paintPrompt || poseSlot.label,
            bodyOverride: body,
            refTagsList: [formatRefTag(name, baseUrl)].filter(Boolean),
            useRefs: true,
            editMode: 'pose',
            emptyMessage: 'Add a base portrait first.',
            onUpdated,
            savePortrait: (rec, setOldUrl) => transactBookEntry(store, persistBook, cardUid, (entries) => {
                const targetEntry = (entries[cardUid] ||= entry);
                targetEntry.depart_pose_portraits ||= {};
                setOldUrl(targetEntry.depart_pose_portraits[poseSlot.key]?.url || '');
                targetEntry.depart_pose_portraits[poseSlot.key] = { ...rec, label: poseSlot.label };
            }, { bookName, toast, errorMessage: 'Could not save expression portrait' }),
        });
    }

    async function commitStagedPortraits({ cardUid, bookName = '', picks = [], discardUrls = [] } = {}) {
        const { session } = store.state;
        if (session.tryId) {
            toast(TRY_PORTRAIT_COPY, 'info');
            return { status: 'blocked' };
        }
        const isExtra = Boolean(bookName && bookName !== session.book);
        if (isExtra && session.tryId) {
            toast('Shared Story Card books are read-only inside a Try.', 'info');
            return { status: 'blocked' };
        }
        const gen = session.generation;
        const cleanPicks = (Array.isArray(picks) ? picks : []).filter(p => p?.url);
        if (!cleanPicks.length) return { status: 'noop' };
        const keepUrls = cleanPicks.map(p => String(p.url).replace(/^\/+/, ''));
        const dropUrls = (Array.isArray(discardUrls) ? discardUrls : []).map(u => String(u || '').replace(/^\/+/, '')).filter(Boolean);

        let res;
        try {
            res = await api.paintCommitStaged({
                keepUrls,
                discardUrls: dropUrls,
                avatar: session.avatar || '',
                chat: session.file || '',
            }, session.controller.signal);
        } catch (err) {
            toast(formatPaintError(err, 'Could not save portrait'), 'error');
            return { status: 'error' };
        }
        for (const u of [...keepUrls, ...dropUrls]) pendingStaged.delete(u);
        const committed = res?.committed || {};
        const diskFor = (u) => committed[u] || committed[`/${u}`] || '';
        const resolved = cleanPicks.map((p, idx) => ({ ...p, diskUrl: diskFor(keepUrls[idx]) }));
        const diskUrls = resolved.map(p => p.diskUrl).filter(Boolean);
        const cleanupDisk = () => {
            for (const u of diskUrls) api.deleteImage?.({ path: u, tryId: '' })?.catch?.(() => {});
        };
        if (resolved.some(p => !p.diskUrl)) {
            cleanupDisk();
            toast('Staged portrait expired — please paint again.', 'error');
            return { status: 'error', consumed: true };
        }
        if (!store.isCurrent(gen)) {
            cleanupDisk();
            return { status: 'stale', consumed: true };
        }
        const replacedOldUrls = [];
        const entryFallback = getBookEntry(bookName, cardUid);
        const out = await transactBookEntry(store, persistBook, cardUid, (entries) => {
            const targetEntry = (entries[cardUid] ||= entryFallback);
            if (!targetEntry) return false;
            replacedOldUrls.length = 0;
            for (const p of resolved) {
                const rec = {
                    url: p.diskUrl,
                    ...(p.prompt ? { prompt: p.prompt } : {}),
                    ...(p.seed !== undefined ? { seed: p.seed } : {}),
                    ...(p.slotKey && p.label ? { label: p.label } : {}),
                    createdAt: Date.now(),
                };
                if (p.slotKey) {
                    targetEntry.depart_pose_portraits ||= {};
                    const old = Object.hasOwn(targetEntry.depart_pose_portraits, p.slotKey)
                        ? (targetEntry.depart_pose_portraits[p.slotKey]?.url || '')
                        : '';
                    if (old) replacedOldUrls.push(old);
                    targetEntry.depart_pose_portraits[p.slotKey] = rec;
                } else {
                    const old = getCardPortrait(targetEntry)?.url || '';
                    if (old) replacedOldUrls.push(old);
                    targetEntry.depart_portrait = rec;
                }
            }
        }, { bookName, toast, errorMessage: 'Could not save portrait' });

        if (out.status !== 'saved') {
            cleanupDisk();
            return { ...out, consumed: true };
        }
        const keptSet = new Set(diskUrls);
        for (const old of replacedOldUrls) {
            if (old && !keptSet.has(old)) api.deleteImage?.({ path: old, tryId: '' })?.catch?.(() => {});
        }
        // Clear any superseded staged pose entry (e.g. after chaining Tweak… on an unkept .is-new tile).
        const sKey = stagedKey(bookName, cardUid);
        const sMap = stagedPoses.get(sKey);
        if (sMap) {
            const handled = new Set([...keepUrls, ...dropUrls]);
            const extraDiscard = [];
            for (const p of resolved) {
                if (!p.slotKey || !Object.hasOwn(sMap, p.slotKey)) continue;
                const staleUrl = String(sMap[p.slotKey]?.url || '').replace(/^\/+/, '');
                if (staleUrl && !handled.has(staleUrl)) extraDiscard.push(staleUrl);
                delete sMap[p.slotKey];
            }
            if (!Object.keys(sMap).length) stagedPoses.delete(sKey);
            if (extraDiscard.length) discardStaged(extraDiscard);
        }
        return out;
    }

    async function keepStagedPoses(cardUid, slotKeys, onUpdated, { bookName = '' } = {}) {
        const key = stagedKey(bookName, cardUid);
        const map = stagedPoses.get(key);
        if (!map) return;
        const keys = (Array.isArray(slotKeys) ? slotKeys : [slotKeys]).filter(k => Object.hasOwn(map, k) && map[k]?.url);
        if (!keys.length) return;
        const picks = keys.map(k => ({
            slotKey: k,
            label: map[k].label || '',
            url: map[k].url,
            prompt: map[k].prompt || '',
            seed: map[k].seed,
        }));
        const out = await commitStagedPortraits({ cardUid, bookName, picks });
        if (out?.status === 'saved' || out?.status === 'conflicted' || out?.consumed) {
            const liveMap = stagedPoses.get(key);
            if (liveMap) {
                for (const k of keys) delete liveMap[k];
                if (!Object.keys(liveMap).length) stagedPoses.delete(key);
            }
            if (out.status === 'saved') {
                toast(picks.length === 1 ? `${shortSlotLabel(picks[0].label || picks[0].slotKey)} updated` : `Saved ${picks.length} expression portraits`, 'ok');
            }
            onUpdated?.();
        }
    }

    async function paintMissingExpressions(cardUid, slots, onUpdated, { bookName = '' } = {}) {
        const empty = { results: [], failed: [], cancelled: false };
        const { session } = store.state;
        if (session.tryId) {
            toast(TRY_PORTRAIT_COPY, 'info');
            return empty;
        }
        const entry = getBookEntry(bookName, cardUid);
        const basePort = getCardPortrait(entry);
        if (!entry || !basePort?.url) {
            toast('Paint or upload a portrait first.', 'info');
            return empty;
        }
        const slotList = (Array.isArray(slots) ? slots : [slots]).filter(s => s?.key);
        if (!slotList.length) return empty;
        if (activeJob) {
            toast('A picture is already being painted.', 'info');
            return empty;
        }
        const gen = session.generation;
        if (!(await checkPaintReady(gen))) return empty;
        const refSt = portraitRefState();
        if (!refSt.refsEnabled) {
            toast(describeRefOffReason(refSt.offReason, NON_REF_MODEL_COPY), 'info');
            return empty;
        }
        const key = stagedKey(bookName, cardUid);
        discardStagedPoses(bookName, cardUid, slotList.map(s => s.key));

        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const steps = Number(s.paintSteps) > 0 ? Number(s.paintSteps) : undefined;
        const name = String(entry.comment || 'Character').trim();
        const baseUrl = String(basePort.url).replace(/^\/+/, '');
        const cues = String(entry.depart_expression_cues || '').replace(/\s+/g, ' ').trim();
        const stamp = Date.now().toString(36);
        const itemById = new Map();
        const items = slotList.map((slot, idx) => {
            const body = `${formatPortraitFraming('chest-up', name)}, ${slot.paintPrompt || slot.label}${cues ? `, ${cues}` : ''}, neutral uncluttered background, sharp focus on face`;
            const prompt = assemblePaintPrompt({ stylePrefix: style.prefix, body, refs: [formatRefTag(name, baseUrl)].filter(Boolean), maxLen: 2950 });
            const id = `pose-${cardUid}-${slot.key}-${stamp}-${idx}`;
            const item = {
                id,
                _slotKey: slot.key,
                _label: shortSlotLabel(slot.label),
                prompt,
                width: 768,
                height: 1024,
                ...(steps !== undefined ? { steps } : {}),
                slot: 'standard',
                refs: true,
                edit_mode: 'pose',
            };
            itemById.set(id, { slot, prompt });
            return item;
        });

        const ensureMap = () => {
            let map = stagedPoses.get(key);
            if (!map) { map = Object.create(null); stagedPoses.set(key, map); }
            return map;
        };
        const out = await runPaintBatch({
            items,
            ephemeral: true,
            kind: 'pose-portrait',
            label: `${name} expressions`,
            busyKey: key,
            busySlots: slotList.map(sl => sl.key),
            silentErrors: true,
            onStart: () => onUpdated?.(),
            onChunkDone: (chunkRes) => {
                if (!store.isCurrent(gen) || !chunkRes.length) return;
                const map = ensureMap();
                for (const r of chunkRes) {
                    const meta = itemById.get(r.id);
                    if (meta && r.url) {
                        map[meta.slot.key] = { url: r.url, prompt: meta.prompt, seed: r.seed, label: meta.slot.label };
                    }
                }
                onUpdated?.();
            },
        });
        if (!store.isCurrent(gen)) return out;

        const map = ensureMap();
        let gotCount = 0;
        for (const r of out.results) {
            const meta = itemById.get(r.id);
            if (meta && r.url) {
                map[meta.slot.key] = { url: r.url, prompt: meta.prompt, seed: r.seed, label: meta.slot.label };
                gotCount++;
            }
        }
        let failCount = 0;
        if (gotCount > 0 && !out.cancelled) {
            for (const f of out.failed) {
                const meta = itemById.get(f.id);
                if (meta && !map[meta.slot.key]?.url) {
                    map[meta.slot.key] = { failed: true, message: f.message || 'Painting failed' };
                    failCount++;
                }
            }
        }
        if (!Object.keys(map).length) stagedPoses.delete(key);

        if (out.cancelled) {
            if (gotCount > 0) toast(`Stopped — ${gotCount} new expression${gotCount === 1 ? '' : 's'} ready to review`, 'info');
        } else if (gotCount === 0) {
            if (!out.unavailable) toast(out.error || out.failed[0]?.message || 'Could not paint expression portrait', 'error');
        } else if (failCount > 0) {
            toast(`Painted ${gotCount} of ${slotList.length} — tap the red tile to retry`, 'info');
        } else {
            toast(gotCount === 1 ? `${shortSlotLabel(slotList[0].label)} ready to review` : `${gotCount} new expressions ready to review`, 'ok');
        }
        onUpdated?.();
        return out;
    }

    async function paintPortraitVariants({
        cardUid,
        bookName = '',
        slot = null,
        source = null,
        mode = 'tweak',
        request = '',
        count = 1,
        framing = 'chest-up',
        onProgress = null,
    } = {}) {
        const empty = { results: [], failed: [], cancelled: false };
        const { session } = store.state;
        if (session.tryId) {
            toast(TRY_PORTRAIT_COPY, 'info');
            return empty;
        }
        const entry = getBookEntry(bookName, cardUid);
        if (!entry || !source?.url) return empty;
        if (activeJob) {
            toast('A picture is already being painted.', 'info');
            return empty;
        }
        const gen = session.generation;
        if (!(await checkPaintReady(gen))) return empty;
        const caps = refCaps({ mature: false });
        const refSt = portraitRefState();
        if (!refSt.refsEnabled) {
            toast(describeRefOffReason(refSt.offReason, NON_REF_MODEL_COPY), 'info');
            return empty;
        }
        const editMode = mode === 'derive' ? 'derive' : 'tweak';
        const s = store.activeSettings();
        const style = PAINT_STYLES[s.paintStyle] || PAINT_STYLES.cinematic;
        const steps = Number(s.paintSteps) > 0 ? Number(s.paintSteps) : undefined;
        const { name, looks, hints } = resolveCardPortraitLooks(entry, { includeSpeciesCards: editMode !== 'derive' });
        const refOwner = String(source.owner || name).trim() || name;
        const srcUrl = String(source.url).replace(/^\/+/, '');
        const cleanReq = String(request || '').replace(/\s+/g, ' ').replace(/[.,;:\s]+$/, '').trim().slice(0, 300);
        const framed = formatPortraitFraming(framing, name);
        let body;
        if (editMode === 'derive') {
            body = [framed, cleanReq, looks].filter(Boolean).join(', ') + ', neutral uncluttered background, sharp focus on face';
        } else {
            const slotClause = slot?.label ? (slot.paintPrompt || slot.label) : '';
            body = [cleanReq, slotClause, framed].filter(Boolean).join(', ');
        }
        // In Tweak mode, if the user explicitly names another character who has a portrait (e.g. "younger like Pipkin"),
        // attach their portrait as a secondary visual reference right after the primary portrait being edited.
        const extraRefTags = (editMode === 'tweak' && cleanReq && caps.maxRefs > 1)
            ? collectMentionedPortraitRefs(cleanReq, {
                maxExtra: Math.min(2, caps.maxRefs - 1),
                excludeNames: [refOwner, name],
                excludeUrls: [srcUrl],
                excludeCardUid: cardUid,
                excludeBook: bookName,
            })
            : [];
        const prompt = assemblePaintPrompt({
            stylePrefix: editMode === 'tweak' ? '' : style.prefix,
            body,
            hints: editMode === 'derive' ? hints : [],
            refs: [formatRefTag(refOwner, srcUrl), ...extraRefTags].filter(Boolean),
            maxLen: 2950,
        });
        const total = count === 3 ? 3 : 1;
        const stamp = Date.now().toString(36);
        const usedSeeds = new Set();
        const items = Array.from({ length: total }, (_, idx) => {
            let seed = Math.floor(Math.random() * 2 ** 31);
            while (usedSeeds.has(seed)) seed = (seed + 1) % 2 ** 31;
            usedSeeds.add(seed);
            return {
                id: `${editMode}-${cardUid}-${stamp}-${idx}`,
                _label: total > 1 ? `version ${idx + 1}` : (editMode === 'derive' ? name : `${name} tweak`),
                prompt,
                seed,
                width: 768,
                height: 1024,
                ...(steps !== undefined ? { steps } : {}),
                slot: 'standard',
                refs: true,
                edit_mode: editMode,
            };
        });

        const out = await runPaintBatch({
            items,
            ephemeral: true,
            kind: editMode,
            label: editMode === 'derive' ? `${name} from ${refOwner}` : `${name} tweak`,
            silentErrors: true,
            onProgress,
        });
        const results = out.results.map(r => ({ ...r, prompt }));
        if (!out.cancelled && !results.length && !out.unavailable) {
            toast(out.error || out.failed[0]?.message || 'Could not paint portrait', 'error');
        }
        return { ...out, results };
    }

    async function uploadPlayerPortrait(file, onUpdated) {
        const { session } = store.state;
        if (!session.lines.length) return;
        if (session.tryId) {
            toast('Exit Try to upload a saved player portrait.', 'info');
            return;
        }
        const gen = session.generation;
        let url = '';
        try {
            url = await uploadPortraitFile(file);
        } catch (err) {
            if (store.isCurrent(gen)) toast(err?.message || 'Could not upload portrait', 'error');
            return;
        }
        if (!store.isCurrent(gen)) {
            api.deleteImage?.({ path: url })?.catch?.(() => {});
            return;
        }
        const rec = { url, uploaded: true, createdAt: Date.now() };
        let oldUrl = '';
        await commitPaintedImage({
            newUrl: url,
            tryId: '',
            save: () => transactMeta(store, persistStory, (curMeta) => {
                curMeta.portraits ||= {};
                oldUrl = curMeta.portraits.player?.url || '';
                curMeta.portraits.player = rec;
            }, { toast, errorMessage: 'Could not save portrait' }),
            getReplacedUrl: () => oldUrl,
            onConflicted: () => onUpdated?.(),
            onSaved: () => {
                toast('Player portrait saved', 'ok');
                onUpdated?.();
            },
        });
    }

    async function removePlayerPortrait(onUpdated) {
        const { session } = store.state;
        if (!session.lines.length) return;
        let oldUrl = '';
        const out = await transactMeta(store, persistStory, (curMeta) => {
            oldUrl = curMeta.portraits?.player?.url || '';
            if (!oldUrl) return false;
            delete curMeta.portraits.player;
            if (!Object.keys(curMeta.portraits).length) delete curMeta.portraits;
        }, { toast, errorMessage: 'Could not remove portrait' });
        if (out.status === 'conflicted') { onUpdated?.(); return; }
        if (out.status !== 'saved') return;
        if (oldUrl) api.deleteImage?.({ path: oldUrl, tryId: session.tryId || '' })?.catch?.(() => {});
        toast('Player portrait removed', 'ok');
        onUpdated?.();
    }

    async function paintPortrait(cardUid, onUpdated, { bookName = '' } = {}) {
        const { session } = store.state;
        const isExtra = Boolean(bookName && bookName !== session.book);
        if (isExtra && session.tryId) {
            toast('Shared Story Card books are read-only inside a Try.', 'info');
            return;
        }
        const entry = getBookEntry(bookName, cardUid);
        if (!entry) return;
        const { name, looks, hints } = resolveCardPortraitLooks(entry);
        await runPortraitPaint({
            kind: 'portrait',
            idPrefix: `portrait-${cardUid}`,
            name,
            looks,
            hints,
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
        clearPendingFlip();
        for (const fn of [...sessionHooks]) {
            try { fn(); } catch { /* ignore */ }
        }
        const urls = new Set(pendingStaged);
        for (const map of stagedPoses.values()) {
            for (const v of Object.values(map)) {
                if (v?.url) urls.add(String(v.url).replace(/^\/+/, ''));
            }
        }
        stagedPoses.clear();
        pendingStaged.clear();
        paintCaps = { ...paintCaps, loraChars: [] };
        if (urls.size) void api.paintDiscardStaged?.([...urls]);
        void cancelActivePaint({ discardPartial: true }).then((res) => {
            const extra = (res?.results || []).map(r => r?.url).filter(Boolean);
            if (extra.length) discardStaged(extra);
        });
        updateBanner(null);
        lightbox.close();
    }

    return {
        PAINT_STYLES,
        get imageModels() { return imageModels; },
        get isPainting() { return !!activeJob; },
        get lightboxOpen() { return lightbox.isOpen; },
        refreshImageModels,
        previewNextShot,
        portraitRefState,
        paintPassage,
        openGuidedPaintModal,
        flipPassageImage,
        flushPendingFlip,
        deletePassageImage,
        paintPortrait,
        paintPosePortrait,
        paintMissingExpressions,
        paintPortraitVariants,
        commitStagedPortraits,
        keepStagedPoses,
        getStagedPoses,
        busyPoseKeys,
        discardStaged,
        discardStagedPoses,
        discardStagedForCard,
        onSessionClear,
        uploadCardPortrait,
        removeCardPortrait,
        paintPlayerPortrait,
        uploadPlayerPortrait,
        removePlayerPortrait,
        getCardPortrait,
        getCardPosePortraits,
        getExpressionSlots,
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
