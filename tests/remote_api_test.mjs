/**
 * Unit & security tests for Remote LLM API SSRF boundary, Node >=20 DNS pinning,
 * OpenAI Chat Completions + Anthropic Messages adapters, SSE normalization,
 * and `turnsToChatMessages` chat conversion. Zero external network calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import {
    classifyIpAddress,
    createPinnedRemoteTransport,
    normalizePrivateHosts,
    parsePrivateHostEntry,
    parseRemoteApiBaseUrl,
    resolveAndValidateEndpoint,
} from '../server/security/remote-url.mjs';
import { createRemoteEngine, mapRemoteUpstreamError } from '../server/relay/remote-api.mjs';
import { runHelperCompletion } from '../server/relay/llm-backend.mjs';
import { buildStoryRequest, turnsToChatMessages } from '../shared/prompt-builder.mjs';
import { SAMPLER_PRESETS } from '../shared/prompt-presets.mjs';

function makeMockStream(chunks, { delayMs = 0 } = {}) {
    let idx = 0;
    const stream = new Readable({
        read() {
            if (idx >= chunks.length) {
                this.push(null);
                return;
            }
            const item = chunks[idx++];
            const emit = () => {
                if (!this.destroyed) this.push(Buffer.from(item, 'utf8'));
            };
            if (delayMs > 0) setTimeout(emit, delayMs);
            else queueMicrotask(emit);
        },
    });
    stream.setTimeout = () => {};
    return stream;
}

async function readWebStreamText(readable) {
    const reader = readable.getReader();
    const dec = new TextDecoder();
    let out = '';
    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        out += dec.decode(value, { stream: true });
    }
    return out + dec.decode();
}

test('remote-url: IPv4/IPv6 128-bit BigInt SSRF classification blocks loopback, metadata, and mapped forms', () => {
    const alibabaImds = [100, 100, 100, 200].join('.');
    const cgnatLow = [100, 64, 0, 1].join('.');
    const cgnatMid = [100, 100, 100, 199].join('.');
    const cgnatHigh = [100, 127, 255, 254].join('.');
    // Blocked non-overridable ranges
    for (const ip of [
        '127.0.0.1', '127.99.42.1', '0.0.0.0', '0.1.2.3',
        '169.254.169.254', '169.254.0.1',
        alibabaImds, // Alibaba IMDS inside CGNAT
        '224.0.0.1', '240.0.0.1', '192.0.2.1',
        '::', '::1', 'fe80::1', 'ff02::1',
        'fd00:ec2::254', // AWS IPv6 IMDS inside ULA
        '::ffff:127.0.0.1', '::ffff:7f00:1', // WHATWG hex-canonicalized IPv4-mapped loopback
        '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
        `::ffff:${alibabaImds}`,
        'fe80::1%en0', // scope ID rejected
        '64:ff9b::1.1.1.1', '2001:db8::1', '2002:c0a8:101::1',
        'not-an-ip', '',
    ]) {
        assert.equal(classifyIpAddress(ip), 'blocked', `expected ${ip} to be blocked`);
    }

    // Opt-in private LAN / Tailscale ranges
    for (const ip of [
        '10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.50',
        cgnatLow, cgnatMid, cgnatHigh,
        'fd7a:115c:a1e0::1', 'fc00::1234',
        '::ffff:192.168.1.50', '::ffff:c0a8:132',
    ]) {
        assert.equal(classifyIpAddress(ip), 'private', `expected ${ip} to be private`);
    }

    // Public unicast
    for (const ip of ['1.1.1.1', '8.8.8.8', '104.18.2.1', '2606:4700:4700::1111']) {
        assert.equal(classifyIpAddress(ip), 'public', `expected ${ip} to be public`);
    }
});

test('remote-url: parseRemoteApiBaseUrl enforces HTTPS, strips endpoint suffixes, and validates privateHosts', () => {
    const pub = parseRemoteApiBaseUrl('https://openrouter.ai/api/v1/chat/completions/');
    assert.equal(pub.ok, true);
    assert.equal(pub.baseUrl, 'https://openrouter.ai/api/v1');
    assert.equal(pub.isPrivateEndpoint, false);

    const ant = parseRemoteApiBaseUrl('https://api.anthropic.com/v1/messages');
    assert.equal(ant.ok, true);
    assert.equal(ant.baseUrl, 'https://api.anthropic.com/v1');

    // Reject http on public internet, userinfo, query, fragment, non-canonical IPv4, loopback, privileged ports
    assert.equal(parseRemoteApiBaseUrl('http://api.openai.com/v1').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://user:pass@api.openai.com/v1').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://api.openai.com/v1?x=1').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://api.openai.com/v1#frag').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://2130706433/v1').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://0177.0.0.1/v1').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://127.1/v1').ok, false);
    assert.equal(parseRemoteApiBaseUrl('https://127.0.0.1:8000/v1').code, 'loopback_blocked');
    assert.equal(parseRemoteApiBaseUrl('https://localhost:8000/v1').code, 'loopback_blocked');
    assert.equal(parseRemoteApiBaseUrl('https://api.example.com:22/v1').code, 'remote_blocked');

    // Unallowlisted private LAN suggests exact privateHosts snippet
    const blockedLan = parseRemoteApiBaseUrl('http://192.168.1.50:11434/v1');
    assert.equal(blockedLan.ok, false);
    assert.equal(blockedLan.code, 'private_host_not_allowed');
    assert.equal(blockedLan.suggestedHostPort, '192.168.1.50:11434');

    // Allowlisted privateHosts permits exact host:port with http or https
    const allowedLan = parseRemoteApiBaseUrl('http://192.168.1.50:11434/v1', { privateHosts: ['192.168.1.50:11434'] });
    assert.equal(allowedLan.ok, true);
    assert.equal(allowedLan.isPrivateEndpoint, true);
    assert.equal(allowedLan.allowHttpPrivate, true);
    assert.equal(allowedLan.baseUrl, 'http://192.168.1.50:11434/v1');

    // Wrong port still fails closed
    assert.equal(parseRemoteApiBaseUrl('http://192.168.1.50:9999/v1', { privateHosts: ['192.168.1.50:11434'] }).ok, false);

    // Wildcards, CIDRs, loopback, and metadata rejected by normalizePrivateHosts
    assert.equal(parsePrivateHostEntry('*.lan:11434'), null);
    assert.equal(parsePrivateHostEntry('192.168.1.0/24'), null);
    assert.equal(parsePrivateHostEntry('127.0.0.1:11434'), null);
    assert.equal(parsePrivateHostEntry('169.254.169.254:80'), null);
    assert.equal(parsePrivateHostEntry(`${[100, 100, 100, 200].join('.')}:80`), null);
    assert.equal(parsePrivateHostEntry('[fd00:ec2::254]:80'), null);
    assert.deepEqual(
        normalizePrivateHosts(['192.168.1.50:11434', '127.0.0.1:5011', 'gpu.example.ts.net:8000', '[fd7a:115c:a1e0::1]:8000']),
        ['192.168.1.50:11434', 'gpu.example.ts.net:8000', '[fd7a:115c:a1e0::1]:8000'],
    );
});

test('remote-url: resolveAndValidateEndpoint rejects mixed DNS, public HTTP, and allows dual-stack Tailscale privateHosts', async () => {
    const pubParsed = parseRemoteApiBaseUrl('https://api.example.com/v1');
    const mixedFail = await resolveAndValidateEndpoint(pubParsed, {
        lookupImpl: async () => [
            { address: '1.1.1.1', family: 4 },
            { address: '127.0.0.1', family: 4 },
        ],
    });
    assert.equal(mixedFail.ok, false);
    assert.equal(mixedFail.code, 'remote_blocked');

    const privUnlisted = await resolveAndValidateEndpoint(pubParsed, {
        lookupImpl: async () => [{ address: '192.168.1.50', family: 4 }],
    });
    assert.equal(privUnlisted.ok, false);
    assert.equal(privUnlisted.code, 'private_host_not_allowed');
    assert.equal(privUnlisted.suggestedHostPort, 'api.example.com:443');

    // Dual-stack Tailscale IPv4 + IPv6 ULA passes when in privateHosts
    const tsParsed = parseRemoteApiBaseUrl('http://gpu.example.ts.net:8000/v1', { privateHosts: ['gpu.example.ts.net:8000'] });
    const tsOk = await resolveAndValidateEndpoint(tsParsed, {
        lookupImpl: async () => [
            { address: [100, 88, 12, 34].join('.'), family: 4 },
            { address: 'fd7a:115c:a1e0::42', family: 6 },
        ],
    });
    assert.equal(tsOk.ok, true);
    assert.equal(tsOk.records.length, 2);

    // Cleartext http:// to privateHosts STILL fails closed if DNS resolves to a public IP
    const httpPublicFail = await resolveAndValidateEndpoint(tsParsed, {
        lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }],
    });
    assert.equal(httpPublicFail.ok, false);
    assert.equal(httpPublicFail.code, 'https_required');
});

test('turnsToChatMessages: extracts leading system only, folds mid-chat system, preserves alternation and stablePrefixMsgCount', () => {
    const res = turnsToChatMessages([
        { role: 'system', content: 'Narrator rules & Story Cards', stable: true },
        { role: 'assistant', content: 'The lantern flickered in the fog.', stable: true },
        { role: 'user', content: 'I open the iron gate.', stable: true },
        { role: 'system', content: '[Author note: eerie tension]', stable: true },
        { role: 'assistant', content: 'The hinges shrieked.', stable: true },
        { role: 'system', content: '[Memory bank update]', stable: false },
        { role: 'user', content: 'I step inside.', stable: false },
        { role: 'system', content: '[Final instruction]', stable: false },
    ]);

    assert.equal(res.system, 'Narrator rules & Story Cards');
    assert.equal(res.systemStable, true);
    // Prepended stable user turn because first non-system turn was assistant
    assert.equal(res.messages[0].role, 'user');
    assert.equal(res.messages[0].content, '[Begin the story.]');
    // Strict alternation across all messages
    for (let i = 1; i < res.messages.length; i++) {
        assert.notEqual(res.messages[i].role, res.messages[i - 1].role, 'messages must strictly alternate user/assistant');
    }
    assert.equal(res.messages.at(-1).role, 'user');
    assert.ok(res.messages.at(-1).content.includes('I step inside.'));
    assert.ok(res.messages.at(-1).content.includes('[Final instruction]'));
    // Stable prefix ends right before the dynamic trailing user turn
    assert.equal(res.stablePrefixMsgCount, res.messages.length - 1);

    // Continue mode appends trailing user continuation instruction when history ends with assistant
    const cont = turnsToChatMessages([
        { role: 'system', content: 'Rules', stable: true },
        { role: 'user', content: 'Hello', stable: true },
        { role: 'assistant', content: 'Rain tapped the glass.', stable: true },
    ], { isContinue: true });
    assert.equal(cont.messages.at(-1).role, 'user');
    assert.match(cont.messages.at(-1).content, /Continue the story/i);
    assert.equal(cont.stablePrefixMsgCount, 2);
});

test('remote-api: OpenAI adapter filters samplers, caps stops, maps reasoning models, falls back on json_object 400, and streams normalized SSE', async () => {
    const calls = [];
    const engine = createRemoteEngine({
        enabled: true,
        provider: 'openai',
        protocol: 'openai-chat',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-super-secret-key-9999',
        model: 'gpt-4.1',
        helperModel: 'gpt-4.1-mini',
        maxContext: 32768,
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                const bodyObj = opts.body ? JSON.parse(opts.body.toString('utf8')) : null;
                calls.push({ ...opts, bodyObj });
                if (opts.subPath === '/models') {
                    return {
                        status: 200,
                        headers: {},
                        res: makeMockStream([JSON.stringify({ data: [{ id: 'gpt-4.1', context_length: 128000 }, { id: 'o3', context_length: 200000 }] })]),
                    };
                }
                if (bodyObj?.stream) {
                    return {
                        status: 200,
                        headers: {},
                        res: makeMockStream([
                            'data: {"choices":[{"delta":{"reasoning_content":"secret thought"}}]}\n\n',
                            'data: {"choices":[{"delta":{"content":"The door "}}]}\n\n',
                            'data: {"choices":[{"delta":{"content":"opens."}}]}\n\n',
                            'data: [DONE]\n\n',
                        ]),
                    };
                }
                if (bodyObj?.response_format) {
                    return { status: 400, headers: {}, res: makeMockStream(['{"error":{"message":"response_format not supported"}}']) };
                }
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] })]),
                };
            },
            destroy() {},
        }),
    });

    // 1. Streaming story turn with skipThinking: true drops reasoning_content and strips Kobold params
    const streamRes = await engine.complete({
        body: {
            system: 'Story rules',
            messages: [{ role: 'user', content: 'Look around' }],
            stream: true,
            max_tokens: 400,
            temperature: 0.9,
            top_p: 0.95,
            dry_base: 1.75,
            xtc_probability: 0.5,
            stop: ['a', 'b', 'c', 'd', 'e', 'f'],
            skip_thinking: true,
        },
        ctx: { user: 'alice', role: 'admin' },
    });
    assert.equal(streamRes.ok, true);
    const sseText = await readWebStreamText(streamRes.body);
    assert.ok(sseText.includes(': thinking'), 'emits SSE heartbeat when skipThinking drops reasoning');
    assert.ok(!sseText.includes('secret thought'), 'reasoning hidden when skipThinking is true');
    assert.ok(sseText.includes('The door '));
    assert.ok(sseText.includes('opens.'));
    assert.ok(sseText.includes('data: [DONE]'));

    const firstSent = calls[0].bodyObj;
    assert.equal(firstSent.dry_base, undefined);
    assert.equal(firstSent.xtc_probability, undefined);
    assert.equal(firstSent.stop.length, 4);
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-super-secret-key-9999');

    // 2. OpenAI o3 reasoning model maps max_tokens -> max_completion_tokens and omits temperature/top_p/stop
    await engine.complete({
        body: { model: 'o3', messages: [{ role: 'user', content: 'Hi' }], stream: false, max_tokens: 300, temperature: 0.8, top_p: 0.9, stop: ['x'] },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    const o3Sent = calls.at(-1).bodyObj;
    assert.equal(o3Sent.max_completion_tokens, 300);
    assert.equal(o3Sent.max_tokens, undefined);
    assert.equal(o3Sent.temperature, undefined);
    assert.equal(o3Sent.stop, undefined);

    // 3. Helper jsonMode 400 falls back once and caches no-json-mode for that model
    const callsBeforeJson = calls.length;
    const h1 = await engine.complete({
        body: { messages: [{ role: 'user', content: 'Return json' }], stream: false, jsonMode: true },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    assert.equal(h1.ok, true);
    assert.equal(calls.length - callsBeforeJson, 2);
    const callsBeforeSecond = calls.length;
    const h2 = await engine.complete({
        body: { messages: [{ role: 'user', content: 'Return json again' }], stream: false, jsonMode: true },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    assert.equal(h2.ok, true);
    assert.equal(calls.length - callsBeforeSecond, 1, 'second helper call skips response_format via cache');

    // 4. listModels populates modelCtxMap for effectiveContextFor
    const listed = await engine.listModels();
    assert.equal(listed.ok, true);
    assert.equal(listed.models.length, 2);
    assert.equal(engine.effectiveContextFor('gpt-4.1'), 32768);

    await engine.close();
});

test('remote-api: Anthropic adapter omits top_p, attaches 2 cache breakpoints, normalizes SSE & thinking, and handles errors safely', async () => {
    const calls = [];
    const longSys = 'S'.repeat(1600);
    const longStableMsg = 'M'.repeat(600);
    const engine = createRemoteEngine({
        enabled: true,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-secret-12345',
        model: 'claude-sonnet-4-6',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                const bodyObj = opts.body ? JSON.parse(opts.body.toString('utf8')) : null;
                calls.push({ ...opts, bodyObj });
                if (bodyObj?.stream) {
                    return {
                        status: 200,
                        headers: {},
                        res: makeMockStream([
                            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"plan step"}}\n\n',
                            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Candlelight flickers."}}\n\n',
                            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                        ]),
                    };
                }
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([JSON.stringify({ content: [{ type: 'text', text: '{"speaker":"Narrator"}' }] })]),
                };
            },
            destroy() {},
        }),
    });

    const streamRes = await engine.complete({
        body: {
            system: longSys,
            systemStable: true,
            messages: [
                { role: 'user', content: longStableMsg },
                { role: 'assistant', content: 'Prev reply' },
                { role: 'user', content: 'Next move' },
            ],
            stablePrefixMsgCount: 1,
            stream: true,
            max_tokens: 512,
            temperature: 1.4, // clamped to 1
            top_p: 0.9,       // MUST NOT be sent to Anthropic
            skip_thinking: false,
        },
        ctx: { user: 'alice', role: 'admin' },
    });

    assert.equal(streamRes.ok, true);
    const sse = await readWebStreamText(streamRes.body);
    assert.ok(sse.includes('<think>'));
    assert.ok(sse.includes('plan step'));
    assert.ok(sse.includes('</think>'));
    assert.ok(sse.includes('Candlelight flickers.'));
    assert.ok(sse.includes('data: [DONE]'));

    const sent = calls[0].bodyObj;
    assert.equal(calls[0].headers['x-api-key'], 'sk-ant-secret-12345');
    assert.equal(calls[0].headers['anthropic-version'], '2023-06-01');
    assert.equal(sent.top_p, undefined, 'Anthropic must never receive top_p alongside temperature');
    assert.equal(sent.temperature, 1, 'Anthropic temperature clamped to [0, 1]');
    assert.deepEqual(sent.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(sent.messages[0].content[0].cache_control, { type: 'ephemeral' });

    // Non-stream Anthropic helper extraction
    const helperRes = await engine.complete({
        body: { system: 'Cast speakers', messages: [{ role: 'user', content: 'Line 1' }], stream: false },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    const helperJson = await helperRes.json();
    assert.equal(helperJson.choices[0].message.content, '{"speaker":"Narrator"}');

    // Error mapping: never leaks raw 401/403 status or apiKey
    const authErr = mapRemoteUpstreamError({
        status: 401,
        rawBody: '{"error":{"message":"Invalid key sk-ant-secret-12345"}}',
        apiKey: 'sk-ant-secret-12345',
        providerLabel: 'api.anthropic.com',
        isAdmin: true,
    });
    assert.equal(authErr.status, 502);
    assert.equal(authErr.code, 'remote_auth');
    assert.ok(!authErr.error.includes('sk-ant-secret-12345'));

    // Keyless privateHosts omits Authorization header
    const lanCalls = [];
    const lanEngine = createRemoteEngine({
        enabled: true,
        provider: 'custom',
        protocol: 'openai-chat',
        baseUrl: 'http://192.168.1.50:11434/v1',
        apiKey: '',
        model: 'llama3.3',
        privateHosts: ['192.168.1.50:11434'],
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                lanCalls.push(opts);
                return { status: 200, headers: {}, res: makeMockStream([JSON.stringify({ choices: [{ message: { content: 'ok' } }] })]) };
            },
            destroy() {},
        }),
    });
    const lanRes = await lanEngine.complete({ body: { messages: [{ role: 'user', content: 'hi' }], stream: false }, ctx: { user: 'u', role: 'admin' }, priority: 'bg' });
    assert.equal(lanRes.ok, true);
    assert.equal(lanCalls[0].headers.Authorization, undefined);

    await engine.close();
    await lanEngine.close();
});

test('pentest regressions (remote-url & remote-api): trailing-dot/IDNA/CIDRs, UTF-8 split, SSE DoS cap, early-close counter release, LAN redaction, Anthropic cache/JSON, evictUser & helper slots', async () => {
    // 1. Trailing-dot, fullwidth-IDNA, and extra reserved CIDRs blocked
    assert.equal(classifyIpAddress('192.88.99.1'), 'blocked');
    assert.equal(classifyIpAddress('2001:2::1'), 'blocked');
    assert.equal(classifyIpAddress('3fff::1'), 'blocked');
    for (const bad of [
        'https://0177.0.0.1./v1',
        'https://localhost./v1',
        'https://foo.localhost./v1',
        'https://api.openai.com./v1',
        'https://０１２。０。０。１/v1',
    ]) {
        assert.equal(parseRemoteApiBaseUrl(bad).ok, false, `must reject ${bad}`);
    }
    assert.equal(parsePrivateHostEntry('localhost.'), null);
    assert.equal(parsePrivateHostEntry('012.0.0.1.:11434'), null);

    // 2. Private LAN IP:port redacted for non-admin members on 429 and timeout
    const member429 = mapRemoteUpstreamError({
        status: 429,
        providerLabel: '192.168.1.50:11434',
        isPrivateEndpoint: true,
        isAdmin: false,
    });
    assert.ok(!member429.error.includes('192.168.1.50'), 'member 429 must not leak private LAN IP');
    assert.ok(member429.error.includes('Private server'));
    const memberTimeout = mapRemoteUpstreamError({
        err: Object.assign(new Error('timeout'), { code: 'remote_timeout' }),
        providerLabel: '10.20.30.40:8080',
        isPrivateEndpoint: true,
        isAdmin: false,
    });
    assert.ok(!memberTimeout.error.includes('10.20.30.40'), 'member timeout must not leak private IP');

    // 3. buildStoryRequest remote-api passes s.temp as temperature & omits null temperature
    const builtRemote = await buildStoryRequest({
        chat: [{ name: 'Traveler', is_user: true, mes: 'Open the wooden door.' }],
        chatMetadata: {},
        character: { name: 'Narrator', description: 'A calm narrator.' },
        user: 'Traveler',
        settings: { style: 'creative', length: 'short', skipThinking: true },
        samplers: SAMPLER_PRESETS.creative.values,
        apiType: 'remote-api',
        modelName: 'claude-sonnet-4-6',
        countTokens: (s) => Math.ceil(String(s || '').length / 4),
    });
    assert.equal(builtRemote.params.temperature, SAMPLER_PRESETS.creative.values.temp);

    // 4. Multi-byte UTF-8 split across TCP chunks + SSE oversized line DoS guard + array content + noJsonModeCache non-poisoning
    const emDashBuf = Buffer.from('data: {"choices":[{"delta":{"content":"Hello — world “test”"}}]}\n\ndata: [DONE]\n\n', 'utf8');
    const splitAt = emDashBuf.indexOf(0xe2) + 1; // split right inside the 3-byte UTF-8 em-dash
    const chunkA = emDashBuf.subarray(0, splitAt);
    const chunkB = emDashBuf.subarray(splitAt);
    const rawCalls = [];
    let mode = 'utf8';
    const oaiEngine = createRemoteEngine({
        enabled: true,
        provider: 'openrouter',
        protocol: 'openai-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test-1234',
        model: 'test/model',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                const bodyObj = opts.body ? JSON.parse(opts.body.toString('utf8')) : null;
                rawCalls.push({ subPath: opts.subPath, bodyObj, signal: opts.signal });
                if (mode === 'utf8') {
                    let i = 0;
                    const bufs = [chunkA, chunkB];
                    const s = new Readable({
                        read() {
                            if (i >= bufs.length) return this.push(null);
                            const b = bufs[i++];
                            queueMicrotask(() => { if (!this.destroyed) this.push(b); });
                        },
                    });
                    s.setTimeout = () => {};
                    return { status: 200, headers: {}, res: s };
                }
                if (mode === 'oversize-line') {
                    const big = Buffer.alloc(300 * 1024, 0x41); // 300KB without newline
                    return { status: 200, headers: {}, res: makeMockStream([big.toString('ascii')]) };
                }
                if (mode === 'early-closed') {
                    const s = new Readable({ read() { this.push(null); } });
                    s.destroy();
                    return { status: 200, headers: {}, res: s };
                }
                if (mode === 'context-400') {
                    return { status: 400, headers: {}, res: makeMockStream([JSON.stringify({ error: { message: 'maximum context length exceeded' } })]) };
                }
                if (mode === 'array-content') {
                    return { status: 200, headers: {}, res: makeMockStream([JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'Part 1 ' }, { type: 'text', text: 'Part 2' }] } }] })]) };
                }
                if (mode === 'hang') {
                    const s = new Readable({ read() {} });
                    opts.signal?.addEventListener('abort', () => {
                        const ae = new Error('Aborted');
                        ae.name = 'AbortError';
                        s.destroy(ae);
                    }, { once: true });
                    return { status: 200, headers: {}, res: s };
                }
                return { status: 200, headers: {}, res: makeMockStream(['{}']) };
            },
            destroy() {},
        }),
    });

    // 4a. Multi-byte UTF-8 split decodes without U+FFFD
    const utf8Res = await oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'hi' }], temperature: null, stream: true },
        ctx: { user: 'alice', role: 'admin' },
    });
    assert.equal(rawCalls[0].bodyObj.temperature, undefined, 'temperature: null must be omitted, not coerced to 0');
    const utf8Out = await readWebStreamText(utf8Res.body);
    assert.ok(utf8Out.includes('Hello — world “test”'));
    assert.ok(!utf8Out.includes('\ufffd'));

    // 4b. Unbounded SSE line > 256KB aborts stream with remote_error
    mode = 'oversize-line';
    const bigRes = await oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
        ctx: { user: 'alice', role: 'admin' },
    });
    const bigOut = await readWebStreamText(bigRes.body);
    assert.ok(bigOut.includes('"error"'));
    assert.ok(bigRes.streamError, 'streamError flag must be set on mid-stream error');
    assert.equal(oaiEngine.activeTurns, 0);

    // 4c. Already-destroyed response stream does NOT hang or leak activeCount
    mode = 'early-closed';
    const closedStreamRes = await oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
        ctx: { user: 'alice', role: 'admin' },
    });
    await readWebStreamText(closedStreamRes.body);
    assert.equal(oaiEngine.activeTurns, 0);

    const closedHelperRes = await oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'hi' }], stream: false },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    assert.equal(closedHelperRes.ok, false);
    assert.equal(oaiEngine.activeHelpers, 0);

    // 4d. Context-length 400 does NOT poison noJsonModeCache
    mode = 'context-400';
    const ctx400 = await oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'hi' }], stream: false, jsonMode: true },
        ctx: { user: 'bob', role: 'member' },
        priority: 'bg',
    });
    assert.equal(ctx400.status, 400);
    mode = 'array-content';
    const nextJsonCall = await oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'hi json' }], stream: false, jsonMode: true },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    assert.equal(nextJsonCall.ok, true);
    assert.deepEqual(rawCalls.at(-1).bodyObj.response_format, { type: 'json_object' }, 'context-length 400 must not disable json_object globally');
    assert.equal((await nextJsonCall.json()).choices[0].message.content, 'Part 1 Part 2');

    // 4e. evictUser aborts in-flight remote helpers and releases slots
    mode = 'hang';
    const hangingHelper = oaiEngine.complete({
        body: { messages: [{ role: 'user', content: 'slow' }], stream: false },
        ctx: { user: 'mallory', role: 'member' },
        priority: 'bg',
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(oaiEngine.activeHelpers, 1);
    assert.equal(oaiEngine.evictUser('mallory'), 1);
    const evictedRes = await hangingHelper;
    assert.equal(evictedRes.code, 'aborted');
    assert.equal(oaiEngine.activeHelpers, 0);

    // 4f. Admin helper slot reservation (non-admin blocked at 4/6 while admin still succeeds)
    const pendingMembers = [
        oaiEngine.complete({ body: { messages: [{ role: 'user', content: '1' }], stream: false }, ctx: { user: 'm1', role: 'member' }, priority: 'bg' }),
        oaiEngine.complete({ body: { messages: [{ role: 'user', content: '2' }], stream: false }, ctx: { user: 'm1', role: 'member' }, priority: 'bg' }),
        oaiEngine.complete({ body: { messages: [{ role: 'user', content: '3' }], stream: false }, ctx: { user: 'm2', role: 'member' }, priority: 'bg' }),
        oaiEngine.complete({ body: { messages: [{ role: 'user', content: '4' }], stream: false }, ctx: { user: 'm2', role: 'member' }, priority: 'bg' }),
    ];
    await new Promise(r => setTimeout(r, 15));
    const fifthMember = await oaiEngine.complete({ body: { messages: [{ role: 'user', content: '5' }], stream: false }, ctx: { user: 'm3', role: 'member' }, priority: 'bg' });
    assert.equal(fifthMember.status, 429);
    assert.equal(fifthMember.code, 'remote_busy');
    mode = 'array-content';
    const adminHelper = await oaiEngine.complete({ body: { messages: [{ role: 'user', content: 'adm' }], stream: false }, ctx: { user: 'admin', role: 'admin' }, priority: 'bg' });
    assert.equal(adminHelper.ok, true, 'admin must still succeed using reserved helper slots');
    oaiEngine.abortAll();
    await Promise.allSettled(pendingMembers);
    assert.equal(oaiEngine.activeHelpers, 0);

    // 5. Anthropic cache breakpoint stays accurate after assistant-first unshift + suppresses thinking on JSON helpers
    const antCalls = [];
    const antEngine = createRemoteEngine({
        enabled: true,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        model: 'claude-sonnet-4-6',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                antCalls.push(JSON.parse(opts.body.toString('utf8')));
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([JSON.stringify({
                        content: [
                            { type: 'thinking', thinking: 'internal chain of thought' },
                            { type: 'text', text: '{"ok":true}' },
                        ],
                    })]),
                };
            },
            destroy() {},
        }),
    });
    const longGreeting = 'The lantern swings gently over the cobblestone pier. '.repeat(24);
    const antRes = await antEngine.complete({
        body: {
            system: 'You are a narrator. '.repeat(60),
            systemStable: true,
            messages: [
                { role: 'assistant', content: longGreeting },
                { role: 'user', content: 'I look down.' },
            ],
            stablePrefixMsgCount: 1,
            stream: false,
            jsonMode: true,
        },
        ctx: { user: 'alice', role: 'admin' },
        priority: 'bg',
    });
    assert.equal(antRes.ok, true);
    assert.equal((await antRes.json()).choices[0].message.content, '{"ok":true}', 'thinking block must not break JSON helpers');
    // Unshift placed [Begin the story.] at index 0 -> longGreeting moved to index 1 -> cache_control must be on index 1!
    assert.equal(antCalls[0].messages[0].content, '[Begin the story.]');
    assert.deepEqual(antCalls[0].messages[1].content[0].cache_control, { type: 'ephemeral' });

    await oaiEngine.close();
    await antEngine.close();
});

test('remote-url C1: makePinnedLookup & createPinnedRemoteTransport pin socket IP, block DNS rebind/mismatch, and abort 302 redirects fail-closed', async (t) => {
    // Cover parseRemoteApiBaseUrl and resolveAndValidateEndpoint edge cases
    assert.equal(parseRemoteApiBaseUrl('').code, 'invalid_url');
    assert.equal(parseRemoteApiBaseUrl('ftp://api.example.com/v1').code, 'https_required');
    assert.equal(parseRemoteApiBaseUrl('https://bad host/v1').code, 'invalid_url');
    assert.equal(parseRemoteApiBaseUrl('http://1.1.1.1/v1').code, 'https_required');
    assert.equal(parseRemoteApiBaseUrl('http://1.1.1.1:8080/v1', { privateHosts: ['1.1.1.1:8080'] }).code, 'https_required');
    assert.equal(parseRemoteApiBaseUrl('https://169.254.169.254/v1').code, 'remote_blocked');
    assert.equal(parseRemoteApiBaseUrl('https://192.168.1.50/v1').code, 'private_host_not_allowed');
    const bareHttpsPriv = parseRemoteApiBaseUrl('https://gpu.example.ts.net/v1', { privateHosts: ['gpu.example.ts.net'] });
    assert.equal(bareHttpsPriv.ok, true);
    assert.equal(bareHttpsPriv.isPrivateEndpoint, true);
    assert.equal(bareHttpsPriv.allowHttpPrivate, false);

    assert.equal((await resolveAndValidateEndpoint(null)).code, 'invalid_url');
    const ipLitParsed = parseRemoteApiBaseUrl('http://192.168.1.50:11434/v1', { privateHosts: ['192.168.1.50:11434'] });
    const ipLitResolved = await resolveAndValidateEndpoint(ipLitParsed);
    assert.equal(ipLitResolved.ok, true);
    assert.deepEqual(ipLitResolved.records, [{ address: '192.168.1.50', family: 4 }]);
    const pubParsed = parseRemoteApiBaseUrl('https://api.example.com/v1');
    assert.equal((await resolveAndValidateEndpoint(pubParsed, { lookupImpl: async () => { throw new Error('ENOTFOUND'); } })).code, 'remote_unreachable');
    assert.equal((await resolveAndValidateEndpoint(pubParsed, { lookupImpl: async () => [] })).code, 'remote_unreachable');
    const singleObjResolved = await resolveAndValidateEndpoint(pubParsed, { lookupImpl: async () => ({ address: '1.1.1.1', family: 4 }) });
    assert.equal(singleObjResolved.ok, true);
    assert.deepEqual(singleObjResolved.records, [{ address: '1.1.1.1', family: 4 }]);

    // Real local loopback HTTP server for pinned transport tests
    let redirectTargetHits = 0;
    const heldResponses = new Set();
    const server = http.createServer((req, res) => {
        if (req.url === '/v1/ok') {
            const payload = JSON.stringify({
                ok: true,
                url: req.url,
                host: req.headers.host || '',
                auth: req.headers.authorization || '',
            });
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                Connection: 'keep-alive',
            });
            res.end(payload);
            return;
        }
        if (req.url === '/v1/echo') {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                const payload = JSON.stringify({ method: req.method, body });
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                    Connection: 'keep-alive',
                });
                res.end(payload);
            });
            return;
        }
        if (req.url === '/v1/redirect') {
            const portNow = server.address().port;
            res.writeHead(302, { Location: `http://example.test:${portNow}/v1/secret-target` });
            res.end('redirecting');
            return;
        }
        if (req.url === '/v1/secret-target') {
            redirectTargetHits++;
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('SECRET');
            return;
        }
        if (req.url === '/v1/slow-headers') {
            heldResponses.add(res);
            res.on('close', () => heldResponses.delete(res));
            return;
        }
        if (req.url === '/v1/slow-body') {
            heldResponses.add(res);
            res.on('close', () => heldResponses.delete(res));
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.write('chunk-1');
            return;
        }
        if (req.url === '/v1/reset') {
            req.socket.destroy();
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    t.after(async () => {
        for (const r of heldResponses) {
            try { r.destroy(); } catch { /* ignore */ }
        }
        heldResponses.clear();
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(() => resolve()));
    });

    // Bridge example.test sockets to the local loopback server while invoking the real pinnedLookup
    const origCreateConnection = http.Agent.prototype.createConnection;
    const origRemoteAddrDesc = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'remoteAddress');
    const pinnedConnectRecords = [];
    let capturedPinnedLookup = null;
    let createConnectionCalls = 0;
    let overrideRemoteAddress = null;

    http.Agent.prototype.createConnection = function patchedCreateConnection(...args) {
        const opts = args[0];
        if (!opts || opts.hostname !== 'example.test') {
            return origCreateConnection.apply(this, args);
        }
        createConnectionCalls++;
        const realPinnedLookup = opts.lookup;
        capturedPinnedLookup = realPinnedLookup;
        let socketPinnedIp = '';
        const wrappedOpts = {
            ...opts,
            lookup(hostname, lopts, lcb) {
                let cb = lcb;
                let lookupOpts = lopts;
                if (typeof lopts === 'function') {
                    cb = lopts;
                    lookupOpts = {};
                }
                realPinnedLookup(hostname, lookupOpts, (err, addrOrList, family) => {
                    if (err) return cb(err);
                    pinnedConnectRecords.push({
                        hostname,
                        all: Boolean(lookupOpts?.all),
                        addrOrList,
                        family,
                    });
                    socketPinnedIp = Array.isArray(addrOrList)
                        ? String(addrOrList[0]?.address || '')
                        : String(addrOrList || '');
                    if (lookupOpts?.all) {
                        cb(null, [{ address: '127.0.0.1', family: 4 }]);
                    } else {
                        cb(null, '127.0.0.1', 4);
                    }
                });
            },
        };
        const sock = origCreateConnection.call(this, wrappedOpts, ...args.slice(1));
        const forcedAddr = overrideRemoteAddress;
        Object.defineProperty(sock, 'remoteAddress', {
            configurable: true,
            get() {
                const real = origRemoteAddrDesc?.get ? origRemoteAddrDesc.get.call(this) : undefined;
                if (!real) return undefined;
                return forcedAddr ?? socketPinnedIp;
            },
        });
        return sock;
    };
    t.after(() => {
        http.Agent.prototype.createConnection = origCreateConnection;
    });

    const readNodeStream = (stream) => new Promise((resolve, reject) => {
        const bufs = [];
        stream.on('data', c => bufs.push(c));
        stream.once('end', () => resolve(Buffer.concat(bufs).toString('utf8')));
        stream.once('error', reject);
    });

    const parsed = parseRemoteApiBaseUrl(`http://example.test:${port}/v1`, { privateHosts: [`example.test:${port}`] });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.isPrivateEndpoint, true);
    assert.equal(parsed.allowHttpPrivate, true);

    let currentRecords = [{ address: '192.168.1.50', family: 4 }];
    let lookupCalls = 0;
    const transport = createPinnedRemoteTransport({
        parsed,
        lookupImpl: async () => {
            lookupCalls++;
            return currentRecords;
        },
    });
    t.after(() => transport.destroy());

    // (a) Pinned IP returned by lookupImpl is actually used on socket connect
    const opened1 = await transport.openRequest({
        subPath: '/ok',
        method: 'GET',
        headers: { Authorization: 'Bearer sk-pin-test' },
    });
    assert.equal(opened1.status, 200);
    const body1 = JSON.parse(await readNodeStream(opened1.res));
    assert.equal(body1.ok, true);
    assert.equal(body1.url, '/v1/ok');
    assert.equal(body1.auth, 'Bearer sk-pin-test');
    assert.equal(lookupCalls, 1, 'lookupImpl called once; socket connect uses makePinnedLookup');
    assert.equal(createConnectionCalls, 1);
    assert.equal(pinnedConnectRecords.length, 1);
    if (pinnedConnectRecords[0].all) {
        assert.deepEqual(pinnedConnectRecords[0].addrOrList, [{ address: '192.168.1.50', family: 4 }]);
    } else {
        assert.equal(pinnedConnectRecords[0].addrOrList, '192.168.1.50');
        assert.equal(pinnedConnectRecords[0].family, 4);
    }

    // Directly exercise every branch of makePinnedLookup (2-arg, single, all, family filter, ENOTFOUND)
    assert.equal(typeof capturedPinnedLookup, 'function');
    const pinTwoArg = await new Promise((resolve, reject) => {
        capturedPinnedLookup('example.test', (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })));
    });
    assert.deepEqual(pinTwoArg, { addr: '192.168.1.50', fam: 4 });
    const pinV4Single = await new Promise((resolve, reject) => {
        capturedPinnedLookup('example.test', { family: 4 }, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })));
    });
    assert.deepEqual(pinV4Single, { addr: '192.168.1.50', fam: 4 });
    const pinAll = await new Promise((resolve, reject) => {
        capturedPinnedLookup('example.test', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
    });
    assert.deepEqual(pinAll, [{ address: '192.168.1.50', family: 4 }]);
    await assert.rejects(
        () => new Promise((resolve, reject) => {
            capturedPinnedLookup('example.test', { family: 6 }, (err, addr) => (err ? reject(err) : resolve(addr)));
        }),
        (err) => err?.code === 'ENOTFOUND',
    );

    // POST body + keep-alive socket reuse on same IP
    const openedPost = await transport.openRequest({
        subPath: 'echo',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from('{"hello":"world"}', 'utf8'),
    });
    assert.equal(openedPost.status, 200);
    const bodyPost = JSON.parse(await readNodeStream(openedPost.res));
    assert.equal(bodyPost.method, 'POST');
    assert.equal(bodyPost.body, '{"hello":"world"}');
    assert.equal(createConnectionCalls, 1, 'reused keep-alive socket when IP remained pinned');

    // (b1) DNS-rebind on keep-alive reuse to a different private IP is rejected by verifySocketIp
    currentRecords = [{ address: '10.20.30.40', family: 4 }];
    await assert.rejects(
        () => transport.openRequest({ subPath: '/ok', method: 'GET' }),
        (err) => err?.code === 'remote_blocked' && /Blocked remote socket address/i.test(err.message),
    );

    // (b2) DNS-rebind second lookup to loopback/IMDS is rejected fail-closed before socket connect
    let rebindCalls = 0;
    const rebindTransport = createPinnedRemoteTransport({
        parsed,
        lookupImpl: async () => {
            rebindCalls++;
            return rebindCalls === 1
                ? [{ address: '192.168.1.50', family: 4 }]
                : [{ address: '127.0.0.1', family: 4 }];
        },
    });
    t.after(() => rebindTransport.destroy());
    const rebindFirst = await rebindTransport.openRequest({ subPath: '/ok', method: 'GET' });
    assert.equal(rebindFirst.status, 200);
    await readNodeStream(rebindFirst.res);
    assert.equal(rebindCalls, 1, 'first connect never triggers second DNS lookup');
    const connectsBeforeRebind = createConnectionCalls;
    await assert.rejects(
        () => rebindTransport.openRequest({ subPath: '/ok', method: 'GET' }),
        (err) => err?.code === 'remote_blocked',
    );
    assert.equal(rebindCalls, 2);
    assert.equal(createConnectionCalls, connectsBeforeRebind, 'blocked rebind must not open a socket');

    // (b3) Mismatched / blocked socket.remoteAddress on fresh connect is rejected fail-closed
    for (const rogueIp of ['127.0.0.1', '10.99.99.99']) {
        overrideRemoteAddress = rogueIp;
        const mismatchTransport = createPinnedRemoteTransport({
            parsed,
            lookupImpl: async () => [{ address: '192.168.1.50', family: 4 }],
        });
        try {
            await assert.rejects(
                () => mismatchTransport.openRequest({ subPath: '/ok', method: 'GET' }),
                (err) => err?.code === 'remote_blocked',
            );
        } finally {
            overrideRemoteAddress = null;
            mismatchTransport.destroy();
        }
    }

    // (b4) IPv6 ULA & IPv4-mapped IPv6 canonicalIpKey + family=6 pinned lookup
    const v6Transport = createPinnedRemoteTransport({
        parsed,
        lookupImpl: async () => [
            { address: '::ffff:192.168.1.50', family: 6 },
            { address: 'fd7a:115c:a1e0::42', family: 6 },
        ],
    });
    t.after(() => v6Transport.destroy());
    const v6Res = await v6Transport.openRequest({ subPath: '/ok', method: 'GET' });
    assert.equal(v6Res.status, 200);
    await readNodeStream(v6Res.res);
    const pinV6All = await new Promise((resolve, reject) => {
        capturedPinnedLookup('example.test', { family: 6, all: true }, (err, list) => (err ? reject(err) : resolve(list)));
    });
    assert.equal(pinV6All.length, 2);

    // (c) 302 redirect response from upstream is aborted fail-closed and never followed
    const redirectTransport = createPinnedRemoteTransport({
        parsed,
        lookupImpl: async () => [{ address: '192.168.1.50', family: 4 }],
    });
    t.after(() => redirectTransport.destroy());
    await assert.rejects(
        () => redirectTransport.openRequest({
            subPath: '/redirect',
            method: 'GET',
            headers: { Authorization: 'Bearer sk-never-forward' },
        }),
        (err) => err?.code === 'remote_blocked' && err?.status === 502 && /redirect/i.test(err.message),
    );
    await new Promise(r => setTimeout(r, 20));
    assert.equal(redirectTargetHits, 0, '302 redirect Location must never be requested');

    // (d) Timeouts, abort propagation, reset errors, and destroy fail-closed guards
    const slowDnsTransport = createPinnedRemoteTransport({
        parsed,
        lookupImpl: () => new Promise(() => {}),
    });
    t.after(() => slowDnsTransport.destroy());
    await assert.rejects(
        () => slowDnsTransport.openRequest({ subPath: '/ok', connectTimeoutMs: 25 }),
        (err) => err?.code === 'remote_timeout',
    );
    const dnsAbortCtl = new AbortController();
    const dnsAbortPromise = slowDnsTransport.openRequest({ subPath: '/ok', connectTimeoutMs: 5000, signal: dnsAbortCtl.signal });
    setTimeout(() => dnsAbortCtl.abort(), 15);
    await assert.rejects(() => dnsAbortPromise, (err) => err?.code === 'ABORT_ERR');

    let resolvePendingDns = null;
    const destroyMidDnsTransport = createPinnedRemoteTransport({
        parsed,
        lookupImpl: () => new Promise(resolve => { resolvePendingDns = resolve; }),
    });
    const destroyMidDnsPromise = destroyMidDnsTransport.openRequest({ subPath: '/ok', connectTimeoutMs: 5000 });
    await new Promise(r => setTimeout(r, 10));
    destroyMidDnsTransport.destroy();
    resolvePendingDns([{ address: '192.168.1.50', family: 4 }]);
    await assert.rejects(() => destroyMidDnsPromise, (err) => err?.code === 'ABORT_ERR');
    await assert.rejects(() => destroyMidDnsTransport.openRequest({ subPath: '/ok' }), (err) => err?.code === 'ABORT_ERR');

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
        () => redirectTransport.openRequest({ subPath: '/ok', signal: preAborted.signal }),
        (err) => err?.code === 'ABORT_ERR',
    );

    // Header idle timeout and mid-request abort while waiting for response headers
    await assert.rejects(
        () => redirectTransport.openRequest({ subPath: '/slow-headers', connectTimeoutMs: 1000, idleTimeoutMs: 35 }),
        (err) => err?.code === 'remote_timeout',
    );
    const hdrAbortCtl = new AbortController();
    const hdrAbortPromise = redirectTransport.openRequest({ subPath: '/slow-headers', connectTimeoutMs: 1000, idleTimeoutMs: 5000, signal: hdrAbortCtl.signal });
    setTimeout(() => hdrAbortCtl.abort(), 20);
    await assert.rejects(() => hdrAbortPromise, (err) => err?.code === 'ABORT_ERR');

    // Post-connect stream idle timeout and post-connect abort propagation
    const slowBodyIdle = await redirectTransport.openRequest({ subPath: '/slow-body', connectTimeoutMs: 1000, idleTimeoutMs: 40 });
    await assert.rejects(() => readNodeStream(slowBodyIdle.res), (err) => err?.code === 'remote_timeout');

    const bodyAbortCtl = new AbortController();
    const slowBodyAbort = await redirectTransport.openRequest({ subPath: '/slow-body', connectTimeoutMs: 1000, idleTimeoutMs: 5000, signal: bodyAbortCtl.signal });
    const bodyAbortRead = readNodeStream(slowBodyAbort.res);
    setTimeout(() => bodyAbortCtl.abort(), 20);
    await assert.rejects(() => bodyAbortRead, (err) => err?.code === 'ABORT_ERR');

    // Early response error capture via _departTakeError
    const earlyErrRes = await redirectTransport.openRequest({ subPath: '/slow-body', connectTimeoutMs: 1000, idleTimeoutMs: 5000 });
    const synthErr = new Error('early boom');
    earlyErrRes.res.emit('error', synthErr);
    assert.equal(earlyErrRes.res._departTakeError(), synthErr);
    assert.equal(earlyErrRes.res._departTakeError(), null);
    earlyErrRes.res.destroy();

    // Upstream socket reset (non-abort req error path)
    await assert.rejects(
        () => redirectTransport.openRequest({ subPath: '/reset', connectTimeoutMs: 1000, idleTimeoutMs: 1000 }),
        (err) => err && err.code !== 'ABORT_ERR',
    );

    // HTTPS transport creation and destroy guard
    const httpsTransport = createPinnedRemoteTransport({ parsed: pubParsed, lookupImpl: async () => [{ address: '1.1.1.1', family: 4 }] });
    httpsTransport.destroy();
    await assert.rejects(() => httpsTransport.openRequest({ subPath: '/models' }), (err) => err?.code === 'ABORT_ERR');
});

