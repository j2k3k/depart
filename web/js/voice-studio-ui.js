/**
 * Voice Studio UI panels (Read Aloud Settings with Narrator & Player Voice cards,
 * Portrait-parity Character Card Speaking Voice bar + Delivery Takes (0/5) contact sheet,
 * Recent Temporary Voices, and direct Fix Voice launcher).
 */
import { isAppLocked } from './gate-ui.js';
import { html } from './html.js';
import { describeVoiceOption, NARRATOR_PRESETS, STANDARD_DELIVERY_SLOTS } from '../../shared/lib/voice-traits.js';

export function summarizeRecipe(recipe, { compact = false } = {}) {
    if (!recipe) return '';
    if (recipe.ttsVoice) {
        const sp = !compact && Number.isFinite(recipe.speed) && Math.abs(recipe.speed - 1) >= 0.01 ? ` \u00b7 ${recipe.speed.toFixed(2)}\u00d7` : '';
        return `${describeVoiceOption(recipe.ttsVoice).label}${sp}`;
    }
    if (!compact && recipe.source === 'upload') return 'Uploaded custom clip';
    if (!compact && recipe.directions) return recipe.directions.slice(0, 68) + (recipe.directions.length > 68 ? '\u2026' : '');
    return [recipe.accent, recipe.age, recipe.register, recipe.tone].filter(Boolean).join(' \u00b7 ');
}

