/**
 * Pure view helpers and step HTML templates for the unified Guided Setup Walkthrough (`/help#setup`).
 * Keeps rendering cleanly separated from state/network logic in `web/js/help.js`.
 */
import {
    LOCAL_LLM_PRESETS,
    LOCAL_LLM_PRESET_HINTS,
    formatBytes,
    formatHardwareSummary,
    pickRecommendedStoryModels,
    recommendModelsForMemory,
} from '../../shared/lib/recommended-models.js';
import { REMOTE_PROVIDER_LIST, filterRemoteModels, getRemoteProvider } from '../../shared/lib/remote-providers.js';
import { parseLoopbackUrl } from '../../shared/lib/loopback.js';
import { describeVoiceOption } from '../../shared/lib/voice-traits.js';
import { html } from './html.js';

export { describeVoiceOption };

const VOICE_PREVIEW_QUOTE = 'The brass lantern swings gently in the evening mist as a new story begins.';

export function isAppleSilicon(hw) {
    return hw?.platform === 'darwin' && hw?.arch !== 'x64';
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

function renderMsgSlot(msg) {
    return html`<div data-setup-msg="1" role="status" aria-live="polite">${renderSetupMsg(msg)}</div>`;
}

function renderProgressBanner({ title, rightText, ariaPct, barPct, note }) {
    return html`<div class="dep-setup-dl">
        <div class="dep-card-row"><strong>${title}</strong><span class="dep-mono dep-text-xs">${rightText}</span></div>
        <div class="dep-setup-bar" role="progressbar" aria-valuenow="${String(ariaPct)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${String(barPct)}%"></span></div>
        <div class="dep-muted dep-text-2xs">${note}</div>
    </div>`;
}

function renderStepHead(title, desc, { optional = false, busyAction = '', navBusy = Boolean(busyAction), pill = null } = {}) {
    const rescanBtn = html`<button type="button" class="dep-chip" data-act="rescan" ${navBusy ? 'disabled' : ''}>${busyAction === 'rescan' ? 'Scanning\u2026' : 'Rescan'}</button>`;
    return html`<div class="dep-setup-head">
        <div>
            <h3>${title}${optional && html` <span class="dep-chip dep-chip-xs">Optional</span>`}</h3>
            <p class="dep-muted">${desc}</p>
        </div>
        ${pill
            ? html`<div class="dep-row-wrap dep-items-center"><span class="dep-setup-pill ${pill.ready ? 'is-ready' : ''}">${pill.text}</span>${rescanBtn}</div>`
            : rescanBtn}
    </div>`;
}

function renderOptionCard({ attr, val, sel, title, desc, pill = '', ready = false }) {
    return html`<button type="button" class="dep-setup-option ${sel ? 'is-selected' : ''}" data-${attr}="${String(val)}">
        <div class="dep-card-row">
            <strong>${title}</strong>
            ${pill && html`<span class="dep-setup-pill ${ready ? 'is-ready' : ''}">${pill}</span>`}
        </div>
        <div class="dep-muted dep-text-xs">${desc}</div>
    </button>`;
}

function renderOptionBlock(label, cards, gridCls = '') {
    return html`<div class="dep-setup-block">
        <div class="dep-setup-label">${label}</div>
        <div class="dep-setup-grid${gridCls ? ` ${gridCls}` : ''}">${cards}</div>
    </div>`;
}

function renderCopyCmd(cmd, extraClass = '') {
    return html`<div class="dep-setup-cmd${extraClass ? ` ${extraClass}` : ''}">
        <code>${cmd}</code>
        <button type="button" class="dep-chip dep-chip-xs" data-copy-text="${cmd}">Copy</button>
    </div>`;
}

function renderGuideCard(title, steps, extra = '') {
    return html`<div class="dep-card dep-card-compact">
        <strong>${title}</strong>
        <ol class="dep-setup-guide-list">${steps.map(s => html`<li>${s}</li>`)}</ol>
        ${extra}
    </div>`;
}

function renderAddonFooter({ msg, prevStep, probeAct, showProbe, skipAct, saveAct, saveLabel, busyAction, navBusy }) {
    return html`${renderMsgSlot(msg)}
        <div class="dep-setup-footer">
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="back" data-prev="${prevStep}" ${navBusy ? 'disabled' : ''}>&lt;- Back</button>
                ${showProbe && html`<button type="button" class="dep-btn dep-btn-sm" data-act="${probeAct}" ${navBusy ? 'disabled' : ''}>${busyAction === probeAct ? 'Checking\u2026' : 'Check connection'}</button>`}
            </div>
            <div class="dep-row-wrap">
                <button type="button" class="dep-btn dep-btn-sm" data-act="${skipAct}" ${navBusy ? 'disabled' : ''}>Skip for now</button>
                <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="${saveAct}" ${navBusy ? 'disabled' : ''}>${busyAction === saveAct ? 'Saving\u2026' : saveLabel}</button>
            </div>
        </div>`;
}

function deriveStoryStatus({ data, activeHit, isOpenAi, engineLaunch }) {
    const localFiles = data?.localFiles || {};
    const ggufCount = localFiles.ggufCount || 0;
    const localInstalled = Boolean(localFiles.kcppBinaryFound && ggufCount > 0);
    const engineStarting = engineLaunch?.state === 'starting';
    const localConnected = Boolean(data?.current?.connected && data?.current?.backend !== 'none');
    const apiEnabled = Boolean(data?.api?.enabled);
    const isApiOnly = data?.current?.backend === 'none' && apiEnabled;
    const isHybrid = data?.current?.backend !== 'none' && apiEnabled;

    const [title, detail] = localConnected
        ? ['Local Story AI connected', activeHit?.activeModel || (isOpenAi ? 'Local AI server' : 'KoboldCpp')]
        : engineStarting
            ? ['Starting Story AI\u2026', engineLaunch.stage || 'Loading model into GPU/RAM']
            : activeHit?.authRequired
                ? ['KoboldCpp needs password', 'Check Models folder in Advanced settings below']
                : localInstalled
                    ? ['Story AI installed', `KoboldCpp and ${ggufCount} story model${ggufCount === 1 ? '' : 's'} ready.`]
                    : ['Story AI needed', localFiles.kcppBinaryFound ? 'Engine ready \u2014 download a model below' : 'Download KoboldCpp and a story model below'];

    const doneDetail = isApiOnly ? `Remote API (${data.api.provider}: ${data.api.model || 'model unset'})`
        : data?.current?.connected ? `Connected${isHybrid ? ` + Remote API (${data.api.provider})` : ''}`
        : isHybrid && data.api?.model ? `Remote API ready (${data.api.provider}: ${data.api.model}; local engine stopped)`
        : engineStarting ? `Starting KoboldCpp (${engineLaunch.stage || 'loading model'})\u2026`
        : localInstalled ? 'Installed (click Start Story AI below or use your Desktop icon).'
        : 'Start your local AI engine whenever you\u2019re ready.';

    return { title, detail, doneDetail, localInstalled, engineStarting, hasLocalStoryReady: Boolean(data?.current?.connected || localInstalled) };
}

export function renderDownloadBanner(download) {
    if (!download || download.state === 'idle') return '';
    if (download.state === 'running') {
        const rightText = download.total > 0
            ? `${formatBytes(download.received)} / ${formatBytes(download.total)} (${download.pct}%)`
            : formatBytes(download.received);
        return renderProgressBanner({
            title: download.verifying ? `Checking ${download.label}. This can take a minute\u2026` : `Downloading ${download.label}\u2026`,
            rightText,
            ariaPct: download.pct,
            barPct: Math.max(4, download.pct),
            note: 'Resumable HTTPS download verified with magic bytes & SHA-256. You can continue editing other settings while this runs.',
        });
    }
    return download.state === 'error' ? html`<div class="dep-setup-msg is-err">Download error (${download.label}): ${download.error}</div>` : '';
}

export function renderEngineLaunchBanner(engineLaunch) {
    if (!engineLaunch || engineLaunch.state === 'idle' || engineLaunch.state === 'ready') return '';
    if (engineLaunch.state === 'starting') {
        const pct = Math.max(8, Math.min(99, Number(engineLaunch.pct) || 12));
        return renderProgressBanner({
            title: `Starting Story AI${engineLaunch.model ? ` (${engineLaunch.model})` : ''}\u2026`,
            rightText: `${pct}%`,
            ariaPct: pct,
            barPct: pct,
            note: `${engineLaunch.stage || 'Loading your story model into GPU/RAM (usually 15\u201360s on first launch).'} You can keep stepping through setup while this loads.`,
        });
    }
    return engineLaunch.state === 'error' ? html`<div class="dep-setup-msg is-err">Could not start Story AI: ${engineLaunch.error}</div>` : '';
}

export function renderStoryStep({ data, storyDraft, apiDraft, download, engineLaunch, storyMsg, busyAction }) {
    const hw = data?.hardware || null;
    const presets = data?.presets || LOCAL_LLM_PRESETS;
    const detected = Array.isArray(data?.detected) ? data.detected : [];
    const localFiles = data?.localFiles || {};
    const rec = hw
        ? recommendModelsForMemory(hw.totalMemoryGB, { backend: storyDraft.preset, platform: hw.platform, arch: hw.arch })
        : recommendModelsForMemory(null, { backend: storyDraft.preset });
    const shownModels = pickRecommendedStoryModels(rec, 3, { fallbackTail: 2 });
    const storyMode = apiDraft?.mode || 'local'; // 'local' | 'hybrid' | 'api'
    const showLocalSection = storyMode !== 'api';
    const showApiSection = storyMode !== 'local';
    const isOpenAi = storyDraft.backend === 'openai-compat';
    const dlBusy = download?.state === 'running';
    const navBusy = Boolean(busyAction);
    const activeHit = detected.find(d => d.isCurrent && d.ok) || detected.find(d => d.isCurrent) || null;
    const storyStatus = deriveStoryStatus({ data, activeHit, isOpenAi, engineLaunch });
    const canLaunchLocal = showLocalSection && !isOpenAi && !data?.current?.connected && storyStatus.localInstalled;
    const showDetectedCards = showLocalSection && detected.some(d => !d.isCurrent || d.authRequired);
    const apiPreset = getRemoteProvider(apiDraft?.provider || 'openrouter');
    const privateHosts = Array.isArray(data?.api?.privateHosts) ? data.api.privateHosts : [];
    const apiModels = Array.isArray(apiDraft?.discoveredModels) ? apiDraft.discoveredModels : [];
    const { items: shownApiModels, totalMatched: filteredApiCount } = filterRemoteModels(apiModels, apiDraft?.modelFilter, 40);
    const starterApiModels = apiPreset.starterModels || [];

    const starterModelsBlock = html`<div class="dep-setup-block">
        <div class="dep-card-row">
            <div class="dep-setup-label">${storyStatus.hasLocalStoryReady ? 'Download another starter story model (optional)' : 'Choose a free starter story model (matched to your computer)'}</div>
            ${!localFiles.kcppBinaryFound && html`<button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-dl-kcpp="1" ${dlBusy ? 'disabled' : ''}>1. Download Story Engine (KoboldCpp)</button>`}
        </div>
        <div class="dep-setup-models">
            ${shownModels.map((m, idx) => html`<div class="dep-card dep-card-compact ${idx === 0 ? 'dep-card-active' : ''}">
                <div class="dep-card-row">
                    <div class="dep-minw-0">
                        <strong>${m.label}</strong>
                        <span class="dep-muted dep-text-xs"> ${idx === 0 ? 'Recommended \u00b7 ' : ''}~${m.sizeGB} GB</span>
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
        ${renderStepHead('1. Your Name & Story AI', 'The only step you need to start playing. Pick what characters call you, and make sure your local Story AI is ready.', { busyAction, navBusy })}

        <div class="dep-setup-name-card">
            <label for="hsPlayerName">What should characters call you?</label>
            <input id="hsPlayerName" class="dep-input" value="${storyDraft.playerName}" placeholder="Traveler" maxlength="64" />
            <div class="dep-muted dep-text-xs">Used as your default character name in new stories. You can always change it for any individual story.</div>
        </div>

        ${renderOptionBlock('AI engine mode', [
            renderOptionCard({ attr: 'story-mode', val: 'local', sel: storyMode === 'local', title: 'Local AI (Private)', pill: 'Default', ready: storyMode === 'local', desc: '100% offline on this computer via KoboldCpp, Ollama, LM Studio, or llama-server.' }),
            renderOptionCard({ attr: 'story-mode', val: 'hybrid', sel: storyMode === 'hybrid', title: 'Hybrid (Local + API)', desc: 'Keep local AI (free helpers & local Tries) and switch to a remote API anytime mid-story.' }),
            renderOptionCard({ attr: 'story-mode', val: 'api', sel: storyMode === 'api', title: 'Remote API Only', desc: 'No local LLM needed. Connect OpenRouter, Anthropic, OpenAI, Gemini, or a private LAN server.' }),
        ])}

        ${showApiSection && html`<div class="dep-setup-block">
            <div class="dep-api-notice">External API providers receive your story prompts when routed to API. Your API key stays on this host (0600 config file) and is never sent to the browser.</div>
            <div class="dep-grid-2 dep-mt-sm">
                <div class="dep-field">
                    <label for="hsApiProvider">API Provider</label>
                    <select id="hsApiProvider" class="dep-select">
                        ${REMOTE_PROVIDER_LIST.map(p => html`<option value="${p.id}" ${apiDraft.provider === p.id ? 'selected' : ''}>${p.label}</option>`)}
                    </select>
                </div>
                <div class="dep-field">
                    <label for="hsApiProtocol">Protocol</label>
                    <select id="hsApiProtocol" class="dep-select" ${apiDraft.provider !== 'custom' ? 'disabled' : ''}>
                        <option value="openai-chat" ${apiDraft.protocol !== 'anthropic' ? 'selected' : ''}>OpenAI Chat Completions (/chat/completions)</option>
                        <option value="anthropic" ${apiDraft.protocol === 'anthropic' ? 'selected' : ''}>Anthropic Messages (/messages)</option>
                    </select>
                </div>
            </div>
            <div class="dep-field">
                <label for="hsApiBaseUrl">Base URL (HTTPS required, or allowlisted privateHosts)</label>
                <input id="hsApiBaseUrl" class="dep-input dep-mono" value="${apiDraft.baseUrl}" placeholder="${apiPreset.baseUrl || 'https://api.example.com/v1'}" />
                ${privateHosts.length > 0 && html`<div class="dep-row-wrap dep-mt-sm">
                    <span class="dep-muted dep-text-2xs">Allowlisted privateHosts:</span>
                    ${privateHosts.map(ph => html`<button type="button" class="dep-chip" data-pick-private-host="${ph}">${ph}</button>`)}
                </div>`}
            </div>
            <div class="dep-field">
                <label for="hsApiKey">API Key</label>
                <input id="hsApiKey" class="dep-input dep-mono" type="password" autocomplete="off" placeholder="${apiDraft.hasSavedKey ? 'Saved key active \u2014 leave blank to keep' : (apiPreset.keyHint || 'Optional for allowlisted LAN servers')}" />
                ${apiDraft.hasSavedKey && html`<label class="dep-toggle-row" style="margin-top:4px;">
                    <span class="dep-text-xs">Clear saved API key</span>
                    <input id="hsApiClearKey" type="checkbox" ${apiDraft.clearApiKey ? 'checked' : ''} />
                </label>`}
            </div>
            <div class="dep-row-wrap dep-items-center">
                <button type="button" class="dep-btn dep-btn-sm" data-act="probe-api" ${navBusy ? 'disabled' : ''}>${busyAction === 'probe-api' ? 'Testing\u2026' : 'Test & Load Models'}</button>
                <span class="dep-muted dep-text-2xs">${apiModels.length ? `${apiModels.length} models loaded` : 'Tests connection and fetches available models'}</span>
            </div>
            ${apiDraft.suggestedPrivateHost && html`<div class="dep-card dep-card-compact dep-mt-sm">
                <div class="dep-card-row">
                    <strong class="dep-text-xs">Allow this private LAN / Tailscale server</strong>
                    <button type="button" class="dep-chip" data-copy-text='"privateHosts": ["${apiDraft.suggestedPrivateHost}"]'>Copy snippet</button>
                </div>
                <div class="dep-muted dep-text-2xs">Add this inside <code>"api": { ... }</code> in <code>config.local.json</code> (config/env-only for SSRF safety), then restart Depart:</div>
                <pre class="dep-mono dep-text-2xs">"privateHosts": ["${apiDraft.suggestedPrivateHost}"]</pre>
            </div>`}
            <div class="dep-grid-2 dep-mt-sm">
                <div class="dep-field">
                    <label for="hsApiModel">Story Model ID</label>
                    <input id="hsApiModel" class="dep-input dep-mono" value="${apiDraft.model}" placeholder="${starterApiModels[0] || 'e.g. anthropic/claude-sonnet-4.6'}" />
                </div>
                <div class="dep-field">
                    <label for="hsApiHelperModel">Helper Model ID (optional \u2014 cheaper/faster for memory &amp; cards)</label>
                    <input id="hsApiHelperModel" class="dep-input dep-mono" value="${apiDraft.helperModel}" placeholder="Same as story model" />
                </div>
            </div>
            ${(apiModels.length > 0 || starterApiModels.length > 0) && html`<div class="dep-field">
                <label for="hsApiModelFilter">Quick-pick model (${apiModels.length ? `showing ${shownApiModels.length} of ${filteredApiCount}` : 'suggested starters'})</label>
                ${apiModels.length > 0 && html`<input id="hsApiModelFilter" class="dep-input dep-mono" type="search" style="font-size:16px;" value="${apiDraft.modelFilter || ''}" placeholder="Filter models\u2026" />`}
                <div class="dep-model-picker-list" style="max-height:220px;">
                    ${(apiModels.length ? shownApiModels : starterApiModels.map(id => ({ id, contextLength: 0 }))).map(m => html`
                        <div class="dep-model-picker-row ${m.id === apiDraft.model ? 'is-active' : ''}">
                            <span class="dep-model-picker-id">${m.id}</span>
                            <div class="dep-row dep-no-shrink" style="gap:4px;">
                                ${m.contextLength > 0 && html`<span class="dep-model-picker-ctx">${String(Math.round(m.contextLength / 1024))}k</span>`}
                                <button type="button" class="dep-chip" data-pick-api-story="${m.id}">Story</button>
                                <button type="button" class="dep-chip" data-pick-api-helper="${m.id}">Helper</button>
                            </div>
                        </div>`)}
                </div>
            </div>`}
            <div class="dep-grid-2 dep-mt-sm">
                <div class="dep-field">
                    <label for="hsApiMaxCtx">Context cap (prevents surprise token bills)</label>
                    <select id="hsApiMaxCtx" class="dep-select">
                        ${[[16384, '16k tokens'], [32768, '32k tokens (Default)'], [65536, '64k tokens'], [131072, '128k tokens']].map(([v, lbl]) =>
                            html`<option value="${String(v)}" ${Number(apiDraft.maxContext) === v ? 'selected' : ''}>${lbl}</option>`)}
                    </select>
                </div>
                <div class="dep-field">
                    <label for="hsApiRemoteTries">Try mode privacy</label>
                    <select id="hsApiRemoteTries" class="dep-select">
                        <option value="auto" ${apiDraft.remoteTries === 'auto' ? 'selected' : ''}>${storyMode === 'hybrid' ? 'Keep Tries local only (Recommended)' : 'Allow Tries with external API warning'}</option>
                        <option value="allow" ${apiDraft.remoteTries === 'allow' ? 'selected' : ''}>Allow Tries on remote API (with warning)</option>
                        <option value="block" ${apiDraft.remoteTries === 'block' ? 'selected' : ''}>${storyMode === 'hybrid' ? 'Never allow remote Tries (strict block)' : 'Block Tries while using remote API'}</option>
                    </select>
                </div>
            </div>
            ${storyMode === 'hybrid' && html`<div class="dep-grid-2">
                <div class="dep-field">
                    <label for="hsApiStoryRoute">Default Story route</label>
                    <select id="hsApiStoryRoute" class="dep-select">
                        <option value="api" ${apiDraft.storyRoute === 'api' ? 'selected' : ''}>Remote API</option>
                        <option value="local" ${apiDraft.storyRoute === 'local' ? 'selected' : ''}>Local AI</option>
                    </select>
                </div>
                <div class="dep-field">
                    <label for="hsApiHelperRoute">Default Helpers route (memory, cards, cast)</label>
                    <select id="hsApiHelperRoute" class="dep-select">
                        <option value="local" ${apiDraft.helperRoute === 'local' ? 'selected' : ''}>Local AI (Free)</option>
                        <option value="api" ${apiDraft.helperRoute === 'api' ? 'selected' : ''}>Remote API</option>
                    </select>
                </div>
            </div>`}
        </div>`}

        ${showLocalSection && html`<div class="dep-setup-hw">
            <div><strong>${storyStatus.title}</strong> <span class="dep-muted dep-text-xs">\u00b7 ${storyStatus.detail}</span></div>
            <div class="dep-row-wrap dep-items-center">
                ${canLaunchLocal && !activeHit?.authRequired && !storyStatus.engineStarting && html`<button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="start-engine" ${navBusy || dlBusy ? 'disabled' : ''}>Start Story AI now</button>`}
                ${hw && html`<span class="dep-muted dep-text-xs">${formatHardwareSummary(hw)} \u00b7 ${rec.tierLabel}</span>`}
            </div>
        </div>`}

        <div data-download-banner="1">${renderDownloadBanner(download)}</div>
        <div data-engine-banner="1">${renderEngineLaunchBanner(engineLaunch)}</div>

        ${showDetectedCards && renderOptionBlock('Local AI apps running on this computer', detected.map((d, i) => {
            const sel = d.backend === storyDraft.backend && Number(d.port) === Number(storyDraft.port) && d.host === storyDraft.host;
            return renderOptionCard({
                attr: 'pick-llm', val: i, sel, title: d.label, ready: Boolean(d.ok),
                pill: sel ? 'Selected' : (d.authRequired ? 'Password needed' : 'Detected'),
                desc: d.activeModel || (d.authRequired ? 'Password protected' : 'Running (ready for a model)'),
            });
        }))}

        ${showLocalSection && !isOpenAi && (storyStatus.hasLocalStoryReady
            ? html`<details class="dep-studio-box"><summary>Download another story model (optional)</summary><div class="dep-studio-inner">${starterModelsBlock}</div></details>`
            : starterModelsBlock)}

        ${showLocalSection && isOpenAi && shownModels.length > 0 && html`<div class="dep-setup-block">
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

        ${showLocalSection && html`<details class="dep-studio-box" id="hsStoryAdv" ${storyDraft.advancedOpen ? 'open' : ''}>
            <summary>Advanced engine &amp; connection settings (Ollama, LM Studio, custom folders)</summary>
            <div class="dep-studio-inner">
                <div class="dep-setup-label">Local AI engine</div>
                <div class="dep-setup-grid is-quad">
                    ${presets.map(p => renderOptionCard({
                        attr: 'preset-llm', val: p.id, sel: storyDraft.preset === p.id, title: p.label,
                        pill: p.recommended ? 'Recommended' : '', ready: Boolean(p.recommended),
                        desc: LOCAL_LLM_PRESET_HINTS[p.id]?.short || LOCAL_LLM_PRESET_HINTS['llama-server'].short,
                    }))}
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
                <div><button type="button" class="dep-btn dep-btn-sm" data-act="probe-story" ${navBusy ? 'disabled' : ''}>${busyAction === 'probe-story' ? 'Testing\u2026' : 'Test connection'}</button></div>
            </div>
        </details>`}

        ${renderMsgSlot(storyMsg)}

        <div class="dep-setup-footer">
            <button type="button" class="dep-btn dep-btn-sm" data-act="next-story" ${navBusy ? 'disabled' : ''}>Skip to Read Aloud -&gt;</button>
            <button type="button" class="dep-btn dep-btn-sm dep-btn-primary" data-act="save-story" ${navBusy ? 'disabled' : ''}>${busyAction === 'save-story' ? 'Saving\u2026' : 'Save & Continue ->'}</button>
        </div>`;
}

export function renderVoicesStep({ data, voiceDraft, voiceInstallTab, voiceMsg, busyAction, previewingVoice }) {
    const hw = data?.hardware || null;
    const apple = isAppleSilicon(hw);
    const tts = data?.tts || {};
    const detected = Array.isArray(tts.detected) ? tts.detected : [];
    const mlx = tts.mlx || {};
    const appleHelpers = tts.appleHelpers || {};
    const foundAppleHelpers = [appleHelpers.cast && 'voice-cast', appleHelpers.tone && 'voice-tone'].filter(Boolean);
    const appleModelsToggle = apple ? html`
        <label class="dep-toggle-row">
            <span>Use Apple FoundationModels helpers for speaker casting &amp; tone (macOS 26+ only, off by default \u2014 your local Story AI handles speaker casting across all systems without Apple content refusals)</span>
            <input id="hsTtsAppleModels" type="checkbox" ${voiceDraft.appleModels ? 'checked' : ''} />
        </label>
        <div class="dep-muted dep-text-2xs">${foundAppleHelpers.length
            ? `Optional macOS helpers found in your tts/ folder: ${foundAppleHelpers.join(', ')}.`
            : 'Optional Swift helpers (voice-cast / voice-tone) were not found in your tts/ folder.'}</div>` : '';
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
        ${renderStepHead('2. Read Aloud & Voices', html`Have passages and character dialogue spoken aloud privately on your computer. Don\u2019t need audio right now? Click <strong>Skip for now</strong> and turn it on anytime later.`, { optional: true, busyAction, navBusy })}

        ${detected.length > 0 && renderOptionBlock('Ready on your computer right now', detected.map((d, i) => renderOptionCard({
            attr: 'pick-tts', val: i, sel: Boolean(voiceDraft.backend === 'openai-tts' && curVoiceEp && curVoiceEp === parseLoopbackUrl(d.endpoint, 8880)),
            title: d.label, pill: 'Running', ready: true,
            desc: d.voices?.length ? `${d.voices.length} voices ready to preview and use` : 'Connected and ready',
        })))}

        ${renderOptionBlock('How would you like to use Read Aloud?', [
            apple && renderOptionCard({ attr: 'tts-backend', val: 'mlx', sel: voiceDraft.backend === 'mlx', title: 'Qwen3-TTS (Apple Silicon)', pill: tts.ready && tts.backend === 'mlx' ? 'Ready' : 'Recommended', ready: Boolean(tts.ready && tts.backend === 'mlx'), desc: 'Full Voice Studio, expressive delivery, and custom cloned character voices.' }),
            renderOptionCard({ attr: 'tts-backend', val: 'openai-tts', sel: voiceDraft.backend === 'openai-tts', title: 'Kokoro Voice App', pill: !apple ? 'Recommended' : 'Cross-platform', ready: !apple, desc: 'Free local voice app with fast, natural narrator and character voices.' }),
            renderOptionCard({ attr: 'tts-backend', val: 'none', sel: voiceDraft.backend === 'none', title: 'Skip Read Aloud (text only)', desc: 'Keep setup simple \u2014 you can come back and turn on voices anytime.' }),
        ])}

        ${voiceDraft.backend === 'openai-tts' && html`<div class="dep-setup-block">
            ${detected.length === 0 && renderGuideCard(
                `How to install Kokoro-FastAPI${isWin ? ' on Windows' : ''} (takes ~2 minutes)`,
                [
                    'Choose a method below and run the command once in your terminal (requires Docker Desktop or Git/Python).',
                    html`Pick a narrator voice below and click <strong>Hear sample</strong> to test how it sounds.`,
                    html`Click <strong>Save &amp; Enable Read Aloud</strong> \u2014 or click <strong>Skip for now</strong> if you want to play first.`,
                ],
                html`<div class="dep-row-wrap dep-mt-sm">
                    <button type="button" class="dep-chip ${voiceInstallTab === 'docker-gpu' ? 'is-active' : ''}" data-voice-tab="docker-gpu">Docker (NVIDIA GPU)</button>
                    <button type="button" class="dep-chip ${voiceInstallTab === 'docker-cpu' ? 'is-active' : ''}" data-voice-tab="docker-cpu">Docker (CPU)</button>
                    <button type="button" class="dep-chip ${voiceInstallTab === 'uv' ? 'is-active' : ''}" data-voice-tab="uv">Python / Git</button>
                </div>${renderCopyCmd(activeCmd, 'dep-mt-sm')}`,
            )}

            <div class="dep-field">
                <label for="hsTtsVoicePick">Default narrator voice</label>
                <div class="dep-setup-voice-row">
                    <select id="hsTtsVoicePick" class="dep-select" aria-label="Choose a default narrator voice">
                        ${voiceOptions.map(v => html`<option value="${v}" ${v === voiceDraft.defaultVoice ? 'selected' : ''}>${describeVoiceOption(v).label}</option>`)}
                    </select>
                    <button type="button" class="dep-btn dep-btn-sm" data-act="preview-voice" ${navBusy || previewLoading ? 'disabled' : ''}>${previewingVoice ? 'Stop sample' : (previewLoading ? 'Loading...' : 'Hear sample')}</button>
                </div>
                <div class="dep-muted dep-text-xs">${selectedVoiceInfo.tone} <em>Sample: \u201c${VOICE_PREVIEW_QUOTE}\u201d</em></div>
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
                    ${appleModelsToggle}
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
                ${renderCopyCmd('python3 -m venv tts/venv && tts/venv/bin/pip install mlx-audio', 'dep-mt-sm')}
                <div class="dep-muted dep-text-xs">Place Qwen3-TTS VoiceDesign in <code>tts/model/</code> and Base in <code>tts/base/</code>, then click <strong>Rescan</strong> and <strong>Save &amp; Enable</strong>.</div>
            </div>
            <details class="dep-studio-box dep-mt-sm" id="hsVoiceAdv" ${voiceDraft.advancedOpen ? 'open' : ''}>
                <summary>Advanced voice casting &amp; Apple Intelligence (optional)</summary>
                <div class="dep-studio-inner">${appleModelsToggle}</div>
            </details>
        </div>`}

        ${renderAddonFooter({
            msg: voiceMsg, prevStep: 'story', probeAct: 'probe-voices', showProbe: voiceDraft.backend === 'openai-tts',
            skipAct: 'skip-voices', saveAct: 'save-voices',
            saveLabel: voiceDraft.backend === 'none' ? 'Save (Off) & Next' : 'Save & Enable Read Aloud', busyAction, navBusy,
        })}`;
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
        ${renderStepHead('3. Scene Painting', html`Paint illustrations for key scenes and character portraits locally. This needs a separate image app (or an image model in KoboldCpp) \u2014 if you don\u2019t have one yet, click <strong>Skip for now</strong> and add it anytime later.`, { optional: true, busyAction, navBusy })}

        ${detected.length > 0 && renderOptionBlock('Ready on your computer right now', detected.map((d, i) => renderOptionCard({
            attr: 'pick-paint', val: i, sel: Boolean(paintDraft.provider === d.provider && curPaintEp && curPaintEp === parseLoopbackUrl(d.endpoint, d.provider === 'openai-images' ? 8080 : 7860)),
            title: d.label, pill: 'Running', ready: true,
            desc: d.models?.length ? `${d.models.length} image model(s) ready` : 'Connected and ready',
        })))}

        ${renderOptionBlock('Choose how you want Scene Painting to run', [
            apple && renderOptionCard({ attr: 'paint-preset', val: 'mflux', sel: paintDraft.preset === 'mflux', title: 'mflux (Apple Silicon)', pill: pt.mfluxReady ? 'Ready' : 'Recommended', ready: Boolean(pt.mfluxReady), desc: 'Runs Z-Image-Turbo and FLUX natively on Apple Silicon. Automatically frees memory while painting.' }),
            renderOptionCard({ attr: 'paint-preset', val: 'forge', sel: paintDraft.preset === 'forge', title: 'Stable Diffusion WebUI Forge', pill: !apple ? 'Recommended' : '', ready: !apple, desc: `Free local image app (also works with Automatic1111 & SD.Next).${usesKobold ? ' Automatically pauses KoboldCpp while painting to save GPU memory.' : ''}` }),
            renderOptionCard({ attr: 'paint-preset', val: 'koboldcpp-sd', sel: paintDraft.preset === 'koboldcpp-sd', title: 'KoboldCpp Built-In Image Mode', desc: html`All-in-one inside KoboldCpp if you launch it with an image model (<code>--sdmodel</code>).` }),
            renderOptionCard({ attr: 'paint-preset', val: 'none', sel: paintDraft.preset === 'none', title: 'Skip Scene Painting (text only)', desc: 'Play without illustrations right now and turn on painting later whenever you like.' }),
        ])}

        ${paintDraft.preset === 'forge' && html`<div class="dep-setup-block">${renderGuideCard('How to connect Stable Diffusion WebUI Forge', [
            html`Install and launch <strong>Stable Diffusion WebUI Forge</strong> (or Automatic1111 / SD.Next) with a Flux or SDXL image model.`,
            html`Make sure API mode is enabled by adding <code>--api</code> to Forge\u2019s launch arguments (runs locally on port <code>7860</code>).`,
            html`Come back here and click <strong>Check connection</strong>, then <strong>Save &amp; Enable Painting</strong> \u2014 or click <strong>Skip for now</strong> to play first.`,
        ])}</div>`}

        ${paintDraft.preset === 'koboldcpp-sd' && html`<div class="dep-setup-block">${renderGuideCard('How to use KoboldCpp\u2019s built-in image mode', [
            html`Download a Stable Diffusion or FLUX image model into your <code>models/</code> folder.`,
            html`Start KoboldCpp with <code>--sdmodel &lt;your-image-model&gt;</code> (or select an Image Generation model in the KoboldCpp launcher).`,
            html`Click <strong>Check connection</strong> below. Note: text-only KoboldCpp won\u2019t answer as an image server until an image model is loaded.`,
        ])}</div>`}

        ${paintDraft.preset === 'openai-images' && html`<div class="dep-setup-block">
            <div class="dep-card dep-card-compact">
                <strong>Connect a local OpenAI Images server</strong>
                <div class="dep-muted dep-text-xs">Start any local server implementing <code>/v1/images/generations</code> (default port <code>8080</code>), verify its URL in Advanced settings below, and click <strong>Check connection</strong>.</div>
            </div>
        </div>`}

        ${paintDraft.provider === 'mflux' && html`<div class="dep-setup-block">${renderGuideCard(
            `Apple Silicon mflux status: ${pt.mfluxReady ? 'Ready' : 'Not installed yet'}`,
            [
                'Install mflux once using the command below.',
                html`Place image model folders (e.g. Z-Image-Turbo or FLUX.2-klein-4B) under <code>models/image_models/standard/</code>.`,
                html`Click <strong>Rescan</strong> and <strong>Save &amp; Enable Painting</strong>.`,
            ],
            renderCopyCmd('uv tool install mflux', 'dep-mt-sm'),
        )}</div>`}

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
                    <span>Temporarily unload KoboldCpp story model while painting (${usesKobold ? 'recommended for separate image apps \u2014 frees GPU memory and reloads automatically' : 'requires KoboldCpp as Story AI'})</span>
                    <input id="hsPaintUnload" type="checkbox" ${paintDraft.unloadLlm ? 'checked' : ''} ${usesKobold ? '' : 'disabled'} />
                </label>
            </div>
        </details>`}

        ${renderAddonFooter({
            msg: paintMsg, prevStep: 'voices', probeAct: 'probe-paint', showProbe: isHttp,
            skipAct: 'skip-paint', saveAct: 'save-paint',
            saveLabel: paintDraft.provider === 'none' ? 'Save (Off) & Next' : 'Save & Enable Painting', busyAction, navBusy,
        })}`;
}

export function renderRemoteStep({ data, remoteMsg, busyAction }) {
    const gateOn = Boolean(data?.gate?.enabled);
    const pairCmd = 'node bin/depart.mjs gate pair';
    const restartCmd = 'node bin/depart.mjs start --restart --detach';
    const navBusy = Boolean(busyAction);
    return html`
        ${renderStepHead('4. Phone & Tablet Access', html`Playing on this computer? <strong>You can skip this step.</strong> Only set this up if you want to play from your phone or tablet over a private Tailscale network.`, { optional: true, busyAction, navBusy, pill: { ready: gateOn, text: gateOn ? 'Gate enabled' : 'Local only' } })}

        ${renderGuideCard('How private phone access works', [
            html`Install free <strong>Tailscale</strong> on this computer and your phone so only your own devices can reach Depart.`,
            html`Turn on <strong>Depart Gate</strong> in <code>config.local.json</code> and restart Depart.`,
            'Run one pairing command to sign in on your phone with Face ID, a passkey, or a password.',
        ])}

        <details class="dep-studio-box">
            <summary>Show phone &amp; tablet setup commands</summary>
            <div class="dep-studio-inner">
                <div class="dep-muted dep-text-xs">Add <code>"gate": { "enabled": true, "port": 8001, "hosts": [], "tailscaleServe": true }</code> to <code>config.local.json</code>, restart Depart, then generate a pairing link:</div>
                ${renderCopyCmd(restartCmd)}
                ${renderCopyCmd(pairCmd)}
            </div>
        </details>

        ${renderMsgSlot(remoteMsg)}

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
    const nameNote = unsavedName ? `Playing as ${savedName} (unsaved name "${storyDraft.playerName}" in Step 1)` : `Playing as ${savedName}`;
    const storyStatus = deriveStoryStatus({ data, engineLaunch });
    const canStartHere = data?.current?.backend === 'koboldcpp' && !data?.current?.connected && storyStatus.localInstalled && !storyStatus.engineStarting;
    const rows = [
        { id: 'story', name: 'Story AI', badge: stepBadge('story'), detail: `${nameNote} \u00b7 ${storyStatus.doneDetail}` },
        {
            id: 'voices', name: 'Read Aloud & Voices', badge: stepBadge('voices'),
            detail: data?.optional?.ttsReady
                ? (data?.tts?.backend === 'openai-tts' ? `Ready (${describeVoiceOption(data?.tts?.defaultVoice || voiceDraft.defaultVoice).label.split(' \u2014 ')[0]})` : 'Apple Silicon Qwen3-TTS ready')
                : (data?.tts?.backend && data.tts.backend !== 'none' ? 'Saved \u2014 start your local speech app when ready.' : 'Skipped \u2014 turn on anytime from this page.'),
        },
        {
            id: 'painting', name: 'Scene Painting', badge: stepBadge('painting'),
            detail: data?.optional?.painterReady
                ? (data?.painter?.provider === 'mflux' ? 'Apple Silicon mflux ready' : 'Local image app connected')
                : (data?.painter?.provider && data.painter.provider !== 'none' ? 'Saved \u2014 start your local image app when ready.' : 'Skipped \u2014 turn on anytime from this page.'),
        },
        { id: 'remote', name: 'Phone & Tablet Access', badge: stepBadge('remote'), detail: data?.gate?.enabled ? 'Depart Gate is enabled.' : 'Local browser mode (this computer only).' },
    ];

    return html`
        ${renderStepHead('5. You\u2019re ready to play', 'Everything you skipped stays optional. Revisit any step below or search the Common Questions & Answers right underneath.', { busyAction })}

        <div class="dep-setup-grid is-quad">
            ${rows.map(r => html`<div class="dep-card dep-card-compact">
                <div class="dep-card-row"><strong>${r.name}</strong><span class="dep-setup-pill ${r.badge.cls}">${r.badge.text}</span></div>
                <div class="dep-muted dep-text-xs">${r.detail}</div>
                <div><button type="button" class="dep-link-btn dep-text-xs" data-step-nav="${r.id}">Adjust step</button></div>
            </div>`)}
        </div>

        <div data-engine-banner="1">${renderEngineLaunchBanner(engineLaunch)}</div>
        ${renderMsgSlot(doneMsg)}

        <div class="dep-setup-footer">
            <button type="button" class="dep-btn dep-btn-sm" data-act="back" data-prev="remote" ${busyAction ? 'disabled' : ''}>&lt;- Back</button>
            <div class="dep-row-wrap">
                ${canStartHere && html`<button type="button" class="dep-btn dep-btn-sm" data-act="start-engine" ${busyAction ? 'disabled' : ''}>Start Story AI</button>`}
                <a class="dep-btn dep-btn-sm dep-btn-primary" href="/">Open Depart &amp; Play -&gt;</a>
            </div>
        </div>`;
}