test('remote-api: mapRemoteUpstreamError 500/418 redaction & listModels abort, 5xx/401 mapping, overflow, and evictUser isolation', async () => {
    const secret = 'sk-secret-value-7777';

    // 1. mapRemoteUpstreamError HTTP 500 and 418 -> 502 remote_error across admin / member / Try
    const err500AdminDetail = mapRemoteUpstreamError({
        status: 500,
        rawBody: JSON.stringify({ error: { message: `Upstream crash for ${secret}` } }),
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: true,
        isTry: false,
    });
    assert.equal(err500AdminDetail.status, 502);
    assert.equal(err500AdminDetail.code, 'remote_error');
    assert.ok(err500AdminDetail.error.includes('Upstream crash for [redacted]'));
    assert.ok(!err500AdminDetail.error.includes(secret));

    const err500AdminEmpty = mapRemoteUpstreamError({
        status: 500,
        rawBody: '',
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: true,
        isTry: false,
    });
    assert.equal(err500AdminEmpty.status, 502);
    assert.equal(err500AdminEmpty.code, 'remote_error');
    assert.equal(err500AdminEmpty.error, 'api.openai.com returned an error (500).');

    const err500Member = mapRemoteUpstreamError({
        status: 500,
        rawBody: '{"error":{"message":"internal sql stack"}}',
        apiKey: secret,
        providerLabel: '192.168.1.50:11434',
        isPrivateEndpoint: true,
        isAdmin: false,
        isTry: false,
    });
    assert.equal(err500Member.status, 502);
    assert.equal(err500Member.code, 'remote_error');
    assert.equal(err500Member.error, 'Remote story API returned an error.');

    const err500Try = mapRemoteUpstreamError({
        status: 500,
        rawBody: '{"error":{"message":"internal detail"}}',
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: true,
        isTry: true,
    });
    assert.equal(err500Try.status, 502);
    assert.equal(err500Try.code, 'remote_error');
    assert.equal(err500Try.error, 'Story model unavailable.');

    const err418AdminDetail = mapRemoteUpstreamError({
        status: 418,
        rawBody: `teapot refused ${secret}`,
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: true,
        isTry: false,
    });
    assert.equal(err418AdminDetail.status, 502);
    assert.equal(err418AdminDetail.code, 'remote_error');
    assert.ok(err418AdminDetail.error.includes('teapot refused [redacted]'));
    assert.ok(!err418AdminDetail.error.includes(secret));

    const err418AdminEmpty = mapRemoteUpstreamError({
        status: 418,
        rawBody: '',
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: true,
        isTry: false,
    });
    assert.equal(err418AdminEmpty.status, 502);
    assert.equal(err418AdminEmpty.code, 'remote_error');
    assert.equal(err418AdminEmpty.error, 'api.openai.com returned an error (418).');

    const err418Member = mapRemoteUpstreamError({
        status: 418,
        rawBody: '{"error":"teapot"}',
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: false,
        isTry: false,
    });
    assert.equal(err418Member.status, 502);
    assert.equal(err418Member.code, 'remote_error');
    assert.equal(err418Member.error, 'Remote story API returned an error.');

    const err418Try = mapRemoteUpstreamError({
        status: 418,
        rawBody: '{"error":"teapot"}',
        apiKey: secret,
        providerLabel: 'api.openai.com',
        isAdmin: false,
        isTry: true,
    });
    assert.equal(err418Try.status, 502);
    assert.equal(err418Try.code, 'remote_error');
    assert.equal(err418Try.error, 'Story model unavailable.');

    // Additional mapRemoteUpstreamError branches (402, 404, private_host_not_allowed, unreachable)
    assert.equal(mapRemoteUpstreamError({ status: 402, isAdmin: true }).code, 'remote_credits');
    assert.equal(mapRemoteUpstreamError({ status: 402, isAdmin: false }).error, 'Story API is temporarily unavailable on the host.');
    assert.equal(mapRemoteUpstreamError({ status: 402, isTry: true }).error, 'Story model unavailable.');
    assert.equal(mapRemoteUpstreamError({ status: 404, model: 'missing-m', isAdmin: true }).code, 'remote_model_not_found');
    assert.equal(mapRemoteUpstreamError({ status: 404, isAdmin: false }).error, 'Configured story model is unavailable on the host.');
    assert.equal(mapRemoteUpstreamError({ status: 404, isTry: true }).error, 'Story model unavailable.');
    const privErr = mapRemoteUpstreamError({
        err: Object.assign(new Error('private host blocked'), { code: 'private_host_not_allowed', suggestedHostPort: 'lan.test:8000' }),
        isAdmin: true,
    });
    assert.equal(privErr.status, 502);
    assert.equal(privErr.code, 'private_host_not_allowed');
    assert.equal(privErr.suggestedHostPort, 'lan.test:8000');
    assert.equal(
        mapRemoteUpstreamError({ err: Object.assign(new Error('blocked'), { code: 'remote_blocked' }), isAdmin: false }).error,
        'Remote API endpoint is blocked by host policy.',
    );
    assert.equal(
        mapRemoteUpstreamError({ err: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }), isAdmin: true }).code,
        'remote_unreachable',
    );
    assert.equal(
        mapRemoteUpstreamError({ err: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }), isAdmin: false }).error,
        'Remote story API is currently unreachable.',
    );

    // 2. listModels error mapping (5xx / 401), overflow, invalid JSON, abort, and evictUser mid-listModels
    let listMode = '500';
    let releasePendingList = null;
    const makeEngine = () => createRemoteEngine({
        enabled: true,
        provider: 'openai',
        protocol: 'openai-chat',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: secret,
        model: 'gpt-4.1',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                if (opts.signal?.aborted) {
                    const ae = new Error('Request aborted');
                    ae.name = 'AbortError';
                    ae.code = 'ABORT_ERR';
                    throw ae;
                }
                if (listMode === '500') {
                    return {
                        status: 500,
                        headers: {},
                        res: makeMockStream([JSON.stringify({ error: { message: `Server fault ${secret}` } })]),
                    };
                }
                if (listMode === '503') {
                    return {
                        status: 503,
                        headers: {},
                        res: makeMockStream(['']),
                    };
                }
                if (listMode === '401') {
                    return {
                        status: 401,
                        headers: {},
                        res: makeMockStream([JSON.stringify({ error: { message: `Bad key ${secret}` } })]),
                    };
                }
                if (listMode === 'oversize') {
                    const bigChunk = 'x'.repeat(256 * 1024);
                    return {
                        status: 200,
                        headers: {},
                        res: makeMockStream(Array.from({ length: 10 }, () => bigChunk)),
                    };
                }
                if (listMode === 'bad-json') {
                    return {
                        status: 200,
                        headers: {},
                        res: makeMockStream(['{not-valid-json']),
                    };
                }
                if (listMode === 'private-err') {
                    const err = new Error('Private host not allowed');
                    err.code = 'private_host_not_allowed';
                    err.suggestedHostPort = 'lan.test:8000';
                    throw err;
                }
                if (listMode === 'hang-abortable') {
                    return new Promise((resolve, reject) => {
                        const onAbort = () => {
                            const ae = new Error('Request aborted');
                            ae.name = 'AbortError';
                            ae.code = 'ABORT_ERR';
                            reject(ae);
                        };
                        opts.signal?.addEventListener('abort', onAbort, { once: true });
                        releasePendingList = () => {
                            opts.signal?.removeEventListener('abort', onAbort);
                            resolve({
                                status: 200,
                                headers: {},
                                res: makeMockStream([JSON.stringify({ data: [{ id: 'gpt-4.1', context_length: 128000 }] })]),
                            });
                        };
                    });
                }
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([JSON.stringify({ data: [{ id: 'gpt-4.1', context_length: 128000 }] })]),
                };
            },
            destroy() {},
        }),
    });

    const engine = makeEngine();
    try {
        // 500 -> 502 remote_error (secret redacted)
        listMode = '500';
        const r500 = await engine.listModels();
        assert.equal(r500.ok, false);
        assert.equal(r500.status, 502);
        assert.equal(r500.code, 'remote_error');
        assert.ok(r500.error.includes('[redacted]'));
        assert.ok(!r500.error.includes(secret));

        // Negative-cache cooldown without refresh returns 429 remote_busy
        const rCooldown = await engine.listModels();
        assert.equal(rCooldown.ok, false);
        assert.equal(rCooldown.status, 429);
        assert.equal(rCooldown.code, 'remote_busy');

        // 503 with refresh -> 502 remote_error
        listMode = '503';
        const r503 = await engine.listModels({ refresh: true });
        assert.equal(r503.ok, false);
        assert.equal(r503.status, 502);
        assert.equal(r503.code, 'remote_error');
        assert.match(r503.error, /503/);

        // 401 -> 502 remote_auth (never returns raw 401)
        listMode = '401';
        const r401 = await engine.listModels({ refresh: true });
        assert.equal(r401.ok, false);
        assert.equal(r401.status, 502);
        assert.equal(r401.code, 'remote_auth');
        assert.ok(!r401.error.includes(secret));

        // Oversized /models (> 2 MiB) -> 502 remote_error
        listMode = 'oversize';
        const rBig = await engine.listModels({ refresh: true });
        assert.equal(rBig.ok, false);
        assert.equal(rBig.status, 502);
        assert.equal(rBig.code, 'remote_error');
        assert.match(rBig.error, /size limit/i);

        // Invalid JSON -> 502 remote_error
        listMode = 'bad-json';
        const rBadJson = await engine.listModels({ refresh: true });
        assert.equal(rBadJson.ok, false);
        assert.equal(rBadJson.status, 502);
        assert.equal(rBadJson.code, 'remote_error');
        assert.match(rBadJson.error, /invalid JSON/i);

        // Transport error with suggestedHostPort preserved
        listMode = 'private-err';
        const rPriv = await engine.listModels({ refresh: true });
        assert.equal(rPriv.ok, false);
        assert.equal(rPriv.status, 502);
        assert.equal(rPriv.code, 'private_host_not_allowed');
        assert.equal(rPriv.suggestedHostPort, 'lan.test:8000');

        // Pre-aborted AbortSignal -> 499 aborted
        const preCtl = new AbortController();
        preCtl.abort();
        const rPreAbort = await engine.listModels({ refresh: true, signal: preCtl.signal });
        assert.equal(rPreAbort.ok, false);
        assert.equal(rPreAbort.status, 499);
        assert.equal(rPreAbort.code, 'aborted');

        // Mid-flight AbortSignal -> 499 aborted
        listMode = 'hang-abortable';
        const midCtl = new AbortController();
        const pMidAbort = engine.listModels({ refresh: true, signal: midCtl.signal });
        await new Promise(r => setTimeout(r, 15));
        midCtl.abort();
        const rMidAbort = await pMidAbort;
        assert.equal(rMidAbort.ok, false);
        assert.equal(rMidAbort.status, 499);
        assert.equal(rMidAbort.code, 'aborted');

        // evictUser mid-listModels: evicting a normal user does NOT abort __models__
        listMode = 'hang-abortable';
        const pEvictOther = engine.listModels({ refresh: true });
        await new Promise(r => setTimeout(r, 15));
        assert.equal(engine.evictUser('alice'), 0, 'evicting a normal user must not abort in-flight listModels');
        releasePendingList();
        const rAfterOtherEvict = await pEvictOther;
        assert.equal(rAfterOtherEvict.ok, true);
        assert.equal(rAfterOtherEvict.cached, false);
        assert.equal(rAfterOtherEvict.models.length, 1);

        // Cache hit & refresh cooldown hit after successful listModels
        const rCached = await engine.listModels();
        assert.equal(rCached.ok, true);
        assert.equal(rCached.cached, true);
        const rRefreshCooldown = await engine.listModels({ refresh: true });
        assert.equal(rRefreshCooldown.ok, true);
        assert.equal(rRefreshCooldown.cached, true);
    } finally {
        await engine.close();
    }

    // evictUser('__models__') mid-listModels aborts the active model discovery controller cleanly
    const engine2 = makeEngine();
    try {
        listMode = 'hang-abortable';
        const pEvictModels = engine2.listModels({ refresh: true });
        await new Promise(r => setTimeout(r, 15));
        assert.equal(engine2.evictUser('__models__'), 1, 'evictUser("__models__") aborts active listModels controller');
        const rEvicted = await pEvictModels;
        assert.equal(rEvicted.ok, false);
        assert.equal(rEvicted.status, 499);
        assert.equal(rEvicted.code, 'aborted');
    } finally {
        await engine2.close();
    }
});

