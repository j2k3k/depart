// Crash recovery for the one active private KoboldCpp context. No story
// identifiers, user input, responses, or disk journal cross the IPC channel.
import { fork } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { minimalChildEnv } from '../platform.mjs';

export const isEmptyKvSlot = (slot) => slot?.tokens === 0 && slot.size === 0;

/** Verifies that a volatile KV bank holds only slot 0 matching `ticket` and all other slots are empty. */
export function matchesReservedSlot0(bank, ticket, { allowAllEmpty = false, expectedLength = null } = {}) {
    if (!Array.isArray(bank) || !bank.length) return false;
    if (expectedLength !== null && bank.length !== expectedLength) return false;
    if (allowAllEmpty && bank.every(isEmptyKvSlot)) return true;
    if (!ticket) return false;
    return bank[0]?.tokens === ticket.tokens
        && bank[0]?.size === ticket.size
        && bank.slice(1).every(isEmptyKvSlot);
}

// A detached guard holds this loopback lock through recovery. A replacement
// relay must wait for it before admitting even an ordinary generation.
export async function lockEngine(port) {
    const server = createServer(socket => {
        socket.on('error', () => {});
        socket.end('Depart cleanup\n');
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({host:'127.0.0.1', port:20000 + port % 40000, exclusive:true}, resolve);
    });
    return () => new Promise(resolve => server.close(resolve));
}

// Recognition is only a diagnostic hint. Even a recognized watchdog
// must release the exclusive lock before any work may be admitted.
async function guardStatus(port) {
    return new Promise(resolve => {
        const socket = createConnection({ host:'127.0.0.1', port:20000 + port % 40000 });
        const done = value => { socket.destroy(); resolve(value); };
        socket.once('error', () => done('unknown-lock'));
        socket.once('close', () => done('unknown-lock'));
        socket.setTimeout(300, () => done('unknown-lock'));
        socket.once('data', bytes => done(bytes.toString() === 'Depart cleanup\n' ? 'cleanup' : 'unknown-lock'));
    });
}

// A surviving backend could have lost BOTH its relay and its watchdog.
// Never assume an unclaimed slot is ours to clear. With an empty bank,
// overwrite any surviving active context before serving the first turn.
export async function waitForGuard(port, password, report, signal, recoverModel, { host = '127.0.0.1' } = {}) {
    while (!signal.aborted) {
        let release;
        const config = { host, port, password: password() };
        try {
            release = await lockEngine(port);
            if (signal.aborted) return false;
            const perfRes = await callDetail(config, 'extra/perf', null, 2500);
            if (perfRes.unreachable) {
                report('offline');
            } else if (!config.password || perfRes.status === 401 || perfRes.status === 403) {
                report('auth');
            } else if (!perfRes.ok || !perfRes.json) {
                report('backend');
            } else {
                await recoverModel();
                if (!perfRes.json.idle || perfRes.json.queue !== 0) {
                    report('checking');
                } else {
                    const stateRes = await callDetail(config, 'admin/check_state', {}, 5000);
                    const state = stateRes.ok && stateRes.json?.success && Array.isArray(stateRes.json.old_states) && stateRes.json.old_states.length
                        ? stateRes.json
                        : null;
                    if (stateRes.unreachable) report('offline');
                    else if (stateRes.status === 401 || stateRes.status === 403) report('auth');
                    else if (!state || !Number.isSafeInteger(state.new_tokens)) report('admin');
                    else if (!state.old_states.every(isEmptyKvSlot)) report('occupied');
                    else if (state.new_tokens === 0 && perfRes.json.total_gens === 0) return true;
                    else if (!signal.aborted) {
                        report('cleanup');
                        if (await wipe(config)) return true;
                    }
                }
            }
        } catch (err) {
            if (err.code === 'EADDRINUSE') {
                const status = await guardStatus(port);
                report(status);
                if (status === 'cleanup' && config.password && (await callDetail(config, 'extra/perf', null, 1000)).unreachable) {
                    report('offline');
                }
            } else report('backend');
        } finally {
            await release?.();
        }
        await sleep(500, undefined, { signal }).catch(() => {});
    }
    return false;
}

async function callDetail(config, path, body, timeout = 5000) {
    try {
        const host = config.host || '127.0.0.1';
        const r = await fetch(`http://${host}:${config.port}/api/${path}`, {
            method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
            headers: { ...(config.password ? { Authorization: 'Bearer ' + config.password } : {}), 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body),
        });
        const json = r.ok ? await r.json().catch(() => null) : null;
        return { ok: r.ok, status: r.status, json, unreachable: false };
    } catch {
        /* Unavailable never counts as clean. */
        return { ok: false, status: 0, json: null, unreachable: true };
    }
}

async function call(config, path, body, timeout = 5000) {
    const res = await callDetail(config, path, body, timeout);
    return res.ok ? res.json : null;
}

