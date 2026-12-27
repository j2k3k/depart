/**
 * Depart CLI diagnostics & inspection commands (`init`, `doctor`, `status`)
 * plus shared HTTP/LLM/Tailscale probing helpers.
 */
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildStarterConfig, resolveConfigPath } from '../config.mjs';
import { RELAY_PREFIX } from '../../shared/lib/constants.js';
import {
    availableMemoryGB,
    findTailscaleBinary,
    isPidAlive,
    pidFilePath,
    readPidFile,
} from '../platform.mjs';
import { atomicWriteFileSync, fetchJsonQuiet } from '../util.mjs';
import { discoverModels } from '../relay/models.mjs';
import {
    checkOptionalModulesReady,
    detectLocalBackends,
    formatHostForUrl,
    probeLocalEndpoint,
    probeLocalPainterEndpoint,
    probeLocalTtsEndpoint,
    resolvePainterProbeOptions,
    resolveProbeApiKey,
} from '../setup.mjs';
import { recommendModelsForMemory } from '../../shared/lib/recommended-models.js';
import { PROJECT_ROOT, loadCliConfig, parseCommandArgs } from './prompts.mjs';

const INIT_FLAGS = Object.freeze({
    force: { type: 'boolean' },
    'no-detect': { type: 'boolean' },
});

const DOCTOR_FLAGS = Object.freeze({
    port: { type: 'string' },
    json: { type: 'boolean' },
});

const STATUS_FLAGS = Object.freeze({
    port: { type: 'string' },
    json: { type: 'boolean' },
});

export function loopbackUrl(host, port, routePath = '') {
    return `http://${formatHostForUrl(host)}:${port}${routePath}`;
}

export function relayBusySummary(healthJson) {
    const d = healthJson || {};
    const tries = Number(d.triesInMemory) || 0;
    const localActive = Number(d.frontDoor?.active) || 0;
    const remoteActive = Number(d.remoteActive) || 0;
    const turnsActive = Number(d.turnsActive) || 0;
    const active = Math.max(localActive + remoteActive, turnsActive);
    const waiting = Number(d.frontDoor?.waiting) || 0;
    const painting = d.painterBusy ? 1 : 0;
    const switching = d.modelSwitching ? 1 : 0;
    return {
        tries,
        active,
        remoteActive,
        waiting,
        painting,
        switching,
        total: tries + active + waiting + painting + switching,
    };
}

export async function probeLlmBackend(cfg, { apiKey = '', timeoutMs = 2500 } = {}) {
    if (cfg?.kcpp?.backend === 'none') {
        return { running: false, loadedModel: null, disabled: true };
    }
    const key = apiKey || resolveProbeApiKey({
        currentCfg: cfg,
        backend: cfg.kcpp.backend,
        host: cfg.kcpp.host,
        port: cfg.kcpp.port,
    });
    const res = await probeLocalEndpoint({
        backend: cfg.kcpp.backend,
        host: cfg.kcpp.host,
        port: cfg.kcpp.port,
        apiKey: key,
        timeoutMs,
    });
    const loadedModel = cfg.kcpp.backend === 'openai-compat'
        ? (cfg.kcpp.model || res.activeModel || null)
        : (res.activeModel || null);
    return { running: res.ok, loadedModel };
}

