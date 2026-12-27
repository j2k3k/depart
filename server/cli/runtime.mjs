/**
 * Depart CLI process lifecycle commands (`start`, `stop`) and liveness checks.
 */
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { RELAY_PREFIX } from '../../shared/lib/constants.js';
import {
    findTailscaleBinary,
    isPidAlive,
    pidFilePath,
    readPidFile,
    removePidFile,
    safeKill,
    safeMkdirSync,
    spawnWithLogFile,
} from '../platform.mjs';
import { fetchJsonQuiet } from '../util.mjs';
import {
    chooseDefaultModel,
    detectKcppStartupStage,
    readFileSliceUtf8,
    spawnManagedKoboldCpp,
} from '../kcpp-launcher.mjs';
import { RESTART_EXIT_CODE } from '../updater.mjs';
import { PROJECT_ROOT, loadCliConfig, parseCommandArgs, readOrCreateSecret } from './prompts.mjs';
export { detectKcppStartupStage };
import {
    discoverTailscaleHost,
    gateHostDriftWarning,
    loopbackUrl,
    probeLlmBackend,
    relayBusySummary,
} from './diagnostics.mjs';

const START_FLAGS = Object.freeze({
    detach: { type: 'boolean' },
    restart: { type: 'boolean' },
    force: { type: 'boolean' },
    open: { type: 'boolean' },
    setup: { type: 'boolean' },
    'no-kcpp': { type: 'boolean' },
    port: { type: 'string' },
});

const STOP_FLAGS = Object.freeze({
    port: { type: 'string' },
    force: { type: 'boolean' },
});

function configureTailscaleServe(cfg, gateHosts, tsBin) {
    if (!cfg.gate.enabled || !cfg.gate.tailscaleServe || !gateHosts.length || !tsBin) return;
    try {
        execFileSync(tsBin, ['serve', '--bg', '--https=443', `http://127.0.0.1:${cfg.gate.port}`], {
            stdio: ['ignore', 'ignore', 'pipe'],
            encoding: 'utf8',
            timeout: 5000,
        });
    } catch (err) {
        const detail = String(err?.stderr || err?.message || err || '').trim();
        console.warn(`Warning: Failed to configure Tailscale Serve for http://127.0.0.1:${cfg.gate.port}: ${detail || 'unknown error'}`);
    }
}

const SPINNER_FRAMES = ['|', '/', '-', '\\'];

