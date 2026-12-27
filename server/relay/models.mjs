/**
 * Story model discovery and async switching for KoboldCpp admin mode.
 *
 * Models are discovered automatically from `<modelsDir>` (single .gguf files or split
 * -00001-of-NNNNN.gguf sets, skipping hidden/system folders like zimage and kcpp-admin).
 * Switching writes a .kcpps config into kcpp-admin and delegates the actual unload/reload
 * to engine.swapModel() so it shares the same front-door queue and mutex as painting.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommendedCpuThreads } from '../platform.mjs';
import { safeErrMsg } from '../story-files.mjs';
import { atomicWriteFileSync } from '../util.mjs';
import { slugifyId } from '../../shared/lib/text.js';
import { createModelProfileStore } from './model-profiles.mjs';
import { tenantContext } from './tenant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODELS_DIR = path.resolve(HERE, '..', '..', 'models');
const DEFAULT_ADMIN_DIR = path.join(MODELS_DIR, 'kcpp-admin');
const BREAKER_CACHE_MAX = 2000;
const DISCOVER_CACHE_TTL_MS = 3000;
const DISCOVER_CACHE_MAX = 16;
const discoverCache = new Map();

const LAUNCH_INT_KEYS = [
    ['contextsize', 'contextSize', 1],
    ['gpulayers', 'gpuLayers', 0],
    ['threads', 'threads', 1],
    ['batchsize', 'batchSize', 1],
    ['defaultgenamt', 'defaultGenAmt', 1],
];

function normalizeLaunchOptions(src) {
    const out = {};
    if (!src || typeof src !== 'object') return out;
    for (const [kcppKey, camelKey, minVal] of LAUNCH_INT_KEYS) {
        const raw = src[kcppKey] !== undefined ? src[kcppKey] : src[camelKey];
        if (Number.isInteger(raw) && raw >= minVal) out[kcppKey] = raw;
    }
    const mlock = src.usemlock !== undefined ? src.usemlock : src.useMlock;
    if (typeof mlock === 'boolean') out.usemlock = mlock;
    return out;
}

function readDirStamp(dir) {
    try {
        const st = fs.statSync(dir, { bigint: true });
        return `${st.ino}:${st.mtimeNs}`;
    } catch {
        return '';
    }
}

function dirStampsMatch(dirStamps) {
    for (const [dir, stamp] of dirStamps) {
        if (!stamp || readDirStamp(dir) !== stamp) return false;
    }
    return true;
}

function defaultSharedLaunch() {
    return {
        contextsize: 32768,
        gpulayers: process.platform === 'darwin' ? 99 : -1,
        threads: recommendedCpuThreads(),
        batchsize: 512,
        defaultgenamt: 2048,
        usemlock: process.platform === 'darwin',
        quiet: true,
    };
}

const SKIP_DIRS = new Set(['kcpp-admin', 'zimage', 'image_models']);
const SPLIT_RE = /-(\d{5})-of-(\d{5})(\.gguf)$/i;
const MIN_MODEL_BYTES = 1024 * 1024;
const SAFE_CONFIG = /^[a-z0-9][a-z0-9._-]{0,80}\.kcpps$/i;

/** Returns every file belonging to `modelPath` (1 file for normal GGUF, N files for split GGUF). */
export function modelParts(modelPath) {
    if (!modelPath) return [];
    const m = SPLIT_RE.exec(modelPath);
    if (!m) return [modelPath];
    const total = Number(m[2]);
    if (!total || total < 1) return [modelPath];
    const parts = [];
    for (let i = 1; i <= total; i++) {
        parts.push(modelPath.replace(SPLIT_RE, `-${String(i).padStart(5, '0')}-of-${m[2]}${m[3]}`));
    }
    return parts;
}

function ggufStem(filePath) {
    return path.basename(String(filePath || '')).replace(/\.gguf$/i, '');
}

/** Stable slug id from a GGUF filename stem (strips split suffix). */
export function modelId(filePath) {
    const stem = ggufStem(filePath).replace(/-(\d{5})-of-(\d{5})$/i, '');
    return slugifyId(stem, { fallback: 'model', maxLen: 64 });
}

