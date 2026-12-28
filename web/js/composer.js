/**
 * Sentence Tokens Composer:
 *   Typing box: [ > You say flirtatiously, "Is that an invitation? ]
 *   Footer row: [ × ] [ Say ▾ ] [ Flirty ▾ ] [ ↔ Banter ▾ ]     [ Go ]
 *   Picker row: [ ← ] [ Do · Say · Cue · See | Ideas · Later · Try ]
 *
 * - Zero popovers, 0px added height above the iOS keyboard, never collides with the header.
 * - Tapping any token swaps the 34px footer in place into a horizontal picker strip.
 * - Exchange is merged directly into Say as an orthogonal sticky vibe (`↔ Off` → single reply;
 *   `↔ Natural / Banter / Slow burn / Open up / Push back / Truce` → multi-beat exchange).
 * - Tone is one-shot (resets to Natural after Go); Exchange vibe stays sticky until set Off.
 * - Without a mode selected (or after tapping the active mode OFF), Go runs Continue in 1 tap.
 */
import { formatInput, sayLeadFor } from '../../shared/lib/text.js';
import { orderExpressionSlots } from '../../shared/lib/pictures.js';
import { html, raw, setHtml } from './html.js';
import { normalizeImageUrl } from './painter.js';
import { DESKTOP_DOCK_BP } from './shortcuts.js';
import { isAppLocked } from './gate-ui.js';
import { EXCHANGE_VIBES, SAY_TONES } from '../../shared/prompt-presets.mjs';

const MODES = [
    ['do', 'Do'],
    ['say', 'Say'],
    ['cue', 'Cue'],
    ['see', 'See'],
];

const MODE_META = {
    '':   { label: 'Mode', placeholder: 'Write, or tap Go to continue…' },
    do:   { label: 'Do',   placeholder: 'What do you do?' },
    say:  { label: 'Say',  placeholder: 'What do you say?' },
    cue:  { label: 'Cue',  placeholder: 'Guide what happens next…' },
    see:  { label: 'See',  placeholder: 'Optional scene details…' },
};

const CORE_TONES = SAY_TONES.filter(t => t.tier === 'core');
const MORE_TONES = SAY_TONES.filter(t => t.tier === 'more');
const MORE_TONE_KEYS = new Set(MORE_TONES.map(t => t.key));
const TONE_LABELS = new Map(SAY_TONES.map(t => [t.key, t.label]));
const VIBE_LABELS = new Map(EXCHANGE_VIBES.map(v => [v.key, v.label]));

const LATER_CHOICES = [
    'A little later',
    'That evening',
    'The next morning',
    'A week later',
];

const REFS_OFF_COPY = {
    try: 'Portraits off in a Try',
    nsfw: 'Portraits off with NSFW on',
    model: 'Portraits off for this picture model',
};

function shortMoodLabel(label) {
    return String(label || '').split(' / ')[0].trim();
}

function renderAvatarXs(url, name) {
    const clean = normalizeImageUrl(url);
    if (clean) return html`<img class="dep-avatar-xs" src="${clean}" alt="" />`;
    const initial = String(name || '?').trim().charAt(0).toUpperCase() || '?';
    return html`<span class="dep-avatar-xs" aria-hidden="true">${initial}</span>`;
}

