/**
 * Standalone Extras:
 *  - Find in Story & Catch Up (wraps /js/finder.js)
 *  - Share / Export .txt (wraps storyToText from /shared/lib/text.js + Try privacy warning)
 *  - Scrubbed Debug Drawer (/health, /paint/ping, /__gate/status, visualViewport, scrubbed event codes)
 *  - About Depart Modal
 *  - Delegates Gate-safe multi-device SSE + BroadcastChannel sync to `/js/sync.js`
 *
 * Privacy invariants:
 *  - Scrubbed Debug Drawer NEVER records or displays story text, prompts, drafts,
 *    character names, story titles, or filenames. Only fixed category/code pairs and numeric telemetry.
 */
import { storyToText } from '../../shared/lib/text.js';
import { storyRecap } from '../../shared/lib/memory.js';
import { html } from './html.js';
import { readingList, openFinder } from './finder.js';
import { createSyncController } from './sync.js';
import { isAppLocked } from './gate-ui.js';

const MAX_EVENTS = 80;
const ALLOWED_CATEGORIES = new Set(['app', 'voice', 'paint', 'cards', 'memory', 'finder', 'export', 'sync']);
const ALLOWED_CODES = new Set([
    // Voice / Read Aloud (matching web/js/voice-audio.js)
    'voice_start', 'voice_playing', 'voice_busy_retry', 'voice_retry', 'voice_wait',
    'voice_recast', 'voice_unresolved', 'voice_explicit', 'voice_contextual', 'voice_inferred',
    'voice_assigned', 'voice_narrator', 'voice_prose', 'voice_ready', 'voice_prepared',
    'voice_replay', 'voice_reference', 'voice_end', 'voice_busy', 'voice_timeout',
    'voice_stopped', 'voice_missing', 'worker_exit', 'worker_audio', 'voice_passage',
    'voice_expired', 'voice_session', 'voice_network', 'voice_context', 'voice_decode',
    'voice_plan', 'voice_speak',
    // Painter
    'paint_start', 'paint_done', 'paint_failed', 'paint_error', 'paint_cancelled',
    // Story Cards & Memory
    'card_ai_draft', 'card_ai_refresh', 'card_ai_suggest',
    'memory_catchup_start', 'memory_catchup_done', 'memory_catchup_error',
    'summary_update_start', 'summary_update_done',
    // Finder, Export & Sync
    'finder_open', 'export_open_try', 'export_open_saved', 'sync_remote_newer',
    'sync_sse_open', 'sync_sse_closed', 'sync_sse_error',
    'sync_model_changed', 'sync_book_changed', 'sync_settings_changed', 'sync_bc_received',
]);