/** Human-readable label and quant detail from a GGUF stem (e.g. "Qwen4-35B-A3B-UD-Q4_K_XL" -> name + quant). */
export function formatModelName(filePath) {
    const stem = ggufStem(filePath).replace(/-(\d{5})-of-(\d{5})$/i, '');
    const quantMatch = stem.match(/-(UD-Q\d[^\s-]*|IQ\d[^\s-]*|Q\d[^\s-]*|BF16|F16|F32|MXFP4[^\s-]*)$/i);
    const quant = quantMatch ? quantMatch[1] : '';
    const base = (quantMatch ? stem.slice(0, quantMatch.index) : stem).replace(/[-_]+/g, ' ').trim();
    return { name: base || stem, quant };
}

/** Scans `modelsDir` (up to depth 3) for single and split .gguf models (with short TTL + dir-mtime cache). */
export function discoverModels(modelsDir = MODELS_DIR, { fresh = false } = {}) {
    if (!modelsDir) return [];
    const cacheKey = path.resolve(modelsDir);
    if (!fs.existsSync(modelsDir)) {
        discoverCache.delete(cacheKey);
        return [];
    }
    if (!fresh) {
        const hit = discoverCache.get(cacheKey);
        if (hit && Date.now() - hit.at < DISCOVER_CACHE_TTL_MS && dirStampsMatch(hit.dirStamps)) {
            return hit.items.map(m => ({ ...m }));
        }
    }

    const found = [];
    const dirStamps = [];

    function walk(dir, depth) {
        const stamp = readDirStamp(dir);
        if (stamp) dirStamps.push([dir, stamp]);
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
            if (ent.name.startsWith('.')) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (depth === 0 && SKIP_DIRS.has(ent.name)) continue;
                if (depth < 3) walk(full, depth + 1);
                continue;
            }
            if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.gguf')) continue;
            // Skip mmproj / vision adapters (not standalone story models).
            if (/mmproj/i.test(ent.name)) continue;
            const split = SPLIT_RE.exec(ent.name);
            // For split GGUFs, only register part 1; all parts are checked via modelParts().
            if (split && Number(split[1]) !== 1) continue;
            const parts = modelParts(full);
            let available = true;
            let bytes = 0;
            for (const p of parts) {
                try {
                    const st = fs.statSync(p);
                    if (st.size <= MIN_MODEL_BYTES) { available = false; break; }
                    bytes += st.size;
                } catch {
                    available = false;
                    break;
                }
            }
            const id = modelId(full);
            const { name, quant } = formatModelName(full);
            found.push({
                id,
                name,
                quant,
                config: `depart-${id}.kcpps`,
                model: full,
                available,
                sizeGB: available ? Math.round(bytes / 1e9) : null,
            });
        }
    }

    walk(modelsDir, 0);
    if (discoverCache.size >= DISCOVER_CACHE_MAX && !discoverCache.has(cacheKey)) {
        discoverCache.delete(discoverCache.keys().next().value);
    }
    discoverCache.set(cacheKey, { at: Date.now(), dirStamps, items: found });
    return found.map(m => ({ ...m }));
}

