/**
 * Pure view helpers and step HTML templates for the unified Guided Setup Walkthrough (`/help#setup`).
 * Keeps rendering cleanly separated from state/network logic in `web/js/help.js`.
 */
import { LOCAL_LLM_PRESETS, recommendModelsForMemory } from '../../shared/lib/recommended-models.js';
import { parseLoopbackUrl } from '../../shared/lib/loopback.js';
import { html } from './html.js';

const VOICE_PREVIEW_QUOTE = 'The brass lantern swings gently in the evening mist as a new story begins.';

const VOICE_CATALOG = Object.freeze({
    af_heart: { label: 'Heart — Warm, expressive American female (Recommended)', tone: 'Warm, natural storytelling voice with gentle emotional range.' },
    af_bella: { label: 'Bella — Soft, gentle American female', tone: 'Calm, intimate voice suited for atmospheric or quiet scenes.' },
    af_sky: { label: 'Sky — Bright, lively American female', tone: 'Crisp, upbeat pacing that keeps dialogue feeling energetic.' },
    af_nova: { label: 'Nova — Clear, balanced American female', tone: 'Clean, neutral delivery with steady clarity.' },
    am_adam: { label: 'Adam — Deep, grounded American male', tone: 'Rich, steady narrator voice great for fantasy, noir, and drama.' },
    am_michael: { label: 'Michael — Calm, steady American male', tone: 'Relaxed, conversational narrator tone.' },
    am_onyx: { label: 'Onyx — Rich, resonant bass male', tone: 'Low, dramatic voice suited for darker or epic stories.' },
    bf_emma: { label: 'Emma — Crisp, storybook British female', tone: 'Classic British narration with clear articulation.' },
    bm_george: { label: 'George — Classic, warm British male', tone: 'Fireside British storyteller tone.' },
    alloy: { label: 'Alloy — Neutral, balanced narrator', tone: 'Even, versatile narrator voice.' },
    nova: { label: 'Nova — Warm, lively female', tone: 'Friendly, expressive female narrator.' },
    shimmer: { label: 'Shimmer — Soft, gentle female', tone: 'Light, calm narrator delivery.' },
    echo: { label: 'Echo — Smooth, calm male', tone: 'Measured, easygoing male narrator.' },
    fable: { label: 'Fable — Expressive British storyteller', tone: 'Theatrical British voice well suited for interactive fiction.' },
    onyx: { label: 'Onyx — Deep, authoritative male', tone: 'Low, cinematic male narrator.' },
});

const KOKORO_PREFIX_DESC = Object.freeze({
    af: 'American female', am: 'American male', bf: 'British female', bm: 'British male',
    ef: 'Spanish female', em: 'Spanish male', ff: 'French female', hf: 'Hindi female',
    hm: 'Hindi male', if: 'Italian female', im: 'Italian male', jf: 'Japanese female',
    jm: 'Japanese male', pf: 'Portuguese female', pm: 'Portuguese male', zf: 'Mandarin female', zm: 'Mandarin male',
});

export function describeVoiceOption(id) {
    const clean = String(id || '').trim();
    if (!clean) return { label: 'Default voice', tone: '' };
    if (VOICE_CATALOG[clean]) return VOICE_CATALOG[clean];
    const m = /^([a-z]{2})_([a-z0-9-]+)$/i.exec(clean);
    if (m) {
        const group = KOKORO_PREFIX_DESC[m[1].toLowerCase()];
        const name = m[2].charAt(0).toUpperCase() + m[2].slice(1);
        if (group) return { label: `${name} — ${group} (${clean})`, tone: `${group} narrator voice.` };
    }
    return { label: clean, tone: 'Custom server voice.' };
}

export function isAppleSilicon(hw) {
    return hw?.platform === 'darwin' && hw?.arch !== 'x64';
}

function platformSummary(hw) {
    if (!hw) return '';
    const os = hw.platform === 'darwin'
        ? (hw.arch === 'arm64' ? 'macOS · Apple Silicon' : 'macOS (Intel)')
        : (hw.platform === 'win32' ? 'Windows' : (hw.platform === 'linux' ? 'Linux' : hw.platform || ''));
    return [os, hw.totalMemoryGB ? `${hw.totalMemoryGB} GB RAM` : ''].filter(Boolean).join(' · ');
}

