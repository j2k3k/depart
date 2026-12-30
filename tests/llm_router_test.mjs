/**
 * Integration tests for Dual-Engine LLM Router, pure API-only boot (`kcpp.backend: 'none'`),
 * Hybrid Story/Helper splitting, live mid-game switching via `POST /api/relay/routing`,
 * Try-privacy matrix (`auto` | `allow` | `block` + `story.localOnly`), setup key redaction/clearing,
 * cost guardrails (pre-read 204, predict 409, zero outbound /models polling), and UI helpers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import { resolveConfig } from '../server/config.mjs';
import { defaultPainterUnloadLlm } from '../shared/lib/loopback.js';
import { validateRemoteApiInput, computeApiTransition } from '../server/setup-config.mjs';
import { registerSetupRoutes } from '../server/routes/setup-routes.mjs';
import { createDepartServer } from '../server/app.mjs';
import { buildSignedGateHeaders } from '../server/gate/identity.mjs';
import { filterRemoteModels, renderAiTab } from '../web/js/tools-ai.js';
import { renderMemoryTab } from '../web/js/tools-memory.js';
import { parseSseChunk, streamRelayTurn, resumePendingTurn } from '../web/js/stream.js';
import { createLlmBackend } from '../server/relay/llm-backend.mjs';
import { createFrontDoor } from '../server/relay/front-door.mjs';
import { createKvBorrowCache } from '../server/relay/memory-cache.mjs';
import { createTurnRunner } from '../web/js/turn-runner.js';
import { rawHttpReq } from './lib/fixtures.mjs';

function makeMockStream(chunks) {
    let idx = 0;
    const stream = new Readable({
        read() {
            if (idx >= chunks.length) {
                this.push(null);
                return;
            }
            const item = chunks[idx++];
            queueMicrotask(() => {
                if (!this.destroyed) this.push(Buffer.from(item, 'utf8'));
            });
        },
    });
    stream.setTimeout = () => {};
    return stream;
}

function createMockRemoteTransport(logCalls, { models = [{ id: 'anthropic/claude-sonnet-4.6', context_length: 200000 }, { id: 'openai/gpt-4.1-mini', context_length: 128000 }] } = {}) {
    return ({ parsed }) => ({
        async openRequest(opts) {
            const bodyObj = opts.body ? JSON.parse(opts.body.toString('utf8')) : null;
            logCalls.push({ host: parsed.hostPort, subPath: opts.subPath, method: opts.method, headers: opts.headers, bodyObj });
            if (opts.subPath === '/models') {
                return { status: 200, headers: {}, res: makeMockStream([JSON.stringify({ data: models })]) };
            }
            if (bodyObj?.stream) {
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([
                        `data: ${JSON.stringify({ choices: [{ delta: { content: `Remote reply from ${bodyObj.model}.` } }] })}\n\n`,
                        'data: [DONE]\n\n',
                    ]),
                };
            }
            return {
                status: 200,
                headers: {},
                res: makeMockStream([JSON.stringify({ choices: [{ message: { content: `Helper from ${bodyObj?.model}` } }] })]),
            };
        },
        destroy() {},
    });
}

async function startMockLocalOpenAiServer() {
    const hits = [];
    const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c.toString('utf8'); });
        req.on('end', () => {
            const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
            hits.push({ url: req.url, method: req.method, body });
            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ data: [{ id: 'local-gemma-31b' }] }));
            }
            if (req.url === '/props') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 32768 }, total_slots: 1 }));
            }
            if (body.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('data: {"choices":[{"text":"Local reply from mock engine."}]}\n\n');
                res.write('data: [DONE]\n\n');
                return res.end();
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ text: 'Local helper reply' }] }));
        });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    return {
        port,
        hits,
        close: () => new Promise(r => srv.close(r)),
    };
}

test('config & setup: backend=none, flat api schema, env overrides, privateHosts, and key transition clearing', () => {
    assert.equal(defaultPainterUnloadLlm({ provider: 'mflux', llmBackend: 'none' }), false);
    assert.equal(defaultPainterUnloadLlm({ provider: 'mflux', llmBackend: 'koboldcpp' }), true);

    const cfg = resolveConfig({
        ignoreConfigFile: true,
        env: {
            DEPART_LLM_BACKEND: 'none',
            DEPART_API_ENABLED: '1',
            DEPART_API_PROVIDER: 'anthropic',
            DEPART_API_KEY: 'sk-ant-test',
            DEPART_API_MODEL: 'claude-sonnet-4-6',
            DEPART_API_HELPER_MODEL: 'claude-haiku-4-5',
            DEPART_API_MAX_CONTEXT: '65536',
            DEPART_API_PRIVATE_HOSTS: '192.168.1.50:11434, 127.0.0.1:5011',
        },
    });
    assert.equal(cfg.kcpp.backend, 'none');
    assert.equal(cfg.kcpp.protectTries, false);
    assert.equal(cfg.painter.unloadLlm, false);
    assert.equal(cfg.api.enabled, true);
    assert.equal(cfg.api.protocol, 'anthropic');
    assert.equal(cfg.api.storyRoute, 'api');
    assert.equal(cfg.api.helperRoute, 'api');
    assert.equal(cfg.api.maxContext, 65536);
    assert.deepEqual(cfg.api.privateHosts, ['192.168.1.50:11434']);

    // Public endpoints require an API key; privateHosts allow keyless LAN servers
    const pubNoKey = validateRemoteApiInput({
        enabled: true, provider: 'openrouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '',
    });
    assert.equal(pubNoKey.ok, false);
    assert.equal(pubNoKey.code, 'api_key_required');

    const lanNoKey = validateRemoteApiInput({
        enabled: true, provider: 'custom', protocol: 'openai-chat', baseUrl: 'http://192.168.1.50:11434/v1', apiKey: '',
    }, { privateHosts: ['192.168.1.50:11434'] });
    assert.equal(lanNoKey.ok, true);
    assert.equal(lanNoKey.value.isPrivateEndpoint, true);

    // Key clearing on host change
    const sameTr = computeApiTransition({
        currentCfg: cfg,
        patch: { enabled: true, baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', apiKeyProvided: false, clearApiKey: false },
    });
    assert.equal(sameTr.canReuseSavedKey, true);
    assert.equal(sameTr.resolvedApiKey, 'sk-ant-test');

    const changedTr = computeApiTransition({
        currentCfg: cfg,
        patch: { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', protocol: 'openai-chat', apiKeyProvided: false, clearApiKey: false },
    });
    assert.equal(changedTr.canReuseSavedKey, false);
    assert.equal(changedTr.clearApiKey, true);
    assert.equal(changedTr.resolvedApiKey, '');
});

test('pure API-only server boot (kcpp.backend=none): zero local LLM, zero outbound /models poll, pre-read 204, story+helper routing, and Try blocking', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-api-only-'));
    const cfgPath = path.join(tmpDir, 'config.local.json');
    const remoteCalls = [];
    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmpDir, 'data'),
        modelsDir: path.join(tmpDir, 'models'),
        kcpp: { backend: 'none' },
        tts: { backend: 'none' },
        painter: { provider: 'none' },
        api: {
            enabled: true,
            provider: 'openrouter',
            protocol: 'openai-chat',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'sk-or-test-secret-0001',
            model: 'anthropic/claude-sonnet-4.6',
            helperModel: 'openai/gpt-4.1-mini',
            maxContext: 65536,
            storyRoute: 'api',
            helperRoute: 'api',
            remoteTries: 'auto',
            privateHosts: ['192.168.1.50:11434'],
        },
    }, null, 2), { mode: 0o600 });

    const server = await createDepartServer({
        configPath: cfgPath,
        port: 0,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        setupRemoteTransport: createMockRemoteTransport(remoteCalls),
    });
    const port = await server.listen();
    const base = `http://127.0.0.1:${port}`;

    try {
        // 1. /ping, /health, /models, /props work cleanly with zero local KoboldCpp and 0 outbound calls
        const ping = await (await fetch(`${base}/api/relay/ping`)).json();
        assert.equal(ping.ok, true);
        assert.equal(ping.backend, 'none');
        assert.equal(ping.predict, false);
        assert.equal(ping.routing.apiEnabled, true);
        assert.equal(ping.routing.storyRoute, 'api');
        assert.equal(ping.routing.effectiveTryMode, 'api-warn');

        const modelsRes = await (await fetch(`${base}/api/relay/models`)).json();
        assert.equal(modelsRes.backend, 'none');
        assert.equal(modelsRes.nCtx, 65536);
        assert.equal(modelsRes.routing.model, 'anthropic/claude-sonnet-4.6');
        assert.equal(remoteCalls.length, 0, 'GET /api/relay/models must make ZERO outbound calls');

        const propsRes = await fetch(`${base}/api/backends/text-completions/props`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(propsRes.status, 200);
        assert.equal((await propsRes.json()).n_ctx, 65536);

        // 2. Lazy admin-only GET /api/relay/remote-models fetches and caches models
        const rm1 = await (await fetch(`${base}/api/relay/remote-models`)).json();
        assert.equal(rm1.ok, true);
        assert.equal(rm1.models.length, 2);
        assert.equal(remoteCalls.length, 1);
        const rm2 = await (await fetch(`${base}/api/relay/remote-models`)).json();
        assert.equal(rm2.cached, true);
        assert.equal(remoteCalls.length, 1, 'second /remote-models call uses 5-min cache');

        // 3. Cost guardrails: /pre-read returns 204 and /name-breakers returns [] with 0 remote calls
        const preCount = remoteCalls.length;
        const preRes = await fetch(`${base}/api/depart/pre-read`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lastStoryText: 'Hello', avatar: 'Narrator.png', file: 'Test' }),
        });
        assert.equal(preRes.status, 204);
        const nbRes = await (await fetch(`${base}/api/relay/name-breakers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ names: ['Mira', 'Kael'] }),
        })).json();
        assert.deepEqual(nbRes.breakers, []);
        assert.equal(remoteCalls.length, preCount);

        // 4. End-to-end build-prompt -> /start remote SSE streaming
        const built = await (await fetch(`${base}/api/depart/build-prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Narrator.png',
                file: 'RemoteStory',
                chat: [{ name: 'Traveler', is_user: true, mes: 'I light the torch.' }],
                chatMetadata: { depart: { title: 'RemoteStory' } },
                settings: { windowPreset: 'full', length: 'short', style: 'balanced', skipThinking: true },
                usePromptToken: true,
                stream: true,
            }),
        })).json();
        assert.ok(built.promptToken, 'prompt token minted for chat messages');
        assert.equal(built.params.api_type, 'remote-api');
        assert.equal(built.params.messages, undefined, 'messages kept server-side behind prompt token');
        assert.equal(built.route.mode, 'api');

        const startRes = await fetch(`${base}/api/relay/start?id=turn_api_01&avatar=Narrator.png&chat=RemoteStory&type=normal&len=1`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(built.params),
        });
        assert.equal(startRes.status, 200);
        const streamText = await startRes.text();
        assert.ok(streamText.includes('Remote reply from anthropic/claude-sonnet-4.6.'));

        // 5. Helper routes to distinct helperModel
        const helperRes = await (await fetch(`${base}/api/depart/helper`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Narrator.png',
                file: 'RemoteStory',
                systemPrompt: 'Summarize briefly.',
                prompt: 'The traveler lit a torch.',
                responseLength: 120,
            }),
        })).json();
        assert.equal(helperRes.text, 'Helper from openai/gpt-4.1-mini');

        // 6. Speculative /predict rejected cleanly on remote
        const predRes = await fetch(`${base}/api/relay/predict`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: 'pred_001', after: 'turn_api_01', avatar: 'Narrator.png', chat: 'RemoteStory', device: 'd1', len: 1, type: 'normal', data: { api_type: 'remote-api', stream: true, messages: [{ role: 'user', content: 'x' }] } }),
        });
        assert.equal(predRes.status, 409);

        // 7. Try blocking in API-only mode
        const blockRes = await (await fetch(`${base}/api/relay/routing`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ remoteTries: 'block' }),
        })).json();
        assert.equal(blockRes.ok, true);
        assert.equal(blockRes.routing.effectiveTryMode, 'api-blocked');

        const tryCreateRes = await fetch(`${base}/api/relay/memory/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar: 'Narrator.png', file: 'Depart Try blocked1', parent: 'RemoteStory', book: 'Book Try 1', isolated: true, protocol: ping.version }),
        });
        assert.equal(tryCreateRes.status, 409);
        assert.equal((await tryCreateRes.json()).code, 'remote-tries-blocked');

        // 8. Setup status redacts apiKey and preserves privateHosts
        const setupStatus = await (await fetch(`${base}/api/setup/status`)).json();
        assert.equal(setupStatus.api.hasApiKey, true);
        assert.equal(setupStatus.api.apiKey, undefined);
        assert.deepEqual(setupStatus.api.privateHosts, ['192.168.1.50:11434']);

        // Verify persisted config still holds apiKey & privateHosts intact
        const onDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.equal(onDisk.api.remoteTries, 'block');
        assert.equal(onDisk.api.apiKey, 'sk-or-test-secret-0001');
        assert.deepEqual(onDisk.api.privateHosts, ['192.168.1.50:11434']);
    } finally {
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Hybrid mode: Story=API + Helpers=Local, Hybrid Try locked localOnly, 410 on route switch race, and Gate member RBAC', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-hybrid-'));
    const cfgPath = path.join(tmpDir, 'config.local.json');
    const localSrv = await startMockLocalOpenAiServer();
    const remoteCalls = [];
    const gateSecret = 'test-gate-proxy-secret-0123456789abcdef';

    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmpDir, 'data'),
        modelsDir: path.join(tmpDir, 'models'),
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: localSrv.port, model: 'local-gemma-31b' },
        tts: { backend: 'none' },
        painter: { provider: 'none' },
        api: {
            enabled: true,
            provider: 'custom',
            protocol: 'openai-chat',
            baseUrl: 'http://192.168.1.50:11434/v1',
            apiKey: '',
            model: 'lan-qwen-72b',
            helperModel: '',
            maxContext: 32768,
            storyRoute: 'api',
            helperRoute: 'local',
            remoteTries: 'auto',
            privateHosts: ['192.168.1.50:11434'],
        },
        gate: { hosts: ['depart.example.ts.net'] },
    }, null, 2), { mode: 0o600 });

    const server = await createDepartServer({
        configPath: cfgPath,
        port: 0,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        gateProxySecret: gateSecret,
        setupRemoteTransport: createMockRemoteTransport(remoteCalls),
    });
    const port = await server.listen();
    const base = `http://127.0.0.1:${port}`;

    try {
        // 1. Helper goes to local server while Story goes to remote LAN server
        const hRes = await (await fetch(`${base}/api/depart/helper`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar: 'Narrator.png', file: 'HybridStory', systemPrompt: 'Brief', prompt: 'Test' }),
        })).json();
        assert.equal(hRes.text, 'Local helper reply');
        assert.equal(remoteCalls.length, 0, 'helper stayed on local engine');

        // 2. Starting a Try under Hybrid remoteTries='auto' stamps localOnly=true and routes Try to local
        const hybridPing = await (await fetch(`${base}/api/relay/ping`)).json();
        const createdTry = await (await fetch(`${base}/api/relay/memory/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar: 'Narrator.png', file: 'Depart Try hybrid1', parent: 'HybridStory', book: 'Book Try H1', isolated: true, protocol: hybridPing.version }),
        })).json();
        assert.equal(createdTry.ok, true);
        assert.equal(createdTry.localOnly, true);

        const tryPrompt = await (await fetch(`${base}/api/depart/build-prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' },
            body: JSON.stringify({
                avatar: 'Narrator.png',
                file: 'Depart Try hybrid1',
                tryId: createdTry.id,
                chat: [{ name: 'Traveler', is_user: true, mes: 'Private try turn' }],
                chatMetadata: { depart: { tryId: createdTry.id, forkOf: { temporary: true } } },
                usePromptToken: true,
                stream: true,
            }),
        })).json();
        assert.equal(tryPrompt.route.mode, 'local', 'Hybrid Try stays strictly local');

        // 3. Even if admin later flips remoteTries='allow', the ALREADY-OPEN localOnly Try stays locked local!
        const flipAllow = await (await fetch(`${base}/api/relay/routing`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ remoteTries: 'allow' }),
        })).json();
        assert.equal(flipAllow.ok, true);

        const stillLocalPrompt = await (await fetch(`${base}/api/depart/build-prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' },
            body: JSON.stringify({
                avatar: 'Narrator.png',
                file: 'Depart Try hybrid1',
                tryId: createdTry.id,
                chat: [{ name: 'Traveler', is_user: true, mes: 'Still local' }],
                chatMetadata: { depart: { tryId: createdTry.id, forkOf: { temporary: true } } },
                usePromptToken: true,
                stream: true,
            }),
        })).json();
        assert.equal(stillLocalPrompt.route.mode, 'local', 'mid-Try privacy downgrade prevented by story.localOnly');

        // 4. Stale prompt token across a live route switch returns 410 prompt_expired
        const preSwitch = await (await fetch(`${base}/api/depart/build-prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                avatar: 'Narrator.png',
                file: 'HybridStory',
                chat: [{ name: 'Traveler', is_user: true, mes: 'Before switch' }],
                chatMetadata: { depart: { title: 'HybridStory' } },
                usePromptToken: true,
                stream: true,
            }),
        })).json();
        await fetch(`${base}/api/relay/routing`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ storyRoute: 'local' }),
        });
        const staleStart = await fetch(`${base}/api/relay/start?id=turn_stale_1&avatar=Narrator.png&chat=HybridStory&type=normal&len=1`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(preSwitch.params),
        });
        assert.equal(staleStart.status, 410);
        assert.equal((await staleStart.json()).code, 'prompt_expired');

        // 5. Gate non-admin member sees redacted "Private server" and gets 403 on routing/remote-models
        const bobAccount = { id: 'acc-bob', handle: 'bob', role: 'member', username: 'bob' };
        const memberModelsHdrs = buildSignedGateHeaders({
            secret: gateSecret, method: 'GET', originalUrl: '/api/relay/models',
            account: bobAccount, fresh: false,
        });
        const memberModels = await rawHttpReq(port, 'GET', '/api/relay/models', {
            ...memberModelsHdrs, host: 'depart.example.ts.net',
        });
        assert.equal(memberModels.status, 200);
        assert.equal(memberModels.json.routing.providerLabel, 'Private server', 'LAN IP:port redacted from members');

        const memberRmHdrs = buildSignedGateHeaders({
            secret: gateSecret, method: 'GET', originalUrl: '/api/relay/remote-models',
            account: bobAccount, fresh: false,
        });
        const memberRm = await rawHttpReq(port, 'GET', '/api/relay/remote-models', {
            ...memberRmHdrs, host: 'depart.example.ts.net',
        });
        assert.equal(memberRm.status, 403);

        const memberRouteHdrs = buildSignedGateHeaders({
            secret: gateSecret, method: 'POST', originalUrl: '/api/relay/routing',
            account: bobAccount, fresh: false,
        });
        const memberRoute = await rawHttpReq(port, 'POST', '/api/relay/routing', {
            ...memberRouteHdrs,
            host: 'depart.example.ts.net',
            origin: 'https://depart.example.ts.net',
            'x-depart-account': 'bob',
        }, { storyRoute: 'api' });
        assert.equal(memberRoute.status, 403);
    } finally {
        await server.close();
        await localSrv.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('web UI helpers: filterRemoteModels caps 350 models to 40 rows and renderAiTab adapts cleanly across Local/Hybrid/API-only', () => {
    const big = Array.from({ length: 350 }, (_, i) => ({
        id: i === 250 ? 'anthropic/claude-sonnet-4.6' : `provider/model-${i}`,
        name: `Model ${i}`,
        contextLength: 131072,
    }));
    const capped = filterRemoteModels(big, '');
    assert.equal(capped.items.length, 40);
    assert.equal(capped.totalMatched, 350);

    const multi = filterRemoteModels(big, 'claude son');
    assert.equal(multi.items.length, 1);
    assert.equal(multi.items[0].id, 'anthropic/claude-sonnet-4.6');

    const makeBody = () => {
        const stub = {
            innerHTML: '',
            querySelector: () => ({ addEventListener() {}, value: '', replaceChildren() {}, querySelector: () => null }),
            querySelectorAll: () => [],
        };
        return stub;
    };

    // Pure Local: zero Remote API clutter
    const bodyLocal = makeBody();
    renderAiTab({
        bodyEl: bodyLocal,
        store: {
            activeSettings: () => ({ style: 'balanced', length: 'auto', skipThinking: true, freshPhrasing: true }),
            state: {
                account: { isAdmin: true },
                session: { tryId: '' },
                models: { list: [{ id: 'm1', name: 'LocalModel', active: true, available: true }], backend: 'koboldcpp', routing: { apiEnabled: false, localAvailable: true } },
                ui: {},
                update: {},
            },
            updateSetting() {},
        },
        api: {},
        toast() {},
        openModal() {},
        voices: { mountSettings() {} },
        painter: { imageModels: { standard: [], nsfw: [] } },
        state: { aiRulesDraft: null },
        bindSettingControls() {},
    });
    assert.ok(!bodyLocal.innerHTML.includes('data-story-route'));
    assert.ok(!bodyLocal.innerHTML.includes('btnChangeRemoteStory'));

    // Hybrid: renders Story & Helper segmented switches + Keep Tries local only
    const bodyHybrid = makeBody();
    renderAiTab({
        bodyEl: bodyHybrid,
        store: {
            activeSettings: () => ({ style: 'balanced', length: 'auto', skipThinking: true, freshPhrasing: true }),
            state: {
                account: { isAdmin: true },
                session: { tryId: '' },
                models: {
                    list: [],
                    backend: 'koboldcpp',
                    routing: {
                        apiEnabled: true, localAvailable: true, provider: 'openrouter', providerLabel: 'openrouter.ai',
                        model: 'anthropic/claude-sonnet-4.6', helperModel: '', maxContext: 32768, effectiveContext: 32768,
                        storyRoute: 'api', helperRoute: 'local', remoteTries: 'auto', isPrivateEndpoint: false,
                    },
                },
                ui: {},
                update: {},
            },
            updateSetting() {},
        },
        api: {},
        toast() {},
        openModal() {},
        voices: { mountSettings() {} },
        painter: { imageModels: { standard: [], nsfw: [] } },
        state: { aiRulesDraft: null },
        bindSettingControls() {},
    });
    assert.ok(bodyHybrid.innerHTML.includes('data-story-route="api"'));
    assert.ok(bodyHybrid.innerHTML.includes('data-helper-route="local"'));
    assert.ok(bodyHybrid.innerHTML.includes('aiKeepTriesLocal'));
    assert.ok(bodyHybrid.innerHTML.includes('External API'));

    // API-only: renders Block Tries toggle and omits Hybrid switches
    const bodyApiOnly = makeBody();
    renderAiTab({
        bodyEl: bodyApiOnly,
        store: {
            activeSettings: () => ({ style: 'balanced', length: 'auto', skipThinking: true, freshPhrasing: true }),
            state: {
                account: { isAdmin: true },
                session: { tryId: '' },
                models: {
                    list: [],
                    backend: 'none',
                    routing: {
                        apiEnabled: true, localAvailable: false, provider: 'anthropic', providerLabel: 'api.anthropic.com',
                        model: 'claude-sonnet-4-6', helperModel: 'claude-haiku-4-5', maxContext: 32768, effectiveContext: 32768,
                        storyRoute: 'api', helperRoute: 'api', remoteTries: 'auto', isPrivateEndpoint: false,
                    },
                },
                ui: {},
                update: {},
            },
            updateSetting() {},
        },
        api: {},
        toast() {},
        openModal() {},
        voices: { mountSettings() {} },
        painter: { imageModels: { standard: [], nsfw: [] } },
        state: { aiRulesDraft: null },
        bindSettingControls() {},
    });
    assert.ok(!bodyApiOnly.innerHTML.includes('data-story-route'));
    assert.ok(bodyApiOnly.innerHTML.includes('aiBlockRemoteTries'));
    assert.ok(bodyApiOnly.innerHTML.includes('claude-haiku-4-5'));
});

test('setup API routes: fresh Gate reauth on probe-api/apply-api/remoteTries=allow, host-change key clearing, and privateHosts immutability', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-setup-api-'));
    const cfgPath = path.join(tmpDir, 'config.local.json');
    const remoteCalls = [];
    const gateSecret = 'test-gate-setup-api-secret-9876543210';

    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmpDir, 'data'),
        modelsDir: path.join(tmpDir, 'models'),
        kcpp: { backend: 'none' },
        tts: { backend: 'none' },
        painter: { provider: 'none' },
        api: {
            enabled: true,
            provider: 'anthropic',
            protocol: 'anthropic',
            baseUrl: 'https://api.anthropic.com/v1',
            apiKey: 'sk-ant-original-key-1111',
            model: 'claude-sonnet-4-6',
            helperModel: 'claude-haiku-4-5',
            maxContext: 32768,
            storyRoute: 'api',
            helperRoute: 'api',
            remoteTries: 'block',
            privateHosts: ['192.168.1.50:11434'],
        },
        gate: { hosts: ['depart.example.ts.net'] },
    }, null, 2), { mode: 0o600 });

    const server = await createDepartServer({
        configPath: cfgPath,
        port: 0,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        gateProxySecret: gateSecret,
        setupRemoteTransport: createMockRemoteTransport(remoteCalls),
    });
    const port = await server.listen();

    const adminAccount = { id: 'acc-admin', handle: 'admin', role: 'admin', username: 'admin' };
    const adminPost = (urlPath, body, { fresh = false } = {}) => {
        const hdrs = buildSignedGateHeaders({
            secret: gateSecret,
            method: 'POST',
            originalUrl: urlPath,
            account: adminAccount,
            fresh,
        });
        return rawHttpReq(port, 'POST', urlPath, {
            ...hdrs,
            host: 'depart.example.ts.net',
            origin: 'https://depart.example.ts.net',
            'x-depart-account': 'admin',
        }, body);
    };

    try {
        // 1. Non-fresh Gate admin gets 403 { needFresh: true } on probe-api, apply-api, and remoteTries='allow'
        const staleProbe = await adminPost('/api/setup/probe-api', {
            enabled: true, provider: 'openrouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-probe',
        }, { fresh: false });
        assert.equal(staleProbe.status, 403);
        assert.equal(staleProbe.json.needFresh, true);

        const staleApply = await adminPost('/api/setup/apply-api', {
            enabled: true, provider: 'anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-6',
        }, { fresh: false });
        assert.equal(staleApply.status, 403);
        assert.equal(staleApply.json.needFresh, true);

        const staleAllowTries = await adminPost('/api/relay/routing', { remoteTries: 'allow' }, { fresh: false });
        assert.equal(staleAllowTries.status, 403);
        assert.equal(staleAllowTries.json.needFresh, true);

        // 2. Fresh admin probing an unallowlisted private LAN URL gets 400 with suggestedHostPort
        const lanBlocked = await adminPost('/api/setup/probe-api', {
            enabled: true, provider: 'custom', protocol: 'openai-chat', baseUrl: 'http://192.168.1.99:11434/v1', apiKey: '',
        }, { fresh: true });
        assert.equal(lanBlocked.status, 400);
        assert.equal(lanBlocked.json.code, 'private_host_not_allowed');
        assert.equal(lanBlocked.json.suggestedHostPort, '192.168.1.99:11434');

        // 3. Fresh admin probing OpenRouter succeeds
        const probeOk = await adminPost('/api/setup/probe-api', {
            enabled: true, provider: 'openrouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-probe',
        }, { fresh: true });
        assert.equal(probeOk.status, 200);
        assert.equal(probeOk.json.ok, true);
        assert.equal(probeOk.json.models.length, 2);

        // 4. Switching baseUrl without a new key refuses to reuse the saved Anthropic key
        const hostChangeNoKey = await adminPost('/api/setup/apply-api', {
            enabled: true,
            provider: 'openrouter',
            protocol: 'openai-chat',
            baseUrl: 'https://openrouter.ai/api/v1',
            model: 'anthropic/claude-sonnet-4.6',
        }, { fresh: true });
        assert.equal(hostChangeNoKey.status, 400);

        // 5. Switching baseUrl WITH a new key succeeds, updates apiKey, and ignores HTTP-supplied privateHosts
        const hostChangeOk = await adminPost('/api/setup/apply-api', {
            enabled: true,
            provider: 'openrouter',
            protocol: 'openai-chat',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'sk-or-new-key-2222',
            model: 'anthropic/claude-sonnet-4.6',
            helperModel: 'openai/gpt-4.1-mini',
            privateHosts: ['10.0.0.5:11434'],
        }, { fresh: true });
        assert.equal(hostChangeOk.status, 200);
        const applied = hostChangeOk.json;
        assert.equal(applied.ok, true);
        assert.equal(applied.api.provider, 'openrouter');
        assert.equal(applied.api.hasApiKey, true);
        assert.deepEqual(applied.api.privateHosts, ['192.168.1.50:11434']);

        const onDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.equal(onDisk.api.apiKey, 'sk-or-new-key-2222');
        assert.equal(onDisk.api.baseUrl, 'https://openrouter.ai/api/v1');
        assert.deepEqual(onDisk.api.privateHosts, ['192.168.1.50:11434'], 'privateHosts must remain config-only and immutable over HTTP');

        // 6. Step-up Gate fresh-reauth enforced when enabling remote Tries via remoteTries='auto' in API-only mode
        const staleAutoTries = await adminPost('/api/relay/routing', { remoteTries: 'auto' }, { fresh: false });
        assert.equal(staleAutoTries.status, 403);
        assert.equal(staleAutoTries.json.needFresh, true);

        // 7. Invalid non-ASCII / space API key rejected with 400 invalid_api_key
        const badKeyRes = await adminPost('/api/setup/probe-api', {
            enabled: true, provider: 'openrouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-“bad” key',
        }, { fresh: true });
        assert.equal(badKeyRes.status, 400);
        assert.equal(badKeyRes.json.code, 'invalid_api_key');

        // 8. apply-api on unallowlisted LAN host propagates suggestedHostPort in 400 response
        const lanApplyBlocked = await adminPost('/api/setup/apply-api', {
            enabled: true, provider: 'custom', protocol: 'openai-chat', baseUrl: 'http://192.168.1.88:11434/v1', apiKey: '', model: 'llama3',
        }, { fresh: true });
        assert.equal(lanApplyBlocked.status, 400);
        assert.equal(lanApplyBlocked.json.code, 'private_host_not_allowed');
        assert.equal(lanApplyBlocked.json.suggestedHostPort, '192.168.1.88:11434');
    } finally {
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pentest regressions (env secrets, string privateHosts, /api/stories localOnly, modal onMount, tools-memory XSS & SSE errorCode)', async () => {
    // 1. Disabled API config must NOT reuse DEPART_API_KEY env var on probe-api, and string privateHosts must survive patch
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-env-sec-'));
    const cfgPath = path.join(tmpDir, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmpDir, 'data'),
        modelsDir: path.join(tmpDir, 'models'),
        kcpp: { backend: 'none' },
        tts: { backend: 'none' },
        painter: { provider: 'none' },
        api: {
            enabled: false,
            privateHosts: '192.168.1.50:11434, 10.20.30.40:8080',
        },
    }, null, 2), { mode: 0o600 });

    const prevEnvKey = process.env.DEPART_API_KEY;
    process.env.DEPART_API_KEY = 'sk-env-secret-must-not-leak';
    const remoteCalls = [];
    let server = null;
    try {
        server = await createDepartServer({
            configPath: cfgPath,
            port: 0,
            disableTidy: true,
            log: () => {},
            relayLog: () => {},
            setupRemoteTransport: createMockRemoteTransport(remoteCalls),
        });
        const port = await server.listen();
        const base = `http://127.0.0.1:${port}`;

        // Disabled api must reject probe-api without explicit apiKey (never reuse env key against default openrouter)
        const probeDisabled = await fetch(`${base}/api/setup/probe-api`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openrouter', protocol: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1' }),
        });
        assert.equal(probeDisabled.status, 400);
        assert.equal((await probeDisabled.json()).code, 'api_key_required');
        assert.equal(remoteCalls.length, 0);

        // Applying LAN endpoint with explicit empty key pins override so subsequent /apply-addon NEVER snaps back to DEPART_API_KEY
        const applyLan = await fetch(`${base}/api/setup/apply-api`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                enabled: true, provider: 'custom', protocol: 'openai-chat',
                baseUrl: 'http://192.168.1.50:11434/v1', apiKey: '', model: 'local-lan-model',
                storyRoute: 'api', helperRoute: 'api', disableLocal: true,
            }),
        });
        assert.equal(applyLan.status, 200);
        assert.deepEqual((await applyLan.json()).api.privateHosts, ['192.168.1.50:11434', '10.20.30.40:8080'], 'string privateHosts preserved on disk');

        // Trigger unrelated /apply-addon -> must NOT snap back to DEPART_API_KEY!
        const addonRes = await fetch(`${base}/api/setup/apply-addon`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'tts', backend: 'none' }),
        });
        assert.equal(addonRes.status, 200);
        const helperCall = await fetch(`${base}/api/depart/helper`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar: 'Narrator.png', file: 'LanStory', systemPrompt: 'Brief', prompt: 'Hello' }),
        });
        assert.equal(helperCall.status, 200);
        assert.equal(remoteCalls.at(-1).headers.Authorization, undefined, 'DEPART_API_KEY must never snap back onto plaintext LAN host');

        const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.deepEqual(diskCfg.api.privateHosts, ['192.168.1.50:11434', '10.20.30.40:8080']);
        assert.notEqual(diskCfg.api.apiKey, 'sk-env-secret-must-not-leak', 'env secret must never be written to config.local.json');
    } finally {
        if (prevEnvKey === undefined) delete process.env.DEPART_API_KEY;
        else process.env.DEPART_API_KEY = prevEnvKey;
        if (server) await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. tools-ai.js openRemoteModelPicker uses onMount (not onOpen) and calls { close } cleanly
    let capturedModal = null;
    const listeners = new Map();
    const fakeBody = {
        innerHTML: '',
        querySelector: (sel) => ({
            addEventListener(ev, fn) { listeners.set(`${sel}:${ev}`, fn); },
            value: '',
            replaceChildren() {},
            querySelector: () => null,
        }),
        querySelectorAll: () => [],
    };
    renderAiTab({
        bodyEl: fakeBody,
        store: {
            activeSettings: () => ({ style: 'balanced', length: 'auto', skipThinking: true, freshPhrasing: true }),
            state: {
                account: { isAdmin: true },
                session: { tryId: '' },
                models: {
                    list: [],
                    backend: 'none',
                    routing: {
                        apiEnabled: true, localAvailable: false, provider: 'openrouter', providerLabel: 'openrouter.ai',
                        model: 'anthropic/claude-sonnet-4.6', helperModel: '', maxContext: 32768, effectiveContext: 32768,
                        storyRoute: 'api', helperRoute: 'api', remoteTries: 'auto', isPrivateEndpoint: false,
                    },
                },
                ui: {},
                update: {},
            },
            updateSetting() {},
        },
        api: { listRemoteModels: async () => ({ ok: true, models: [{ id: 'openai/gpt-4.1', contextLength: 128000 }] }) },
        toast() {},
        openModal(opts) { capturedModal = opts; },
        voices: { mountSettings() {} },
        painter: { imageModels: { standard: [], nsfw: [] } },
        state: { aiRulesDraft: null },
        bindSettingControls() {},
    });
    listeners.get('#btnChangeRemoteStory:click')?.();
    assert.equal(typeof capturedModal?.onMount, 'function', 'openRemoteModelPicker must pass onMount to openModal');
    assert.equal(capturedModal?.onOpen, undefined);
    assert.equal(typeof capturedModal?.onClose, 'function');

    // 3. tools-memory.js neutralizes string HTML injection in memories[].from / memories[].to
    const memBody = {
        innerHTML: '',
        querySelector: () => ({ addEventListener() {}, replaceChildren() {} }),
        querySelectorAll: () => [],
    };
    renderMemoryTab({
        bodyEl: memBody,
        store: {
            activeSettings: () => ({ windowPreset: 'standard' }),
            getMeta: () => ({
                memories: [{ id: 'm1', title: 'Ch1', from: '<img src=x onerror=alert(1)>', to: '<b>2</b>', text: 'Safe text' }],
            }),
            getMessages: () => [],
            state: { generating: { active: false }, session: { tryId: '' } },
        },
        continuity: { memoryBusy: false, pendingMemoryCount: () => 0, memorizedThrough: () => 0, renderFactsEditor() {} },
        bindSettingControls() {},
    });
    assert.ok(!memBody.innerHTML.includes('<img'), 'malicious memories.from must not inject HTML');
    assert.ok(!memBody.innerHTML.includes('<b>2</b>'), 'malicious memories.to must not inject HTML');
    assert.ok(memBody.innerHTML.includes('Passages 1–1'));

    // 4. stream.js parseSseChunk extracts errorCode alongside delta
    const parsedErr = parseSseChunk('', 'data: {"choices":[{"delta":{"content":"Partial "}}]}\n\ndata: {"error":{"message":"Rate limited","code":"remote_rate_limit"}}\n\n');
    assert.equal(parsedErr.delta, 'Partial ');
    assert.equal(parsedErr.error, 'Rate limited');
    assert.equal(parsedErr.errorCode, 'remote_rate_limit');
});

test('setup transitions: validateRemoteApiInput enabled=false & sameTarget branches and computeApiTransition matrix', () => {
    // 1. Invalid inputs rejected cleanly
    assert.equal(validateRemoteApiInput(null).ok, false);
    assert.equal(validateRemoteApiInput([]).ok, false);
    assert.equal(validateRemoteApiInput({ enabled: true, protocol: 'invalid-proto' }).ok, false);
    assert.equal(validateRemoteApiInput({ enabled: true, storyRoute: 'bogus' }).ok, false);
    assert.equal(validateRemoteApiInput({ enabled: true, helperRoute: 'bogus' }).ok, false);
    assert.equal(validateRemoteApiInput({ enabled: true, remoteTries: 'bogus' }).ok, false);

    // 2. enabled: false branch returns clean disabled config (setup-config.mjs)
    const disabled = validateRemoteApiInput({
        enabled: false,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        clearApiKey: true,
        model: 'claude-sonnet-4-6',
        helperModel: 'claude-haiku-4-5',
        storyRoute: 'api',
        helperRoute: 'api',
        remoteTries: 'block',
        disableLocal: true,
        playerName: 'Rowan',
    });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.value.enabled, false);
    assert.equal(disabled.value.baseUrl, '');
    assert.equal(disabled.value.isPrivateEndpoint, false);
    assert.equal(disabled.value.apiKey, '');
    assert.equal(disabled.value.apiKeyProvided, false);
    assert.equal(disabled.value.clearApiKey, true);
    assert.equal(disabled.value.storyRoute, 'local');
    assert.equal(disabled.value.helperRoute, 'local');
    assert.equal(disabled.value.remoteTries, 'block');
    assert.equal(disabled.value.disableLocal, false);
    assert.equal(disabled.value.playerName, 'Rowan');

    // 3. sameTarget branches in validateRemoteApiInput (setup-config.mjs)
    const savedAnthropicCfg = {
        api: {
            enabled: true,
            provider: 'anthropic',
            protocol: 'anthropic',
            baseUrl: 'https://api.anthropic.com/v1',
            apiKey: 'sk-ant-saved-0001',
            privateHosts: [],
        },
    };
    const reuseOk = validateRemoteApiInput({
        enabled: true,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4-6',
    }, { currentCfg: savedAnthropicCfg });
    assert.equal(reuseOk.ok, true, 'sameTarget with saved key and clearApiKey=false reuses key');
    assert.equal(reuseOk.value.apiKeyProvided, false);

    const clearOnSameTarget = validateRemoteApiInput({
        enabled: true,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        clearApiKey: true,
    }, { currentCfg: savedAnthropicCfg });
    assert.equal(clearOnSameTarget.ok, false);
    assert.equal(clearOnSameTarget.code, 'api_key_required');

    const protoMismatch = validateRemoteApiInput({
        enabled: true,
        provider: 'custom',
        protocol: 'openai-chat',
        baseUrl: 'https://api.anthropic.com/v1',
    }, { currentCfg: savedAnthropicCfg });
    assert.equal(protoMismatch.ok, false, 'protocol change on same baseUrl breaks sameTarget');
    assert.equal(protoMismatch.code, 'api_key_required');

    const baseMismatch = validateRemoteApiInput({
        enabled: true,
        provider: 'custom',
        protocol: 'anthropic',
        baseUrl: 'https://openrouter.ai/api/v1',
    }, { currentCfg: savedAnthropicCfg });
    assert.equal(baseMismatch.ok, false, 'baseUrl change with same protocol breaks sameTarget');
    assert.equal(baseMismatch.code, 'api_key_required');

    const prevDisabledCfg = {
        api: { ...savedAnthropicCfg.api, enabled: false },
    };
    const prevDisabledNoKey = validateRemoteApiInput({
        enabled: true,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
    }, { currentCfg: prevDisabledCfg });
    assert.equal(prevDisabledNoKey.ok, false, 'prevEnabled=false breaks sameTarget even with matching baseUrl and protocol');
    assert.equal(prevDisabledNoKey.code, 'api_key_required');

    // 4. computeApiTransition sameTarget and sameAsStartup matrix (setup-config.mjs)
    const startupApi = { baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic' };

    const trSame = computeApiTransition({
        currentCfg: savedAnthropicCfg,
        startupApi,
        patch: { enabled: true, baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', apiKeyProvided: false, clearApiKey: false },
    });
    assert.deepEqual(trSame, {
        sameTarget: true,
        sameAsStartup: true,
        canReuseSavedKey: true,
        clearApiKey: false,
        resolvedApiKey: 'sk-ant-saved-0001',
    });

    const trClear = computeApiTransition({
        currentCfg: savedAnthropicCfg,
        startupApi,
        patch: { enabled: true, baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', apiKeyProvided: false, clearApiKey: true },
    });
    assert.equal(trClear.sameTarget, true);
    assert.equal(trClear.canReuseSavedKey, false);
    assert.equal(trClear.clearApiKey, true);
    assert.equal(trClear.resolvedApiKey, '');

    const trNewKey = computeApiTransition({
        currentCfg: savedAnthropicCfg,
        startupApi,
        patch: { enabled: true, baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', apiKeyProvided: true, apiKey: 'sk-ant-new-2222', clearApiKey: false },
    });
    assert.equal(trNewKey.sameTarget, true);
    assert.equal(trNewKey.canReuseSavedKey, false);
    assert.equal(trNewKey.clearApiKey, false);
    assert.equal(trNewKey.resolvedApiKey, 'sk-ant-new-2222');

    const trProtoFlip = computeApiTransition({
        currentCfg: savedAnthropicCfg,
        startupApi,
        patch: { enabled: true, baseUrl: 'https://api.anthropic.com/v1', protocol: 'openai-chat', apiKeyProvided: false, clearApiKey: false },
    });
    assert.equal(trProtoFlip.sameTarget, false);
    assert.equal(trProtoFlip.sameAsStartup, false);
    assert.equal(trProtoFlip.canReuseSavedKey, false);
    assert.equal(trProtoFlip.clearApiKey, true);
    assert.equal(trProtoFlip.resolvedApiKey, '');

    const trBaseFlip = computeApiTransition({
        currentCfg: savedAnthropicCfg,
        startupApi,
        patch: { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', protocol: 'anthropic', apiKeyProvided: false, clearApiKey: false },
    });
    assert.equal(trBaseFlip.sameTarget, false);
    assert.equal(trBaseFlip.sameAsStartup, false);
    assert.equal(trBaseFlip.clearApiKey, true);
    assert.equal(trBaseFlip.resolvedApiKey, '');

    const trDisabledPatch = computeApiTransition({
        currentCfg: savedAnthropicCfg,
        startupApi,
        patch: { enabled: false, baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', apiKeyProvided: false, clearApiKey: false },
    });
    assert.equal(trDisabledPatch.sameTarget, false);
    assert.equal(trDisabledPatch.sameAsStartup, false);
    assert.equal(trDisabledPatch.clearApiKey, true);
    assert.equal(trDisabledPatch.resolvedApiKey, '');

    const trPrevDisabled = computeApiTransition({
        currentCfg: prevDisabledCfg,
        startupApi,
        patch: { enabled: true, baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic', apiKeyProvided: false, clearApiKey: false },
    });
    assert.equal(trPrevDisabled.sameTarget, false);
    assert.equal(trPrevDisabled.sameAsStartup, true);
    assert.equal(trPrevDisabled.canReuseSavedKey, false);
    assert.equal(trPrevDisabled.clearApiKey, true);
    assert.equal(trPrevDisabled.resolvedApiKey, '');
});

test('setup routes Gate reauth, concurrent lock 409, and persistApiRouting error branches', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-setup-reauth-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const cfgPath = path.join(tmpDir, 'config.local.json');
    const modelsDir = path.join(tmpDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const gateSecret = 'test-gate-reauth-matrix-secret-0123456789';

    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmpDir, 'data'),
        modelsDir,
        kcpp: { backend: 'none' },
        tts: { backend: 'none' },
        painter: { provider: 'none' },
        api: {
            enabled: true,
            provider: 'openrouter',
            protocol: 'openai-chat',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'sk-or-test-key-9999',
            model: 'anthropic/claude-sonnet-4.6',
            helperModel: 'openai/gpt-4.1-mini',
            maxContext: 32768,
            storyRoute: 'api',
            helperRoute: 'api',
            remoteTries: 'block',
            privateHosts: [],
        },
        gate: { hosts: ['depart.example.ts.net'] },
    }, null, 2), { mode: 0o600 });

    const remoteCalls = [];
    const server = await createDepartServer({
        configPath: cfgPath,
        port: 0,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        gateProxySecret: gateSecret,
        setupRemoteTransport: createMockRemoteTransport(remoteCalls),
    });
    const port = await server.listen();
    t.after(() => server.close());

    const adminAccount = { id: 'acc-admin', handle: 'admin', role: 'admin', username: 'admin' };
    const adminPost = (urlPath, body, { fresh = false } = {}) => {
        const hdrs = buildSignedGateHeaders({
            secret: gateSecret,
            method: 'POST',
            originalUrl: urlPath,
            account: adminAccount,
            fresh,
        });
        return rawHttpReq(port, 'POST', urlPath, {
            ...hdrs,
            host: 'depart.example.ts.net',
            origin: 'https://depart.example.ts.net',
            'x-depart-account': 'admin',
        }, body);
    };

    // 1. Direct Gate !gateFresh -> 403 reauth-required on apply, apply-addon, download, start-engine
    for (const [routePath, payload] of [
        ['/api/setup/apply', { backend: 'none' }],
        ['/api/setup/apply-addon', { kind: 'tts', backend: 'none' }],
        ['/api/setup/download', { target: 'koboldcpp' }],
        ['/api/setup/start-engine', {}],
    ]) {
        const res = await adminPost(routePath, payload, { fresh: false });
        assert.equal(res.status, 403, `${routePath} must require fresh Gate auth`);
        assert.equal(res.json.needFresh, true, `${routePath} must set needFresh: true`);
        assert.equal(res.json.code, 'reauth-required', `${routePath} must return code reauth-required`);
    }

    // 2. Live POST /api/relay/routing validation & error branches (setup-routes.mjs:1089-1132)
    const badStoryRoute = await adminPost('/api/relay/routing', { storyRoute: 'invalid' }, { fresh: true });
    assert.equal(badStoryRoute.status, 400);

    const badHelperRoute = await adminPost('/api/relay/routing', { helperRoute: 'invalid' }, { fresh: true });
    assert.equal(badHelperRoute.status, 400);

    const emptyModel = await adminPost('/api/relay/routing', { model: '   \x00 ' }, { fresh: true });
    assert.equal(emptyModel.status, 400);

    const badTries = await adminPost('/api/relay/routing', { remoteTries: 'never' }, { fresh: true });
    assert.equal(badTries.status, 400);

    const noFields = await adminPost('/api/relay/routing', {}, { fresh: true });
    assert.equal(noFields.status, 400);

    const noLocalStory = await adminPost('/api/relay/routing', { storyRoute: 'local' }, { fresh: true });
    assert.equal(noLocalStory.status, 400);

    const noLocalHelper = await adminPost('/api/relay/routing', { helperRoute: 'local' }, { fresh: true });
    assert.equal(noLocalHelper.status, 400);

    const updateModels = await adminPost('/api/relay/routing', {
        model: ' openai/gpt-4.1\u0007 ',
        helperModel: ' openai/gpt-4.1-mini\u0000 ',
    }, { fresh: true });
    assert.equal(updateModels.status, 200);
    assert.equal(updateModels.json.routing.model, 'openai/gpt-4.1');
    assert.equal(updateModels.json.routing.helperModel, 'openai/gpt-4.1-mini');

    // 3. Concurrent setup reconfiguration returns 409 on apply-addon, download, start-engine (setup-routes.mjs:221-222, 632-633, 729-730)
    const cfgLockPath = path.join(tmpDir, 'config.lock.json');
    fs.writeFileSync(cfgLockPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmpDir, 'data-lock'),
        modelsDir,
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: 59991, model: 'm1', protectTries: false },
        tts: { backend: 'none' },
        painter: { provider: 'none' },
    }, null, 2), { mode: 0o600 });

    let buildCount = 0;
    let markPaused;
    const pausedPromise = new Promise(r => { markPaused = r; });
    let releaseBuild;
    const buildGate = new Promise(r => { releaseBuild = r; });

    const lockServer = await createDepartServer({
        configPath: cfgLockPath,
        port: 0,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        setupFetch: async () => new Response(JSON.stringify({ object: 'list', data: [{ id: 'm2' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }),
        buildRelay: async () => {
            buildCount++;
            if (buildCount === 2) {
                markPaused();
                await buildGate;
            }
            const r = express.Router();
            return {
                router: r,
                handle: {
                    engine: { door: { active: 0, waiting: 0, holding: false, listening: true } },
                    memory: { all: () => [] },
                    painter: { busy: false },
                    models: { busy: false },
                    close: async () => {},
                },
            };
        },
    });
    const lockPort = await lockServer.listen();
    t.after(() => lockServer.close());
    const lockBase = `http://127.0.0.1:${lockPort}`;

    const inFlightApply = fetch(`${lockBase}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: 59991, model: 'm2' }),
    });
    await pausedPromise;

    const busyAddon = await fetch(`${lockBase}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'none' }),
    });
    assert.equal(busyAddon.status, 409, 'concurrent setup commit must reject with 409');

    const busyDownload = await fetch(`${lockBase}/api/setup/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'koboldcpp' }),
    });
    assert.equal(busyDownload.status, 409, 'download while reconfiguring must reject with 409');

    const busyStartEngine = await fetch(`${lockBase}/api/setup/start-engine`, { method: 'POST' });
    assert.equal(busyStartEngine.status, 409, 'start-engine while reconfiguring must reject with 409');

    releaseBuild();
    assert.equal((await inFlightApply).status, 200);

    // 4. Direct persistApiRouting defense-in-depth error branches (setup-routes.mjs:1083-1132)
    let mockCfg = resolveConfig({
        projectRoot: tmpDir,
        ignoreConfigFile: true,
        env: {
            DEPART_LLM_BACKEND: 'none',
            DEPART_API_ENABLED: '1',
            DEPART_API_PROVIDER: 'openrouter',
            DEPART_API_KEY: 'sk-or-unit-test',
            DEPART_API_MODEL: 'anthropic/claude-sonnet-4.6',
        },
    });
    let lockBusy = false;
    let apiEnabledFlag = true;
    let localAvailFlag = false;
    const routingState = {
        storyRoute: 'api',
        helperRoute: 'api',
        model: 'anthropic/claude-sonnet-4.6',
        helperModel: '',
        remoteTries: 'block',
    };
    const directApp = express();
    const setupCtrl = registerSetupRoutes(directApp, {
        requireAdmin: (_req, _res, next) => next(),
        getConfig: () => mockCfg,
        setConfig: (next) => { mockCfg = next; },
        getRelay: () => ({
            llm: {
                get apiEnabled() { return apiEnabledFlag; },
                get localAvailable() { return localAvailFlag; },
                updateRouting(patch) {
                    Object.assign(routingState, patch);
                    return { status: { ...routingState } };
                },
            },
        }),
        setRelay: () => {},
        buildRelayInstance: async () => null,
        projectRoot: tmpDir,
        adminOpLock: {
            isBusy: () => lockBusy,
            acquire: () => !lockBusy,
            release: () => {},
        },
    });
    t.after(() => setupCtrl.close());

    await assert.rejects(
        () => setupCtrl.persistApiRouting({ storyRoute: 'api' }, { isTry: true }),
        (err) => err?.status === 409 && /active Try/.test(err.message),
    );
    await assert.rejects(
        () => setupCtrl.persistApiRouting({ remoteTries: 'allow' }, { gateSigned: true, gateFresh: false }),
        (err) => err?.status === 403 && err.needFresh === true && err.code === 'reauth-required',
    );
    await assert.rejects(
        () => setupCtrl.persistApiRouting({ remoteTries: 'auto' }, { gateSigned: true, gateFresh: false }),
        (err) => err?.status === 403 && err.needFresh === true && err.code === 'reauth-required',
    );

    lockBusy = true;
    await assert.rejects(
        () => setupCtrl.persistApiRouting({ model: 'openai/gpt-4.1' }),
        (err) => err?.status === 409 && /already in progress/.test(err.message),
    );
    lockBusy = false;

    apiEnabledFlag = false;
    await assert.rejects(
        () => setupCtrl.persistApiRouting({ model: 'openai/gpt-4.1' }),
        (err) => err?.status === 400 && /Remote API is not enabled/.test(err.message),
    );
    apiEnabledFlag = true;

    localAvailFlag = false;
    await assert.rejects(
        () => setupCtrl.persistApiRouting({ helperRoute: 'local' }),
        (err) => err?.status === 400 && /No local AI engine/.test(err.message),
    );

    // Valid in-memory routing update without configPath (setup-routes.mjs:1169-1170)
    const inMem = await setupCtrl.persistApiRouting({
        helperRoute: 'api',
        model: 'openai/gpt-4.1',
        helperModel: 'openai/gpt-4.1-mini',
        remoteTries: 'allow',
    }, { gateSigned: true, gateFresh: true });
    assert.equal(inMem.ok, true);
    assert.equal(inMem.persisted, false);
    assert.equal(inMem.routing.model, 'openai/gpt-4.1');
    assert.equal(inMem.routing.helperModel, 'openai/gpt-4.1-mini');
    assert.equal(inMem.routing.remoteTries, 'allow');
});

test('B-STORY-1: isEffectiveRouteRemote unifies turn-runner & session-flow with server createLlmRouter semantics', async () => {
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const { createTurnRunner } = await import('../web/js/turn-runner.js');
    const { createLlmRouter } = await import('../server/relay/llm-router.mjs');
    const providers = await import('../shared/lib/remote-providers.js');

    // 1. Live session-flow warmUpColdStory regression:
    //    Hybrid Try where story stays local (storyRoute: 'local', helperRoute: 'api', remoteTries: 'allow'
    //    -> server sets effectiveTryMode: 'api-warn' due to helper; OR remoteTries: false with storyRoute: 'api')
    //    MUST NOT treat story route as remote and MUST run local KV warm-up!
    const runWarmUpCase = async (routing, { tryId = 'try-hyb-1', tryLocalOnly = false } = {}) => {
        let preReadCalls = 0;
        let buildPromptCalls = 0;
        const msgs = [
            { is_user: true, mes: 'One' },
            { is_user: false, mes: 'Two' },
            { is_user: true, mes: 'Three' },
            { is_user: false, mes: 'Four' },
        ];
        const session = {
            generation: 1,
            avatar: 'Depart Narrator.png',
            file: 'Depart Try hybrid-warm',
            tryId,
            tryLocalOnly,
            controller: new AbortController(),
            lines: [{ chat_metadata: {} }, ...msgs],
        };
        const store = {
            state: {
                session,
                generating: { active: false, submitting: false },
                models: { routing },
            },
            isCurrent: (g) => g === session.generation,
            getMessages: () => msgs,
        };
        const flow = createSessionFlow({
            ctx: {
                store,
                api: {
                    preRead: async () => { preReadCalls++; return { ok: true }; },
                },
                toast() {},
                openModal() {},
                applyAppearance() {},
                renderAll() {},
                renderHeader() {},
                cleanupTransientStudios() {},
                persistCurrentStory: async () => ({}),
                flushPersist: async () => {},
                saveLastOpenedStory() {},
                lastNonSystemText: () => 'Four',
                refreshNameBreakers: async () => {},
                onReloadCurrentStory: async () => {},
            },
            getDeps: () => ({
                painter: { isPainting: false },
                turnRunner: {
                    buildTurnPromptPayload: async () => {
                        buildPromptCalls++;
                        return { promptToken: 'tok-warm-1', cardPosition: 1 };
                    },
                },
            }),
            storyListEl: { innerHTML: '' },
        });
        await flow.warmUpColdStory(1);
        return { buildPromptCalls, preReadCalls };
    };

    // 1a. Hybrid Try with storyRoute='local', helperRoute='api', remoteTries='allow' (effectiveTryMode='api-warn')
    const hybStoryLocalTry = await runWarmUpCase({
        apiEnabled: true,
        localAvailable: true,
        storyRoute: 'local',
        helperRoute: 'api',
        remoteTries: 'allow',
        effectiveTryMode: 'api-warn',
        providerLabel: 'OpenRouter',
    });
    assert.equal(hybStoryLocalTry.buildPromptCalls, 1, 'Hybrid Try with local storyRoute must build warm-up prompt');
    assert.equal(hybStoryLocalTry.preReadCalls, 1, 'Hybrid Try with local storyRoute must run local KV warm-up');

    // 1b. Hybrid Try with remoteTries: false (or 'block'/'auto') even if storyRoute='api'
    const hybFalseTries = await runWarmUpCase({
        apiEnabled: true,
        localAvailable: true,
        storyRoute: 'api',
        helperRoute: 'local',
        remoteTries: false,
        effectiveTryMode: 'api-warn',
        providerLabel: 'OpenRouter',
    });
    assert.equal(hybFalseTries.preReadCalls, 1, 'Hybrid Try with remoteTries: false must stay local and run KV warm-up');

    // 1c. API-only Try with remoteTries='allow' MUST skip local KV warm-up
    const apiOnlyTry = await runWarmUpCase({
        apiEnabled: true,
        localAvailable: false,
        storyRoute: 'api',
        helperRoute: 'api',
        remoteTries: 'allow',
        effectiveTryMode: 'api-warn',
        providerLabel: 'OpenRouter',
    });
    assert.equal(apiOnlyTry.preReadCalls, 0, 'API-only Try on remote route must skip local KV warm-up');

    // 2. Live session-flow recoverPendingTurn wait-label regression:
    //    Hybrid Try with remoteTries='auto' (even if effectiveTryMode is absent) must wait on host GPU, not OpenRouter
    const seenLabels = [];
    const recSession = {
        generation: 1,
        avatar: 'Depart Narrator.png',
        file: 'Depart Try rec-1',
        tryId: 'try-rec-1',
        tryLocalOnly: false,
        controller: new AbortController(),
        lines: [{ chat_metadata: {} }, { is_user: true, mes: 'Hi' }],
    };
    const recFlow = createSessionFlow({
        ctx: {
            store: {
                state: {
                    session: recSession,
                    generating: { active: false, submitting: false },
                    models: {
                        routing: {
                            apiEnabled: true,
                            localAvailable: true,
                            storyRoute: 'api',
                            helperRoute: 'local',
                            remoteTries: 'auto',
                            providerLabel: 'OpenRouter',
                        },
                    },
                },
                isCurrent: () => true,
                getMessages: () => recSession.lines.slice(1),
                pushUndoSnapshot() {},
            },
            api: {
                pendingTurn: async () => ({ id: 'job-rec-1', state: 'queued', type: 'normal', chatLength: 1 }),
                statusTurn: async () => ({ state: 'done', bytes: 60 }),
                streamTurn: async () => ({ ok: true, status: 200, headers: new Headers(), body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: [DONE]\n\n')); c.close(); } }) }),
                ackTurn: async () => {},
            },
            toast() {},
            openModal() {},
            applyAppearance() {},
            renderAll() {},
            renderHeader() {},
            cleanupTransientStudios() {},
            persistCurrentStory: async () => ({}),
            flushPersist: async () => {},
            saveLastOpenedStory() {},
            lastNonSystemText: () => '',
            refreshNameBreakers: async () => {},
            onReloadCurrentStory: async () => {},
        },
        getDeps: () => ({
            renderer: { scrollToBottom() {}, updateLiveText() {}, finishLiveReveal: async () => {} },
            turnRunner: {
                beginProgress(label) { seenLabels.push(label); },
                endProgress() {},
                clearPendingUserTurn() {},
            },
        }),
        storyListEl: { innerHTML: '' },
    });
    await recFlow.recoverPendingTurn();
    assert.ok(seenLabels.some(l => /host's GPU/i.test(l)), `Hybrid Try recoverPendingTurn must wait on local GPU, got ${JSON.stringify(seenLabels)}`);
    assert.ok(!seenLabels.some(l => /OpenRouter/i.test(l)), `Hybrid Try recoverPendingTurn must NOT show remote provider, got ${JSON.stringify(seenLabels)}`);

    // 3. Live turn-runner helper kvDirty check matches server routing in Hybrid Try
    const trSession = {
        generation: 1,
        avatar: 'Depart Narrator.png',
        file: 'Depart Try tr-1',
        tryId: 'try-tr-1',
        tryLocalOnly: false,
        kvDirty: false,
        controller: new AbortController(),
        lines: [{ chat_metadata: {} }],
    };
    const runner = createTurnRunner({
        ctx: {
            store: {
                state: {
                    session: trSession,
                    account: { handle: 'admin', isAdmin: true },
                    generating: { active: false, submitting: false },
                    models: {
                        backend: 'koboldcpp',
                        routing: {
                            apiEnabled: true,
                            localAvailable: false,
                            storyRoute: 'api',
                            helperRoute: 'api',
                            remoteTries: 'block',
                        },
                    },
                },
                isCurrent: () => true,
                getMessages: () => [],
            },
            api: {
                helper: async () => ({ text: 'ok', restored: false }),
            },
            toast() {},
            renderAll() {},
            persistCurrentStory: async () => ({}),
            flushPersist: async () => {},
            getActiveBookContext: () => ({ characterBooks: [], wiSettings: {} }),
            lastNonSystemText: () => '',
            refreshNameBreakers: async () => {},
            onReloadCurrentStory: async () => {},
        },
        readProgressEl: { hidden: true },
        readProgressLabelEl: { textContent: '' },
        readProgressTimeEl: { textContent: '' },
    });
    await runner.runFaithfulHelper({ systemPrompt: 's', prompt: 'p' });
    assert.equal(trSession.kvDirty, true, 'remoteTries: block must not be misclassified as remote in turn-runner');

    // 4. Exhaustive parity matrix: shared/lib/remote-providers.js isEffectiveRouteRemote === createLlmRouter.resolve()
    assert.equal(typeof providers.isEffectiveRouteRemote, 'function', 'shared/lib/remote-providers.js must export isEffectiveRouteRemote');
    const { isEffectiveRouteRemote } = providers;

    const fakeLocal = { capabilities: { backend: 'koboldcpp' } };
    const fakeRemote = {
        model: 'anthropic/claude-sonnet-4.6',
        helperModel: 'openai/gpt-4.1-mini',
        capabilities: { provider: 'openrouter', protocol: 'openai-chat', isPrivateEndpoint: false, providerHost: 'openrouter.ai' },
        effectiveContextFor: () => 32768,
    };

    for (const hasLocal of [false, true]) {
        for (const apiEnabled of [false, true]) {
            for (const storyRoute of ['local', 'api']) {
                for (const helperRoute of ['local', 'api']) {
                    for (const remoteTries of ['auto', 'allow', 'block']) {
                        const router = createLlmRouter({
                            localEngine: hasLocal ? fakeLocal : null,
                            remoteEngine: apiEnabled ? fakeRemote : null,
                            hasLocal,
                            apiConfig: { enabled: apiEnabled, storyRoute, helperRoute, remoteTries },
                        });
                        const status = router.getStatus({ isAdmin: true });
                        for (const purpose of ['story', 'helper']) {
                            for (const isTry of [false, true]) {
                                for (const tryLocalOnly of [false, true]) {
                                    const resolved = router.resolve(purpose, {
                                        isTry,
                                        heldStory: tryLocalOnly ? { localOnly: true } : null,
                                    });
                                    const expectedRemote = Boolean(resolved.ok && resolved.isRemote);
                                    const actualRemote = isEffectiveRouteRemote(status, { purpose, isTry, tryLocalOnly });
                                    assert.equal(
                                        actualRemote,
                                        expectedRemote,
                                        `Mismatch for hasLocal=${hasLocal} api=${apiEnabled} story=${storyRoute} helper=${helperRoute} remoteTries=${remoteTries} purpose=${purpose} isTry=${isTry} tryLocalOnly=${tryLocalOnly}`,
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Additional edge shapes: boolean remoteTries, pre-resolved { effective / mode / isRemote }, null/disabled
    assert.equal(isEffectiveRouteRemote(null), false);
    assert.equal(isEffectiveRouteRemote({ effective: 'api' }), true);
    assert.equal(isEffectiveRouteRemote({ effective: 'local' }), false);
    assert.equal(isEffectiveRouteRemote({ mode: 'api' }), true);
    assert.equal(isEffectiveRouteRemote({ mode: 'api' }, { isTry: true, tryLocalOnly: true }), false);
    assert.equal(isEffectiveRouteRemote({ mode: 'local' }), false);
    assert.equal(isEffectiveRouteRemote({ apiEnabled: true, localAvailable: true, storyRoute: 'api', remoteTries: false }, { isTry: true }), false);
    assert.equal(isEffectiveRouteRemote({ apiEnabled: true, localAvailable: true, storyRoute: 'api', remoteTries: true }, { isTry: true }), true);
});

test('P0-1: streamPost records true streaming ttftMs on first non-empty SSE data chunk (and header timing for non-streaming)', async () => {
    const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c.toString('utf8'); });
        req.on('end', () => {
            const body = JSON.parse(raw || '{}');
            if (body.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                setTimeout(() => {
                    res.write(': keep-alive\n\n');
                    setTimeout(() => {
                        res.write('data:   \n\n');
                        setTimeout(() => {
                            res.write('data: {"choices":[{"text":"First token."}]}\n\n');
                            res.write('data: [DONE]\n\n');
                            res.end();
                        }, 70);
                    }, 25);
                }, 25);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ text: 'Plain reply.' }] }));
        });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const backend = createLlmBackend({ port: srv.address().port, backend: 'koboldcpp' });
    try {
        let sseMetrics = null;
        const sseRes = await backend.streamPost('/v1/completions', Buffer.from(JSON.stringify({ prompt: 'Hi', stream: true })), {
            stream: true,
            onComplete: (m) => { sseMetrics = m; },
        });
        const sseText = await sseRes.text();
        await sseRes.done;
        assert.ok(sseText.includes('First token.'));
        assert.ok(sseMetrics && sseMetrics.ttftMs >= 95, `streaming ttftMs must wait for first non-empty SSE data chunk (got ${sseMetrics?.ttftMs}ms)`);

        let plainMetrics = null;
        const plainRes = await backend.streamPost('/v1/completions', Buffer.from(JSON.stringify({ prompt: 'Hi', stream: false })), {
            stream: false,
            onComplete: (m) => { plainMetrics = m; },
        });
        await plainRes.text();
        await plainRes.done;
        assert.ok(plainMetrics && Number.isInteger(plainMetrics.ttftMs) && plainMetrics.ttftMs >= 0);
    } finally {
        backend.destroy();
        await new Promise(r => srv.close(r));
    }
});

test('KV abort-restore, Try/tenant guards, 60m warm TTL, warm-only canPredict, and fg helper priority', async () => {
    // 1. memory-cache finish(false, canRestore) restores KV slot when aborted helper becomes idle without incrementing total_gens
    {
        const kv = createKvBorrowCache();
        let perfCalls = 0;
        let loadCalls = 0;
        let clearCalls = 0;
        let saved = false;
        const fakeKcpp = async (url) => {
            if (url === '/api/extra/perf') {
                perfCalls++;
                // Initial borrow check is idle; first post-abort poll is busy; second post-abort poll is idle with unchanged total_gens
                const isIdle = perfCalls === 1 || perfCalls >= 3;
                return { ok: true, json: { idle: isIdle, queue: 0, quiet: true, total_gens: 5 } };
            }
            if (url === '/api/v1/model') return { ok: true, json: { result: 'koboldcpp/test-gemma' } };
            if (url === '/api/admin/check_state') {
                return {
                    ok: true,
                    json: {
                        success: true,
                        old_states: [saved ? { tokens: 4096, size: 1024 * 1024 } : { tokens: 0, size: 0 }],
                        new_tokens: 4096,
                        new_state_size: 1024 * 1024,
                    },
                };
            }
            if (url === '/api/admin/save_state') { saved = true; return { ok: true, json: { success: true, new_tokens: 4096, new_state_size: 1024 * 1024 } }; }
            if (url === '/api/admin/load_state') { loadCalls++; return { ok: true, json: { success: true, new_tokens: 4096 } }; }
            if (url === '/api/admin/clear_state') { saved = false; clearCalls++; return { ok: true, json: { success: true } }; }
            return { ok: false, json: null };
        };
        let aborted = false;
        const finish = await kv.borrow(fakeKcpp, async () => 32, () => !aborted, null, { canRestore: () => true });
        assert.equal(typeof finish, 'function');
        aborted = true;
        const restored = await finish(false);
        assert.equal(restored, true, 'aborted helper must restore slot 0 when canRestore() holds');
        assert.equal(loadCalls, 1);
        assert.equal(clearCalls, 1);
    }

    // 2. front-door: abort-restore KV hit vs cross-tenant waiter skip vs fg priority tier & isStoryWarm()
    {
        let gens = 1;
        let slotSaved = false;
        let loadCount = 0;
        let clearCount = 0;
        let helperBusy = false;
        const heldHelperRes = [];
        const kcppSrv = http.createServer((req, res) => {
            let raw = '';
            req.on('data', c => { raw += c.toString('utf8'); });
            req.on('end', () => {
                const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
                if (req.url === '/api/extra/perf') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ idle: !helperBusy, queue: 0, quiet: true, total_gens: gens }));
                }
                if (req.url === '/api/v1/model') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ result: 'koboldcpp/test-gemma' }));
                }
                if (req.url === '/api/admin/check_state') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({
                        success: true,
                        old_states: [slotSaved ? { tokens: 4096, size: 1024 * 1024 } : { tokens: 0, size: 0 }],
                        new_tokens: 4096,
                        new_state_size: 1024 * 1024,
                    }));
                }
                if (req.url === '/api/admin/save_state') {
                    slotSaved = true;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: true, new_tokens: 4096, new_state_size: 1024 * 1024 }));
                }
                if (req.url === '/api/admin/load_state') {
                    loadCount++;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: true, new_tokens: 4096 }));
                }
                if (req.url === '/api/admin/clear_state') {
                    slotSaved = false;
                    clearCount++;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: true }));
                }
                if (req.url === '/api/extra/abort') {
                    setTimeout(() => { helperBusy = false; }, 20);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: true }));
                }
                if (req.url === '/v1/completions' && body.stream) {
                    gens++;
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write('data: {"choices":[{"text":"Story line."}]}\n\n');
                    res.write('data: [DONE]\n\n');
                    return res.end();
                }
                if (req.url === '/v1/completions' && body.prompt === 'HOLD_FOR_ABORT') {
                    helperBusy = true;
                    heldHelperRes.push(res);
                    return;
                }
                gens++;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ choices: [{ text: 'Helper done.' }] }));
            });
        });
        await new Promise(r => kcppSrv.listen(0, '127.0.0.1', r));

        const door = { holding: false, active: 0, cache: new Map(), listening: true };
        const acquiredTiers = [];
        let otherTenantWaiting = false;
        const scheduler = {
            door,
            acquireActive() { door.active++; },
            releaseActive() { door.active = Math.max(0, door.active - 1); },
            acquireSlot({ tier }) {
                acquiredTiers.push(tier);
                door.active++;
                return Promise.resolve({ status: 'admitted', release() { door.active = Math.max(0, door.active - 1); } });
            },
            hasSlotHolder: () => false,
            hasOtherTenantWaiter: () => otherTenantWaiting,
            waitingCount: () => 0,
            kick() {},
            close() {},
        };
        const backend = createLlmBackend({
            port: kcppSrv.address().port,
            backend: 'koboldcpp',
            adminPassword: () => 'pw',
            memory: async () => 32,
        });
        const front = createFrontDoor({
            options: { kvBorrow: true },
            backend,
            scheduler,
            kvCache: createKvBorrowCache(),
            log: () => {},
            timing: { holdMax: 5000, scrubAfter: 5000 },
            isClosing: () => false,
            recover: async () => {},
        });

        try {
            assert.equal(front.isStoryWarm(), false, 'cold boot must not be warm');
            assert.equal(front.getStatus().storyWarm, false);

            // Warm story turn (> 2000 chars)
            const storyRes = await front.complete({
                body: { prompt: 'P'.repeat(2200), stream: true, max_tokens: 64 },
                ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'S1' },
            });
            await storyRes.text();
            await storyRes.done;
            assert.equal(front.isStoryWarm(), true);
            assert.equal(front.getStatus().storyWarm, true);

            // Aborted helper restores KV slot and keeps story warm
            const abortCtl = new AbortController();
            const helperP = front.complete({
                body: { prompt: 'HOLD_FOR_ABORT', stream: false, max_tokens: 64 },
                ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'S1' },
                memoryWork: true,
                priority: 'bg',
                telemetry: { kind: 'helper' },
                signal: abortCtl.signal,
            });
            for (let i = 0; i < 40 && !helperBusy; i++) await new Promise(r => setTimeout(r, 10));
            abortCtl.abort();
            const abortedRes = await helperP;
            assert.equal(abortedRes.status, 499);
            assert.equal(loadCount, 1, 'aborted helper must restore story KV slot 0');
            assert.equal(clearCount, 1);
            assert.equal(front.isStoryWarm(), true, 'story must remain warm after KV abort-restore');

            // Cross-tenant waiter arriving mid-flight blocks abort-restore (skips load_state, still clears slot 0)
            const abortCtl2 = new AbortController();
            const helperP2 = front.complete({
                body: { prompt: 'HOLD_FOR_ABORT', stream: false, max_tokens: 64 },
                ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'S1' },
                memoryWork: true,
                priority: 'bg',
                telemetry: { kind: 'helper' },
                signal: abortCtl2.signal,
            });
            for (let i = 0; i < 40 && !helperBusy; i++) await new Promise(r => setTimeout(r, 10));
            otherTenantWaiting = true;
            abortCtl2.abort();
            const abortedRes2 = await helperP2;
            assert.equal(abortedRes2.status, 499);
            assert.equal(loadCount, 1, 'cross-tenant waiter must skip KV load_state');
            assert.equal(clearCount, 2, 'cross-tenant waiter must still clear borrowed slot 0');
            otherTenantWaiting = false;
            helperBusy = false;

            // Try guard abort-restore: restores while tryActive && guard.alive, skips load_state when tryActive becomes false
            let tryOpen = true;
            const fakeGuard = {
                key: 'DEP_TRY_KEY',
                alive: true,
                reserved: false,
                async reserve() { this.reserved = true; return true; },
                async release() { this.reserved = false; return true; },
                async abort() {},
                async end() { return true; },
            };
            const tryBackend = createLlmBackend({
                port: kcppSrv.address().port,
                backend: 'koboldcpp',
                protectTries: true,
                adminPassword: () => 'pw',
                memory: async () => 32,
            });
            const tryFront = createFrontDoor({
                options: {
                    kvBorrow: true,
                    startGuard: async () => fakeGuard,
                    tryActive: () => tryOpen,
                    tryHeld: () => tryOpen,
                },
                backend: tryBackend,
                scheduler,
                kvCache: createKvBorrowCache(),
                log: () => {},
                timing: { holdMax: 5000, scrubAfter: 5000 },
                isClosing: () => false,
                recover: async () => {},
            });
            try {
                const tryStory = await tryFront.complete({
                    body: { prompt: 'T'.repeat(2200), stream: true, max_tokens: 64 },
                    ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'T1', tryId: 'try-1' },
                });
                await tryStory.text();
                await tryStory.done;
                const loadsBeforeTry = loadCount;
                const clearsBeforeTry = clearCount;
                const tryAbort1 = new AbortController();
                const tryHelper1 = tryFront.complete({
                    body: { prompt: 'HOLD_FOR_ABORT', stream: false, max_tokens: 64 },
                    ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'T1', tryId: 'try-1' },
                    memoryWork: true,
                    signal: tryAbort1.signal,
                });
                for (let i = 0; i < 40 && !helperBusy; i++) await new Promise(r => setTimeout(r, 10));
                tryAbort1.abort();
                assert.equal((await tryHelper1).status, 499);
                assert.equal(loadCount, loadsBeforeTry + 1, 'open Try abort must restore KV slot 0');
                assert.equal(clearCount, clearsBeforeTry + 1);
                assert.equal(fakeGuard.reserved, false, 'Try guard ticket must release after abort-restore');

                const tryAbort2 = new AbortController();
                const tryHelper2 = tryFront.complete({
                    body: { prompt: 'HOLD_FOR_ABORT', stream: false, max_tokens: 64 },
                    ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'T1', tryId: 'try-1' },
                    memoryWork: true,
                    signal: tryAbort2.signal,
                });
                for (let i = 0; i < 40 && !helperBusy; i++) await new Promise(r => setTimeout(r, 10));
                tryOpen = false;
                tryAbort2.abort();
                await tryHelper2;
                assert.equal(loadCount, loadsBeforeTry + 1, 'closed Try must NOT restore KV slot 0');
                assert.equal(clearCount, clearsBeforeTry + 2, 'closed Try must still clear borrowed slot 0');
            } finally {
                await tryFront.close();
                tryBackend.destroy();
            }

            // Priority 'fg' honors foreground tier even when memoryWork=true and telemetry.kind='helper'
            acquiredTiers.length = 0;
            const fgHelper = await front.complete({
                body: { prompt: 'Interactive helper', stream: false, max_tokens: 64 },
                ctx: { user: 'alice', role: 'admin', avatar: 'A.png', chat: 'S1' },
                memoryWork: true,
                priority: 'fg',
                telemetry: { kind: 'helper' },
            });
            await fgHelper.text();
            const bgHelper = await front.complete({
                body: { prompt: 'Background helper', stream: false, max_tokens: 64 },
                ctx: { user: 'bob', role: 'member', avatar: 'A.png', chat: 'S2' },
                memoryWork: true,
                priority: 'bg',
                telemetry: { kind: 'helper' },
            });
            await bgHelper.text();
            const memberFg = await front.complete({
                body: { prompt: 'Member interactive helper', stream: false, max_tokens: 64 },
                ctx: { user: 'bob', role: 'member', avatar: 'A.png', chat: 'S2' },
                memoryWork: true,
                priority: 'fg',
                telemetry: { kind: 'helper' },
            });
            await memberFg.text();
            assert.deepEqual(acquiredTiers, ['admin-fg', 'bg', 'member-fg']);
        } finally {
            for (const r of heldHelperRes) { try { r.destroy(); } catch { /* ignore */ } }
            await front.close();
            backend.destroy();
            await new Promise(r => kcppSrv.close(r));
        }
    }

    // 3. Warm-only canPredict in live relay: allows /predict after warm story turn, rejects 409 after un-restored helper evicts KV
    {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-warm-pred-'));
        const cfgPath = path.join(tmpDir, 'config.local.json');
        const localSrv = await startMockLocalOpenAiServer();
        fs.writeFileSync(cfgPath, JSON.stringify({
            port: 0,
            dataRoot: path.join(tmpDir, 'data'),
            modelsDir: path.join(tmpDir, 'models'),
            kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: localSrv.port, model: 'local-gemma-31b' },
            tts: { backend: 'none' },
            painter: { provider: 'none' },
        }, null, 2), { mode: 0o600 });
        const server = await createDepartServer({ configPath: cfgPath, port: 0, disableTidy: true, log: () => {}, relayLog: () => {} });
        const port = await server.listen();
        const base = `http://127.0.0.1:${port}`;
        try {
            const start1 = await fetch(`${base}/api/relay/start?id=warmTurn01&avatar=Guide.png&chat=S1&type=normal&len=1&device=d1`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'Story turn one.', max_tokens: 32, stream: true, api_type: 'openai-compat' }),
            });
            assert.equal(start1.status, 200);
            const t1 = await start1.text();
            await fetch(`${base}/api/relay/ack?id=warmTurn01&received=${Buffer.byteLength(t1)}`, { method: 'POST' });

            const predWarm = await fetch(`${base}/api/relay/predict`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    key: 'predWarm1', after: 'warmTurn01', avatar: 'Guide.png', chat: 'S1', device: 'd1', len: 2, type: 'normal',
                    data: { prompt: 'Next beat.', max_tokens: 32, stream: true, api_type: 'openai-compat' },
                }),
            });
            assert.equal(predWarm.status, 202, 'warm story must allow /predict');
            await fetch(`${base}/api/relay/predict/cancel`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key: 'predWarm1', after: 'warmTurn01', device: 'd1' }),
            });

            // Second turn, followed by an un-restored helper (evicts KV -> storyWarm becomes false)
            const start2 = await fetch(`${base}/api/relay/start?id=warmTurn02&avatar=Guide.png&chat=S1&type=normal&len=2&device=d1`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'Story turn two.', max_tokens: 32, stream: true, api_type: 'openai-compat' }),
            });
            const t2 = await start2.text();
            await fetch(`${base}/api/relay/ack?id=warmTurn02&received=${Buffer.byteLength(t2)}`, { method: 'POST' });

            const hRes = await fetch(`${base}/api/depart/helper`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ avatar: 'Guide.png', file: 'S1', systemPrompt: 'Brief', prompt: 'Evict KV', priority: 'fg' }),
            });
            assert.equal(hRes.status, 200);

            const predCold = await fetch(`${base}/api/relay/predict`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    key: 'predCold1', after: 'warmTurn02', avatar: 'Guide.png', chat: 'S1', device: 'd1', len: 3, type: 'normal',
                    data: { prompt: 'Next cold beat.', max_tokens: 32, stream: true, api_type: 'openai-compat' },
                }),
            });
            assert.equal(predCold.status, 409, 'cold/evicted KV must reject /predict with 409');
        } finally {
            await server.close();
            await localSrv.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    }
});