test('remote-api: Anthropic Breakpoint #2 uses cumulative prefix length >= 2048 even on short trailing stable turn', async () => {
    const sentPayloads = [];
    const engine = createRemoteEngine({
        enabled: true,
        provider: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-bp2-test',
        model: 'claude-sonnet-4-6',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                sentPayloads.push(JSON.parse(opts.body.toString('utf8')));
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([JSON.stringify({ content: [{ type: 'text', text: 'Reply.' }] })]),
                };
            },
            destroy() {},
        }),
    });

    try {
        // 1. Short 10-char last stable message keeps Breakpoint #2 when cumulative prefix >= 2048
        const r1 = await engine.complete({
            body: {
                system: 'S'.repeat(1200),
                systemStable: true,
                messages: [
                    { role: 'user', content: 'A'.repeat(500) },
                    { role: 'assistant', content: 'B'.repeat(500) },
                    { role: 'user', content: '> You nod.' },
                    { role: 'assistant', content: 'She nods back.' },
                    { role: 'user', content: 'Next move.' },
                ],
                stablePrefixMsgCount: 3,
                stream: false,
            },
            ctx: { user: 'alice', role: 'admin' },
        });
        assert.equal(r1.ok, true);
        const bp2Short = sentPayloads[0].messages[2];
        assert.ok(Array.isArray(bp2Short.content), 'short stable turn must receive cache_control when cumulative prefix >= 2048');
        assert.equal(bp2Short.content[0].text, '> You nod.');
        assert.deepEqual(bp2Short.content[0].cache_control, { type: 'ephemeral' });

        // 2. Cumulative prefix < 2048 omits Breakpoint #2 even if the single message is >= 256 chars
        const r2 = await engine.complete({
            body: {
                system: 'S'.repeat(400),
                systemStable: true,
                messages: [
                    { role: 'user', content: 'M'.repeat(400) },
                    { role: 'assistant', content: 'Prev.' },
                    { role: 'user', content: 'Next.' },
                ],
                stablePrefixMsgCount: 1,
                stream: false,
            },
            ctx: { user: 'alice', role: 'admin' },
        });
        assert.equal(r2.ok, true);
        assert.equal(typeof sentPayloads[1].messages[0].content, 'string', 'cumulative prefix < 2048 must not attach Breakpoint #2');
    } finally {
        await engine.close();
    }
});