function formatStartupBar(pct, frame) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    const width = 22;
    const filled = Math.round((clamped / 100) * width);
    return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}] ${String(clamped).padStart(3)}% ${frame}`;
}

function printRecentLogTail(logFile, startOffset, maxLines = 12) {
    const snippet = readFileSliceUtf8(logFile, startOffset, 16384);
    const lines = snippet.split(/\r?\n/).map(s => s.trimEnd()).filter(Boolean).slice(-maxLines);
    if (!lines.length) return;
    console.error('  Recent KoboldCpp log lines:');
    for (const line of lines) console.error(`    ${line}`);
}

export function isAllowedLoopbackBrowserUrl(url) {
    const m = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:\/(?:help(?:\?step=[a-z]+)?(?:#[a-z0-9_-]+)?)?)?$/i.exec(String(url || ''));
    if (!m) return false;
    const port = Number(m[1]);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function openBrowserUrl(url) {
    if (!isAllowedLoopbackBrowserUrl(url)) return;
    try {
        if (process.platform === 'darwin') {
            spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        } else if (process.platform === 'win32') {
            spawn('cmd', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
        } else {
            spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
        }
    } catch { /* non-fatal */ }
}

async function waitForServerPing(host, port, {
    attempts = 60,
    intervalMs = 500,
    timeoutMs = 1500,
    shouldContinue = null,
} = {}) {
    const url = loopbackUrl(host, port, '/api/ping');
    for (let i = 0; i < attempts; i++) {
        if (shouldContinue && !shouldContinue()) return false;
        await new Promise(r => setTimeout(r, intervalMs));
        if (shouldContinue && !shouldContinue()) return false;
        const ping = await fetchJsonQuiet(url, { timeoutMs });
        if (ping.ok) return true;
    }
    return false;
}

async function assertRelayIdle(host, port, { verb = 'stop', force = false, timeoutMs = 2000 } = {}) {
    const health = await fetchJsonQuiet(loopbackUrl(host, port, `${RELAY_PREFIX}/health`), { timeoutMs });
    if (health.status === 200) {
        const busy = relayBusySummary(health.json);
        if (busy.total > 0 && !force) {
            throw new Error(
                `Refusing to ${verb} Depart on :${port} — active work detected (tries=${busy.tries}, active=${busy.active}, waiting=${busy.waiting}, painting=${busy.painting}, switching=${busy.switching}). Keep/discard open Tries first or pass --force.`,
            );
        }
        return;
    }
    if (!force) {
        throw new Error(
            `Refusing to ${verb} Depart on :${port} — server answered /api/ping, but ${RELAY_PREFIX}/health returned status ${health.status || 'unreachable'} (cannot verify whether Tries or turns are active). Pass --force to ${verb} anyway.`,
        );
    }
}

export async function isDepartRunning(cfg, { explicitPort = false } = {}) {
    const pidInfo = readPidFile(pidFilePath(cfg.dataRoot));
    if (!pidInfo || !isPidAlive(pidInfo.pid)) return { running: false, pidAlive: false, portMismatch: false, pidInfo: null, host: cfg.host, port: cfg.port };
    const pidPort = Number(pidInfo.port) || 0;
    const pidHost = typeof pidInfo.host === 'string' && pidInfo.host.trim() ? pidInfo.host.trim() : cfg.host;
    if (explicitPort && pidPort && pidPort !== Number(cfg.port)) {
        return { running: false, pidAlive: true, portMismatch: true, pidInfo, host: pidHost, port: pidPort };
    }
    const targetHost = pidPort ? pidHost : cfg.host;
    const targetPort = pidPort || cfg.port;
    const ping = await fetchJsonQuiet(loopbackUrl(targetHost, targetPort, '/api/ping'), { timeoutMs: 1500 });
    return { running: ping.ok, pidAlive: true, portMismatch: false, pidInfo, host: targetHost, port: targetPort };
}

async function stopInstance(cfg, { force = false, quietIfStopped = false, verifiedPing = null } = {}) {
    const pidFile = pidFilePath(cfg.dataRoot);
    const pidInfo = readPidFile(pidFile);
    const baseUrl = loopbackUrl(cfg.host, cfg.port);
    const pingOk = verifiedPing !== null
        ? Boolean(verifiedPing)
        : (await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, '/api/ping'), { timeoutMs: 2000 })).ok;

    if (pingOk && verifiedPing === null) {
        await assertRelayIdle(cfg.host, cfg.port, { verb: 'stop', force });
    }

    const pidPort = Number(pidInfo?.port) || 0;
    const matchingPid = pidInfo && (pidPort === Number(cfg.port) || !pidPort) && isPidAlive(pidInfo.pid)
        ? pidInfo.pid
        : null;

    if (!pingOk && !matchingPid) {
        if (pidInfo && !isPidAlive(pidInfo.pid)) removePidFile(pidFile, pidInfo.pid);
        if (!quietIfStopped) console.log(`Depart is not running on ${baseUrl}.`);
        return { stopped: false, alreadyStopped: true };
    }

    if (!matchingPid) {
        throw new Error(
            `Depart is answering on ${baseUrl}, but no matching PID file was found at ${pidFile}. Stop the running process manually.`,
        );
    }

    let requestedApiStop = false;
    if (pingOk && typeof pidInfo?.shutdownToken === 'string' && pidInfo.shutdownToken) {
        let authMismatch = false;
        try {
            const r = await fetch(loopbackUrl(cfg.host, cfg.port, '/api/shutdown'), {
                method: 'POST',
                headers: { Authorization: `Bearer ${pidInfo.shutdownToken}` },
                signal: AbortSignal.timeout(2000),
                redirect: 'error',
            });
            if (r.ok) requestedApiStop = true;
            else if (r.status === 401 || r.status === 403) authMismatch = true;
        } catch { /* fall through to signal */ }
        if (authMismatch) {
            throw new Error(
                `Shutdown token in ${pidFile} was rejected by ${baseUrl} (PID ${matchingPid} may belong to another instance). Stop it manually.`,
            );
        }
    }
    if (!requestedApiStop) {
        try {
            process.kill(matchingPid, 'SIGTERM');
        } catch (err) {
            if (err?.code !== 'ESRCH') throw err;
        }
    }

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        const alive = isPidAlive(matchingPid);
        const stillUp = alive ? (await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, '/api/ping'), { timeoutMs: 500 })).ok : false;
        if (!alive && !stillUp) break;
        await new Promise(r => setTimeout(r, 200));
    }

    if (isPidAlive(matchingPid)) {
        if (!force) {
            throw new Error(`Depart (PID ${matchingPid}) did not exit within 10s. Re-run with --force if needed.`);
        }
        try { process.kill(matchingPid, 'SIGKILL'); } catch { /* ignore */ }
        await new Promise(r => setTimeout(r, 300));
    }

    removePidFile(pidFile, matchingPid);
    console.log(`Stopped Depart (PID ${matchingPid}) on ${baseUrl}.`);
    return { stopped: true, pid: matchingPid };
}

export async function runStop(argv) {
    const { flags } = parseCommandArgs(argv, STOP_FLAGS);
    const cfg = loadCliConfig(flags, { withPort: true });
    await stopInstance(cfg, { force: flags.force === true });
}

export async function runStart(argv) {
    const { flags } = parseCommandArgs(argv, START_FLAGS);
    const cfg = loadCliConfig(flags, { withPort: true });
    const detach = flags.detach === true;
    const restart = flags.restart === true;
    const isOpenAiCompat = cfg.kcpp.backend === 'openai-compat';
    const isNoLocalLlm = cfg.kcpp.backend === 'none';

    // 1. Fail-closed check: never launch over a running instance that has active Tries or turns.
    const appBaseUrl = loopbackUrl(cfg.host, cfg.port);
    const openUrl = flags.setup ? `${appBaseUrl}/help#setup` : appBaseUrl;
    const explicitPort = Boolean(flags.port);
    const liveState = await isDepartRunning(cfg, { explicitPort });
    if (liveState.portMismatch) {
        console.error(`Depart for ${cfg.dataRoot} is already running on ${loopbackUrl(liveState.host, liveState.port)} (PID ${liveState.pidInfo.pid}), not --port ${cfg.port}. Stop it first.`);
        process.exit(1);
    }
    const existingPing = liveState.running
        ? { ok: true, status: 200 }
        : await fetchJsonQuiet(loopbackUrl(cfg.host, cfg.port, '/api/ping'), { timeoutMs: 2000 });
    const targetRunning = liveState.running || existingPing.ok;
    const targetHost = liveState.running ? liveState.host : cfg.host;
    const targetPort = liveState.running ? liveState.port : cfg.port;
    const targetUrl = loopbackUrl(targetHost, targetPort);

    if (targetRunning || liveState.pidAlive) {
        if (targetRunning) {
            try {
                await assertRelayIdle(targetHost, targetPort, {
                    verb: restart ? 'restart' : 'start',
                    force: restart && flags.force === true,
                });
            } catch (err) {
                console.error(err.message);
                process.exit(1);
            }
        } else if (!(restart && flags.force === true)) {
            console.error(`Depart (PID ${liveState.pidInfo.pid}) is running for ${cfg.dataRoot} on ${targetUrl} but did not answer /api/ping. Wait a moment, stop it, or pass --restart --force.`);
            process.exit(1);
        }

        if (restart) {
            const stopCfg = targetPort !== cfg.port || targetHost !== cfg.host
                ? { ...cfg, host: targetHost, port: targetPort }
                : cfg;
            await stopInstance(stopCfg, {
                force: flags.force === true,
                quietIfStopped: true,
                verifiedPing: targetRunning,
            });
        } else {
            console.error(`Depart is already running on ${targetUrl}. Use "depart start --restart" or "depart stop" first.`);
            process.exit(1);
        }
    }

    safeMkdirSync(cfg.dataRoot, { mode: 0o700 });

    let adminPassword = '';
    let apiPassword = cfg.kcpp.apiKey || '';
    let foregroundKcppProc = null;
    if (isNoLocalLlm) {
        console.log(cfg.api?.enabled
            ? `-- Running in Remote API mode (${cfg.api.provider}: ${cfg.api.model || 'model not set'}). Skipping local LLM launch.`
            : '-- Local LLM backend is set to "none"; starting Depart UI/API without a local LLM.');
    } else if (!isOpenAiCompat) {
        safeMkdirSync(cfg.kcpp.adminDir, { mode: 0o700 });
        adminPassword = readOrCreateSecret(cfg.kcpp.adminPasswordFile);
        if (!apiPassword) apiPassword = readOrCreateSecret(cfg.kcpp.passwordFile);

        // 2. Keep warm KoboldCpp if already running; otherwise launch if binary + GGUF exist.
        const kcppUp = await probeLlmBackend(cfg, { apiKey: apiPassword, timeoutMs: 2000 });
        if (kcppUp.running) {
            console.log(`-- KoboldCpp is already running on ${cfg.kcpp.host}:${cfg.kcpp.port} (keeping it warm).`);
        } else if (!flags['no-kcpp']) {
            const gguf = chooseDefaultModel(cfg);
            if (cfg.kcpp.binary && gguf) {
                const modelBase = path.basename(gguf);
                console.log(`-- Starting KoboldCpp on ${cfg.kcpp.host}:${cfg.kcpp.port} (${modelBase})...`);
                console.log('   Please wait — unpacking KoboldCpp and loading the model into GPU/RAM (usually 15–60s on first launch).');
                // On Windows, detached:true triggers CREATE_NEW_CONSOLE and pops up a blank KoboldCpp
                // console window even with windowsHide:true. In foreground mode, keep detached:false so
                // windowsHide cleanly suppresses the ghost console window.
                const detachKcpp = process.platform !== 'win32' || detach;
                const launched = spawnManagedKoboldCpp(cfg, {
                    gguf,
                    apiPassword,
                    adminPassword,
                    detach: detachKcpp,
                });
                const kcppProc = launched.proc;
                const logStartOffset = launched.logStartOffset;
                if (!detachKcpp) foregroundKcppProc = kcppProc;
                let kcppSpawnError = null;
                let kcppExitInfo = null;
                let notifyKcppEnded;
                const kcppEnded = new Promise((resolve) => { notifyKcppEnded = resolve; });
                kcppProc.once('error', (err) => { kcppSpawnError = err; notifyKcppEnded(); });
                kcppProc.once('exit', (code, signal) => { kcppExitInfo = { code, signal }; notifyKcppEnded(); });

                const isTty = Boolean(process.stdout.isTTY);
                const startedAt = Date.now();
                let lastLoggedStage = '';
                let kcppReady = false;
                let tick = 0;
                const drawProgress = (pct, label, done = false) => {
                    const elapsed = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                    if (isTty) {
                        const frame = done ? 'OK' : SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
                        const suffix = done ? `(${elapsed}s)` : `(${elapsed}s — please wait)`;
                        process.stdout.write(`\r   ${formatStartupBar(pct, frame)}  ${label} ${suffix}      `);
                        if (done) process.stdout.write('\n');
                    } else if (done || label !== lastLoggedStage) {
                        lastLoggedStage = label;
                        console.log(`   [${Math.round(pct)}%] ${label} (${elapsed}s)`);
                    }
                };

                drawProgress(10, 'Unpacking KoboldCpp runtime...');
                const deadline = startedAt + 180_000;
                while (Date.now() < deadline) {
                    if (kcppSpawnError || kcppExitInfo) break;
                    let timer;
                    await Promise.race([
                        new Promise((r) => { timer = setTimeout(r, 750); }),
                        kcppEnded,
                    ]);
                    clearTimeout(timer);
                    tick++;
                    if (kcppSpawnError || kcppExitInfo) break;

                    const freshLog = readFileSliceUtf8(cfg.logFile, logStartOffset);
                    const stage = detectKcppStartupStage(freshLog);
                    const elapsedSec = (Date.now() - startedAt) / 1000;
                    const nudge = Math.min(12, Math.floor(elapsedSec / 3));
                    drawProgress(Math.min(96, stage.pct + nudge), stage.label);

                    if (tick % 2 === 0 || stage.pct >= 90) {
                        const check = await probeLlmBackend(cfg, { apiKey: apiPassword, timeoutMs: 2000 });
                        if (check.running && /koboldcpp\//i.test(String(check.loadedModel || ''))) {
                            drawProgress(100, `KoboldCpp ready on ${cfg.kcpp.host}:${cfg.kcpp.port}`, true);
                            kcppReady = true;
                            break;
                        }
                    }
                }
                if (isTty && !kcppReady) process.stdout.write('\n');
                if (kcppSpawnError) {
                    console.error(`Warning: Failed to launch KoboldCpp (${cfg.kcpp.binary}): ${kcppSpawnError.message}. Check ${cfg.logFile}`);
                } else if (kcppExitInfo) {
                    const detail = kcppExitInfo.signal ? `signal ${kcppExitInfo.signal}` : `exit code ${kcppExitInfo.code ?? 'unknown'}`;
                    console.error(`Warning: KoboldCpp exited early (${detail}) before becoming ready. Check ${cfg.logFile}`);
                    printRecentLogTail(cfg.logFile, logStartOffset);
                } else if (!kcppReady) {
                    console.warn(`Warning: KoboldCpp did not become ready within 180s on ${cfg.kcpp.host}:${cfg.kcpp.port}; starting Depart anyway. Check ${cfg.logFile}`);
                    printRecentLogTail(cfg.logFile, logStartOffset);
                }
            } else {
                console.log('-- Note: KoboldCpp binary or .gguf model not found; starting Depart UI/API without auto-launching KoboldCpp.');
            }
        }
    } else {
        const llmUp = await probeLlmBackend(cfg);
        console.log(llmUp.running
            ? `-- Local OpenAI-compatible server is ready on ${cfg.kcpp.host}:${cfg.kcpp.port}${llmUp.loadedModel ? ` (${llmUp.loadedModel})` : ''}.`
            : `-- Note: Local OpenAI-compatible server at ${cfg.kcpp.host}:${cfg.kcpp.port} is not answering yet; starting Depart UI/API.`);
    }

    // 3. Optional Tailscale discovery for Gate
    const tsBin = findTailscaleBinary();
    const discoveredTsHost = tsBin ? discoverTailscaleHost(tsBin) : '';
    let gateHosts = Array.isArray(cfg.gate.hosts) ? cfg.gate.hosts : [];
    if (!gateHosts.length && cfg.gate.enabled && discoveredTsHost) {
        gateHosts = [discoveredTsHost];
    }
    const hostDrift = gateHostDriftWarning(cfg, discoveredTsHost);
    if (hostDrift) console.warn(`Warning: ${hostDrift}`);

    const gateDowngraded = Boolean(cfg.gate.enabled && !gateHosts.length);
    if (gateDowngraded) {
        const reason = tsBin
            ? 'Tailscale did not report an active DNS hostname (is Tailscale connected?)'
            : 'Tailscale CLI was not found';
        console.warn(
            `WARNING: Remote Gate is enabled in config, but ${reason} and gate.hosts is empty. Starting Depart in loopback-only mode (DEPART_GATE_ENABLED=0) at ${appBaseUrl} until Tailscale is up or gate.hosts is configured.`,
        );
    }

    const childEnv = {
        ...process.env,
        ...(flags.config ? { DEPART_CONFIG: cfg.configPath } : {}),
        ...(flags.port ? { DEPART_PORT: String(cfg.port) } : {}),
        ...(cfg.gate.enabled && gateHosts.length && !cfg.gate.hosts.length ? { DEPART_GATE_HOSTS: gateHosts.join(',') } : {}),
        ...(gateDowngraded ? { DEPART_GATE_ENABLED: '0' } : {}),
    };
    delete childEnv.KCPP_ADMINPASSWORD;
    delete childEnv.KCPP_PASSWORD;

    const serverEntry = path.join(PROJECT_ROOT, 'server', 'index.mjs');
    if (detach) {
        const child = spawnWithLogFile(process.execPath, [serverEntry], {
            logFile: cfg.logFile,
            cwd: PROJECT_ROOT,
            detached: true,
            windowsHide: true,
            env: childEnv,
        });
        child.unref();

        const ready = await waitForServerPing(cfg.host, cfg.port, {
            attempts: 60,
            intervalMs: 500,
            timeoutMs: 1500,
        });
        if (!ready) {
            console.error(`Warning: Depart did not answer within 30s — check ${cfg.logFile}`);
            process.exit(1);
        }
        configureTailscaleServe(cfg, gateHosts, tsBin);
        console.log(`Depart is running in background (PID ${child.pid}) at ${appBaseUrl}`);
        if (cfg.gate.enabled && gateHosts.length) {
            console.log(`Remote Gate (Passkey): https://${gateHosts[0]}`);
        }
        console.log(`Logs: ${cfg.logFile}`);
        if (flags.open) openBrowserUrl(openUrl);
        return;
    }

    const needsServe = Boolean(cfg.gate.enabled && cfg.gate.tailscaleServe && gateHosts.length && tsBin);
    const supervisedEnv = { ...childEnv, DEPART_SUPERVISED: '1' };
    let activeChild = null;
    let stopping = false;

    const stopChild = () => {
        stopping = true;
        if (activeChild) safeKill(activeChild, 'SIGTERM');
        if (foregroundKcppProc) safeKill(foregroundKcppProc, 'SIGTERM');
    };
    process.on('SIGINT', stopChild);
    process.on('SIGTERM', stopChild);

    let firstLaunch = true;
    let exitCode = 0;
    const recentRestarts = [];
    while (!stopping) {
        const child = spawn(process.execPath, [serverEntry], {
            cwd: PROJECT_ROOT,
            stdio: 'inherit',
            env: supervisedEnv,
        });
        activeChild = child;
        if (firstLaunch && (flags.open || needsServe)) {
            firstLaunch = false;
            void waitForServerPing(cfg.host, cfg.port, {
                attempts: 60,
                intervalMs: 400,
                timeoutMs: 1000,
                shouldContinue: () => child.exitCode === null,
            }).then((ok) => {
                if (!ok) return;
                if (needsServe) configureTailscaleServe(cfg, gateHosts, tsBin);
                if (flags.open) openBrowserUrl(openUrl);
            });
        } else {
            firstLaunch = false;
        }
        exitCode = await new Promise(resolve => child.once('exit', c => resolve(c ?? 0)));
        activeChild = null;
        if (exitCode === RESTART_EXIT_CODE && !stopping) {
            const now = Date.now();
            while (recentRestarts.length && (now - recentRestarts[0]) > 15_000) recentRestarts.shift();
            recentRestarts.push(now);
            if (recentRestarts.length >= 3) {
                console.error('[Depart] Too many rapid update restarts (3 in 15s) — aborting restart loop.');
                exitCode = 1;
                break;
            }
            console.log('[Depart] Update applied — restarting Depart server (keeping local AI warm)...');
            await new Promise(r => setTimeout(r, 250));
            continue;
        }
        break;
    }
    if (foregroundKcppProc) safeKill(foregroundKcppProc, 'SIGTERM');
    process.exit(exitCode);
}