test('stream.js 202 queued backoff (150ms initial, 500ms cap), remote helper non-interference, fg helper priorities, and post-persist non-blocking ackTurn', async () => {
    // 1. streamRelayTurn waits 150ms before first 202 queued /status poll and caps queuedDelayMs at 500ms
    {
        const origSetTimeout = globalThis.setTimeout;
        const recordedDelays = [];
        const sseDone = new TextEncoder().encode('data: {"choices":[{"text":"Queued ok."}]}\n\ndata: [DONE]\n\n');
        let statusPoll = 0;
        globalThis.setTimeout = (fn, ms, ...args) => {
            if (ms <= 5000) {
                recordedDelays.push(ms);
                return origSetTimeout(fn, 0, ...args);
            }
            return origSetTimeout(fn, ms, ...args);
        };
        try {
            const out = await streamRelayTurn({
                api: {
                    async startTurn() {
                        return new Response(JSON.stringify({ id: 'q-backoff-1', state: 'queued', bytes: 0 }), {
                            status: 202,
                            headers: { 'Content-Type': 'application/json', 'X-Relay-Job': 'q-backoff-1' },
                        });
                    },
                    async statusTurn() {
                        statusPoll++;
                        if (statusPoll <= 5) return { id: 'q-backoff-1', state: 'queued', bytes: 0 };
                        return { id: 'q-backoff-1', state: 'done', bytes: sseDone.length };
                    },
                    async streamTurn() {
                        return new Response(new ReadableStream({ start(c) { c.enqueue(sseDone); c.close(); } }), { status: 200 });
                    },
                    async ackTurn() {},
                },
                id: 'q-backoff-1',
                avatar: 'Guide.png',
                chat: 'S1',
                params: {},
            });
            assert.equal(out.text, 'Queued ok.');
            assert.deepEqual(recordedDelays, [150, 250, 350, 450, 500, 500], '202 queued must wait 150ms first and cap at 500ms');
        } finally {
            globalThis.setTimeout = origSetTimeout;
        }
    }

    // 2. turn-runner: remote helper is not aborted by local story turn, interactive helpers send priority='fg', and ackTurn fires non-blocking AFTER persistCurrentStory
    {
        const sseBody = new TextEncoder().encode('data: {"choices":[{"text":"The lantern glows brightly."}]}\n\ndata: [DONE]\n\n');
        const helperPayloads = [];
        let remoteHelperAborted = false;
        let releaseRemoteHelper = null;
        let releasePersist = null;
        let persistCalls = 0;
        let ackCalls = [];
        let neverResolvingAckCalled = false;

        const session = {
            generation: 1,
            avatar: 'Guide.png',
            file: 'AckStory',
            tryId: '',
            tryLocalOnly: false,
            kvDirty: false,
            controller: new AbortController(),
            lines: [
                { chat_metadata: { depart: { title: 'AckStory' } } },
                { is_user: false, mes: 'The quay is quiet.' },
                { is_user: true, mes: '> You lift the lantern.' },
            ],
            undoStack: [],
        };
        const store = {
            state: {
                session,
                account: { handle: 'admin', isAdmin: true },
                generating: { active: false, submitting: false },
                deviceId: 'dev-1',
                nCtx: 32768,
                models: {
                    backend: 'koboldcpp',
                    routing: {
                        apiEnabled: true,
                        localAvailable: true,
                        storyRoute: 'local',
                        helperRoute: 'api',
                        remoteTries: 'auto',
                    },
                },
            },
            isCurrent: (g) => g === session.generation,
            getMessages: () => session.lines.slice(1),
            getHeader: () => session.lines[0],
            getMeta: () => session.lines[0].chat_metadata.depart,
            activeSettings: () => ({ length: 'auto', freshPhrasing: false, steadyWindow: false, keepAwake: false }),
            pushUndoSnapshot() {},
        };

        const runner = createTurnRunner({
            ctx: {
                store,
                api: {
                    acquireWakeLock() {},
                    releaseWakeLock() {},
                    abortTurn: async () => {},
                    helper(payload, signal) {
                        helperPayloads.push(payload);
                        if (payload.prompt === 'REMOTE_INFLIGHT') {
                            return new Promise((resolve, reject) => {
                                releaseRemoteHelper = () => resolve({ text: 'remote done', restored: false });
                                signal?.addEventListener('abort', () => {
                                    remoteHelperAborted = true;
                                    reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                                }, { once: true });
                            });
                        }
                        return Promise.resolve({ text: 'Do | Check the pier\nSay | Ask about the boat', restored: true });
                    },
                    async buildPrompt() { return { params: { prompt: 'P' }, promptToken: 'tok-1' }; },
                    async startTurn() {
                        return new Response(new ReadableStream({ start(c) { c.enqueue(sseBody); c.close(); } }), {
                            status: 200,
                            headers: { 'X-Relay-Job': 'job-ack-1' },
                        });
                    },
                    ackTurn(id, bytes) {
                        ackCalls.push({ id, bytes });
                        neverResolvingAckCalled = true;
                        return new Promise(() => {}); // intentionally pending to prove non-blocking
                    },
                },
                toast() {},
                renderAll() {},
                persistCurrentStory() {
                    persistCalls++;
                    return new Promise((resolve) => { releasePersist = () => resolve({ stamp: 'st-2' }); });
                },
                flushPersist: async () => {},
                getActiveBookContext: () => ({ characterBooks: [], wiSettings: {} }),
                lastNonSystemText: () => '',
                refreshNameBreakers: async () => {},
                onReloadCurrentStory: async () => {},
            },
            getDeps: () => ({
                renderer: {
                    isNearBottom: () => true,
                    scrollToBottom() {},
                    updateLiveText() {},
                    finishLiveReveal: async () => {},
                    stopLiveReveal() {},
                },
                continuity: { memorizedThrough: () => -1, runAutoMemory: async () => 0 },
                painter: { isPainting: false },
                voices: null,
                turnWork: null,
                continueBuf: null,
            }),
            readProgressEl: { hidden: true },
            readProgressLabelEl: { textContent: '' },
            readProgressTimeEl: { textContent: '' },
        });

        // 2a. Verify priority mapping: interactive (background:false, Ideas, Expand) -> 'fg', auto-memory (background:true) -> 'bg'
        await runner.runFaithfulHelper({ systemPrompt: 's', prompt: 'paint-compose' });
        await runner.requestIdeas();
        await runner.requestExpand('walk over', 'do');
        const remoteBgJob = runner.runFaithfulHelper({ systemPrompt: 's', prompt: 'REMOTE_INFLIGHT', background: true });
        assert.deepEqual(
            helperPayloads.map(p => p.priority),
            ['fg', 'fg', 'fg', 'bg'],
            'paint/card, Ideas, Expand must send priority=fg while background memory sends priority=bg',
        );

        // 2b. Submit local story turn while remote helper is in flight: remote helper must NOT be aborted, and ackTurn waits for persistCurrentStory
        const genP = runner.runGeneration({ type: 'normal' });
        for (let i = 0; i < 40 && persistCalls === 0; i++) await new Promise(r => setTimeout(r, 10));
        assert.equal(persistCalls, 1, 'local story turn must proceed without waiting on remote API helper');
        assert.equal(remoteHelperAborted, false, 'settleActiveHelpers must not abort in-flight remote API helpers');
        assert.equal(ackCalls.length, 0, 'ackTurn must NOT fire before persistCurrentStory succeeds');

        releasePersist();
        await genP; // resolves immediately even though ackTurn returns a never-resolving Promise!
        assert.equal(neverResolvingAckCalled, true);
        assert.deepEqual(ackCalls, [{ id: 'job-ack-1', bytes: sseBody.length }], 'ackTurn must fire non-blocking right after persistCurrentStory');

        releaseRemoteHelper();
        assert.equal(await remoteBgJob, 'remote done');

        // 2c. Persist failure does NOT ackTurn (preserves relay chunks for reload recovery), while Try & empty reply still ack cleanly
        const failAckCalls = [];
        const makePersistRunner = ({ tryId = '', ssePayload = sseBody, persistImpl }) => {
            const s = {
                generation: 1, avatar: 'Guide.png', file: 'EdgeStory', tryId, tryLocalOnly: false,
                kvDirty: false, controller: new AbortController(), undoStack: [],
                lines: [{ chat_metadata: { depart: { title: 'EdgeStory' } } }, { is_user: true, mes: '> Go.' }],
            };
            const st = {
                state: {
                    session: s, account: { handle: 'admin', isAdmin: true }, generating: { active: false, submitting: false },
                    deviceId: 'dev-1', nCtx: 32768, models: { backend: 'koboldcpp', routing: null },
                },
                isCurrent: (g) => g === s.generation, getMessages: () => s.lines.slice(1),
                getHeader: () => s.lines[0], getMeta: () => s.lines[0].chat_metadata.depart,
                activeSettings: () => ({ length: 'auto', freshPhrasing: false, steadyWindow: false, keepAwake: false }),
                pushUndoSnapshot() {},
            };
            return createTurnRunner({
                ctx: {
                    store: st,
                    api: {
                        acquireWakeLock() {}, releaseWakeLock() {}, abortTurn: async () => {},
                        async buildPrompt() { return { params: { prompt: 'P' }, promptToken: 'tok-e' }; },
                        async startTurn() {
                            return new Response(new ReadableStream({ start(c) { c.enqueue(ssePayload); c.close(); } }), {
                                status: 200, headers: { 'X-Relay-Job': `job-edge-${failAckCalls.length}` },
                            });
                        },
                        ackTurn(id, bytes) { failAckCalls.push({ id, bytes }); return Promise.resolve(); },
                    },
                    toast() {}, renderAll() {}, persistCurrentStory: persistImpl, flushPersist: async () => {},
                    getActiveBookContext: () => ({ characterBooks: [], wiSettings: {} }),
                    lastNonSystemText: () => '', refreshNameBreakers: async () => {}, onReloadCurrentStory: async () => {},
                },
                getDeps: () => ({
                    renderer: { isNearBottom: () => true, scrollToBottom() {}, updateLiveText() {}, finishLiveReveal: async () => {}, stopLiveReveal() {} },
                    continuity: { memorizedThrough: () => -1, runAutoMemory: async () => 0 },
                    painter: { isPainting: false }, voices: null, turnWork: null, continueBuf: null,
                }),
                readProgressEl: { hidden: true }, readProgressLabelEl: { textContent: '' }, readProgressTimeEl: { textContent: '' },
            });
        };

        await makePersistRunner({ persistImpl: async () => { throw new Error('disk offline'); } }).runGeneration({ type: 'normal' });
        assert.equal(failAckCalls.length, 0, 'failed persistCurrentStory must NOT ackTurn so reload can recover chunks');

        await makePersistRunner({ tryId: 'try-ack-1', persistImpl: async () => ({ stamp: 'mem:1' }) }).runGeneration({ type: 'normal' });
        assert.equal(failAckCalls.length, 1, 'Try turn must ackTurn after RAM persist succeeds');

        const emptySse = new TextEncoder().encode('data: {"choices":[{"text":"   "}]}\n\ndata: [DONE]\n\n');
        await makePersistRunner({ ssePayload: emptySse, persistImpl: async () => ({ stamp: 'st-2' }) }).runGeneration({ type: 'normal' });
        assert.equal(failAckCalls.length, 2, 'empty reply must still ackTurn to avoid leaking relay turns');

        // 2d. Standalone resumePendingTurn (used by session-flow recovery) keeps deferAck=false and still acks cleanly
        let recoveryAcked = 0;
        const recOut = await resumePendingTurn({
            api: {
                async statusTurn() { return { state: 'done', bytes: sseBody.length }; },
                async streamTurn() { return new Response(new ReadableStream({ start(c) { c.enqueue(sseBody); c.close(); } }), { status: 200 }); },
                async ackTurn(_id, received) { recoveryAcked = received; },
            },
            id: 'rec-job-1',
            delayMs: () => 0,
        });
        assert.equal(recOut.text, 'The lantern glows brightly.');
        assert.equal(recoveryAcked, sseBody.length, 'resumePendingTurn recovery path must still ackTurn cleanly');
    }
});