export function createVoiceStudioUi({
    audio, current, same, request, uploadRequest, flush, createCard,
    openModal, confirm, notify, toast, isLocked, isAdmin = () => true,
}) {
    const stopButtons = new Set();
    let mountedSettings = null, mountedRecent = null, lastSettingsData = null;
    const mountedEditors = new Set();

    const locked = () => Boolean(isLocked?.() || isAppLocked());
    const element = (tag, cls, text) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text) node.textContent = text;
        return node;
    };

    const button = (title, handler, extraClass = '') => {
        const b = element('button', `dep-btn dep-btn-sm${extraClass ? ` ${extraClass}` : ''}`, title);
        b.type = 'button';
        b.addEventListener('click', async e => {
            e.preventDefault();
            b.disabled = true;
            try { await handler(); }
            catch (err) {
                if (b.isConnected && !locked()) {
                    notify(err?.reason === 'voice_missing' ? err.message : (err?.message || 'Voice unavailable. Try again when the host is idle.'), err?.reason);
                }
            } finally { b.disabled = false; }
        });
        return b;
    };

    const makeStopButton = () => {
        const b = button('Stop', () => audio.stop());
        b.hidden = !audio.isPlaying();
        stopButtons.add(b);
        return b;
    };

    function syncPlaying(playing) {
        for (const btn of stopButtons) {
            if (!btn.isConnected) { stopButtons.delete(btn); continue; }
            btn.hidden = !playing;
        }
    }

    async function playSample(owner, fields, onResult = null) {
        if (locked()) return;
        const signal = audio.start({ fromGesture: true });
        try {
            const sample = owner ? await audio.call(owner, fields, signal) : await request(null, fields, signal);
            if (locked() || (owner ? !same(owner) : Boolean(current()))) return;
            onResult?.(sample);
            if (sample?.wav) await audio.play(sample.wav, signal);
        } finally {
            if (audio.isCurrentSignal(signal)) audio.stop();
        }
    }

    const callFor = (owner, cardObj = null) => (f, s) => {
        const body = cardObj && !f.card ? { ...f, card: cardObj } : f;
        return owner ? audio.call(owner, body, s) : request(null, body, s);
    };

    function openLibraryFor(owner, target, targetLabel, onApplied) {
        if (!openModal) return;
        void import('./voice-studio-modal.js').then(({ openMyVoicesModal }) => {
            if (locked() || (owner ? !same(owner) : false)) return;
            openMyVoicesModal({
                openModal, audio, toast, target, targetLabel,
                isTry: Boolean(owner?.tryId), voiceCall: callFor(owner), onApplied,
            });
        }).catch(() => toast?.('Could not load My Voices.', 'error'));
    }

    function blendSourcesFor(target, list = lastSettingsData?.blendSources || []) {
        if (!Array.isArray(list) || !list.length) return [];
        return list.filter((b) => {
            if (target?.kind === 'narrator' && b.ref?.kind === 'narrator') return false;
            if (target?.kind === 'player' && b.ref?.kind === 'player') return false;
            if (target?.kind === 'card' && target.card && b.ref?.kind === 'card'
                && b.ref.card?.uid === target.card.uid && b.ref.card?.book === target.card.book) return false;
            return true;
        });
    }

    function launchStudio({ owner, target, title, engine, cardObj = null, libLabel = '', onSaved, ...rest }) {
        if (!openModal) return;
        void import('./voice-studio-modal.js').then(({ openVoiceStudioModal }) => {
            if (locked() || (owner ? !same(owner) : false)) return;
            openVoiceStudioModal({
                openModal, audio, toast,
                engine: engine || lastSettingsData?.engine || { kind: 'mlx', voices: [], supportsBlend: false },
                isTry: Boolean(owner?.tryId),
                target, title,
                blendSources: rest.blendSources ?? blendSourcesFor(target),
                voiceCall: callFor(owner, cardObj),
                uploadVoiceCall: (f, s) => uploadRequest(owner, cardObj && !f.card ? { ...f, card: cardObj } : f, s),
                onSaved,
                ...(libLabel && !rest.deliverySlot ? { onOpenLibrary: () => openLibraryFor(owner, target, libLabel, onSaved) } : {}),
                ...rest,
            });
        }).catch(() => toast?.('Could not load Voice Studio.', 'error'));
    }

    function launchUpload({ owner, target, title, maxDurationSec = 15, cardObj = null, studioOpts }) {
        if (!openModal) return;
        void import('./voice-upload.js').then(({ openVoiceUploadModal }) => {
            if (locked() || (owner ? !same(owner) : false)) return;
            openVoiceUploadModal({
                openModal, audio, toast, title, maxDurationSec,
                uploadRequest: (f, s) => uploadRequest(owner, { ...f, target, ...(cardObj ? { card: cardObj } : {}) }, s),
                onStaged: (res) => {
                    const nextCard = res?.target || cardObj;
                    const nextTarget = nextCard && target?.kind === 'card' ? { ...target, card: nextCard } : target;
                    launchStudio({ owner, target: nextTarget, cardObj: nextCard, initialStaged: res, ...studioOpts });
                },
            });
        }).catch(() => toast?.('Could not load audio uploader.', 'error'));
    }

    /* ============================================================== */
    /* AI Tab -> Read Aloud (Narrator + Player + Mode + My Voices)    */
    /* ============================================================== */
    function mountSettings(host) {
        if (!host) return;
        host.replaceChildren();
        const box = element('details', 'dep-studio-box dep-voice-settings');
        box.open = true;
        const inner = element('div', 'dep-studio-inner dep-stack-sm');
        box.append(element('summary', '', 'Read aloud'), inner);
        host.prepend(box);
        let settingsData = null;
        let loadFailed = false;
        let advAudioOpen = false;
        let refreshSeq = 0;

        function renderBody() {
            const owner = current();
            const isTry = Boolean(owner?.tryId);
            const curMode = audio.getSessionMode() || 'off';
            const eng = settingsData?.engine || { kind: 'none', voices: [], supportsBlend: false, defaultVoice: '' };
            const available = Boolean(settingsData?.available);
            const narr = settingsData?.narrator || { activePreset: 'classic-literary', isCustom: false, presets: NARRATOR_PRESETS };
            const pv = settingsData?.playerVoice || { mode: 'inherit', source: 'none', hasDefault: false, hasStoryOverride: false };
            const isOpenAi = eng.kind === 'openai-tts';
            const engLabel = !settingsData && !loadFailed ? 'Checking...'
                : (loadFailed ? 'Unavailable' : (!available ? 'Not set up' : (isOpenAi ? `OpenAI-TTS · ${eng.model || 'HTTP'}` : 'MLX · Qwen3-TTS')));

            if (!settingsData && !loadFailed) {
                inner.innerHTML = String(html`
                    <div class="dep-card-row">
                        <span class="dep-chip dep-chip-xs">${engLabel}</span>
                    </div>
                    <div class="dep-muted dep-text-xs">Checking Read Aloud status...</div>`);
                return;
            }
            if (loadFailed) {
                inner.innerHTML = String(html`
                    <div class="dep-card-row">
                        <span class="dep-chip dep-chip-xs">${engLabel}</span>
                    </div>
                    <div class="dep-card dep-card-compact dep-stack-xs">
                        <div class="dep-muted dep-text-xs">Could not load Read Aloud settings right now.</div>
                        <div class="dep-row-wrap"><button id="btnVsRetrySettings" type="button" class="dep-chip dep-chip-accent">Retry</button></div>
                    </div>`);
                inner.querySelector('#btnVsRetrySettings')?.addEventListener('click', () => { loadFailed = false; renderBody(); void refresh(); });
                return;
            }
            if (settingsData && !available) {
                const libCount = Number(settingsData.libraryCount) || 0;
                inner.innerHTML = String(html`
                    <div class="dep-card-row">
                        <span class="dep-chip dep-chip-xs">${engLabel}</span>
                        ${libCount > 0 && html`<button id="btnVsMyVoices" type="button" class="dep-chip">My Voices (${String(libCount)})</button>`}
                    </div>
                    <div class="dep-card dep-card-compact dep-stack-xs">
                        <div class="dep-muted dep-text-xs">Read Aloud isn't set up yet. Connect MLX VoiceDesign or a Kokoro/OpenAI speech server to hear passages aloud.</div>
                        ${isAdmin()
                            ? html`<div class="dep-row-wrap"><a class="dep-btn dep-btn-sm dep-btn-primary" href="/help?step=voices#setup">Set up voices -&gt;</a></div>`
                            : html`<div class="dep-muted dep-text-2xs">Ask the host to finish setup.</div>`}
                    </div>`);
                inner.querySelector('#btnVsMyVoices')?.addEventListener('click', () => openLibraryFor(owner, null, '', () => { void refresh(); }));
                return;
            }
            const playerBadge = pv.source === 'off' ? 'Off (Silent protagonist)'
                : (pv.source === 'story' ? (isTry ? 'Try override' : 'Story override')
                    : (pv.source === 'default' ? 'My default' : (pv.source === 'preset' ? 'Built-in preset' : 'Off (no voice set)')));
            const narrSummary = narr.isCustom
                ? (summarizeRecipe(narr.recipe) || 'Custom narrator')
                : (NARRATOR_PRESETS.find(p => p.id === narr.activePreset)?.label || (narr.worldPackDefault ? 'World Pack narrator' : 'Classic Literary'));
            const narrTarget = { kind: 'narrator', scope: 'story' };
            const playerScope = (!owner || (!pv.hasStoryOverride && !isTry)) ? 'default' : 'story';
            const playerTarget = { kind: 'player', scope: playerScope };

            inner.innerHTML = String(html`
                <div class="dep-card-row">
                    <span class="dep-chip dep-chip-xs">${engLabel}</span>
                    <div class="dep-row-wrap" id="vsSettingsHeaderBtns">
                        <button id="btnVsMyVoices" type="button" class="dep-chip">My Voices (${String(Number(settingsData?.libraryCount) || 0)})</button>
                    </div>
                </div>
                <div class="dep-field">
                    <label>New replies on this device</label>
                    <div class="dep-row-wrap dep-size-chips" role="radiogroup" aria-label="Read aloud mode">
                        ${[['off', 'Off'], ['full', 'Narration + Cast'], ['dialogue', 'Dialogue only'], ['narrator', 'Narrator only']].map(([v, l]) =>
                            html`<button type="button" class="dep-chip ${curMode === v ? 'is-active' : ''}" data-va-mode="${v}">${l}</button>`)}
                    </div>
                </div>
                <div class="dep-card dep-card-compact dep-stack-xs">
                    <div class="dep-card-row">
                        <div class="dep-minw-0"><strong>Narrator voice</strong><div class="dep-muted dep-text-2xs dep-truncate">${narrSummary}</div></div>
                        <div class="dep-row-wrap dep-no-shrink">
                            <button id="btnNarrPlay" type="button" class="dep-chip" ${!available || !owner ? 'disabled' : ''}>Play</button>
                            <button id="btnNarrTweak" type="button" class="dep-chip dep-chip-accent" ${!available || !owner ? 'disabled' : ''}>Tweak…</button>
                            ${!isOpenAi && html`<button id="btnNarrUpload" type="button" class="dep-chip" ${!available || !owner ? 'disabled' : ''}>Upload</button>`}
                            <button id="btnNarrLib" type="button" class="dep-chip" ${!owner ? 'disabled' : ''}>My Voices…</button>
                            ${narr.isCustom && html`<button id="btnNarrReset" type="button" class="dep-chip dep-chip-danger">Reset</button>`}
                        </div>
                    </div>
                    <div class="dep-row-wrap">
                        ${(narr.presets || NARRATOR_PRESETS).map(p => html`<button type="button" class="dep-chip dep-chip-xs ${!narr.isCustom && narr.activePreset === p.id ? 'is-active' : ''}" data-narr-preset="${p.id}" title="${p.summary || ''}" ${!owner ? 'disabled' : ''}>${p.label}</button>`)}
                    </div>
                </div>
                <div class="dep-card dep-card-compact dep-stack-xs">
                    <div class="dep-card-row">
                        <div class="dep-minw-0"><strong>Your voice (Player)</strong><div class="dep-muted dep-text-2xs dep-truncate">${playerBadge}${pv.recipe ? ` · ${summarizeRecipe(pv.recipe)}` : ''}</div></div>
                        <div class="dep-row-wrap dep-no-shrink">
                            ${pv.source !== 'none' && pv.source !== 'off' && html`<button id="btnPlayerPlay" type="button" class="dep-chip" ${!available ? 'disabled' : ''}>Play</button>`}
                            <button id="btnPlayerTweak" type="button" class="dep-chip dep-chip-accent" ${!available ? 'disabled' : ''}>Tweak…</button>
                            ${!isOpenAi && html`<button id="btnPlayerUpload" type="button" class="dep-chip" ${!available ? 'disabled' : ''}>Upload</button>`}
                            <button id="btnPlayerLib" type="button" class="dep-chip">My Voices…</button>
                            ${pv.hasStoryOverride && html`<button id="btnPlayerResetStory" type="button" class="dep-chip">Use default</button>`}
                            ${owner && html`<button id="btnPlayerToggleOff" type="button" class="dep-chip ${pv.mode === 'off' ? 'is-active' : ''}">${pv.mode === 'off' ? 'Turn on' : 'Silent MC'}</button>`}
                        </div>
                    </div>
                </div>
                <details class="dep-studio-box" id="vsAdvAudio" ${advAudioOpen ? 'open' : ''}>
                    <summary>Advanced audio</summary>
                    <div class="dep-studio-inner dep-stack-xs">
                        <div class="dep-field"><label for="vsSilenceTurns">Forget temporary voices after silent turns</label><input id="vsSilenceTurns" class="dep-input" type="number" inputmode="numeric" min="1" max="1000" step="1" value="${String(settingsData?.turns ?? 10)}" ${!owner ? 'disabled' : ''} /></div>
                        <label class="dep-toggle-row"><span>Auto cast variety (spread ensemble voices automatically)</span><input id="vsAutoVariety" type="checkbox" ${settingsData?.autoVariety !== false ? 'checked' : ''} ${!owner ? 'disabled' : ''} /></label>
                    </div>
                </details>
                <small id="vsSettingsStatus" role="status"></small>`);

            inner.querySelector('#vsSettingsHeaderBtns')?.append(makeStopButton());
            const advEl = inner.querySelector('#vsAdvAudio');
            if (advEl) advEl.addEventListener('toggle', () => { advAudioOpen = advEl.open; });
            const statusEl = inner.querySelector('#vsSettingsStatus');
            if (statusEl) {
                statusEl.textContent = isTry ? 'Private to this Try. Global defaults & My Voices are read-only.' : 'Voice settings stay with this story; My Voices & your default Player Voice are private to your account.';
            }

            const onRefresh = () => { void refresh(); };
            inner.querySelectorAll('[data-va-mode]').forEach(b => b.addEventListener('click', () => { audio.setSessionMode(b.dataset.vaMode); renderBody(); }));
            inner.querySelector('#btnVsMyVoices')?.addEventListener('click', () => openLibraryFor(owner, null, '', onRefresh));
            inner.querySelectorAll('[data-narr-preset]').forEach(b => b.addEventListener('click', async () => {
                if (!owner || b.disabled) return;
                b.disabled = true;
                try {
                    if (narr.isCustom) {
                        const ok = await confirm({
                            title: 'Switch Narrator preset?',
                            message: `Remove the custom Narrator recording for this story and switch to ${b.textContent}?`,
                            confirmLabel: 'Switch', danger: true,
                        });
                        if (!ok || locked() || !same(owner)) return;
                        await audio.call(owner, { action: 'detach', target: narrTarget });
                    }
                    const ok = await refresh({ narratorPreset: b.dataset.narrPreset });
                    if (ok && !locked()) toast?.(`Narrator set to ${b.textContent}`, 'ok');
                } catch (err) {
                    if (!locked()) notify(err?.message || 'Could not switch narrator preset.', err?.reason);
                } finally {
                    b.disabled = false;
                }
            }));
            inner.querySelector('#btnNarrPlay')?.addEventListener('click', () => {
                if (owner) void playSample(owner, { action: 'listen', target: narrTarget }).catch(e => { if (!locked()) notify(e?.message || 'Could not play narrator.', e?.reason); });
            });
            const narrStudioOpts = { title: 'Tune voice — Narrator', engine: eng, existingRecipe: narr.recipe || null, existingAttached: true, libLabel: 'Narrator', onSaved: onRefresh };
            inner.querySelector('#btnNarrTweak')?.addEventListener('click', () => { if (owner) launchStudio({ owner, target: narrTarget, ...narrStudioOpts }); });
            inner.querySelector('#btnNarrUpload')?.addEventListener('click', () => { if (owner) launchUpload({ owner, target: narrTarget, title: 'Upload Narrator clip', studioOpts: narrStudioOpts }); });
            inner.querySelector('#btnNarrLib')?.addEventListener('click', () => { if (owner) openLibraryFor(owner, narrTarget, 'Narrator', onRefresh); });
            inner.querySelector('#btnNarrReset')?.addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                if (!owner || btn.disabled) return;
                btn.disabled = true;
                try {
                    if (!(await confirm({ title: 'Reset Narrator voice?', message: 'Remove the custom Narrator recording for this story and return to the selected preset?', confirmLabel: 'Reset', danger: true }))) return;
                    if (locked() || !same(owner)) return;
                    await audio.call(owner, { action: 'detach', target: narrTarget });
                    await refresh();
                } catch (err) {
                    if (!locked()) notify(err?.message || 'Could not reset narrator voice.', err?.reason);
                } finally {
                    btn.disabled = false;
                }
            });
            inner.querySelector('#btnPlayerPlay')?.addEventListener('click', () => {
                void playSample(owner, { action: 'listen', target: { kind: 'player', scope: owner ? 'story' : 'default' } }).catch(e => { if (!locked()) notify(e?.message || 'Could not play your voice.', e?.reason); });
            });
            const playerStudioOpts = {
                title: 'Tune voice — Your Voice', engine: eng, existingRecipe: pv.recipe || null,
                existingAttached: pv.source !== 'none' && pv.source !== 'off', allowScopeToggle: Boolean(owner),
                defaultScope: playerScope, libLabel: 'Your Voice', onSaved: onRefresh,
            };
            inner.querySelector('#btnPlayerTweak')?.addEventListener('click', () => launchStudio({ owner, target: playerTarget, ...playerStudioOpts }));
            inner.querySelector('#btnPlayerUpload')?.addEventListener('click', () => launchUpload({ owner, target: playerTarget, title: 'Upload Your Voice clip', studioOpts: playerStudioOpts }));
            inner.querySelector('#btnPlayerLib')?.addEventListener('click', () => openLibraryFor(owner, playerTarget, 'Your Voice', onRefresh));
            inner.querySelector('#btnPlayerResetStory')?.addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                if (!owner || btn.disabled) return;
                btn.disabled = true;
                try {
                    await audio.call(owner, { action: 'detach', target: { kind: 'player', scope: 'story' } });
                    await refresh({ playerMode: 'inherit' });
                } catch (err) {
                    if (!locked()) notify(err?.message || 'Could not reset story player voice.', err?.reason);
                } finally {
                    btn.disabled = false;
                }
            });
            inner.querySelector('#btnPlayerToggleOff')?.addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                if (!owner || btn.disabled) return;
                btn.disabled = true;
                try {
                    await refresh({ playerMode: pv.mode === 'off' ? 'inherit' : 'off' });
                } catch (err) {
                    if (!locked()) notify(err?.message || 'Could not update player voice mode.', err?.reason);
                } finally {
                    btn.disabled = false;
                }
            });
            const turnsEl = inner.querySelector('#vsSilenceTurns');
            turnsEl?.addEventListener('change', () => {
                if (!turnsEl.value || !turnsEl.checkValidity()) { turnsEl.reportValidity(); return; }
                void refresh({ turns: Number(turnsEl.value) });
            });
            inner.querySelector('#vsAutoVariety')?.addEventListener('change', e => { void refresh({ autoVariety: Boolean(e.target.checked) }); });
        }

        let inFlightRead = null;
        let inFlightReadKey = '';
        async function refresh(patch = null) {
            if (locked()) return false;
            const owner = current();
            const ownerKey = owner ? `${owner.avatar || ''}|${owner.file || ''}|${owner.tryId || ''}` : '';
            if (!patch && inFlightRead && inFlightReadKey === ownerKey) return inFlightRead;
            if (patch) {
                inFlightRead = null;
                inFlightReadKey = '';
            }
            const seq = ++refreshSeq;
            const run = (async () => {
                try {
                    const response = owner
                        ? await audio.call(owner, { action: 'settings', ...(patch || {}) })
                        : await request(null, { action: 'settings' });
                    if (seq !== refreshSeq || locked() || (owner ? !same(owner) : Boolean(current())) || !box.isConnected) return false;
                    loadFailed = false;
                    settingsData = lastSettingsData = response;
                    renderBody();
                    return true;
                } catch {
                    if (seq === refreshSeq && !locked() && box.isConnected) {
                        loadFailed = true;
                        settingsData = null;
                        renderBody();
                    }
                    return false;
                } finally {
                    if (inFlightRead === run) {
                        inFlightRead = null;
                        inFlightReadKey = '';
                    }
                }
            })();
            if (!patch) {
                inFlightRead = run;
                inFlightReadKey = ownerKey;
            }
            return run;
        }

        renderBody();
        void refresh();
        box.ontoggle = () => { if (box.open) void refresh(); };
        mountedSettings = { box, refresh };
    }

    function openSettingsDetails() {
        if (mountedSettings?.box?.isConnected) {
            mountedSettings.box.open = true;
            mountedSettings.box.scrollIntoView?.({ block: 'nearest' });
            void mountedSettings.refresh?.();
        }
    }

    /* ============================================================== */
    /* Story Card -> Portrait-Parity Speaking Voice + Delivery Sheet  */
    /* ============================================================== */
    function mountCardEditor(host, book, entry, ensureKey) {
        if (!host) return;
        for (const ed of [...mountedEditors]) {
            if (!ed.container?.isConnected || ed.host === host) {
                ed.cancelBatch?.();
                mountedEditors.delete(ed);
            }
        }
        host.replaceChildren();
        const owner = current();
        const container = element('div', 'dep-stack-sm dep-voice-editor');
        host.append(container);

        let info = null, target = null, selectedSlot = '';
        let deliveryOpen = false, moodWordsOpen = false;
        const moodWordsDraft = { ...(entry.depart_delivery_mood_words || {}) };
        let batchBusy = false, batchStatus = '', batchCtl = null, infoSeq = 0;

        const ref = () => ({ book, uid: entry.uid, name: entry.comment });
        const liveBox = () => same(owner) && container.isConnected && !locked();

        function renderCardVoice() {
            if (!container.isConnected) return;
            const eng = info?.engine || lastSettingsData?.engine || { kind: 'none', voices: [], supportsBlend: false };
            const isOpenAi = eng.kind === 'openai-tts';
            const available = Boolean(info?.available);
            const hasVoice = Boolean(info?.attached || info?.remaining || info?.defaultPreset);
            const slots = info?.deliverySlots || STANDARD_DELIVERY_SLOTS;
            const takes = info?.deliveryTakes || {};
            const filledCount = slots.filter(s => takes[s.key]?.exists).length;
            const missingSlots = slots.filter(s => !takes[s.key]?.exists);
            if (!selectedSlot && slots.length) selectedSlot = slots[0].key;
            const selSlotObj = slots.find(s => s.key === selectedSlot) || slots[0];
            const selHasTake = Boolean(selSlotObj && takes[selSlotObj.key]?.exists);
            const blendList = Array.isArray(info?.blendSources)
                ? info.blendSources.filter(b => !(b.ref?.kind === 'card' && b.ref.card?.uid === entry.uid && b.ref.card?.book === book))
                : [];
            const unconfiguredHtml = isAdmin()
                ? html`Read Aloud isn’t set up yet. <a class="dep-inline-link" href="/help?step=voices#setup">Set up Read Aloud -&gt;</a>`
                : html`Read Aloud isn’t set up on this host yet.`;
            const statusLine = !info ? 'Checking voice…'
                : (info._error ? info._error
                    : (!available ? ''
                        : (info.attached ? `Saved voice${summarizeRecipe(info.recipe) ? ` · ${summarizeRecipe(info.recipe)}` : ''}`
                            : (info.defaultPreset ? `Using ${info.defaultPreset} preset by default`
                                : (info.remaining ? `Temporary voice · ${info.remaining} silent turns left`
                                    : (info.remembered ? 'Voice settings remembered (tap Tweak to recreate)' : 'No saved voice yet'))))));

            container.innerHTML = String(html`
                <div class="dep-card dep-card-compact dep-stack-xs">
                    <div class="dep-card-row">
                        <div class="dep-minw-0">
                            <strong>Speaking voice</strong> <small><a class="dep-inline-link" href="/help#voices" target="_blank" rel="noopener">Custom voice guide</a></small>
                            <div class="dep-muted dep-text-2xs dep-truncate" role="status">${info && !available && !info._error ? unconfiguredHtml : statusLine}</div>
                        </div>
                        <div class="dep-row-wrap dep-no-shrink" id="cvActionBtns">
                            ${hasVoice && html`<button id="btnCvPlay" type="button" class="dep-chip" ${!available ? 'disabled' : ''}>Play</button>`}
                            <button id="btnCvTweak" type="button" class="dep-chip dep-chip-accent" ${!available ? 'disabled' : ''}>${hasVoice ? 'Tweak…' : 'Create voice…'}</button>
                            ${!isOpenAi && blendList.length > 0 && html`<button id="btnCvMatch" type="button" class="dep-chip" ${!available ? 'disabled' : ''}>Match another…</button>`}
                            ${!isOpenAi && html`<button id="btnCvUpload" type="button" class="dep-chip" ${!available ? 'disabled' : ''}>Upload clip</button>`}
                            <button id="btnCvLib" type="button" class="dep-chip">My Voices…</button>
                            ${(info?.attached || info?.remembered) && html`<button id="btnCvRemove" type="button" class="dep-chip dep-chip-danger">Remove</button>`}
                        </div>
                    </div>
                </div>
                <details class="dep-studio-box" id="cvDeliveryDetails" ${deliveryOpen ? 'open' : ''}>
                    <summary>Delivery takes (${String(filledCount)}/${String(slots.length)})</summary>
                    <div class="dep-studio-inner dep-stack-sm">
                        ${isOpenAi
                            ? html`<div class="dep-muted dep-text-xs">OpenAI-TTS automatically modulates pacing and delivery instructions when matching Mood words appear next to dialogue.</div>`
                            : html`
                                <div class="dep-muted dep-text-xs">${info?.attached ? 'Optional expressive clips in this character’s voice. Depart switches automatically when matching mood words appear.' : 'Save a base speaking voice above first to generate or upload expressive delivery takes.'}</div>
                                <div class="dep-contact-sheet">
                                    ${slots.map(slot => {
                                        const filled = Boolean(takes[slot.key]?.exists);
                                        return html`<button type="button" class="dep-contact-cell" data-dt-slot="${slot.key}">
                                            <div class="dep-contact-tile is-audio ${slot.key === selectedSlot ? 'is-selected' : ''} ${filled ? 'is-filled' : 'dep-portrait-empty'}"><span aria-hidden="true">${filled ? '>' : '+'}</span></div>
                                            <span class="dep-contact-cap">${slot.shortLabel || slot.label}</span>
                                        </button>`;
                                    })}
                                </div>
                                ${batchBusy
                                    ? html`<div class="dep-card-row"><span class="dep-muted dep-text-xs">${batchStatus || 'Generating delivery takes…'}</span><button id="btnDtCancelBatch" type="button" class="dep-chip dep-chip-danger">Cancel</button></div>`
                                    : html`<div class="dep-row-wrap">
                                        ${selHasTake && html`<button id="btnDtPlay" type="button" class="dep-chip">Play ${selSlotObj?.shortLabel}</button>`}
                                        <button id="btnDtTweak" type="button" class="dep-chip dep-chip-accent" ${!info?.attached || !available ? 'disabled' : ''}>${selHasTake ? `Tweak ${selSlotObj?.shortLabel}…` : `Generate ${selSlotObj?.shortLabel}…`}</button>
                                        <button id="btnDtUpload" type="button" class="dep-chip" ${!info?.attached || !available ? 'disabled' : ''}>Upload clip</button>
                                        ${selHasTake && html`<button id="btnDtRemove" type="button" class="dep-chip dep-chip-danger">Remove</button>`}
                                        ${missingSlots.length > 1 && html`<button id="btnDtFillMissing" type="button" class="dep-chip" ${!info?.attached || !available ? 'disabled' : ''}>Generate missing (${String(missingSlots.length)})</button>`}
                                    </div>`}`}
                        <details class="dep-studio-box" id="cvMoodWordsDetails" ${moodWordsOpen ? 'open' : ''}>
                            <summary>Mood words for ${entry.comment || 'character'}</summary>
                            <div class="dep-studio-inner dep-stack-xs">
                                <div class="dep-muted dep-text-2xs">Comma-separated words in narration next to dialogue that trigger each delivery. Save card to persist changes.</div>
                                ${slots.map(slot => html`<div class="dep-field">
                                    <label for="dmw_${slot.key}">${slot.label}</label>
                                    <input id="dmw_${slot.key}" class="dep-input" maxlength="240" data-delivery-mood-words="${slot.key}" placeholder="${(slot.defaultMoodWords || []).slice(0, 6).join(', ')}" value="${moodWordsDraft[slot.key] || ''}" />
                                </div>`)}
                            </div>
                        </details>
                    </div>
                </details>`);

            container.querySelector('#cvActionBtns')?.append(makeStopButton());
            const delDet = container.querySelector('#cvDeliveryDetails');
            if (delDet) delDet.addEventListener('toggle', () => { deliveryOpen = delDet.open; });
            const mwDet = container.querySelector('#cvMoodWordsDetails');
            if (mwDet) mwDet.addEventListener('toggle', () => { moodWordsOpen = mwDet.open; });
            container.querySelectorAll?.('[data-delivery-mood-words]')?.forEach(inp => inp.addEventListener('input', () => {
                if (inp.dataset.deliveryMoodWords) moodWordsDraft[inp.dataset.deliveryMoodWords] = inp.value;
            }));

            const prepCard = async () => {
                if (ensureKey) await ensureKey();
                await flush();
                if (!liveBox()) return null;
                const latest = await audio.call(owner, { action: 'info', card: ref() }).catch(() => null);
                if (!liveBox()) return null;
                if (latest) { info = latest; target = latest.target || target; }
                return target || ref();
            };
            const openCardStudio = async ({ mode = 'design', slot = null, initialStaged = null } = {}) => {
                const resolved = await prepCard();
                if (!resolved || !liveBox()) return;
                launchStudio({
                    owner, engine: info?.engine || eng, cardObj: resolved,
                    target: { kind: 'card', scope: 'story', card: resolved },
                    title: slot ? `Tune ${slot.shortLabel} — ${entry.comment}` : `Tune voice — ${entry.comment}`,
                    existingRecipe: info?.recipe || null,
                    existingAttached: slot ? Boolean(info?.deliveryTakes?.[slot.key]?.exists) : Boolean(info?.attached),
                    deliverySlot: slot, blendSources: blendList, initialMode: mode, initialStaged,
                    libLabel: slot ? '' : entry.comment,
                    onSaved: () => { void loadInfo(); },
                });
            };

            container.querySelector('#btnCvPlay')?.addEventListener('click', () => {
                void playSample(owner, { action: 'listen', card: ref() }).catch(e => { if (!locked()) notify(e?.message || 'Could not play voice.', e?.reason); });
            });
            container.querySelector('#btnCvTweak')?.addEventListener('click', () => { void openCardStudio({ mode: 'design' }); });
            container.querySelector('#btnCvMatch')?.addEventListener('click', () => { void openCardStudio({ mode: 'blend' }); });
            container.querySelector('#btnCvUpload')?.addEventListener('click', async () => {
                const cardObj = await prepCard();
                if (!cardObj || !liveBox()) return;
                launchUpload({
                    owner, cardObj, target: { kind: 'card', scope: 'story', card: cardObj },
                    title: `Upload clip — ${entry.comment}`, maxDurationSec: 15,
                    studioOpts: { title: `Tune voice — ${entry.comment}`, engine: info?.engine || eng, existingRecipe: info?.recipe || null, existingAttached: Boolean(info?.attached), blendSources: blendList, libLabel: entry.comment, onSaved: () => { void loadInfo(); } },
                });
            });
            container.querySelector('#btnCvLib')?.addEventListener('click', async () => {
                const cardObj = await prepCard();
                if (!cardObj || !liveBox()) return;
                openLibraryFor(owner, { kind: 'card', scope: 'story', card: cardObj }, entry.comment, () => { void loadInfo(); });
            });
            container.querySelector('#btnCvRemove')?.addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                if (btn.disabled) return;
                btn.disabled = true;
                try {
                    const ok = await confirm({
                        title: info?.attached ? 'Remove saved voice?' : 'Forget voice settings?',
                        message: info?.attached ? `Remove the saved voice recording and delivery takes for ${entry.comment}?` : `Forget remembered voice settings for ${entry.comment}?`,
                        confirmLabel: 'Remove', danger: true,
                    });
                    if (!ok || !liveBox()) return;
                    audio.stop();
                    await audio.call(owner, { action: info.attached ? 'detach' : 'forget', card: target || ref() });
                    if (liveBox()) await loadInfo();
                } catch (err) {
                    if (!locked()) notify(err?.message || 'Could not remove voice.', err?.reason);
                } finally {
                    btn.disabled = false;
                }
            });
            container.querySelectorAll?.('[data-dt-slot]')?.forEach(b => b.addEventListener('click', () => { selectedSlot = b.dataset.dtSlot; renderCardVoice(); }));
            container.querySelector('#btnDtPlay')?.addEventListener('click', () => {
                if (selSlotObj) void playSample(owner, { action: 'listen', target: { kind: 'card', card: target || ref(), slot: selSlotObj.key }, card: target || ref() }).catch(e => { if (!locked()) notify(e?.message || 'Could not play take.', e?.reason); });
            });
            container.querySelector('#btnDtTweak')?.addEventListener('click', () => { if (selSlotObj) void openCardStudio({ slot: selSlotObj }); });
            container.querySelector('#btnDtUpload')?.addEventListener('click', async () => {
                if (!selSlotObj) return;
                const cardObj = await prepCard();
                if (!cardObj || !liveBox()) return;
                launchUpload({
                    owner, cardObj, target: { kind: 'card', scope: 'story', card: cardObj, slot: selSlotObj.key },
                    title: `Upload ${selSlotObj.shortLabel} — ${entry.comment}`, maxDurationSec: 10,
                    studioOpts: { title: `Tune ${selSlotObj.shortLabel} — ${entry.comment}`, engine: info?.engine || eng, existingRecipe: info?.recipe || null, existingAttached: Boolean(info?.deliveryTakes?.[selSlotObj.key]?.exists), deliverySlot: selSlotObj, blendSources: blendList, onSaved: () => { void loadInfo(); } },
                });
            });
            container.querySelector('#btnDtRemove')?.addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                if (!selSlotObj || btn.disabled) return;
                btn.disabled = true;
                try {
                    await audio.call(owner, { action: 'detach', target: { kind: 'card', card: target || ref(), slot: selSlotObj.key }, card: target || ref() });
                    if (liveBox()) await loadInfo();
                } catch (err) {
                    if (!locked()) notify(err?.message || 'Could not remove delivery take.', err?.reason);
                } finally {
                    btn.disabled = false;
                }
            });
            container.querySelector('#btnDtCancelBatch')?.addEventListener('click', () => batchCtl?.abort());
            container.querySelector('#btnDtFillMissing')?.addEventListener('click', async () => {
                if (batchBusy || !missingSlots.length) return;
                const cardObj = await prepCard();
                if (!cardObj || !liveBox()) return;
                batchBusy = true; batchCtl = new AbortController();
                const sig = batchCtl.signal;
                const bid = `dt_${Math.random().toString(36).slice(2, 10)}`;
                const designTickets = [], readyTickets = [];
                try {
                    for (let i = 0; i < missingSlots.length; i++) {
                        sig.throwIfAborted();
                        const s = missingSlots[i];
                        batchStatus = `Designing ${s.shortLabel} (${i + 1}/${missingSlots.length})…`;
                        renderCardVoice();
                        const res = await audio.call(owner, {
                            action: 'preview', target: { kind: 'card', card: cardObj, slot: s.key }, card: cardObj,
                            batchId: bid, keepSiblings: i > 0, phase: 'design', directions: s.instructHint, auditionText: s.designLine,
                        }, sig);
                        designTickets.push({ slot: s, ticket: res.ticket });
                    }
                    for (let i = 0; i < designTickets.length; i++) {
                        sig.throwIfAborted();
                        const { slot: s, ticket } = designTickets[i];
                        batchStatus = `Matching ${entry.comment}'s voice for ${s.shortLabel} (${i + 1}/${designTickets.length})…`;
                        renderCardVoice();
                        const res = await audio.call(owner, {
                            action: 'revoice', target: { kind: 'card', card: cardObj, slot: s.key }, card: cardObj,
                            batchId: bid, designTicket: ticket, prosodySource: 'fresh', anchorBlend: 0.85, auditionText: s.auditionLine,
                        }, sig);
                        readyTickets.push({ slot: s.key, ticket: res.ticket });
                    }
                    await audio.call(owner, { action: 'attach', target: { kind: 'card', card: cardObj }, card: cardObj, tickets: readyTickets }, sig);
                    if (!locked()) toast?.(`Generated ${readyTickets.length} delivery takes`, 'ok');
                } catch (err) {
                    if (!sig.aborted && !locked()) toast?.(err?.message || 'Delivery take batch failed.', 'error');
                    if (!locked()) void request(owner, { action: 'cancel', batchId: bid }).catch(() => {});
                } finally {
                    batchBusy = false; batchStatus = ''; batchCtl = null;
                    if (liveBox()) await loadInfo();
                }
            });
        }

        async function loadInfo() {
            const n = ++infoSeq;
            renderCardVoice();
            try {
                await flush();
                if (n !== infoSeq || !liveBox()) return;
                info = await audio.call(owner, { action: 'info', card: ref() });
                if (n !== infoSeq || !liveBox()) return;
                target = info.target || ref();
                renderCardVoice();
            } catch (err) {
                if (n === infoSeq && liveBox()) {
                    info = { available: false, _error: err?.message || 'Could not load voice details.', attached: false, deliveryTakes: {}, deliverySlots: STANDARD_DELIVERY_SLOTS, blendSources: [] };
                    renderCardVoice();
                }
            }
        }

        void loadInfo();
        mountedEditors.add({ host, container, cancelBatch: () => batchCtl?.abort() });
    }

    /* ============================================================== */
    /* Recent Temporary Voices (with 1-tap Tweak… + Inline Confirm)   */
    /* ============================================================== */
    function mountRecent(host) {
        if (!host) return;
        const box = element('details', 'dep-studio-box dep-voice-recent-box');
        const list = element('div', 'dep-studio-inner');
        box.append(element('summary', '', 'Recent voices'), list);
        host.replaceChildren(box);
        const owner = current();
        let loadSeq = 0;

        async function load({ silent = false } = {}) {
            const seq = ++loadSeq;
            if (!box.open || !box.isConnected || !same(owner) || locked()) return;
            if (!silent) list.textContent = 'Checking voices…';
            await flush();
            if (seq !== loadSeq || !box.open || !box.isConnected || !same(owner) || locked()) return;
            const result = await audio.call(owner, { action: 'recent' });
            if (seq !== loadSeq || !box.open || !box.isConnected || !same(owner) || locked()) return;
            list.textContent = result.recent.length ? '' : 'Temporary voices appear here when you read a passage aloud.';
            const distinctBooks = new Set((result.cards || []).map(c => c.book).filter(Boolean));
            const primaryBook = (result.cards || []).find(c => c.book && /^Chat Book\b/i.test(c.book))?.book || '';
            const formatCardOpt = (c) => {
                if (distinctBooks.size <= 1 || !c.book) return c.name;
                return c.book === primaryBook ? `${c.name} (this story)` : `${c.name} (${c.book})`;
            };
            for (const item of result.recent) {
                const row = element('div', 'dep-voice-recent');
                row.append(element('b', '', item.name), element('small', '', item.remaining ? `${item.remaining} silent turns left` : 'Settings only · a recreation may sound different'));
                const controls = element('div', 'dep-voice-controls');
                const select = element('select', 'dep-select-mini');
                select.setAttribute('aria-label', 'Choose a character card');
                select.append(new Option('Create a character card', ''));
                result.cards.forEach((c, i) => select.append(new Option(formatCardOpt(c), i, false, c.name === item.name)));
                let ticket;
                const attach = button(owner.tryId ? 'Save in this Try' : 'Save to card', async () => {
                    let card = select.value === '' ? null : result.cards[Number(select.value)];
                    const ok = await confirm({
                        title: card ? `Use for ${card.name}?` : `Create card for ${item.name}?`,
                        message: card ? `Replace any saved voice on ${card.name} in this story?` : `Create a character card for ${item.name} and save this voice?`,
                        confirmLabel: 'Save',
                    });
                    if (!ok || locked()) return;
                    if (!same(owner)) throw new Error('Voice unavailable');
                    if (!card) card = await createCard(item.name, owner);
                    if (locked() || !same(owner)) return;
                    await audio.call(owner, { action: 'attach', sourceId: item.id, id: item.id, ticket, card });
                    if (locked() || !same(owner)) return;
                    notify(owner.tryId ? 'Saved in this Try.' : 'Voice saved to the character card.');
                    await load();
                });
                attach.hidden = true;
                const listen = button(item.remaining ? 'Listen' : 'Recreate', () => playSample(
                    owner, { action: item.remaining ? 'listen' : 'recreate', id: item.id },
                    voice => { ticket = voice.ticket; if (ticket) attach.hidden = false; },
                ));
                const tweak = button('Tweak…', async () => {
                    let eng = result.engine || lastSettingsData?.engine || null;
                    if (!eng && same(owner) && !locked()) {
                        const s = await audio.call(owner, { action: 'settings' }).catch(() => null);
                        if (s?.engine) { lastSettingsData = s; eng = s.engine; }
                    }
                    if (!same(owner) || locked()) return;
                    launchStudio({
                        owner, engine: eng, target: { kind: 'temp', id: item.id }, title: `Tune voice — ${item.name}`,
                        existingRecipe: item.recipe || null, existingAttached: Boolean(item.remaining),
                        onCreateCardForTemp: () => createCard(item.name, owner), onSaved: () => { void load(); },
                    });
                });
                controls.append(listen, makeStopButton(), tweak, button('Forget', async () => {
                    if (!(await confirm({ title: `Forget ${item.name}'s voice?`, message: 'Forget this temporary voice and its settings in this story?', confirmLabel: 'Forget', danger: true })) || locked() || !same(owner)) return;
                    audio.stop();
                    await audio.call(owner, { action: 'forget', id: item.id });
                    if (!locked() && same(owner)) await load();
                }), select, attach);
                row.append(controls);
                list.append(row);
            }
        }
        box.ontoggle = () => {
            if (box.open) load().catch(() => { if (!locked() && box.isConnected && box.open) list.textContent = 'Could not load recent voices.'; });
            else list.replaceChildren();
        };
        mountedRecent = { host, box, load };
    }

    function refreshRecent() {
        if (mountedRecent?.box?.open && mountedRecent.box.isConnected && !mountedRecent.box.closest?.('[hidden]') && lastSettingsData?.available !== false && !locked()) {
            void mountedRecent.load({ silent: true }).catch(() => {});
        }
    }

    function refreshSettings() {
        if (mountedSettings?.box?.isConnected && !locked()) {
            void mountedSettings.refresh?.();
        }
    }

    async function openFixVoiceModal(playbackInfo, { cardRef = null, ensureCardKey = null } = {}) {
        const owner = current();
        if (!owner || !openModal || locked()) return false;
        const settings = await audio.call(owner, { action: 'settings' }).catch(() => null);
        if (locked() || !same(owner)) return false;
        if (settings) lastSettingsData = settings;
        const eng = settings?.engine || { kind: 'mlx', voices: [], supportsBlend: false };
        const kind = playbackInfo?.kind;
        const refreshSettings = () => { void mountedSettings?.refresh?.(); };

        if (kind === 'narrator') {
            launchStudio({ owner, engine: eng, target: { kind: 'narrator', scope: 'story' }, title: 'Tune voice — Narrator', existingRecipe: settings?.narrator?.recipe || null, existingAttached: true, libLabel: 'Narrator', onSaved: refreshSettings });
            return true;
        }
        if (kind === 'player') {
            const pv = settings?.playerVoice || {};
            const scope = (!owner.tryId && !pv.hasStoryOverride) ? 'default' : 'story';
            launchStudio({ owner, engine: eng, target: { kind: 'player', scope }, title: 'Tune voice — Your Voice', existingRecipe: pv.recipe || null, existingAttached: pv.source !== 'none' && pv.source !== 'off', allowScopeToggle: true, defaultScope: scope, libLabel: 'Your Voice', onSaved: refreshSettings });
            return true;
        }
        if (kind === 'character' && cardRef) {
            if (ensureCardKey) await ensureCardKey();
            await flush();
            if (locked() || !same(owner)) return false;
            const info = await audio.call(owner, { action: 'info', card: cardRef }).catch(() => null);
            if (locked() || !same(owner) || !info?.target) return false;
            launchStudio({
                owner, engine: eng, cardObj: info.target, target: { kind: 'card', scope: 'story', card: info.target },
                title: `Tune voice — ${playbackInfo.label || cardRef.name || 'Character'}`,
                existingRecipe: info.recipe || null, existingAttached: Boolean(info.attached),
                blendSources: Array.isArray(info.blendSources) ? info.blendSources : blendSourcesFor({ kind: 'card', card: info.target }),
                libLabel: playbackInfo.label || 'Character',
            });
            return true;
        }
        if (kind === 'character' && playbackInfo?.speakerId) {
            launchStudio({ owner, engine: eng, target: { kind: 'temp', id: playbackInfo.speakerId }, title: `Tune voice — ${playbackInfo.label || 'Character'}`, existingAttached: true, onCreateCardForTemp: () => createCard(playbackInfo.label || 'Character', owner) });
            return true;
        }
        return false;
    }

    function cancelBatches() {
        for (const ed of [...mountedEditors]) {
            ed.cancelBatch?.();
            if (!ed.container?.isConnected) mountedEditors.delete(ed);
        }
    }

    function discardStagedForCard() {
        cancelBatches();
        const owner = current();
        if (owner && !locked()) void request(owner, { action: 'cancel' }).catch(() => {});
    }

    function clear() {
        cancelBatches();
        lastSettingsData = null;
        mountedEditors.clear();
        if (mountedSettings?.box?.isConnected) mountedSettings.box.open = false;
        if (mountedRecent?.host?.isConnected) mountedRecent.host.replaceChildren();
        mountedRecent = null;
        syncPlaying(false);
    }

    return { mountSettings, refreshSettings, openSettingsDetails, mountCardEditor, mountRecent, refreshRecent, openFixVoiceModal, cancelBatches, discardStagedForCard, syncPlaying, clear };
}
