/**
 * Guided In-Browser First-Run & Local AI Setup Wizard.
 *
 * Scans standard loopback ports (KoboldCpp, Ollama, LM Studio, llama-server),
 * lets non-technical players test and connect to any local LLM with one click,
 * suggests SFW story models matched to the host's memory, keeps optional add-ons
 * (Read Aloud, Scene Painting, phone/tablet access) collapsed and non-blocking,
 * writes `config.local.json` atomically, and hot-reloads the local engine with zero restart.
 */
import { LOCAL_LLM_PRESETS, resolveLlmPreset, recommendModelsForMemory } from '../../shared/lib/recommended-models.js';
import { html, setHtml } from './html.js';

function platformLabel(hw) {
    if (hw?.platform === 'darwin') return hw.arch === 'arm64' ? 'macOS · Apple Silicon' : 'macOS';
    if (hw?.platform === 'win32') return 'Windows';
    if (hw?.platform === 'linux') return 'Linux';
    return '';
}

function addonNames(list) {
    return (Array.isArray(list) ? list : [])
        .map(a => (typeof a === 'string' ? a : (a?.label || a?.name || a?.id || '')))
        .filter(Boolean)
        .slice(0, 3)
        .join(', ');
}

const PRESET_HINTS = {
    koboldcpp: 'Recommended for Windows, macOS, and Linux: hot model switching and crash-proof Try Guard. Start KoboldCpp on port 5011, or put KoboldCpp and a .gguf model in your models folder.',
    ollama: 'Beta (OpenAI-compatible). Install Ollama, run a model (e.g. "ollama pull llama3.1:8b"), and keep Ollama running on port 11434.',
    lmstudio: 'Beta (OpenAI-compatible). Open LM Studio, load a model, and start the Local Server on port 1234.',
    'llama-server': 'Beta (OpenAI-compatible). Start llama.cpp\'s llama-server locally on port 8080 (with --slots enabled for best performance).',
};

