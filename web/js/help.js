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
import { applyVersionBadges, copyWithFeedback, initCodeCopyButtons, syncDocsTheme } from './docs-common.js';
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

const READ_INPUT = {
    raw: (el) => el.value,
    trim: (el) => el.value.trim(),
    'trim!': (el) => el.value.trim(),
    'num!': (el) => Number(el.value),
    bool: (el) => Boolean(el.checked),
};

const warnNotice = (text) => ({ ok: false, tone: 'warn', text });
const noticePrefix = (label, { saved = false, checkedAt = '' } = {}) =>
    (saved ? `Saved your ${label} preference. ` : (checkedAt ? `Checked ${checkedAt} \u2014 ` : ''));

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

function createVoicePreviewPlayer({ onEnded } = {}) {
    let audio = null, objectUrl = '', playing = false, abortCtl = null, seq = 0;

    const stop = () => {
        seq++;
        if (abortCtl) { try { abortCtl.abort(); } catch { /* ignore */ } abortCtl = null; }
        if (audio) { try { audio.pause(); } catch { /* ignore */ } audio = null; }
        if (objectUrl) { try { globalThis.URL?.revokeObjectURL?.(objectUrl); } catch { /* ignore */ } objectUrl = ''; }
        playing = false;
    };

    const begin = () => {
        const token = ++seq;
        abortCtl = typeof AbortController === 'function' ? new AbortController() : null;
        return { signal: abortCtl?.signal, isCurrent: () => token === seq };
    };

    const playBlob = async (blob, isCurrent) => {
        if (typeof globalThis.Audio !== 'function' || typeof globalThis.URL?.createObjectURL !== 'function') return { ok: true };
        const nextUrl = globalThis.URL.createObjectURL(blob);
        const nextAudio = new globalThis.Audio(nextUrl);
        objectUrl = nextUrl;
        audio = nextAudio;
        playing = true;
        const done = () => { if (audio === nextAudio) { stop(); onEnded?.(); } };
        nextAudio.addEventListener?.('ended', done);
        nextAudio.addEventListener?.('error', done);
        try { await nextAudio.play(); }
        catch { stop(); return { ok: false, blocked: true }; }
        if (!isCurrent()) { stop(); return { ok: false }; }
        return { ok: true };
    };

    return { get isPlaying() { return playing; }, stop, begin, playBlob };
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

    function setActiveCat(cat) {
        activeCat = cat;
        for (const b of catsEl?.querySelectorAll('[data-faq-cat]') || []) {
            const on = b.dataset.faqCat === activeCat;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
        }
        applyFilter();
    }

    searchEl?.addEventListener('input', applyFilter);
    catsEl?.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-faq-cat]');
        if (btn) setActiveCat(btn.dataset.faqCat || 'all');
    });
    document.getElementById('btnFaqReset')?.addEventListener('click', () => {
        if (searchEl) searchEl.value = '';
        setActiveCat('all');
    });
    applyFilter();

    document.addEventListener('click', (e) => {
        const jumpBtn = e.target?.closest?.('[data-jump-step]');
        if (jumpBtn) { e.preventDefault(); onJumpStep?.(jumpBtn.dataset.jumpStep); return; }
        const copyBtn = e.target?.closest?.('[data-copy-text]');
        if (copyBtn) void copyWithFeedback(copyBtn.dataset.copyText, copyBtn);
    });

    initCodeCopyButtons(document, {
        selector: '.dep-help-card pre',
        buttonClass: 'dep-chip dep-chip-xs dep-code-copy',
    });
}