export function createComposer({
    els,
    store,
    viewport,
    onPreviewSeeShot = null,
    onSubmit,
    onContinue,
    onRetry,
    onRetryNote,
    onExtend,
    onCompareVersions,
    onStop,
    onStartTry,
    onRequestIdeas,
    onRequestExpand,
    onTimeSkip,
    onPersistSettings,
}) {
    let activeStrip = ''; // '' | 'mode' | 'tone' | 'vibe' | 'later' | 'ideas' | 'cast' | 'cast-mood'
    let moreTones = false;
    let ideaItems = null;
    let ideasInFlight = false;
    let retryMenuOpen = false;
    let retryHoldTimer = 0;
    let suppressNextRetryClick = false;
    let lastActiveMode = 'do';
    let lastRenderedMode = '';
    let lastStripSig = '';
    let lastCastTokenSig = '';
    let lastLeadText = '';
    let draftSaveTimer = 0;
    let seeDebounceTimer = 0;
    let seeOverrides = { excluded: new Set(), moods: {} };
    let activeCastKey = '';
    let lastSeePreview = undefined;
    let lastSessionGen = store.state.session.generation;
    let resizeRaf = 0;
    let lastHeight = 52;
    let lastTextLen = 0;
    let renderedHasDraft = false;
    const isTurnBusy = () => Boolean(store.state.generating.active || store.state.generating.submitting);
    const hasSeeOverrides = () => seeOverrides.excluded.size > 0 || Object.keys(seeOverrides.moods).length > 0;
    const leadWidthCache = new Map();
    globalThis.document?.fonts?.ready?.then?.(() => { leadWidthCache.clear(); });

    function clearSeeOverrides() {
        seeOverrides = { excluded: new Set(), moods: {} };
        activeCastKey = '';
        if (activeStrip === 'cast' || activeStrip === 'cast-mood') activeStrip = '';
    }

    function cancelSeeDebounce() {
        if (!seeDebounceTimer) return;
        clearTimeout(seeDebounceTimer);
        seeDebounceTimer = 0;
    }

    store.subscribe?.(['session'], () => {
        lastSessionGen = store.state.session.generation;
        cancelSeeDebounce();
        clearSeeOverrides();
        lastSeePreview = undefined;
    });

    function computeSeePreview(mature) {
        if (typeof onPreviewSeeShot !== 'function') {
            lastSeePreview = null;
            return null;
        }
        const rawPreview = onPreviewSeeShot({
            seeText: els.input?.value || '',
            mature: !!mature,
            overrides: { excluded: new Set(seeOverrides.excluded), moods: { ...seeOverrides.moods } },
        });
        lastSeePreview = (rawPreview && rawPreview.available !== false && Array.isArray(rawPreview.cast)) ? rawPreview : null;
        return lastSeePreview;
    }

    function memberAvatarUrl(m) {
        if (!m || m.excluded || seeOverrides.excluded.has(m.key)) return '';
        return m.avatarUrl || m.displayPortraitUrl || m.resolvedUrl || m.portraitUrl || '';
    }

    function memberAutoSlot(m, slotsByKey) {
        if (!m) return null;
        const key = m.autoPoseKey || '';
        if (!key) return null;
        return slotsByKey.get(key) || (m.autoPoseLabel ? { key, label: m.autoPoseLabel } : null);
    }

    function memberOverrideKey(m) {
        return (m && Object.hasOwn(seeOverrides.moods, m.key)) ? seeOverrides.moods[m.key] : '';
    }

    function measureLeadWidth(leadEl, lead) {
        const s = store.activeSettings();
        const font = s.font || 'book';
        const scale = s.fontScale || 1;
        const viewportWidth = globalThis.innerWidth || 0;
        const key = `${lead}|${font}|${scale}|${viewportWidth}`;
        if (leadWidthCache.has(key)) return leadWidthCache.get(key);
        const w = leadEl.getBoundingClientRect?.().width || leadEl.offsetWidth || 0;
        if (w > 0) {
            if (leadWidthCache.size >= 64) leadWidthCache.clear();
            leadWidthCache.set(key, w);
        }
        return w;
    }

    function flushDraftSave() {
        if (!draftSaveTimer) return;
        clearTimeout(draftSaveTimer);
        draftSaveTimer = 0;
        store.saveDraft(store.state.draftText);
    }

    function scheduleDraftSave(val) {
        store.state.draftText = String(val ?? '');
        if (store.state.session.tryId) return;
        clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(() => {
            draftSaveTimer = 0;
            store.saveDraft(store.state.draftText);
        }, 400);
    }

    function lastNarratorInfo() {
        const lines = store.state.session.lines;
        let sawUser = false;
        for (let i = lines.length - 1; i >= 1; i--) {
            const m = lines[i];
            if (!m || m.is_system) continue;
            if (m.is_user) {
                sawUser = true;
                continue;
            }
            return { index: i - 1, isLast: !sawUser, swipes: Array.isArray(m.swipes) ? m.swipes.length : 1 };
        }
        return null;
    }

    function currentMode() {
        const raw = store.activeSettings().mode;
        if (raw === 'talk') return 'say';
        if (raw === 'direct' || raw === 'story') return 'cue';
        if (raw === '') return '';
        return raw || '';
    }

    function autoSize(force = false) {
        if (resizeRaf && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(resizeRaf);
            resizeRaf = 0;
        }
        const ta = els.input;
        if (!ta) return;
        const val = ta.value || '';
        const len = val.length;
        if (len === 0) {
            if (force || lastHeight !== 52) {
                ta.style.height = '52px';
                lastHeight = 52;
            }
            lastTextLen = 0;
            return;
        }
        const mayShrink = force || (lastHeight > 52 && len < lastTextLen);
        if (mayShrink) ta.style.height = 'auto';
        const sh = ta.scrollHeight;
        const next = Math.min(136, Math.max(52, sh || 52));
        if (mayShrink || next !== lastHeight) {
            ta.style.height = `${next}px`;
            lastHeight = next;
        }
        lastTextLen = len;
    }

    function scheduleAutoSize() {
        if (resizeRaf) return;
        if (typeof globalThis.requestAnimationFrame === 'function') {
            resizeRaf = globalThis.requestAnimationFrame(() => {
                resizeRaf = 0;
                autoSize(false);
            });
        } else {
            autoSize(false);
        }
    }

    function syncGrammarLead(mode, hasDraft) {
        const mirrorEl = els.composerMirror;
        const leadEl = els.composerLead;
        const mirrorTextEl = els.composerMirrorText;
        const trailEl = els.composerTrail;
        const ta = els.input;
        if (!ta) return;
        const rawVal = ta.value || '';
        const showSayLead = mode === 'say' && !rawVal.trimStart().startsWith('>');
        const showExactQuotes = mode === 'cue' && !!store.state.cueExact;
        if (showSayLead || showExactQuotes) {
            const lead = showSayLead ? `> You ${sayLeadFor(store.state.sayTone || '')} "` : '“';
            const trail = showSayLead ? '"' : '”';
            const emptyHint = showSayLead ? '…' : 'Write directly into the story…';
            if (leadEl) {
                if (leadEl.textContent !== lead) leadEl.textContent = lead;
                if (mirrorEl) {
                    mirrorEl.hidden = false;
                    mirrorEl.style.transform = ta.scrollTop ? `translateY(${-ta.scrollTop}px)` : '';
                } else {
                    leadEl.hidden = false;
                }
                const nextMirror = rawVal || emptyHint;
                if (mirrorTextEl && mirrorTextEl.textContent !== nextMirror) mirrorTextEl.textContent = nextMirror;
                if (trailEl && trailEl.textContent !== trail) trailEl.textContent = trail;
                const w = measureLeadWidth(leadEl, lead);
                const nextIndent = w > 0 ? `${w.toFixed(1)}px` : '';
                if (ta.style.textIndent !== nextIndent) ta.style.textIndent = nextIndent;
                const nextPlaceholder = rawVal ? 'Write your story turn' : (w > 0 ? emptyHint : `${lead}${emptyHint}${trail}`);
                if (ta.placeholder !== nextPlaceholder) ta.placeholder = nextPlaceholder;
            } else {
                ta.style.textIndent = '';
                ta.placeholder = `${lead}${emptyHint}${trail}`;
            }
            if (lead !== lastLeadText) {
                lastLeadText = lead;
                autoSize(true);
            }
            return;
        }
        if (mirrorEl) {
            mirrorEl.hidden = true;
            mirrorEl.style.transform = '';
        }
        if (leadEl) leadEl.textContent = '';
        if (mirrorTextEl) mirrorTextEl.textContent = '';
        if (trailEl) trailEl.textContent = '';
        ta.style.textIndent = '';
        const meta = MODE_META[mode] || MODE_META[''];
        ta.placeholder = mode === '' && hasDraft ? 'Tap Go to continue (keeps draft)…' : meta.placeholder;
        if (lastLeadText) {
            lastLeadText = '';
            autoSize(true);
        }
    }

    function syncDraftControls(hasDraft) {
        renderedHasDraft = hasDraft;
        const mode = currentMode();
        const { session } = store.state;
        const hasOpen = !!(session.avatar && session.file);
        els.draftDot.hidden = !hasDraft;
        syncGrammarLead(mode, hasDraft);
        els.btnSend.disabled = isTurnBusy() || !hasOpen || (mode !== '' && mode !== 'see' && !hasDraft);
    }

    const footerLeftEl = els.composerFooter?.querySelector?.('.dep-composer-footer-left') || null;
    const syncOverflowEl = (el) => el?.classList && (
        el.classList.toggle('has-overflow-left', (el.scrollLeft || 0) > 3),
        el.classList.toggle('has-overflow-right', ((el.scrollWidth || 0) - (el.clientWidth || 0) - (el.scrollLeft || 0)) > 3)
    );
    const syncStripOverflow = () => { syncOverflowEl(els.stripBody); syncOverflowEl(footerLeftEl); };

    function renderStrip(mode, hasDraft, inTry, seePreview) {
        const stripOpen = !!activeStrip;
        if (els.composerFooter) els.composerFooter.hidden = stripOpen;
        if (els.composerStrip) {
            els.composerStrip.hidden = !stripOpen;
            if (els.composerStrip.dataset) els.composerStrip.dataset.strip = activeStrip || '';
        }
        els.modeTrigger?.setAttribute('aria-expanded', String(activeStrip === 'mode'));
        els.toneToken?.setAttribute('aria-expanded', String(activeStrip === 'tone'));
        els.vibeToken?.setAttribute('aria-expanded', String(activeStrip === 'vibe'));
        els.btnSeeCast?.setAttribute('aria-expanded', String(activeStrip === 'cast' || activeStrip === 'cast-mood'));
        if (els.btnStripBack) {
            const inMoodSub = activeStrip === 'cast-mood';
            els.btnStripBack.setAttribute('aria-label', inMoodSub ? 'Back to Cast' : 'Close options');
            els.btnStripBack.title = inMoodSub ? 'Back to Cast' : 'Back';
        }

        if (!stripOpen || !els.stripBody) {
            lastStripSig = '';
            return;
        }

        const tone = store.state.sayTone || '';
        const vibe = store.state.sayExchange || '';
        const canExpand = hasDraft && mode !== 'see';
        const ideasSig = activeStrip === 'ideas'
            ? (ideaItems === null ? 'loading' : ideaItems.map(i => `${i.mode}:${i.text}`).join('|'))
            : '';
        const castSig = (activeStrip === 'cast' || activeStrip === 'cast-mood')
            ? JSON.stringify({
                activeCastKey,
                offReason: seePreview?.refCaps?.offReason || '',
                maxRefs: seePreview?.refCaps?.maxRefs || 0,
                overridden: hasSeeOverrides(),
                cast: (seePreview?.cast || []).map(m => [
                    m.key, m.name, !!m.excluded, memberAvatarUrl(m), !!m.refUsed, m.reason || '',
                    m.autoPoseKey || '',
                    memberOverrideKey(m),
                ]),
                slots: (seePreview?.slots || []).map(s => `${s.key}:${s.label}`),
            })
            : '';
        const sig = `${activeStrip}|${mode}|${tone}|${vibe}|${moreTones ? 1 : 0}|${canExpand ? 1 : 0}|${inTry ? 1 : 0}|${ideasInFlight ? 1 : 0}|${ideasSig}|${castSig}`;
        if (lastStripSig === sig) return;
        const prevKind = lastStripSig.split('|', 1)[0];
        lastStripSig = sig;

        if (activeStrip === 'mode') {
            setHtml(els.stripBody, html`
                ${MODES.map(([k, label]) => html`<button type="button" class="dep-strip-chip dep-mode-pill ${mode === k ? 'is-active' : ''}" data-mode="${k}" aria-pressed="${mode === k ? 'true' : 'false'}">${label}</button>`)}
                <span class="dep-strip-sep" aria-hidden="true"></span>
                <button type="button" class="dep-strip-chip" data-strip-act="ideas"${ideasInFlight ? raw(' disabled') : ''}>${canExpand ? 'Expand' : 'Ideas'}</button>
                <button type="button" class="dep-strip-chip" data-strip-act="later">Later</button>
                ${!inTry && html`<button type="button" class="dep-strip-chip dep-chip-try" data-strip-act="try" title="Branch into a Try with this draft">Try</button>`}`);
        } else if (activeStrip === 'tone') {
            const list = moreTones ? SAY_TONES : CORE_TONES;
            const chip = (val, label) => html`<button type="button" class="dep-strip-chip ${tone === val ? 'is-active' : ''}" data-tone="${val}" aria-pressed="${tone === val ? 'true' : 'false'}">${label}</button>`;
            setHtml(els.stripBody, html`
                ${chip('', 'Natural')}
                ${list.map(t => chip(t.key, t.label))}
                <button type="button" class="dep-strip-chip dep-strip-more" data-strip-act="more-tones">${moreTones ? '◂ Less' : 'More ▸'}</button>`);
        } else if (activeStrip === 'vibe') {
            const chip = (val, label) => html`<button type="button" class="dep-strip-chip ${vibe === val ? 'is-active' : ''}" data-vibe="${val}" aria-pressed="${vibe === val ? 'true' : 'false'}">${label}</button>`;
            setHtml(els.stripBody, html`
                ${chip('', 'Off')}
                ${EXCHANGE_VIBES.map(v => chip(v.key, v.label))}`);
        } else if (activeStrip === 'later') {
            setHtml(els.stripBody, html`
                ${LATER_CHOICES.map(label => html`<button type="button" class="dep-strip-chip" data-later="${label}">${label}</button>`)}
                <button type="button" class="dep-strip-chip" data-later="__custom">Custom…</button>`);
        } else if (activeStrip === 'ideas') {
            if (ideaItems === null) {
                setHtml(els.stripBody, html`<span class="dep-muted dep-strip-status">Thinking of ideas…</span>`);
            } else if (!ideaItems.length) {
                setHtml(els.stripBody, html`<span class="dep-muted dep-strip-status">No suggestions right now.</span>`);
            } else {
                setHtml(els.stripBody, html`
                    ${ideaItems.map(idea => html`<button type="button" class="dep-strip-chip" data-idea="${idea.text}" data-idea-mode="${idea.mode || 'do'}">${idea.text}</button>`)}`);
            }
        } else if (activeStrip === 'cast') {
            const cast = seePreview?.cast || [];
            const slots = orderExpressionSlots(seePreview?.slots);
            const slotsByKey = new Map(slots.map(s => [s.key, s]));
            const offReason = seePreview?.refCaps?.offReason || '';
            const maxRefs = Number(seePreview?.refCaps?.maxRefs) || 0;
            const statusText = REFS_OFF_COPY[offReason] || '';
            setHtml(els.stripBody, html`
                ${statusText && html`<span class="dep-muted dep-strip-status">${statusText}</span>`}
                ${cast.map((m) => {
                    const excluded = Boolean(m.excluded || seeOverrides.excluded.has(m.key));
                    const ovKey = memberOverrideKey(m);
                    const autoSlot = memberAutoSlot(m, slotsByKey);
                    const ovLabel = ovKey === 'neutral'
                        ? 'Neutral'
                        : (ovKey ? shortMoodLabel(slotsByKey.get(ovKey)?.label || ovKey) : '');
                    const isOverridden = Boolean(ovKey);
                    const isCap = !excluded && !offReason && !m.refUsed && m.reason === 'cap';
                    const usesLora = !excluded && !offReason
                        && ((m.refUsed && Boolean(m.loraRule?.hasRef))
                            || (!m.refUsed && m.reason === 'lora' && (Number(seePreview?.refCount) || 0) === 0));
                    let suffix = 'Auto';
                    let title = '';
                    if (excluded) {
                        suffix = 'Out';
                        title = `Tap to include ${m.name} again`;
                    } else if (offReason || (!m.refUsed && !usesLora)) {
                        suffix = ovLabel ? `${ovLabel} · text only` : 'text only';
                        if (isCap && maxRefs > 0) title = `Only ${maxRefs} portrait references fit in one picture`;
                    } else if (usesLora) {
                        suffix = ovLabel ? `${ovLabel} · LoRA` : (autoSlot ? `${shortMoodLabel(autoSlot.label)} · LoRA` : 'LoRA');
                    } else if (ovLabel) {
                        suffix = ovLabel;
                    } else if (autoSlot) {
                        suffix = shortMoodLabel(autoSlot.label);
                    }
                    return html`<button type="button" class="dep-strip-chip ${isOverridden ? 'is-active' : ''}" style="gap:5px;" data-cast-key="${m.key}"${title ? html` title="${title}"` : ''}>
                        ${renderAvatarXs(memberAvatarUrl(m), m.name)}
                        <span>${excluded ? html`<s>${m.name}</s>` : m.name} <span class="${isOverridden ? '' : 'dep-muted'}">&middot; ${suffix}</span></span>
                    </button>`;
                })}
                <a class="dep-strip-chip" style="text-decoration:none;" href="/guide#see-cast-preview" target="_blank" rel="noopener" aria-label="Learn about Cast and moods preview" title="About Cast &amp; moods">?</a>
                ${hasSeeOverrides() && html`<span class="dep-strip-sep" aria-hidden="true"></span><button type="button" class="dep-strip-chip" data-strip-act="cast-reset">Reset</button>`}`);
        } else if (activeStrip === 'cast-mood') {
            const cast = seePreview?.cast || [];
            const member = cast.find(m => m.key === activeCastKey);
            const slots = orderExpressionSlots(seePreview?.slots);
            const slotsByKey = new Map(slots.map(s => [s.key, s]));
            if (!member) {
                activeCastKey = '';
                activeStrip = cast.length ? 'cast' : '';
                lastStripSig = '';
                renderStrip(mode, hasDraft, inTry, seePreview);
                return;
            }
            const ovKey = memberOverrideKey(member);
            const autoSlot = memberAutoSlot(member, slotsByKey);
            const autoLabel = autoSlot ? `Auto (${shortMoodLabel(autoSlot.label)})` : 'Auto';
            const chip = (val, label) => html`<button type="button" class="dep-strip-chip ${ovKey === val ? 'is-active' : ''}" data-cast-mood="${val}" aria-pressed="${ovKey === val ? 'true' : 'false'}">${label}</button>`;
            setHtml(els.stripBody, html`
                <button type="button" class="dep-strip-chip" data-strip-act="cast-back">${member.name}</button>
                ${chip('', autoLabel)}
                ${chip('neutral', 'Neutral')}
                ${slots.map(sl => chip(sl.key, sl.label))}
                <span class="dep-strip-sep" aria-hidden="true"></span>
                <button type="button" class="dep-strip-chip" data-strip-act="cast-leave-out">Leave out</button>`);
        }

        if (prevKind !== activeStrip) {
            els.stripBody.scrollLeft = 0;
            if (activeStrip !== 'cast') {
                els.stripBody.querySelector?.('.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
            }
        }
    }

    function render() {
        const s = store.activeSettings();
        const { generating, draftText, session } = store.state;
        const turnBusy = isTurnBusy();
        if (turnBusy && store.state.composerOpen) {
            store.state.composerOpen = false;
            activeStrip = '';
            els.input?.blur?.();
        }
        const { composerOpen } = store.state;
        const hasOpen = !!(session.avatar && session.file);
        const mode = currentMode();
        if (mode && mode !== 'see') lastActiveMode = mode;
        const meta = MODE_META[mode] || MODE_META[''];
        const hasDraft = !!els.input.value.trim();

        // Resting bar
        const narrator = lastNarratorInfo();
        const canRefine = hasOpen && !!narrator?.isLast && !turnBusy;
        const hasVersions = hasOpen && (narrator?.swipes || 1) > 1 && !turnBusy;
        if ((!canRefine && !hasVersions) || composerOpen) retryMenuOpen = false;
        els.restingBar.hidden = composerOpen;
        els.composer.hidden = !composerOpen;
        els.composer.dataset.mode = mode || '';
        els.btnTakeTurn.hidden = generating.active;
        els.btnContinue.hidden = generating.active;
        if (els.retryGroup) els.retryGroup.hidden = generating.active;
        else els.btnRetry.hidden = generating.active;
        els.btnStop.hidden = !generating.active;
        els.btnTakeTurn.disabled = !hasOpen || turnBusy;
        els.btnContinue.disabled = !hasOpen || turnBusy;
        els.btnRetry.disabled = !canRefine;
        if (els.btnRetryMore) {
            els.btnRetryMore.disabled = !canRefine && !hasVersions;
            els.btnRetryMore.setAttribute('aria-expanded', String(retryMenuOpen));
        }
        if (els.retryPopover) {
            els.retryPopover.hidden = !retryMenuOpen;
            els.retryPopover.querySelectorAll('[data-retry-act="retry"], [data-retry-act="retry-note"], [data-retry-act="extend"]').forEach(b => {
                b.disabled = !canRefine;
            });
            if (els.btnRetryVersions) {
                const verCount = narrator?.swipes || 1;
                els.btnRetryVersions.disabled = verCount < 2;
                els.btnRetryVersions.textContent = verCount > 1 ? `Compare versions (${verCount})` : 'Compare versions';
            }
        }
        els.draftDot.hidden = !draftText.trim();
        renderedHasDraft = hasDraft;

        // Sanitize tone/exchange keys against canonical registries & one-shot See overrides
        if (session.generation !== lastSessionGen) {
            lastSessionGen = session.generation;
            cancelSeeDebounce();
            clearSeeOverrides();
            lastSeePreview = undefined;
        }
        if (lastRenderedMode === 'see' && mode !== 'see') {
            cancelSeeDebounce();
            clearSeeOverrides();
            lastSeePreview = undefined;
        }
        lastRenderedMode = mode;

        if (store.state.sayTone && !TONE_LABELS.has(store.state.sayTone)) store.state.sayTone = '';
        if (store.state.sayExchange && !VIBE_LABELS.has(store.state.sayExchange)) store.state.sayExchange = '';
        if (mode !== 'say' && (activeStrip === 'tone' || activeStrip === 'vibe')) activeStrip = '';
        if (mode !== 'see' && (activeStrip === 'cast' || activeStrip === 'cast-mood')) {
            activeStrip = '';
            activeCastKey = '';
        }

        // Sentence-token footer controls
        if (els.modeTrigger) els.modeTrigger.classList.toggle('is-continue', mode === '');
        if (els.modeTriggerLabel) els.modeTriggerLabel.textContent = meta.label;

        const isSay = mode === 'say';
        const showVibe = isSay && s.rulesEnabled !== false;
        const tone = store.state.sayTone || '';
        const vibe = store.state.sayExchange || '';
        if (els.toneToken) {
            els.toneToken.hidden = !isSay;
            els.toneToken.classList.toggle('is-on', !!tone);
            els.toneToken.classList.toggle('is-dim', !tone);
        }
        if (els.toneTokenLabel) {
            els.toneTokenLabel.textContent = tone ? (TONE_LABELS.get(tone) || 'Natural') : 'Natural';
        }
        if (els.vibeToken) {
            els.vibeToken.hidden = !showVibe;
            els.vibeToken.classList.toggle('is-on', !!vibe);
            els.vibeToken.classList.toggle('is-dim', !vibe);
        }
        if (els.vibeTokenLabel) {
            els.vibeTokenLabel.textContent = vibe ? `↔ ${VIBE_LABELS.get(vibe) || 'Natural'}` : '↔ Off';
        }
        if (els.btnCueExact) {
            const exact = !!store.state.cueExact;
            els.btnCueExact.hidden = mode !== 'cue';
            els.btnCueExact.textContent = exact ? '“Exact”' : 'Guide';
            els.btnCueExact.classList.toggle('is-on', exact);
            els.btnCueExact.classList.toggle('is-dim', !exact);
            els.btnCueExact.setAttribute('aria-pressed', String(exact));
            els.btnCueExact.title = exact
                ? 'Exact ON - inserts verbatim story text without narrator rewrite'
                : 'Exact OFF - click to switch to Story (insert verbatim prose)';
        }
        if (els.btnSeeNsfw) {
            els.btnSeeNsfw.hidden = mode !== 'see';
            els.btnSeeNsfw.textContent = `NSFW: ${s.seeNsfw ? 'On' : 'Off'}`;
            els.btnSeeNsfw.classList.toggle('is-on', !!s.seeNsfw);
            els.btnSeeNsfw.classList.toggle('is-dim', !s.seeNsfw);
            els.btnSeeNsfw.setAttribute('aria-pressed', String(!!s.seeNsfw));
        }

        const seePreview = (mode === 'see' && composerOpen)
            ? ((seeDebounceTimer && lastSeePreview !== undefined) ? lastSeePreview : computeSeePreview(s.seeNsfw))
            : null;
        if (els.btnSeeCast) {
            const cast = seePreview?.cast || [];
            const showCast = mode === 'see' && Boolean(seePreview) && cast.length > 0;
            els.btnSeeCast.hidden = !showCast;
            if (!showCast) {
                lastCastTokenSig = '';
                if (activeStrip === 'cast' || activeStrip === 'cast-mood') {
                    activeStrip = '';
                    activeCastKey = '';
                }
            } else {
                const activeCast = cast.filter(m => !m.excluded && !seeOverrides.excluded.has(m.key));
                const picks = (activeCast.length ? activeCast : cast).slice(0, 2);
                const overridden = hasSeeOverrides();
                els.btnSeeCast.classList.toggle('is-on', overridden);
                els.btnSeeCast.classList.toggle('is-dim', !overridden);
                const tokSig = `${activeCast.length}|${overridden ? 1 : 0}|${picks.map(m => `${m.name}:${memberAvatarUrl(m)}`).join('|')}`;
                if (tokSig !== lastCastTokenSig) {
                    lastCastTokenSig = tokSig;
                    setHtml(els.btnSeeCast, html`
                        ${picks.map(m => renderAvatarXs(memberAvatarUrl(m), m.name))}
                        <span>Cast ${activeCast.length}</span>
                        ${overridden && html`<span class="dep-draft-dot" aria-hidden="true"></span>`}
                        <span class="dep-caret" aria-hidden="true">&#9662;</span>`);
                }
            }
        }

        renderStrip(mode, hasDraft, !!session.tryId, seePreview);
        syncStripOverflow();
        globalThis.requestAnimationFrame?.(syncStripOverflow);

        if (els.input.value !== draftText && document.activeElement !== els.input) {
            els.input.value = draftText;
            autoSize(true);
        }
        syncGrammarLead(mode, hasDraft);

        // Go button: 1-click Continue whenever no mode is selected (or Paint for See)
        els.btnSend.textContent = mode === 'see' ? 'Paint' : 'Go';
        els.btnSend.setAttribute('aria-label', mode === '' ? 'Continue story' : (mode === 'see' ? 'Paint scene' : 'Send turn'));
        els.btnSend.disabled = turnBusy || !hasOpen || (mode !== '' && mode !== 'see' && !hasDraft);
    }

    function open(focus = true) {
        if (!store.state.session.file || isTurnBusy()) return;
        store.state.composerOpen = true;
        activeStrip = '';
        const existingDraft = store.state.draftText || '';
        els.input.value = existingDraft;
        // Start unselected when empty so Go is 1-click Continue; restore writing mode if a draft exists
        if (!existingDraft.trim()) store.updateSetting('mode', '');
        else if (!currentMode()) store.updateSetting('mode', lastActiveMode || 'do');
        render();
        autoSize(true);
        if (focus) {
            try { els.input.focus({ preventScroll: true }); } catch { els.input.focus(); }
            viewport?.sync();
        }
    }

    function clearInput() {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = 0;
        cancelSeeDebounce();
        clearSeeOverrides();
        lastSeePreview = undefined;
        els.input.value = '';
        activeStrip = '';
        lastLeadText = '';
        autoSize(true);
    }

    function close() {
        flushDraftSave();
        cancelSeeDebounce();
        store.state.composerOpen = false;
        activeStrip = '';
        activeCastKey = '';
        els.input.blur();
        render();
        viewport?.sync();
    }

    function submit() {
        const { session } = store.state;
        if (isTurnBusy() || !session.avatar || !session.file) return;
        const mode = currentMode();
        const text = els.input.value.trim();

        // Go without selection -> 1-click Continue (preserves any draft!)
        if (mode === '') {
            flushDraftSave();
            activeStrip = '';
            close();
            onContinue?.();
            return;
        }

        if (mode !== 'see' && !text) return;
        const submitMode = mode === 'cue' ? (store.state.cueExact ? 'story' : 'direct') : mode;
        const tone = mode === 'say' ? (store.state.sayTone || '') : '';
        if (mode !== 'see' && !formatInput(text, submitMode, store.getMessages(), { tone }).text) return;
        const exchange = (mode === 'say' && store.activeSettings().rulesEnabled !== false)
            ? (store.state.sayExchange || '')
            : '';
        const overrides = mode === 'see' && hasSeeOverrides()
            ? { excluded: new Set(seeOverrides.excluded), moods: { ...seeOverrides.moods } }
            : null;
        // Tone & See cast overrides are one-shot; Exchange vibe stays sticky until set Off
        if (mode === 'say') store.state.sayTone = '';
        if (mode === 'see') {
            cancelSeeDebounce();
            clearSeeOverrides();
        }
        clearTimeout(draftSaveTimer);
        draftSaveTimer = 0;
        activeStrip = '';
        store.clearDraft();
        els.input.value = '';
        autoSize(true);
        close();
        onSubmit?.({ mode: submitMode, text, tone, exchange, ...(overrides ? { seeOverrides: overrides } : {}) });
    }

    async function handleIdeasOrExpand() {
        if (ideasInFlight || isTurnBusy()) return;
        const { session } = store.state;
        if (!session.avatar || !session.file) return;
        const gen = session.generation;
        const current = els.input.value.trim();
        const curMode = currentMode();
        if (current && curMode !== 'see') {
            ideasInFlight = true;
            render();
            try {
                const targetMode = curMode || lastActiveMode || 'do';
                const expandMode = targetMode === 'cue' ? (store.state.cueExact ? 'story' : 'direct') : targetMode;
                const expanded = await onRequestExpand?.(current, expandMode);
                if (expanded && store.isCurrent(gen) && els.input.value.trim() === current) {
                    if (!currentMode()) store.updateSetting('mode', targetMode);
                    els.input.value = expanded;
                    store.saveDraft(expanded);
                    activeStrip = '';
                    autoSize(true);
                }
            } finally {
                ideasInFlight = false;
                render();
            }
            return;
        }
        ideasInFlight = true;
        ideaItems = null;
        activeStrip = 'ideas';
        render();
        try {
            const ideas = await onRequestIdeas?.() || [];
            if (activeStrip === 'ideas' && store.isCurrent(gen)) {
                ideaItems = ideas;
                render();
            }
        } finally {
            ideasInFlight = false;
            if (store.isCurrent(gen)) render();
        }
    }

    // Keep iOS keyboard up when tapping tokens, strip chips, or ? help link
    const keepFocusOnButtons = (e) => {
        if (e.target.closest?.('button, a')) e.preventDefault();
    };
    els.composerFooter?.addEventListener('mousedown', keepFocusOnButtons);
    els.composerStrip?.addEventListener('mousedown', keepFocusOnButtons);
    els.stripBody?.addEventListener('scroll', syncStripOverflow, { passive: true });
    footerLeftEl?.addEventListener('scroll', syncStripOverflow, { passive: true });

    // Event wiring
    els.btnTakeTurn.addEventListener('click', () => {
        retryMenuOpen = false;
        open(true);
    });
    els.btnContinue.addEventListener('click', () => {
        retryMenuOpen = false;
        onContinue?.();
    });
    const clearRetryHold = () => {
        if (retryHoldTimer) {
            clearTimeout(retryHoldTimer);
            retryHoldTimer = 0;
        }
    };
    els.btnRetry.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        clearRetryHold();
        suppressNextRetryClick = false;
        retryHoldTimer = setTimeout(() => {
            retryHoldTimer = 0;
            if (els.btnRetry.disabled) return;
            suppressNextRetryClick = true;
            retryMenuOpen = true;
            render();
        }, 380);
    });
    els.btnRetry.addEventListener('pointerup', clearRetryHold);
    els.btnRetry.addEventListener('pointerleave', clearRetryHold);
    els.btnRetry.addEventListener('pointercancel', clearRetryHold);
    els.btnRetry.addEventListener('click', () => {
        clearRetryHold();
        if (suppressNextRetryClick) {
            suppressNextRetryClick = false;
            return;
        }
        retryMenuOpen = false;
        render();
        onRetry?.('');
    });
    els.btnRetryMore?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (els.btnRetryMore.disabled) return;
        retryMenuOpen = !retryMenuOpen;
        render();
    });
    els.retryPopover?.querySelectorAll('[data-retry-act]').forEach(btn => {
        btn.addEventListener('click', () => {
            retryMenuOpen = false;
            render();
            const act = btn.dataset.retryAct;
            if (act === 'retry') onRetry?.('');
            else if (act === 'retry-note') onRetryNote?.();
            else if (act === 'extend') onExtend?.();
            else if (act === 'versions') onCompareVersions?.();
        });
    });
    els.btnStop.addEventListener('click', () => onStop?.());
    els.btnCloseComposer.addEventListener('click', close);
    els.btnSend.addEventListener('click', submit);

    // Footer token triggers -> swap 34px row in place
    els.modeTrigger?.addEventListener('click', () => {
        activeStrip = activeStrip === 'mode' ? '' : 'mode';
        render();
    });
    els.toneToken?.addEventListener('click', () => {
        if (activeStrip === 'tone') {
            activeStrip = '';
        } else {
            moreTones = MORE_TONE_KEYS.has(store.state.sayTone || '');
            activeStrip = 'tone';
        }
        render();
    });
    els.vibeToken?.addEventListener('click', () => {
        activeStrip = activeStrip === 'vibe' ? '' : 'vibe';
        render();
    });
    els.btnCueExact?.addEventListener('click', () => {
        store.state.cueExact = !store.state.cueExact;
        render();
        els.input.focus();
    });
    els.btnSeeNsfw?.addEventListener('click', () => {
        cancelSeeDebounce();
        store.updateSetting('seeNsfw', !store.activeSettings().seeNsfw);
        onPersistSettings?.();
        render();
    });
    els.btnSeeCast?.addEventListener('click', () => {
        cancelSeeDebounce();
        if (activeStrip === 'cast' || activeStrip === 'cast-mood') {
            activeStrip = '';
            activeCastKey = '';
        } else {
            activeCastKey = '';
            activeStrip = 'cast';
        }
        render();
    });
    els.btnStripBack?.addEventListener('click', () => {
        if (activeStrip === 'cast-mood') {
            activeCastKey = '';
            activeStrip = 'cast';
        } else {
            activeStrip = '';
            activeCastKey = '';
        }
        render();
    });

    // Delegated strip clicks
    els.stripBody?.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('button');
        if (!btn) return;
        const { mode: clickedMode, tone, vibe, later, idea, ideaMode, stripAct, castKey, castMood } = btn.dataset;

        if (castKey !== undefined) {
            if (seeOverrides.excluded.has(castKey)) {
                seeOverrides.excluded.delete(castKey);
                activeCastKey = '';
                activeStrip = 'cast';
            } else {
                activeCastKey = castKey;
                activeStrip = 'cast-mood';
            }
            render();
            return;
        }
        if (castMood !== undefined) {
            if (activeCastKey) {
                if (!castMood) delete seeOverrides.moods[activeCastKey];
                else seeOverrides.moods[activeCastKey] = castMood;
                seeOverrides.excluded.delete(activeCastKey);
            }
            activeCastKey = '';
            activeStrip = 'cast';
            render();
            return;
        }
        if (stripAct === 'cast-back') {
            activeCastKey = '';
            activeStrip = 'cast';
            render();
            return;
        }
        if (stripAct === 'cast-leave-out') {
            if (activeCastKey) {
                seeOverrides.excluded.add(activeCastKey);
                delete seeOverrides.moods[activeCastKey];
            }
            activeCastKey = '';
            activeStrip = 'cast';
            render();
            return;
        }
        if (stripAct === 'cast-reset') {
            seeOverrides = { excluded: new Set(), moods: {} };
            activeCastKey = '';
            activeStrip = 'cast';
            render();
            return;
        }

        if (clickedMode !== undefined) {
            const cur = currentMode();
            if (cur === clickedMode) {
                store.updateSetting('mode', '');
            } else {
                store.updateSetting('mode', clickedMode);
            }
            activeStrip = '';
            render();
            if (currentMode()) els.input.focus();
            viewport?.sync();
            return;
        }
        if (tone !== undefined) {
            store.state.sayTone = tone;
            activeStrip = '';
            render();
            els.input.focus();
            return;
        }
        if (vibe !== undefined) {
            store.state.sayExchange = vibe;
            activeStrip = '';
            render();
            els.input.focus();
            return;
        }
        if (later !== undefined) {
            activeStrip = '';
            close();
            onTimeSkip?.(later === '__custom' ? null : later);
            return;
        }
        if (idea !== undefined) {
            const m = ideaMode === 'talk' ? 'say' : (ideaMode || 'do');
            lastActiveMode = m;
            store.updateSetting('mode', m);
            els.input.value = idea;
            store.saveDraft(els.input.value);
            activeStrip = '';
            render();
            autoSize(true);
            els.input.focus();
            return;
        }
        if (stripAct === 'more-tones') {
            moreTones = !moreTones;
            render();
            if (moreTones && els.stripBody) {
                els.stripBody.scrollLeft = Math.max(0, els.stripBody.scrollWidth - els.stripBody.clientWidth);
            }
            return;
        }
        if (stripAct === 'later') {
            activeStrip = 'later';
            render();
            return;
        }
        if (stripAct === 'try') {
            activeStrip = '';
            render();
            onStartTry?.(els.input.value);
            return;
        }
        if (stripAct === 'ideas') {
            void handleIdeasOrExpand();
        }
    });

    // Tap outside footer/strip closes only the strip (never kills keyboard or composer)
    globalThis.document?.addEventListener('pointerdown', (e) => {
        if (activeStrip && !e.target.closest?.('#composerStrip, #composerFooter')) {
            activeStrip = '';
            activeCastKey = '';
            render();
        }
        if (retryMenuOpen && !e.target.closest?.('#retryGroup')) {
            retryMenuOpen = false;
            render();
        }
    });

    els.input.addEventListener('scroll', () => {
        if (els.composerMirror && !els.composerMirror.hidden) {
            els.composerMirror.style.transform = els.input.scrollTop ? `translateY(${-els.input.scrollTop}px)` : '';
        }
    });

    els.input.addEventListener('input', () => {
        const val = els.input.value;
        const hasDraft = val.trim().length > 0;
        let needsFullRender = false;
        if (activeStrip) {
            activeStrip = '';
            activeCastKey = '';
            needsFullRender = true;
        }
        if (hasDraft && currentMode() === '') {
            store.updateSetting('mode', lastActiveMode || 'do');
            needsFullRender = true;
        }
        scheduleDraftSave(val);
        if (currentMode() === 'see' && typeof onPreviewSeeShot === 'function') {
            cancelSeeDebounce();
            seeDebounceTimer = setTimeout(() => {
                seeDebounceTimer = 0;
                if (store.state.composerOpen && currentMode() === 'see') render();
            }, 250);
        }
        if (needsFullRender) {
            render();
        } else if (hasDraft !== renderedHasDraft) {
            syncDraftControls(hasDraft);
        } else if (currentMode() === 'say' || (currentMode() === 'cue' && store.state.cueExact)) {
            syncGrammarLead(currentMode(), hasDraft);
        }
        scheduleAutoSize();
        if (!viewport?.isKeyboardOpen?.() && globalThis.matchMedia?.('(pointer: coarse)')?.matches) {
            viewport?.sync?.();
        }
    });

    els.input.addEventListener('blur', flushDraftSave);
    globalThis.addEventListener?.('pagehide', flushDraftSave);

    function closePopover() {
        if (!activeStrip && !retryMenuOpen) return false;
        activeStrip = '';
        activeCastKey = '';
        retryMenuOpen = false;
        render();
        return true;
    }

    els.input.addEventListener('keydown', (e) => {
        if (e.isComposing || isAppLocked()) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
            const coarse = globalThis.matchMedia?.('(pointer: coarse)')?.matches;
            if ((e.metaKey || e.ctrlKey) || !coarse) {
                e.preventDefault();
                submit();
            }
        }
    });

    // Global keyboard shortcuts (Alt+1..4 for Do/Say/Cue/See)
    globalThis.addEventListener?.('keydown', (e) => {
        if (e.isComposing || isAppLocked()) return;
        const { ui, session } = store.state;
        const doc = globalThis.document;
        const isDocked = (globalThis.innerWidth || 0) >= DESKTOP_DOCK_BP;
        if (ui.libraryOpen || (!isDocked && (ui.toolsOpen || ui.sceneOpen)) || isTurnBusy() || !session.avatar || !session.file) return;
        if (doc && (
            !doc.getElementById('modalBackdrop')?.hidden
            || !doc.getElementById('lightbox')?.hidden
            || !doc.getElementById('passageEditor')?.hidden
            || doc.getElementById('dep_finder')
            || (isDocked && (doc.getElementById('toolsSheet')?.contains?.(doc.activeElement)
                || doc.getElementById('sceneSheet')?.contains?.(doc.activeElement)))
        )) return;
        const modes = ['do', 'say', 'cue', 'see'];
        const digitFromKey = (e.key >= '1' && e.key <= '4') ? Number(e.key) : 0;
        const codeMatch = /^Digit([1-4])$/.exec(String(e.code || ''));
        const digit = digitFromKey || (codeMatch ? Number(codeMatch[1]) : 0);
        if (e.altKey && !e.ctrlKey && !e.metaKey && digit >= 1 && digit <= 4) {
            e.preventDefault();
            open(true);
            store.updateSetting('mode', modes[digit - 1]);
            render();
        }
    });

    return { render, open, close, closePopover, clearInput, autoSize };
}