export function openSetupWizard({ api, store, openModal, toast, onApplied }) {
    if (store?.state?.account?.isAdmin === false) return;
    const isTry = !!store.state.session.tryId;
    let bodyRef = null;
    let closed = false;
    let scanning = true;
    let probing = false;
    let saving = false;
    let status = null;
    let probeMsg = null; // { ok: boolean, text: string }
    let discoveredModels = [];
    let advancedOpen = false;
    let addonsOpen = false;

    const draft = {
        preset: store.state.models.backend === 'openai-compat' ? 'ollama' : 'koboldcpp',
        backend: store.state.models.backend === 'openai-compat' ? 'openai-compat' : 'koboldcpp',
        host: '127.0.0.1',
        port: store.state.models.backend === 'openai-compat' ? 11434 : 5011,
        model: '',
        modelsDir: '',
        playerName: store.activeSettings().userName || store.state.defaultPlayerName || 'Traveler',
    };

    function syncFormToDraft() {
        if (!bodyRef) return;
        const q = (sel) => bodyRef.querySelector(sel);
        const hostEl = q('#setupHost');
        const portEl = q('#setupPort');
        const modelEl = q('#setupModel');
        const modelsDirEl = q('#setupModelsDir');
        const playerEl = q('#setupPlayerName');
        if (hostEl) draft.host = hostEl.value.trim() || '127.0.0.1';
        if (portEl) draft.port = Number(portEl.value) || draft.port;
        if (modelEl) draft.model = modelEl.value.trim();
        if (modelsDirEl) draft.modelsDir = modelsDirEl.value.trim();
        if (playerEl) draft.playerName = playerEl.value.trim();
    }

    async function scan({ autoSelect = false } = {}) {
        scanning = true;
        render();
        try {
            const res = await api.getSetupStatus();
            if (closed || !bodyRef) return;
            status = res;
            const cur = res?.current;
            const presets = res?.presets || [];
            if (cur) {
                draft.backend = cur.backend === 'none' ? 'koboldcpp' : (cur.backend || 'koboldcpp');
                draft.host = cur.host || '127.0.0.1';
                draft.port = cur.port || 5011;
                draft.model = cur.model || '';
                draft.modelsDir = cur.modelsDir || '';
                draft.playerName = cur.playerName || draft.playerName;
                draft.preset = resolveLlmPreset(presets, draft.backend, draft.port, draft.preset);
            }
            const detected = Array.isArray(res?.detected) ? res.detected : [];
            const currentMatch = detected.find(d => d.isCurrent);
            if (currentMatch) {
                discoveredModels = currentMatch.models || [];
            } else if (autoSelect && !cur?.connected && detected.length) {
                // First-run convenience: prefer the first ready local backend, else first reachable one.
                const first = detected.find(d => d.ok) || detected[0];
                draft.backend = first.backend;
                draft.host = first.host || '127.0.0.1';
                draft.port = first.port;
                draft.preset = resolveLlmPreset(presets, first.backend, first.port, draft.preset);
                discoveredModels = first.models || [];
                if (first.backend === 'openai-compat' && first.activeModel) draft.model = first.activeModel;
            }
            // Progressive disclosure: only expand host/port/models folder when the user likely needs them.
            if (!detected.length || detected.some(d => d.authRequired && d.isCurrent)) advancedOpen = true;
        } catch (err) {
            if (!closed) toast?.(err?.message || 'Could not scan local AI servers', 'error');
        } finally {
            scanning = false;
            if (!closed && bodyRef) render();
        }
    }

    async function runProbe() {
        syncFormToDraft();
        probing = true;
        probeMsg = null;
        render();
        try {
            const res = await api.probeSetup({
                backend: draft.backend,
                host: draft.host,
                port: draft.port,
                ...(draft.backend === 'koboldcpp' && draft.modelsDir ? { modelsDir: draft.modelsDir } : {}),
            });
            if (closed || !bodyRef) return;
            if (res?.ok) {
                discoveredModels = Array.isArray(res.models) ? res.models : [];
                if (draft.backend === 'openai-compat' && !draft.model && res.activeModel) {
                    draft.model = res.activeModel;
                }
                const label = res.activeModel
                    ? `Connected — ${res.activeModel}${discoveredModels.length > 1 ? ` (+${discoveredModels.length - 1} more)` : ''}`
                    : 'Connected — server reachable (load a model to start playing)';
                probeMsg = { ok: true, text: label };
            } else {
                probeMsg = { ok: false, text: res?.error || 'Could not reach a local AI server on that address.' };
            }
        } catch (err) {
            probeMsg = { ok: false, text: err?.message || 'Connection test failed.' };
        } finally {
            probing = false;
            if (!closed && bodyRef) render();
        }
    }

    function render() {
        if (closed || !bodyRef) return;
        const presets = status?.presets || LOCAL_LLM_PRESETS;
        const detected = Array.isArray(status?.detected) ? status.detected : [];
        const localFiles = status?.localFiles || {};
        const optional = status?.optional || {};
        const hardware = status?.hardware || null;
        const isOpenAi = draft.backend === 'openai-compat';
        const hint = PRESET_HINTS[draft.preset] || PRESET_HINTS.koboldcpp;
        const modelChoices = [...new Set([draft.model, ...discoveredModels].filter(Boolean))];
        const rec = hardware
            ? recommendModelsForMemory(hardware.totalMemoryGB, { backend: draft.preset, platform: hardware.platform, arch: hardware.arch })
            : null;
        const recModels = Array.isArray(rec?.models) ? rec.models.filter(m => m.supportsBackend !== false) : [];
        const fitting = recModels.filter(m => m.fits);
        const shownModels = (fitting.length ? fitting : recModels.slice(-1)).slice(0, 3);
        const hwLine = [
            hardware?.totalMemoryGB ? `${hardware.totalMemoryGB} GB memory` : '',
            platformLabel(hardware),
            rec?.tierLabel || '',
        ].filter(Boolean).join(' · ');
        const addonRows = [
            {
                name: 'Read Aloud & Voice Studio',
                ready: !!optional.ttsReady,
                state: optional.ttsReady ? 'Ready' : 'Not set up',
                tip: addonNames(rec?.addons?.tts?.filter?.(a => a.recommended)),
                href: '/help#voices',
            },
            {
                name: 'Scene Painting',
                ready: !!optional.painterReady,
                state: optional.painterReady ? 'Ready' : 'Not set up',
                tip: addonNames(rec?.addons?.painting?.filter?.(a => a.recommended)),
                href: '/help#painting',
            },
            {
                name: 'Phone & tablet access',
                ready: !!api.gateEnabled,
                state: api.gateEnabled ? 'On' : 'Off',
                tip: 'Only needed to play from other devices (Tailscale + sign-in).',
                href: '/help#remote',
            },
        ];

        setHtml(bodyRef, html`
            ${isTry && html`<div class="dep-card dep-card-compact" style="border-color: var(--dep-try-edge);">
                <div class="dep-muted">Finish or discard your active Try before changing local AI setup.</div>
            </div>`}

            <div class="dep-card dep-card-compact">
                <strong>Playing on this computer? You're almost there.</strong>
                <div class="dep-muted dep-text-xs">No Tailscale, passkeys, or extra services needed — use a private local AI engine, a remote API (OpenRouter, Anthropic, OpenAI, Gemini, or a private LAN server), or both in Hybrid mode.</div>
                <div class="dep-row-wrap dep-mt-sm">
                    <a class="dep-btn dep-btn-sm dep-btn-primary" href="/help#setup">Open Guided Setup &amp; Help Page</a>
                    <a class="dep-btn dep-btn-sm" href="/help?step=story&amp;mode=api#setup">${status?.api?.enabled ? 'Configure Remote API' : 'Use Remote API / Hybrid'}</a>
                    <a class="dep-inline-link dep-text-xs" href="/help#quickstart" target="_blank" rel="noopener">Quick start guide</a>
                </div>
            </div>

            ${status?.api?.enabled && html`<div class="dep-card dep-card-compact">
                <div class="dep-card-row">
                    <strong>Remote API active</strong>
                    <a class="dep-chip" href="/help?step=story&amp;mode=api#setup">Edit API</a>
                </div>
                <div class="dep-muted dep-text-xs">${status.current?.backend === 'none' ? 'API-only mode (no local LLM required)' : 'Hybrid mode (Local + Remote API)'} · ${status.api.provider} · ${status.api.model || 'model unset'}</div>
            </div>`}

            <div class="dep-card dep-card-compact">
                <div class="dep-card-row">
                    <strong>1 · Local AI engine</strong>
                    <button id="btnSetupRescan" type="button" class="dep-chip" ${scanning ? 'disabled' : ''}>${scanning ? 'Scanning…' : 'Rescan'}</button>
                </div>
                ${scanning
                    ? html`<div class="dep-muted dep-text-xs">Looking for KoboldCpp, Ollama, LM Studio, and llama-server on this computer…</div>`
                    : (detected.length
                        ? detected.map((d, i) => {
                            const selected = d.backend === draft.backend && Number(d.port) === Number(draft.port) && d.host === draft.host;
                            const detail = d.authRequired
                                ? 'Password required — set Models folder in Advanced connection'
                                : (d.activeModel
                                    ? `${d.activeModel}${d.models?.length > 1 ? ` (+${d.models.length - 1})` : ''}`
                                    : 'Running (no model loaded yet)');
                            return html`<div class="dep-card dep-card-compact dep-mt-sm ${selected ? 'dep-card-active' : ''}">
                                <div class="dep-card-row">
                                    <div class="dep-minw-0">
                                        <strong>${d.label}</strong>
                                        <span class="dep-muted dep-mono dep-text-2xs"> ${d.host}:${d.port}</span>
                                        <div class="dep-muted dep-text-2xs">${detail}</div>
                                    </div>
                                    <button type="button" class="dep-chip ${selected ? 'is-active' : 'dep-chip-accent'}" data-setup-pick="${i}">${selected ? 'Selected' : 'Use this'}</button>
                                </div>
                            </div>`;
                        })
                        : html`<div class="dep-muted dep-text-xs">No local AI engine is running yet. Pick one below, start it, then tap <strong>Test connection</strong>.</div>`)}
                <div class="dep-row-wrap dep-mt-sm">
                    ${presets.map(p => html`<button type="button" class="dep-chip ${draft.preset === p.id ? 'is-active' : ''}" data-setup-preset="${p.id}">${p.label}${p.recommended ? ' *' : ''}</button>`)}
                </div>
                <div class="dep-muted dep-text-2xs">${hint}</div>
                <details id="setupAdvanced" class="dep-studio-box dep-mt-sm" ${advancedOpen ? 'open' : ''}>
                    <summary>Advanced connection</summary>
                    <div class="dep-studio-inner">
                        <div class="dep-row" style="gap:8px;">
                            <div class="dep-field" style="flex:1 1 60%;">
                                <label for="setupHost">Local host (loopback only)</label>
                                <input id="setupHost" class="dep-input dep-mono" value="${draft.host}" placeholder="127.0.0.1" />
                            </div>
                            <div class="dep-field" style="flex:1 1 40%;">
                                <label for="setupPort">Port</label>
                                <input id="setupPort" class="dep-input dep-mono" type="number" min="1" max="65535" value="${String(draft.port)}" />
                            </div>
                        </div>
                        ${isOpenAi ? html`
                            <div class="dep-field">
                                <label for="setupModel">Model name (leave blank to auto-detect)</label>
                                ${modelChoices.length > 0 ? html`
                                    <select id="setupModelPick" class="dep-select">
                                        <option value="">Auto-detect active model</option>
                                        ${modelChoices.map(m => html`<option value="${m}" ${m === draft.model ? 'selected' : ''}>${m}</option>`)}
                                    </select>` : ''}
                                <input id="setupModel" class="dep-input dep-mono" value="${draft.model}" placeholder="e.g. qwen3:8b (or leave blank)" />
                            </div>` : html`
                            <div class="dep-field">
                                <label for="setupModelsDir">Models folder (.gguf files)</label>
                                <input id="setupModelsDir" class="dep-input dep-mono" value="${draft.modelsDir}" placeholder="./models" />
                                <small>KoboldCpp binary: ${localFiles.kcppBinaryFound ? 'found' : 'not found yet'} · Local .gguf models: ${localFiles.ggufCount || 0}</small>
                            </div>`}
                    </div>
                </details>
                <div class="dep-field">
                    <label for="setupPlayerName">Default player name</label>
                    <input id="setupPlayerName" class="dep-input" value="${draft.playerName}" placeholder="Traveler" />
                </div>
                <div class="dep-card-row" style="margin-top:4px;">
                    <button id="btnSetupProbe" type="button" class="dep-btn dep-btn-sm" ${probing ? 'disabled' : ''}>${probing ? 'Testing…' : 'Test connection'}</button>
                    <span id="setupProbeStatus" class="dep-text-xs ${probeMsg ? '' : 'dep-muted'}" style="${probeMsg ? (probeMsg.ok ? 'color:var(--dep-accent);' : 'color:var(--dep-danger);') : ''}">${probeMsg ? probeMsg.text : ''}</span>
                </div>
            </div>

            ${shownModels.length > 0 && html`<div class="dep-card dep-card-compact">
                <div class="dep-card-row">
                    <strong>2 · Story model for your hardware</strong>
                    <a class="dep-inline-link dep-text-2xs" href="/help#models" target="_blank" rel="noopener">Model guide</a>
                </div>
                ${hwLine && html`<div class="dep-muted dep-text-2xs">${hwLine}</div>`}
                ${shownModels.map((m, idx) => html`<div class="dep-card dep-card-compact dep-mt-sm ${idx === 0 ? 'dep-card-active' : ''}">
                    <div class="dep-card-row">
                        <div class="dep-minw-0">
                            <strong>${m.label}</strong>
                            <span class="dep-muted dep-text-2xs"> ${[m.quant, m.sizeGB ? `~${m.sizeGB} GB` : ''].filter(Boolean).join(' · ')}</span>
                            ${m.summary && html`<div class="dep-muted dep-text-2xs">${m.summary}</div>`}
                            ${draft.preset === 'ollama' && m.ollamaTag && html`<div class="dep-muted dep-mono dep-text-2xs">ollama pull ${m.ollamaTag}</div>`}
                        </div>
                        ${m.badge && html`<span class="dep-chip dep-chip-xs ${idx === 0 ? 'dep-chip-accent' : ''}">${m.badge}</span>`}
                    </div>
                </div>`)}
                ${!fitting.length && html`<div class="dep-muted dep-text-2xs">This computer has less memory than our tested picks; the lightest option above is your best start.</div>`}
            </div>`}

            <details id="setupAddons" class="dep-studio-box" ${addonsOpen ? 'open' : ''}>
                <summary>Optional add-ons (not needed to play)</summary>
                <div class="dep-studio-inner">
                    ${addonRows.map(a => html`<div class="dep-card-row">
                        <div class="dep-minw-0">
                            <strong class="dep-text-xs">${a.name}</strong>
                            <span class="dep-chip dep-chip-xs ${a.ready ? 'dep-chip-accent' : ''}">${a.state}</span>
                            ${a.tip && html`<div class="dep-muted dep-text-2xs">${a.tip}</div>`}
                        </div>
                        <a class="dep-inline-link dep-text-2xs" href="${a.href}" target="_blank" rel="noopener">Guide</a>
                    </div>`)}
                </div>
            </details>`);

        bodyRef.querySelector('#setupAdvanced')?.addEventListener('toggle', (e) => { advancedOpen = e.target.open; });
        bodyRef.querySelector('#setupAddons')?.addEventListener('toggle', (e) => { addonsOpen = e.target.open; });

        bodyRef.querySelector('#btnSetupRescan')?.addEventListener('click', () => {
            syncFormToDraft();
            void scan({ autoSelect: false });
        });
        bodyRef.querySelectorAll('[data-setup-pick]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncFormToDraft();
                const picked = detected[Number(btn.dataset.setupPick)];
                if (!picked) return;
                draft.backend = picked.backend;
                draft.host = picked.host || '127.0.0.1';
                draft.port = picked.port;
                draft.preset = resolveLlmPreset(presets, picked.backend, picked.port, draft.preset);
                discoveredModels = picked.models || [];
                draft.model = picked.backend === 'openai-compat' ? (picked.activeModel || '') : '';
                if (picked.authRequired) advancedOpen = true;
                probeMsg = picked.authRequired
                    ? { ok: false, text: picked.error || 'Password-protected KoboldCpp — set Models folder below.' }
                    : { ok: true, text: picked.activeModel ? `Ready — ${picked.activeModel}` : 'Server detected' };
                render();
            });
        });
        bodyRef.querySelectorAll('[data-setup-preset]').forEach(btn => {
            btn.addEventListener('click', () => {
                syncFormToDraft();
                const preset = presets.find(p => p.id === btn.dataset.setupPreset);
                if (!preset || draft.preset === preset.id) return;
                draft.preset = preset.id;
                draft.backend = preset.backend;
                draft.host = preset.host || '127.0.0.1';
                draft.port = preset.port;
                const liveMatch = detected.find(d => d.backend === preset.backend && Number(d.port) === Number(preset.port));
                discoveredModels = liveMatch?.models || [];
                draft.model = preset.backend === 'openai-compat' ? (liveMatch?.activeModel || '') : '';
                probeMsg = null;
                render();
            });
        });
        bodyRef.querySelector('#setupModelPick')?.addEventListener('change', (e) => {
            draft.model = e.target.value;
            const inp = bodyRef.querySelector('#setupModel');
            if (inp) inp.value = draft.model;
        });
        bodyRef.querySelector('#btnSetupProbe')?.addEventListener('click', () => { void runProbe(); });
    }

    openModal({
        title: 'Local AI Setup',
        bodyHtml: '<div class="dep-muted">Scanning local AI servers…</div>',
        buttons: [
            { label: 'Cancel', onClick: close => close() },
            {
                label: 'Save & Connect',
                primary: true,
                onClick: async (close) => {
                    if (saving || isTry) {
                        if (isTry) toast?.('Finish or discard your active Try first', 'info');
                        return;
                    }
                    syncFormToDraft();
                    saving = true;
                    try {
                        const res = await api.applySetup({
                            backend: draft.backend,
                            host: draft.host,
                            port: draft.port,
                            model: draft.backend === 'openai-compat' ? draft.model : '',
                            ...(draft.backend === 'koboldcpp' && draft.modelsDir ? { modelsDir: draft.modelsDir } : {}),
                            ...(draft.playerName ? { playerName: draft.playerName } : {}),
                        });
                        if (res?.current?.playerName) store.setDefaultPlayerName?.(res.current.playerName);
                        await onApplied?.(res);
                        const activeLabel = res?.probe?.ok
                            ? (res.probe.activeModel ? `Connected to ${res.probe.activeModel}` : `Connected on :${draft.port}`)
                            : `Saved local AI config (${draft.host}:${draft.port})`;
                        toast?.(activeLabel, res?.probe?.ok ? 'ok' : 'info');
                        close();
                    } catch (err) {
                        if (err?.code === 'account-changed' || err?.name === 'AbortError' || closed) return;
                        const msg = err?.message || 'Could not apply local AI setup';
                        probeMsg = { ok: false, text: msg };
                        toast?.(msg, 'error');
                        if (!closed && bodyRef) {
                            if (err?.status === 409) {
                                const savedMsg = probeMsg;
                                await scan({ autoSelect: false }).catch(() => {});
                                if (!closed && bodyRef) {
                                    probeMsg = savedMsg;
                                    render();
                                }
                            } else {
                                render();
                            }
                        }
                    } finally {
                        saving = false;
                    }
                },
            },
        ],
        onMount: (body) => {
            closed = false;
            bodyRef = body;
            void scan({ autoSelect: true });
        },
        onClose: () => {
            closed = true;
            bodyRef = null;
        },
    });
}