async function idle(config, ms = 5000) {
    const until = Date.now() + ms;
    do {
        const perf = await call(config, 'extra/perf');
        if (perf?.idle && perf.queue === 0) return perf;
        await sleep(80);
    } while (Date.now() < until);
    return null;
}

async function slots(config) {
    const info = await call(config, 'admin/check_state', {});
    return info?.success && Array.isArray(info.old_states) && info.old_states.length ? info : null;
}

// Only this guard's reservation in an otherwise empty bank can be cleared.
// A failed save may have succeeded on the server, even on a lost response.
async function clearTicket(config) {
    if (!config.ticket) return true;
    const bank = (await slots(config))?.old_states;
    if (!bank) return false;
    if (bank.every(isEmptyKvSlot)) return true;
    if (!matchesReservedSlot0(bank, config.ticket)) return false;
    await call(config, 'admin/clear_state', {});
    return !!(await slots(config))?.old_states.every(isEmptyKvSlot);
}

export async function abortPrivate(config) {
    await call(config, 'extra/abort', {genkey: config.key});
}

async function wipe(config) {
    if (!(await idle(config)) || !(await clearTicket(config))) return false;
    // Replace the active KV context AND the keyed reply. Verify that this
    // exact neutral generation finished, rather than trusting HTTP success.
    const seed = randomInt(1, 0x7fffffff);
    const reply = await call(config, 'v1/generate', {
        prompt: '\n', max_length: 1, max_context_length: 32768, genkey: 'DEP' + randomBytes(12).toString('hex'),
        sampler_seed: seed,
    }, 15000);
    const perf = await idle(config);
    const state = await slots(config);
    return !!(reply?.results && perf?.last_seed === seed && perf.last_input_count > 0
        && perf.last_input_count <= 8 && perf.last_token_count <= 1
        && state?.new_tokens <= 9 && (!config.ticket || state.old_states.every(isEmptyKvSlot)));
}

export async function erasePrivate(config) {
    for (let i = 0; i < 2; i++) {
        if (config.key && !(await idle(config, 250))) await abortPrivate(config);
        if (await wipe(config)) return true;
    }
    // Last resort, only while we own the engine. Never reset another
    // client's occupied slots or interrupt a queued generation.
    if (!(await idle(config))) return false;
    const bank = (await slots(config))?.old_states;
    if (!matchesReservedSlot0(bank, config.ticket, { allowAllEmpty: true })) return false;
    const unloaded = await call(config, 'admin/reload_config', {filename:'unload_model'}, 15000);
    if (!unloaded?.success) return false;
    const waitModel = async (loaded, ms) => {
        const end = Date.now() + ms;
        do {
            await sleep(500);
            const name = (await call(config, 'v1/model'))?.result;
            if (name && (/inactive/i.test(name) !== loaded)) return true;
        } while (Date.now() < end);
        return false;
    };
    if (!await waitModel(false, 60000)) return false;
    const load = await call(config, 'admin/reload_config', {filename:config.target}, 15000);
    return !!(load?.success && await waitModel(true, 180000) && await wipe(config));
}

export async function startGuard({ host = '127.0.0.1', port, password, target, passwordFile }, lost) {
    const config = { host, port, password, target, passwordFile, key:'DEP' + randomBytes(12).toString('hex'), ticket:null };
    // Authenticate admin access and check prompt logging before handing
    // the model any private text. Never arm against an unknown process.
    if (!password || !await slots(config) || !(await idle(config))?.quiet) {
        throw new Error('Cannot verify private model settings');
    }
    const worker = fork(new URL('./try-watchdog.mjs', import.meta.url), [], {
        detached: true, stdio: ['ignore','ignore','ignore','ipc'], env: minimalChildEnv(), execArgv: [],
    });
    let pending, closing = false;
    const exit = new Promise(resolve => worker.once('exit', resolve));
    const failed = () => {
        pending?.(false);
        if (!closing) lost();
    };
    worker.on('error', failed);
    worker.on('disconnect', failed);
    worker.on('message', ok => pending?.(ok === true));
    function send(message) {
        if (!worker.connected || pending) return Promise.resolve(false);
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                pending?.(false);
                if (worker.connected) worker.disconnect();
            }, 5000);
            pending = ok => { clearTimeout(timer); pending = null; resolve(ok); };
            worker.send(message, err => { if (err) pending?.(false); });
        });
    }
    if (!await send({init:config})) {
        closing = true;
        if (worker.connected) worker.disconnect();
        throw new Error('Try protection unavailable');
    }
    return {
        key: config.key,
        get alive() { return worker.connected && !closing; },
        get reserved() { return !!config.ticket; },
        async reserve(ticket) {
            config.ticket = ticket;
            return send({ticket});
        },
        async release() {
            if (!await clearTicket(config) || !await send({ticket:null})) return false;
            config.ticket = null;
            return true;
        },
        abort: () => abortPrivate(config),
        async end() {
            if (!await erasePrivate(config)) return false;
            closing = true;
            if (worker.connected) await send({done:true});
            await exit;
            return true;
        },
    };
}