export function discoverTailscaleHost(tsBin) {
    if (!tsBin) return '';
    try {
        const out = execFileSync(tsBin, ['status', '--json'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
        const data = JSON.parse(out);
        return String(data?.Self?.DNSName || '').replace(/\.$/, '').toLowerCase();
    } catch {
        return '';
    }
}

export function gateHostDriftWarning(cfg, tsHost) {
    const hosts = Array.isArray(cfg.gate.hosts) ? cfg.gate.hosts : [];
    if (!cfg.gate.enabled || !tsHost || !hosts.length) return '';
    if (hosts.some(h => String(h || '').trim().toLowerCase().replace(/:\d+$/, '') === tsHost)) return '';
    return `Tailscale hostname is "${tsHost}", but gate.hosts in ${cfg.configPath} lists [${hosts.join(', ')}]. Update gate.hosts (or set "hosts": [] for auto-discovery), restart Depart, and run "node bin/depart.mjs gate pair" to re-enroll Face ID.`;
}

export async function runInit(argv) {
    const { flags } = parseCommandArgs(argv, INIT_FLAGS);
    const target = resolveConfigPath({
        envConfigPath: flags.config || process.env.DEPART_CONFIG || '',
        projectRoot: PROJECT_ROOT,
    });
    if (fs.existsSync(target) && !flags.force) {
        console.error(`Config file already exists: ${target} (pass --force to overwrite).`);
        process.exit(1);
    }
    const starter = buildStarterConfig({ platform: process.platform });
    let detectedHit = null;
    if (!flags['no-detect']) {
        try {
            const scan = await detectLocalBackends({ timeoutMs: 600 });
            if (scan?.detected?.length) {
                detectedHit = scan.detected.find(d => d.ok) || scan.detected[0];
                starter.kcpp.backend = detectedHit.backend;
                starter.kcpp.host = detectedHit.host || '127.0.0.1';
                starter.kcpp.port = detectedHit.port;
                starter.kcpp.model = detectedHit.backend === 'openai-compat' ? (detectedHit.activeModel || '') : '';
            }
        } catch { /* non-fatal */ }
    }
    atomicWriteFileSync(target, JSON.stringify(starter, null, 2) + '\n', { mode: 0o600 });
    console.log(`Created ${target}`);
    if (detectedHit) {
        console.log(`Auto-detected ${detectedHit.label} on ${detectedHit.host}:${detectedHit.port}${detectedHit.activeModel ? ` (${detectedHit.activeModel})` : ''}.`);
    } else {
        console.log('No running local AI server detected yet (configured default KoboldCpp on 127.0.0.1:5011).');
    }
    console.log('Next steps:');
    console.log('  1. Start Depart: node bin/depart.mjs start --open');
    console.log('  2. Open Setup Local AI in your browser anytime to connect KoboldCpp, Ollama, LM Studio, or llama-server.');
    console.log('  3. Run "node bin/depart.mjs doctor" to inspect hardware and optional TTS/painting modules.');
}

export async function runDoctor(argv) {
    const { flags } = parseCommandArgs(argv, DOCTOR_FLAGS);
    const cfg = loadCliConfig(flags, { withPort: true });
    const freeGB = await availableMemoryGB();
    const totalGB = os.totalmem() / 1073741824;
    const models = discoverModels(cfg.modelsDir);
    const availableModels = models.filter(m => m.available);
    const llmProbe = await probeLlmBackend(cfg);
    const appProbe = await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, '/api/ping'), { timeoutMs: 2500 });
    const relayProbe = await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, `${RELAY_PREFIX}/health`), { timeoutMs: 2500 });
    const pidInfo = readPidFile(pidFilePath(cfg.dataRoot));
    const tsBin = findTailscaleBinary();
    const tsHost = tsBin ? discoverTailscaleHost(tsBin) : '';
    const hostDrift = gateHostDriftWarning(cfg, tsHost);
    const warnings = [...(cfg.configWarnings || []), ...(hostDrift ? [hostDrift] : [])];
    const optional = await checkOptionalModulesReady(cfg, {
        probeHttpTtsImpl: (t) => probeLocalTtsEndpoint(t),
        probeHttpPainterImpl: (p) => probeLocalPainterEndpoint({
            ...p,
            ...resolvePainterProbeOptions(cfg, p.provider, p.endpoint),
        }),
    });

    const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]) || 0;
    const report = {
        ok: warnings.length === 0 && nodeMajor >= 20,
        runtime: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            cpus: os.cpus()?.length || 0,
            totalMemoryGB: Number(totalGB.toFixed(1)),
            availableMemoryGB: freeGB !== null ? Number(freeGB.toFixed(1)) : null,
        },
        paths: {
            configExists: fs.existsSync(cfg.configPath),
            dataRootExists: fs.existsSync(cfg.dataRoot),
            modelsDirExists: fs.existsSync(cfg.modelsDir),
        },
        models: {
            discovered: models.length,
            available: availableModels.length,
        },
        koboldcpp: {
            backend: cfg.kcpp.backend,
            binaryFound: !!cfg.kcpp.binary,
            running: llmProbe.running,
            loadedModel: llmProbe.loadedModel,
            endpoint: cfg.kcpp.backend === 'none' ? '' : loopbackUrl(cfg.kcpp.host, cfg.kcpp.port),
        },
        remoteApi: {
            enabled: Boolean(cfg.api?.enabled),
            provider: cfg.api?.enabled ? cfg.api.provider : '',
            protocol: cfg.api?.enabled ? cfg.api.protocol : '',
            model: cfg.api?.enabled ? (cfg.api.model || '') : '',
            helperModel: cfg.api?.enabled ? (cfg.api.helperModel || '') : '',
            storyRoute: cfg.api?.storyRoute || 'local',
            helperRoute: cfg.api?.helperRoute || 'local',
            remoteTries: cfg.api?.remoteTries || 'auto',
            isPrivateEndpoint: Boolean(cfg.api?.isPrivateEndpoint),
            privateHostsCount: Array.isArray(cfg.api?.privateHosts) ? cfg.api.privateHosts.length : 0,
        },
        server: {
            running: appProbe.ok,
            pid: pidInfo && isPidAlive(pidInfo.pid) ? pidInfo.pid : null,
            endpoint: loopbackUrl(cfg.host, cfg.port),
            frontDoorListening: !!relayProbe.json?.frontDoor?.listening,
            triesInMemory: Number(relayProbe.json?.triesInMemory || 0),
        },
        optionalModules: {
            ttsBackend: optional.ttsBackend,
            ttsReady: optional.ttsReady,
            painterProvider: optional.painterProvider,
            painterReady: optional.painterReady,
            tailscaleFound: !!tsBin,
            tailscaleHost: tsHost || null,
        },
        warnings,
    };

    if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }

    const llmLabel = cfg.kcpp.backend === 'openai-compat' ? 'Local LLM' : 'KoboldCpp';
    const rec = recommendModelsForMemory(report.runtime.totalMemoryGB, {
        backend: cfg.kcpp.backend,
        platform: report.runtime.platform,
        arch: report.runtime.arch,
    });
    console.log('Depart Doctor (by Cantos AI)');
    console.log('------------------------------------------------------------');
    console.log(`OS / Runtime   : ${report.runtime.platform}/${report.runtime.arch} | Node ${report.runtime.node} | ${report.runtime.cpus} CPUs`);
    console.log(`Memory         : ${report.runtime.availableMemoryGB ?? '?'} GB available / ${report.runtime.totalMemoryGB} GB total`);
    console.log(`Config         : ${cfg.configPath} (${report.paths.configExists ? 'found' : 'using defaults'})`);
    console.log(`Data root      : ${cfg.dataRoot} (${report.paths.dataRootExists ? 'ready' : 'will be created on start'})`);
    console.log(`Models folder  : ${cfg.modelsDir} (${report.models.available}/${report.models.discovered} .gguf ready)`);
    if (cfg.kcpp.backend === 'koboldcpp' && report.models.available === 0 && !report.koboldcpp.loadedModel && rec.primary) {
        console.log(`Model tip      : No .gguf models yet. Recommended for ${report.runtime.totalMemoryGB} GB RAM: ${rec.primary.label} (${rec.primary.quant}, ~${rec.primary.sizeGB} GB) — see ${report.server.endpoint}/help#models`);
    }
    console.log(`LLM Backend    : ${cfg.kcpp.backend}`);
    if (cfg.kcpp.backend !== 'none') {
        console.log(`${llmLabel.padEnd(14)} : ${report.koboldcpp.running ? `RUNNING (${report.koboldcpp.loadedModel || 'connected'})` : (cfg.kcpp.backend === 'koboldcpp' ? (report.koboldcpp.binaryFound ? 'installed (stopped)' : 'not found yet — run "node bin/depart.mjs setup" or Setup Local AI in browser') : 'not reachable yet')} [${report.koboldcpp.endpoint}]`);
    }
    if (report.remoteApi.enabled) {
        const helperInfo = report.remoteApi.helperRoute === 'api'
            ? `helpers=${report.remoteApi.helperModel || report.remoteApi.model || 'unset'}`
            : 'helpers=local';
        console.log(`Remote API     : ENABLED (${report.remoteApi.provider}/${report.remoteApi.protocol}, story=${report.remoteApi.storyRoute === 'api' ? (report.remoteApi.model || 'unset') : 'local'}, ${helperInfo})`);
    }
    const serverDetail = cfg.kcpp.backend === 'none'
        ? `pid=${report.server.pid ?? '?'}, mode=API-only, tries=${report.server.triesInMemory}`
        : `pid=${report.server.pid ?? '?'}, frontDoor=${report.server.frontDoorListening ? 'UP' : 'DOWN'}, tries=${report.server.triesInMemory}`;
    console.log(`Depart server  : ${report.server.running ? `RUNNING (${serverDetail})` : 'stopped'} [${report.server.endpoint}]`);
    console.log(`Optional TTS   : ${report.optionalModules.ttsReady ? `ready (${cfg.tts.backend})` : `not configured (optional — set up anytime at ${report.server.endpoint}/help?step=voices#setup)`}`);
    console.log(`Optional Paint : ${report.optionalModules.painterReady ? `ready (${cfg.painter.provider})` : `not configured (optional — set up anytime at ${report.server.endpoint}/help?step=painting#setup)`}`);
    console.log(`Remote Gate    : ${cfg.gate.enabled ? (report.optionalModules.tailscaleFound ? `enabled (${report.optionalModules.tailscaleHost || 'Tailscale ready'})` : 'enabled (Tailscale CLI not found)') : 'not configured (optional — only needed for phone/tablet access)'}`);
    if (report.warnings.length) {
        console.log('Config warnings:');
        for (const w of report.warnings) console.log(`  - ${w}`);
    }
}

export async function runStatus(argv) {
    const { flags } = parseCommandArgs(argv, STATUS_FLAGS);
    const cfg = loadCliConfig(flags, { withPort: true });
    const pidInfo = readPidFile(pidFilePath(cfg.dataRoot));
    const pidAlive = !!(pidInfo && isPidAlive(pidInfo.pid));
    const ping = await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, '/api/ping'), { timeoutMs: 2000 });
    const health = ping.ok
        ? await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, `${RELAY_PREFIX}/health`), { timeoutMs: 2000 })
        : { ok: false, status: 0, json: null };
    const llm = await probeLlmBackend(cfg);

    const status = {
        running: ping.ok,
        endpoint: loopbackUrl(cfg.host, cfg.port),
        pid: pidAlive ? pidInfo.pid : null,
        startedAt: pidAlive ? (pidInfo.startedAt || null) : null,
        backend: health.json?.backend || cfg.kcpp.backend,
        llmRunning: llm.running,
        loadedModel: llm.loadedModel,
        remoteApi: health.json?.routing?.apiEnabled ? {
            provider: health.json.routing.provider,
            model: health.json.routing.model,
            storyRoute: health.json.routing.storyRoute,
            helperRoute: health.json.routing.helperRoute,
        } : (cfg.api?.enabled ? {
            provider: cfg.api.provider,
            model: cfg.api.model,
            storyRoute: cfg.api.storyRoute,
            helperRoute: cfg.api.helperRoute,
        } : null),
        frontDoorListening: !!health.json?.frontDoor?.listening,
        activeRequests: Math.max(
            (Number(health.json?.frontDoor?.active) || 0) + (Number(health.json?.remoteActive) || 0),
            Number(health.json?.turnsActive) || 0,
        ),
        triesInMemory: Number(health.json?.triesInMemory || 0),
        painterAvailable: !!health.json?.painterAvailable,
    };

    if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
    } else if (status.running) {
        console.log(`Depart is RUNNING at ${status.endpoint}${status.pid ? ` (PID ${status.pid})` : ''}`);
        if (status.backend === 'none') {
            console.log(`  Backend    : Remote API (${status.remoteApi?.provider || 'unconfigured'}: ${status.remoteApi?.model || 'model not set'})`);
            console.log(`  Activity   : active=${status.activeRequests}, tries=${status.triesInMemory}`);
        } else {
            console.log(`  Backend    : ${status.backend} (${status.llmRunning ? (status.loadedModel || 'connected') : 'offline'})${status.remoteApi ? ` + Remote API (${status.remoteApi.provider}: story=${status.remoteApi.storyRoute}, helpers=${status.remoteApi.helperRoute})` : ''}`);
            console.log(`  Front door : ${status.frontDoorListening ? 'UP' : 'DOWN'} (active=${status.activeRequests}, tries=${status.triesInMemory})`);
        }
    } else {
        console.log(`Depart is STOPPED (${status.endpoint})`);
    }
    if (!status.running) process.exit(3);
}
