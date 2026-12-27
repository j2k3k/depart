/**
 * Unit & security tests for Remote LLM API SSRF boundary, Node >=20 DNS pinning,
 * OpenAI Chat Completions + Anthropic Messages adapters, SSE normalization,
 * and `turnsToChatMessages` chat conversion. Zero external network calls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
    classifyIpAddress,
    normalizePrivateHosts,
    parsePrivateHostEntry,
    parseRemoteApiBaseUrl,
    resolveAndValidateEndpoint,
} from '../server/security/remote-url.mjs';
import { createRemoteEngine, mapRemoteUpstreamError } from '../server/relay/remote-api.mjs';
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
    const longSys = 'S'.repeat(400);
    const longStableMsg = 'M'.repeat(400);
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
    const longGreeting = 'The lantern swings gently over the cobblestone pier. '.repeat(8);
    const antRes = await antEngine.complete({
        body: {
            system: 'You are a narrator. '.repeat(20),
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
