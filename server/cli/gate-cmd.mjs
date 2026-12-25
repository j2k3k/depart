/**
 * Depart CLI Gate account & pairing administration (`depart gate ...`).
 *
 * Uses per-subcommand strict flag schemas, centralized `resetGateState` (`gate/store.mjs`),
 * shared `runOfflineGateAdminAction` (`gate/admin.mjs`), and fails non-zero on `dataDeleteError`.
 */
import path from 'node:path';
import { findTailscaleBinary, pidFilePath } from '../platform.mjs';
import { runOfflineGateAdminAction } from '../gate/admin.mjs';
import { resetGateState } from '../gate/store.mjs';
import {
    formatAccountSummary,
    loadCliConfig,
    parseCommandArgs,
    parseDurationMs,
    printHelp,
    resolveAccountPassword,
} from './prompts.mjs';
import { discoverTailscaleHost, gateHostDriftWarning, loopbackUrl } from './diagnostics.mjs';
import { isDepartRunning } from './runtime.mjs';

const GATE_BASE_FLAGS = Object.freeze({
    port: { type: 'string' },
    json: { type: 'boolean' },
});
const GATE_PAIR_FLAGS = Object.freeze({ ...GATE_BASE_FLAGS, expires: { type: 'string' } });
const GATE_REVOKE_FLAGS = Object.freeze({ ...GATE_BASE_FLAGS, sessions: { type: 'boolean' } });
const GATE_RESET_FLAGS = Object.freeze({ ...GATE_BASE_FLAGS, force: { type: 'boolean' } });
const GATE_USER_ADD_FLAGS = Object.freeze({
    ...GATE_BASE_FLAGS,
    role: { type: 'string' },
    password: { type: 'boolean' },
    'password-file': { type: 'string' },
    expires: { type: 'string' },
    tailscale: { type: 'string' },
});
const GATE_USER_PASSWORD_FLAGS = Object.freeze({
    ...GATE_BASE_FLAGS,
    'password-file': { type: 'string' },
    clear: { type: 'boolean' },
});
const GATE_USER_RESET_FLAGS = Object.freeze({
    ...GATE_PAIR_FLAGS,
    'clear-tailscale': { type: 'boolean' },
});
const GATE_USER_REMOVE_FLAGS = Object.freeze({
    ...GATE_BASE_FLAGS,
    force: { type: 'boolean' },
    'delete-data': { type: 'boolean' },
});
const GATE_STRING_FLAGS = new Set(['--config', '--port', '--expires', '--role', '--password-file', '--tailscale']);

function extractSubcommand(argv, defaultSubcommand) {
    let subIndex = -1;
    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];
        if (tok === '-h' || tok === '--help') {
            return { help: true, sub: '', rest: argv };
        }
        if (tok === '--') {
            if (i + 1 < argv.length) subIndex = i + 1;
            break;
        }
        if (tok.startsWith('-')) {
            if (!tok.includes('=') && GATE_STRING_FLAGS.has(tok)) {
                i++;
            }
            continue;
        }
        subIndex = i;
        break;
    }
    if (subIndex < 0) {
        return { help: false, sub: defaultSubcommand, rest: argv };
    }
    const sub = argv[subIndex].toLowerCase();
    const rest = [...argv.slice(0, subIndex), ...argv.slice(subIndex + 1)];
    return { help: false, sub, rest };
}

