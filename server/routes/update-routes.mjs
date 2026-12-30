/**
 * On-demand & Opt-In Daily Update API (/api/update/*):
 *   - GET  /api/update/status       (100% local/offline; never connects to GitHub)
 *   - POST /api/update/preferences  (admin opt-in daily auto-check toggle, OFF by default)
 *   - POST /api/update/check        (admin-triggered outbound GitHub check + patch notes)
 *   - POST /api/update/apply        (admin-confirmed transactional apply + warm restart)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import { buildStarterConfig } from '../config.mjs';
import { isRelayBusy } from '../setup-probe.mjs';
import {
    DEFAULT_UPDATE_REPO_URL,
    PublicUpdateError,
    applyUpdate,
    checkForUpdates,
    readInstalledState,
    writeInstalledState,
} from '../updater.mjs';
import { atomicWriteFileSync, readJsonObjectSync } from '../util.mjs';

const PLAN_TTL_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_COOLDOWN_MS = 5000;

export function registerUpdateRoutes(app, {
    requireAdmin, getConfig, setConfig, getRelay, projectRoot,
    updateFetch = null, onRestart = null, adminOpLock = null, bootId = '',
    autoCheckDelayMs = 5000, autoCheckCadenceMs = DAY_MS, checkCooldownMs = CHECK_COOLDOWN_MS,
    log = () => {},
}) {
    const plans = new Map();
    let applying = false, closed = false;
    let lastCheckedAtMem = '', cached = null, cachedPlanId = '', cachedFromAuto = false;
    let lastManualCheckAt = 0;
    let inFlightCheck = null, autoCheckCtl = null;
    let bootTimer = null, pollTimer = null;

    const prunePlans = () => {
        const now = Date.now();
        for (const [id, p] of plans) if ((now - p.createdAt) > PLAN_TTL_MS) plans.delete(id);
        while (plans.size > 8) plans.delete(plans.keys().next().value);
    };
    const activePlanId = () => { prunePlans(); return cachedPlanId && plans.has(cachedPlanId) ? cachedPlanId : ''; };

    function sendUpdateError(res, err, fallback, defaultStatus = 502) {
        log(`Update error: ${err?.message || 'Error'}`);
        const isPublic = Boolean(err?.isPublic || err instanceof PublicUpdateError);
        const rawCode = Number(err?.statusCode);
        const status = isPublic && Number.isInteger(rawCode) && rawCode >= 400 && rawCode < 600 ? rawCode : defaultStatus;
        const msg = isPublic && typeof err.message === 'string' && err.message.trim() ? err.message : fallback;
        return res.status(status).json({ error: msg });
    }

    function runCheck(isAuto = false) {
        if (inFlightCheck) {
            if (!isAuto) inFlightCheck.promoted = true;
            return inFlightCheck.promise;
        }
        const ctl = new AbortController();
        if (isAuto) autoCheckCtl = ctl;
        const entry = { isAuto, promoted: !isAuto, promise: null };
        entry.promise = (async () => {
            try {
                const cfg = getConfig();
                const res = await checkForUpdates({
                    projectRoot,
                    repoUrl: cfg?.update?.repoUrl || DEFAULT_UPDATE_REPO_URL,
                    signal: ctl.signal,
                    ...(updateFetch ? { fetchImpl: updateFetch } : {}),
                });
                if (closed || applying || (entry.isAuto && !entry.promoted && !getConfig()?.update?.autoCheck)) {
                    return null;
                }
                const checkedAt = new Date().toISOString();
                lastCheckedAtMem = checkedAt;
                if (!entry.isAuto || entry.promoted) lastManualCheckAt = Date.now();
                try { writeInstalledState(projectRoot, { lastCheckedAt: checkedAt }); } catch { /* non-fatal */ }
                prunePlans();
                let planId = '';
                if (res.updateAvailable && res.downloadUrl) {
                    planId = crypto.randomBytes(24).toString('hex');
                    plans.set(planId, {
                        downloadUrl: res.downloadUrl,
                        sha256Url: res.sha256Url || '',
                        archiveName: res.archiveName || '',
                        targetVersion: res.latestVersion || '',
                        targetCommit: res.latestCommit || '',
                        targetRef: res.targetRef || 'main',
                        createdAt: Date.now(),
                    });
                }
                cached = { ...res, checkedAt };
                cachedPlanId = planId;
                cachedFromAuto = entry.isAuto && !entry.promoted;
                if (entry.isAuto && res.updateAvailable) log(`Update available: ${res.title || res.latestVersion}`);
                return { ...cached, planId, autoCheck: Boolean(getConfig()?.update?.autoCheck) };
            } finally {
                if (inFlightCheck === entry) inFlightCheck = null;
                if (autoCheckCtl === ctl) autoCheckCtl = null;
            }
        })();
        inFlightCheck = entry;
        return entry.promise;
    }

    const clearTimers = () => { clearTimeout(bootTimer); clearInterval(pollTimer); bootTimer = pollTimer = null; };
    function syncScheduler() {
        clearTimers();
        if (closed || !getConfig()?.update?.autoCheck) return;
        const tick = () => {
            if (closed || !getConfig()?.update?.autoCheck) { clearTimers(); return; }
            if (applying || inFlightCheck || adminOpLock?.isBusy?.() || isRelayBusy(getRelay?.())) return;
            const last = lastCheckedAtMem || readInstalledState(projectRoot).lastCheckedAt;
            const ts = last ? Date.parse(last) : NaN;
            const now = Date.now();
            if (!Number.isFinite(ts) || ts > (now + 60_000) || (now - ts) >= autoCheckCadenceMs) {
                void runCheck(true).catch(() => {});
            }
        };
        bootTimer = setTimeout(tick, Math.max(0, Number(autoCheckDelayMs) || 0));
        bootTimer.unref?.();
        pollTimer = setInterval(tick, Math.max(1000, Math.min(6 * 60 * 60 * 1000, Number(autoCheckCadenceMs) || DAY_MS)));
        pollTimer.unref?.();
    }
    syncScheduler();

    function getSummary() {
        const local = readInstalledState(projectRoot);
        const lastCheckedAt = lastCheckedAtMem || local.lastCheckedAt;
        return {
            version: local.version, shortCommit: local.shortCommit, isGitCheckout: local.isGitCheckout,
            autoCheck: Boolean(getConfig()?.update?.autoCheck), lastCheckedAt,
            available: (cached?.updateAvailable && !local.isGitCheckout)
                ? { title: cached.title || '', latestVersion: cached.latestVersion || local.version, latestShortCommit: cached.latestShortCommit || '' }
                : null,
        };
    }

    const router = express.Router();
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    router.get('/status', requireAdmin, (_req, res) => {
        const local = readInstalledState(projectRoot);
        return res.json({
            ok: true, ...local,
            autoCheck: Boolean(getConfig()?.update?.autoCheck),
            lastCheckedAt: lastCheckedAtMem || local.lastCheckedAt,
            inProgress: applying,
            cached: cached ? { ...cached, planId: activePlanId() } : null,
        });
    });

    router.post('/preferences', requireAdmin, (req, res) => {
        if (req.headers['x-depart-try'] === '1') return res.status(409).json({ error: 'Finish or discard your active Try first.' });
        if (typeof req.body?.autoCheck !== 'boolean') return res.status(400).json({ error: 'autoCheck must be a boolean.' });
        if (applying || (adminOpLock && !adminOpLock.acquire('update-prefs'))) {
            return res.status(409).json({ error: 'Another server configuration or update is already in progress.' });
        }
        try {
            const cfg = getConfig();
            const autoCheck = req.body.autoCheck;
            if (cfg?.configPath) {
                let exists = false;
                try {
                    const lst = fs.lstatSync(cfg.configPath);
                    if (lst.isSymbolicLink() || !lst.isFile()) {
                        throw new PublicUpdateError('Refusing to overwrite a symlinked or non-regular config file.', 400);
                    }
                    exists = true;
                } catch (err) {
                    if (err instanceof PublicUpdateError) throw err;
                    if (err?.code !== 'ENOENT') throw err;
                }
                const obj = exists
                    ? readJsonObjectSync(cfg.configPath, { requireRegularFile: true, throwOnParseError: true })
                    : buildStarterConfig({ platform: cfg.platform });
                const prevUpdate = obj.update && typeof obj.update === 'object' && !Array.isArray(obj.update) ? obj.update : {};
                obj.update = { ...prevUpdate, autoCheck };
                atomicWriteFileSync(cfg.configPath, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
            }
            setConfig({ ...cfg, update: { ...(cfg.update || { repoUrl: DEFAULT_UPDATE_REPO_URL }), autoCheck } });
            if (!autoCheck) {
                try { autoCheckCtl?.abort?.(); } catch { /* ignore */ }
                if (cachedFromAuto) {
                    cached = null;
                    cachedPlanId = '';
                    cachedFromAuto = false;
                    plans.clear();
                }
            }
            syncScheduler();
            return res.json({ ok: true, autoCheck, summary: getSummary() });
        } catch (err) {
            return sendUpdateError(res, err, 'Could not save update preferences.', 500);
        } finally {
            adminOpLock?.release('update-prefs');
        }
    });

    router.post('/check', requireAdmin, async (req, res) => {
        if (req.headers['x-depart-try'] === '1') {
            return res.status(409).json({ error: 'Finish or discard your active Try before checking for updates.' });
        }
        if (applying || adminOpLock?.isBusy?.()) {
            return res.status(409).json({ error: 'An update or setup change is already in progress.' });
        }
        if (!inFlightCheck && cached && (!cached.updateAvailable || activePlanId()) && (Date.now() - lastManualCheckAt) < checkCooldownMs) {
            return res.json({ ...cached, planId: activePlanId(), autoCheck: Boolean(getConfig()?.update?.autoCheck) });
        }
        try {
            const result = await runCheck(false);
            if (!result) return res.status(409).json({ error: 'An update is already in progress.' });
            return res.json(result);
        } catch (err) {
            return sendUpdateError(res, err, 'Could not check GitHub for updates.', 502);
        }
    });

    router.post('/apply', requireAdmin, async (req, res) => {
        if (req.gateSigned && !req.gateFresh) {
            return res.status(403).json({
                error: 'Verify your passkey or password before installing an update.',
                code: 'reauth-required',
            });
        }
        if (req.headers['x-depart-try'] === '1') return res.status(409).json({ error: 'Finish or discard your active Try before updating.' });
        if (applying || (adminOpLock && !adminOpLock.acquire('update-apply'))) {
            return res.status(409).json({ error: 'Another server configuration or update is already in progress.' });
        }
        if (isRelayBusy(getRelay?.())) {
            adminOpLock?.release('update-apply');
            return res.status(409).json({ error: 'Cannot update while a Try, generation, paint job, or model switch is active.' });
        }

        prunePlans();
        const planId = typeof req.body?.planId === 'string' ? req.body.planId.trim() : '';
        const plan = planId ? plans.get(planId) : null;
        if (!plan) {
            adminOpLock?.release('update-apply');
            return res.status(400).json({ error: 'Update plan expired or invalid. Please check again.' });
        }
        plans.delete(planId);
        if (cachedPlanId === planId) cachedPlanId = '';
        applying = true;
        try { autoCheckCtl?.abort?.(); } catch { /* ignore */ }

        try {
            const cfg = getConfig();
            const applied = await applyUpdate({
                projectRoot,
                repoUrl: cfg?.update?.repoUrl || DEFAULT_UPDATE_REPO_URL,
                ...plan,
                beforeSwap: () => {
                    if (isRelayBusy(getRelay?.())) {
                        throw new PublicUpdateError('Cannot update while a Try, generation, paint job, or model switch is active.', 409);
                    }
                },
                ...(updateFetch ? { fetchImpl: updateFetch } : {}),
            });
            cached = null;
            cachedPlanId = '';
            cachedFromAuto = false;
            plans.clear();
            const willRestart = typeof onRestart === 'function';
            if (willRestart) {
                let done = false;
                let finishTimer = null;
                let fallbackTimer = null;
                const go = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(finishTimer);
                    clearTimeout(fallbackTimer);
                    Promise.resolve()
                        .then(() => onRestart(applied))
                        .catch((err) => {
                            log(`Update restart error: ${err?.message || 'Error'}`);
                            applying = false;
                            adminOpLock?.release('update-apply');
                        });
                };
                const delayMs = req.gateSigned ? 350 : 60;
                res.once('finish', () => {
                    finishTimer = setTimeout(go, delayMs);
                    finishTimer.unref?.();
                });
                fallbackTimer = setTimeout(go, 2000);
                fallbackTimer.unref?.();
            } else {
                applying = false;
                adminOpLock?.release('update-apply');
            }
            return res.json({ ...applied, restarting: willRestart, ...(bootId ? { previousBootId: bootId } : {}) });
        } catch (err) {
            applying = false;
            adminOpLock?.release('update-apply');
            return sendUpdateError(res, err, 'Failed to apply update.', 502);
        }
    });

    app.use('/api/update', router);
    return {
        getSummary,
        syncScheduler,
        close() {
            closed = true;
            clearTimers();
            try { autoCheckCtl?.abort?.(); } catch { /* ignore */ }
            plans.clear();
        },
    };
}
