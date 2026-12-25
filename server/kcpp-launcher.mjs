/**
 * Shared KoboldCpp model selection, startup-log stage parsing, and process launcher.
 * Used by both CLI (`depart start`) and the Guided Setup `POST /api/setup/start-engine` route
 * so launch flags, password files, and Windows console-hiding behavior stay identical.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, safeMkdirSync, spawnWithLogFile } from './platform.mjs';
import { discoverModels } from './relay/models.mjs';
import { loadModelProfiles } from './relay/model-profiles.mjs';

/** Reads an existing non-symlink secret file or atomically generates a 0600 hex secret. */
function ensureSecretFile(filePath, bytes = 24) {
    try {
        const st = fs.lstatSync(filePath);
        if (st.isFile() && !st.isSymbolicLink()) {
            const raw = fs.readFileSync(filePath, 'utf8').trim();
            if (raw) return raw;
        }
    } catch { /* create below */ }
    const val = crypto.randomBytes(bytes).toString('hex');
    safeMkdirSync(path.dirname(filePath), { mode: 0o700 });
    atomicWriteFileSync(filePath, `${val}\n`, { mode: 0o600 });
    return val;
}

/** Picks the best configured or discovered `.gguf` story model inside `cfg.modelsDir`. */
export function chooseDefaultModel(cfg) {
    if (cfg.kcpp.defaultModel && fs.existsSync(cfg.kcpp.defaultModel)) return cfg.kcpp.defaultModel;
    const catalog = discoverModels(cfg.modelsDir).filter(m => m.available);
    const profiles = loadModelProfiles(cfg.profiles?.modelProfilesPath);
    const pref = String(cfg.kcpp.defaultModel || profiles?.defaultModel || '').trim();
    if (pref) {
        const exact = path.isAbsolute(pref) ? pref : path.join(cfg.modelsDir, pref);
        if (fs.existsSync(exact)) return exact;
        const lower = pref.toLowerCase();
        const hit = catalog.find(m => m.id === lower || path.basename(m.model).toLowerCase() === lower || m.name.toLowerCase().includes(lower));
        if (hit) return hit.model;
    }
    return catalog[0]?.model || '';
}

/** Maps newly appended KoboldCpp log lines to a user-facing startup stage and percentage. */
export function detectKcppStartupStage(logText) {
    const text = String(logText || '');
    if (/Starting Kobold API|Please connect to custom endpoint|Load Text Model OK:\s*True/i.test(text)) {
        return { pct: 92, label: 'Starting local AI API...' };
    }
    if (/sched_reserve|Flash Attention|compute buffer size|kv_cache|llama_kv_cache/i.test(text)) {
        return { pct: 74, label: 'Allocating context & GPU buffers...' };
    }
    if (/llm_load_tensors|load_tensors|offloaded|CUDA0|Vulkan|Metal|ggml_cuda|Loading model/i.test(text)) {
        return { pct: 46, label: 'Loading model weights into GPU/RAM...' };
    }
    if (/Welcome to KoboldCpp|Attempting to use|Initializing|koboldcpp/i.test(text)) {
        return { pct: 22, label: 'Initializing KoboldCpp engine...' };
    }
    return { pct: 10, label: 'Unpacking KoboldCpp runtime...' };
}

/** Safely reads a trailing UTF-8 slice of a log file starting from `startByte`. */
export function readFileSliceUtf8(filePath, startByte = 0, maxBytes = 65536) {
    try {
        const st = fs.statSync(filePath);
        if (st.size <= startByte) return '';
        const avail = st.size - startByte;
        const readLen = Math.min(avail, maxBytes);
        const offset = avail > maxBytes ? st.size - readLen : startByte;
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(filePath, 'r');
        try {
            const n = fs.readSync(fd, buf, 0, readLen, offset);
            return buf.subarray(0, n).toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return '';
    }
}

/**
 * Spawns the trusted configured KoboldCpp binary in quiet admin mode with scoped secrets.
 * Never accepts untrusted binary/model paths — derives everything from resolved `cfg`.
 */
export function spawnManagedKoboldCpp(cfg, {
    gguf = '',
    apiPassword = '',
    adminPassword = '',
    detach = process.platform !== 'win32',
} = {}) {
    const modelPath = gguf || chooseDefaultModel(cfg);
    if (!cfg?.kcpp?.binary || !modelPath) {
        throw new Error('KoboldCpp binary or story model (.gguf) is missing.');
    }
    safeMkdirSync(cfg.dataRoot, { mode: 0o700 });
    safeMkdirSync(cfg.kcpp.adminDir, { mode: 0o700 });
    const kcppTmp = path.join(cfg.modelsDir, 'kcpp-tmp');
    safeMkdirSync(kcppTmp, { mode: 0o700 });

    const effectiveAdminPw = adminPassword || ensureSecretFile(cfg.kcpp.adminPasswordFile);
    const effectiveApiPw = apiPassword || cfg.kcpp.apiKey || ensureSecretFile(cfg.kcpp.passwordFile);

    const kcppArgs = [
        '--model', modelPath,
        '--contextsize', String(cfg.kcpp.contextSize),
        '--gpulayers', String(cfg.kcpp.gpuLayers),
        '--threads', String(cfg.kcpp.threads),
        '--port', String(cfg.kcpp.port),
        '--host', cfg.kcpp.host,
        '--batchsize', String(cfg.kcpp.batchSize),
        '--defaultgenamt', String(cfg.kcpp.defaultGenAmt),
        ...(cfg.kcpp.useMlock ? ['--usemlock'] : []),
        '--skiplauncher',
        '--quiet',
        '--admin',
        '--admindir', cfg.kcpp.adminDir,
    ];

    let logStartOffset = 0;
    try { logStartOffset = fs.statSync(cfg.logFile).size; } catch { logStartOffset = 0; }

    const proc = spawnWithLogFile(cfg.kcpp.binary, kcppArgs, {
        logFile: cfg.logFile,
        cwd: cfg.modelsDir,
        detached: detach,
        windowsHide: true,
        env: {
            ...process.env,
            KCPP_ADMINPASSWORD: effectiveAdminPw,
            KCPP_PASSWORD: effectiveApiPw,
            TMPDIR: kcppTmp,
            TEMP: kcppTmp,
            TMP: kcppTmp,
        },
    });
    if (detach) proc.unref();

    return {
        proc,
        modelPath,
        modelBase: path.basename(modelPath),
        logStartOffset,
        detached: detach,
        apiPassword: effectiveApiPw,
        adminPassword: effectiveAdminPw,
    };
}
