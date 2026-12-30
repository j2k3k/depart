/**
 * Live Cast & Mood Preview Controller for Composer `See` mode.
 *
 * Owns all See-Cast state (preview cache, 250ms input debounce, one-shot
 * leave-out/mood overrides, active member key), token button rendering,
 * inline cast/mood strip rendering, and delegated cast strip actions.
 * `composer.js` remains the single owner of `activeStrip`, `lastStripSig`,
 * and `render()`.
 */
import { orderExpressionSlots, shortMoodLabel } from '../../shared/lib/pictures.js';
import { html, setHtml } from './html.js';
import { normalizeImageUrl } from './painter.js';

const REFS_OFF_COPY = {
    try: 'Portraits off in a Try',
    nsfw: 'Portraits off with NSFW on',
    model: 'Portraits off for this picture model',
};

function renderAvatarXs(url, name) {
    const clean = normalizeImageUrl(url);
    if (clean) return html`<img class="dep-avatar-xs" src="${clean}" alt="" />`;
    const initial = String(name || '?').trim().charAt(0).toUpperCase() || '?';
    return html`<span class="dep-avatar-xs" aria-hidden="true">${initial}</span>`;
}

function hasOverrides(overrides) {
    return Boolean(overrides && (overrides.excluded.size > 0 || Object.keys(overrides.moods).length > 0));
}

function memberAvatarUrl(member, excludedSet) {
    if (!member || member.excluded || excludedSet?.has(member.key)) return '';
    return member.avatarUrl || member.displayPortraitUrl || member.resolvedUrl || member.portraitUrl || '';
}

function memberAutoSlot(member, slotsByKey) {
    if (!member) return null;
    const key = member.autoPoseKey || '';
    if (!key) return null;
    return slotsByKey.get(key) || (member.autoPoseLabel ? { key, label: member.autoPoseLabel } : null);
}

function memberOverrideKey(member, moods) {
    return (member && moods && Object.hasOwn(moods, member.key)) ? moods[member.key] : '';
}

