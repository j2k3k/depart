/**
 * Sentence Tokens Composer:
 *   Typing box: [ > You say flirtatiously, "Is that an invitation? ]
 *   Footer row: [ × ] [ Say ▾ ] [ Flirty ▾ ] [ ↔ Banter ▾ ]     [ Go ]
 *   Picker row: [ ← ] [ Do · Say · Cue · See | Ideas · Later ]
 *
 * - Zero popovers, 0px added height above the iOS keyboard, never collides with the header.
 * - Tapping any token swaps the 34px footer in place into a horizontal picker strip.
 * - Exchange is merged directly into Say as an orthogonal sticky vibe (`↔ Off` → single reply;
 *   `↔ Natural / Banter / Slow burn / Open up / Push back / Truce` → multi-beat exchange).
 * - Tone is one-shot (resets to Natural after Go); Exchange vibe stays sticky until set Off.
 * - Without a mode selected (or after tapping the active mode OFF), Go runs Continue in 1 tap.
 */
import { classifyMessage, formatInput, sayLeadFor } from '../../shared/lib/text.js';
import { html, raw, setHtml } from './html.js';
import { DESKTOP_DOCK_BP } from './shortcuts.js';
import { isAppLocked } from './gate-ui.js';
import { EXCHANGE_VIBES, SAY_TONES } from '../../shared/prompt-presets.mjs';
import { createSeeCastController } from './composer-see-cast.js';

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