async function callGateAdmin(cfg, action, payload = {}, { explicitPort = false } = {}) {
    const state = await isDepartRunning(cfg, { explicitPort });
    if (state.portMismatch) {
        throw new Error(`Depart for ${cfg.dataRoot} is running on port ${state.port} (PID ${state.pidInfo.pid}), not --port ${cfg.port}.`);
    }
    if (state.running) {
        const { pidInfo, host, port } = state;
        if (typeof pidInfo?.shutdownToken !== 'string' || pidInfo.shutdownToken.length < 16) {
            throw new Error(`Depart is running on ${loopbackUrl(host, port)} without a matching admin token in ${pidFilePath(cfg.dataRoot)}.`);
        }
        const r = await fetch(loopbackUrl(host, port, `/api/_admin/gate/${encodeURIComponent(action)}`), {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${pidInfo.shutdownToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15_000),
            redirect: 'error',
        });
        const result = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
        return { via: 'live', status: r.status, result };
    }
    if (state.pidAlive) {
        throw new Error(`Depart (PID ${state.pidInfo.pid}) is running on ${loopbackUrl(state.host, state.port)} but did not answer /api/ping. Wait a moment or stop Depart first.`);
    }
    const result = await runOfflineGateAdminAction({
        statePath: cfg.gate.statePath,
        dataRoot: cfg.dataRoot,
        passwordMinLength: cfg.gate.passwordMinLength,
        hosts: cfg.gate.hosts,
    }, action, payload);
    return { via: 'offline', status: result?.ok ? 200 : (Number(result?.status) || 400), result };
}

function buildGateContext(flags) {
    const cfg = loadCliConfig(flags, { withPort: true });
    const tsBin = findTailscaleBinary();
    const tsHost = tsBin ? discoverTailscaleHost(tsBin) : '';
    const configuredHosts = Array.isArray(cfg.gate.hosts) ? cfg.gate.hosts : [];
    const rawActiveHost = configuredHosts[0] || tsHost || '';
    const rawPublicPort = Number(process.env.DEPART_GATE_PUBLIC_PORT || 0);
    const hasExplicitPort = /:\d+$/.test(rawActiveHost);
    const activeHost = rawActiveHost && !hasExplicitPort && Number.isInteger(rawPublicPort) && rawPublicPort > 0 && rawPublicPort <= 65535 && rawPublicPort !== 443
        ? `${rawActiveHost}:${rawPublicPort}`
        : rawActiveHost;
    const drift = gateHostDriftWarning(cfg, tsHost);
    const warnings = [...(cfg.configWarnings || []), ...(drift ? [drift] : [])];
    const explicitPort = Boolean(flags.port);

    const adminCall = (action, payload = {}) => callGateAdmin(cfg, action, payload, { explicitPort });
    const printOutput = (data, renderText) => {
        if (flags.json) console.log(JSON.stringify(data, null, 2));
        else renderText();
    };
    const failIfBad = (res) => {
        if (!res?.ok) {
            printOutput(res || { ok: false, error: 'Gate admin error' }, () => {
                console.error(`Error: ${res?.error || 'Gate admin error'}`);
            });
            process.exit(1);
        }
    };
    const printPairing = (heading, account, pairing, extraWarnings = []) => {
        const url = activeHost && pairing?.code ? `https://${activeHost}/__gate/pair#${pairing.code}` : '';
        const allWarnings = [...warnings, ...extraWarnings].filter(Boolean);
        printOutput({
            account,
            code: pairing?.code || null,
            kind: pairing?.kind || null,
            url: url || null,
            host: activeHost || null,
            expiresAt: pairing?.expiresAt ? new Date(pairing.expiresAt).toISOString() : null,
            warnings: allWarnings,
        }, () => {
            console.log(heading);
            console.log('------------------------------------------------------------');
            if (account) console.log(`Account : ${account.username} (${account.role}, data: ${account.handle})`);
            if (pairing?.code) {
                console.log(`Code    : ${pairing.code}`);
                if (url) console.log(`Link    : ${url}`);
                const kindLabel = pairing.kind === 'invite' ? 'invite' : 'device pairing';
                console.log(`Expires : ${new Date(pairing.expiresAt).toLocaleString()} (${kindLabel}, single-use)`);
                console.log('Open the link on your phone/tablet or browser to set up Face ID / Passkey or a password.');
            }
            if (allWarnings.length) {
                console.log('');
                for (const w of allWarnings) console.warn(`Warning: ${w}`);
            }
        });
    };

    return { cfg, tsHost, configuredHosts, warnings, explicitPort, adminCall, failIfBad, printOutput, printPairing };
}

