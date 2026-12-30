/**
 * Guided Scene Tweak modal ("Tweak picture") for refining or repainting a passage image.
 *
 * Pure, narrow modal module: owns modal markup, Edit vs New mode toggle, Advanced
 * prompt editor / AI rewrite sync, and Cmd/Ctrl+Enter submission. All painting state
 * and job orchestration stay in `painter.js`.
 */
import { stripRefTags } from '../../shared/lib/pictures.js';
import { html } from './html.js';

const EDIT_MODE_HINT = 'Keeps this composition and applies your note directly.';
const NEW_MODE_HINT = 'Paints a fresh composition steered by your note.';

function renderGuidedPaintBody({ allowSceneEdit, isTry, isMature }) {
    const fallbackHint = isTry
        ? 'Try mode paints a fresh shot from this scene prompt with your note (no saved portraits).'
        : (isMature
            ? 'Mature mode paints a fresh shot from this prompt with your note.'
            : 'Paints a fresh shot from this scene prompt with your note.');

    const modeSection = allowSceneEdit
        ? html`<div class="dep-seg-row">
                <span class="dep-muted dep-text-xs">Mode</span>
                <div class="dep-seg" role="radiogroup" aria-label="Tweak mode">
                    <button type="button" class="dep-seg-btn is-active" data-guide-mode="edit" role="radio" aria-checked="true">Edit this picture</button>
                    <button type="button" class="dep-seg-btn" data-guide-mode="new" role="radio" aria-checked="false">New shot with note</button>
                </div>
            </div>
            <div class="dep-muted dep-text-xs" id="guidedPaintModeHint">${EDIT_MODE_HINT}</div>`
        : html`<div class="dep-muted dep-text-xs">${fallbackHint}</div>`;

    const aiRewriteSection = !isMature
        ? html`<label class="dep-toggle-row"><span>Rewrite full prompt with story AI</span>
                <input type="checkbox" id="guidedPaintRewriteAi" /></label>
            <small>Optional. Uses the story model to rewrite the description; slower while the image model is warm.</small>`
        : '';

    return html`${modeSection}
        <div class="dep-field">
            <label for="guidedPaintNote">What should change?</label>
            <textarea id="guidedPaintNote" name="guided_paint_note" class="dep-input" rows="3" autocomplete="off" autocapitalize="sentences" data-form-type="other" data-lpignore="true" data-1p-ignore="true" placeholder="e.g. warmer firelight, softer smile, move the lantern to the table"></textarea>
        </div>
        <details class="dep-studio-box">
            <summary>Advanced: prompt options</summary>
            <div class="dep-studio-inner">
                <div class="dep-field">
                    <label for="guidedPaintPrompt">Scene prompt</label>
                    <textarea id="guidedPaintPrompt" name="guided_paint_prompt" class="dep-input" rows="4" autocomplete="off" data-form-type="other" data-lpignore="true" data-1p-ignore="true"></textarea>
                    <small>Editing this directly paints a new shot with your text (portrait links stay attached when allowed).</small>
                </div>
                ${aiRewriteSection}
            </div>
        </details>`;
}

export function openGuidedPaintModal({
    openModal,
    toast,
    sourceIndex = 0,
    sourcePrompt = '',
    allowSceneEdit = false,
    isTry = false,
    isMature = false,
    onSubmit,
}) {
    if (typeof openModal !== 'function') return false;
    const rawSourcePrompt = typeof sourcePrompt === 'string' ? sourcePrompt.trim() : '';
    const baseEditablePrompt = stripRefTags(rawSourcePrompt);
    let selectedMode = allowSceneEdit ? 'edit' : 'new';
    let noteEl = null;
    let promptEl = null;
    let rewriteEl = null;

    const submit = (close, replaceIndex) => {
        const note = String(noteEl?.value || '').trim();
        const editedPrompt = String(promptEl?.value || '').trim();
        const promptChanged = editedPrompt !== baseEditablePrompt;
        const rewriteWithAi = Boolean(rewriteEl?.checked);
        if (!note && !promptChanged && !rewriteWithAi) {
            toast?.('Describe what should change, or edit the prompt in Advanced.', 'info');
            return;
        }
        const guideMode = (allowSceneEdit && selectedMode === 'edit' && !promptChanged && !rewriteWithAi) ? 'edit' : 'new';
        close();
        onSubmit?.({
            replaceIndex,
            sourceIndex,
            guideNote: note,
            guideMode,
            customPrompt: promptChanged ? editedPrompt : '',
            rewriteWithAi,
        });
    };

    return openModal({
        title: 'Tweak picture',
        bodyHtml: String(renderGuidedPaintBody({ allowSceneEdit, isTry, isMature })),
        buttons: [
            { label: 'Cancel', onClick: close => close() },
            { label: 'Replace current', onClick: close => submit(close, sourceIndex) },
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
                    modeHint.textContent = selectedMode === 'edit' ? EDIT_MODE_HINT : NEW_MODE_HINT;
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
