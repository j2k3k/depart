/**
 * Unified Graphical Setup Walkthrough & Searchable Help / FAQ controller for `/help`.
 *
 * - Syncs Depart's active theme & version badge.
 * - Manages dirty-aware state for the 5-step graphical installer (Name & Story AI,
 *   Read Aloud, Scene Painting, Phone & Tablet Access, Summary), targeted in-place
 *   download progress updates, and abortable live narrator voice previews.
 * - Powers live search & category filtering for Common Questions & Answers (`#faq`)
 *   plus one-click Copy buttons for command snippets.
 */
import { LOCAL_LLM_PRESETS, resolveLlmPreset } from '../../shared/lib/recommended-models.js';
import { DEFAULT_REMOTE_MAX_CONTEXT, getRemoteProvider } from '../../shared/lib/remote-providers.js';
import {
    defaultPainterUnloadLlm,
    formatHostForUrl,
    isSameLoopbackEndpoint,
} from '../../shared/lib/loopback.js';
import { RECONNECT_URL, watchAccountSwitch } from '../../shared/lib/account-session.js';
import { createApi } from './api.js';
import { applyDocumentTheme, colorSchemeQuery, readSavedThemePref } from './theme.js';
import { html, setHtml } from './html.js';
import {
    describeVoiceOption,
    isAppleSilicon,
    renderDoneStep,
    renderDownloadBanner,
    renderEngineLaunchBanner,
    renderPaintingStep,
    renderRemoteStep,
    renderSetupMsg,
    renderStoryStep,
    renderVoicesStep,
} from './help-views.js';

export { describeVoiceOption };

export const SETUP_STEPS = Object.freeze([
    Object.freeze({ id: 'story', num: 1, label: 'Name & Story AI', optional: false }),
    Object.freeze({ id: 'voices', num: 2, label: 'Read Aloud', optional: true }),
    Object.freeze({ id: 'painting', num: 3, label: 'Scene Painting', optional: true }),
    Object.freeze({ id: 'remote', num: 4, label: 'Phone & Tablet', optional: true }),
    Object.freeze({ id: 'done', num: 5, label: 'Ready', optional: false }),
]);

const STEP_IDS = new Set(SETUP_STEPS.map(s => s.id));

export function resolveInitialStep(search = '', hash = '') {
    try {
        const params = new URLSearchParams(String(search || ''));
        const q = String(params.get('step') || '').trim().toLowerCase();
        if (STEP_IDS.has(q)) return q;
    } catch { /* ignore malformed query */ }
    const h = String(hash || '').replace(/^#/, '').trim().toLowerCase();
    if (h === 'voices' || h === 'voice-studio' || h === 'voice-archetypes' || h === 'voice-clone') return 'voices';
    if (h === 'painting') return 'painting';
    if (h === 'remote') return 'remote';
    if (h === 'done' || h === 'ready') return 'done';
    return 'story';
}

async function copyText(text, btn = null) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    let ok = false;
    try {
        await navigator.clipboard.writeText(clean);
        ok = true;
    } catch {
        try {
            const ta = document.createElement('textarea');
            ta.value = clean;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand?.('copy') ?? false;
            ta.remove();
        } catch { ok = false; }
    }
    if (btn && ok) {
        const prev = (btn.dataset.copyLabel ||= btn.textContent);
        clearTimeout(btn._copyTimer);
        btn.textContent = 'Copied';
        btn._copyTimer = setTimeout(() => { if (btn.isConnected) btn.textContent = prev; }, 1600);
    }
    return ok;
}

function createHelpApi() {
    let gateMod = null, expectedHandle = '';
    const loadGate = async () => (gateMod ||= await import('/__gate/client.js'));
    const onAccountChanged = () => globalThis.location?.replace?.(RECONNECT_URL);
    const sameOrReload = (h) => {
        const next = String(h || '').trim();
        if (expectedHandle && (!next || next !== expectedHandle)) { onAccountChanged(); return false; }
        return true;
    };
    const onLocked = async (st) => {
        try { return sameOrReload((await (await loadGate()).lockScreen(st))?.handle); }
        catch { onAccountChanged(); return false; }
    };
    const api = createApi({
        onAccountChanged,
        onLocked,
        onNeedFresh: async (sub) => {
            try {
                const r = await (await loadGate()).confirmFresh(sub || 'Confirm your passkey or password to continue.');
                return Boolean(r) && (typeof r !== 'object' || !r.handle || sameOrReload(r.handle));
            } catch { return false; }
        },
    });
    return {
        get gateEnabled() { return api.gateEnabled; },
        setAccountHandle(h) { expectedHandle = String(h || '').trim(); api.setAccountHandle(expectedHandle); },
        checkGate: () => api.checkGate(),
        onLocked,
        ping: () => api.ping(),
        status: () => api.getSetupStatus(),
        probeLlm: (p) => api.probeSetup(p),
        applyLlm: (p) => api.applySetup(p, undefined, false),
        probeApi: (p) => api.probeRemoteApi(p, undefined, false),
        applyApi: (p) => api.applyRemoteApi(p, undefined, false),
        probeAddon: (p) => api.probeAddon(p),
        applyAddon: (p) => api.applyAddon(p, undefined, false),
        previewVoice: (p, sig) => api.previewVoice(p, sig),
        downloadStatus: () => api.downloadStatus(),
        startDownload: (p) => api.startDownload(p, undefined, false),
        startEngine: () => api.startLocalEngine(undefined, false),
    };
}

function initFaqAndCopy({ onJumpStep }) {
    const searchEl = document.getElementById('faqSearch');
    const catsEl = document.getElementById('faqCategories');
    const countEl = document.getElementById('faqCount');
    const emptyEl = document.getElementById('faqEmpty');
    const items = [...document.querySelectorAll('.dep-faq-item')];
    let activeCat = 'all';

    function applyFilter() {
        const q = String(searchEl?.value || '').trim().toLowerCase();
        let shown = 0;
        for (const item of items) {
            const cat = String(item.dataset.cat || 'general');
            const hay = `${item.dataset.keywords || ''} ${item.textContent || ''}`.toLowerCase();
            const vis = (activeCat === 'all' || cat === activeCat) && (!q || hay.includes(q));
            item.hidden = !vis;
            if (vis) shown++;
        }
        if (countEl) {
            countEl.textContent = q || activeCat !== 'all'
                ? `Showing ${shown} of ${items.length} questions`
                : `${items.length} common questions`;
        }
        if (emptyEl) emptyEl.hidden = shown > 0;
    }

    searchEl?.addEventListener('input', applyFilter);
    catsEl?.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-faq-cat]');
        if (!btn) return;
        activeCat = btn.dataset.faqCat || 'all';
        for (const b of catsEl.querySelectorAll('[data-faq-cat]')) {
            const on = b.dataset.faqCat === activeCat;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
        }
        applyFilter();
    });
    document.getElementById('btnFaqReset')?.addEventListener('click', () => {
        if (searchEl) searchEl.value = '';
        activeCat = 'all';
        for (const b of catsEl?.querySelectorAll('[data-faq-cat]') || []) {
            const on = b.dataset.faqCat === 'all';
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
        }
        applyFilter();
    });
    applyFilter();

    document.addEventListener('click', (e) => {
        const jumpBtn = e.target?.closest?.('[data-jump-step]');
        if (jumpBtn) {
            e.preventDefault();
            onJumpStep?.(jumpBtn.dataset.jumpStep);
            return;
        }
        const copyBtn = e.target?.closest?.('[data-copy-text]');
        if (copyBtn) void copyText(copyBtn.dataset.copyText, copyBtn);
    });

    for (const pre of document.querySelectorAll('.dep-help-card pre')) {
        if (pre.parentElement?.classList?.contains('dep-code-wrap')) continue;
        const wrap = document.createElement('div');
        wrap.className = 'dep-code-wrap';
        pre.parentNode.insertBefore(wrap, pre);
        wrap.appendChild(pre);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dep-chip dep-chip-xs dep-code-copy';
        btn.textContent = 'Copy';
        btn.addEventListener('click', () => { void copyText(pre.textContent || '', btn); });
        wrap.appendChild(btn);
    }
}