export function createSeeCastController({ btnSeeCast = null, onPreviewSeeShot = null, onRefresh = null } = {}) {
    let seePreview = undefined;
    let seeOverrides = { excluded: new Set(), moods: {} };
    let activeCastKey = '';
    let seeDebounceTimer = 0;
    let lastCastTokenSig = '';

    function cancelDebounce() {
        if (!seeDebounceTimer) return;
        clearTimeout(seeDebounceTimer);
        seeDebounceTimer = 0;
    }

    function reset() {
        cancelDebounce();
        seeOverrides = { excluded: new Set(), moods: {} };
        activeCastKey = '';
        seePreview = undefined;
        lastCastTokenSig = '';
    }

    function computePreview(seeText, mature) {
        if (typeof onPreviewSeeShot !== 'function') {
            seePreview = null;
            return null;
        }
        const rawPreview = onPreviewSeeShot({
            seeText: seeText || '',
            mature: !!mature,
            overrides: { excluded: new Set(seeOverrides.excluded), moods: { ...seeOverrides.moods } },
        });
        seePreview = (rawPreview && rawPreview.available !== false && Array.isArray(rawPreview.cast)) ? rawPreview : null;
        return seePreview;
    }

    function schedulePreview(mode, _text = '') {
        if (mode !== 'see' || typeof onPreviewSeeShot !== 'function') return;
        cancelDebounce();
        seeDebounceTimer = setTimeout(() => {
            seeDebounceTimer = 0;
            onRefresh?.();
        }, 250);
    }

    function sync({ mode, text = '', mature = false, open = true, activeStrip = '', force = false } = {}) {
        if (activeStrip !== 'cast-mood') activeCastKey = '';
        const preview = (mode === 'see' && open)
            ? ((!force && seeDebounceTimer && seePreview !== undefined)
                ? seePreview
                : computePreview(text, mature))
            : null;
        let closeStrip = false;
        if (btnSeeCast) {
            const cast = preview?.cast || [];
            const showCast = mode === 'see' && Boolean(preview) && cast.length > 0;
            btnSeeCast.hidden = !showCast;
            if (!showCast) {
                lastCastTokenSig = '';
                if (activeStrip === 'cast' || activeStrip === 'cast-mood') {
                    activeCastKey = '';
                    closeStrip = true;
                }
            } else {
                const activeCast = cast.filter(m => !m.excluded && !seeOverrides.excluded.has(m.key));
                const picks = (activeCast.length ? activeCast : cast).slice(0, 2);
                const overridden = hasOverrides(seeOverrides);
                btnSeeCast.classList.toggle('is-on', overridden);
                btnSeeCast.classList.toggle('is-dim', !overridden);
                const tokSig = `${activeCast.length}|${overridden ? 1 : 0}|${picks.map(m => `${m.name}:${memberAvatarUrl(m, seeOverrides.excluded)}`).join('|')}`;
                if (tokSig !== lastCastTokenSig) {
                    lastCastTokenSig = tokSig;
                    setHtml(btnSeeCast, html`
                        ${picks.map(m => renderAvatarXs(memberAvatarUrl(m, seeOverrides.excluded), m.name))}
                        <span>Cast ${activeCast.length}</span>
                        ${overridden && html`<span class="dep-draft-dot" aria-hidden="true"></span>`}
                        <span class="dep-caret" aria-hidden="true">&#9662;</span>`);
                }
            }
        }
        return { preview, closeStrip };
    }

    function getOverrides() {
        if (!hasOverrides(seeOverrides)) return null;
        return {
            excluded: [...seeOverrides.excluded],
            moods: { ...seeOverrides.moods },
        };
    }

    function buildStripSig(activeStrip, preview) {
        if (activeStrip !== 'cast' && activeStrip !== 'cast-mood') return '';
        return JSON.stringify({
            activeCastKey,
            offReason: preview?.refCaps?.offReason || '',
            maxRefs: preview?.refCaps?.maxRefs || 0,
            overridden: hasOverrides(seeOverrides),
            cast: (preview?.cast || []).map(m => [
                m.key, m.name, !!m.excluded, memberAvatarUrl(m, seeOverrides.excluded), !!m.refUsed, m.reason || '',
                m.autoPoseKey || '',
                memberOverrideKey(m, seeOverrides.moods),
            ]),
            slots: (preview?.slots || []).map(s => `${s.key}:${s.label}`),
        });
    }

    function renderCastListStrip(stripBodyEl, preview) {
        const cast = preview?.cast || [];
        const slots = orderExpressionSlots(preview?.slots);
        const slotsByKey = new Map(slots.map(s => [s.key, s]));
        const offReason = preview?.refCaps?.offReason || '';
        const maxRefs = Number(preview?.refCaps?.maxRefs) || 0;
        const statusText = REFS_OFF_COPY[offReason] || '';
        setHtml(stripBodyEl, html`
            ${statusText && html`<span class="dep-muted dep-strip-status">${statusText}</span>`}
            ${cast.map((m) => {
                const excluded = Boolean(m.excluded || seeOverrides.excluded.has(m.key));
                const ovKey = memberOverrideKey(m, seeOverrides.moods);
                const autoSlot = memberAutoSlot(m, slotsByKey);
                const ovLabel = ovKey === 'neutral'
                    ? 'Neutral'
                    : (ovKey ? shortMoodLabel(slotsByKey.get(ovKey)?.label || ovKey) : '');
                const isOverridden = Boolean(ovKey);
                const isCap = !excluded && !offReason && !m.refUsed && m.reason === 'cap';
                const usesLora = !excluded && !offReason
                    && ((m.refUsed && Boolean(m.loraRule?.hasRef))
                        || (!m.refUsed && m.reason === 'lora' && (Number(preview?.refCount) || 0) === 0));
                let suffix = 'Auto';
                let title = '';
                if (excluded) {
                    suffix = 'Out';
                    title = `Tap to include ${m.name} again`;
                } else if (offReason || (!m.refUsed && !usesLora)) {
                    suffix = ovLabel ? `${ovLabel} \u00b7 text only` : 'text only';
                    if (isCap && maxRefs > 0) title = `Only ${maxRefs} portrait references fit in one picture`;
                } else if (usesLora) {
                    suffix = ovLabel ? `${ovLabel} \u00b7 LoRA` : (autoSlot ? `${shortMoodLabel(autoSlot.label)} \u00b7 LoRA` : 'LoRA');
                } else if (ovLabel) {
                    suffix = ovLabel;
                } else if (autoSlot) {
                    suffix = shortMoodLabel(autoSlot.label);
                }
                return html`<button type="button" class="dep-strip-chip ${isOverridden ? 'is-active' : ''}" style="gap:5px;" data-cast-key="${m.key}"${title ? html` title="${title}"` : ''}>
                    ${renderAvatarXs(memberAvatarUrl(m, seeOverrides.excluded), m.name)}
                    <span>${excluded ? html`<s>${m.name}</s>` : m.name} <span class="${isOverridden ? '' : 'dep-muted'}">&middot; ${suffix}</span></span>
                </button>`;
            })}
            <a class="dep-strip-chip" style="text-decoration:none;" href="/guide#see-cast-preview" target="_blank" rel="noopener" aria-label="Learn about Cast and moods preview" title="About Cast &amp; moods">?</a>
            ${hasOverrides(seeOverrides) && html`<span class="dep-strip-sep" aria-hidden="true"></span><button type="button" class="dep-strip-chip" data-strip-act="cast-reset">Reset</button>`}`);
        return null;
    }

    function renderCastMoodStrip(stripBodyEl, preview) {
        const cast = preview?.cast || [];
        const member = cast.find(m => m.key === activeCastKey);
        const slots = orderExpressionSlots(preview?.slots);
        const slotsByKey = new Map(slots.map(s => [s.key, s]));
        if (!member) {
            activeCastKey = '';
            return { fallbackStrip: cast.length ? 'cast' : '' };
        }
        const ovKey = memberOverrideKey(member, seeOverrides.moods);
        const autoSlot = memberAutoSlot(member, slotsByKey);
        const autoLabel = autoSlot ? `Auto (${shortMoodLabel(autoSlot.label)})` : 'Auto';
        const chip = (val, label) => html`<button type="button" class="dep-strip-chip ${ovKey === val ? 'is-active' : ''}" data-cast-mood="${val}" aria-pressed="${ovKey === val ? 'true' : 'false'}">${label}</button>`;
        setHtml(stripBodyEl, html`
            <button type="button" class="dep-strip-chip" data-strip-act="cast-back">${member.name}</button>
            ${chip('', autoLabel)}
            ${chip('neutral', 'Neutral')}
            ${slots.map(sl => chip(sl.key, sl.label))}
            <span class="dep-strip-sep" aria-hidden="true"></span>
            <button type="button" class="dep-strip-chip" data-strip-act="cast-leave-out">Leave out</button>`);
        return null;
    }

    function renderStrip(activeStrip, stripBodyEl, preview) {
        if (!stripBodyEl) return null;
        if (activeStrip === 'cast') return renderCastListStrip(stripBodyEl, preview);
        if (activeStrip === 'cast-mood') return renderCastMoodStrip(stripBodyEl, preview);
        return null;
    }

    function toggleToken(activeStrip) {
        cancelDebounce();
        activeCastKey = '';
        return (activeStrip === 'cast' || activeStrip === 'cast-mood') ? '' : 'cast';
    }

    function handleBack(activeStrip) {
        activeCastKey = '';
        return activeStrip === 'cast-mood' ? 'cast' : '';
    }

    function handleStripClick(dataset = {}) {
        const { stripAct, castKey, castMood } = dataset;
        if (castKey !== undefined) {
            if (seeOverrides.excluded.has(castKey)) {
                seeOverrides.excluded.delete(castKey);
                activeCastKey = '';
                return { handled: true, nextStrip: 'cast' };
            }
            activeCastKey = castKey;
            return { handled: true, nextStrip: 'cast-mood' };
        }
        if (castMood !== undefined) {
            if (activeCastKey) {
                if (!castMood) delete seeOverrides.moods[activeCastKey];
                else seeOverrides.moods[activeCastKey] = castMood;
                seeOverrides.excluded.delete(activeCastKey);
            }
            activeCastKey = '';
            return { handled: true, nextStrip: 'cast' };
        }
        if (stripAct === 'cast-back') {
            activeCastKey = '';
            return { handled: true, nextStrip: 'cast' };
        }
        if (stripAct === 'cast-leave-out') {
            if (activeCastKey) {
                seeOverrides.excluded.add(activeCastKey);
                delete seeOverrides.moods[activeCastKey];
            }
            activeCastKey = '';
            return { handled: true, nextStrip: 'cast' };
        }
        if (stripAct === 'cast-reset') {
            seeOverrides = { excluded: new Set(), moods: {} };
            activeCastKey = '';
            return { handled: true, nextStrip: 'cast' };
        }
        return { handled: false, nextStrip: '' };
    }

    return {
        reset,
        cancelDebounce,
        schedulePreview,
        sync,
        getOverrides,
        buildStripSig,
        renderStrip,
        toggleToken,
        handleBack,
        handleStripClick,
    };
}
