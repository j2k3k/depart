/**
 * Depart (by Cantos AI) — Cross-Platform Interactive & Non-Interactive Setup Wizard (`depart setup`).
 *
 * Designed for progressive disclosure and one-step onboarding:
 *   - Browser-first default (`http://127.0.0.1:8000` — zero Tailscale/Passkeys required).
 *   - Auto-scans local loopback AI servers first for one-keystroke confirmation.
 *   - Offers to download the OS/GPU-matched KoboldCpp binary and a RAM-matched SFW starter
 *     `.gguf` story model automatically into `modelsDir` (or run `ollama pull` for Ollama).
 *   - Atomic `0o600` config persistence via `server/setup.mjs` (never breaks existing sections).
 *   - 100% CI / non-TTY safe (`--yes` or non-TTY stdin exits cleanly without hanging or downloading).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { DEFAULT_PORTS, resolveConfig, resolveConfigPath } from '../config.mjs';
import { findKoboldBinary, resolveUserPath, safeMkdirSync } from '../platform.mjs';
import {
    LOCAL_LLM_PRESETS,
    detectLocalBackends,
    validateSetupInput,
    writeSetupConfig,
} from '../setup.mjs';
import { recommendModelsForMemory } from '../../shared/lib/recommended-models.js';
import {
    detectNvidiaGpu,
    downloadKoboldCpp,
    downloadRecommendedModel,
    findOllamaBinary,
    listLocalGgufFiles,
} from './download-ai.mjs';
import { PROJECT_ROOT, parseCommandArgs } from './prompts.mjs';

const SETUP_FLAGS = Object.freeze({
    yes: { type: 'boolean', short: 'y' },
    reconfigure: { type: 'boolean' },
    'no-detect': { type: 'boolean' },
    'no-download': { type: 'boolean' },
    'download-engine': { type: 'boolean' },
    'download-model': { type: 'string' },
});

function presetForHit(hit) {
    if (!hit) return 'koboldcpp';
    const match = LOCAL_LLM_PRESETS.find(
        p => p.backend === hit.backend && Number(p.port) === Number(hit.port),
    );
    if (match) return match.id;
    return hit.backend === 'koboldcpp' ? 'koboldcpp' : 'openai-compat';
}

function osLaunchHint(platform = process.platform) {
    if (platform === 'darwin') return './scripts/Start_Depart.command  (or double-click in Finder)';
    if (platform === 'win32') return 'scripts\\Start_Depart.bat  (or double-click in Explorer)';
    return './scripts/Start_Depart.sh';
}

function osKoboldBinaryHint(platform = process.platform, arch = process.arch) {
    if (platform === 'darwin') {
        return arch === 'arm64'
            ? 'Download koboldcpp-mac-arm64 (chmod +x) and place it in ./models/'
            : 'Prebuilt Intel macOS binaries are limited — consider Ollama (https://ollama.com) or LM Studio.';
    }
    if (platform === 'win32') {
        return 'Download koboldcpp.exe (CUDA+Vulkan) or koboldcpp-nocuda.exe and place it in .\\models\\';
    }
    return 'Download koboldcpp-linux-x64 (or koboldcpp-linux-x64-nocuda, chmod +x) and place it in ./models/';
}

function backendQuickTip(presetId, platform, arch) {
    if (presetId === 'koboldcpp') return osKoboldBinaryHint(platform, arch);
    if (presetId === 'ollama') return 'Install Ollama (https://ollama.com), run e.g. "ollama pull qwen3:8b", and keep Ollama running on port 11434.';
    if (presetId === 'lmstudio') return 'Open LM Studio, load a model, and start the Local Server on port 1234.';
    return 'Start llama.cpp\'s llama-server locally on port 8080 (pass --slots for best performance).';
}

function printModelRecommendations(rec, presetId) {
    const fitting = rec.models.filter(m => m.fits && m.supportsBackend);
    const display = (fitting.length ? fitting : rec.models).slice(0, 3);
    console.log('');
    console.log(`Recommended SFW story models (${rec.totalMemoryGB ? `${rec.totalMemoryGB} GB RAM · ` : ''}${rec.tierLabel}):`);
    for (const m of display) {
        const tag = presetId === 'ollama' && m.ollamaTag ? `  [ollama pull ${m.ollamaTag}]` : '';
        console.log(`  - ${m.label} (${m.quant}, ~${m.sizeGB} GB, ${m.badge})${tag}`);
    }
    if (rec.tier === 'compact' || rec.tier === 'mid') {
        console.log('  (Systems with 32 GB+ RAM can also run Glistening-Gem-31B-v2.2 or Qwen3.6-27B, and 48 GB+ can run Qwen4-35B-A3B.)');
    }
}

function buildDownloadableModelChoices(rec) {
    const withFile = rec.models.filter(m => m.hfRepo && m.hfFile);
    const fitting = withFile.filter(m => m.fits);
    const choices = [];
    const seen = new Set();
    for (const m of [...fitting, ...withFile]) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        choices.push(m);
        if (choices.length >= 4) break;
    }
    return choices;
}

function printFinalSummary({ port, configPath, rec, detectedLabel }) {
    const baseUrl = `http://127.0.0.1:${port}`;
    const ttsPick = rec.addons.tts[0];
    const paintPick = rec.addons.painting[0];

    console.log('');
    console.log('------------------------------------------------------------');
    console.log(`Saved configuration: ${configPath}`);
    if (detectedLabel) {
        console.log(`Local AI engine    : ${detectedLabel}`);
    }
    console.log(`Browser play       : ${baseUrl} (no Tailscale or passkeys required)`);
    console.log('');
    console.log('Optional Add-Ons (enable anytime in Setup & Help — not required to play):');
    if (ttsPick) console.log(`  - Read Aloud & Custom Voices : ${ttsPick.label} -> ${baseUrl}/help?step=voices#setup`);
    if (paintPick) console.log(`  - Scene Painting             : ${paintPick.label} -> ${baseUrl}/help?step=painting#setup`);
    console.log(`  - Phone / Tablet Access      : Tailscale + Depart Gate -> ${baseUrl}/help?step=remote#setup`);
    console.log('');
    console.log('Launch anytime:');
    console.log(`  - Shortcut     : ${osLaunchHint()}`);
    console.log('  - CLI          : node bin/depart.mjs start --open');
    console.log(`  - Setup & Help : ${baseUrl}/help`);
}

function createPrompter() {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let closed = false;
    rl.once('close', () => { closed = true; });
    const ask = (prompt, fallback = '') => new Promise((resolve) => {
        if (closed) { resolve(fallback); return; }
        rl.question(prompt, (answer) => {
            const trimmed = String(answer ?? '').trim();
            resolve(trimmed === '' ? fallback : trimmed);
        });
    });
    const close = () => {
        if (!closed) {
            closed = true;
            rl.close();
        }
    };
    return { ask, close };
}

async function maybeDownloadKoboldAndModel({
    prompter,
    nonInteractive,
    flags,
    resolvedModelsDir,
    rec,
}) {
    let kcppBin = findKoboldBinary({ modelsDir: resolvedModelsDir });
    let downloadedEngine = '';
    let downloadedModel = '';

    // 1. KoboldCpp engine binary
    if (kcppBin) {
        console.log(`  Found KoboldCpp binary: ${kcppBin}`);
    } else if (!flags['no-download'] && (flags['download-engine'] || !nonInteractive)) {
        const hasNvidia = detectNvidiaGpu();
        const gpuNote = process.platform === 'darwin'
            ? 'Apple Silicon (Metal)'
            : (hasNvidia ? 'NVIDIA GPU (CUDA + Vulkan)' : 'CPU / Vulkan (NoCUDA — smaller download)');
        let shouldDownload = Boolean(flags['download-engine']);
        if (!nonInteractive && !shouldDownload && prompter) {
            console.log('');
            console.log(`  No KoboldCpp binary found in ${resolvedModelsDir}.`);
            console.log(`  Detected hardware: ${gpuNote}`);
            const ans = await prompter.ask('  Download the latest official KoboldCpp binary now? [Y/n]: ', 'y');
            shouldDownload = !/^n(?:o)?$/i.test(ans);
        }
        if (shouldDownload) {
            try {
                console.log('  Fetching latest KoboldCpp release from GitHub...');
                const res = await downloadKoboldCpp({ modelsDir: resolvedModelsDir, hasNvidia });
                if (res.ok) {
                    kcppBin = res.path;
                    downloadedEngine = `${res.assetName} (${res.tag})`;
                    console.log(`  Saved KoboldCpp -> ${res.path}`);
                } else {
                    console.log(`  Note: ${res.reason}`);
                    console.log(`  Tip : ${osKoboldBinaryHint()}`);
                }
            } catch (err) {
                console.log(`  Could not download KoboldCpp automatically: ${err?.message || err}`);
                console.log('  You can download it manually from https://github.com/LostRuins/koboldcpp/releases/latest');
            }
        }
    }

    // 2. Starter SFW .gguf story model
    const localModels = listLocalGgufFiles(resolvedModelsDir);
    if (localModels.length > 0) {
        const preview = localModels.slice(0, 2).join(', ') + (localModels.length > 2 ? `, +${localModels.length - 2} more` : '');
        console.log(`  Found ${localModels.length} story model(s) in ${resolvedModelsDir}: ${preview}`);
    } else if (!flags['no-download'] && (flags['download-model'] || !nonInteractive)) {
        const choices = buildDownloadableModelChoices(rec);
        let chosenModel = null;

        if (flags['download-model']) {
            const want = String(flags['download-model']).trim().toLowerCase();
            chosenModel = rec.models.find(
                m => (m.id.toLowerCase() === want || m.label.toLowerCase() === want) && m.hfRepo && m.hfFile,
            ) || null;
            if (!chosenModel) {
                console.log(`  Warning: No single-file downloadable model matches "${flags['download-model']}".`);
            }
        } else if (!nonInteractive && prompter && choices.length > 0) {
            console.log('');
            const memText = rec.totalMemoryGB ? `${rec.totalMemoryGB} GB RAM detected` : 'hardware picks';
            console.log(`  No .gguf story model found in ${resolvedModelsDir} (${memText}).`);
            console.log('  This step is optional — press Enter to skip if you already have your own models.');
            choices.forEach((m, i) => {
                console.log(`    [${i + 1}] Download ${m.label} (${m.quant}, ~${m.sizeGB} GB) — ${m.badge}`);
            });
            const skipIdx = choices.length + 1;
            console.log(`    [${skipIdx}] Skip — I already have a model or will add one later (default)`);
            const pickRaw = await prompter.ask(`  Choose [1-${skipIdx}] (default ${skipIdx} — skip): `, String(skipIdx));
            const cleanPick = String(pickRaw || '').trim().toLowerCase();
            if (cleanPick && !/^(?:s|skip|n|no|0)$/.test(cleanPick)) {
                const idx = Number(cleanPick) - 1;
                if (Number.isInteger(idx) && idx >= 0 && idx < choices.length) {
                    chosenModel = choices[idx];
                }
            }
        }

        if (chosenModel) {
            try {
                console.log(`  Downloading ${chosenModel.label} (~${chosenModel.sizeGB} GB) from Hugging Face...`);
                console.log('  (Resumable: if interrupted, re-running setup continues from where it stopped.)');
                const dl = await downloadRecommendedModel({ model: chosenModel, modelsDir: resolvedModelsDir });
                downloadedModel = dl.filename;
                console.log(`  Saved story model -> ${dl.path}`);
            } catch (err) {
                console.log(`  Could not finish downloading ${chosenModel.label}: ${err?.message || err}`);
                console.log(`  Re-run setup anytime to resume, or drop any .gguf file into ${resolvedModelsDir}.`);
            }
        }
    }

    return { kcppBin, downloadedEngine, downloadedModel };
}

export async function runSetup(argv = []) {
    const { flags } = parseCommandArgs(argv, SETUP_FLAGS);
    const target = resolveConfigPath({
        envConfigPath: flags.config || process.env.DEPART_CONFIG || '',
        projectRoot: PROJECT_ROOT,
    });
    const configExists = fs.existsSync(target);
    const nonInteractive = Boolean(flags.yes || !process.stdin.isTTY || !process.stdout.isTTY);
    const totalGB = Math.round(os.totalmem() / 1073741824);

    const curCfg = resolveConfig({
        projectRoot: PROJECT_ROOT,
        configPath: target,
        defaultPort: DEFAULT_PORTS.app,
        defaultGatePort: DEFAULT_PORTS.gate,
        ignoreConfigFile: !configExists,
    });

    console.log('============================================================');
    console.log('  Depart — Guided Local Setup');
    console.log('============================================================');

    const keepExistingAndExit = (note = '') => {
        if (note) console.log(note);
        const rec = recommendModelsForMemory(totalGB, {
            backend: curCfg.kcpp.backend,
            platform: process.platform,
            arch: process.arch,
        });
        printFinalSummary({
            port: curCfg.port,
            configPath: target,
            rec,
            detectedLabel: `${curCfg.kcpp.backend} (${curCfg.kcpp.host}:${curCfg.kcpp.port})`,
        });
    };

    if (configExists && !flags.reconfigure && nonInteractive && !flags['download-engine'] && !flags['download-model']) {
        keepExistingAndExit(`Existing config found at ${target} — keeping your settings intact.`);
        return;
    }

    let prompter = null;
    try {
        if (!nonInteractive) {
            prompter = createPrompter();
            if (configExists && !flags.reconfigure) {
                const keepAns = await prompter.ask(`Existing config found at ${target}. Keep current settings? [Y/n]: `, 'y');
                if (!/^n(?:o)?$/i.test(keepAns)) {
                    keepExistingAndExit();
                    return;
                }
            }
        }

        // Auto-scan loopback ports before prompting so ready servers take one keystroke to confirm.
        let detected = [];
        if (!flags['no-detect']) {
            try {
                const scan = await detectLocalBackends({
                    currentCfg: curCfg,
                    timeoutMs: 700,
                });
                detected = Array.isArray(scan?.detected) ? scan.detected : [];
            } catch { /* non-fatal */ }
        }
        const explicitLlmEnv = !configExists && Boolean(
            process.env.DEPART_LLM_BACKEND || process.env.DEPART_KCPP_PORT || process.env.DEPART_KCPP_HOST || process.env.DEPART_LLM_MODEL,
        );
        const bestHit = explicitLlmEnv
            ? (detected.find(d => d.isCurrent && (d.ok || d.reachable)) || null)
            : (detected.find(d => d.ok) || detected[0] || null);

        let presetId = bestHit ? presetForHit(bestHit) : presetForHit(curCfg.kcpp);
        let backend = bestHit ? bestHit.backend : curCfg.kcpp.backend;
        let host = bestHit ? (bestHit.host || '127.0.0.1') : curCfg.kcpp.host;
        let port = bestHit ? bestHit.port : curCfg.kcpp.port;
        let model = bestHit && bestHit.backend === 'openai-compat'
            ? (bestHit.activeModel || curCfg.kcpp.model || '')
            : (backend === 'openai-compat' ? (curCfg.kcpp.model || '') : '');
        let modelsDir = (configExists || process.env.DEPART_MODELS_DIR) ? curCfg.modelsDir : './models';
        let playerName = curCfg.defaults?.playerName || 'Traveler';
        let confirmedHit = bestHit;

        if (!nonInteractive) {
            // Step 1: Local AI engine
            console.log('');
            console.log('Step 1 of 3 — Local AI engine');
            let pickedDetected = false;
            if (bestHit) {
                const hitModel = bestHit.activeModel ? ` (${bestHit.activeModel})` : '';
                console.log(`  Found running ${bestHit.label} on ${bestHit.host}:${bestHit.port}${hitModel}.`);
                const useHit = await prompter.ask(`  Use ${bestHit.label}? [Y/n]: `, 'y');
                if (!/^n(?:o)?$/i.test(useHit)) {
                    pickedDetected = true;
                }
            }
            if (!pickedDetected) {
                confirmedHit = null;
                if (!bestHit) {
                    console.log('  No running local AI server detected yet.');
                }
                LOCAL_LLM_PRESETS.forEach((p, idx) => {
                    const tag = p.recommended
                        ? ' (Recommended — can auto-download engine & model)'
                        : ' (OpenAI-compatible)';
                    console.log(`  [${idx + 1}] ${p.label}${tag} — ${p.host}:${p.port}`);
                });
                const pickRaw = await prompter.ask('  Choose backend [1-4] (default 1): ', '1');
                const idx = Number(pickRaw) - 1;
                const chosen = LOCAL_LLM_PRESETS[Number.isInteger(idx) && idx >= 0 && idx < LOCAL_LLM_PRESETS.length ? idx : 0];
                presetId = chosen.id;
                backend = chosen.backend;
                host = chosen.host;
                port = chosen.port;
                const liveForPreset = detected.find(d => d.backend === chosen.backend && Number(d.port) === Number(chosen.port));
                model = chosen.backend === 'openai-compat' ? (liveForPreset?.activeModel || '') : '';
                if (presetId !== 'koboldcpp') {
                    console.log(`  Tip: ${backendQuickTip(presetId, process.platform, process.arch)}`);
                }
                if (backend === 'openai-compat') {
                    const recOai = recommendModelsForMemory(totalGB, {
                        backend: presetId,
                        platform: process.platform,
                        arch: process.arch,
                    });
                    const suggestedTag = presetId === 'ollama' ? (recOai.primary?.ollamaTag || 'qwen3:8b') : '';
                    const modelDefault = model || suggestedTag;
                    const modelHint = modelDefault ? `default "${modelDefault}"` : 'leave blank to auto-detect';
                    model = await prompter.ask(`  Model name (${modelHint}): `, modelDefault);
                }
            }

            // Step 2: Models folder & Player name
            console.log('');
            console.log('Step 2 of 3 — Folders & Player Name');
            if (backend === 'koboldcpp') {
                const defaultDir = modelsDir || './models';
                const rawDir = await prompter.ask(`  Models folder (enter your existing .gguf folder, or default ${defaultDir}): `, defaultDir);
                modelsDir = String(rawDir || defaultDir).trim().replace(/^(['"])(.*)\1$/, '$2').trim() || defaultDir;
            }
            playerName = await prompter.ask(`  Default player name (default ${playerName}): `, playerName);
        }

        const validated = validateSetupInput({
            backend,
            host,
            port,
            model: backend === 'openai-compat' ? model : '',
            ...(backend === 'koboldcpp' && modelsDir ? { modelsDir } : {}),
            ...(playerName ? { playerName } : {}),
        });
        if (!validated.ok) {
            throw new Error(validated.error);
        }

        const finalRec = recommendModelsForMemory(totalGB, {
            backend: presetId,
            platform: process.platform,
            arch: process.arch,
        });

        // Step 3: Download KoboldCpp + starter model (or pull Ollama model) when missing
        let aiSummaryExtra = '';
        if (backend === 'koboldcpp' && !confirmedHit) {
            const resolvedModelsDir = resolveUserPath(validated.value.modelsDir || './models', {
                baseDir: PROJECT_ROOT,
                platform: process.platform,
            });
            safeMkdirSync(resolvedModelsDir, { mode: 0o755 });
            if (!nonInteractive || flags['download-engine'] || flags['download-model']) {
                if (!nonInteractive) {
                    console.log('');
                    console.log('Step 3 of 3 — Local AI & Story Model');
                }
                const dl = await maybeDownloadKoboldAndModel({
                    prompter,
                    nonInteractive,
                    flags,
                    resolvedModelsDir,
                    rec: finalRec,
                });
                const notes = [];
                if (dl.downloadedEngine) notes.push(`engine ${dl.downloadedEngine}`);
                if (dl.downloadedModel) notes.push(`model ${dl.downloadedModel}`);
                if (notes.length) aiSummaryExtra = ` (downloaded ${notes.join(' + ')})`;
            }
        } else if (presetId === 'ollama' && !confirmedHit && !nonInteractive && !flags['no-download']) {
            const ollamaBin = findOllamaBinary();
            const pullTag = model || finalRec.primary?.ollamaTag || 'qwen3:8b';
            if (ollamaBin && pullTag) {
                console.log('');
                console.log('Step 3 of 3 — Ollama Story Model (optional)');
                const pullAns = await prompter.ask(`  Run "ollama pull ${pullTag}" now? Skip if you already have models [y/N]: `, 'n');
                if (/^y(?:es)?$/i.test(pullAns)) {
                    const res = spawnSync(ollamaBin, ['pull', pullTag], { stdio: 'inherit' });
                    if (res.status === 0) aiSummaryExtra = ` (pulled ${pullTag})`;
                }
            }
        }

        safeMkdirSync(path.dirname(target), { mode: 0o700 });
        writeSetupConfig(target, validated.value, { platform: process.platform });

        if (nonInteractive && (!confirmedHit || !confirmedHit.activeModel)) {
            printModelRecommendations(finalRec, presetId);
        }

        const detectedLabel = confirmedHit
            ? `${confirmedHit.label} on ${confirmedHit.host}:${confirmedHit.port}${confirmedHit.activeModel ? ` (${confirmedHit.activeModel})` : ''}`
            : `${presetId} (${validated.value.host}:${validated.value.port})${aiSummaryExtra}`;

        printFinalSummary({
            port: curCfg.port,
            configPath: target,
            rec: finalRec,
            detectedLabel,
        });
    } finally {
        prompter?.close();
    }
}