/** Scores how specifically KoboldCpp's reported model name matches this catalog entry (higher wins). */
function loadedMatchScore(loadedName, entry) {
    if (!loadedName) return 0;
    const reported = String(loadedName).toLowerCase();
    const reportedCore = reported.replace(/^koboldcpp\//i, '').replace(/\.gguf$/i, '').replace(/-(\d{5})-of-(\d{5})$/i, '');
    const stem = ggufStem(entry.model).toLowerCase();
    const baseStem = stem.replace(/-(\d{5})-of-(\d{5})$/i, '');
    if (reportedCore === stem || reportedCore === baseStem) return 10000 + stem.length;
    if (reported.includes(stem)) return 1000 + stem.length;
    if (baseStem.length >= 6 && reported.includes(baseStem)) return 100 + baseStem.length;
    return 0;
}

export function createModelSwitch({
    engine = null,
    llm = null,
    backend = 'koboldcpp',
    modelsDir = MODELS_DIR,
    adminDir = DEFAULT_ADMIN_DIR,
    launchDefaults = null,
    modelProfilesPath = '',
    minFreeGB = 10,
    onSwitched = () => {},
    log = () => {},
    timing = {},
} = {}) {
    const hasLocal = Boolean(engine && backend !== 'none');
    const canSwitchBackend = hasLocal && (engine?.capabilities ? engine.capabilities.canSwitch : backend !== 'openai-compat');
    const supportsNameBreakers = hasLocal && (engine?.capabilities ? engine.capabilities.supportsNameBreakers : backend !== 'openai-compat');
    const fallbackProfiles = engine?.resolveCapabilities ? null : createModelProfileStore(modelProfilesPath);
    const sharedLaunch = { ...defaultSharedLaunch(), ...normalizeLaunchOptions(launchDefaults) };
    let state = {
        switching: false,
        target: '',
        targetName: '',
        phase: 'idle', // idle | queued | waiting-for-turn | unloading | loading | restoring | done | failed
        error: '',
        startedAt: 0,
        endedAt: 0,
    };

    const catalog = () => discoverModels(modelsDir);

    function configFor(id) {
        const m = catalog().find(x => x.id === id);
        return m ? m.config : 'initial_model';
    }

    function writeConfig(entry) {
        if (!adminDir || !fs.existsSync(adminDir)) {
            throw new Error("KoboldCpp's admin directory isn't there, so models can't be switched");
        }
        if (!SAFE_CONFIG.test(entry.config)) throw new Error('Invalid config filename');
        const target = path.join(adminDir, entry.config);
        const capArgs = { modelName: ggufStem(entry.model), profilePath: modelProfilesPath };
        const caps = engine?.resolveCapabilities
            ? engine.resolveCapabilities(capArgs)
            : fallbackProfiles.resolveCapabilities(capArgs);
        const overrides = normalizeLaunchOptions(caps.launch);
        const body = { ...sharedLaunch, ...overrides, model_param: entry.model, nomodel: false };
        atomicWriteFileSync(target, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
        return entry.config;
    }

    async function detectCurrent(items = catalog()) {
        if (!hasLocal) return { id: '', loadedName: '', loaded: false };
        const reported = await engine.modelName().catch(() => null);
        const loadedName = typeof reported === 'string' ? reported : '';
        if (!loadedName || !engine.isLoaded(loadedName)) return { id: '', loadedName, loaded: false };
        let hit = null;
        let bestScore = 0;
        for (const m of items) {
            const score = loadedMatchScore(loadedName, m);
            if (score > bestScore) { bestScore = score; hit = m; }
        }
        return { id: hit ? hit.id : '', loadedName, loaded: true };
    }

    async function currentCapabilities(items = catalog()) {
        const cur = await detectCurrent(items);
        if (!cur.loaded) return { ...cur, capabilities: null, nCtx: 0 };
        const props = typeof engine.modelProps === 'function'
            ? await engine.modelProps(cur.loadedName).catch(() => null)
            : null;
        const nCtx = Number(props?.default_generation_settings?.n_ctx || props?.n_ctx || 0);
        const capArgs = {
            modelName: cur.loadedName,
            chatTemplate: typeof props?.chat_template === 'string' ? props.chat_template : '',
            nCtx,
            profilePath: modelProfilesPath,
        };
        const capabilities = engine?.resolveCapabilities
            ? engine.resolveCapabilities(capArgs)
            : fallbackProfiles.resolveCapabilities(capArgs);
        return { ...cur, capabilities, nCtx };
    }

    async function list() {
        if (!hasLocal) {
            return {
                backend: 'none',
                canSwitch: false,
                models: [],
                current: '',
                loadedName: '',
                capabilities: null,
                switching: false,
                target: '',
                targetName: '',
                phase: 'idle',
                error: '',
                startedAt: 0,
                endedAt: 0,
            };
        }
        const items = canSwitchBackend ? catalog() : [];
        const { id: activeId, loadedName, loaded, capabilities, nCtx } = await currentCapabilities(items);
        let models = items.map((m) => ({
            id: m.id,
            name: m.name,
            quant: m.quant,
            available: m.available,
            active: loaded && activeId === m.id,
            ...(m.sizeGB !== null ? { sizeGB: m.sizeGB } : {}),
        }));
        let current = activeId;
        if (!canSwitchBackend) {
            const serverModels = typeof engine.listServerModels === 'function'
                ? await engine.listServerModels().catch(() => [])
                : [];
            models = serverModels.map((m) => ({
                id: m.id,
                name: m.name,
                quant: '',
                available: true,
                active: loaded && m.id === loadedName,
            }));
            if (loaded && !models.some(m => m.active)) {
                models.unshift({ id: loadedName, name: loadedName, quant: '', available: true, active: true });
            }
            current = loaded ? loadedName : '';
        } else if (loaded && !activeId) {
            models.unshift({ id: 'other', name: loadedName, quant: '', available: true, active: true });
        }
        const canSwitch = canSwitchBackend && !!adminDir && fs.existsSync(adminDir);
        return {
            backend,
            canSwitch,
            models,
            current,
            loadedName,
            capabilities,
            ...(nCtx ? { nCtx } : {}),
            switching: state.switching,
            target: state.target,
            targetName: state.targetName,
            phase: state.phase,
            error: state.error,
            startedAt: state.startedAt,
            endedAt: state.endedAt,
        };
    }

    let starting = false;
    const breakerCache = new Map();
    let bosIds = null;

    async function kcppJson(pathname, body) {
        const reply = await engine.kcppPost(pathname, body, { timeout: 10000 });
        if (!reply.ok) throw new Error(`${pathname} ${reply.status}`);
        return reply.json;
    }

    async function kcppTokens(text) {
        if (bosIds === null) {
            const empty = await kcppJson('/api/extra/tokencount', { prompt: '' });
            bosIds = Array.isArray(empty?.ids) ? empty.ids : [];
        }
        const data = await kcppJson('/api/extra/tokencount', { prompt: text });
        const ids = Array.isArray(data?.ids) ? data.ids : [];
        return bosIds.length && bosIds.every((id, i) => ids[i] === id) ? ids.slice(bosIds.length) : ids;
    }

    async function wordBreakers(word, cache = true, user = 'default-user') {
        const owner = String(user || 'default-user');
        const cacheKey = `${owner}\0${crypto.createHash('sha256').update(String(word)).digest('hex')}`;
        if (cache && breakerCache.has(cacheKey)) return breakerCache.get(cacheKey);
        const ids = await kcppTokens(word);
        const out = [];
        for (let k = 1; k < ids.length && k < 6; k++) {
            const data = await kcppJson('/api/extra/detokenize', { ids: ids.slice(0, k) });
            const piece = String(data?.result ?? '');
            if (piece && word.startsWith(piece)) out.push(piece);
        }
        if (!cache) return out;
        // Enforce per-user bound so one account cannot evict another account's cached breakers.
        const userPrefix = `${owner}\0`;
        const perUserCap = Math.max(64, Math.floor(BREAKER_CACHE_MAX / 4));
        let userKeys = [];
        for (const k of breakerCache.keys()) {
            if (k.startsWith(userPrefix)) userKeys.push(k);
        }
        while (userKeys.length >= perUserCap) {
            breakerCache.delete(userKeys.shift());
        }
        if (breakerCache.size >= BREAKER_CACHE_MAX) breakerCache.delete(breakerCache.keys().next().value);
        breakerCache.set(cacheKey, out);
        return out;
    }

    function clearBreakerCache() {
        bosIds = null;
        breakerCache.clear();
    }

    function clearBreakerCacheForUser(user) {
        const prefix = `${String(user || '')}\0`;
        if (prefix === '\0') return;
        for (const k of [...breakerCache.keys()]) {
            if (k.startsWith(prefix)) breakerCache.delete(k);
        }
    }
    /**
     * Kicks off an async model switch and returns immediately so phone sleep / Tailscale drops
     * never fail the switch. Clients poll GET /models while `switching` is true.
     */
    async function startSwitch(id) {
        if (!canSwitchBackend) {
            throw new Error('Model switching inside Depart requires KoboldCpp admin mode. Switch models in your local server or update config.local.json.');
        }
        const items = discoverModels(modelsDir, { fresh: true });
        const entry = items.find(m => m.id === id);
        if (!entry) throw new Error(`There's no model called ${id}`);
        if (!entry.available) throw new Error(`${entry.name} is missing part of its files on this host`);
        if (state.switching || starting) throw new Error(`Already switching to ${state.targetName || state.target || entry.name}`);

        starting = true;
        let activeId, loaded;
        try {
            ({ id: activeId, loaded } = await detectCurrent(items));
            if (loaded && activeId === id) {
                return { ok: true, alreadyActive: true, id, switching: false, message: `${entry.name} is already active.` };
            }

            const configName = writeConfig(entry);
            state = {
                switching: true,
                target: entry.id,
                targetName: entry.name,
                phase: engine.busy ? 'queued' : 'waiting-for-turn',
                error: '',
                startedAt: Date.now(),
                endedAt: 0,
            };
            log(`Model switch queued: ${entry.name} (${configName})`);

            engine.swapModel(configName, {
                minFreeGB,
                loadTimeoutMs: timing.load,
                memWaitMs: timing.memWait,
                onPhase: (phase) => { state.phase = phase; },
            }).then(() => {
                state.switching = false;
                state.phase = 'done';
                state.endedAt = Date.now();
                clearBreakerCache();
                log(`Model switch finished: ${entry.name}`);
                try { onSwitched(entry); } catch { /* ignore */ }
            }, (error) => {
                state.switching = false;
                state.phase = 'failed';
                state.error = String(error?.message || error);
                state.endedAt = Date.now();
                log(`Model switch failed (${entry.name}): ${state.error}`);
            });

            return { ok: true, id: entry.id, name: entry.name, switching: true, phase: state.phase };
        } finally {
            starting = false;
        }
    }

    /** Ensures the .kcpps file exists for a catalogued model id and returns its filename (or 'initial_model'). */
    function ensureConfig(id) {
        const m = catalog().find(x => x.id === id);
        return m ? writeConfig(m) : 'initial_model';
    }

    function registerRoutes(router, { userKey = (req) => String(req.user?.profile?.handle || 'default-user'), requireAdmin = null } = {}) {
        const adminGuard = typeof requireAdmin === 'function'
            ? requireAdmin
            : ((req, res, next) => (tenantContext(req).isAdmin
                ? next()
                : res.status(403).json({ error: 'Admin permission required.' })));
        router.get('/models', async (request, response) => {
            try {
                const data = await list();
                const { isAdmin } = tenantContext(request);
                const routing = llm ? llm.getStatus({ isAdmin }) : null;
                const remoteActive = Boolean(routing?.apiEnabled && routing.storyRoute === 'api');
                const effectiveNCtx = remoteActive
                    ? (routing.effectiveContext || routing.maxContext || 32768)
                    : (data.nCtx || 0);
                response.json({
                    ...data,
                    ...(effectiveNCtx ? { nCtx: effectiveNCtx } : {}),
                    ...(remoteActive && !hasLocal ? {
                        current: routing.model || '',
                        loadedName: routing.model || '',
                        capabilities: {
                            promptFormat: 'remote-api',
                            label: routing.providerLabel || 'Remote API',
                            chatCompletions: true,
                            kvBorrow: false,
                            nCtx: effectiveNCtx,
                        },
                    } : {}),
                    ...(routing ? { routing } : {}),
                    canSwitch: isAdmin && data.canSwitch,
                    error: isAdmin ? data.error : (data.error ? 'Model switch failed on the host.' : ''),
                });
            } catch (error) {
                response.status(500).json({ error: safeErrMsg(error, 'Could not list models') });
            }
        });
        router.post('/models/switch', adminGuard, async (request, response) => {
            const id = String(request.body?.model || '');
            if (!id) return response.status(400).json({ error: 'which model? pass "model"' });
            try {
                const result = await startSwitch(id);
                response.status(result.switching ? 202 : 200).json(result);
            } catch (error) {
                console.warn('[depart-relay] Model switch refused:', error.message);
                response.status(409).json({ error: error.message });
            }
        });
        router.post('/name-breakers', async (request, response) => {
            const body = request.body || {};
            const privateTry = body.privateTry === true || request.headers['x-depart-try'] === '1';
            const names = Array.isArray(body.names)
                ? body.names.filter(n => typeof n === 'string' && /^[\p{L}][\p{L}’'-]{1,30}$/u.test(n)).slice(0, 60)
                : [];
            if (!names.length || !supportsNameBreakers) return response.json({ breakers: [] });
            if (llm) {
                const route = llm.resolve('story', { isTry: privateTry });
                if (!route.ok || route.isRemote) return response.json({ breakers: [] });
            }
            if (privateTry) {
                try {
                    const perf = await engine.perf({ timeout: 2500 });
                    if (!perf.ok || !perf.json?.quiet) return response.json({ breakers: [] });
                } catch {
                    return response.json({ breakers: [] });
                }
            }
            const user = userKey(request);
            const breakers = [];
            try {
                for (const name of names) {
                    for (const variant of [` ${name}`, name]) {
                        for (const piece of await wordBreakers(variant, !privateTry, user)) {
                            if (!breakers.includes(piece)) breakers.push(piece);
                        }
                    }
                }
            } catch (error) {
                return response.json({ breakers, error: String(error?.message || error) });
            }
            response.json({ breakers });
        });
    }

    return { list, startSwitch, configFor, ensureConfig, detectCurrent, currentCapabilities, registerRoutes, clearBreakerCache, clearBreakerCacheForUser, get busy() { return state.switching; } };
}