export function mountHelpSetup(rootEl, { api = createHelpApi(), initialStep = 'story' } = {}) {
    if (!rootEl) return { setStep: () => {} };

    let step = STEP_IDS.has(initialStep) ? initialStep : 'story';
    let loading = true, isAdmin = true, bootHandle = '', gateEnabled = false, loadError = '';
    let data = null, busyAction = '', download = null, engineLaunch = null, destroyed = false, fgCheck = null;
    const skipped = new Set();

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
    const voicePreview = createVoicePreviewPlayer({ onEnded: () => render() });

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
        provider: 'openrouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: '', hasSavedKey: false, clearApiKey: false, model: '', helperModel: '',
        maxContext: DEFAULT_REMOTE_MAX_CONTEXT, storyRoute: 'api', helperRoute: 'local',
        remoteTries: 'auto', discoveredModels: [], modelFilter: '', suggestedPrivateHost: '',
    };
    const voiceDraft = {
        backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880',
        model: 'kokoro', defaultVoice: 'af_heart', appleModels: false, voices: [], advancedOpen: false,
    };
    const paintDraft = {
        preset: 'forge', provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860',
        remoteModel: '', unloadLlm: true, models: [], advancedOpen: false,
    };

    const INPUT_BINDINGS = {
        story: [
            ['#hsHost', storyDraft, 'host', 'trim!', 'story'],
            ['#hsPort', storyDraft, 'port', 'num!', 'story'],
            ['#hsModel', storyDraft, 'model', 'trim', 'story'],
            ['#hsModelsDir', storyDraft, 'modelsDir', 'trim', 'modelsDir'],
            ['#hsPlayerName', storyDraft, 'playerName', 'trim', 'playerName'],
            ['#hsApiProvider', apiDraft, 'provider', 'raw', 'api'],
            ['#hsApiProtocol', apiDraft, 'protocol', 'raw', 'api'],
            ['#hsApiBaseUrl', apiDraft, 'baseUrl', 'trim', 'api'],
            ['#hsApiKey', apiDraft, 'apiKey', 'raw', 'api'],
            ['#hsApiClearKey', apiDraft, 'clearApiKey', 'bool', 'api'],
            ['#hsApiModel', apiDraft, 'model', 'trim', 'api'],
            ['#hsApiHelperModel', apiDraft, 'helperModel', 'trim', 'api'],
            ['#hsApiMaxCtx', apiDraft, 'maxContext', 'num!', 'api'],
            ['#hsApiRemoteTries', apiDraft, 'remoteTries', 'raw', 'api'],
            ['#hsApiStoryRoute', apiDraft, 'storyRoute', 'raw', 'api'],
            ['#hsApiHelperRoute', apiDraft, 'helperRoute', 'raw', 'api'],
            ['#hsApiModelFilter', apiDraft, 'modelFilter', 'raw', null],
        ],
        voices: [
            ['#hsTtsEndpoint', voiceDraft, 'endpoint', 'trim', 'voices'],
            ['#hsTtsModel', voiceDraft, 'model', 'trim', 'voices'],
            ['#hsTtsVoice', voiceDraft, 'defaultVoice', 'trim!', 'voices'],
            ['#hsTtsAppleModels', voiceDraft, 'appleModels', 'bool', 'voices'],
        ],
        painting: [
            ['#hsPaintEndpoint', paintDraft, 'endpoint', 'trim', 'painting'],
            ['#hsPaintModel', paintDraft, 'remoteModel', 'trim', 'painting'],
            ['#hsPaintUnload', paintDraft, 'unloadLlm', 'bool', 'painting'],
        ],
    };

    const resolvePaintPreset = (provider, endpoint) => (provider === 'openai-images'
        ? 'openai-images'
        : (isSameLoopbackEndpoint(endpoint, storyDraft.host, storyDraft.port, 7860) ? 'koboldcpp-sd' : 'forge'));

    const computeDefaultUnload = (provider, endpoint) => defaultPainterUnloadLlm({
        provider, endpoint, llmBackend: storyDraft.backend, kcppHost: storyDraft.host, kcppPort: storyDraft.port,
    });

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
            const derivedMode = apiInfo.enabled ? (cur?.backend === 'none' ? 'api' : 'hybrid') : (initMode || 'local');
            const prov = apiInfo.provider || 'openrouter';
            Object.assign(apiDraft, {
                mode: derivedMode,
                provider: prov,
                protocol: apiInfo.protocol || getRemoteProvider(prov).protocol,
                baseUrl: apiInfo.baseUrl || getRemoteProvider(prov).baseUrl || '',
                hasSavedKey: Boolean(apiInfo.enabled && apiInfo.hasApiKey),
                apiKey: '',
                clearApiKey: false,
                model: apiInfo.model || '',
                helperModel: apiInfo.helperModel || '',
                maxContext: Number(apiInfo.maxContext || DEFAULT_REMOTE_MAX_CONTEXT),
                storyRoute: apiInfo.enabled ? (apiInfo.storyRoute || 'api') : (derivedMode === 'local' ? 'local' : 'api'),
                helperRoute: apiInfo.enabled ? (apiInfo.helperRoute || 'local') : (derivedMode === 'api' ? 'api' : 'local'),
                remoteTries: apiInfo.remoteTries || 'auto',
            });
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
                Object.assign(voiceDraft, { backend: 'openai-tts', endpoint: tts.endpoint, model: tts.model || 'kokoro', defaultVoice: tts.defaultVoice || 'af_heart' });
            } else if (hitTts) {
                Object.assign(voiceDraft, { backend: 'openai-tts', endpoint: hitTts.endpoint, model: hitTts.model || 'kokoro', defaultVoice: hitTts.voices?.[0] || hitTts.defaultVoice || 'af_heart' });
            } else {
                voiceDraft.backend = apple ? 'mlx' : 'openai-tts';
            }
        }

        const pt = res?.painter || {};
        const hitPaint = pt.detected?.[0];
        if (hitPaint?.models?.length) paintDraft.models = hitPaint.models;
        if (!dirty.painting || reset === 'painting') {
            if (pt.provider === 'none' && (skipped.has('painting') || paintDraft.provider === 'none')) {
                Object.assign(paintDraft, { provider: 'none', preset: 'none', unloadLlm: false });
            } else if (pt.provider === 'sd-webui' || pt.provider === 'openai-images') {
                const ep = pt.endpoint || (pt.provider === 'openai-images' ? 'http://127.0.0.1:8080' : 'http://127.0.0.1:7860');
                Object.assign(paintDraft, {
                    provider: pt.provider, endpoint: ep, preset: resolvePaintPreset(pt.provider, ep),
                    remoteModel: pt.remoteModel || '', unloadLlm: storyDraft.backend === 'koboldcpp' ? Boolean(pt.unloadLlm) : false,
                });
            } else if (hitPaint) {
                Object.assign(paintDraft, {
                    provider: hitPaint.provider, endpoint: hitPaint.endpoint,
                    preset: resolvePaintPreset(hitPaint.provider, hitPaint.endpoint),
                    unloadLlm: computeDefaultUnload(hitPaint.provider, hitPaint.endpoint),
                });
            } else {
                const provider = apple ? 'mflux' : 'sd-webui';
                const endpoint = 'http://127.0.0.1:7860';
                Object.assign(paintDraft, { provider, preset: apple ? 'mflux' : 'forge', endpoint, unloadLlm: computeDefaultUnload(provider, endpoint) });
            }
        }
    }

    function createPoller(ms, tick) {
        let timer = null;
        const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
        const start = () => {
            stop();
            timer = setInterval(async () => {
                if (destroyed) { stop(); return; }
                try { if (await tick() === false) stop(); }
                catch { stop(); }
            }, ms);
        };
        return { start, stop };
    }

    const enginePoller = createPoller(1200, async () => {
        const res = await api.status();
        if (destroyed) return false;
        hydrateFromStatus(res);
        engineLaunch = res?.engineLaunch || null;
        if (res?.current?.connected || !engineLaunch || engineLaunch.state !== 'starting') {
            enginePoller.stop();
            if (res?.current?.connected) stepMsgs.story = { ok: true, text: 'Story AI is running and ready to play!' };
            render();
            return false;
        }
        const slot = rootEl.querySelector?.('[data-engine-banner]');
        if (slot) setHtml(slot, renderEngineLaunchBanner(engineLaunch));
    });

    const downloadPoller = createPoller(700, async () => {
        const res = await api.downloadStatus();
        download = res?.download || null;
        if (!download || download.state !== 'running') {
            downloadPoller.stop();
            if (download?.state === 'done') {
                syncInputs();
                await refreshStatus({ silent: true, skipRender: true });
                stepMsgs.story = { ok: true, text: `Downloaded ${download.filename || download.label} into your models folder.` };
            }
            render();
            return false;
        }
        const slot = rootEl.querySelector?.('[data-download-banner]');
        if (slot) setHtml(slot, renderDownloadBanner(download));
    });

    async function refreshStatus({ silent = false, reset = '', skipRender = false } = {}) {
        if (!silent) { loading = true; loadError = ''; render(); }
        try {
            if (!gateEnabled && typeof api.checkGate === 'function') {
                const gate = await api.checkGate().catch(() => null);
                if (gate?.gate) gateEnabled = true;
            }
            const ping = await api.ping();
            if (destroyed) return;
            applyVersionBadges(ping?.version, ['aboutFooterVer']);
            const nextHandle = String(ping?.user?.handle || '').trim();
            if (bootHandle && nextHandle && nextHandle !== bootHandle) {
                globalThis.location?.replace?.(RECONNECT_URL);
                return;
            }
            if (nextHandle) { bootHandle ||= nextHandle; api.setAccountHandle?.(nextHandle); }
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
            if (engineLaunch?.state === 'starting') enginePoller.start();
            const dl = await api.downloadStatus().catch(() => null);
            download = dl?.download || null;
            if (download?.state === 'running') downloadPoller.start();
        } catch (err) {
            if (err?.code === 'account-changed' || destroyed) return;
            if (err?.status === 403) {
                isAdmin = false;
                globalThis.document?.body?.classList?.toggle?.('dep-help-member', true);
            } else {
                loadError = err?.message || 'Could not reach the Depart host to inspect setup.';
            }
        } finally {
            if (!destroyed) { loading = false; if (!skipRender) render(); }
        }
    }

    function summarizeRescan(stepId) {
        const at = formatCheckedAt();
        const tag = at ? `Scan complete (${at}) \u2014 ` : 'Scan complete \u2014 ';
        if (loadError) return { ok: false, text: loadError };
        if (stepId === 'story') {
            const activeHit = (data?.detected || []).find(d => d.isCurrent && d.ok) || (data?.detected || []).find(d => d.isCurrent);
            if (data?.current?.connected) return { ok: true, text: `${tag}connected to ${activeHit?.label || 'Story AI'}${activeHit?.activeModel ? ` (${activeHit.activeModel})` : ''}.` };
            if (activeHit?.authRequired) return warnNotice(`${tag}KoboldCpp answered on port ${data?.current?.port || 5011}, but needs its password (check Models folder in Advanced settings).`);
            if (data?.localFiles?.kcppBinaryFound && (data?.localFiles?.ggufCount || 0) > 0) {
                const n = data.localFiles.ggufCount;
                return warnNotice(`${tag}KoboldCpp and ${n} story model${n === 1 ? '' : 's'} are installed locally, not running yet.`);
            }
            const other = (data?.detected || []).find(d => d.ok);
            if (other) return { ok: true, text: `${tag}found ${other.label}${other.activeModel ? ` (${other.activeModel})` : ''} running locally. Select it above.` };
            return warnNotice(`${tag}no running local Story AI answered yet.`);
        }
        if (stepId === 'voices') {
            const hit = data?.tts?.detected?.[0];
            if (hit) return { ok: true, text: `${tag}found ${hit.label}${hit.voices?.length ? ` (${hit.voices.length} voices ready!)` : ' \u2014 connected and ready'}.` };
            if (voiceDraft.backend === 'mlx') {
                return data?.optional?.ttsReady
                    ? { ok: true, text: `${tag}Apple Silicon Qwen3-TTS is ready!` }
                    : warnNotice(`${tag}Qwen3-TTS files weren't found in your tts/ folder yet.`);
            }
            return warnNotice(`${tag}no local speech app answered at ${voiceDraft.endpoint || 'http://127.0.0.1:8880'} yet (normal if Kokoro isn't started).`);
        }
        if (stepId === 'painting') {
            const hit = data?.painter?.detected?.[0];
            if (hit) return { ok: true, text: `${tag}found ${hit.label}${hit.models?.length ? ` (${hit.models.length} image model(s) ready!)` : ' \u2014 connected and ready'}.` };
            if (paintDraft.provider === 'mflux') {
                return data?.painter?.mfluxReady
                    ? { ok: true, text: `${tag}Apple Silicon mflux and image models are ready!` }
                    : warnNotice(`${tag}mflux or an image model wasn't found under models/image_models/standard/ yet.`);
            }
            return warnNotice(`${tag}no local image app answered yet (normal if Forge or KoboldCpp --sdmodel isn't started).`);
        }
        if (stepId === 'remote') {
            return data?.gate?.enabled
                ? { ok: true, text: `${tag}Depart Gate is enabled for private phone & tablet access.` }
                : warnNotice(`${tag}local browser mode only (Depart Gate is off).`);
        }
        const storyReady = Boolean(data?.current?.connected || (data?.api?.enabled && data?.api?.model));
        return {
            ok: storyReady, tone: storyReady ? undefined : 'warn',
            text: `${tag}Story AI: ${stepBadge('story').text} \u00b7 Read Aloud: ${stepBadge('voices').text} \u00b7 Scene Painting: ${stepBadge('painting').text}.`,
        };
    }

    function stepBadge(id) {
        if (id === 'story') {
            if (data?.current?.connected || (data?.api?.enabled && data?.api?.model)) return { cls: 'is-ready', text: 'Ready' };
            if (data?.localFiles?.kcppBinaryFound && data?.localFiles?.ggufCount > 0) return { cls: 'is-ready', text: 'Installed' };
            return { cls: 'is-needed', text: 'Required' };
        }
        const opt = { voices: [data?.optional?.ttsReady, 'Ready'], painting: [data?.optional?.painterReady, 'Ready'], remote: [data?.gate?.enabled, 'On'] }[id];
        if (!opt) return { cls: '', text: '' };
        if (opt[0]) return { cls: 'is-ready', text: opt[1] };
        return skipped.has(id) ? { cls: 'is-skip', text: 'Skipped' } : { cls: '', text: 'Optional' };
    }

    function setStep(nextId, { scroll = false } = {}) {
        if (!STEP_IDS.has(nextId)) return;
        voicePreview.stop();
        step = nextId;
        render();
        if (scroll) globalThis.document?.getElementById?.('setup')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }

    function friendlyPaintNotice(opts) {
        const prefix = noticePrefix('Scene Painting', opts);
        if (paintDraft.provider === 'mflux') {
            return warnNotice(`${prefix}mflux or an image model wasn't found yet. Run "uv tool install mflux", add an image model under models/image_models/standard/, and click Rescan \u2014 or click Skip for now to play without pictures.`);
        }
        if (paintDraft.preset === 'koboldcpp-sd' || isSameLoopbackEndpoint(paintDraft.endpoint, storyDraft.host, storyDraft.port, 7860)) {
            return warnNotice(`${prefix}KoboldCpp does not have an image model loaded right now (normal if you only loaded a story model). Start KoboldCpp with --sdmodel, switch to Stable Diffusion WebUI Forge above, or click Skip for now to play without pictures.`);
        }
        if (paintDraft.preset === 'forge') {
            return warnNotice(`${prefix}Stable Diffusion WebUI Forge isn't running yet (normal if you haven't installed it). Follow the 3 steps above to launch Forge with --api and click Check connection \u2014 or click Skip for now to play without pictures.`);
        }
        return warnNotice(`${prefix}No local image app answered at ${paintDraft.endpoint} yet. Start your image app with its local API enabled and click Check connection \u2014 or click Skip for now to play without pictures.`);
    }

    function friendlyVoiceNotice(opts) {
        const prefix = noticePrefix('Read Aloud', opts);
        return warnNotice(voiceDraft.backend === 'mlx'
            ? `${prefix}Qwen3-TTS files weren't found in your local tts/ folder yet. Follow the checklist above and click Rescan \u2014 or click Skip for now to play without voices.`
            : `${prefix}Your local speech app isn't running yet (normal if you haven't started Kokoro). Start it using Step 1 above and click Check connection \u2014 or click Skip for now to play without voices.`);
    }

    function syncInputs() {
        for (const [sel, draft, key, kind, dirtyKey] of INPUT_BINDINGS[step] || []) {
            const el = rootEl.querySelector?.(sel);
            if (!el) continue;
            const val = READ_INPUT[kind](el);
            if (kind.endsWith('!') && !val) continue;
            if (val !== draft[key]) { draft[key] = val; if (dirtyKey) dirty[dirtyKey] = true; }
        }
    }

    function reconcilePainterWithStoryBackend() {
        if (storyDraft.backend !== 'koboldcpp' && (paintDraft.provider === 'sd-webui' || paintDraft.provider === 'openai-images')) {
            paintDraft.unloadLlm = false;
        } else if (!dirty.painting) {
            paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
        }
    }

    function resetApiDraft({ provider, protocol, baseUrl }) {
        Object.assign(apiDraft, {
            provider, protocol, baseUrl, apiKey: '', clearApiKey: false,
            model: '', helperModel: '', modelFilter: '', discoveredModels: [], suggestedPrivateHost: '',
        });
        dirty.api = true;
    }

    function buildApiApplyPayload({ disableLocal = false } = {}) {
        return {
            enabled: true, provider: apiDraft.provider, protocol: apiDraft.protocol, baseUrl: apiDraft.baseUrl,
            apiKey: apiDraft.apiKey, clearApiKey: apiDraft.clearApiKey, model: apiDraft.model, helperModel: apiDraft.helperModel,
            maxContext: apiDraft.maxContext, storyRoute: disableLocal ? 'api' : apiDraft.storyRoute,
            helperRoute: disableLocal ? 'api' : apiDraft.helperRoute, remoteTries: apiDraft.remoteTries, disableLocal,
            ...(disableLocal && storyDraft.playerName ? { playerName: storyDraft.playerName } : {}),
        };
    }

    async function applyApiDraft(opts) {
        try { await api.applyApi(buildApiApplyPayload(opts)); }
        catch (err) {
            if (err?.data?.suggestedHostPort) apiDraft.suggestedPrivateHost = err.data.suggestedHostPort;
            throw err;
        }
        apiDraft.apiKey = '';
        apiDraft.clearApiKey = false;
    }

    function syncSavedApiKeyFlag() {
        const saved = data?.api;
        if (!saved?.enabled || !saved?.hasApiKey) { apiDraft.hasSavedKey = false; return; }
        const savedBase = String(saved.baseUrl || '').trim().replace(/\/+$/, '');
        const draftBase = String(apiDraft.baseUrl || '').trim().replace(/\/+$/, '');
        const savedProto = String(saved.protocol || 'openai-chat').trim().toLowerCase();
        const draftProto = String(apiDraft.protocol || 'openai-chat').trim().toLowerCase();
        apiDraft.hasSavedKey = Boolean(savedBase && savedBase === draftBase && savedProto === draftProto);
    }

    const startDownload = async (payload, errLabel) => {
        syncInputs();
        stepMsgs.story = null;
        try {
            download = (await api.startDownload(payload)).download;
            downloadPoller.start();
        } catch (err) {
            if (err?.code === 'account-changed') return;
            stepMsgs.story = { ok: false, text: err?.message || `Could not start ${errLabel} download.` };
        }
        render();
    };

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
                    if (stepId === 'story') dirty.story = dirty.api = dirty.playerName = dirty.modelsDir = false;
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
        try { needsRender = Boolean(await fn()); }
        catch (err) {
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

    const probeAddonStep = ({ act, stepId, pendingText, fallbackErr, payload, onOk, onMiss }) => runInlineProbe({
        act, stepId, busyLabel: 'Checking\u2026', pendingText, fallbackErr,
        fn: async () => {
            const r = await api.probeAddon(payload);
            const at = formatCheckedAt();
            const stamp = at ? ` (checked ${at})` : '';
            if (r?.ok) { stepMsgs[stepId] = { ok: true, text: `${onOk(r)}${stamp}` }; return true; }
            patchStepMsg(stepId, /API key/i.test(r?.error || '') ? { ok: false, text: `${r.error}${stamp}` } : onMiss(at));
            return false;
        },
    });

    const saveAddonStep = ({ act, payload, chosen, skipKey, nextStep, label, getReady, getNotReadyMsg, keepNone }) =>
        runAction(act, skipKey, `Could not save ${label} settings.`, async () => {
            const r = await api.applyAddon(payload);
            if (chosen === 'none') skipped.add(skipKey); else skipped.delete(skipKey);
            if (skipKey === 'voices' || skipKey === 'painting') dirty[skipKey] = false;
            await refreshStatus({ silent: true, reset: skipKey, skipRender: true });
            if (chosen === 'none') { keepNone(); stepMsgs[skipKey] = null; setStep(nextStep); }
            else if (getReady(r)) { stepMsgs[skipKey] = null; setStep(nextStep); }
            else stepMsgs[skipKey] = getNotReadyMsg(r);
        });

    const skipStep = (key, next) => () => { skipped.add(key); setStep(next); };

    const ACTIONS = {
        rescan: () => {
            if (!data) return refreshStatus();
            const activeStep = step;
            return runInlineProbe({
                act: 'rescan', stepId: activeStep, busyLabel: 'Scanning\u2026',
                pendingText: 'Scanning this computer for local AI, speech, and image apps\u2026',
                fallbackErr: 'Could not rescan local AI apps.',
                fn: async () => {
                    await refreshStatus({ silent: true, skipRender: true });
                    stepMsgs[activeStep] = summarizeRescan(activeStep);
                    return true;
                },
            });
        },
        back: (btn) => setStep(btn.dataset.prev || 'story'),
        'next-story': () => setStep('voices'),
        'skip-voices': skipStep('voices', 'painting'),
        'skip-paint': skipStep('painting', 'remote'),
        'skip-remote': skipStep('remote', 'done'),
        'finish-remote': () => { skipped.delete('remote'); setStep('done'); },
        'start-engine': () => {
            if (typeof api.startEngine !== 'function') return;
            const activeStep = step;
            return runInlineProbe({
                act: 'start-engine', stepId: activeStep, busyLabel: 'Starting\u2026',
                pendingText: 'Starting KoboldCpp and loading your story model (usually 15\u201360s on first launch)\u2026',
                fallbackErr: 'Could not start KoboldCpp.',
                fn: async () => {
                    const r = await api.startEngine();
                    engineLaunch = r?.engineLaunch || null;
                    if (r?.alreadyRunning) {
                        await refreshStatus({ silent: true, skipRender: true });
                        stepMsgs[activeStep] = { ok: true, text: 'Story AI is already running and connected!' };
                        return true;
                    }
                    if (engineLaunch?.state === 'starting') enginePoller.start();
                    stepMsgs[activeStep] = null;
                    return true;
                },
            });
        },
        'probe-api': () => runInlineProbe({
            act: 'probe-api', stepId: 'story', busyLabel: 'Testing\u2026',
            pendingText: `Testing connection to ${apiDraft.baseUrl || apiDraft.provider}\u2026`,
            fallbackErr: 'Remote API test failed.',
            fn: async () => {
                apiDraft.suggestedPrivateHost = '';
                try {
                    const r = await api.probeApi({
                        provider: apiDraft.provider, protocol: apiDraft.protocol, baseUrl: apiDraft.baseUrl,
                        apiKey: apiDraft.apiKey, clearApiKey: apiDraft.clearApiKey, model: apiDraft.model, maxContext: apiDraft.maxContext,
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
        }),
        'probe-story': () => runInlineProbe({
            act: 'probe-story', stepId: 'story', busyLabel: 'Testing\u2026',
            pendingText: `Checking connection to ${storyDraft.host || '127.0.0.1'}:${storyDraft.port || 5011}\u2026`,
            fallbackErr: 'Connection test failed.',
            fn: async () => {
                const r = await api.probeLlm({
                    backend: storyDraft.backend, host: storyDraft.host, port: storyDraft.port,
                    ...(storyDraft.backend === 'koboldcpp' && dirty.modelsDir && storyDraft.modelsDir ? { modelsDir: storyDraft.modelsDir } : {}),
                });
                const at = formatCheckedAt();
                const stamp = at ? ` (checked ${at})` : '';
                patchStepMsg('story', r?.ok
                    ? { ok: true, text: r.activeModel ? `Connected \u2014 ${r.activeModel}${stamp}` : `Connected \u2014 server is reachable.${stamp}` }
                    : { ok: false, text: `${r?.error || 'Could not reach a local AI server on that address.'}${stamp}` });
                return false;
            },
        }),
        'save-story': () => runAction('save-story', 'story', 'Could not save Story AI settings.', async () => {
            apiDraft.suggestedPrivateHost = '';
            if (apiDraft.mode === 'api') {
                await applyApiDraft({ disableLocal: true });
                dirty.story = dirty.api = dirty.playerName = false;
                await refreshStatus({ silent: true, reset: 'story', skipRender: true });
                stepMsgs.story = null;
                setStep('voices');
                return;
            }
            const sendModelsDir = storyDraft.backend === 'koboldcpp' && dirty.modelsDir && storyDraft.modelsDir && storyDraft.modelsDir !== data?.current?.modelsDir;
            await api.applyLlm({
                backend: storyDraft.backend, host: storyDraft.host, port: storyDraft.port,
                model: storyDraft.backend === 'openai-compat' ? storyDraft.model : '',
                ...(sendModelsDir ? { modelsDir: storyDraft.modelsDir } : {}),
                ...(storyDraft.playerName ? { playerName: storyDraft.playerName } : {}),
            });
            if (apiDraft.mode === 'hybrid') {
                await applyApiDraft({ disableLocal: false });
            } else if (data?.api?.enabled) {
                await api.applyApi({ enabled: false, clearApiKey: false });
                apiDraft.apiKey = '';
                apiDraft.clearApiKey = false;
            }
            dirty.story = dirty.api = dirty.playerName = dirty.modelsDir = false;
            await refreshStatus({ silent: true, reset: 'story', skipRender: true });
            reconcilePainterWithStoryBackend();
            // If KoboldCpp and a .gguf model are installed locally but not running yet,
            // start KoboldCpp silently in the background so it warms up during Steps 2-4.
            if (typeof api.startEngine === 'function' && storyDraft.backend === 'koboldcpp' && !data?.current?.connected
                && data?.localFiles?.kcppBinaryFound && (data?.localFiles?.ggufCount || 0) > 0
                && download?.state !== 'running' && engineLaunch?.state !== 'starting') {
                try {
                    const started = await api.startEngine();
                    engineLaunch = started?.engineLaunch || null;
                    if (engineLaunch?.state === 'starting') enginePoller.start();
                } catch { /* non-fatal; user can still start manually or via Desktop icon */ }
            }
            stepMsgs.story = null;
            setStep('voices');
        }),
        'preview-voice': () => {
            if (voicePreview.isPlaying) { voicePreview.stop(); patchStepMsg('voices', null); render(); return; }
            const req = voicePreview.begin();
            const requestedVoice = voiceDraft.defaultVoice;
            return runInlineProbe({
                act: 'preview-voice', stepId: 'voices', busyLabel: 'Loading\u2026',
                pendingText: `Loading voice sample for ${describeVoiceOption(requestedVoice).label}\u2026`,
                fallbackErr: 'Could not play a voice sample yet.',
                fn: async () => {
                    if (typeof api.previewVoice !== 'function') {
                        patchStepMsg('voices', friendlyVoiceNotice({ saved: false, checkedAt: formatCheckedAt() }));
                        return false;
                    }
                    const res = await api.previewVoice({ endpoint: voiceDraft.endpoint, model: voiceDraft.model, voice: requestedVoice }, req.signal);
                    if (destroyed || !req.isCurrent()) return false;
                    if (!res?.ok) {
                        const errJson = await res?.json?.().catch(() => null);
                        const errText = String(errJson?.error || '').trim();
                        patchStepMsg('voices', (res?.status === 400 || res?.status === 403 || res?.status === 429 || /API key|could not preview|valid audio|size limit/i.test(errText))
                            ? { ok: false, text: errText || 'Could not preview that voice.' }
                            : friendlyVoiceNotice({ saved: false, checkedAt: formatCheckedAt() }));
                        return false;
                    }
                    const blob = await res.blob();
                    if (destroyed || !req.isCurrent()) return false;
                    const played = await voicePreview.playBlob(blob, () => !destroyed && req.isCurrent());
                    if (!played.ok) {
                        if (played.blocked) patchStepMsg('voices', warnNotice('Browser blocked audio playback \u2014 click Hear sample again to play.'));
                        return false;
                    }
                    stepMsgs.voices = { ok: true, text: `Playing sample for ${describeVoiceOption(requestedVoice).label}.` };
                    return true;
                },
            });
        },
        'probe-voices': () => probeAddonStep({
            act: 'probe-voices', stepId: 'voices', fallbackErr: 'Speech server check failed.',
            pendingText: `Checking local speech app at ${voiceDraft.endpoint || 'http://127.0.0.1:8880'}\u2026`,
            payload: { kind: 'tts', backend: 'openai-tts', endpoint: voiceDraft.endpoint, model: voiceDraft.model, defaultVoice: voiceDraft.defaultVoice },
            onOk: (r) => {
                if (Array.isArray(r.voices) && r.voices.length) {
                    voiceDraft.voices = r.voices;
                    if (!voiceDraft.defaultVoice) voiceDraft.defaultVoice = r.voices[0];
                }
                return r.voices?.length ? `Connected \u2014 ${r.voices.length} voices ready! Try Hear sample above.` : `Connected to ${r.endpoint}.`;
            },
            onMiss: (checkedAt) => friendlyVoiceNotice({ saved: false, checkedAt }),
        }),
        'save-voices': () => {
            const chosen = voiceDraft.backend;
            const apple = isAppleSilicon(data?.hardware);
            return saveAddonStep({
                act: 'save-voices', chosen, skipKey: 'voices', nextStep: 'painting', label: 'Read Aloud',
                payload: {
                    kind: 'tts', backend: chosen,
                    ...(chosen === 'openai-tts' ? { endpoint: voiceDraft.endpoint, model: voiceDraft.model, defaultVoice: voiceDraft.defaultVoice } : {}),
                    ...(chosen !== 'none' && apple ? { appleModels: Boolean(voiceDraft.appleModels) } : {}),
                },
                getReady: (r) => (r?.probe ? Boolean(r.probe.ok) : (r?.tts?.ready ?? Boolean(data?.optional?.ttsReady))),
                getNotReadyMsg: () => friendlyVoiceNotice({ saved: true }),
                keepNone: () => { voiceDraft.backend = 'none'; },
            });
        },
        'probe-paint': () => probeAddonStep({
            act: 'probe-paint', stepId: 'painting', fallbackErr: 'Image server check failed.',
            pendingText: `Checking local image app at ${paintDraft.endpoint || 'http://127.0.0.1:7860'}\u2026`,
            payload: { kind: 'painter', provider: paintDraft.provider, endpoint: paintDraft.endpoint },
            onOk: (r) => {
                paintDraft.models = r.models || [];
                return r.models?.length ? `Connected \u2014 ${r.models.length} image model(s) ready! Click Save & Enable Painting.` : `Connected to ${r.endpoint}.`;
            },
            onMiss: (checkedAt) => friendlyPaintNotice({ saved: false, checkedAt }),
        }),
        'save-paint': () => {
            const chosen = paintDraft.provider;
            const effectiveUnload = storyDraft.backend === 'koboldcpp' ? paintDraft.unloadLlm : false;
            return saveAddonStep({
                act: 'save-paint', chosen, skipKey: 'painting', nextStep: 'remote', label: 'Scene Painting',
                payload: { kind: 'painter', provider: chosen, ...(chosen === 'sd-webui' || chosen === 'openai-images' ? { endpoint: paintDraft.endpoint, remoteModel: paintDraft.remoteModel, unloadLlm: effectiveUnload } : {}) },
                getReady: (r) => (r?.probe ? Boolean(r.probe.ok) : (r?.painter?.ready ?? Boolean(data?.optional?.painterReady))),
                getNotReadyMsg: () => friendlyPaintNotice({ saved: true }),
                keepNone: () => { paintDraft.provider = 'none'; paintDraft.preset = 'none'; },
            });
        },
    };

    const STEP_PANELS = {
        story: () => renderStoryStep({ data, storyDraft, apiDraft, download, engineLaunch, storyMsg: stepMsgs.story, busyAction }),
        voices: () => renderVoicesStep({ data, voiceDraft, voiceInstallTab, voiceMsg: stepMsgs.voices, busyAction, previewingVoice: voicePreview.isPlaying }),
        painting: () => renderPaintingStep({ data, storyDraft, paintDraft, paintMsg: stepMsgs.painting, busyAction }),
        remote: () => renderRemoteStep({ data, remoteMsg: stepMsgs.remote, busyAction }),
        done: () => renderDoneStep({ data, storyDraft, voiceDraft, dirty, engineLaunch, doneMsg: stepMsgs.done, stepBadge, busyAction }),
    };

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
            setHtml(rootEl, html`<div class="dep-muted">Checking local AI engines, speech models, and image backends\u2026</div>`);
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
        const panel = (STEP_PANELS[step] || STEP_PANELS.done)();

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
        const on = (sel, ev, fn) => rootEl.querySelector(sel)?.addEventListener(ev, fn);
        const onAll = (sel, fn) => rootEl.querySelectorAll(sel).forEach((el) => el.addEventListener('click', () => fn(el)));

        on('#hsStoryAdv', 'toggle', (e) => { storyDraft.advancedOpen = Boolean(e.target.open); });
        on('#hsVoiceAdv', 'toggle', (e) => { voiceDraft.advancedOpen = Boolean(e.target.open); });
        on('#hsPaintAdv', 'toggle', (e) => { paintDraft.advancedOpen = Boolean(e.target.open); });

        onAll('[data-story-mode]', (btn) => {
            syncInputs();
            const prevMode = apiDraft.mode, nextMode = btn.dataset.storyMode;
            if (!nextMode || nextMode === prevMode) return;
            apiDraft.mode = nextMode;
            if (nextMode === 'local') Object.assign(apiDraft, { storyRoute: 'local', helperRoute: 'local', apiKey: '', clearApiKey: false });
            else if (nextMode === 'api') Object.assign(apiDraft, { storyRoute: 'api', helperRoute: 'api' });
            else if (nextMode === 'hybrid') {
                if (prevMode === 'local' || apiDraft.storyRoute !== 'api') apiDraft.storyRoute = 'api';
                if (prevMode === 'api') apiDraft.helperRoute = 'local';
            }
            dirty.api = true;
            stepMsgs.story = null;
            render();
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
        on('#hsApiClearKey', 'change', (e) => {
            apiDraft.clearApiKey = Boolean(e.target.checked);
            if (apiDraft.clearApiKey) {
                apiDraft.apiKey = '';
                const ak = rootEl.querySelector('#hsApiKey');
                if (ak) ak.value = '';
            }
            dirty.api = true;
        });
        on('#hsApiBaseUrl', 'change', () => { syncInputs(); render(); });
        on('#hsApiProtocol', 'change', () => { syncInputs(); render(); });
        on('#hsApiProvider', 'change', (e) => {
            syncInputs();
            const nextProv = e.target.value || 'custom';
            const p = getRemoteProvider(nextProv);
            resetApiDraft({ provider: nextProv, protocol: p.protocol, baseUrl: p.baseUrl || '' });
            stepMsgs.story = null;
            render();
        });
        on('#hsApiModelFilter', 'input', (e) => {
            const caretStart = e.target.selectionStart ?? e.target.value.length;
            const caretEnd = e.target.selectionEnd ?? caretStart;
            syncInputs();
            apiDraft.modelFilter = e.target.value;
            render();
            const nextInp = rootEl.querySelector('#hsApiModelFilter');
            if (nextInp) { nextInp.focus(); nextInp.setSelectionRange?.(caretStart, caretEnd); }
        });
        onAll('[data-pick-private-host]', (btn) => {
            syncInputs();
            const ph = btn.dataset.pickPrivateHost || '';
            if (!ph) return;
            const hasPort = ph.startsWith('[') ? ph.includes(']:') : ph.includes(':');
            resetApiDraft({ provider: 'custom', protocol: 'openai-chat', baseUrl: hasPort ? `http://${ph}/v1` : `https://${ph}/v1` });
            render();
        });
        onAll('[data-pick-api-story]', (btn) => { syncInputs(); apiDraft.model = btn.dataset.pickApiStory || ''; dirty.api = true; render(); });
        onAll('[data-pick-api-helper]', (btn) => { syncInputs(); apiDraft.helperModel = btn.dataset.pickApiHelper || ''; dirty.api = true; render(); });

        on('#hsTtsVoicePick', 'change', (e) => {
            syncInputs();
            voicePreview.stop();
            voiceDraft.defaultVoice = e.target.value;
            dirty.voices = true;
            const inp = rootEl.querySelector('#hsTtsVoice');
            if (inp) inp.value = voiceDraft.defaultVoice;
            stepMsgs.voices = null;
            render();
        });
        on('#hsTtsVoice', 'change', (e) => {
            const v = e.target.value.trim();
            if (!v || v === voiceDraft.defaultVoice) return;
            syncInputs();
            voicePreview.stop();
            voiceDraft.defaultVoice = v;
            dirty.voices = true;
            render();
        });
        on('#hsTtsAppleModels', 'change', (e) => { voiceDraft.appleModels = Boolean(e.target.checked); dirty.voices = true; });
        on('#hsPaintProviderSel', 'change', (e) => {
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
                paintDraft.preset = resolvePaintPreset('sd-webui', paintDraft.endpoint);
            }
            paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
            dirty.painting = true;
            stepMsgs.painting = null;
            render();
        });

        onAll('[data-step-nav]', (btn) => { if (!busyAction || busyAction === 'preview-voice') { syncInputs(); setStep(btn.dataset.stepNav); } });
        onAll('[data-pick-llm]', (btn) => {
            syncInputs();
            const hit = data?.detected?.[Number(btn.dataset.pickLlm)];
            if (!hit) return;
            Object.assign(storyDraft, {
                backend: hit.backend, host: hit.host || '127.0.0.1', port: hit.port,
                preset: resolveLlmPreset(data?.presets, hit.backend, hit.port, storyDraft.preset),
                ...(hit.backend === 'openai-compat' && hit.activeModel ? { model: hit.activeModel } : {}),
            });
            dirty.story = true;
            reconcilePainterWithStoryBackend();
            stepMsgs.story = { ok: true, text: hit.activeModel ? `Selected ${hit.label} (${hit.activeModel}). Click Save & Continue.` : `Selected ${hit.label}.` };
            render();
        });
        onAll('[data-preset-llm]', (btn) => {
            syncInputs();
            const p = (data?.presets || LOCAL_LLM_PRESETS).find(x => x.id === btn.dataset.presetLlm);
            if (!p || storyDraft.preset === p.id) return;
            Object.assign(storyDraft, { preset: p.id, backend: p.backend, host: p.host || '127.0.0.1', port: p.port });
            dirty.story = true;
            reconcilePainterWithStoryBackend();
            stepMsgs.story = null;
            render();
        });
        onAll('[data-pick-tts]', (btn) => {
            syncInputs();
            const hit = data?.tts?.detected?.[Number(btn.dataset.pickTts)];
            if (!hit) return;
            Object.assign(voiceDraft, {
                backend: 'openai-tts', endpoint: hit.endpoint, model: hit.model || 'kokoro',
                voices: hit.voices || [], defaultVoice: hit.voices?.[0] || hit.defaultVoice || 'af_heart',
            });
            dirty.voices = true;
            stepMsgs.voices = { ok: true, text: `Selected ${hit.label}. Click Save & Enable Read Aloud.` };
            render();
        });
        onAll('[data-tts-backend]', (btn) => {
            syncInputs();
            voicePreview.stop();
            voiceDraft.backend = btn.dataset.ttsBackend;
            dirty.voices = true;
            stepMsgs.voices = null;
            render();
        });
        onAll('[data-voice-tab]', (btn) => { syncInputs(); voiceInstallTab = btn.dataset.voiceTab; render(); });
        onAll('[data-pick-paint]', (btn) => {
            syncInputs();
            const hit = data?.painter?.detected?.[Number(btn.dataset.pickPaint)];
            if (!hit) return;
            Object.assign(paintDraft, {
                provider: hit.provider, endpoint: hit.endpoint, preset: resolvePaintPreset(hit.provider, hit.endpoint),
                unloadLlm: computeDefaultUnload(hit.provider, hit.endpoint), models: hit.models || [],
            });
            dirty.painting = true;
            stepMsgs.painting = { ok: true, text: `Selected ${hit.label}. Click Save & Enable Painting.` };
            render();
        });
        onAll('[data-paint-preset]', (btn) => {
            syncInputs();
            const preset = btn.dataset.paintPreset;
            paintDraft.preset = preset;
            if (preset === 'mflux' || preset === 'none') {
                paintDraft.provider = preset;
            } else if (preset === 'koboldcpp-sd') {
                paintDraft.provider = 'sd-webui';
                const kPort = storyDraft.backend === 'koboldcpp' ? (storyDraft.port || 5011) : 5011;
                paintDraft.endpoint = `http://${formatHostForUrl(storyDraft.host || '127.0.0.1')}:${kPort}`;
            } else {
                paintDraft.provider = preset === 'openai-images' ? 'openai-images' : 'sd-webui';
                paintDraft.endpoint = preset === 'openai-images' ? 'http://127.0.0.1:8080' : 'http://127.0.0.1:7860';
            }
            paintDraft.unloadLlm = computeDefaultUnload(paintDraft.provider, paintDraft.endpoint);
            dirty.painting = true;
            stepMsgs.painting = null;
            render();
        });
        on('[data-dl-kcpp]', 'click', () => startDownload({ target: 'koboldcpp' }, 'KoboldCpp'));
        onAll('[data-dl-model]', (btn) => startDownload({ target: 'model', modelId: btn.dataset.dlModel }, 'model'));

        // Keep per-button querySelectorAll('[data-act]') listeners (makeFakeRoot compatibility).
        rootEl.querySelectorAll('[data-act]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const act = btn.dataset.act;
                if (busyAction && !(act === 'preview-voice' && voicePreview.isPlaying)) return;
                syncInputs();
                await ACTIONS[act]?.(btn);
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
            voicePreview.stop();
            downloadPoller.stop();
            enginePoller.stop();
            stopAccountWatch();
            globalThis.document?.removeEventListener?.('visibilitychange', checkForeground);
            globalThis.window?.removeEventListener?.('pageshow', onPageShow);
        },
    };
}

function bootHelpPage() {
    syncDocsTheme();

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