export function mountHelpSetup(rootEl, { api = createHelpApi(), initialStep = 'story' } = {}) {
    if (!rootEl) return { setStep: () => {} };

    let step = STEP_IDS.has(initialStep) ? initialStep : 'story';
    let loading = true;
    let isAdmin = true;
    let bootHandle = '';
    let gateEnabled = false;
    let loadError = '';
    let data = null;
    let busyAction = '';
    let download = null;
    let dlTimer = null;
    let engineLaunch = null;
    let engineTimer = null;
    let destroyed = false;
    const skipped = new Set();
    let fgCheck = null;

    const stopAccountWatch = watchAccountSwitch({
        getExpectedHandle: () => (gateEnabled || api?.gateEnabled ? bootHandle : ''),
        onChanged: () => globalThis.location?.replace?.(RECONNECT_URL),
    });
    const checkForeground = () => {
        if ((!gateEnabled && !api?.gateEnabled) || globalThis.document?.hidden || typeof api.checkGate !== 'function') return;
        return (fgCheck ||= (async () => {
            let st = await api.checkGate().catch(() => null);
            if (!st && !globalThis.document?.hidden) {
                await new Promise(r => setTimeout(r, 250));
                if (!globalThis.document?.hidden) st = await api.checkGate().catch(() => null);
            }
            if (globalThis.document?.hidden) return;
            if (!st || st.locked) await (api.onLocked ? api.onLocked(st || undefined) : globalThis.location?.replace?.(RECONNECT_URL));
            else if (bootHandle && (!st.account?.handle || st.account.handle !== bootHandle)) globalThis.location?.replace?.(RECONNECT_URL);
        })().finally(() => { fgCheck = null; }));
    };
    const onPageShow = (e) => { if (e?.persisted) void checkForeground(); };
    globalThis.document?.addEventListener?.('visibilitychange', checkForeground);
    globalThis.window?.addEventListener?.('pageshow', onPageShow);

    const stepMsgs = { story: null, voices: null, painting: null, remote: null, done: null };
    let voiceInstallTab = 'docker-gpu';
    let previewAudio = null;
    let previewUrl = '';
    let previewingVoice = false;
    let previewAbortCtl = null;
    let previewSeq = 0;

    const formatCheckedAt = () => {
        try { return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }); }
        catch { return ''; }
    };

    function patchStepMsg(stepId, msg) {
        stepMsgs[stepId] = msg;
        if (destroyed || stepId !== step) return;
        const slot = rootEl.querySelector?.('[data-setup-msg]');
        if (slot) setHtml(slot, renderSetupMsg(msg));
        else render();
    }

    function setActionButtonBusy(act, busyLabel, busy) {
        const btn = rootEl.querySelector?.(`[data-act="${act}"]`);
        if (!btn) return;
        if (busy) {
            btn.dataset.idleLabel ||= btn.textContent;
            btn.disabled = true;
            if (busyLabel) btn.textContent = busyLabel;
        } else {
            btn.disabled = false;
            if (btn.dataset.idleLabel) btn.textContent = btn.dataset.idleLabel;
        }
    }

    const dirty = { story: false, api: false, playerName: false, modelsDir: false, voices: false, painting: false };

    let pendingInitialApiMode = (() => {
        try {
            const q = new URLSearchParams(globalThis.location?.search || '').get('mode');
            if (q === 'api' || q === 'hybrid') return q;
        } catch { /* ignore */ }
        return '';
    })();

    const storyDraft = {
        preset: 'koboldcpp', backend: 'koboldcpp', host: '127.0.0.1', port: 5011,
        model: '', modelsDir: '', playerName: 'Traveler', advancedOpen: false,
    };
    const apiDraft = {
        mode: pendingInitialApiMode || 'local', // 'local' | 'hybrid' | 'api'
        provider: 'openrouter',
        protocol: 'openai-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: '',
        hasSavedKey: false,
        clearApiKey: false,
        model: '',
        helperModel: '',
        maxContext: DEFAULT_REMOTE_MAX_CONTEXT,
        storyRoute: 'api',
        helperRoute: 'local',
        remoteTries: 'auto',
        discoveredModels: [],
        modelFilter: '',
        suggestedPrivateHost: '',
    };
    const voiceDraft = {
        backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880',
        model: 'kokoro', defaultVoice: 'af_heart', appleModels: false, voices: [], advancedOpen: false,
    };
    const paintDraft = {
        preset: 'forge', provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860',
        remoteModel: '', unloadLlm: true, models: [], advancedOpen: false,
    };

    const computeDefaultUnload = (provider, endpoint) => defaultPainterUnloadLlm({
        provider,
        endpoint,
        llmBackend: storyDraft.backend,
        kcppHost: storyDraft.host,
        kcppPort: storyDraft.port,
    });

    function stopVoicePreview() {
        previewSeq++;
        if (previewAbortCtl) {
            try { previewAbortCtl.abort(); } catch { /* ignore */ }
            previewAbortCtl = null;
        }
        if (previewAudio) {
            try { previewAudio.pause(); } catch { /* ignore */ }
            previewAudio = null;
        }
        if (previewUrl) {
            try { globalThis.URL?.revokeObjectURL?.(previewUrl); } catch { /* ignore */ }
            previewUrl = '';
        }
        previewingVoice = false;
    }

    function hydrateFromStatus(res, { reset = '' } = {}) {
        data = res;
        const cur = res?.current;
        const presets = res?.presets || LOCAL_LLM_PRESETS;
        if (cur) {
            if (!dirty.story || reset === 'story') {
                storyDraft.backend = cur.backend === 'none' ? 'koboldcpp' : (cur.backend || 'koboldcpp');
                storyDraft.host = cur.host || '127.0.0.1';
                storyDraft.port = cur.port || 5011;
                storyDraft.model = cur.model || '';
                storyDraft.preset = resolveLlmPreset(presets, storyDraft.backend, storyDraft.port, storyDraft.preset);
                if (storyDraft.backend === 'openai-compat') storyDraft.advancedOpen = true;
            }
            if (!dirty.modelsDir || reset === 'story') storyDraft.modelsDir = cur.modelsDir || '';
            if (!dirty.playerName || reset === 'story') storyDraft.playerName = cur.playerName || 'Traveler';
        }
        const apiInfo = res?.api || null;
        if (apiInfo && (!dirty.api || reset === 'story')) {
            const initMode = pendingInitialApiMode;
            pendingInitialApiMode = '';
            const derivedMode = apiInfo.enabled
                ? (cur?.backend === 'none' ? 'api' : 'hybrid')
                : (initMode || 'local');
            apiDraft.mode = derivedMode;
            apiDraft.provider = apiInfo.provider || 'openrouter';
            apiDraft.protocol = apiInfo.protocol || getRemoteProvider(apiDraft.provider).protocol;
            apiDraft.baseUrl = apiInfo.baseUrl || getRemoteProvider(apiDraft.provider).baseUrl || '';
            apiDraft.hasSavedKey = Boolean(apiInfo.enabled && apiInfo.hasApiKey);
            apiDraft.apiKey = '';
            apiDraft.clearApiKey = false;
            apiDraft.model = apiInfo.model || '';
            apiDraft.helperModel = apiInfo.helperModel || '';
            apiDraft.maxContext = Number(apiInfo.maxContext || DEFAULT_REMOTE_MAX_CONTEXT);
            apiDraft.storyRoute = apiInfo.enabled ? (apiInfo.storyRoute || 'api') : (derivedMode === 'local' ? 'local' : 'api');
            apiDraft.helperRoute = apiInfo.enabled ? (apiInfo.helperRoute || 'local') : (derivedMode === 'api' ? 'api' : 'local');
            apiDraft.remoteTries = apiInfo.remoteTries || 'auto';
        }

        const apple = isAppleSilicon(res?.hardware);
        const tts = res?.tts || {};
        const hitTts = tts.detected?.[0];
        if (hitTts?.voices?.length) voiceDraft.voices = hitTts.voices;
        if (!dirty.voices || reset === 'voices') {
            voiceDraft.appleModels = Boolean(tts.appleModels);
            if (tts.backend === 'none' && (skipped.has('voices') || voiceDraft.backend === 'none')) {
                voiceDraft.backend = 'none';
            } else if (tts.backend === 'openai-tts' && tts.endpoint) {
                voiceDraft.backend = 'openai-tts';
                voiceDraft.endpoint = tts.endpoint;
                voiceDraft.model = tts.model || 'kokoro';
                voiceDraft.defaultVoice = tts.defaultVoice || 'af_heart';
            } else if (hitTts) {
                voiceDraft.backend = 'openai-tts';
                voiceDraft.endpoint = hitTts.endpoint;
                voiceDraft.model = hitTts.model || 'kokoro';
                voiceDraft.defaultVoice = hitTts.voices?.[0] || hitTts.defaultVoice || 'af_heart';
            } else if (tts.backend === 'mlx' || apple) {
                voiceDraft.backend = apple ? 'mlx' : 'openai-tts';
            } else {
                voiceDraft.backend = 'openai-tts';
            }
        }

        const pt = res?.painter || {};
        const hitPaint = pt.detected?.[0];
        if (hitPaint?.models?.length) paintDraft.models = hitPaint.models;
        if (!dirty.painting || reset === 'painting') {
            if (pt.provider === 'none' && (skipped.has('painting') || paintDraft.provider === 'none')) {
                paintDraft.provider = 'none';
                paintDraft.preset = 'none';
                paintDraft.unloadLlm = false;
            } else if (pt.provider === 'sd-webui' || pt.provider === 'openai-images') {
                paintDraft.provider = pt.provider;
                paintDraft.endpoint = pt.endpoint || (pt.provider === 'openai-images' ? 'http://127.0.0.1:8080' : 'http://127.0.0.1:7860');
                paintDraft.preset = pt.provider === 'openai-images'
                    ? 'openai-images'
                    : (isSameLoopbackEndpoint(paintDraft.endpoint, storyDraft.host, storyDraft.port, 7860) ? 'koboldcpp-sd' : 'forge');
                paintDraft.remoteModel = pt.remoteModel || '';
                paintDraft.unloadLlm = storyDraft.backend === 'koboldcpp' ? Boolean(pt.unloadLlm) : false;
            } else if (hitPaint) {
                paintDraft.provider = hitPaint.provider;
                paintDraft.endpoint = hitPaint.endpoint;
                paintDraft.preset = hitPaint.provider === 'openai-images'
                    ? 'openai-images'
                    : (isSameLoopbackEndpoint(hitPaint.endpoint, storyDraft.host, storyDraft.port, 7860) ? 'koboldcpp-sd' : 'forge');
                paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
            } else if (pt.provider === 'mflux' || apple) {
                paintDraft.provider = apple ? 'mflux' : 'sd-webui';
                paintDraft.preset = apple ? 'mflux' : 'forge';
                paintDraft.endpoint = 'http://127.0.0.1:7860';
                paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
            } else {
                paintDraft.provider = 'sd-webui';
                paintDraft.preset = 'forge';
                paintDraft.endpoint = 'http://127.0.0.1:7860';
                paintDraft.unloadLlm = computeDefaultUnload('sd-webui', paintDraft.endpoint);
            }
        }
    }

    function stopDownloadPoll() {
        if (dlTimer) {
            clearInterval(dlTimer);
            dlTimer = null;
        }
    }

    function updateDownloadBannerOnly() {
        const slot = rootEl.querySelector?.('[data-download-banner]');
        if (slot) setHtml(slot, renderDownloadBanner(download));
    }

    function stopEnginePoll() {
        if (engineTimer) {
            clearInterval(engineTimer);
            engineTimer = null;
        }
    }

    function updateEngineBannerOnly() {
        const slot = rootEl.querySelector?.('[data-engine-banner]');
        if (slot) setHtml(slot, renderEngineLaunchBanner(engineLaunch));
    }

    function pollEngineLaunch() {
        stopEnginePoll();
        engineTimer = setInterval(async () => {
            if (destroyed) { stopEnginePoll(); return; }
            try {
                const res = await api.status();
                if (destroyed) return;
                hydrateFromStatus(res);
                engineLaunch = res?.engineLaunch || null;
                if (res?.current?.connected || !engineLaunch || engineLaunch.state !== 'starting') {
                    stopEnginePoll();
                    if (res?.current?.connected) {
                        stepMsgs.story = { ok: true, text: 'Story AI is running and ready to play!' };
                    }
                    render();
                    return;
                }
                updateEngineBannerOnly();
            } catch {
                stopEnginePoll();
            }
        }, 1200);
    }

    function pollDownload() {
        stopDownloadPoll();
        dlTimer = setInterval(async () => {
            if (destroyed) { stopDownloadPoll(); return; }
            try {
                const res = await api.downloadStatus();
                download = res?.download || null;
                if (!download || download.state !== 'running') {
                    stopDownloadPoll();
                    if (download?.state === 'done') {
                        syncInputs();
                        await refreshStatus({ silent: true, skipRender: true });
                        stepMsgs.story = { ok: true, text: `Downloaded ${download.filename || download.label} into your models folder.` };
                        render();
                        return;
                    }
                    render();
                    return;
                }
                updateDownloadBannerOnly();
            } catch {
                stopDownloadPoll();
            }
        }, 700);
    }

    async function refreshStatus({ silent = false, reset = '', skipRender = false } = {}) {
        if (!silent) {
            loading = true;
            loadError = '';
            render();
        }
        try {
            if (!gateEnabled && typeof api.checkGate === 'function') {
                const gate = await api.checkGate().catch(() => null);
                if (gate?.gate) gateEnabled = true;
            }
            const ping = await api.ping();
            if (destroyed) return;
            if (ping?.version) {
                const foot = globalThis.document?.getElementById?.('aboutFooterVer');
                if (foot) foot.textContent = `v${ping.version}`;
            }
            const nextHandle = String(ping?.user?.handle || '').trim();
            if (bootHandle && nextHandle && nextHandle !== bootHandle) {
                globalThis.location?.replace?.(RECONNECT_URL);
                return;
            }
            if (nextHandle) {
                bootHandle ||= nextHandle;
                api.setAccountHandle?.(nextHandle);
            }
            isAdmin = ping?.user?.isAdmin !== false;
            globalThis.document?.body?.classList?.toggle?.('dep-help-member', !isAdmin);
            if (!isAdmin) {
                loadError = '';
                loading = false;
                if (!skipRender) render();
                return;
            }
            const res = await api.status();
            if (destroyed) return;
            loadError = '';
            hydrateFromStatus(res, { reset });
            engineLaunch = res?.engineLaunch || null;
            if (engineLaunch?.state === 'starting') pollEngineLaunch();
            const dl = await api.downloadStatus().catch(() => null);
            download = dl?.download || null;
            if (download?.state === 'running') pollDownload();
        } catch (err) {
            if (err?.code === 'account-changed' || destroyed) return;
            if (err?.status === 403) {
                isAdmin = false;
                globalThis.document?.body?.classList?.toggle?.('dep-help-member', true);
            } else {
                loadError = err?.message || 'Could not reach the Depart host to inspect setup.';
            }
        } finally {
            if (!destroyed) {
                loading = false;
                if (!skipRender) render();
            }
        }
    }

    function summarizeRescan(stepId) {
        const at = formatCheckedAt();
        const tag = at ? `Scan complete (${at}) — ` : 'Scan complete — ';
        if (loadError) return { ok: false, text: loadError };
        if (stepId === 'story') {
            const activeHit = (data?.detected || []).find(d => d.isCurrent && d.ok) || (data?.detected || []).find(d => d.isCurrent);
            if (data?.current?.connected) {
                return { ok: true, text: `${tag}connected to ${activeHit?.label || 'Story AI'}${activeHit?.activeModel ? ` (${activeHit.activeModel})` : ''}.` };
            }
            if (activeHit?.authRequired) {
                return { ok: false, tone: 'warn', text: `${tag}KoboldCpp answered on port ${data?.current?.port || 5011}, but needs its password (check Models folder in Advanced settings).` };
            }
            if (data?.localFiles?.kcppBinaryFound && (data?.localFiles?.ggufCount || 0) > 0) {
                const n = data.localFiles.ggufCount;
                return { ok: false, tone: 'warn', text: `${tag}KoboldCpp and ${n} story model${n === 1 ? '' : 's'} are installed locally, not running yet.` };
            }
            const other = (data?.detected || []).find(d => d.ok);
            if (other) {
                return { ok: true, text: `${tag}found ${other.label}${other.activeModel ? ` (${other.activeModel})` : ''} running locally. Select it above.` };
            }
            return { ok: false, tone: 'warn', text: `${tag}no running local Story AI answered yet.` };
        }
        if (stepId === 'voices') {
            const hit = data?.tts?.detected?.[0];
            if (hit) {
                return { ok: true, text: `${tag}found ${hit.label}${hit.voices?.length ? ` (${hit.voices.length} voices ready!)` : ' — connected and ready'}.` };
            }
            if (voiceDraft.backend === 'mlx' && data?.optional?.ttsReady) {
                return { ok: true, text: `${tag}Apple Silicon Qwen3-TTS is ready!` };
            }
            if (voiceDraft.backend === 'mlx') {
                return { ok: false, tone: 'warn', text: `${tag}Qwen3-TTS files weren't found in your tts/ folder yet.` };
            }
            return { ok: false, tone: 'warn', text: `${tag}no local speech app answered at ${voiceDraft.endpoint || 'http://127.0.0.1:8880'} yet (normal if Kokoro isn't started).` };
        }
        if (stepId === 'painting') {
            const hit = data?.painter?.detected?.[0];
            if (hit) {
                return { ok: true, text: `${tag}found ${hit.label}${hit.models?.length ? ` (${hit.models.length} image model(s) ready!)` : ' — connected and ready'}.` };
            }
            if (paintDraft.provider === 'mflux' && data?.painter?.mfluxReady) {
                return { ok: true, text: `${tag}Apple Silicon mflux and image models are ready!` };
            }
            if (paintDraft.provider === 'mflux') {
                return { ok: false, tone: 'warn', text: `${tag}mflux or an image model wasn't found under models/image_models/standard/ yet.` };
            }
            return { ok: false, tone: 'warn', text: `${tag}no local image app answered yet (normal if Forge or KoboldCpp --sdmodel isn't started).` };
        }
        if (stepId === 'remote') {
            return data?.gate?.enabled
                ? { ok: true, text: `${tag}Depart Gate is enabled for private phone & tablet access.` }
                : { ok: false, tone: 'warn', text: `${tag}local browser mode only (Depart Gate is off).` };
        }
        const storyReady = Boolean(data?.current?.connected || (data?.api?.enabled && data?.api?.model));
        return {
            ok: storyReady,
            tone: storyReady ? undefined : 'warn',
            text: `${tag}Story AI: ${stepBadge('story').text} · Read Aloud: ${stepBadge('voices').text} · Scene Painting: ${stepBadge('painting').text}.`,
        };
    }

    function stepBadge(id) {
        if (id === 'story') {
            if (data?.current?.connected || (data?.api?.enabled && data?.api?.model)) return { cls: 'is-ready', text: 'Ready' };
            if (data?.localFiles?.kcppBinaryFound && data?.localFiles?.ggufCount > 0) return { cls: 'is-ready', text: 'Installed' };
            return { cls: 'is-needed', text: 'Required' };
        }
        if (id === 'voices') {
            if (data?.optional?.ttsReady) return { cls: 'is-ready', text: 'Ready' };
            if (skipped.has('voices')) return { cls: 'is-skip', text: 'Skipped' };
            return { cls: '', text: 'Optional' };
        }
        if (id === 'painting') {
            if (data?.optional?.painterReady) return { cls: 'is-ready', text: 'Ready' };
            if (skipped.has('painting')) return { cls: 'is-skip', text: 'Skipped' };
            return { cls: '', text: 'Optional' };
        }
        if (id === 'remote') {
            if (data?.gate?.enabled) return { cls: 'is-ready', text: 'On' };
            if (skipped.has('remote')) return { cls: 'is-skip', text: 'Skipped' };
            return { cls: '', text: 'Optional' };
        }
        return { cls: '', text: '' };
    }

    function setStep(nextId, { scroll = false } = {}) {
        if (!STEP_IDS.has(nextId)) return;
        stopVoicePreview();
        step = nextId;
        render();
        if (scroll) {
            globalThis.document?.getElementById?.('setup')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }
    }

    function friendlyPaintNotice({ saved = false, checkedAt = '' } = {}) {
        const prefix = saved ? 'Saved your Scene Painting preference. ' : (checkedAt ? `Checked ${checkedAt} — ` : '');
        if (paintDraft.provider === 'mflux') {
            return {
                ok: false, tone: 'warn',
                text: `${prefix}mflux or an image model wasn't found yet. Run "uv tool install mflux", add an image model under models/image_models/standard/, and click Rescan — or click Skip for now to play without pictures.`,
            };
        }
        if (paintDraft.preset === 'koboldcpp-sd' || isSameLoopbackEndpoint(paintDraft.endpoint, storyDraft.host, storyDraft.port, 7860)) {
            return {
                ok: false, tone: 'warn',
                text: `${prefix}KoboldCpp does not have an image model loaded right now (normal if you only loaded a story model). Start KoboldCpp with --sdmodel, switch to Stable Diffusion WebUI Forge above, or click Skip for now to play without pictures.`,
            };
        }
        if (paintDraft.preset === 'forge') {
            return {
                ok: false, tone: 'warn',
                text: `${prefix}Stable Diffusion WebUI Forge isn't running yet (normal if you haven't installed it). Follow the 3 steps above to launch Forge with --api and click Check connection — or click Skip for now to play without pictures.`,
            };
        }
        return {
            ok: false, tone: 'warn',
            text: `${prefix}No local image app answered at ${paintDraft.endpoint} yet. Start your image app with its local API enabled and click Check connection — or click Skip for now to play without pictures.`,
        };
    }

    function friendlyVoiceNotice({ saved = false, checkedAt = '' } = {}) {
        const prefix = saved ? 'Saved your Read Aloud preference. ' : (checkedAt ? `Checked ${checkedAt} — ` : '');
        if (voiceDraft.backend === 'mlx') {
            return {
                ok: false, tone: 'warn',
                text: `${prefix}Qwen3-TTS files weren't found in your local tts/ folder yet. Follow the checklist above and click Rescan — or click Skip for now to play without voices.`,
            };
        }
        return {
            ok: false, tone: 'warn',
            text: `${prefix}Your local speech app isn't running yet (normal if you haven't started Kokoro). Start it using Step 1 above and click Check connection — or click Skip for now to play without voices.`,
        };
    }

    function syncInputs() {
        const q = (sel) => rootEl.querySelector?.(sel);
        if (step === 'story') {
            const h = q('#hsHost'), p = q('#hsPort'), m = q('#hsModel'), d = q('#hsModelsDir'), n = q('#hsPlayerName');
            if (h && h.value.trim() && h.value.trim() !== storyDraft.host) { storyDraft.host = h.value.trim(); dirty.story = true; }
            if (p && Number(p.value) && Number(p.value) !== storyDraft.port) { storyDraft.port = Number(p.value); dirty.story = true; }
            if (m && m.value.trim() !== storyDraft.model) { storyDraft.model = m.value.trim(); dirty.story = true; }
            if (d && d.value.trim() !== storyDraft.modelsDir) { storyDraft.modelsDir = d.value.trim(); dirty.modelsDir = true; }
            if (n && n.value.trim() !== storyDraft.playerName) { storyDraft.playerName = n.value.trim(); dirty.playerName = true; }
            const ap = q('#hsApiProvider'), apr = q('#hsApiProtocol'), ab = q('#hsApiBaseUrl'), ak = q('#hsApiKey'), ack = q('#hsApiClearKey');
            const am = q('#hsApiModel'), ahm = q('#hsApiHelperModel'), amc = q('#hsApiMaxCtx'), art = q('#hsApiRemoteTries'), asr = q('#hsApiStoryRoute'), ahr = q('#hsApiHelperRoute'), amf = q('#hsApiModelFilter');
            if (ap && ap.value !== apiDraft.provider) { apiDraft.provider = ap.value; dirty.api = true; }
            if (apr && apr.value !== apiDraft.protocol) { apiDraft.protocol = apr.value; dirty.api = true; }
            if (ab && ab.value.trim() !== apiDraft.baseUrl) { apiDraft.baseUrl = ab.value.trim(); dirty.api = true; }
            if (ak && ak.value !== apiDraft.apiKey) { apiDraft.apiKey = ak.value; dirty.api = true; }
            if (ack && Boolean(ack.checked) !== apiDraft.clearApiKey) { apiDraft.clearApiKey = Boolean(ack.checked); dirty.api = true; }
            if (am && am.value.trim() !== apiDraft.model) { apiDraft.model = am.value.trim(); dirty.api = true; }
            if (ahm && ahm.value.trim() !== apiDraft.helperModel) { apiDraft.helperModel = ahm.value.trim(); dirty.api = true; }
            if (amc && Number(amc.value) && Number(amc.value) !== apiDraft.maxContext) { apiDraft.maxContext = Number(amc.value); dirty.api = true; }
            if (art && art.value !== apiDraft.remoteTries) { apiDraft.remoteTries = art.value; dirty.api = true; }
            if (asr && asr.value !== apiDraft.storyRoute) { apiDraft.storyRoute = asr.value; dirty.api = true; }
            if (ahr && ahr.value !== apiDraft.helperRoute) { apiDraft.helperRoute = ahr.value; dirty.api = true; }
            if (amf) apiDraft.modelFilter = amf.value;
        } else if (step === 'voices') {
            const ep = q('#hsTtsEndpoint'), mod = q('#hsTtsModel'), v = q('#hsTtsVoice'), am = q('#hsTtsAppleModels');
            if (ep && ep.value.trim() !== voiceDraft.endpoint) { voiceDraft.endpoint = ep.value.trim(); dirty.voices = true; }
            if (mod && mod.value.trim() !== voiceDraft.model) { voiceDraft.model = mod.value.trim(); dirty.voices = true; }
            if (v) {
                const nextV = v.value.trim() || voiceDraft.defaultVoice;
                if (nextV !== voiceDraft.defaultVoice) { voiceDraft.defaultVoice = nextV; dirty.voices = true; }
            }
            if (am && Boolean(am.checked) !== voiceDraft.appleModels) { voiceDraft.appleModels = Boolean(am.checked); dirty.voices = true; }
        } else if (step === 'painting') {
            const ep = q('#hsPaintEndpoint'), mod = q('#hsPaintModel'), un = q('#hsPaintUnload');
            if (ep && ep.value.trim() !== paintDraft.endpoint) { paintDraft.endpoint = ep.value.trim(); dirty.painting = true; }
            if (mod && mod.value.trim() !== paintDraft.remoteModel) { paintDraft.remoteModel = mod.value.trim(); dirty.painting = true; }
            if (un && Boolean(un.checked) !== paintDraft.unloadLlm) { paintDraft.unloadLlm = Boolean(un.checked); dirty.painting = true; }
        }
    }

    function reconcilePainterWithStoryBackend() {
        if (storyDraft.backend !== 'koboldcpp' && (paintDraft.provider === 'sd-webui' || paintDraft.provider === 'openai-images')) {
            paintDraft.unloadLlm = false;
        } else if (!dirty.painting) {
            paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
        }
    }

    function syncSavedApiKeyFlag() {
        const saved = data?.api;
        if (!saved?.enabled || !saved?.hasApiKey) {
            apiDraft.hasSavedKey = false;
            return;
        }
        const savedBase = String(saved.baseUrl || '').trim().replace(/\/+$/, '');
        const draftBase = String(apiDraft.baseUrl || '').trim().replace(/\/+$/, '');
        const savedProto = String(saved.protocol || 'openai-chat').trim().toLowerCase();
        const draftProto = String(apiDraft.protocol || 'openai-chat').trim().toLowerCase();
        apiDraft.hasSavedKey = Boolean(savedBase && savedBase === draftBase && savedProto === draftProto);
    }

    function render() {
        if (destroyed) return;
        syncSavedApiKeyFlag();
        if (!isAdmin) {
            setHtml(rootEl, html`
                <div class="dep-card dep-card-compact">
                    <strong>Host setup is managed by the host admin</strong>
                    <p class="dep-muted dep-text-xs">Your account is signed in as a player on a shared Depart host. Browse the Common Questions &amp; Answers and guides below, or return to your stories.</p>
                    <div><a class="dep-btn dep-btn-sm dep-btn-primary" href="/">Return to Depart</a></div>
                </div>`);
            return;
        }
        if (loading && !data) {
            setHtml(rootEl, html`<div class="dep-muted">Checking local AI engines, speech models, and image backends…</div>`);
            return;
        }
        if (loadError && !data) {
            setHtml(rootEl, html`<div class="dep-setup-msg is-err">${loadError}</div>
                <div class="dep-mt-sm"><button type="button" class="dep-btn dep-btn-sm" data-act="rescan">Try again</button></div>`);
            wire();
            return;
        }

        const stepIdx = SETUP_STEPS.findIndex(s => s.id === step);
        const pct = Math.round(((stepIdx + 1) / SETUP_STEPS.length) * 100);
        const navBusy = Boolean(busyAction && busyAction !== 'preview-voice');
        const panel = step === 'story' ? renderStoryStep({ data, storyDraft, apiDraft, download, engineLaunch, storyMsg: stepMsgs.story, busyAction })
            : (step === 'voices' ? renderVoicesStep({ data, voiceDraft, voiceInstallTab, voiceMsg: stepMsgs.voices, busyAction, previewingVoice })
                : (step === 'painting' ? renderPaintingStep({ data, storyDraft, paintDraft, paintMsg: stepMsgs.painting, busyAction })
                    : (step === 'remote' ? renderRemoteStep({ data, remoteMsg: stepMsgs.remote, busyAction })
                        : renderDoneStep({ data, storyDraft, voiceDraft, dirty, engineLaunch, doneMsg: stepMsgs.done, stepBadge, busyAction }))));

        setHtml(rootEl, html`
            <nav class="dep-setup-steps" aria-label="Setup steps">
                ${SETUP_STEPS.map((s) => {
                    const b = stepBadge(s.id);
                    const active = s.id === step;
                    return html`<button type="button" class="dep-setup-step ${active ? 'is-active' : ''} ${b.cls}" data-step-nav="${s.id}" aria-current="${active ? 'step' : 'false'}" ${navBusy ? 'disabled' : ''}>
                        <span class="dep-setup-num">${String(s.num)}</span>
                        <span class="dep-setup-step-text">
                            <strong>${s.label}</strong>
                            ${b.text && html`<small>${b.text}</small>`}
                        </span>
                    </button>`;
                })}
            </nav>
            <div class="dep-setup-bar dep-setup-bar-thin" aria-hidden="true"><span style="width:${String(pct)}%"></span></div>
            ${loadError && html`<div class="dep-setup-msg is-err">${loadError}</div>`}
            <div class="dep-setup-panel">${panel}</div>`);
        wire();
    }

    function wire() {
        rootEl.querySelector('#hsStoryAdv')?.addEventListener('toggle', (e) => { storyDraft.advancedOpen = Boolean(e.target.open); });
        rootEl.querySelectorAll('[data-story-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                syncInputs();
                const prevMode = apiDraft.mode;
                const nextMode = btn.dataset.storyMode;
                if (!nextMode || nextMode === prevMode) return;
                apiDraft.mode = nextMode;
                if (nextMode === 'local') {
                    apiDraft.storyRoute = 'local';
                    apiDraft.helperRoute = 'local';
                    apiDraft.apiKey = '';
                    apiDraft.clearApiKey = false;
                } else if (nextMode === 'api') {
                    apiDraft.storyRoute = 'api';
                    apiDraft.helperRoute = 'api';
                } else if (nextMode === 'hybrid') {
                    if (prevMode === 'local' || apiDraft.storyRoute !== 'api') apiDraft.storyRoute = 'api';
                    if (prevMode === 'api') apiDraft.helperRoute = 'local';
                }
                dirty.api = true;
                stepMsgs.story = null;
                render();
            });
        });
        const apiKeyEl = rootEl.querySelector('#hsApiKey');
        if (apiKeyEl) {
            if (apiDraft.apiKey) apiKeyEl.value = apiDraft.apiKey;
            apiKeyEl.addEventListener('input', () => {
                apiDraft.apiKey = apiKeyEl.value;
                if (apiKeyEl.value.trim()) {
                    apiDraft.clearApiKey = false;
                    const clr = rootEl.querySelector('#hsApiClearKey');
                    if (clr) clr.checked = false;
                }
                dirty.api = true;
            });
        }
        rootEl.querySelector('#hsApiClearKey')?.addEventListener('change', (e) => {
            apiDraft.clearApiKey = Boolean(e.target.checked);
            if (apiDraft.clearApiKey) {
                apiDraft.apiKey = '';
                const ak = rootEl.querySelector('#hsApiKey');
                if (ak) ak.value = '';
            }
            dirty.api = true;
        });
        rootEl.querySelector('#hsApiBaseUrl')?.addEventListener('change', () => {
            syncInputs();
            render();
        });
        rootEl.querySelector('#hsApiProtocol')?.addEventListener('change', () => {
            syncInputs();
            render();
        });
        rootEl.querySelector('#hsApiProvider')?.addEventListener('change', (e) => {
            syncInputs();
            const nextProv = e.target.value || 'custom';
            const p = getRemoteProvider(nextProv);
            apiDraft.provider = nextProv;
            apiDraft.protocol = p.protocol;
            apiDraft.baseUrl = p.baseUrl || '';
            apiDraft.apiKey = '';
            apiDraft.clearApiKey = false;
            apiDraft.model = '';
            apiDraft.helperModel = '';
            apiDraft.modelFilter = '';
            apiDraft.discoveredModels = [];
            apiDraft.suggestedPrivateHost = '';
            dirty.api = true;
            stepMsgs.story = null;
            render();
        });
        rootEl.querySelector('#hsApiModelFilter')?.addEventListener('input', (e) => {
            const caretStart = e.target.selectionStart ?? e.target.value.length;
            const caretEnd = e.target.selectionEnd ?? caretStart;
            syncInputs();
            apiDraft.modelFilter = e.target.value;
            render();
            const nextInp = rootEl.querySelector('#hsApiModelFilter');
            if (nextInp) {
                nextInp.focus();
                nextInp.setSelectionRange?.(caretStart, caretEnd);
            }
        });
        rootEl.querySelectorAll('[data-pick-private-host]').forEach((btn) => {
            btn.addEventListener('click', () => {
                syncInputs();
                const ph = btn.dataset.pickPrivateHost || '';
                if (!ph) return;
                const hasPort = ph.startsWith('[') ? ph.includes(']:') : ph.includes(':');
                apiDraft.provider = 'custom';
                apiDraft.protocol = 'openai-chat';
                apiDraft.baseUrl = hasPort ? `http://${ph}/v1` : `https://${ph}/v1`;
                apiDraft.apiKey = '';
                apiDraft.clearApiKey = false;
                apiDraft.model = '';
                apiDraft.helperModel = '';
                apiDraft.modelFilter = '';
                apiDraft.discoveredModels = [];
                apiDraft.suggestedPrivateHost = '';
                dirty.api = true;
                render();
            });
        });
        rootEl.querySelectorAll('[data-pick-api-story]').forEach((btn) => {
            btn.addEventListener('click', () => {
                syncInputs();
                apiDraft.model = btn.dataset.pickApiStory || '';
                dirty.api = true;
                render();
            });
        });
        rootEl.querySelectorAll('[data-pick-api-helper]').forEach((btn) => {
            btn.addEventListener('click', () => {
                syncInputs();
                apiDraft.helperModel = btn.dataset.pickApiHelper || '';
                dirty.api = true;
                render();
            });
        });
        rootEl.querySelector('#hsVoiceAdv')?.addEventListener('toggle', (e) => { voiceDraft.advancedOpen = Boolean(e.target.open); });
        rootEl.querySelector('#hsPaintAdv')?.addEventListener('toggle', (e) => { paintDraft.advancedOpen = Boolean(e.target.open); });
        rootEl.querySelector('#hsTtsVoicePick')?.addEventListener('change', (e) => {
            syncInputs();
            stopVoicePreview();
            voiceDraft.defaultVoice = e.target.value;
            dirty.voices = true;
            const inp = rootEl.querySelector('#hsTtsVoice');
            if (inp) inp.value = voiceDraft.defaultVoice;
            stepMsgs.voices = null;
            render();
        });
        rootEl.querySelector('#hsTtsVoice')?.addEventListener('change', (e) => {
            const v = e.target.value.trim();
            if (!v || v === voiceDraft.defaultVoice) return;
            syncInputs();
            stopVoicePreview();
            voiceDraft.defaultVoice = v;
            dirty.voices = true;
            render();
        });
        rootEl.querySelector('#hsTtsAppleModels')?.addEventListener('change', (e) => {
            voiceDraft.appleModels = Boolean(e.target.checked);
            dirty.voices = true;
        });
        rootEl.querySelector('#hsPaintProviderSel')?.addEventListener('change', (e) => {
            syncInputs();
            const nextProv = e.target.value === 'openai-images' ? 'openai-images' : 'sd-webui';
            paintDraft.provider = nextProv;
            if (nextProv === 'openai-images') {
                paintDraft.preset = 'openai-images';
                if (!paintDraft.endpoint || isSameLoopbackEndpoint(paintDraft.endpoint, '127.0.0.1', 5011, 7860) || isSameLoopbackEndpoint(paintDraft.endpoint, '127.0.0.1', 7860, 7860)) {
                    paintDraft.endpoint = 'http://127.0.0.1:8080';
                }
            } else {
                if (!paintDraft.endpoint || isSameLoopbackEndpoint(paintDraft.endpoint, '127.0.0.1', 8080, 8080)) {
                    paintDraft.endpoint = 'http://127.0.0.1:7860';
                }
                paintDraft.preset = isSameLoopbackEndpoint(paintDraft.endpoint, storyDraft.host, storyDraft.port, 7860) ? 'koboldcpp-sd' : 'forge';
            }
            paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
            dirty.painting = true;
            stepMsgs.painting = null;
            render();
        });

        rootEl.querySelectorAll('[data-step-nav]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (busyAction && busyAction !== 'preview-voice') return;
                syncInputs();
                setStep(btn.dataset.stepNav);
            });
        });
        rootEl.querySelectorAll('[data-pick-llm]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                const hit = data?.detected?.[Number(btn.dataset.pickLlm)];
                if (!hit) return;
                storyDraft.backend = hit.backend;
                storyDraft.host = hit.host || '127.0.0.1';
                storyDraft.port = hit.port;
                storyDraft.preset = resolveLlmPreset(data?.presets, hit.backend, hit.port, storyDraft.preset);
                if (hit.backend === 'openai-compat' && hit.activeModel) storyDraft.model = hit.activeModel;
                dirty.story = true;
                reconcilePainterWithStoryBackend();
                stepMsgs.story = { ok: true, text: hit.activeModel ? `Selected ${hit.label} (${hit.activeModel}). Click Save & Continue.` : `Selected ${hit.label}.` };
                render();
            });
        });
        rootEl.querySelectorAll('[data-preset-llm]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                const p = (data?.presets || LOCAL_LLM_PRESETS).find(x => x.id === btn.dataset.presetLlm);
                if (!p || storyDraft.preset === p.id) return;
                storyDraft.preset = p.id;
                storyDraft.backend = p.backend;
                storyDraft.host = p.host || '127.0.0.1';
                storyDraft.port = p.port;
                dirty.story = true;
                reconcilePainterWithStoryBackend();
                stepMsgs.story = null;
                render();
            });
        });
        rootEl.querySelectorAll('[data-pick-tts]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                const hit = data?.tts?.detected?.[Number(btn.dataset.pickTts)];
                if (!hit) return;
                voiceDraft.backend = 'openai-tts';
                voiceDraft.endpoint = hit.endpoint;
                voiceDraft.model = hit.model || 'kokoro';
                voiceDraft.voices = hit.voices || [];
                voiceDraft.defaultVoice = hit.voices?.[0] || hit.defaultVoice || 'af_heart';
                dirty.voices = true;
                stepMsgs.voices = { ok: true, text: `Selected ${hit.label}. Click Save & Enable Read Aloud.` };
                render();
            });
        });
        rootEl.querySelectorAll('[data-tts-backend]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                stopVoicePreview();
                voiceDraft.backend = btn.dataset.ttsBackend;
                dirty.voices = true;
                stepMsgs.voices = null;
                render();
            });
        });
        rootEl.querySelectorAll('[data-voice-tab]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                voiceInstallTab = btn.dataset.voiceTab;
                render();
            });
        });
        rootEl.querySelectorAll('[data-pick-paint]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                const hit = data?.painter?.detected?.[Number(btn.dataset.pickPaint)];
                if (!hit) return;
                paintDraft.provider = hit.provider;
                paintDraft.endpoint = hit.endpoint;
                paintDraft.preset = hit.provider === 'openai-images'
                    ? 'openai-images'
                    : (isSameLoopbackEndpoint(hit.endpoint, storyDraft.host, storyDraft.port, 7860) ? 'koboldcpp-sd' : 'forge');
                paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
                paintDraft.models = hit.models || [];
                dirty.painting = true;
                stepMsgs.painting = { ok: true, text: `Selected ${hit.label}. Click Save & Enable Painting.` };
                render();
            });
        });
        rootEl.querySelectorAll('[data-paint-preset]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncInputs();
                const preset = btn.dataset.paintPreset;
                paintDraft.preset = preset;
                if (preset === 'mflux' || preset === 'none') {
                    paintDraft.provider = preset;
                } else if (preset === 'koboldcpp-sd') {
                    paintDraft.provider = 'sd-webui';
                    const kPort = storyDraft.backend === 'koboldcpp' ? (storyDraft.port || 5011) : 5011;
                    paintDraft.endpoint = `http://${formatHostForUrl(storyDraft.host || '127.0.0.1')}:${kPort}`;
                } else if (preset === 'openai-images') {
                    paintDraft.provider = 'openai-images';
                    paintDraft.endpoint = 'http://127.0.0.1:8080';
                } else {
                    paintDraft.provider = 'sd-webui';
                    paintDraft.endpoint = 'http://127.0.0.1:7860';
                }
                paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
                dirty.painting = true;
                stepMsgs.painting = null;
                render();
            });
        });

        const startDownload = async (payload, errLabel) => {
            syncInputs();
            stepMsgs.story = null;
            try {
                download = (await api.startDownload(payload)).download;
                pollDownload();
            } catch (err) {
                if (err?.code === 'account-changed') return;
                stepMsgs.story = { ok: false, text: err?.message || `Could not start ${errLabel} download.` };
            }
            render();
        };
        rootEl.querySelector('[data-dl-kcpp]')?.addEventListener('click', () => startDownload({ target: 'koboldcpp' }, 'KoboldCpp'));
        rootEl.querySelectorAll('[data-dl-model]').forEach(btn => {
            btn.addEventListener('click', () => startDownload({ target: 'model', modelId: btn.dataset.dlModel }, 'model'));
        });

        const runAction = async (act, stepId, fallbackErr, fn) => {
            busyAction = act;
            stepMsgs[stepId] = null;
            render();
            try { await fn(); }
            catch (err) {
                if (err?.code === 'account-changed' || err?.name === 'AbortError' || destroyed) return;
                const errMsg = { ok: false, text: err?.message || fallbackErr };
                if (err?.status === 409) {
                    const synced = await refreshStatus({ silent: true, reset: stepId, skipRender: true }).then(() => true).catch(() => false);
                    if (synced) {
                        if (stepId === 'story') { dirty.story = false; dirty.api = false; dirty.playerName = false; dirty.modelsDir = false; }
                        else if (Object.hasOwn(dirty, stepId)) dirty[stepId] = false;
                    }
                }
                stepMsgs[stepId] = errMsg;
            } finally {
                if (!destroyed && busyAction === act) busyAction = '';
                render();
            }
        };
        // Non-destructive inline probe / scan: updates only the clicked button and `[data-setup-msg]`
        // so checking a connection never wipes the wizard DOM or flashes the screen.
        const runInlineProbe = async ({ act, stepId, busyLabel, pendingText, fallbackErr, fn }) => {
            busyAction = act;
            setActionButtonBusy(act, busyLabel, true);
            patchStepMsg(stepId, { pending: true, text: pendingText });
            let needsRender = false;
            try {
                needsRender = Boolean(await fn());
            } catch (err) {
                if (err?.code === 'account-changed' || err?.name === 'AbortError' || destroyed) return;
                patchStepMsg(stepId, { ok: false, text: err?.message || fallbackErr });
            } finally {
                if (!destroyed && busyAction === act) busyAction = '';
                if (!destroyed) {
                    if (needsRender || !rootEl.querySelector?.('[data-setup-msg]')) render();
                    else setActionButtonBusy(act, '', false);
                }
            }
        };
        const saveAddonStep = ({ act, payload, chosen, skipKey, nextStep, label, getReady, getNotReadyMsg, keepNone }) =>
            runAction(act, skipKey, `Could not save ${label} settings.`, async () => {
                const r = await api.applyAddon(payload);
                if (chosen === 'none') skipped.add(skipKey); else skipped.delete(skipKey);
                if (skipKey === 'voices') dirty.voices = false;
                if (skipKey === 'painting') dirty.painting = false;
                await refreshStatus({ silent: true, reset: skipKey, skipRender: true });
                if (chosen === 'none') {
                    keepNone();
                    stepMsgs[skipKey] = null;
                    setStep(nextStep);
                } else if (getReady(r)) {
                    stepMsgs[skipKey] = null;
                    setStep(nextStep);
                } else {
                    stepMsgs[skipKey] = getNotReadyMsg(r);
                }
            });

        rootEl.querySelectorAll('[data-act]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const act = btn.dataset.act;
                if (busyAction && !(act === 'preview-voice' && previewingVoice)) return;
                syncInputs();
                if (act === 'rescan') {
                    if (!data) return refreshStatus();
                    const activeStep = step;
                    return runInlineProbe({
                        act,
                        stepId: activeStep,
                        busyLabel: 'Scanning…',
                        pendingText: 'Scanning this computer for local AI, speech, and image apps…',
                        fallbackErr: 'Could not rescan local AI apps.',
                        fn: async () => {
                            await refreshStatus({ silent: true, skipRender: true });
                            stepMsgs[activeStep] = summarizeRescan(activeStep);
                            return true;
                        },
                    });
                }
                if (act === 'back') return setStep(btn.dataset.prev || 'story');
                if (act === 'next-story') return setStep('voices');
                if (act === 'skip-voices') { skipped.add('voices'); return setStep('painting'); }
                if (act === 'skip-paint') { skipped.add('painting'); return setStep('remote'); }
                if (act === 'skip-remote') { skipped.add('remote'); return setStep('done'); }
                if (act === 'finish-remote') { skipped.delete('remote'); return setStep('done'); }

                if (act === 'start-engine') {
                    if (typeof api.startEngine !== 'function') return;
                    const activeStep = step;
                    await runInlineProbe({
                        act,
                        stepId: activeStep,
                        busyLabel: 'Starting…',
                        pendingText: 'Starting KoboldCpp and loading your story model (usually 15–60s on first launch)…',
                        fallbackErr: 'Could not start KoboldCpp.',
                        fn: async () => {
                            const r = await api.startEngine();
                            engineLaunch = r?.engineLaunch || null;
                            if (r?.alreadyRunning) {
                                await refreshStatus({ silent: true, skipRender: true });
                                stepMsgs[activeStep] = { ok: true, text: 'Story AI is already running and connected!' };
                                return true;
                            }
                            if (engineLaunch?.state === 'starting') pollEngineLaunch();
                            stepMsgs[activeStep] = null;
                            return true;
                        },
                    });
                } else if (act === 'probe-api') {
                    await runInlineProbe({
                        act,
                        stepId: 'story',
                        busyLabel: 'Testing…',
                        pendingText: `Testing connection to ${apiDraft.baseUrl || apiDraft.provider}…`,
                        fallbackErr: 'Remote API test failed.',
                        fn: async () => {
                            apiDraft.suggestedPrivateHost = '';
                            try {
                                const r = await api.probeApi({
                                    provider: apiDraft.provider,
                                    protocol: apiDraft.protocol,
                                    baseUrl: apiDraft.baseUrl,
                                    apiKey: apiDraft.apiKey,
                                    clearApiKey: apiDraft.clearApiKey,
                                    model: apiDraft.model,
                                    maxContext: apiDraft.maxContext,
                                });
                                if (Array.isArray(r?.models) && r.models.length) {
                                    apiDraft.discoveredModels = r.models;
                                    if (!apiDraft.model) apiDraft.model = r.models[0].id;
                                }
                                if (r?.suggestedHostPort) apiDraft.suggestedPrivateHost = r.suggestedHostPort;
                                stepMsgs.story = r?.ok
                                    ? { ok: true, text: `Connected to ${apiDraft.provider}${r.models?.length ? ` (${r.models.length} models loaded)` : ''}.` }
                                    : { ok: false, text: r?.error || 'Could not reach Remote API endpoint.' };
                                return true;
                            } catch (err) {
                                if (err?.data?.suggestedHostPort) apiDraft.suggestedPrivateHost = err.data.suggestedHostPort;
                                stepMsgs.story = { ok: false, text: err?.message || 'Remote API test failed.' };
                                return true;
                            }
                        },
                    });
                } else if (act === 'probe-story') {
                    await runInlineProbe({
                        act,
                        stepId: 'story',
                        busyLabel: 'Testing…',
                        pendingText: `Checking connection to ${storyDraft.host || '127.0.0.1'}:${storyDraft.port || 5011}…`,
                        fallbackErr: 'Connection test failed.',
                        fn: async () => {
                            const r = await api.probeLlm({
                                backend: storyDraft.backend, host: storyDraft.host, port: storyDraft.port,
                                ...(storyDraft.backend === 'koboldcpp' && dirty.modelsDir && storyDraft.modelsDir ? { modelsDir: storyDraft.modelsDir } : {}),
                            });
                            const at = formatCheckedAt();
                            const stamp = at ? ` (checked ${at})` : '';
                            patchStepMsg('story', r?.ok
                                ? { ok: true, text: r.activeModel ? `Connected — ${r.activeModel}${stamp}` : `Connected — server is reachable.${stamp}` }
                                : { ok: false, text: `${r?.error || 'Could not reach a local AI server on that address.'}${stamp}` });
                            return false;
                        },
                    });
                } else if (act === 'save-story') {
                    await runAction(act, 'story', 'Could not save Story AI settings.', async () => {
                        apiDraft.suggestedPrivateHost = '';
                        if (apiDraft.mode === 'api') {
                            try {
                                await api.applyApi({
                                    enabled: true,
                                    provider: apiDraft.provider,
                                    protocol: apiDraft.protocol,
                                    baseUrl: apiDraft.baseUrl,
                                    apiKey: apiDraft.apiKey,
                                    clearApiKey: apiDraft.clearApiKey,
                                    model: apiDraft.model,
                                    helperModel: apiDraft.helperModel,
                                    maxContext: apiDraft.maxContext,
                                    storyRoute: 'api',
                                    helperRoute: 'api',
                                    remoteTries: apiDraft.remoteTries,
                                    disableLocal: true,
                                    ...(storyDraft.playerName ? { playerName: storyDraft.playerName } : {}),
                                });
                            } catch (err) {
                                if (err?.data?.suggestedHostPort) apiDraft.suggestedPrivateHost = err.data.suggestedHostPort;
                                throw err;
                            }
                            apiDraft.apiKey = '';
                            apiDraft.clearApiKey = false;
                            dirty.story = false;
                            dirty.api = false;
                            dirty.playerName = false;
                            await refreshStatus({ silent: true, reset: 'story', skipRender: true });
                            stepMsgs.story = null;
                            setStep('voices');
                            return;
                        }

                        const sendModelsDir = storyDraft.backend === 'koboldcpp'
                            && dirty.modelsDir
                            && storyDraft.modelsDir
                            && storyDraft.modelsDir !== data?.current?.modelsDir;
                        await api.applyLlm({
                            backend: storyDraft.backend, host: storyDraft.host, port: storyDraft.port,
                            model: storyDraft.backend === 'openai-compat' ? storyDraft.model : '',
                            ...(sendModelsDir ? { modelsDir: storyDraft.modelsDir } : {}),
                            ...(storyDraft.playerName ? { playerName: storyDraft.playerName } : {}),
                        });
                        if (apiDraft.mode === 'hybrid') {
                            try {
                                await api.applyApi({
                                    enabled: true,
                                    provider: apiDraft.provider,
                                    protocol: apiDraft.protocol,
                                    baseUrl: apiDraft.baseUrl,
                                    apiKey: apiDraft.apiKey,
                                    clearApiKey: apiDraft.clearApiKey,
                                    model: apiDraft.model,
                                    helperModel: apiDraft.helperModel,
                                    maxContext: apiDraft.maxContext,
                                    storyRoute: apiDraft.storyRoute,
                                    helperRoute: apiDraft.helperRoute,
                                    remoteTries: apiDraft.remoteTries,
                                    disableLocal: false,
                                });
                            } catch (err) {
                                if (err?.data?.suggestedHostPort) apiDraft.suggestedPrivateHost = err.data.suggestedHostPort;
                                throw err;
                            }
                            apiDraft.apiKey = '';
                            apiDraft.clearApiKey = false;
                        } else if (data?.api?.enabled) {
                            await api.applyApi({ enabled: false, clearApiKey: false });
                            apiDraft.apiKey = '';
                            apiDraft.clearApiKey = false;
                        }
                        dirty.story = false;
                        dirty.api = false;
                        dirty.playerName = false;
                        dirty.modelsDir = false;
                        await refreshStatus({ silent: true, reset: 'story', skipRender: true });
                        reconcilePainterWithStoryBackend();
                        // If KoboldCpp and a .gguf model are installed locally but not running yet,
                        // start KoboldCpp silently in the background so it warms up during Steps 2-4.
                        if (typeof api.startEngine === 'function'
                            && storyDraft.backend === 'koboldcpp'
                            && !data?.current?.connected
                            && data?.localFiles?.kcppBinaryFound
                            && (data?.localFiles?.ggufCount || 0) > 0
                            && download?.state !== 'running'
                            && engineLaunch?.state !== 'starting') {
                            try {
                                const started = await api.startEngine();
                                engineLaunch = started?.engineLaunch || null;
                                if (engineLaunch?.state === 'starting') pollEngineLaunch();
                            } catch { /* non-fatal; user can still start manually or via Desktop icon */ }
                        }
                        stepMsgs.story = null;
                        setStep('voices');
                    });
                } else if (act === 'preview-voice') {
                    if (previewingVoice) {
                        stopVoicePreview();
                        patchStepMsg('voices', null);
                        render();
                        return;
                    }
                    const seq = ++previewSeq;
                    const requestedVoice = voiceDraft.defaultVoice;
                    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
                    previewAbortCtl = ctl;
                    await runInlineProbe({
                        act,
                        stepId: 'voices',
                        busyLabel: 'Loading…',
                        pendingText: `Loading voice sample for ${describeVoiceOption(requestedVoice).label}…`,
                        fallbackErr: 'Could not play a voice sample yet.',
                        fn: async () => {
                            if (typeof api.previewVoice !== 'function') {
                                patchStepMsg('voices', friendlyVoiceNotice({ saved: false, checkedAt: formatCheckedAt() }));
                                return false;
                            }
                            const res = await api.previewVoice({
                                endpoint: voiceDraft.endpoint,
                                model: voiceDraft.model,
                                voice: requestedVoice,
                            }, ctl?.signal);
                            if (destroyed || seq !== previewSeq) return false;
                            if (!res?.ok) {
                                const errJson = await res?.json?.().catch(() => null);
                                const errText = String(errJson?.error || '').trim();
                                const at = formatCheckedAt();
                                if (res?.status === 400 || res?.status === 403 || res?.status === 429 || /API key|could not preview|valid audio|size limit/i.test(errText)) {
                                    patchStepMsg('voices', { ok: false, text: errText || 'Could not preview that voice.' });
                                } else {
                                    patchStepMsg('voices', friendlyVoiceNotice({ saved: false, checkedAt: at }));
                                }
                                return false;
                            }
                            const blob = await res.blob();
                            if (destroyed || seq !== previewSeq) return false;
                            if (typeof globalThis.Audio === 'function' && typeof globalThis.URL?.createObjectURL === 'function') {
                                const nextUrl = globalThis.URL.createObjectURL(blob);
                                const audio = new globalThis.Audio(nextUrl);
                                previewUrl = nextUrl;
                                previewAudio = audio;
                                previewingVoice = true;
                                const done = () => { if (previewAudio === audio) { stopVoicePreview(); render(); } };
                                audio.addEventListener?.('ended', done);
                                audio.addEventListener?.('error', done);
                                try {
                                    await audio.play();
                                } catch {
                                    stopVoicePreview();
                                    patchStepMsg('voices', { ok: false, tone: 'warn', text: 'Browser blocked audio playback — click Hear sample again to play.' });
                                    return false;
                                }
                                if (destroyed || seq !== previewSeq) { stopVoicePreview(); return false; }
                            }
                            stepMsgs.voices = { ok: true, text: `Playing sample for ${describeVoiceOption(requestedVoice).label}.` };
                            return true;
                        },
                    });
                } else if (act === 'probe-voices') {
                    await runInlineProbe({
                        act,
                        stepId: 'voices',
                        busyLabel: 'Checking…',
                        pendingText: `Checking local speech app at ${voiceDraft.endpoint || 'http://127.0.0.1:8880'}…`,
                        fallbackErr: 'Speech server check failed.',
                        fn: async () => {
                            const r = await api.probeAddon({
                                kind: 'tts', backend: 'openai-tts', endpoint: voiceDraft.endpoint,
                                model: voiceDraft.model, defaultVoice: voiceDraft.defaultVoice,
                            });
                            const at = formatCheckedAt();
                            const stamp = at ? ` (checked ${at})` : '';
                            if (r?.ok) {
                                if (Array.isArray(r.voices) && r.voices.length) {
                                    voiceDraft.voices = r.voices;
                                    if (!voiceDraft.defaultVoice) voiceDraft.defaultVoice = r.voices[0];
                                }
                                stepMsgs.voices = { ok: true, text: r.voices?.length ? `Connected — ${r.voices.length} voices ready! Try Hear sample above.${stamp}` : `Connected to ${r.endpoint}.${stamp}` };
                                return true;
                            }
                            patchStepMsg('voices', /API key/i.test(r?.error || '')
                                ? { ok: false, text: `${r.error}${stamp}` }
                                : friendlyVoiceNotice({ saved: false, checkedAt: at }));
                            return false;
                        },
                    });
                } else if (act === 'save-voices') {
                    const chosen = voiceDraft.backend;
                    const apple = isAppleSilicon(data?.hardware);
                    await saveAddonStep({
                        act, chosen, skipKey: 'voices', nextStep: 'painting', label: 'Read Aloud',
                        payload: {
                            kind: 'tts',
                            backend: chosen,
                            ...(chosen === 'openai-tts' ? { endpoint: voiceDraft.endpoint, model: voiceDraft.model, defaultVoice: voiceDraft.defaultVoice } : {}),
                            ...(chosen !== 'none' && apple ? { appleModels: Boolean(voiceDraft.appleModels) } : {}),
                        },
                        getReady: (r) => (r?.probe ? Boolean(r.probe.ok) : (r?.tts?.ready ?? Boolean(data?.optional?.ttsReady))),
                        getNotReadyMsg: () => friendlyVoiceNotice({ saved: true }),
                        keepNone: () => { voiceDraft.backend = 'none'; },
                    });
                } else if (act === 'probe-paint') {
                    await runInlineProbe({
                        act,
                        stepId: 'painting',
                        busyLabel: 'Checking…',
                        pendingText: `Checking local image app at ${paintDraft.endpoint || 'http://127.0.0.1:7860'}…`,
                        fallbackErr: 'Image server check failed.',
                        fn: async () => {
                            const r = await api.probeAddon({ kind: 'painter', provider: paintDraft.provider, endpoint: paintDraft.endpoint });
                            const at = formatCheckedAt();
                            const stamp = at ? ` (checked ${at})` : '';
                            if (r?.ok) {
                                paintDraft.models = r.models || [];
                                stepMsgs.painting = { ok: true, text: r.models?.length ? `Connected — ${r.models.length} image model(s) ready! Click Save & Enable Painting.${stamp}` : `Connected to ${r.endpoint}.${stamp}` };
                                return true;
                            }
                            patchStepMsg('painting', /API key/i.test(r?.error || '')
                                ? { ok: false, text: `${r.error}${stamp}` }
                                : friendlyPaintNotice({ saved: false, checkedAt: at }));
                            return false;
                        },
                    });
                } else if (act === 'save-paint') {
                    const chosen = paintDraft.provider;
                    const effectiveUnload = storyDraft.backend === 'koboldcpp' ? paintDraft.unloadLlm : false;
                    await saveAddonStep({
                        act, chosen, skipKey: 'painting', nextStep: 'remote', label: 'Scene Painting',
                        payload: { kind: 'painter', provider: chosen, ...(chosen === 'sd-webui' || chosen === 'openai-images' ? { endpoint: paintDraft.endpoint, remoteModel: paintDraft.remoteModel, unloadLlm: effectiveUnload } : {}) },
                        getReady: (r) => (r?.probe ? Boolean(r.probe.ok) : (r?.painter?.ready ?? Boolean(data?.optional?.painterReady))),
                        getNotReadyMsg: () => friendlyPaintNotice({ saved: true }),
                        keepNone: () => { paintDraft.provider = 'none'; paintDraft.preset = 'none'; },
                    });
                }
            });
        });
    }

    void refreshStatus();
    return {
        setStep,
        refreshStatus,
        destroy: () => {
            destroyed = true;
            apiDraft.apiKey = '';
            apiDraft.clearApiKey = false;
            stopVoicePreview();
            stopDownloadPoll();
            stopEnginePoll();
            stopAccountWatch();
            globalThis.document?.removeEventListener?.('visibilitychange', checkForeground);
            globalThis.window?.removeEventListener?.('pageshow', onPageShow);
        },
    };
}

function bootHelpPage() {
    const applyTheme = () => applyDocumentTheme(readSavedThemePref(), { setBackground: true });
    applyTheme();
    colorSchemeQuery?.addEventListener?.('change', applyTheme);

    const mountEl = document.getElementById('setupWizardMount');
    const initialStep = resolveInitialStep(globalThis.location?.search || '', globalThis.location?.hash || '');
    const wizard = mountEl ? mountHelpSetup(mountEl, { initialStep }) : null;
    initFaqAndCopy({
        onJumpStep: (stepId) => wizard?.setStep?.(stepId, { scroll: true }),
    });
}

if (typeof document !== 'undefined' && document.getElementById('setupWizardMount')) {
    bootHelpPage();
}
