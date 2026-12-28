/**
 * Story Tools — Display, Appearance & Device Settings section.
 * Mounted in its own DOM slot so Theme/Font/Reveal updates never tear down #voiceSettingsSlot.
 */
import { VALID_THEME_PREFS } from '../../shared/lib/theme-tokens.js';
import { bindSettingControls } from './tools.js';

const THEME_LABELS = Object.freeze({
    default: 'Default',
    dark: 'Dark',
    grimoire: 'Grimoire',
    chronicle: 'Chronicle',
    light: 'Light',
    auto: 'Auto',
});

export function renderDisplaySection({ slotEl, store, onSaveSettings, bindControls = null }) {
    if (!slotEl) return;
    const s = store.activeSettings();
    const rerender = () => renderDisplaySection({ slotEl, store, onSaveSettings, bindControls });

    const rawScale = Number(s.fontScale);
    const fontScale = Number.isFinite(rawScale) ? Math.min(1.5, Math.max(0.85, rawScale)) : 1;

    slotEl.innerHTML = `
        <div id="displayAppearanceCard" class="dep-card">
            <strong>Reading &amp; Appearance</strong>
            <div class="dep-field">
                <label>Theme</label>
                <div class="dep-row-wrap">
                    ${VALID_THEME_PREFS.map(k => `
                        <button type="button" class="dep-chip ${(s.theme || 'default') === k ? 'is-active' : ''}" data-theme-choice="${k}">${THEME_LABELS[k] || k}</button>`).join('')}
                </div>
            </div>
            <div class="dep-field">
                <label>Font</label>
                <div class="dep-row-wrap">
                    ${[['book', 'Book'], ['serif', 'Serif'], ['sans', 'Sans'], ['mono', 'Mono']].map(([k, l]) => `
                        <button type="button" class="dep-chip ${s.font === k ? 'is-active' : ''}" data-font="${k}">${l}</button>`).join('')}
                </div>
            </div>
            <div class="dep-field" style="margin-top:2px;">
                <label for="aiFontScale">Text size: ${Math.round(fontScale * 100)}%</label>
                <input id="aiFontScale" type="range" min="0.85" max="1.5" step="0.05" value="${fontScale}" />
            </div>
            <div class="dep-field">
                <label>Text reveal</label>
                <div class="dep-row-wrap">
                    ${[['sentences', 'Sentences'], ['words', 'Words'], ['instant', 'Instant']].map(([k, l]) => `
                        <button type="button" class="dep-chip ${(s.revealMode || 'sentences') === k ? 'is-active' : ''}" data-reveal="${k}">${l}</button>`).join('')}
                </div>
            </div>
        </div>
        <label class="dep-toggle-row"><span>Keep screen awake while writing</span><input type="checkbox" data-display-set="keepAwake" ${s.keepAwake !== false ? 'checked' : ''} /></label>
        <label class="dep-toggle-row"><span>Auto-sync between devices</span><input type="checkbox" data-display-set="syncEnabled" ${s.syncEnabled !== false ? 'checked' : ''} /></label>`;

    (bindControls || bindSettingControls)(slotEl, {
        store,
        onSaveSettings,
        rerender,
        controls: [
            { sel: '[data-theme-choice]', kind: 'chip', attr: 'themeChoice', key: 'theme', rerender: true },
            { sel: '[data-font]', kind: 'chip', attr: 'font', key: 'font', rerender: true },
            { sel: '[data-reveal]', kind: 'chip', attr: 'reveal', key: 'revealMode', rerender: true },
            { sel: '[data-display-set]', kind: 'toggle', attr: 'displaySet' },
        ],
    });
    const scaleSlider = slotEl.querySelector('#aiFontScale');
    const scaleLabel = slotEl.querySelector('label[for="aiFontScale"]');
    scaleSlider?.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        store.updateSetting('fontScale', val);
        document.documentElement.style.setProperty('--dep-font-scale', String(val));
        if (scaleLabel) scaleLabel.textContent = `Text size: ${Math.round(val * 100)}%`;
    });
    scaleSlider?.addEventListener('change', async () => {
        await onSaveSettings?.();
    });
}