function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 MB';
    if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`;
    return `${(n / 1048576).toFixed(1)} MB`;
}

function msgClass(msg) {
    if (!msg) return '';
    if (msg.pending) return 'is-pending';
    if (msg.tone === 'warn') return 'is-warn';
    return msg.ok ? 'is-ok' : 'is-err';
}

export function renderSetupMsg(msg) {
    if (!msg) return '';
    if (msg.pending) {
        return html`<div class="dep-setup-msg is-pending"><span class="dep-update-spinner" aria-hidden="true"></span><span>${msg.text}</span></div>`;
    }
    return html`<div class="dep-setup-msg ${msgClass(msg)}"><span>${msg.text}</span></div>`;
}

export function renderDownloadBanner(download) {
    if (!download || download.state === 'idle') return '';
    if (download.state === 'running') {
        const sizeLine = download.total > 0
            ? `${formatSize(download.received)} / ${formatSize(download.total)} (${download.pct}%)`
            : formatSize(download.received);
        return html`<div class="dep-setup-dl">
            <div class="dep-card-row">
                <strong>Downloading ${download.label}…</strong>
                <span class="dep-mono dep-text-xs">${sizeLine}</span>
            </div>
            <div class="dep-setup-bar" role="progressbar" aria-valuenow="${String(download.pct)}" aria-valuemin="0" aria-valuemax="100">
                <span style="width:${String(Math.max(4, download.pct))}%"></span>
            </div>
            <div class="dep-muted dep-text-2xs">Resumable HTTPS download verified with magic bytes &amp; SHA-256. You can continue editing other settings while this runs.</div>
        </div>`;
    }
    if (download.state === 'error') {
        return html`<div class="dep-setup-msg is-err">Download error (${download.label}): ${download.error}</div>`;
    }
    return '';
}

export function renderEngineLaunchBanner(engineLaunch) {
    if (!engineLaunch || engineLaunch.state === 'idle' || engineLaunch.state === 'ready') return '';
    if (engineLaunch.state === 'starting') {
        const pct = Math.max(8, Math.min(99, Number(engineLaunch.pct) || 12));
        return html`<div class="dep-setup-dl">
            <div class="dep-card-row">
                <strong>Starting Story AI${engineLaunch.model ? ` (${engineLaunch.model})` : ''}…</strong>
                <span class="dep-mono dep-text-xs">${String(pct)}%</span>
            </div>
            <div class="dep-setup-bar" role="progressbar" aria-valuenow="${String(pct)}" aria-valuemin="0" aria-valuemax="100">
                <span style="width:${String(pct)}%"></span>
            </div>
            <div class="dep-muted dep-text-2xs">${engineLaunch.stage || 'Loading your story model into GPU/RAM (usually 15–60s on first launch).'} You can keep stepping through setup while this loads.</div>
        </div>`;
    }
    if (engineLaunch.state === 'error') {
        return html`<div class="dep-setup-msg is-err">Could not start Story AI: ${engineLaunch.error}</div>`;
    }
    return '';
}

export function renderStoryStep({ data, storyDraft, download, engineLaunch, storyMsg, busyAction }) {
    const hw = data?.hardware || null;
    const presets = data?.presets || LOCAL_LLM_PRESETS;
    const detected = Array.isArray(data?.detected) ? data.detected : [];
    const localFiles = data?.localFiles || {};
    const rec = hw
        ? recommendModelsForMemory(hw.totalMemoryGB, { backend: storyDraft.preset, platform: hw.platform, arch: hw.arch })
        : recommendModelsForMemory(null, { backend: storyDraft.preset });
    const picks = rec.models.filter(m => m.supportsBackend !== false);
    const fitting = picks.filter(m => m.fits);
    const shownModels = (fitting.length ? fitting : picks.slice(-2)).slice(0, 3);
    const isOpenAi = storyDraft.backend === 'openai-compat';
    const dlBusy = download?.state === 'running';
    const engineStarting = engineLaunch?.state === 'starting';
    const canLaunchLocal = !isOpenAi && !data?.current?.connected && localFiles.kcppBinaryFound && (localFiles.ggufCount || 0) > 0;
    const navBusy = Boolean(busyAction);
    const hasLocalStoryReady = Boolean(data?.current?.connected || (localFiles.kcppBinaryFound && (localFiles.ggufCount || 0) > 0));
    const activeHit = detected.find(d => d.isCurrent && d.ok) || detected.find(d => d.isCurrent) || null;
    const showDetectedCards = detected.some(d => !d.isCurrent || d.authRequired);

    const starterModelsBlock = html`<div class="dep-setup-block">
        <div class="dep-card-row">
            <div class="dep-setup-label">${hasLocalStoryReady ? 'Download another starter story model (optional)' : 'Choose a free starter story model (matched to your computer)'}</div>
            ${!localFiles.kcppBinaryFound && html`<button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-dl-kcpp="1" ${dlBusy ? 'disabled' : ''}>1. Download Story Engine (KoboldCpp)</button>`}
        </div>
        <div class="dep-setup-models">
            ${shownModels.map((m, idx) => html`<div class="dep-card dep-card-compact ${idx === 0 ? 'dep-card-active' : ''}">
                <div class="dep-card-row">
                    <div class="dep-minw-0">
                        <strong>${m.label}</strong>
                        <span class="dep-muted dep-text-xs"> ${idx === 0 ? 'Recommended · ' : ''}~${m.sizeGB} GB</span>
                        <div class="dep-muted dep-text-xs">${m.summary}</div>
                    </div>
                    <div class="dep-row dep-no-shrink">
                        ${m.hfRepo && m.hfFile
                            ? html`<button type="button" class="dep-chip dep-chip-accent" data-dl-model="${m.id}" ${dlBusy ? 'disabled' : ''}>Download</button>`
                            : html`<span class="dep-muted dep-text-2xs">Manual .gguf</span>`}
                    </div>
                </div>
            </div>`)}
        </div>
    </div>`;

    return html`
        <div class="dep-setup-head">
            <div>
                <h3>1. Your Name &amp; Story AI</h3>
                <p class="dep-muted">The only step you need to start playing. Pick what characters call you, and make sure your local Story AI is ready.</p>
            </div>
            <button type="button" class="dep-chip" data-act="rescan" ${navBusy ? 'disabled' : ''}>${busyAction === 'rescan' ? 'Scanning…' : 'Rescan'}</button>
        </div>

        <div class="dep-setup-name-card">
            <label for="hsPlayerName">What should characters call you?</label>
            <input id="hsPlayerName" class="dep-input" value="${storyDraft.playerName}" placeholder="Traveler" maxlength="64" />
            <div class="dep-muted dep-text-xs">Used as your default character name in new stories. You can always change it for any individual story.</div>
        </div>

        <div class="dep-setup-hw">
            <div>
                ${data?.current?.connected
                    ? html`<strong>Story AI connected</strong> <span class="dep-muted dep-text-xs">· ${activeHit?.activeModel || (isOpenAi ? 'Local AI server' : 'KoboldCpp')}</span>`
                    : (engineStarting
                        ? html`<strong>Starting Story AI…</strong> <span class="dep-muted dep-text-xs">· ${engineLaunch.stage || 'Loading model into GPU/RAM'}</span>`
                        : (activeHit?.authRequired
                            ? html`<strong>KoboldCpp needs password</strong> <span class="dep-muted dep-text-xs">· Check Models folder in Advanced settings below</span>`
                            : (localFiles.kcppBinaryFound && (localFiles.ggufCount || 0) > 0
                                ? html`<strong>Story AI installed</strong> <span class="dep-muted dep-text-xs">· KoboldCpp and ${String(localFiles.ggufCount)} story model${localFiles.ggufCount === 1 ? '' : 's'} ready.</span>`
                                : html`<strong>Story AI needed</strong> <span class="dep-muted dep-text-xs">· ${localFiles.kcppBinaryFound ? 'Engine ready — download a model below' : 'Download KoboldCpp and a story model below'}</span>`)))}
            </div>
            <div class="dep-row-wrap dep-items-center">
                ${canLaunchLocal && !activeHit?.authRequired && !engineStarting && html`<button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="start-engine" ${navBusy || dlBusy ? 'disabled' : ''}>Start Story AI now</button>`}
                ${hw && html`<span class="dep-muted dep-text-xs">${platformSummary(hw)} · ${rec.tierLabel}</span>`}
            </div>
        </div>

        <div data-download-banner="1">${renderDownloadBanner(download)}</div>
        <div data-engine-banner="1">${renderEngineLaunchBanner(engineLaunch)}</div>

        ${showDetectedCards && html`<div class="dep-setup-block">
            <div class="dep-setup-label">Local AI apps running on this computer</div>
            <div class="dep-setup-grid">
                ${detected.map((d, i) => {
                    const sel = d.backend === storyDraft.backend && Number(d.port) === Number(storyDraft.port) && d.host === storyDraft.host;
                    return html`<button type="button" class="dep-setup-option ${sel ? 'is-selected' : ''}" data-pick-llm="${String(i)}">
                        <div class="dep-card-row">
                            <strong>${d.label}</strong>
                            <span class="dep-setup-pill ${d.ok ? 'is-ready' : ''}">${sel ? 'Selected' : (d.authRequired ? 'Password needed' : 'Detected')}</span>
                        </div>
                        <div class="dep-muted dep-text-xs">${d.activeModel || (d.authRequired ? 'Password protected' : 'Running (ready for a model)')}</div>
                    </button>`;
                })}
            </div>
        </div>`}

        ${!isOpenAi && (hasLocalStoryReady
            ? html`<details class="dep-studio-box">
                <summary>Download another story model (optional)</summary>
                <div class="dep-studio-inner">${starterModelsBlock}</div>
            </details>`
            : starterModelsBlock)}

        ${isOpenAi && shownModels.length > 0 && html`<div class="dep-setup-block">
            <div class="dep-setup-label">Recommended models for ${storyDraft.preset === 'ollama' ? 'Ollama' : 'your AI app'}</div>
            <div class="dep-setup-models">
                ${shownModels.map(m => html`<div class="dep-card dep-card-compact">
                    <div class="dep-card-row">
                        <div class="dep-minw-0">
                            <strong>${m.label}</strong>
                            <span class="dep-muted dep-text-xs"> ~${m.sizeGB} GB</span>
                            ${m.ollamaTag && html`<div class="dep-muted dep-mono dep-text-xs">ollama pull ${m.ollamaTag}</div>`}
                        </div>
                        ${m.ollamaTag && html`<button type="button" class="dep-chip" data-copy-text="ollama pull ${m.ollamaTag}">Copy</button>`}
                    </div>
                </div>`)}
            </div>
        </div>`}

        <details class="dep-studio-box" id="hsStoryAdv" ${storyDraft.advancedOpen ? 'open' : ''}>
            <summary>Advanced engine &amp; connection settings (Ollama, LM Studio, custom folders)</summary>
            <div class="dep-studio-inner">
                <div class="dep-setup-label">Local AI engine</div>
                <div class="dep-setup-grid is-quad">
                    ${presets.map(p => html`<button type="button" class="dep-setup-option ${storyDraft.preset === p.id ? 'is-selected' : ''}" data-preset-llm="${p.id}">
                        <div class="dep-card-row">
                            <strong>${p.label}</strong>
                            ${p.recommended && html`<span class="dep-setup-pill is-ready">Recommended</span>`}
                        </div>
                        <div class="dep-muted dep-text-xs">${p.id === 'koboldcpp'
                            ? 'Best overall: automatic model switching & Try Guard.'
                            : (p.id === 'ollama' ? 'Ollama local server (port 11434).'
                                : (p.id === 'lmstudio' ? 'LM Studio local server (port 1234).' : 'llama.cpp server (port 8080).'))}</div>
                    </button>`)}
                </div>
                <div class="dep-grid-2">
                    <div class="dep-field">
                        <label for="hsHost">Local host</label>
                        <input id="hsHost" class="dep-input dep-mono" value="${storyDraft.host}" placeholder="127.0.0.1" />
                    </div>
                    <div class="dep-field">
                        <label for="hsPort">Port</label>
                        <input id="hsPort" class="dep-input dep-mono" type="number" min="1" max="65535" value="${String(storyDraft.port)}" />
                    </div>
                </div>
                ${isOpenAi ? html`<div class="dep-field">
                    <label for="hsModel">Model name (leave blank to auto-detect)</label>
                    <input id="hsModel" class="dep-input dep-mono" value="${storyDraft.model}" placeholder="Auto-detect active model" />
                </div>` : html`<div class="dep-field">
                    <label for="hsModelsDir">Models folder (.gguf files)</label>
                    <input id="hsModelsDir" class="dep-input dep-mono" value="${storyDraft.modelsDir}" placeholder="./models" />
                    <div class="dep-muted dep-text-2xs">Note: Changing to a new folder keeps KoboldCpp binary auto-scan anchored to your original install folder for safety.</div>
                </div>`}
                <div>
                    <button type="button" class="dep-btn dep-btn-sm" data-act="probe-story" ${navBusy ? 'disabled' : ''}>${busyAction === 'probe-story' ? 'Testing…' : 'Test connection'}</button>
                </div>
            </div>
        </details>

        <div data-setup-msg="1" role="status" aria-live="polite">${renderSetupMsg(storyMsg)}</div>

        <div class="dep-setup-footer">
            <button type="button" class="dep-btn dep-btn-sm" data-act="next-story" ${navBusy ? 'disabled' : ''}>Skip to Read Aloud -&gt;</button>
            <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="save-story" ${navBusy ? 'disabled' : ''}>${busyAction === 'save-story' ? 'Saving…' : 'Save & Continue ->'}</button>
        </div>`;
}

export function renderVoicesStep({ data, voiceDraft, voiceInstallTab, voiceMsg, busyAction, previewingVoice }) {
    const hw = data?.hardware || null;
    const apple = isAppleSilicon(hw);
    const tts = data?.tts || {};
    const detected = Array.isArray(tts.detected) ? tts.detected : [];
    const mlx = tts.mlx || {};
    const isWin = hw?.platform === 'win32';
    const navBusy = Boolean(busyAction && busyAction !== 'preview-voice');
    const previewLoading = busyAction === 'preview-voice' && !previewingVoice;
    const voiceOptions = [...new Set([
        voiceDraft.defaultVoice,
        ...voiceDraft.voices,
        ...(voiceDraft.model === 'kokoro'
            ? ['af_heart', 'af_bella', 'af_sky', 'af_nova', 'am_adam', 'am_michael', 'am_onyx', 'bf_emma', 'bm_george']
            : ['alloy', 'nova', 'shimmer', 'echo', 'fable', 'onyx']),
    ].filter(Boolean))];
    const selectedVoiceInfo = describeVoiceOption(voiceDraft.defaultVoice);
    const curVoiceEp = parseLoopbackUrl(voiceDraft.endpoint, 8880);

    const dockerGpuCmd = 'docker run --gpus all -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-gpu:latest';
    const dockerCpuCmd = 'docker run -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest';
    const uvCmd = isWin
        ? 'git clone https://github.com/remsky/Kokoro-FastAPI.git; cd Kokoro-FastAPI; .\\start-gpu.ps1'
        : 'git clone https://github.com/remsky/Kokoro-FastAPI.git && cd Kokoro-FastAPI && ./start-cpu.sh';
    const activeCmd = voiceInstallTab === 'docker-cpu' ? dockerCpuCmd : (voiceInstallTab === 'uv' ? uvCmd : dockerGpuCmd);

    return html`
        <div class="dep-setup-head">
            <div>
                <h3>2. Read Aloud &amp; Voices <span class="dep-chip dep-chip-xs">Optional</span></h3>
                <p class="dep-muted">Have passages and character dialogue spoken aloud privately on your computer. Don’t need audio right now? Click <strong>Skip for now</strong> and turn it on anytime later.</p>
            </div>
            <button type="button" class="dep-chip" data-act="rescan" ${navBusy ? 'disabled' : ''}>${busyAction === 'rescan' ? 'Scanning…' : 'Rescan'}</button>
        </div>

        ${detected.length > 0 && html`<div class="dep-setup-block">
            <div class="dep-setup-label">Ready on your computer right now</div>
            <div class="dep-setup-grid">
                ${detected.map((d, i) => {
                    const sel = voiceDraft.backend === 'openai-tts' && curVoiceEp && curVoiceEp === parseLoopbackUrl(d.endpoint, 8880);
                    return html`<button type="button" class="dep-setup-option ${sel ? 'is-selected' : ''}" data-pick-tts="${String(i)}">
                        <div class="dep-card-row">
                            <strong>${d.label}</strong>
                            <span class="dep-setup-pill is-ready">Running</span>
                        </div>
                        <div class="dep-muted dep-text-xs">${d.voices?.length ? `${d.voices.length} voices ready to preview and use` : 'Connected and ready'}</div>
                    </button>`;
                })}
            </div>
        </div>`}

        <div class="dep-setup-block">
            <div class="dep-setup-label">How would you like to use Read Aloud?</div>
            <div class="dep-setup-grid">
                ${apple && html`<button type="button" class="dep-setup-option ${voiceDraft.backend === 'mlx' ? 'is-selected' : ''}" data-tts-backend="mlx">
                    <div class="dep-card-row">
                        <strong>Qwen3-TTS (Apple Silicon)</strong>
                        <span class="dep-setup-pill ${tts.ready && tts.backend === 'mlx' ? 'is-ready' : ''}">${tts.ready && tts.backend === 'mlx' ? 'Ready' : 'Recommended'}</span>
                    </div>
                    <div class="dep-muted dep-text-xs">Full Voice Studio, expressive delivery, and custom cloned character voices.</div>
                </button>`}
                <button type="button" class="dep-setup-option ${voiceDraft.backend === 'openai-tts' ? 'is-selected' : ''}" data-tts-backend="openai-tts">
                    <div class="dep-card-row">
                        <strong>Kokoro Voice App</strong>
                        <span class="dep-setup-pill ${!apple ? 'is-ready' : ''}">${!apple ? 'Recommended' : 'Cross-platform'}</span>
                    </div>
                    <div class="dep-muted dep-text-xs">Free local voice app with fast, natural narrator and character voices.</div>
                </button>
                <button type="button" class="dep-setup-option ${voiceDraft.backend === 'none' ? 'is-selected' : ''}" data-tts-backend="none">
                    <div class="dep-card-row">
                        <strong>Skip Read Aloud (text only)</strong>
                    </div>
                    <div class="dep-muted dep-text-xs">Keep setup simple — you can come back and turn on voices anytime.</div>
                </button>
            </div>
        </div>

        ${voiceDraft.backend === 'openai-tts' && html`<div class="dep-setup-block">
            ${detected.length === 0 && html`<div class="dep-card dep-card-compact">
                <strong>How to install Kokoro-FastAPI${isWin ? ' on Windows' : ''} (takes ~2 minutes)</strong>
                <ol class="dep-setup-guide-list">
                    <li>Choose a method below and run the command once in your terminal (requires Docker Desktop or Git/Python).</li>
                    <li>Pick a narrator voice below and click <strong>Hear sample</strong> to test how it sounds.</li>
                    <li>Click <strong>Save &amp; Enable Read Aloud</strong> — or click <strong>Skip for now</strong> if you want to play first.</li>
                </ol>
                <div class="dep-row-wrap dep-mt-sm">
                    <button type="button" class="dep-chip ${voiceInstallTab === 'docker-gpu' ? 'is-active' : ''}" data-voice-tab="docker-gpu">Docker (NVIDIA GPU)</button>
                    <button type="button" class="dep-chip ${voiceInstallTab === 'docker-cpu' ? 'is-active' : ''}" data-voice-tab="docker-cpu">Docker (CPU)</button>
                    <button type="button" class="dep-chip ${voiceInstallTab === 'uv' ? 'is-active' : ''}" data-voice-tab="uv">Python / Git</button>
                </div>
                <div class="dep-setup-cmd dep-mt-sm">
                    <code>${activeCmd}</code>
                    <button type="button" class="dep-chip dep-chip-xs" data-copy-text="${activeCmd}">Copy</button>
                </div>
            </div>`}

            <div class="dep-field">
                <label for="hsTtsVoicePick">Default narrator voice</label>
                <div class="dep-setup-voice-row">
                    <select id="hsTtsVoicePick" class="dep-select" aria-label="Choose a default narrator voice">
                        ${voiceOptions.map(v => html`<option value="${v}" ${v === voiceDraft.defaultVoice ? 'selected' : ''}>${describeVoiceOption(v).label}</option>`)}
                    </select>
                    <button type="button" class="dep-btn dep-btn-sm" data-act="preview-voice" ${navBusy || previewLoading ? 'disabled' : ''}>${previewingVoice ? '■ Stop sample' : (previewLoading ? 'Loading…' : '▶ Hear sample')}</button>
                </div>
                <div class="dep-muted dep-text-xs">${selectedVoiceInfo.tone} <em>Sample: “${VOICE_PREVIEW_QUOTE}”</em></div>
            </div>

            <details class="dep-studio-box" id="hsVoiceAdv" ${voiceDraft.advancedOpen ? 'open' : ''}>
                <summary>Advanced speech server settings</summary>
                <div class="dep-studio-inner">
                    <div class="dep-grid-2">
                        <div class="dep-field">
                            <label for="hsTtsEndpoint">Local speech server URL</label>
                            <input id="hsTtsEndpoint" class="dep-input dep-mono" value="${voiceDraft.endpoint}" placeholder="http://127.0.0.1:8880" />
                        </div>
                        <div class="dep-field">
                            <label for="hsTtsModel">Speech model name</label>
                            <input id="hsTtsModel" class="dep-input dep-mono" value="${voiceDraft.model}" placeholder="kokoro" />
                        </div>
                    </div>
                    <div class="dep-field">
                        <label for="hsTtsVoice">Custom voice ID</label>
                        <input id="hsTtsVoice" class="dep-input dep-mono" value="${voiceDraft.defaultVoice}" placeholder="af_heart" />
                    </div>
                </div>
            </details>
        </div>`}

        ${voiceDraft.backend === 'mlx' && html`<div class="dep-setup-block">
            <div class="dep-card dep-card-compact">
                <strong>Apple Silicon Qwen3-TTS checklist</strong>
                <div class="dep-row-wrap dep-mt-sm">
                    <span class="dep-setup-pill ${mlx.venvReady ? 'is-ready' : ''}">Python venv: ${mlx.venvReady ? 'Found' : 'Missing'}</span>
                    <span class="dep-setup-pill ${mlx.voiceDesignReady ? 'is-ready' : ''}">VoiceDesign model: ${mlx.voiceDesignReady ? 'Found' : 'Missing'}</span>
                    <span class="dep-setup-pill ${mlx.baseReady ? 'is-ready' : ''}">Base model: ${mlx.baseReady ? 'Found' : 'Missing'}</span>
                </div>
                <div class="dep-setup-cmd dep-mt-sm">
                    <code>python3 -m venv tts/venv && tts/venv/bin/pip install mlx-audio</code>
                    <button type="button" class="dep-chip dep-chip-xs" data-copy-text="python3 -m venv tts/venv && tts/venv/bin/pip install mlx-audio">Copy</button>
                </div>
                <div class="dep-muted dep-text-xs">Place Qwen3-TTS VoiceDesign in <code>tts/model/</code> and Base in <code>tts/base/</code>, then click <strong>Rescan</strong> and <strong>Save &amp; Enable</strong>.</div>
            </div>
        </div>`}

        <div data-setup-msg="1" role="status" aria-live="polite">${renderSetupMsg(voiceMsg)}</div>

        <div class="dep-setup-footer">
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="back" data-prev="story" ${navBusy ? 'disabled' : ''}>&lt;- Back</button>
                ${voiceDraft.backend === 'openai-tts' && html`<button type="button" class="dep-btn dep-btn-sm" data-act="probe-voices" ${navBusy ? 'disabled' : ''}>${busyAction === 'probe-voices' ? 'Checking…' : 'Check connection'}</button>`}
            </div>
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="skip-voices" ${navBusy ? 'disabled' : ''}>Skip for now</button>
                <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="save-voices" ${navBusy ? 'disabled' : ''}>${busyAction === 'save-voices' ? 'Saving…' : (voiceDraft.backend === 'none' ? 'Save (Off) & Next' : 'Save & Enable Read Aloud')}</button>
            </div>
        </div>`;
}

export function renderPaintingStep({ data, storyDraft, paintDraft, paintMsg, busyAction }) {
    const hw = data?.hardware || null;
    const apple = isAppleSilicon(hw);
    const pt = data?.painter || {};
    const detected = Array.isArray(pt.detected) ? pt.detected : [];
    const isHttp = paintDraft.provider === 'sd-webui' || paintDraft.provider === 'openai-images';
    const usesKobold = storyDraft.backend === 'koboldcpp';
    const navBusy = Boolean(busyAction);
    const curPaintEp = parseLoopbackUrl(paintDraft.endpoint, paintDraft.provider === 'openai-images' ? 8080 : 7860);

    return html`
        <div class="dep-setup-head">
            <div>
                <h3>3. Scene Painting <span class="dep-chip dep-chip-xs">Optional</span></h3>
                <p class="dep-muted">Paint illustrations for key scenes and character portraits locally. This needs a separate image app (or an image model in KoboldCpp) — if you don’t have one yet, click <strong>Skip for now</strong> and add it anytime later.</p>
            </div>
            <button type="button" class="dep-chip" data-act="rescan" ${navBusy ? 'disabled' : ''}>${busyAction === 'rescan' ? 'Scanning…' : 'Rescan'}</button>
        </div>

        ${detected.length > 0 && html`<div class="dep-setup-block">
            <div class="dep-setup-label">Ready on your computer right now</div>
            <div class="dep-setup-grid">
                ${detected.map((d, i) => {
                    const sel = paintDraft.provider === d.provider && curPaintEp && curPaintEp === parseLoopbackUrl(d.endpoint, d.provider === 'openai-images' ? 8080 : 7860);
                    return html`<button type="button" class="dep-setup-option ${sel ? 'is-selected' : ''}" data-pick-paint="${String(i)}">
                        <div class="dep-card-row">
                            <strong>${d.label}</strong>
                            <span class="dep-setup-pill is-ready">Running</span>
                        </div>
                        <div class="dep-muted dep-text-xs">${d.models?.length ? `${d.models.length} image model(s) ready` : 'Connected and ready'}</div>
                    </button>`;
                })}
            </div>
        </div>`}

        <div class="dep-setup-block">
            <div class="dep-setup-label">Choose how you want Scene Painting to run</div>
            <div class="dep-setup-grid">
                ${apple && html`<button type="button" class="dep-setup-option ${paintDraft.preset === 'mflux' ? 'is-selected' : ''}" data-paint-preset="mflux">
                    <div class="dep-card-row">
                        <strong>mflux (Apple Silicon)</strong>
                        <span class="dep-setup-pill ${pt.mfluxReady ? 'is-ready' : ''}">${pt.mfluxReady ? 'Ready' : 'Recommended'}</span>
                    </div>
                    <div class="dep-muted dep-text-xs">Runs Z-Image-Turbo and FLUX natively on Apple Silicon. Automatically frees memory while painting.</div>
                </button>`}
                <button type="button" class="dep-setup-option ${paintDraft.preset === 'forge' ? 'is-selected' : ''}" data-paint-preset="forge">
                    <div class="dep-card-row">
                        <strong>Stable Diffusion WebUI Forge</strong>
                        ${!apple && html`<span class="dep-setup-pill is-ready">Recommended</span>`}
                    </div>
                    <div class="dep-muted dep-text-xs">Free local image app (also works with Automatic1111 &amp; SD.Next).${usesKobold ? ' Automatically pauses KoboldCpp while painting to save GPU memory.' : ''}</div>
                </button>
                <button type="button" class="dep-setup-option ${paintDraft.preset === 'koboldcpp-sd' ? 'is-selected' : ''}" data-paint-preset="koboldcpp-sd">
                    <div class="dep-card-row">
                        <strong>KoboldCpp Built-In Image Mode</strong>
                    </div>
                    <div class="dep-muted dep-text-xs">All-in-one inside KoboldCpp if you launch it with an image model (<code>--sdmodel</code>).</div>
                </button>
                <button type="button" class="dep-setup-option ${paintDraft.preset === 'none' ? 'is-selected' : ''}" data-paint-preset="none">
                    <div class="dep-card-row">
                        <strong>Skip Scene Painting (text only)</strong>
                    </div>
                    <div class="dep-muted dep-text-xs">Play without illustrations right now and turn on painting later whenever you like.</div>
                </button>
            </div>
        </div>

        ${paintDraft.preset === 'forge' && html`<div class="dep-setup-block">
            <div class="dep-card dep-card-compact">
                <strong>How to connect Stable Diffusion WebUI Forge</strong>
                <ol class="dep-setup-guide-list">
                    <li>Install and launch <strong>Stable Diffusion WebUI Forge</strong> (or Automatic1111 / SD.Next) with a Flux or SDXL image model.</li>
                    <li>Make sure API mode is enabled by adding <code>--api</code> to Forge’s launch arguments (runs locally on port <code>7860</code>).</li>
                    <li>Come back here and click <strong>Check connection</strong>, then <strong>Save &amp; Enable Painting</strong> — or click <strong>Skip for now</strong> to play first.</li>
                </ol>
            </div>
        </div>`}

        ${paintDraft.preset === 'koboldcpp-sd' && html`<div class="dep-setup-block">
            <div class="dep-card dep-card-compact">
                <strong>How to use KoboldCpp’s built-in image mode</strong>
                <ol class="dep-setup-guide-list">
                    <li>Download a Stable Diffusion or FLUX image model into your <code>models/</code> folder.</li>
                    <li>Start KoboldCpp with <code>--sdmodel &lt;your-image-model&gt;</code> (or select an Image Generation model in the KoboldCpp launcher).</li>
                    <li>Click <strong>Check connection</strong> below. Note: text-only KoboldCpp won’t answer as an image server until an image model is loaded.</li>
                </ol>
            </div>
        </div>`}

        ${paintDraft.preset === 'openai-images' && html`<div class="dep-setup-block">
            <div class="dep-card dep-card-compact">
                <strong>Connect a local OpenAI Images server</strong>
                <div class="dep-muted dep-text-xs">Start any local server implementing <code>/v1/images/generations</code> (default port <code>8080</code>), verify its URL in Advanced settings below, and click <strong>Check connection</strong>.</div>
            </div>
        </div>`}

        ${paintDraft.provider === 'mflux' && html`<div class="dep-setup-block">
            <div class="dep-card dep-card-compact">
                <strong>Apple Silicon mflux status: ${pt.mfluxReady ? 'Ready' : 'Not installed yet'}</strong>
                <ol class="dep-setup-guide-list">
                    <li>Install mflux once using the command below.</li>
                    <li>Place image model folders (e.g. Z-Image-Turbo or FLUX.2-klein-4B) under <code>models/image_models/standard/</code>.</li>
                    <li>Click <strong>Rescan</strong> and <strong>Save &amp; Enable Painting</strong>.</li>
                </ol>
                <div class="dep-setup-cmd dep-mt-sm">
                    <code>uv tool install mflux</code>
                    <button type="button" class="dep-chip dep-chip-xs" data-copy-text="uv tool install mflux">Copy</button>
                </div>
            </div>
        </div>`}

        ${isHttp && html`<details class="dep-studio-box" id="hsPaintAdv" ${paintDraft.advancedOpen ? 'open' : ''}>
            <summary>Advanced painting settings (URL, model, GPU memory unload, OpenAI Images)</summary>
            <div class="dep-studio-inner">
                <div class="dep-field">
                    <label for="hsPaintProviderSel">API protocol</label>
                    <select id="hsPaintProviderSel" class="dep-select">
                        <option value="sd-webui" ${paintDraft.provider === 'sd-webui' ? 'selected' : ''}>Automatic1111 / Forge / KoboldCpp SD (sd-webui)</option>
                        <option value="openai-images" ${paintDraft.provider === 'openai-images' ? 'selected' : ''}>Local OpenAI Images API (/v1/images/generations)</option>
                    </select>
                </div>
                <div class="dep-grid-2">
                    <div class="dep-field">
                        <label for="hsPaintEndpoint">Local image server URL</label>
                        <input id="hsPaintEndpoint" class="dep-input dep-mono" value="${paintDraft.endpoint}" placeholder="${paintDraft.provider === 'openai-images' ? 'http://127.0.0.1:8080' : 'http://127.0.0.1:7860'}" />
                    </div>
                    <div class="dep-field">
                        <label for="hsPaintModel">Default image model (optional)</label>
                        <input id="hsPaintModel" class="dep-input dep-mono" list="hsPaintModels" value="${paintDraft.remoteModel}" placeholder="Server default" />
                        ${paintDraft.models.length > 0 && html`<datalist id="hsPaintModels">${paintDraft.models.map(m => html`<option value="${m}"></option>`)}</datalist>`}
                    </div>
                </div>
                <label class="dep-toggle-row">
                    <span>Temporarily unload KoboldCpp story model while painting (${usesKobold ? 'recommended for separate image apps — frees GPU memory and reloads automatically' : 'requires KoboldCpp as Story AI'})</span>
                    <input id="hsPaintUnload" type="checkbox" ${paintDraft.unloadLlm ? 'checked' : ''} ${usesKobold ? '' : 'disabled'} />
                </label>
            </div>
        </details>`}

        <div data-setup-msg="1" role="status" aria-live="polite">${renderSetupMsg(paintMsg)}</div>

        <div class="dep-setup-footer">
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="back" data-prev="voices" ${navBusy ? 'disabled' : ''}>&lt;- Back</button>
                ${isHttp && html`<button type="button" class="dep-btn dep-btn-sm" data-act="probe-paint" ${navBusy ? 'disabled' : ''}>${busyAction === 'probe-paint' ? 'Checking…' : 'Check connection'}</button>`}
            </div>
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="skip-paint" ${navBusy ? 'disabled' : ''}>Skip for now</button>
                <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="save-paint" ${navBusy ? 'disabled' : ''}>${busyAction === 'save-paint' ? 'Saving…' : (paintDraft.provider === 'none' ? 'Save (Off) & Next' : 'Save & Enable Painting')}</button>
            </div>
        </div>`;
}

export function renderRemoteStep({ data, remoteMsg, busyAction }) {
    const gateOn = Boolean(data?.gate?.enabled);
    const pairCmd = 'node bin/depart.mjs gate pair';
    const restartCmd = 'node bin/depart.mjs start --restart --detach';
    const navBusy = Boolean(busyAction);
    return html`
        <div class="dep-setup-head">
            <div>
                <h3>4. Phone &amp; Tablet Access <span class="dep-chip dep-chip-xs">Optional</span></h3>
                <p class="dep-muted">Playing on this computer? <strong>You can skip this step.</strong> Only set this up if you want to play from your phone or tablet over a private Tailscale network.</p>
            </div>
            <div class="dep-row-wrap dep-items-center">
                <span class="dep-setup-pill ${gateOn ? 'is-ready' : ''}">${gateOn ? 'Gate enabled' : 'Local only'}</span>
                <button type="button" class="dep-chip" data-act="rescan" ${navBusy ? 'disabled' : ''}>${busyAction === 'rescan' ? 'Scanning…' : 'Rescan'}</button>
            </div>
        </div>

        <div class="dep-card dep-card-compact">
            <strong>How private phone access works</strong>
            <ol class="dep-setup-guide-list">
                <li>Install free <strong>Tailscale</strong> on this computer and your phone so only your own devices can reach Depart.</li>
                <li>Turn on <strong>Depart Gate</strong> in <code>config.local.json</code> and restart Depart.</li>
                <li>Run one pairing command to sign in on your phone with Face ID, a passkey, or a password.</li>
            </ol>
        </div>

        <details class="dep-studio-box">
            <summary>Show phone &amp; tablet setup commands</summary>
            <div class="dep-studio-inner">
                <div class="dep-muted dep-text-xs">Add <code>"gate": { "enabled": true, "port": 8001, "hosts": [], "tailscaleServe": true }</code> to <code>config.local.json</code>, restart Depart, then generate a pairing link:</div>
                <div class="dep-setup-cmd">
                    <code>${restartCmd}</code>
                    <button type="button" class="dep-chip dep-chip-xs" data-copy-text="${restartCmd}">Copy</button>
                </div>
                <div class="dep-setup-cmd">
                    <code>${pairCmd}</code>
                    <button type="button" class="dep-chip dep-chip-xs" data-copy-text="${pairCmd}">Copy</button>
                </div>
            </div>
        </details>

        <div data-setup-msg="1" role="status" aria-live="polite">${renderSetupMsg(remoteMsg)}</div>

        <div class="dep-setup-footer">
            <button type="button" class="dep-btn dep-btn-sm" data-act="back" data-prev="painting" ${navBusy ? 'disabled' : ''}>&lt;- Back</button>
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="skip-remote" ${navBusy ? 'disabled' : ''}>Skip for now</button>
                <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="finish-remote" ${navBusy ? 'disabled' : ''}>Continue -&gt;</button>
            </div>
        </div>`;
}

export function renderDoneStep({ data, storyDraft, voiceDraft, dirty, engineLaunch, doneMsg, stepBadge, busyAction }) {
    const savedName = data?.current?.playerName || 'Traveler';
    const unsavedName = dirty?.playerName && storyDraft.playerName && storyDraft.playerName !== savedName;
    const nameNote = unsavedName
        ? `Playing as ${savedName} (unsaved name "${storyDraft.playerName}" in Step 1)`
        : `Playing as ${savedName}`;
    const canStartHere = data?.current?.backend !== 'openai-compat'
        && !data?.current?.connected
        && data?.localFiles?.kcppBinaryFound
        && (data?.localFiles?.ggufCount || 0) > 0
        && engineLaunch?.state !== 'starting';
    const rows = [
        {
            id: 'story',
            name: 'Story AI',
            badge: stepBadge('story'),
            detail: data?.current?.connected
                ? `${nameNote} · Connected`
                : (engineLaunch?.state === 'starting'
                    ? `${nameNote} · Starting KoboldCpp (${engineLaunch.stage || 'loading model'})…`
                    : (data?.localFiles?.kcppBinaryFound && data?.localFiles?.ggufCount > 0
                        ? `${nameNote} · Installed (click Start Story AI below or use your Desktop icon).`
                        : `${nameNote} · Start your local AI engine whenever you’re ready.`)),
        },
        {
            id: 'voices',
            name: 'Read Aloud & Voices',
            badge: stepBadge('voices'),
            detail: data?.optional?.ttsReady
                ? (data?.tts?.backend === 'openai-tts' ? `Ready (${describeVoiceOption(data?.tts?.defaultVoice || voiceDraft.defaultVoice).label.split(' — ')[0]})` : 'Apple Silicon Qwen3-TTS ready')
                : (data?.tts?.backend && data.tts.backend !== 'none' ? 'Saved — start your local speech app when ready.' : 'Skipped — turn on anytime from this page.'),
        },
        {
            id: 'painting',
            name: 'Scene Painting',
            badge: stepBadge('painting'),
            detail: data?.optional?.painterReady
                ? (data?.painter?.provider === 'mflux' ? 'Apple Silicon mflux ready' : 'Local image app connected')
                : (data?.painter?.provider && data.painter.provider !== 'none' ? 'Saved — start your local image app when ready.' : 'Skipped — turn on anytime from this page.'),
        },
        {
            id: 'remote',
            name: 'Phone & Tablet Access',
            badge: stepBadge('remote'),
            detail: data?.gate?.enabled ? 'Depart Gate is enabled.' : 'Local browser mode (this computer only).',
        },
    ];

    return html`
        <div class="dep-setup-head">
            <div>
                <h3>5. You’re ready to play</h3>
                <p class="dep-muted">Everything you skipped stays optional. Revisit any step below or search the Common Questions &amp; Answers right underneath.</p>
            </div>
            <button type="button" class="dep-chip" data-act="rescan" ${busyAction ? 'disabled' : ''}>${busyAction === 'rescan' ? 'Scanning…' : 'Rescan'}</button>
        </div>

        <div class="dep-setup-grid is-quad">
            ${rows.map(r => html`<div class="dep-card dep-card-compact">
                <div class="dep-card-row">
                    <strong>${r.name}</strong>
                    <span class="dep-setup-pill ${r.badge.cls}">${r.badge.text}</span>
                </div>
                <div class="dep-muted dep-text-xs">${r.detail}</div>
                <div><button type="button" class="dep-link-btn dep-text-xs" data-step-nav="${r.id}">Adjust step</button></div>
            </div>`)}
        </div>

        <div data-engine-banner="1">${renderEngineLaunchBanner(engineLaunch)}</div>
        <div data-setup-msg="1" role="status" aria-live="polite">${renderSetupMsg(doneMsg)}</div>

        <div class="dep-setup-footer">
            <button type="button" class="dep-btn dep-btn-sm" data-act="back" data-prev="remote" ${busyAction ? 'disabled' : ''}>&lt;- Back</button>
            <div class="dep-row-wrap">
                ${canStartHere && html`<button type="button" class="dep-btn dep-btn-sm" data-act="start-engine" ${busyAction ? 'disabled' : ''}>Start Story AI</button>`}
                <a class="dep-btn dep-btn-sm dep-btn-primary" href="/">Open Depart &amp; Play -&gt;</a>
            </div>
        </div>`;
}