export function createExtrasController({
    store,
    api,
    toast,
    openModal,
    closeModal,
    onReloadCurrentStory,
    onBookChanged = null,
    onSettingsChanged = null,
    onModelChanged = null,
    onLibraryChanged = null,
    onAccountChanged = null,
    onEventsOpen = null,
    onEventsDropped = null,
    isSaving = () => false,
    getViewportSnapshot = null,
    broadcastChannelFactory = null,
}) {
    const events = [];
    let activeFinder = null;

    const isLockedOrBecameHidden = (wasHidden = false) => isAppLocked({ includeHidden: !wasHidden });

    function reportEvent(category, code) {
        const cat = ALLOWED_CATEGORIES.has(String(category || '')) ? String(category) : 'app';
        const key = ALLOWED_CODES.has(String(code || '')) ? String(code) : 'unknown';
        events.push({ at: new Date().toISOString().slice(11, 19), cat, code: key });
        if (events.length > MAX_EVENTS) events.shift();
    }

    function getScrubbedEvents() {
        return events.slice();
    }

    const sync = createSyncController({
        store,
        api,
        toast,
        onReloadCurrentStory,
        onBookChanged,
        onSettingsChanged,
        onModelChanged,
        onLibraryChanged,
        onAccountChanged,
        onEventsOpen,
        onEventsDropped,
        isSaving,
        broadcastChannelFactory,
        reportEvent,
    });

    /* -------------------------------------------------------------- */
    /* Find in Story & Catch Up                                       */
    /* -------------------------------------------------------------- */
    function closeFinder() {
        try {
            if (typeof activeFinder === 'function') activeFinder();
            else activeFinder?.close?.();
        } catch { /* ignore */ }
        activeFinder = null;
    }

    function openStoryFinder(returnTo = null) {
        if (isAppLocked()) return;
        const { session, generating } = store.state;
        if (!session.avatar || !session.file) {
            toast('Open a story first.', 'info');
            return;
        }
        closeFinder();
        const gen = session.generation;
        const rows = readingList(store.getMessages(), generating.active);
        const meta = store.getMeta();
        const recap = storyRecap(meta);
        activeFinder = openFinder(
            rows,
            () => store.isCurrent(gen),
            () => { activeFinder = null; },
            { returnTo, recap },
        );
        reportEvent('finder', 'finder_open');
    }

    /* -------------------------------------------------------------- */
    /* Share / Export .txt                                            */
    /* -------------------------------------------------------------- */
    function openShareModal() {
        if (isAppLocked()) return;
        const { session } = store.state;
        if (!session.avatar || !session.file) {
            toast('Open a story first.', 'info');
            return;
        }
        const meta = store.getMeta();
        const title = meta.title || session.file || 'Depart';
        const isTry = !!session.tryId;
        const plain = storyToText(store.getMessages(), title);
        const safeFile = `${title.replace(/[^a-zA-Z0-9 _-]+/g, '').trim() || 'Depart'}.txt`;
        const canWebShare = typeof globalThis.navigator?.share === 'function';

        openModal({
            title: 'Share or Export Story',
            bodyHtml: String(html`
                ${isTry && html`<div class="dep-warn-box"><strong>Try notice:</strong> Copying, downloading, or sharing saves this Try’s text outside memory onto your device.</div>`}
                <div class="dep-muted">${store.getMessages().length} passages · ${plain.length.toLocaleString()} characters</div>
                <textarea id="sharePreview" class="dep-input dep-mono" rows="10" readonly></textarea>`),
            buttons: [
                { label: 'Close', onClick: close => close() },
                {
                    label: 'Copy text',
                    onClick: async () => {
                        const wasHidden = !!globalThis.document?.hidden;
                        try {
                            await navigator.clipboard.writeText(plain);
                            if (!isLockedOrBecameHidden(wasHidden)) toast('Story copied to clipboard', 'ok');
                        } catch {
                            if (isLockedOrBecameHidden(wasHidden)) return;
                            const ta = document.getElementById('sharePreview');
                            ta?.select();
                            document.execCommand?.('copy');
                            toast('Copied text', 'ok');
                        }
                    },
                },
                {
                    label: 'Download .txt',
                    primary: !canWebShare,
                    onClick: () => {
                        const blob = new Blob([plain], { type: 'text/plain;charset=utf-8' });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = safeFile;
                        document.body.appendChild(a);
                        a.click();
                        a.remove();
                        setTimeout(() => URL.revokeObjectURL(url), 1000);
                        toast(`Downloaded ${safeFile}`, 'ok');
                    },
                },
                ...(canWebShare ? [{
                    label: 'Share…',
                    primary: true,
                    onClick: async () => {
                        try {
                            await navigator.share({ title, text: plain });
                        } catch { /* user cancelled share sheet */ }
                    },
                }] : []),
            ],
            onMount: (body) => {
                const ta = body.querySelector('#sharePreview');
                if (ta) ta.value = plain;
            },
        });
        reportEvent('export', isTry ? 'export_open_try' : 'export_open_saved');
    }

    /* -------------------------------------------------------------- */
    /* Scrubbed Debug Drawer (STRICTLY zero story/prompt/name data!)  */
    /* -------------------------------------------------------------- */
    async function buildScrubbedReport() {
        const [health, paint, gate] = await Promise.all([
            api.relayHealth().catch(() => null),
            api.paintPing().catch(() => null),
            api.checkGate().catch(() => null),
        ]);
        const vv = window.visualViewport;
        const { session, generating, models } = store.state;
        const rawKv = health?.kvTelemetry;
        const kvTelemetry = rawKv && typeof rawKv === 'object' ? {
            total: Number(rawKv.total) || 0,
            kvBorrowHits: Number(rawKv.kvBorrowHits) || 0,
            kvBorrowMisses: Number(rawKv.kvBorrowMisses) || 0,
            avgTtftMs: Number(rawKv.avgTtftMs) || 0,
            cacheHitRate: Number(rawKv.cacheHitRate) || 0,
            grammarFallbacks: Number(rawKv.grammarFallbacks) || 0,
        } : undefined;
        return {
            app: 'depart',
            timestamp: new Date().toISOString(),
            session: {
                kind: session.tryId ? 'try' : (session.file ? 'saved' : 'none'),
                passages: store.getMessages().length,
                generating: !!generating.active,
                model: models.current || 'unknown',
                nCtx: store.state.nCtx,
            },
            sync: sync.getSyncStatus(),
            viewport: {
                innerWidth: window.innerWidth,
                innerHeight: window.innerHeight,
                vvWidth: vv ? Math.round(vv.width) : null,
                vvHeight: vv ? Math.round(vv.height) : null,
                vvOffsetTop: vv ? Math.round(vv.offsetTop) : null,
                vvScale: vv ? Number(vv.scale.toFixed(2)) : null,
                appH: globalThis.document?.documentElement?.style?.getPropertyValue?.('--app-h') || null,
                appY: globalThis.document?.documentElement?.style?.getPropertyValue?.('--app-y') || null,
                kbOpen: Boolean(globalThis.document?.getElementById?.('app')?.classList?.contains?.('kb-open')),
                standalone: !!window.matchMedia?.('(display-mode: standalone)').matches || !!window.navigator?.standalone,
                ...(getViewportSnapshot?.() ? { lastFocus: getViewportSnapshot() } : {}),
            },
            relay: health ? {
                ok: !!health.ok,
                version: health.version,
                backend: health.backend || 'koboldcpp',
                routing: health.routing ? {
                    apiEnabled: !!health.routing.apiEnabled,
                    localAvailable: !!health.routing.localAvailable,
                    storyRoute: health.routing.storyRoute || 'local',
                    helperRoute: health.routing.helperRoute || 'local',
                    provider: health.routing.provider || '',
                    isPrivateEndpoint: !!health.routing.isPrivateEndpoint,
                    providerLabel: health.routing.isPrivateEndpoint ? 'private-lan' : (health.routing.providerLabel || ''),
                } : null,
                frontDoorListening: !!health.frontDoor?.listening,
                frontDoorActive: !!health.frontDoor?.active,
                frontDoorRecovery: !!health.frontDoor?.recovery,
                ...(typeof health.frontDoor?.lane === 'string' ? { frontDoorLane: health.frontDoor.lane } : {}),
                painterAvailable: !!health.painterAvailable,
                painterBusy: !!health.painterBusy,
                modelSwitching: !!health.modelSwitching,
                triesInMemory: Number(health.triesInMemory) || 0,
                ...(kvTelemetry ? { kvTelemetry } : {}),
            } : { ok: false },
            painter: paint ? {
                available: !!paint.available,
                problemCount: Array.isArray(paint.problems) ? paint.problems.length : 0,
            } : { available: false },
            gate: gate ? {
                enabled: true,
                locked: !!gate.locked,
                passkeys: Number(gate.passkeys) || 0,
            } : { enabled: false },
            events: events.slice(-25),
        };
    }

    async function openDebugModal() {
        if (isAppLocked()) return;
        const wasHidden = !!globalThis.document?.hidden;
        const report = await buildScrubbedReport();
        if (isLockedOrBecameHidden(wasHidden)) return;
        const text = JSON.stringify(report, null, 2);

        openModal({
            title: 'Diagnostics (Scrubbed)',
            bodyHtml: String(html`
                <div class="dep-muted">Local status only — contains zero story text, prompts, names, or filenames.</div>
                <div class="dep-debug-grid">
                    <div class="dep-card dep-card-compact">
                        <strong>Relay</strong>
                        <div class="dep-muted">${report.relay.ok ? (report.relay.backend === 'none' ? `v${report.relay.version} · Remote API${report.relay.routing?.providerLabel ? ` (${report.relay.routing.providerLabel})` : ''}` : `v${report.relay.version} · Door ${report.relay.frontDoorListening ? 'UP' : 'DOWN'}`) : 'Offline'}</div>
                    </div>
                    <div class="dep-card dep-card-compact">
                        <strong>Painter</strong>
                        <div class="dep-muted">${report.painter.available ? 'Ready' : `Unavailable (${report.painter.problemCount})`}</div>
                    </div>
                    <div class="dep-card dep-card-compact">
                        <strong>Viewport</strong>
                        <div class="dep-mono dep-muted">${report.viewport.vvWidth ?? report.viewport.innerWidth}×${report.viewport.vvHeight ?? report.viewport.innerHeight}</div>
                    </div>
                    <div class="dep-card dep-card-compact">
                        <strong>Gate</strong>
                        <div class="dep-muted">${report.gate.enabled ? (report.gate.locked ? 'Locked' : 'Unlocked') : 'Direct loopback'}</div>
                    </div>
                </div>
                <pre id="debugReportPre" class="dep-debug-pre">${text}</pre>`),
            buttons: [
                { label: 'Close', onClick: close => close() },
                {
                    label: 'Copy report',
                    primary: true,
                    onClick: async () => {
                        const wasHidden = !!globalThis.document?.hidden;
                        try {
                            await navigator.clipboard.writeText(text);
                            if (!isLockedOrBecameHidden(wasHidden)) toast('Scrubbed report copied', 'ok');
                        } catch {
                            if (!isLockedOrBecameHidden(wasHidden)) toast('Could not access clipboard', 'error');
                        }
                    },
                },
            ],
        });
    }

    function openAboutModal() {
        if (isAppLocked()) return;
        openModal({
            title: 'About Depart',
            bodyHtml: String(html`
                <div class="dep-about-modal-hero">
                    <img class="dep-brand-mark dep-about-modal-mark" src="/icons/icon.svg?v=2" alt="Depart logo" width="68" height="68" />
                    <div class="dep-about-eyebrow">Cantos AI</div>
                    <h4 class="dep-about-title dep-about-modal-title">Depart</h4>
                    <div class="dep-muted">Interactive fiction studio for living stories, cast voices, and scene art.</div>
                </div>
                <div class="dep-card dep-card-compact">
                    <strong>Play, Steer &amp; Branch</strong>
                    <div class="dep-muted">Act with Do, speak with tone in Say, steer or quote exact prose with Cue, and branch freely with Tries, Story Cards, and World Packs.</div>
                </div>
                <div class="dep-card dep-card-compact">
                    <strong>Cast Voices &amp; Scene Art</strong>
                    <div class="dep-muted">Full-cast Read Aloud with Voice Studio, plus inline See illustrations and Story Card portraits on your local models.</div>
                </div>
                <div class="dep-card dep-card-compact">
                    <strong>Your Models, Any Device</strong>
                    <div class="dep-muted">Run locally with KoboldCpp, Ollama, LM Studio, or llama-server — with 5 themes, live sync, and optional Passkey or password remote access.</div>
                </div>
                <div class="dep-about-modal-actions">
                    <a class="dep-btn dep-btn-primary dep-about-cta-btn" href="https://cantosai.com" target="_blank" rel="noopener noreferrer">Visit cantosai.com -&gt;</a>
                    <a class="dep-btn dep-about-cta-btn" href="/guide">User Guide</a>
                    <a class="dep-btn dep-about-cta-btn" href="/help">Setup &amp; Help</a>
                </div>`),
            buttons: [
                {
                    label: 'Full About page',
                    onClick: () => {
                        window.location.href = '/about';
                    },
                },
                { label: 'Close', primary: true, onClick: close => close() },
            ],
        });
    }

    function clearSession() {
        closeFinder();
        closeModal?.();
    }

    function destroy() {
        sync.destroy();
        clearSession();
    }

    return {
        reportEvent,
        getScrubbedEvents,
        openStoryFinder,
        closeFinder,
        openShareModal,
        checkSyncNow: sync.checkSyncNow,
        startEvents: sync.startEvents,
        disconnectEvents: sync.disconnectEvents,
        broadcastSync: sync.broadcastSync,
        broadcastAccountChanged: sync.broadcastAccountChanged,
        buildScrubbedReport,
        openDebugModal,
        openAboutModal,
        clearSession,
        destroy,
    };
}
