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
import { resolveConfig } from '../server/config.mjs';
import { defaultPainterUnloadLlm } from '../shared/lib/loopback.js';
import { validateRemoteApiInput, computeApiTransition } from '../server/setup.mjs';
import { createDepartServer } from '../server/app.mjs';
import { buildSignedGateHeaders } from '../server/gate/identity.mjs';
import { filterRemoteModels, renderAiTab } from '../web/js/tools-ai.js';
import { renderMemoryTab } from '../web/js/tools-memory.js';
import { parseSseChunk } from '../web/js/stream.js';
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