async function runGateUser(argv) {
    const parsed = extractSubcommand(argv, 'list');
    if (parsed.help) { printHelp(); process.exit(0); }
    const action = parsed.sub;
    const rest = parsed.rest;

    if (action === 'list' || action === 'ls') {
        const { flags } = parseCommandArgs(rest, GATE_BASE_FLAGS);
        const { warnings, adminCall, failIfBad, printOutput } = buildGateContext(flags);
        const { result } = await adminCall('user-list');
        failIfBad(result);
        printOutput({ accounts: result.accounts, warnings }, () => {
            console.log('Depart Gate Accounts');
            console.log('------------------------------------------------------------');
            for (const a of result.accounts || []) console.log(formatAccountSummary(a, { style: 'list' }));
        });
        return;
    }

    if (action === 'add') {
        const { flags, args } = parseCommandArgs(rest, GATE_USER_ADD_FLAGS);
        const { cfg, adminCall, failIfBad, printPairing } = buildGateContext(flags);
        const username = String(args[0] || '').trim();
        if (!username) {
            console.error('Usage: depart gate user add <username> [--role admin|member] [--password|--password-file FILE] [--expires 24h] [--tailscale LOGIN]');
            process.exit(2);
        }
        if (args[1]) {
            console.error('Refusing positional password argument (leaks in shell history). Use --password or --password-file FILE.');
            process.exit(2);
        }
        const role = flags.role ? String(flags.role).toLowerCase() : 'member';
        if (role !== 'admin' && role !== 'member') {
            console.error(`Invalid --role "${role}" (expected: admin or member).`);
            process.exit(2);
        }
        const ttlMs = parseDurationMs(flags.expires);
        let password;
        if (flags.password || flags['password-file']) {
            password = await resolveAccountPassword(flags, cfg.gate.passwordMinLength, {
                label: `password for ${username}`,
                confirmTwice: true,
            });
        }
        const { result } = await adminCall('user-add', {
            username,
            role,
            ...(password ? { password } : {}),
            ...(ttlMs ? { ttlMs } : {}),
            ...(flags.tailscale ? { tailscaleLogin: String(flags.tailscale).trim() } : {}),
        });
        failIfBad(result);
        printPairing(`Depart Gate — Created ${role} account`, result.account, result.pairing);
        return;
    }

    if (action === 'password' || action === 'passwd') {
        const { flags, args } = parseCommandArgs(rest, GATE_USER_PASSWORD_FLAGS);
        const { cfg, adminCall, failIfBad, printOutput } = buildGateContext(flags);
        const username = String(args[0] || '').trim();
        if (!username) {
            console.error('Usage: depart gate user password <username> [--password-file FILE | --clear]');
            process.exit(2);
        }
        if (args[1]) {
            console.error('Refusing positional password argument (leaks in shell history). Omit it to type masked input, or pass --password-file FILE.');
            process.exit(2);
        }
        const payload = flags.clear
            ? { username, clear: true }
            : {
                username,
                password: await resolveAccountPassword(flags, cfg.gate.passwordMinLength, {
                    label: `new password for ${username}`,
                    confirmTwice: true,
                }),
            };
        const { result } = await adminCall('user-password', payload);
        failIfBad(result);
        printOutput(result, () => {
            const verb = flags.clear ? 'Cleared' : 'Updated';
            console.log(`${verb} password and revoked active sessions for "${result.account.username}".`);
            if (result.warning) console.warn(`Warning: ${result.warning}`);
        });
        return;
    }

    if (action === 'rename') {
        const { flags, args } = parseCommandArgs(rest, GATE_BASE_FLAGS);
        const { adminCall, failIfBad, printOutput } = buildGateContext(flags);
        const oldUsername = String(args[0] || '').trim();
        const newUsername = String(args[1] || '').trim();
        if (!oldUsername || !newUsername) {
            console.error('Usage: depart gate user rename <old-username> <new-username>');
            process.exit(2);
        }
        const { result } = await adminCall('user-rename', { oldUsername, newUsername });
        failIfBad(result);
        printOutput(result, () => {
            console.log(`Renamed "${oldUsername}" -> "${result.account.username}" (data folder handle remains "${result.account.handle}").`);
        });
        return;
    }

    if (action === 'reset') {
        const { flags, args } = parseCommandArgs(rest, GATE_USER_RESET_FLAGS);
        const { adminCall, failIfBad, printPairing } = buildGateContext(flags);
        const username = String(args[0] || '').trim();
        if (!username) {
            console.error('Usage: depart gate user reset <username> [--expires 5m|24h] [--clear-tailscale]');
            process.exit(2);
        }
        const ttlMs = parseDurationMs(flags.expires);
        const { result } = await adminCall('user-reset', {
            username,
            ...(ttlMs ? { ttlMs } : {}),
            ...(flags['clear-tailscale'] ? { clearTailscale: true } : {}),
        });
        failIfBad(result);
        printPairing('Depart Gate — Reset sessions & issued sign-in link', result.account, result.pairing);
        return;
    }

    if (action === 'remove' || action === 'rm' || action === 'delete') {
        const { flags, args } = parseCommandArgs(rest, GATE_USER_REMOVE_FLAGS);
        const { cfg, adminCall, failIfBad, printOutput } = buildGateContext(flags);
        const username = String(args[0] || '').trim();
        if (!username) {
            console.error('Usage: depart gate user remove <username> --force [--delete-data]');
            process.exit(2);
        }
        if (!flags.force) {
            console.error(`Refusing to remove account "${username}" without --force.`);
            process.exit(2);
        }
        const { result } = await adminCall('user-remove', {
            username,
            deleteData: flags['delete-data'] === true,
        });
        failIfBad(result);
        printOutput(result, () => {
            console.log(`Removed account "${result.removed.username}" (handle "${result.removed.handle}" retired).`);
            if (result.dataDeleteError) {
                console.error(`Error: Failed to delete story data for "${result.removed.handle}": ${result.dataDeleteError}`);
            } else if (result.dataDeleted) {
                console.log(`Deleted story data directory for "${result.removed.handle}".`);
            } else if (flags['delete-data']) {
                console.log(`No story data directory found for "${result.removed.handle}".`);
            } else {
                console.log(`Story data retained at ${path.join(cfg.dataRoot, result.removed.handle)} (pass --delete-data to delete).`);
            }
        });
        if (result.dataDeleteError) process.exit(1);
        return;
    }

    console.error(`Unknown gate user subcommand: ${action} (expected: list, add, password, rename, reset, remove)`);
    process.exit(2);
}

