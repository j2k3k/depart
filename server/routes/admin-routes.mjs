/**
 * Loopback-only Host Control Plane routes:
 *   - POST /api/shutdown
 *   - POST /api/_admin/gate/:action
 *
 * Protected by `rejectSignedGate` + timing-safe loopback Bearer token middleware.
 */
import path from 'node:path';
import { runOfflineGateAdminAction } from '../gate/admin.mjs';

export function registerAdminRoutes(app, {
    shutdownToken = '',
    onShutdown = null,
    createLoopbackBearerMiddleware,
    getGate,
    getConfig,
    gateStatePathOverride = '',
    dataRoot,
    userDirManager,
    evictUserRuntime,
    log = () => {},
}) {
    if (typeof shutdownToken !== 'string' || shutdownToken.length < 16) return;
    const requireLoopbackBearer = createLoopbackBearerMiddleware(shutdownToken);

    if (typeof onShutdown === 'function') {
        app.post('/api/shutdown', requireLoopbackBearer, (_req, res) => {
            res.json({ ok: true, stopping: true });
            setImmediate(() => onShutdown());
        });
    }

    app.post('/api/_admin/gate/:action', requireLoopbackBearer, async (req, res) => {
        const action = String(req.params.action || '').trim();
        const payload = req.body && typeof req.body === 'object' ? req.body : {};
        try {
            let result;
            const gateHandle = getGate?.();
            if (gateHandle?.adminHandle) {
                result = await gateHandle.adminHandle(action, payload);
            } else {
                const cfg = getConfig();
                const statePath = gateStatePathOverride || cfg.gate?.statePath || path.join(dataRoot, '_depart-gate', 'state.json');
                const hostsList = typeof cfg.gate?.hosts === 'function' ? cfg.gate.hosts() : (cfg.gate?.hosts || []);
                const rawMinLen = typeof cfg.gate?.passwordMinLength === 'function' ? cfg.gate.passwordMinLength() : cfg.gate?.passwordMinLength;
                const offlinePayload = action === 'user-remove' ? { ...payload, deleteData: false } : payload;
                result = await runOfflineGateAdminAction({
                    statePath,
                    dataRoot,
                    passwordMinLength: rawMinLen ?? 12,
                    hosts: hostsList,
                    log,
                }, action, offlinePayload);
            }

            if (action === 'user-remove' && result?.ok && result?.removed?.handle) {
                const removedHandle = result.removed.handle;
                await evictUserRuntime(removedHandle);
                if (payload.deleteData === true) {
                    const del = userDirManager.deleteUserDataDir(removedHandle);
                    if (del.deleted) result.dataDeleted = true;
                    if (del.error) result.dataDeleteError = del.error;
                }
            }

            const status = result?.ok ? 200 : (Number(result?.status) || 400);
            return res.status(status).json(result || { ok: false, error: 'Gate admin error' });
        } catch (err) {
            return res.status(500).json({ ok: false, error: err?.message || 'Gate admin error' });
        }
    });
}