const EVENT_OFFER_CADENCE = 4;
const EVENT_OFFER_SNOOZE = 8;
const SEEN_EVENTS_MAX = 6;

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
    onRequestIdeas,
    onRequestExpand,
    onTimeSkip,
    onDraftActivity = null,
    onOfferShown = null,
    onPersistSettings,
}) {
    let activeStrip = ''; // '' | 'mode' | 'tone' | 'vibe' | 'later' | 'ideas' | 'cast' | 'cast-mood'
    let moreTones = false;
    let ideasKind = 'moves'; // 'moves' | 'events' (sticky per story session)
    let ideaItems = null;
    let ideaCacheKey = '';
    let cachedMoves = null;
    let cachedEvents = null;
    let seenEvents = [];
    let snoozeUntil = 0;
    let ideasInFlight = false;
    let ideaHoldTimer = 0;
    let ideaHoldOrigin = null;
    let suppressNextIdeaClick = false;
    let retryMenuOpen = false;
    let retryHoldTimer = 0;
    let suppressNextRetryClick = false;
    let lastActiveMode = 'do';
    let lastRenderedMode = '';
    let lastStripSig = '';
    let lastLeadText = '';
    let draftSaveTimer = 0;
    let lastSessionGen = store.state.session.generation;
    let resizeRaf = 0;
    let lastHeight = 52;
    let lastTextLen = 0;
    let renderedHasDraft = false;
    const isTurnBusy = () => Boolean(store.state.generating.active || store.state.generating.submitting);
    const leadWidthCache = new Map();
    globalThis.document?.fonts?.ready?.then?.(() => { leadWidthCache.clear(); });

    const seeCast = createSeeCastController({
        btnSeeCast: els.btnSeeCast,
        onPreviewSeeShot,
        onRefresh: () => {
            if (store.state.composerOpen && currentMode() === 'see') render();
        },
    });

    function resetSeeCast() {
        seeCast.reset();
        if (activeStrip === 'cast' || activeStrip === 'cast-mood') activeStrip = '';
    }

    function resetIdeasSessionState() {
        ideasKind = 'moves';
        ideaItems = null;
        ideaCacheKey = '';
        cachedMoves = null;
        cachedEvents = null;
        seenEvents = [];
        snoozeUntil = 0;
    }

    store.subscribe?.(['session'], () => {
        lastSessionGen = store.state.session.generation;
        resetSeeCast();
        resetIdeasSessionState();
    });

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

    function storyTurnSummary({ needCounts = true } = {}) {
        const lines = store.state.session.lines;
        if (!needCounts) {
            let sawUserAfterNarrator = false;
            for (let i = lines.length - 1; i >= 1; i--) {
                const m = lines[i];
                if (!m || m.is_system) continue;
                if (m.is_user) {
                    sawUserAfterNarrator = true;
                } else {
                    return {
                        narratorCount: 0,
                        turnsSinceEvent: 0,
                        lastNarrator: {
                            index: i - 1,
                            swipes: Array.isArray(m.swipes) ? m.swipes.length : 1,
                            prevUserDirection: false,
                            isLast: !sawUserAfterNarrator,
                        },
                    };
                }
            }
            return { narratorCount: 0, turnsSinceEvent: 0, lastNarrator: null };
        }
        let narratorCount = 0;
        let turnsSinceEvent = 0;
        let lastNarrator = null;
        let prevUser = null;
        let sawUserAfterNarrator = false;
        for (let i = 1; i < lines.length; i++) {
            const m = lines[i];
            if (!m || m.is_system) continue;
            if (m.is_user) {
                prevUser = m;
                sawUserAfterNarrator = true;
            } else {
                narratorCount++;
                const prevUserDirection = !!prevUser && classifyMessage(prevUser) === 'direction';
                turnsSinceEvent = prevUserDirection ? 0 : turnsSinceEvent + 1;
                lastNarrator = {
                    index: i - 1,
                    swipes: Array.isArray(m.swipes) ? m.swipes.length : 1,
                    prevUserDirection,
                };
                prevUser = null;
                sawUserAfterNarrator = false;
            }
        }
        if (lastNarrator) lastNarrator.isLast = !sawUserAfterNarrator;
        return { narratorCount, turnsSinceEvent, lastNarrator };
    }

    function passageCacheKey(narrator) {
        return narrator ? `${narrator.index}:${narrator.swipes}` : '';
    }

    function syncIdeaCache(narrator) {
        const key = passageCacheKey(narrator);
        if (key === ideaCacheKey) return key;
        ideaCacheKey = key;
        cachedMoves = null;
        cachedEvents = null;
        if (!ideasInFlight) {
            ideaItems = null;
            if (activeStrip === 'ideas') activeStrip = '';
        }
        return key;
    }

    function recordSeenEvents(items) {
        for (const item of items) {
            const t = String(item?.text || '').trim();
            if (!t) continue;
            seenEvents = [...seenEvents.filter(x => x !== t), t].slice(-SEEN_EVENTS_MAX);
        }
    }

    function renderEventOffer(summary, { hasOpen, composerOpen, turnBusy, hasDraft }) {
        const offerEl = els.eventOffer;
        if (!offerEl) return;
        const s = store.activeSettings();
        const show = Boolean(
            s.eventOffers
            && hasOpen
            && !composerOpen
            && !turnBusy
            && !hasDraft
            && !store.state.draftText.trim()
            && summary.lastNarrator?.isLast
            && !summary.lastNarrator.prevUserDirection
            && summary.turnsSinceEvent >= EVENT_OFFER_CADENCE
            && summary.turnsSinceEvent % EVENT_OFFER_CADENCE === 0
            && summary.narratorCount >= snoozeUntil,
        );
        const wasHidden = offerEl.hidden !== false;
        offerEl.hidden = !show;
        if (show && wasHidden) onOfferShown?.();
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

    function renderStrip(mode, hasDraft, seePreview) {
        const stripOpen = !!activeStrip;
        const ideasOpen = activeStrip === 'ideas';
        if (els.composerFooter) els.composerFooter.hidden = stripOpen;
        if (els.composerStrip) {
            els.composerStrip.hidden = !stripOpen;
            if (els.composerStrip.dataset) els.composerStrip.dataset.strip = activeStrip || '';
        }
        if (els.ideasTray) els.ideasTray.hidden = !ideasOpen;
        if (els.inputWrap) els.inputWrap.hidden = ideasOpen;
        if (!ideasOpen) clearIdeaHold();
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
            ? `${ideasKind}|${ideaItems === null ? 'loading' : ideaItems.map(i => `${i.mode}:${i.tag || ''}:${i.text}`).join('|')}`
            : '';
        const castSig = seeCast.buildStripSig(activeStrip, seePreview);
        const sig = `${activeStrip}|${mode}|${tone}|${vibe}|${moreTones ? 1 : 0}|${canExpand ? 1 : 0}|${ideasInFlight ? 1 : 0}|${ideasSig}|${castSig}`;
        if (lastStripSig === sig) return;
        const prevKind = lastStripSig.split('|', 1)[0];
        lastStripSig = sig;

        if (activeStrip === 'mode') {
            setHtml(els.stripBody, html`
                ${MODES.map(([k, label]) => html`<button type="button" class="dep-strip-chip dep-mode-pill ${mode === k ? 'is-active' : ''}" data-mode="${k}" aria-pressed="${mode === k ? 'true' : 'false'}">${label}</button>`)}
                <span class="dep-strip-sep" aria-hidden="true"></span>
                <button type="button" class="dep-strip-chip" data-strip-act="ideas"${ideasInFlight ? raw(' disabled') : ''}>${canExpand ? 'Expand' : 'Ideas'}</button>
                <button type="button" class="dep-strip-chip" data-strip-act="later">Later</button>`);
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
            setHtml(els.stripBody, html`
                <button type="button" class="dep-strip-chip ${ideasKind === 'moves' ? 'is-active' : ''}" data-idea-kind="moves" aria-pressed="${ideasKind === 'moves' ? 'true' : 'false'}"${ideasInFlight ? raw(' disabled') : ''}>Moves</button>
                <button type="button" class="dep-strip-chip ${ideasKind === 'events' ? 'is-active' : ''}" data-idea-kind="events" aria-pressed="${ideasKind === 'events' ? 'true' : 'false'}"${ideasInFlight ? raw(' disabled') : ''}>Events</button>
                <button type="button" class="dep-strip-chip dep-strip-refresh" data-strip-act="ideas-refresh"${ideasInFlight ? raw(' disabled') : ''}>New</button>`);
            if (els.ideasTray) {
                if (ideaItems === null) {
                    setHtml(els.ideasTray, html`<div class="dep-ideas-status dep-muted">${ideasKind === 'events' ? 'Thinking of events...' : 'Thinking of ideas...'}</div>`);
                } else if (!ideaItems.length) {
                    setHtml(els.ideasTray, html`<div class="dep-ideas-status dep-muted">No suggestions right now.</div>`);
                } else {
                    setHtml(els.ideasTray, html`
                        <div class="dep-ideas-list">
                            ${ideaItems.map(idea => {
                                const m = idea.mode || (idea.tag ? 'cue' : 'do');
                                const kicker = idea.tag || (m === 'say' ? 'Say' : 'Do');
                                const cls = idea.tag ? `is-${idea.tag.toLowerCase()}` : (m === 'say' ? 'is-say' : 'is-do');
                                return html`<button type="button" class="dep-idea-card ${cls}" data-idea="${idea.text}" data-idea-mode="${m}"><span class="dep-idea-kicker">${kicker}</span><span class="dep-idea-text">${idea.text}</span></button>`;
                            })}
                        </div>
                        <div class="dep-ideas-hint">Tap to play, hold to edit</div>`);
                }
            }
        } else if (activeStrip === 'cast' || activeStrip === 'cast-mood') {
            const res = seeCast.renderStrip(activeStrip, els.stripBody, seePreview);
            if (res?.fallbackStrip !== undefined) {
                activeStrip = res.fallbackStrip;
                lastStripSig = '';
                renderStrip(mode, hasDraft, seePreview);
                return;
            }
        }

        if (prevKind !== activeStrip) {
            els.stripBody.scrollLeft = 0;
            if (activeStrip !== 'cast' && activeStrip !== 'ideas') {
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
        const summary = storyTurnSummary({ needCounts: Boolean(s.eventOffers) });
        const narrator = summary.lastNarrator;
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
            resetSeeCast();
            resetIdeasSessionState();
        } else if (lastRenderedMode === 'see' && mode !== 'see') {
            resetSeeCast();
        }
        lastRenderedMode = mode;
        syncIdeaCache(narrator);
        renderEventOffer(summary, { hasOpen, composerOpen, turnBusy, hasDraft });

        if (store.state.sayTone && !TONE_LABELS.has(store.state.sayTone)) store.state.sayTone = '';
        if (store.state.sayExchange && !VIBE_LABELS.has(store.state.sayExchange)) store.state.sayExchange = '';
        if (mode !== 'say' && (activeStrip === 'tone' || activeStrip === 'vibe')) activeStrip = '';
        if (mode !== 'see' && (activeStrip === 'cast' || activeStrip === 'cast-mood')) activeStrip = '';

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

        const { preview: seePreview, closeStrip } = seeCast.sync({
            mode,
            text: els.input?.value || '',
            mature: !!s.seeNsfw,
            open: composerOpen,
            activeStrip,
        });
        if (closeStrip) activeStrip = '';

        renderStrip(mode, hasDraft, seePreview);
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
        onDraftActivity?.();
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
        resetSeeCast();
        els.input.value = '';
        activeStrip = '';
        lastLeadText = '';
        autoSize(true);
    }

    function clearIdeaHold() {
        if (ideaHoldTimer) {
            clearTimeout(ideaHoldTimer);
            ideaHoldTimer = 0;
        }
        ideaHoldOrigin = null;
    }

    function editIdeaCard(idea, ideaMode) {
        const m = ideaMode === 'talk' ? 'say' : (ideaMode || 'do');
        lastActiveMode = m;
        store.updateSetting('mode', m);
        if (m === 'cue') store.state.cueExact = false;
        els.input.value = idea;
        store.saveDraft(els.input.value);
        activeStrip = '';
        render();
        autoSize(true);
        try { els.input.focus({ preventScroll: true }); } catch { els.input.focus(); }
        viewport?.sync?.();
    }

    function playIdeaCard(idea, ideaMode) {
        const { session } = store.state;
        if (isTurnBusy() || !session.avatar || !session.file) return;
        const m = ideaMode === 'talk' ? 'say' : (ideaMode || 'do');
        const submitMode = m === 'cue' ? 'direct' : m;
        if (!formatInput(idea, submitMode, store.getMessages()).text) return;
        const exchange = (m === 'say' && store.activeSettings().rulesEnabled !== false)
            ? (store.state.sayExchange || '')
            : '';
        if (m === 'say') store.state.sayTone = '';
        clearTimeout(draftSaveTimer);
        draftSaveTimer = 0;
        activeStrip = '';
        store.clearDraft();
        els.input.value = '';
        autoSize(true);
        close();
        onSubmit?.({ mode: submitMode, text: idea, tone: '', exchange });
    }

    function close() {
        flushDraftSave();
        clearIdeaHold();
        seeCast.cancelDebounce();
        store.state.composerOpen = false;
        activeStrip = '';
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
        const overrides = mode === 'see' ? seeCast.getOverrides() : null;
        // Tone & See cast overrides are one-shot; Exchange vibe stays sticky until set Off
        if (mode === 'say') store.state.sayTone = '';
        if (mode === 'see') resetSeeCast();
        clearTimeout(draftSaveTimer);
        draftSaveTimer = 0;
        activeStrip = '';
        store.clearDraft();
        els.input.value = '';
        autoSize(true);
        close();
        onSubmit?.({ mode: submitMode, text, tone, exchange, ...(overrides ? { seeOverrides: overrides } : {}) });
    }

    async function fetchIdeasFor(kind, { refresh = false } = {}) {
        if (ideasInFlight || isTurnBusy()) return;
        const { session } = store.state;
        if (!session.avatar || !session.file) return;
        const gen = session.generation;
        const targetKind = kind === 'events' ? 'events' : 'moves';
        ideasKind = targetKind;
        const key = syncIdeaCache(storyTurnSummary().lastNarrator);
        const cached = targetKind === 'events' ? cachedEvents : cachedMoves;
        if (!refresh && cached) {
            ideaItems = cached;
            activeStrip = 'ideas';
            render();
            return;
        }
        ideasInFlight = true;
        ideaItems = null;
        activeStrip = 'ideas';
        render();
        try {
            const ideas = await onRequestIdeas?.({
                kind: targetKind,
                refresh,
                avoid: targetKind === 'events' ? seenEvents : [],
            }) || [];
            if (store.isCurrent(gen) && passageCacheKey(storyTurnSummary({ needCounts: false }).lastNarrator) === key) {
                if (ideas.length) {
                    if (targetKind === 'events') {
                        cachedEvents = ideas;
                        recordSeenEvents(ideas);
                    } else {
                        cachedMoves = ideas;
                    }
                }
                if (activeStrip === 'ideas' && ideasKind === targetKind) {
                    ideaItems = ideas;
                    render();
                }
            }
        } finally {
            ideasInFlight = false;
            if (store.isCurrent(gen)) render();
        }
    }

    function openEvents() {
        if (isTurnBusy() || !store.state.session.file) return;
        const { narratorCount } = storyTurnSummary();
        if (narratorCount > 0) snoozeUntil = Math.max(snoozeUntil, narratorCount + 1);
        open(false);
        void fetchIdeasFor('events');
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
        await fetchIdeasFor(ideasKind);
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
    els.btnEventOfferOpen?.addEventListener('click', () => {
        retryMenuOpen = false;
        openEvents();
    });
    els.btnEventOfferDismiss?.addEventListener('click', () => {
        const { narratorCount } = storyTurnSummary();
        snoozeUntil = narratorCount + EVENT_OFFER_SNOOZE;
        render();
    });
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
        seeCast.cancelDebounce();
        store.updateSetting('seeNsfw', !store.activeSettings().seeNsfw);
        onPersistSettings?.();
        render();
    });
    els.btnSeeCast?.addEventListener('click', () => {
        activeStrip = seeCast.toggleToken(activeStrip);
        render();
    });
    els.btnStripBack?.addEventListener('click', () => {
        activeStrip = seeCast.handleBack(activeStrip);
        render();
    });

    // Delegated strip clicks
    els.stripBody?.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('button');
        if (!btn) return;
        const castClick = seeCast.handleStripClick(btn.dataset);
        if (castClick.handled) {
            activeStrip = castClick.nextStrip;
            render();
            return;
        }
        const { mode: clickedMode, tone, vibe, later, ideaKind, stripAct } = btn.dataset;

        if (ideaKind !== undefined) {
            if (ideasInFlight) return;
            void fetchIdeasFor(ideaKind);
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
        if (stripAct === 'ideas') {
            void handleIdeasOrExpand();
            return;
        }
        if (stripAct === 'ideas-refresh') {
            if (ideasInFlight) return;
            void fetchIdeasFor(ideasKind, { refresh: true });
        }
    });

    // Stacked Ideas tray: tap to play immediately, hold (420ms) or right-click / Shift+click to edit
    els.ideasTray?.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        const btn = e.target?.closest?.('button[data-idea]');
        if (!btn) return;
        clearIdeaHold();
        suppressNextIdeaClick = false;
        ideaHoldOrigin = { x: e.clientX ?? 0, y: e.clientY ?? 0 };
        const { idea, ideaMode } = btn.dataset;
        ideaHoldTimer = setTimeout(() => {
            ideaHoldTimer = 0;
            ideaHoldOrigin = null;
            suppressNextIdeaClick = true;
            editIdeaCard(idea, ideaMode);
        }, 420);
    });
    els.ideasTray?.addEventListener('pointermove', (e) => {
        if (!ideaHoldTimer || !ideaHoldOrigin) return;
        const dx = (e.clientX ?? 0) - ideaHoldOrigin.x;
        const dy = (e.clientY ?? 0) - ideaHoldOrigin.y;
        if (Math.hypot(dx, dy) > 10) clearIdeaHold();
    });
    els.ideasTray?.addEventListener('pointerup', clearIdeaHold);
    els.ideasTray?.addEventListener('pointerleave', clearIdeaHold);
    els.ideasTray?.addEventListener('pointercancel', clearIdeaHold);
    els.ideasTray?.addEventListener('contextmenu', (e) => {
        const btn = e.target?.closest?.('button[data-idea]');
        if (!btn) return;
        e.preventDefault();
        clearIdeaHold();
        if (suppressNextIdeaClick) return;
        editIdeaCard(btn.dataset.idea, btn.dataset.ideaMode);
    });
    els.ideasTray?.addEventListener('click', (e) => {
        clearIdeaHold();
        const btn = e.target?.closest?.('button[data-idea]');
        if (!btn) return;
        if (suppressNextIdeaClick) {
            suppressNextIdeaClick = false;
            return;
        }
        if (e.shiftKey) {
            editIdeaCard(btn.dataset.idea, btn.dataset.ideaMode);
            return;
        }
        playIdeaCard(btn.dataset.idea, btn.dataset.ideaMode);
    });

    // Tap outside footer/strip/ideas tray closes only the strip (never kills keyboard or composer)
    globalThis.document?.addEventListener('pointerdown', (e) => {
        if (activeStrip && !e.target.closest?.('#composerStrip, #composerFooter, #composerIdeasTray')) {
            activeStrip = '';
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
        onDraftActivity?.();
        const val = els.input.value;
        const hasDraft = val.trim().length > 0;
        let needsFullRender = false;
        if (activeStrip) {
            activeStrip = '';
            needsFullRender = true;
        }
        if (hasDraft && currentMode() === '') {
            store.updateSetting('mode', lastActiveMode || 'do');
            needsFullRender = true;
        }
        scheduleDraftSave(val);
        seeCast.schedulePreview(currentMode(), val);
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

    return { render, open, openEvents, close, closePopover, clearInput, autoSize };
}