export async function runGate(argv) {
    const parsed = extractSubcommand(argv, 'status');
    if (parsed.help) { printHelp(); process.exit(0); }
    const sub = parsed.sub;
    const rest = parsed.rest;

    if (sub === 'user' || sub === 'users') {
        return runGateUser(rest);
    }

    if (sub === 'pair') {
        const { flags, args } = parseCommandArgs(rest, GATE_PAIR_FLAGS);
        const { adminCall, failIfBad, printPairing } = buildGateContext(flags);
        const username = args[0] ? String(args[0]).trim() : '';
        const ttlMs = parseDurationMs(flags.expires);
        const { result } = await adminCall('pair', {
            ...(username ? { username } : {}),
            ...(ttlMs ? { ttlMs } : {}),
        });
        failIfBad(result);
        printPairing('Depart Gate — One-Time Sign-In / Pairing Code', result.account, result.pairing);
        return;
    }

    if (sub === 'revoke') {
        const { flags, args } = parseCommandArgs(rest, GATE_REVOKE_FLAGS);
        const { adminCall, failIfBad, printOutput } = buildGateContext(flags);
        const username = args[0] ? String(args[0]).trim() : '';
        const { result } = await adminCall('revoke', {
            ...(username ? { username } : {}),
            sessions: flags.sessions === true,
        });
        failIfBad(result);
        printOutput(result, () => {
            const parts = [];
            if (result.revokedCode) parts.push('pending sign-in code(s)');
            if (result.revokedSessions) parts.push(`${result.revokedSessions} active session(s)`);
            console.log(parts.length ? `Revoked ${parts.join(' and ')}${username ? ` for "${username}"` : ''}.` : 'Nothing active to revoke.');
        });
        return;
    }

    if (sub === 'reset') {
        const { flags } = parseCommandArgs(rest, GATE_RESET_FLAGS);
        const { cfg, explicitPort, printOutput } = buildGateContext(flags);
        if (!flags.force) {
            console.error('Refusing to reset Gate state without --force. This clears all accounts, passkeys, passwords, sessions, and Tailscale pins.');
            process.exit(2);
        }
        const liveState = await isDepartRunning(cfg, { explicitPort });
        if (liveState.running || liveState.pidAlive) {
            console.error('Depart is currently running. Stop Depart first ("node bin/depart.mjs stop") before resetting Gate state.');
            process.exit(1);
        }
        let resetRes;
        try {
            resetRes = resetGateState(cfg.gate.statePath);
        } catch (lockErr) {
            console.error(lockErr?.code === 'STATE_LOCKED'
                ? `Refusing to reset: ${lockErr.message}. Stop Depart first.`
                : `Refusing to reset: ${lockErr?.message || lockErr}`);
            process.exit(1);
        }
        printOutput(resetRes, () => {
            console.log(resetRes.removedState ? 'Cleared Depart Gate state (accounts, passkeys, passwords, sessions).' : 'Depart Gate state was already empty.');
            console.log('Next: start Depart ("node bin/depart.mjs start --detach") and run "node bin/depart.mjs gate pair".');
        });
        return;
    }

    if (sub === 'status') {
        const { flags } = parseCommandArgs(rest, GATE_BASE_FLAGS);
        const { cfg, tsHost, configuredHosts, warnings, adminCall, failIfBad, printOutput } = buildGateContext(flags);
        const { via, result } = await adminCall('status');
        failIfBad(result);
        const accounts = result.accounts || [];
        const totalPasskeys = accounts.reduce((n, a) => n + (Number(a.passkeys) || 0), 0);
        const status = {
            enabled: cfg.gate.enabled,
            port: cfg.gate.port,
            via,
            configuredHosts,
            tailscaleHost: tsHost || null,
            passwordMinLength: result.passwordMinLength ?? cfg.gate.passwordMinLength,
            accounts,
            retiredHandles: result.retiredHandles || [],
            activePairings: result.activePairings || {},
            totalPasskeys,
            warnings,
        };
        printOutput(status, () => {
            console.log('Depart Gate Status');
            console.log('------------------------------------------------------------');
            console.log(`Enabled          : ${status.enabled ? `yes (127.0.0.1:${status.port})` : 'no'}`);
            console.log(`Configured hosts : ${configuredHosts.length ? configuredHosts.join(', ') : '(auto-discover from Tailscale)'}`);
            console.log(`Tailscale host   : ${tsHost || 'not detected'}`);
            console.log(`Password min len : ${status.passwordMinLength} characters`);
            console.log(`Accounts         : ${accounts.length}`);
            for (const a of accounts) console.log(formatAccountSummary(a, { style: 'status' }));
            const pairingKeys = Object.keys(status.activePairings);
            console.log(`Active links     : ${pairingKeys.length ? pairingKeys.map(k => `${k} (${status.activePairings[k].kind})`).join(', ') : 'none'}`);
            if (status.warnings.length) {
                for (const w of status.warnings) console.warn(`Warning: ${w}`);
            }
        });
        return;
    }

    console.error(`Unknown gate subcommand: ${sub} (expected: user, pair, status, revoke, reset)`);
    process.exit(2);
}
