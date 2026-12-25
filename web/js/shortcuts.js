/**
 * Global Overlay Escape Stack, Keyboard Shortcuts, Docked Breakpoint, and More-Menu Wiring.
 */
import { isAppLocked } from './gate-ui.js';

export const DESKTOP_DOCK_BP = 1100;

function isTypingTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
}

export function bindShortcuts({
    appEl,
    gateCoverEl,
    modalBackdropEl,
    moreMenuEl,
    btnMoreEl,
    lightboxEl,
    passageEditorEl,
    sceneSheetEl,
    toolsSheetEl,
    store,
    composer,
    renderer,
    library,
    sceneDrawer,
    tools,
    voices,
    extras,
    closeModal,
    renderHeader,
    onToggleTools,
    onToggleScene,
    onMenuAction,
    onStepPassageVersion,
}) {
    const closeMoreMenu = () => {
        if (!moreMenuEl || moreMenuEl.hidden) return false;
        moreMenuEl.hidden = true;
        btnMoreEl?.setAttribute('aria-expanded', 'false');
        return true;
    };

    btnMoreEl?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (moreMenuEl.hidden) composer.closePopover?.();
        moreMenuEl.hidden = !moreMenuEl.hidden;
        btnMoreEl.setAttribute('aria-expanded', String(!moreMenuEl.hidden));
    });

    document.addEventListener('click', (e) => {
        if (!moreMenuEl.hidden && !e.target.closest('#moreMenu, #btnMore')) closeMoreMenu();
    });

    moreMenuEl?.querySelectorAll('[data-menu]').forEach((btn) => {
        btn.addEventListener('click', () => {
            closeMoreMenu();
            onMenuAction?.(btn.dataset.menu);
        });
    });

    const isDocked = () => (globalThis.innerWidth || 0) >= DESKTOP_DOCK_BP;

    document.addEventListener('keydown', (e) => {
        if (e.isComposing || isAppLocked({ gateCoverEl, appEl })) return;

        const mod = e.metaKey || e.ctrlKey;
        const editorOpen = !passageEditorEl.hidden || store.state.session.editingPassage !== null;
        const modalOrLightOpen = !modalBackdropEl.hidden || !lightboxEl.hidden;

        if (mod && !e.altKey && e.key.toLowerCase() === 'k') {
            if (modalOrLightOpen || editorOpen) return;
            e.preventDefault();
            composer.closePopover?.();
            if (document.getElementById('dep_finder')) extras.closeFinder();
            else if (store.state.session.file) extras.openStoryFinder(btnMoreEl);
            return;
        }

        if (mod && !e.altKey && e.key === '\\') {
            if (modalOrLightOpen || editorOpen) return;
            e.preventDefault();
            composer.closePopover?.();
            if (e.shiftKey) onToggleScene();
            else onToggleTools();
            return;
        }

        if (e.key === 'Escape') {
            if (!lightboxEl.hidden) return;
            if (!modalBackdropEl.hidden) { closeModal(); e.preventDefault(); return; }
            if (document.getElementById('dep_finder')) return;
            const steps = [
                () => (editorOpen ? (renderer.closeEditor(), renderer.render(), true) : false),
                () => closeMoreMenu(),
                () => (store.state.ui.libraryOpen ? (library.close(), renderHeader(), true) : false),
                () => (!isDocked() && store.state.ui.sceneOpen ? (sceneDrawer.close(), renderHeader(), true) : false),
                () => (!isDocked() && store.state.ui.toolsOpen ? (tools.close(), renderHeader(), true) : false),
                () => (isDocked() && store.state.ui.sceneOpen && sceneSheetEl?.contains(document.activeElement)
                    ? (sceneDrawer.close(), renderHeader(), true) : false),
                () => (isDocked() && store.state.ui.toolsOpen && toolsSheetEl?.contains(document.activeElement)
                    ? (tools.close(), renderHeader(), true) : false),
                () => !!composer.closePopover?.(),
                () => (store.state.composerOpen ? (composer.close(), true) : false),
                () => (store.state.ui.sceneOpen ? (sceneDrawer.close(), renderHeader(), true) : false),
                () => (store.state.ui.toolsOpen ? (tools.close(), renderHeader(), true) : false),
            ];
            for (const step of steps) {
                if (step()) {
                    e.preventDefault();
                    return;
                }
            }
            return;
        }

        // Non-modifier reader shortcuts (strictly ignored when typing or inside overlays)
        if (mod || e.altKey || modalOrLightOpen || editorOpen
            || store.state.composerOpen || store.state.ui.libraryOpen || store.state.ui.toolsOpen
            || store.state.ui.sceneOpen || document.getElementById('dep_finder')) return;
        if (isTypingTarget(e.target)) return;

        if (e.key === ' ' && voices.getPlayback() && e.target?.tagName !== 'BUTTON') {
            e.preventDefault();
            voices.togglePause();
            return;
        }

        if ((e.key === '[' || e.key === ']') && onStepPassageVersion?.(e.key === '[' ? -1 : 1)) {
            e.preventDefault();
        }
    });
}
