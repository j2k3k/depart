/**
 * Depart Relay: streamed story turn relay & reconnect/replay buffer.
 *
 * Queued foreground /start requests return HTTP 202 Accepted JSON `{ id, state: 'queued', bytes: 0 }`
 * with `X-Relay-Job`, so 100% of bytes on 200 /start and /stream map 1:1 to `job.chunks`.
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { extractUpstreamErrorText } from './llm-backend.mjs';
import { createPromptCache } from './prompt-cache.mjs';
import { TENANT_LIMITS, tenantContext } from './tenant.mjs';

const KEEP_MS = 2 * 60 * 60 * 1000;
const REPLAY_MS = 30 * 60 * 1000;
const STOP_WAIT_MS = 5000;
const PREDICTION_MS = 45000;
// Leave the real request's length and sampler untouched. A KoboldCpp SSE
// event can group multiple tokens. Allow a typical 150-token passage
// to finish across the six-second lead, even if the tap is a bit late.
// The deadline also bounds stalled prefill and heavily batched streams.
const IDLE_EVENTS = 192;
const IDLE_WORK_MS = 8000;
// The audio scheduler can begin 9.5 s before the tap. Avoid killing
// and regenerating a medium-length reply before that tap arrives.
// Still one interruptible job, with a strict time AND event budget.
const AUDIO_IDLE_WORK_MS = 10500;
const AUDIO_IDLE_EVENTS = 240;
const MAX_PREDICTION_BYTES = 2 * 1024 * 1024;
const MAX_JOB_BYTES = 16 * 1024 * 1024;
const MAX_TURN_WALL_MS = 5 * 60 * 1000;
const RELAYABLE = new Set(['koboldcpp', 'openai-compat', 'remote-api']);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const scopeKey = (user, avatar, chat) => JSON.stringify([String(user || ''), String(avatar || ''), String(chat || '')]);
const jobKey = (user, id) => `${String(user || '')}\0${String(id || '')}`;
const isLiveJobState = (state) => state === 'running' || state === 'queued';
const sameStory = (job, user, avatar, chat) => job.user === user && job.avatar === String(avatar || '') && job.chat === String(chat || '');

function validId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(id);
}

function terminalStateFor(job, fallback = 'error') {
    if (!job.stopping) return fallback;
    return job.stopping === 'error' ? 'error' : 'aborted';
}

function publicJob(job) {
    return {
        id: job.id,
        state: job.state,
        bytes: job.bytes,
        type: job.type,
        chat: job.chat,
        chatLength: job.chatLength,
        device: job.device,
        listening: job.listeners.size,
        delivered: job.delivered,
        createdAt: job.createdAt,
        endedAt: job.endedAt,
        status: job.status,
        error: String(job.errorText || '').slice(0, 500),
        ...(job.errorCode ? { code: job.errorCode } : {}),
    };
}

export function createTurnRelay({
    engine = null,
    llm = null,
    userKey,
    memory,
    promptCache = null,
    canPredict = () => false,
    audioAhead,
    maxTurnMs = MAX_TURN_WALL_MS,
}) {
    const cache = promptCache || createPromptCache({ memory });
    const jobs = new Map();
    const startGates = new Map();
    // The model runs one request at a time. This slot has no turn ID, is
    // never enumerated by recovery and cannot be read through the public API.
    let prediction = null;
    let cancelling = null;

    const getJob = (request) => {
        const user = userKey(request);
        const job = jobs.get(jobKey(user, String(request.query.id || '')));
        return job && job.user === user ? job : null;
    };

    function wipeChunks(job) {
        if (!job) return;
        for (const chunk of job.chunks) {
            if (Buffer.isBuffer(chunk)) chunk.fill(0);
        }
        job.chunks = [];
    }

    function sendTextError(response, status, message, code = '') {
        if (!response || response.headersSent) return null;
        if (code) {
            response.status(status).set('Cache-Control', 'no-store').json({ error: String(message || ''), code });
            return null;
        }
        response.status(status).type('text/plain; charset=utf-8').send(String(message || ''));
        return null;
    }

    const sendRouteChanged = (response) => sendTextError(response, 410, 'AI route changed — rebuilding turn.', 'prompt_expired');
    const sendStatus = (response, status) => { response.sendStatus(status); return null; };

    function sendQueued(job, response) {
        if (!response || response.headersSent) return;
        response.status(202).set('X-Relay-Job', job.id).json(publicJob(job));
    }

    function evictJob(key, job) {
        wipeChunks(job);
        job.errorText = '';
        jobs.delete(key);
    }

    function prune() {
        const now = Date.now();
        for (const [key, job] of [...jobs]) {
            if (isLiveJobState(job.state)) continue;
            if (now - (job.endedAt || job.createdAt) > KEEP_MS) {
                evictJob(key, job);
            }
        }
        const rankEviction = (a, b) => {
            if (a[1].delivered !== b[1].delivered) return a[1].delivered ? -1 : 1;
            return a[1].createdAt - b[1].createdAt;
        };
        const evictExcess = (entries, limit) => {
            if (entries.length <= limit) return;
            const candidates = entries.filter(([, j]) => !isLiveJobState(j.state)).sort(rankEviction);
            let excess = entries.length - limit;
            for (const [key, job] of candidates) {
                if (excess <= 0) break;
                evictJob(key, job);
                excess--;
            }
        };
        const byUser = new Map();
        for (const entry of jobs.entries()) {
            const list = byUser.get(entry[1].user) || [];
            list.push(entry);
            byUser.set(entry[1].user, list);
        }
        for (const list of byUser.values()) evictExcess(list, TENANT_LIMITS.jobsPerUser);
        evictExcess([...jobs.entries()], TENANT_LIMITS.jobsGlobal);
    }

    function cancelAudio(job) {
        job.audio?.abort.abort();
        job.audio = null;
    }

    function scheduleAudio(job, complete) {
        const turn = job.audio;
        if (!turn || turn.abort.signal.aborted) return;
        const chunks = complete ? job.chunks : null;
        setImmediate(() => {
            if (turn.abort.signal.aborted) return;
            try { audioAhead?.(turn, chunks)?.catch(() => {}); }
            catch { /* the reader can always generate on demand */ }
        });
    }

    function finish(job, state) {
        if (!isLiveJobState(job.state)) return;
        job.state = state;
        job.endedAt = Date.now();
        for (const listener of [...job.listeners]) { try { listener.end(); } catch { /* gone */ } }
        job.listeners.clear();
        job.resolveEnded();
        if (state === 'done' && job.bytes && !job.stopping) scheduleAudio(job, true);
        else cancelAudio(job);
        if (state === 'done' && job.bytes > 0 && (job.ackedBytes || 0) >= job.bytes) {
            job.delivered = true;
            wipeChunks(job);
        } else if (job.privateTry && (state === 'aborted' || state === 'error')) {
            wipeChunks(job);
        }
        if (job.predicting) {
            clearTimeout(job.workTimer);
            if (state !== 'done' || !job.bytes) forgetPrediction(job);
            return;
        }
        if (job.privateTry) return;
        const seconds = ((job.endedAt - job.createdAt) / 1000).toFixed(1);
        console.info(`[depart-relay] Turn ${job.id} ${state} after ${seconds}s (${job.bytes} bytes)`);
    }

    function countUserListeners(user) {
        let total = 0;
        for (const j of jobs.values()) {
            if (j.user === user && isLiveJobState(j.state)) total += j.listeners.size;
        }
        return total;
    }

    function sendFrom(job, response, from) {
        if (isLiveJobState(job.state)) {
            if (job.listeners.size >= TENANT_LIMITS.maxListenersPerJob
                || countUserListeners(job.user) >= TENANT_LIMITS.maxStreamListenersPerUser) {
                if (!response.headersSent) {
                    response.set('Retry-After', '2');
                    sendTextError(response, 429, 'Too many active turn streams');
                }
                return false;
            }
        }
        response.status(200);
        response.set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
            'X-Relay-Job': job.id,
        });
        response.flushHeaders();
        let offset = 0;
        for (const chunk of job.chunks) {
            const end = offset + chunk.length;
            if (end > from) response.write(from > offset ? chunk.subarray(from - offset) : chunk);
            offset = end;
        }
        if (!isLiveJobState(job.state)) {
            response.end();
            return true;
        }
        job.listeners.add(response);
        response.on('close', () => job.listeners.delete(response));
        return true;
    }

    async function abortModel(job) {
        const target = job?.targetEngine || engine;
        if (!target || target.isRemote || typeof target.abort !== 'function') return;
        try {
            const reply = await target.abort({ genkey: job.genkey || '' });
            if (!reply.ok && !job.privateTry && !job.predicting) console.warn(`[depart-relay] The model didn't accept the stop: ${reply.status}`);
        } catch (error) {
            if (!job.privateTry && !job.predicting) console.warn('[depart-relay] Could not reach the model to stop it:', error?.message || error);
        }
    }

    function stopJob(job, why) {
        if (job.stopPromise) return job.stopPromise;
        if (!isLiveJobState(job.state)) return Promise.resolve();
        job.stopping = why;
        const terminalState = terminalStateFor(job, 'aborted');
        job.stopPromise = (async () => {
            if (job.upstreamStarted) await abortModel(job);
            job.controller.abort();
            await Promise.race([job.ended, sleep(STOP_WAIT_MS)]);
            finish(job, terminalState);
        })();
        return job.stopPromise;
    }

    function forgetPrediction(job) {
        if (prediction === job) prediction = null;
        cancelAudio(job);
        clearTimeout(job.expiry);
        clearTimeout(job.workTimer);
        wipeChunks(job);
        job.errorText = '';
    }

    function cancelPrediction() {
        if (!prediction) return cancelling;
        const job = prediction;
        forgetPrediction(job);
        if (job.state === 'running') {
            cancelling = stopJob(job, 'unused').finally(() => { cancelling = null; });
        }
        return cancelling;
    }

    function admitPrediction(key) {
        if (!prediction || prediction.key !== key || prediction.upstreamStarted
            || !canPredict({ user: prediction.user, avatar: prediction.avatar, chat: prediction.chat, tryId: prediction.tryId || undefined })) {
            return false;
        }
        prediction.upstreamStarted = true;
        return true;
    }

    function registerRoutes(router) {
        router.post('/predict/cancel', (request, response) => {
            const { key, after, device } = request.body || {};
            const user = userKey(request);
            const prior = jobs.get(jobKey(user, after));
            if (prior && prior.user === user && prior.device === device) {
                prior.offered = true;
                if (prediction?.after === after && prediction.key === key && prediction.user === user) cancelPrediction();
            }
            response.status(204).end();
        });
        router.post('/predict', (request, response) => start(request, response, true));
        router.post('/start', (request, response) => start(request, response, false));

        function resolveTurnRequest(request, response, predicting) {
            const rawBody = predicting ? request.body?.data : request.body;
            const fields = predicting ? request.body : request.query;
            const key = predicting ? fields?.key : request.headers['x-depart-prediction'];
            const id = predicting ? key : String(request.query.id || '');
            if (!validId(id) || !rawBody || typeof rawBody !== 'object') return sendTextError(response, 400, 'Bad relay request');
            const body = { ...rawBody };
            if (!RELAYABLE.has(body.api_type) || body.stream !== true) {
                return sendTextError(response, 422, 'Only streamed LLM turns (koboldcpp / openai-compat / remote-api) can be relayed');
            }
            delete body.api_server;
            delete body.genkey;
            const { role } = tenantContext(request);
            const user = userKey(request);
            const avatar = String(fields.avatar || '');
            const chat = String(fields.chat || '');
            const device = String(fields.device || '').slice(0, 64);
            const chatLength = Number(fields.len) || 0;
            const type = String(fields.type || '');
            const mode = predicting ? fields.audio : request.headers['x-depart-read'];
            const optedIn = Boolean(audioAhead && type === 'normal' && ['full', 'dialogue', 'narrator'].includes(mode));
            const held = memory?.get(user, chat, avatar || undefined);
            if (request.headers['x-depart-try'] === '1' && !held) return sendStatus(response, 409);
            if ((body.depart_try_id || held?.isolated) && body.depart_try_id !== held?.id) return sendStatus(response, 409);
            if (held) {
                memory?.touch?.(held);
                body.depart_try_id = held.id;
            }
            const route = llm
                ? llm.resolve('story', { tryId: held?.id || '', isTry: !!held, heldStory: held, isAdmin: role === 'admin' })
                : (engine
                    ? { ok: true, mode: 'local', isRemote: false, engine, model: '', routeEpoch: 0 }
                    : { ok: false, status: 503, code: 'no_engine', error: 'Story engine unavailable.' });
            if (!route.ok) return sendTextError(response, route.status || 503, route.error, route.code || '');
            if (predicting && route.isRemote) return sendStatus(response, 409);

            let tokenResolved = false;
            if (typeof body.depart_prompt_token === 'string' && body.depart_prompt_token) {
                const hit = cache.get(body.depart_prompt_token, { user, avatar, chat, tryId: held?.id || '' });
                if (!hit) return sendTextError(response, 410, 'Prompt expired', 'prompt_expired');
                if (llm && ((hit.routeEpoch && hit.routeEpoch !== route.routeEpoch) || hit.routeMode !== route.mode)) {
                    return sendRouteChanged(response);
                }
                if (hit.routeMode === 'api' && Array.isArray(hit.messages)) {
                    body.messages = hit.messages;
                    body.system = hit.system || '';
                    body.systemStable = Boolean(hit.systemStable);
                    body.stablePrefixMsgCount = hit.stablePrefixMsgCount || 0;
                    body.api_type = 'remote-api';
                    if (hit.model) body.model = hit.model;
                } else {
                    body.prompt = hit.prompt;
                }
                delete body.depart_prompt_token;
                tokenResolved = true;
            }
            if (route.isRemote) {
                if (!tokenResolved) {
                    if (body.api_type !== 'remote-api') return sendRouteChanged(response);
                    if (!Array.isArray(body.messages) && !body.prompt) {
                        return sendTextError(response, 400, 'Missing prompt messages for remote turn.');
                    }
                    const maxAllowed = role === 'admin' ? 8192 : 4096;
                    const requestedMax = Number(body.max_tokens || body.max_new_tokens || 2048) || 2048;
                    body.max_tokens = Math.max(16, Math.min(maxAllowed, requestedMax));
                    if (JSON.stringify(body.messages || body.prompt || '').length > 2 * 1024 * 1024) {
                        return sendTextError(response, 413, 'Prompt payload is too large for remote turn.');
                    }
                }
                body.api_type = 'remote-api';
                body.model = route.model;
            } else if (body.api_type === 'remote-api') {
                return sendRouteChanged(response);
            }
            const scope = scopeKey(user, avatar, chat);
            const hash = createHash('sha256')
                .update(JSON.stringify({ ...body, depart_user: user, depart_avatar: avatar, depart_chat: chat }))
                .digest('hex');
            return {
                predicting, id, key, after: fields.after, body, role, user, avatar, chat,
                device, chatLength, type, mode, optedIn, held, route, scope, hash,
            };
        }

        function prepareJobLaunch(req, response, now) {
            if (req.held && memory.get(req.user, req.chat, req.avatar || undefined) !== req.held) return sendStatus(response, 409);
            if (llm && req.route.routeEpoch !== llm.routeEpoch) return sendRouteChanged(response);
            const controller = new AbortController();
            const jobGenkey = (!req.predicting && !req.held && req.id) ? `dep_${req.id}` : '';
            const args = {
                body: req.body,
                ctx: { user: req.user, role: req.role, avatar: req.avatar, chat: req.chat, tryId: req.held?.id || '' },
                idleKey: req.predicting ? req.key : '',
                genkey: jobGenkey,
                signal: controller.signal,
            };
            let resolveEnded = () => {};
            const ended = new Promise(resolve => { resolveEnded = resolve; });
            const job = {
                id: req.predicting ? null : req.id,
                genkey: jobGenkey,
                predicting: req.predicting,
                audio: req.optedIn ? {
                    mode: req.mode, id: req.predicting ? null : req.id,
                    user: req.user, avatar: req.avatar, chat: req.chat,
                    tryId: req.held?.id || '', isRemote: Boolean(req.route?.isRemote), abort: new AbortController(),
                } : null,
                user: req.user, avatar: req.avatar, chat: req.chat, scope: req.scope, hash: req.hash,
                privateTry: !!req.held, type: req.type, chatLength: req.chatLength, device: req.device,
                createdAt: now, endedAt: 0, state: 'running', status: 0, errorText: '', errorCode: '',
                targetEngine: req.route.engine, isRemote: req.route.isRemote,
                chunks: [], bytes: 0, delivered: false, stopping: '', upstreamStarted: false,
                listeners: new Set(), controller, ended, resolveEnded,
            };
            return { job, args };
        }

        function handlePredict(req, response) {
            const now = Date.now();
            const prior = jobs.get(jobKey(req.user, req.after));
            if (!prior || !req.device || !req.avatar || !req.chat || !req.chatLength || req.type !== 'normal'
                || prior.scope !== req.scope || prior.device !== req.device || prior.privateTry !== !!req.held
                || prior.state !== 'done' || !prior.delivered || prior.offered
                || now - prior.endedAt > PREDICTION_MS || !req.body.prompt
                || startGates.size > 0 || prediction || cancelling
                || !canPredict({ user: req.user, avatar: req.avatar, chat: req.chat, tryId: req.held?.id || undefined })
                || [...jobs.values()].some(j => isLiveJobState(j.state) || (j.scope === req.scope && j.createdAt > prior.createdAt))) {
                return sendStatus(response, 409);
            }
            prior.offered = true;
            const built = prepareJobLaunch(req, response, now);
            if (!built) return null;
            const { job, args } = built;
            prediction = job;
            job.key = req.key;
            job.after = req.after;
            job.workTimer = setTimeout(() => {
                if (prediction === job && job.state === 'running') cancelPrediction();
            }, job.audio ? AUDIO_IDLE_WORK_MS : IDLE_WORK_MS);
            job.workTimer.unref?.();
            job.expiry = setTimeout(() => { if (prediction === job) cancelPrediction(); }, PREDICTION_MS);
            job.expiry.unref?.();
            response.status(202).end();
            return { job, args, response: null };
        }

        async function handleStart(req, response) {
            const prev = startGates.get(req.user);
            let done;
            const gate = new Promise(resolve => { done = resolve; });
            startGates.set(req.user, gate);
            const releaseGate = () => {
                if (startGates.get(req.user) === gate) startGates.delete(req.user);
                done();
            };
            try {
                if (prev) await prev;
                const now = Date.now();
                const known = jobs.get(jobKey(req.user, req.id));
                if (known) {
                    if (known.user !== req.user || known.scope !== req.scope) return void sendTextError(response, 409, 'Turn id in use');
                    if (known.state === 'queued') return void sendQueued(known, response);
                    if (known.state === 'error' && known.bytes === 0) {
                        return void sendTextError(response, known.status >= 400 ? known.status : 502, known.errorText, known.errorCode || '');
                    }
                    return void sendFrom(known, response, 0);
                }

                const slot = prediction;
                if (slot && slot.key === req.key && slot.scope === req.scope && slot.device === req.device
                    && slot.chatLength === req.chatLength && req.type === 'normal' && slot.hash === req.hash
                    && now < slot.createdAt + PREDICTION_MS && slot.status === 200 && slot.upstreamStarted
                    && !slot.stopping && (slot.state === 'running' || slot.state === 'done')) {
                    clearTimeout(slot.expiry);
                    clearTimeout(slot.workTimer);
                    delete slot.workTimer;
                    prediction = null;
                    Object.assign(slot, { predicting: false, id: req.id, createdAt: now, endedAt: slot.endedAt ? now : 0 });
                    if (slot.audio) {
                        if (slot.audio.mode === req.mode) slot.audio.id = req.id;
                        else cancelAudio(slot);
                    }
                    delete slot.key;
                    delete slot.after;
                    delete slot.expiry;
                    jobs.set(jobKey(req.user, req.id), slot);
                    prune();
                    response.set('X-Depart-Prepared', '1');
                    return void sendFrom(slot, response, 0);
                }
                if (prediction || cancelling) await cancelPrediction();
                for (const job of jobs.values()) {
                    if (job.scope !== req.scope || job.hash !== req.hash || job.delivered
                        || (!isLiveJobState(job.state) && job.state !== 'done')
                        || (job.state === 'done' && job.bytes === 0)
                        || now - job.createdAt > REPLAY_MS) continue;
                    if (!job.privateTry) console.info(`[depart-relay] Sending turn ${job.id} again (it hadn't reached the phone)`);
                    return void (job.state === 'queued' ? sendQueued(job, response) : sendFrom(job, response, 0));
                }

                for (const job of [...jobs.values()]) {
                    if (job.user === req.user && (isLiveJobState(job.state) || job.stopPromise)) await stopJob(job, 'replaced');
                }
                const built = prepareJobLaunch(req, response, now);
                if (!built) return null;
                jobs.set(jobKey(req.user, req.id), built.job);
                prune();
                if (!built.job.privateTry) console.info(`[depart-relay] Turn ${req.id} started (${built.job.type || 'turn'})`);
                return { job: built.job, args: built.args, response };
            } finally {
                releaseGate();
            }
        }

        async function start(request, response, predicting) {
            const req = resolveTurnRequest(request, response, predicting);
            if (!req) return;
            const launch = predicting ? handlePredict(req, response) : await handleStart(req, response);
            if (launch) return runJob(launch.job, launch.args, launch.response);
        }

        async function runJob(job, args, response) {
            let upstream;
            let stallTimer = null;
            let wallTimer = null;
            let sentAccepted = false;
            const armStall = (ms, reason) => {
                clearTimeout(stallTimer);
                stallTimer = setTimeout(() => {
                    if (job.state !== 'running' || job.stopping) return;
                    job.errorText = reason;
                    void stopJob(job, 'error');
                }, ms);
                stallTimer.unref?.();
            };
            const armWallCap = () => {
                if (wallTimer || job.predicting || !(maxTurnMs > 0)) return;
                wallTimer = setTimeout(() => {
                    if (!isLiveJobState(job.state) || job.stopping) return;
                    job.errorText = 'Story turn reached the maximum generation time limit';
                    void stopJob(job, 'error');
                }, maxTurnMs);
                wallTimer.unref?.();
            };
            const clearStall = () => {
                clearTimeout(stallTimer);
                stallTimer = null;
                clearTimeout(wallTimer);
                wallTimer = null;
            };
            const onQueued = () => {
                if (job.predicting || job.stopping || !isLiveJobState(job.state)) return;
                job.state = 'queued';
                if (response && !response.headersSent && !sentAccepted) {
                    sentAccepted = true;
                    sendQueued(job, response);
                }
            };
            const onAdmitted = () => {
                if (job.stopping || !isLiveJobState(job.state)) return;
                job.state = 'running';
                if (!job.predicting) job.upstreamStarted = true;
                armWallCap();
                armStall(180000, 'Story model timed out while reading prompt');
            };
            try {
                if (job.isRemote) onAdmitted();
                const pending = job.targetEngine.complete({ ...args, onQueued, onAdmitted });
                if (job.audio) scheduleAudio(job, false);
                upstream = await pending;
            } catch (error) {
                clearStall();
                const state = terminalStateFor(job, 'error');
                const errStatus = state === 'aborted' ? 499 : 502;
                job.status = errStatus;
                if (!job.errorText || !job.stopping) {
                    job.errorText = job.privateTry ? 'Story model unavailable' : String(error?.message || error);
                }
                finish(job, state);
                if (!sentAccepted) sendTextError(response, errStatus, job.errorText, job.errorCode || '');
                return;
            }

            job.status = upstream.status;
            if (!upstream.ok) {
                clearStall();
                const state = terminalStateFor(job, 'error');
                let errCode = String(upstream.code || '');
                let cleanErr = '';
                if (job.isRemote) {
                    const parsedErr = await upstream.json?.().catch(() => null);
                    errCode = String(parsedErr?.code || errCode || 'remote_error');
                    cleanErr = String(parsedErr?.error || upstream.errorText || upstream.statusText || '');
                } else {
                    const rawErr = await upstream.text().catch(() => '');
                    if (!job.privateTry) cleanErr = extractUpstreamErrorText(rawErr);
                }
                job.errorCode = errCode;
                job.errorText = job.privateTry
                    ? (upstream.status === 409
                        ? 'This Try is no longer open'
                        : (job.isRemote ? (cleanErr || 'Story model error') : 'Story model error'))
                    : (cleanErr || upstream.statusText || 'Unknown error occurred');
                const errStatus = state === 'aborted' ? 499 : (upstream.status === 401 ? 502 : upstream.status);
                job.status = errStatus;
                finish(job, state);
                if (!sentAccepted) sendTextError(response, errStatus, job.errorText, job.errorCode);
                return;
            }

            if (!upstream.body) {
                clearStall();
                const stoppedState = terminalStateFor(job, job.predicting ? 'done' : 'error');
                if (stoppedState === 'error' && !job.errorText) {
                    job.errorText = 'Story model returned an empty reply';
                }
                finish(job, stoppedState);
                if (response && !sentAccepted) {
                    if (stoppedState === 'error') sendTextError(response, 502, job.errorText);
                    else sendFrom(job, response, 0);
                }
                return;
            }
            const stream = typeof upstream.body.on === 'function' ? upstream.body : Readable.fromWeb(upstream.body);
            armStall(60000, 'Story model stalled mid-reply');
            let events = 0;
            let newline = false;
            stream.on('data', (chunk) => {
                if (job.state !== 'running' || job.stopping) return;
                armStall(60000, 'Story model stalled mid-reply');
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (job.predicting) {
                    if (job.bytes + buffer.length > MAX_PREDICTION_BYTES) {
                        cancelPrediction();
                        return;
                    }
                    for (const byte of buffer) {
                        if (byte === 13) continue;
                        if (byte === 10 && newline && ++events >= (job.audio ? AUDIO_IDLE_EVENTS : IDLE_EVENTS)) {
                            cancelPrediction();
                            return;
                        }
                        newline = byte === 10;
                    }
                }
                if (job.bytes + buffer.length <= MAX_JOB_BYTES) {
                    job.chunks.push(buffer);
                    job.bytes += buffer.length;
                }
                for (const listener of [...job.listeners]) {
                    try { listener.write(buffer); } catch { job.listeners.delete(listener); }
                }
            });
            stream.on('end', () => {
                clearStall();
                let stoppedState = terminalStateFor(job, 'done');
                const remoteStreamErr = upstream.streamError || null;
                if (stoppedState === 'done' && remoteStreamErr) {
                    stoppedState = 'error';
                    job.errorText = String(remoteStreamErr.error || 'Remote story stream failed.');
                    job.errorCode = String(remoteStreamErr.code || 'remote_error');
                } else if (stoppedState === 'done' && job.bytes === 0 && !job.predicting) {
                    stoppedState = 'error';
                    if (!job.errorText) job.errorText = 'Story model returned an empty reply';
                }
                finish(job, stoppedState);
            });
            stream.on('error', (error) => {
                clearStall();
                if (!job.stopping) {
                    job.errorText = job.privateTry ? 'Story model connection interrupted' : String(error?.message || error);
                }
                finish(job, terminalStateFor(job, 'error'));
            });
            stream.on('close', () => {
                clearStall();
                finish(job, terminalStateFor(job, 'error'));
            });
            if (response && !sentAccepted) {
                if (job.state === 'error' && job.bytes === 0) {
                    sendTextError(response, 502, job.errorText || 'Story model returned an empty reply');
                } else {
                    sendFrom(job, response, 0);
                }
            }
        }

        router.get('/stream', (request, response) => {
            const job = getJob(request);
            if (!job) return sendTextError(response, 404, 'No such turn');
            if (job.state === 'error' && job.bytes === 0) return sendTextError(response, job.status >= 400 ? job.status : 502, job.errorText, job.errorCode || '');
            sendFrom(job, response, Math.max(0, Math.floor(Number(request.query.from) || 0)));
        });

        router.get('/status', (request, response) => {
            const job = getJob(request);
            if (!job) return response.status(404).json({ state: 'missing' });
            response.json(publicJob(job));
        });

        router.post('/ack', (request, response) => {
            const job = getJob(request);
            if (!job) return response.status(404).json({ state: 'missing' });
            const received = Number(request.query.received) || 0;
            job.ackedBytes = Math.max(job.ackedBytes || 0, received);
            if (!isLiveJobState(job.state) && job.ackedBytes >= job.bytes) {
                job.delivered = true;
                wipeChunks(job);
            }
            response.json(publicJob(job));
        });

        router.post('/abort', async (request, response) => {
            const job = getJob(request);
            if (!job) return response.status(404).json({ state: 'missing' });
            job.delivered = true;
            cancelAudio(job);
            await stopJob(job, 'stopped');
            wipeChunks(job);
            response.json(publicJob(job));
        });

        router.get('/pending', (request, response) => {
            const user = userKey(request);
            const avatar = String(request.query.avatar || '');
            const chat = String(request.query.chat || '');
            const now = Date.now();
            let latest = null;
            for (const job of jobs.values()) {
                if (!sameStory(job, user, avatar, chat) || job.delivered) continue;
                if (!isLiveJobState(job.state) && job.state !== 'done') continue;
                if (now - job.createdAt > REPLAY_MS) continue;
                if (!latest || job.createdAt > latest.createdAt) latest = job;
            }
            response.json(latest ? publicJob(latest) : {});
        });
    }

    function purgeJobs(predicate, reason) {
        let count = 0;
        for (const [key, job] of [...jobs.entries()]) {
            if (!predicate(job)) continue;
            if (isLiveJobState(job.state)) {
                job.stopping = reason;
                if (job.upstreamStarted) void abortModel(job);
                try { job.controller.abort(); } catch { /* already ended */ }
                finish(job, 'aborted');
            }
            cancelAudio(job);
            evictJob(key, job);
            count++;
        }
        return count;
    }

    function dropFor(file, avatar, user = null) {
        cache.clearFor(file, avatar, user);
        if (prediction && sameStory(prediction, prediction.user, avatar, file)
            && (user === null || prediction.user === user)) cancelPrediction();
        return purgeJobs(
            job => sameStory(job, job.user, avatar, file) && (user === null || job.user === user),
            'deleted',
        );
    }

    function evictUser(user) {
        const handle = String(user || '');
        if (!handle) return 0;
        cache.evictUser(handle);
        if (prediction && prediction.user === handle) cancelPrediction();
        return purgeJobs(job => job.user === handle, 'evicted');
    }

    async function shutdown() {
        cache.clear();
        await cancelPrediction();
        for (const job of jobs.values()) {
            cancelAudio(job);
            if (isLiveJobState(job.state)) await stopJob(job, 'shutdown');
            wipeChunks(job);
            job.errorText = '';
        }
        jobs.clear();
    }

    function clearTokenCache() {
        cancelPrediction();
        cache.clear();
    }

    function hasRunningFor(file, avatar, user = null) {
        for (const job of jobs.values()) {
            if (!isLiveJobState(job.state)) continue;
            if (!sameStory(job, job.user, avatar, file)) continue;
            if (user !== null && job.user !== user) continue;
            return true;
        }
        return false;
    }

    function activeCount() {
        let count = 0;
        for (const job of jobs.values()) {
            if (isLiveJobState(job.state)) count++;
        }
        return count;
    }

    return {
        registerRoutes,
        dropFor,
        evictUser,
        hasRunningFor,
        activeCount,
        clearTokenCache,
        shutdown,
        cancelPrediction,
        admitPrediction,
        putPrompt: cache.put,
        resolvePrompt: cache.resolvePrompt,
        clearPromptsFor: cache.clearFor,
    };
}
