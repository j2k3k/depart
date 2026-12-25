/**
 * Voice Studio UI panels (Read Aloud Settings, Character Card Speaking Voice editor,
 * and Recent Temporary Voices) built on canonical `.dep-*` classes with explicit cleanup handles.
 */
import { isAppLocked } from './gate-ui.js';

export function createVoiceStudioUi({
    audio,
    current,
    same,
    request,
    flush,
    createCard,
    notify,
    confirm,
    isLocked,
    isAdmin = () => true,
}) {
    const stopButtons = new Set();
    let mountedSettings = null;
    let mountedRecentHost = null;
    const mountedEditors = new Set();

    const locked = () => Boolean(isLocked?.() || isAppLocked());

    async function playSample(owner, fields, onResult = null) {
        if (locked()) return;
        const signal = audio.start();
        try {
            const sample = await audio.call(owner, fields, signal);
            if (locked() || !same(owner)) return;
            onResult?.(sample);
            await audio.play(sample.wav, signal);
        } finally {
            if (audio.isCurrentSignal(signal)) audio.stop();
        }
    }

    const element = (tag, cls, text) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text) node.textContent = text;
        return node;
    };

    function renderUnconfigured(el) {
        el.textContent = isAdmin() ? 'Read Aloud isn’t set up yet. ' : 'Read Aloud isn’t set up on this host yet.';
        if (isAdmin()) {
            const link = element('a', 'dep-inline-link', 'Set up Read Aloud ->');
            link.href = '/help?step=voices#setup';
            el.append(link);
        }
    }

    const button = (title, handler, extraClass = '') => {
        const b = element('button', `dep-btn dep-btn-sm${extraClass ? ` ${extraClass}` : ''}`, title);
        b.type = 'button';
        b.addEventListener('click', async e => {
            e.preventDefault();
            b.disabled = true;
            try { await handler(); }
            catch (err) {
                if (b.isConnected && !locked()) {
                    notify(err?.reason === 'voice_missing' ? err.message : 'Voice unavailable. Check the card and try again when the host is idle.', err?.reason);
                }
            }
            finally { b.disabled = false; }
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
            if (!btn.isConnected) {
                stopButtons.delete(btn);
                continue;
            }
            btn.hidden = !playing;
        }
    }

    function mountSettings(host) {
        if (!host) return;
        host.replaceChildren();
        const box = element('details', 'dep-studio-box dep-voice-settings');
        box.innerHTML = '<summary>Read aloud</summary><div class="dep-studio-inner">'
            + '<div class="dep-field"><label>New replies on this device</label><select class="dep-select">'
            + '<option value="off">Off</option><option value="full">Narration and characters</option>'
            + '<option value="dialogue">Dialogue only</option><option value="narrator">Narrator only</option></select></div>'
            + '<small>Prepare audio as you play until you leave this story. Tap a speaker for a single reading.</small>'
            + '<div class="dep-field"><label>Forget temporary audio after this many silent turns</label>'
            + '<input class="dep-input" type="number" inputmode="numeric" min="1" max="1000" step="1" value="10" disabled></div>'
            + '<small>Voice settings stay with this story so returning characters can sound familiar. Discarding a Try clears both.</small>'
            + '<small role="status"></small></div>';
        host.prepend(box);
        const mode = box.querySelector('select');
        mode.value = audio.getSessionMode();
        const turns = box.querySelector('input');
        const status = box.querySelector('[role=status]');
        const preview = button('Hear your voice', () => playSample(current(), { action: 'listen-player' }));
        const halt = makeStopButton();
        const controls = element('div', 'dep-voice-controls');
        controls.append(preview, halt);
        controls.hidden = true;
        turns.closest('.dep-field').before(controls);

        mode.onchange = () => { audio.setSessionMode(mode.value); };

        async function refresh(save) {
            if (locked()) return;
            const owner = current();
            turns.disabled = true;
            try {
                const response = await audio.call(owner, { action: 'settings', ...(save ? { turns: Number(turns.value) } : {}) });
                if (locked() || !same(owner) || !box.isConnected) return;
                turns.value = response.turns;
                turns.disabled = false;
                controls.hidden = !response.player;
                halt.hidden = !audio.isPlaying();
                if (response.player) preview.textContent = 'Hear your voice · ' + response.player;
                if (!response.available) {
                    renderUnconfigured(status);
                } else {
                    status.textContent = owner.tryId ? 'Private to this Try.' : save ? 'Saved for this story.' : 'Audio is generated locally on your host.';
                }
            } catch {
                if (!locked() && same(owner) && box.isConnected) status.textContent = 'Could not load voice settings. Reopen this section to retry.';
            }
        }
        turns.onchange = () => {
            if (!turns.value || !turns.checkValidity()) { turns.reportValidity(); return; }
            refresh(true);
        };
        box.ontoggle = () => { if (box.open) refresh(false); };
        mountedSettings = { box, mode, turns, status, controls, preview };
    }

    function openSettingsDetails() {
        if (mountedSettings?.box?.isConnected) {
            mountedSettings.box.open = true;
            mountedSettings.box.scrollIntoView?.({ block: 'nearest' });
        }
    }

    function mountCardEditor(host, book, entry, ensureKey) {
        if (!host) return;
        host.replaceChildren();
        const owner = current();
        const box = element('details', 'dep-studio-box dep-voice-editor');
        box.innerHTML = '<summary>Speaking voice</summary><div class="dep-studio-inner">'
            + '<small class="dep-voice-state" role="status"></small>'
            + '<div class="dep-field"><label>Describe the voice</label><textarea class="dep-input" rows="2" maxlength="1000" autocomplete="off" spellcheck="false" placeholder="A soft Yorkshire accent, quick and slightly breathy"></textarea></div>'
            + '<div class="dep-field"><label>Say their name like</label><input class="dep-input" autocomplete="off" autocorrect="off" spellcheck="false" maxlength="60" placeholder="Optional pronunciation"></div>'
            + '<div class="dep-voice-controls"></div><div class="dep-voice-choices"></div>'
            + '<small class="dep-voice-privacy"></small>'
            + '<small><a class="dep-inline-link" href="/help#voices" target="_blank" rel="noopener">Custom voice guide</a></small></div>';
        host.append(box);
        const directions = box.querySelector('textarea');
        const pronunciation = box.querySelector('input');
        const status = box.querySelector('.dep-voice-state');
        const choices = box.querySelector('.dep-voice-choices');
        const controls = box.querySelector('.dep-voice-controls');
        box.querySelector('.dep-voice-privacy').textContent = owner?.tryId ?
            'Only in this Try. Discard removes the audio and settings.' :
            'Saved voices apply only to this story. Auditions expire after five minutes.';
        let ticket = '', target, infoSeq = 0, auditionSeq = 0, baseStatus = '', unconfigured = false;
        const ref = () => ({ book, uid: entry.uid, name: entry.comment });
        const liveBox = () => same(owner) && box.open && box.isConnected && !locked();
        const validInfo = n => infoSeq === n && liveBox();
        const validAudition = n => auditionSeq === n && liveBox();
        const syncBaseStatus = () => { if (unconfigured) renderUnconfigured(status); else status.textContent = baseStatus; };
        const cancelAudition = (restoreStatus = false) => {
            auditionSeq++;
            choices.replaceChildren();
            if (ticket && same(owner)) request(owner, { action: 'cancel', ticket }).catch(() => {});
            ticket = '';
            if (restoreStatus && status.textContent === 'Audition ready · unsaved' && (unconfigured || baseStatus)) syncBaseStatus();
        };
        const stopButton = makeStopButton();

        async function update(text = '') {
            infoSeq++;
            cancelAudition();
            const n = infoSeq;
            status.textContent = 'Checking voice…';
            controls.replaceChildren();
            try {
                await flush();
                if (!validInfo(n)) return;
                const info = await audio.call(owner, { action: 'info', card: ref() });
                if (!validInfo(n)) return;
                target = info.target;
                pronunciation.value = info.pronunciation ?? '';
                unconfigured = info.available === false && !text;
                baseStatus = unconfigured ? '' : (text || (info.attached ? 'Saved to this card' : info.defaultPreset ?
                    'Using ' + info.defaultPreset + ' by default' : info.remaining ?
                    'Temporary voice · ' + info.remaining + ' silent turns left' :
                    info.remembered ? 'Settings remembered. Recreating may sound slightly different.' : 'No saved voice yet'));
                syncBaseStatus();
                const make = button('Make a voice', () => audition('preview'));
                controls.append(make, stopButton);
                stopButton.hidden = !audio.isPlaying();
                if (info.attached || info.remaining || info.defaultPreset) controls.append(button(info.attached ? 'Listen to saved' : 'Listen to current', () => audition('listen')));
                if (info.remaining && !info.defaultPreset) controls.append(button('Use current voice', () => audition('listen', null, true)));
                if (!info.attached && !info.remaining && info.remembered) controls.append(button('Recreate voice', () => audition('recreate')));
                for (const p of info.presets) controls.append(button('Hear ' + p.id, () => audition('preset', p)));
                if (info.attached || info.remembered) controls.append(button(info.attached ? 'Remove voice' : 'Forget voice details', async () => {
                    if (!await confirm(info.attached ? 'Remove the saved recording and retain the voice settings?' : 'Forget this voice and its settings?')) return;
                    if (!validInfo(n)) return;
                    audio.stop();
                    await audio.call(owner, { action: info.attached ? 'detach' : 'forget', card: target });
                    if (!validInfo(n)) return;
                    await update();
                }));
            } catch (err) {
                if (!validInfo(n) || err?.name === 'AbortError') return;
                const statusCode = Number(err?.status) || 0;
                const rawMsg = String(err?.message || '').trim();
                const isCardErr = err?.serverCode === 'voice_unavailable'
                    || statusCode === 400
                    || statusCode === 404
                    || /unique name|not found|character|card/i.test(rawMsg);
                status.textContent = isCardErr
                    ? 'Give this active character a unique name, then reopen Speaking voice.'
                    : (rawMsg || 'Voice check unavailable right now — try reopening Speaking voice.');
            }
        }

        async function audition(action, preset, promote = false) {
            cancelAudition();
            const n = auditionSeq;
            const signal = audio.start();
            status.textContent = action === 'preview' || action === 'recreate' ? 'Making a voice on your host…' : 'Preparing audio…';
            try {
                if (!unconfigured && ensureKey && (action !== 'listen' || promote)) await ensureKey();
                await flush();
                if (!validAudition(n)) return;
                const result = await audio.call(owner, {
                    action,
                    card: ref(),
                    preset: preset?.id,
                    pronunciation: pronunciation.value.trim() || preset?.pronunciation || '',
                    directions: directions.value.trim(),
                }, signal);
                if (!validAudition(n)) return;
                if (result.target) target = result.target;
                if (preset?.pronunciation && !pronunciation.value) pronunciation.value = preset.pronunciation;
                if (promote) {
                    const latest = await audio.call(owner, { action: 'info', card: ref() }, signal);
                    if (!validAudition(n)) return;
                    target = latest.target;
                }
                status.textContent = (action === 'listen' && !promote)
                    ? (baseStatus || 'Current voice')
                    : 'Audition ready · unsaved';
                if (result.ticket && (action !== 'listen' || promote)) {
                    ticket = result.ticket;
                    const accept = button(owner.tryId ? 'Save in this Try' : 'Save to this card', async () => {
                        audio.stop();
                        await flush();
                        if (!validAudition(n)) return;
                        await audio.call(owner, { action: 'attach', card: target, ticket });
                        if (!validAudition(n)) return;
                        ticket = '';
                        directions.value = '';
                        await update(owner.tryId ? 'Saved in this Try' : 'Saved to this card');
                    }, 'dep-btn-primary');
                    choices.append(accept, button('Listen again', () => playSample(owner, { action: 'listen', card: ref(), ticket })));
                    if (action === 'preview') choices.append(button('Try another', () => audition('preview')));
                }
                await audio.play(result.wav, signal);
            } catch (err) {
                if (validAudition(n) && !signal.aborted) {
                    if (err?.reason === 'voice_missing') {
                        unconfigured = true;
                        renderUnconfigured(status);
                        notify(err.message, err.reason);
                    } else {
                        status.textContent = 'Could not play this voice. Check the name and pronunciation, then try again when the host is idle.';
                    }
                }
            } finally {
                if (audio.isCurrentSignal(signal)) audio.stop();
                if (validAudition(n) && signal.aborted && status.textContent.endsWith('…')) syncBaseStatus();
            }
        }

        box.addEventListener('input', () => cancelAudition(true));
        box.ontoggle = () => {
            if (box.open) update();
            else { infoSeq++; cancelAudition(); directions.value = pronunciation.value = ''; }
        };
        mountedEditors.add({ box, directions, pronunciation, choices });
    }

    function mountRecent(host) {
        if (!host) return;
        const box = element('details', 'dep-studio-box dep-voice-recent-box');
        const list = element('div', 'dep-studio-inner');
        box.append(element('summary', '', 'Recent voices'), list);
        host.replaceChildren(box);
        mountedRecentHost = host;
        const owner = current();

        async function load() {
            if (!box.open || !box.isConnected || !same(owner) || locked()) return;
            list.textContent = 'Checking voices…';
            await flush();
            if (!box.open || !box.isConnected || !same(owner) || locked()) return;
            const result = await audio.call(owner, { action: 'recent' });
            if (!box.open || !box.isConnected || !same(owner) || locked()) return;
            list.textContent = result.recent.length ? '' : 'Temporary voices appear here when you read a passage aloud.';
            for (const item of result.recent) {
                const row = element('div', 'dep-voice-recent');
                row.append(element('b', '', item.name), element('small', '', item.remaining ?
                    item.remaining + ' silent turns left' : 'Settings only · a recreation may sound different'));
                const controls = element('div', 'dep-voice-controls');
                const select = element('select', 'dep-select-mini');
                select.setAttribute('aria-label', 'Choose a character card');
                select.append(new Option('Create a character card', ''));
                result.cards.forEach((c, i) => select.append(new Option(c.name + ' · ' + c.book, i, false, c.name === item.name)));
                let ticket;
                const attach = button(owner.tryId ? 'Save in this Try' : 'Save to card', async () => {
                    let card = select.value === '' ? null : result.cards[Number(select.value)];
                    if (!await confirm(card ? 'Use this voice for ' + card.name + ' in this story, replacing any saved voice?' :
                        'Create a character card for ' + item.name + ' and save this voice?')) return;
                    if (locked()) return;
                    if (!same(owner)) throw new Error('Voice unavailable');
                    if (!card) card = await createCard(item.name, owner);
                    if (locked() || !same(owner)) return;
                    await audio.call(owner, { action: 'attach', id: item.id, ticket, card });
                    if (locked() || !same(owner)) return;
                    notify(owner.tryId ? 'Saved in this Try.' : 'Voice saved to the character card.');
                    await load();
                });
                attach.hidden = true;
                const listen = button(item.remaining ? 'Listen' : 'Recreate', () => playSample(
                    owner,
                    { action: item.remaining ? 'listen' : 'recreate', id: item.id },
                    (voice) => {
                        ticket = voice.ticket;
                        if (ticket) attach.hidden = false;
                    },
                ));
                controls.append(listen, button('Forget', async () => {
                    if (!await confirm('Forget this voice and its settings in this story?')) return;
                    if (locked() || !same(owner)) return;
                    audio.stop();
                    await audio.call(owner, { action: 'forget', id: item.id });
                    if (locked() || !same(owner)) return;
                    await load();
                }), select, attach);
                row.append(controls);
                list.append(row);
            }
        }
        box.ontoggle = () => {
            if (box.open) load().catch(() => { if (!locked() && box.isConnected && box.open) list.textContent = 'Could not load recent voices.'; });
            else list.replaceChildren();
        };
    }

    function clear() {
        if (mountedSettings?.box?.isConnected) {
            mountedSettings.box.open = false;
            mountedSettings.mode.value = 'off';
            mountedSettings.turns.value = '';
            mountedSettings.status.textContent = '';
            mountedSettings.controls.hidden = true;
            mountedSettings.preview.textContent = 'Hear your voice';
        }
        if (mountedRecentHost?.isConnected) mountedRecentHost.replaceChildren();
        for (const ed of mountedEditors) {
            if (!ed.box.isConnected) {
                mountedEditors.delete(ed);
                continue;
            }
            ed.box.open = false;
            ed.directions.value = '';
            ed.pronunciation.value = '';
            ed.choices.replaceChildren();
        }
        syncPlaying(false);
    }

    return {
        mountSettings,
        openSettingsDetails,
        mountCardEditor,
        mountRecent,
        syncPlaying,
        clear,
    };
}