test('Thinking plumbing (Option A): provider-safe skip-thinking flags, 400 mandatory-reasoning fallback cache, and remote helper headroom', async () => {
    // 1. OpenRouter sends reasoning: { enabled: false }, falls back cleanly on mandatory-reasoning 400, and caches
    const orCalls = [];
    const orEngine = createRemoteEngine({
        enabled: true,
        provider: 'openrouter',
        protocol: 'openai-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test-1234',
        model: 'deepseek/deepseek-r1',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                const bodyObj = JSON.parse(opts.body.toString('utf8'));
                orCalls.push(bodyObj);
                if (bodyObj.reasoning?.enabled === false) {
                    return {
                        status: 400,
                        headers: {},
                        res: makeMockStream(['{"error":{"message":"Reasoning is mandatory for this model and cannot be disabled."}}']),
                    };
                }
                if (bodyObj.stream) {
                    return {
                        status: 200,
                        headers: {},
                        res: makeMockStream([
                            'data: {"choices":[{"delta":{"reasoning":"internal"}}]}\n\n',
                            'data: {"choices":[{"delta":{"content":"Storm clouds gather."}}]}\n\n',
                            'data: [DONE]\n\n',
                        ]),
                    };
                }
                return {
                    status: 200,
                    headers: {},
                    res: makeMockStream([JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] })]),
                };
            },
            destroy() {},
        }),
    });

    try {
        // Streaming call tries reasoning.enabled:false, gets 400, retries without it, and caches
        const s1 = await orEngine.complete({
            body: { messages: [{ role: 'user', content: 'Go.' }], stream: true, max_tokens: 550, skip_thinking: true },
            ctx: { user: 'alice', role: 'admin' },
        });
        assert.equal(s1.ok, true);
        const s1Text = await readWebStreamText(s1.body);
        assert.ok(s1Text.includes('Storm clouds gather.'));
        assert.equal(orCalls.length, 2);
        assert.deepEqual(orCalls[0].reasoning, { enabled: false });
        assert.equal(orCalls[1].reasoning, undefined);

        // Second call uses cache and omits reasoning on attempt 1
        const s2 = await orEngine.complete({
            body: { messages: [{ role: 'user', content: 'Next.' }], stream: true, max_tokens: 550, skip_thinking: true },
            ctx: { user: 'alice', role: 'admin' },
        });
        assert.equal(s2.ok, true);
        await readWebStreamText(s2.body);
        assert.equal(orCalls.length, 3);
        assert.equal(orCalls[2].reasoning, undefined);

        // Optional-reasoning model (different id) still receives reasoning: { enabled: false }
        const hOpt = await orEngine.complete({
            body: { model: 'qwen/qwen3-235b', messages: [{ role: 'user', content: 'Hi' }], stream: false, skip_thinking: true },
            ctx: { user: 'alice', role: 'admin' },
            priority: 'bg',
        });
        assert.equal(hOpt.ok, true);
        assert.deepEqual(orCalls[3].reasoning, { enabled: false });

        // runHelperCompletion on always-reasoning model adds bounded thinking headroom and passes skip_thinking: true
        const helperOut = await runHelperCompletion({
            engine: orEngine,
            systemPrompt: 'Return JSON.',
            prompt: 'Extract.',
            responseLength: 220,
            modelName: 'deepseek/deepseek-r1',
            ctx: { user: 'alice', role: 'admin' },
        });
        assert.equal(helperOut.ok, true);
        assert.equal(orCalls.at(-1).max_tokens, 1244, 'always-reasoning remote helper must receive +1024 headroom');
    } finally {
        await orEngine.close();
    }

    // 2. OpenAI sends reasoning_effort: 'none' for gpt-5, 'low' for o3, and omits for gpt-4.1
    const oaiCalls = [];
    const oaiEngine = createRemoteEngine({
        enabled: true,
        provider: 'openai',
        protocol: 'openai-chat',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-oai-test',
        model: 'gpt-5',
        helperModel: 'gpt-4.1-mini',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                oaiCalls.push(JSON.parse(opts.body.toString('utf8')));
                return { status: 200, headers: {}, res: makeMockStream([JSON.stringify({ choices: [{ message: { content: 'ok' } }] })]) };
            },
            destroy() {},
        }),
    });
    try {
        await oaiEngine.complete({ body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }], stream: false, skip_thinking: true }, ctx: { user: 'a', role: 'admin' } });
        assert.equal(oaiCalls.at(-1).reasoning_effort, 'none');
        await oaiEngine.complete({ body: { model: 'o3', messages: [{ role: 'user', content: 'Hi' }], stream: false, skip_thinking: true }, ctx: { user: 'a', role: 'admin' } });
        assert.equal(oaiCalls.at(-1).reasoning_effort, 'low');
        await oaiEngine.complete({ body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Hi' }], stream: false, skip_thinking: false }, ctx: { user: 'a', role: 'admin' } });
        assert.equal(oaiCalls.at(-1).reasoning_effort, undefined);
        const fastHelper = await runHelperCompletion({ engine: oaiEngine, prompt: 'Hi', responseLength: 220, ctx: { user: 'a', role: 'admin' } });
        assert.equal(fastHelper.ok, true);
        assert.equal(oaiCalls.at(-1).reasoning_effort, undefined);
        assert.equal(oaiCalls.at(-1).max_tokens, 220, 'non-reasoning helper keeps exact responseLength');
    } finally {
        await oaiEngine.close();
    }

    // 3. Google Gemini OpenAI-compat sends 'none' for 2.5-flash and 'low' for 2.5-pro / 3.x
    const gemCalls = [];
    const gemEngine = createRemoteEngine({
        enabled: true,
        provider: 'gemini',
        protocol: 'openai-chat',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIza-test',
        model: 'gemini-2.5-flash',
    }, {
        transportFactory: () => ({
            async openRequest(opts) {
                gemCalls.push(JSON.parse(opts.body.toString('utf8')));
                return { status: 200, headers: {}, res: makeMockStream([JSON.stringify({ choices: [{ message: { content: 'ok' } }] })]) };
            },
            destroy() {},
        }),
    });
    try {
        await gemEngine.complete({ body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'Hi' }], stream: false, skip_thinking: true }, ctx: { user: 'a', role: 'admin' } });
        assert.equal(gemCalls.at(-1).reasoning_effort, 'none');
        await gemEngine.complete({ body: { model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'Hi' }], stream: false, skip_thinking: true }, ctx: { user: 'a', role: 'admin' } });
        assert.equal(gemCalls.at(-1).reasoning_effort, 'low');
    } finally {
        await gemEngine.close();
    }
});
