/**
 * Cross-Platform (Windows, Linux, macOS), Modular Config, Pure-Node Backup CLI,
 * and GitHub Publishing Hygiene Test Suite for Depart.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    availableMemoryGB,
    buildPythonSubprocessEnv,
    defaultPainterPythonPath,
    expandHome,
    findKoboldBinary,
    findTailscaleBinary,
    isLoopbackHost,
    isPathContained,
    linkOrCopyFileSync,
    minimalChildEnv,
    parseLinuxMeminfoGB,
    parseVmStatGB,
    pidFilePath,
    readPidFile,
    recommendedCpuThreads,
    resolveUserPath,
    toPosixUrlPath,
    venvPythonPath,
} from '../server/platform.mjs';
import { buildStarterConfig, resolveConfig } from '../server/config.mjs';
import { hasAnyImageModel } from '../server/relay/image_models.mjs';
import { createDepartServer } from '../server/app.mjs';
import { createEncryptedBackup, restoreEncryptedBackup, verifyEncryptedBackup } from '../server/backup.mjs';
import { downloadKoboldCpp, downloadRecommendedModel, downloadToModelsDir } from '../server/cli/download-ai.mjs';
import { previewLocalTtsVoice } from '../server/setup-probe.mjs';
import { isAllowedLoopbackBrowserUrl } from '../server/cli/runtime.mjs';
import { startTestServer } from './lib/fixtures.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TESTS_DIR, '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'depart.mjs');

test('platform: cross-OS path expansion, confinement, URL slash normalization, and venv paths (win32, linux, darwin)', () => {
    // Home expansion across OSes
    assert.equal(expandHome('~/models', '/home/alex', 'linux'), '/home/alex/models');
    assert.equal(expandHome('~\\models', 'C:\\Users\\alex', 'win32'), 'C:\\Users\\alex\\models');
    assert.equal(resolveUserPath('./data', { baseDir: '/opt/depart', platform: 'linux' }), '/opt/depart/data');
    assert.equal(resolveUserPath('./data', { baseDir: 'C:\\Depart', platform: 'win32' }), 'C:\\Depart\\data');

    // URL normalization always emits forward slashes
    assert.equal(toPosixUrlPath('user\\images\\Narrator\\pic.jpg'), 'user/images/Narrator/pic.jpg');

    // Case-insensitive Windows drive/folder containment + traversal rejection
    assert.equal(isPathContained('C:\\Depart\\Data', 'c:\\depart\\data\\chats\\story.jsonl', { platform: 'win32' }), true);
    assert.equal(isPathContained('C:\\Depart\\Data', 'C:\\Depart\\Data', { platform: 'win32', allowEqual: false }), false);
    assert.equal(isPathContained('C:\\Depart\\Data', 'C:\\Depart\\Data', { platform: 'win32', allowEqual: true }), true);
    assert.equal(isPathContained('C:\\Depart\\Data', 'C:\\Depart\\Data\\..\\secret.json', { platform: 'win32' }), false);
    assert.equal(isPathContained('C:\\Depart\\Data', 'D:\\Other\\file.txt', { platform: 'win32' }), false);
    assert.equal(isPathContained('/srv/depart/data', '/srv/depart/data/chats/a.jsonl', { platform: 'linux' }), true);
    assert.equal(isPathContained('/srv/depart/data', '/srv/depart/data/../etc/passwd', { platform: 'linux' }), false);

    // Virtualenv & painter python paths across all 3 OSes
    assert.equal(venvPythonPath('C:\\Depart\\tts\\venv', { platform: 'win32' }), 'C:\\Depart\\tts\\venv\\Scripts\\python.exe');
    assert.equal(venvPythonPath('/opt/depart/tts/venv', { platform: 'linux' }), '/opt/depart/tts/venv/bin/python');
    assert.equal(venvPythonPath('/Users/alex/depart/tts/venv', { platform: 'darwin' }), '/Users/alex/depart/tts/venv/bin/python');
    assert.equal(
        defaultPainterPythonPath({ platform: 'win32', homeDir: 'C:\\Users\\alex', env: { LOCALAPPDATA: 'C:\\Users\\alex\\AppData\\Local' } }),
        'C:\\Users\\alex\\AppData\\Local\\uv\\tools\\mflux\\Scripts\\python.exe',
    );
    assert.equal(
        defaultPainterPythonPath({ platform: 'linux', homeDir: '/home/alex', env: {} }),
        '/home/alex/.local/share/uv/tools/mflux/bin/python',
    );
    assert.equal(
        defaultPainterPythonPath({ platform: 'linux', homeDir: '/home/alex', env: { XDG_DATA_HOME: '/mnt/data/share' } }),
        '/mnt/data/share/uv/tools/mflux/bin/python',
    );
    assert.equal(
        defaultPainterPythonPath({ platform: 'darwin', homeDir: '/Users/alex', env: { UV_TOOL_DIR: '~/custom-uv-tools' } }),
        '/Users/alex/custom-uv-tools/mflux/bin/python',
    );
    assert.equal(
        defaultPainterPythonPath({ platform: 'win32', homeDir: 'C:\\Users\\alex', env: { UV_TOOL_DIR: 'D:\\uv-tools' } }),
        'D:\\uv-tools\\mflux\\Scripts\\python.exe',
    );
});

test('platform: subprocess env builders (win32, linux, darwin), memory probing, and binary discovery', async () => {
    // minimalChildEnv: empty on POSIX, retains Windows DLL bootstrap vars only on win32
    assert.deepEqual(minimalChildEnv({ platform: 'linux', env: { SECRET_KEY: 'no', PATH: '/usr/bin' } }), {});
    const winMin = minimalChildEnv({
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows', COMSPEC: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\Windows\\System32', SECRET_KEY: 'never-leak' },
    });
    assert.equal(winMin.SystemRoot, 'C:\\Windows');
    assert.equal(winMin.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(winMin.SECRET_KEY, undefined);

    // buildPythonSubprocessEnv: offline-locked & OS-appropriate across all 3 OSes
    const winPyEnv = buildPythonSubprocessEnv({
        root: 'C:\\Depart\\tts',
        scratchDir: 'C:\\Temp\\paint1',
        platform: 'win32',
        env: {
            SystemRoot: 'C:\\Windows',
            PATH: 'C:\\Python312',
            CUDA_VISIBLE_DEVICES: '0',
            HF_HOME: 'D:\\hf-home',
            HF_HUB_CACHE: 'D:\\hf-hub',
            XDG_CACHE_HOME: 'D:\\cache',
            SECRET: 'no',
        },
    });
    assert.equal(winPyEnv.HF_HUB_OFFLINE, '1');
    assert.equal(winPyEnv.TEMP, 'C:\\Temp\\paint1');
    assert.equal(winPyEnv.TMP, 'C:\\Temp\\paint1');
    assert.equal(winPyEnv.SystemRoot, 'C:\\Windows');
    assert.equal(winPyEnv.CUDA_VISIBLE_DEVICES, '0');
    assert.equal(winPyEnv.HF_HOME, 'D:\\hf-home');
    assert.equal(winPyEnv.HF_HUB_CACHE, 'D:\\hf-hub');
    assert.equal(winPyEnv.XDG_CACHE_HOME, 'D:\\cache');
    assert.equal(winPyEnv.SECRET, undefined);

    const linPyEnv = buildPythonSubprocessEnv({
        root: '/srv/depart/tts',
        platform: 'linux',
        minimal: true,
        env: { PATH: '/usr/local/cuda/bin:/usr/bin', HOME: '/home/alex', HF_HOME: '/mnt/hf', XDG_CACHE_HOME: '/mnt/cache' },
    });
    assert.equal(linPyEnv.PATH, '/usr/local/cuda/bin:/usr/bin');
    assert.equal(linPyEnv.HOME, '/srv/depart/tts');
    assert.equal(linPyEnv.HF_HUB_OFFLINE, '1');
    assert.equal(linPyEnv.HF_HOME, undefined, 'minimal TTS env isolates user HF_HOME');
    assert.equal(linPyEnv.XDG_CACHE_HOME, undefined, 'minimal TTS env isolates user XDG_CACHE_HOME');
    assert.ok(!linPyEnv.PATH.includes('/opt/homebrew'));

    const macPainterEnv = buildPythonSubprocessEnv({
        scratchDir: '/tmp/paint2',
        platform: 'darwin',
        env: { PATH: '/usr/bin', HOME: '/Users/alex', HF_HOME: '/Volumes/Models/hf', XDG_CACHE_HOME: '/Volumes/Models/cache' },
    });
    assert.equal(macPainterEnv.HF_HOME, '/Volumes/Models/hf');
    assert.equal(macPainterEnv.XDG_CACHE_HOME, '/Volumes/Models/cache');

    // Cross-OS memory parsing & availableMemoryGB()
    const sampleVmStat = [
        'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
        'Pages free:                               131072.',
        'Pages inactive:                           262144.',
        'Pages speculative:                         65536.',
        'Pages purgeable:                           65536.',
    ].join('\n');
    assert.equal(parseVmStatGB(sampleVmStat), 8);
    assert.equal(parseLinuxMeminfoGB('MemTotal: 32000000 kB\nMemFree: 2000000 kB\nMemAvailable: 12582912 kB\n'), 12);
    assert.equal(parseLinuxMeminfoGB('MemFree: 1048576 kB\nBuffers: 1048576 kB\nCached: 2097152 kB\n'), 4);

    const macGB = await availableMemoryGB({
        platform: 'darwin',
        execFileImpl: (_cmd, cb) => cb(null, sampleVmStat),
        freememImpl: () => 1024,
    });
    assert.equal(macGB, 8);

    const linuxGB = await availableMemoryGB({
        platform: 'linux',
        readFileImpl: async () => 'MemAvailable: 10485760 kB\n',
        freememImpl: () => 1024,
    });
    assert.equal(linuxGB, 10);

    const winGB = await availableMemoryGB({
        platform: 'win32',
        freememImpl: () => 16 * 1073741824,
    });
    assert.equal(winGB, 16);

    // Binary discovery across Windows, Linux, macOS
    const fakeFiles = new Set([
        'C:\\Models\\koboldcpp_cu12.exe',
        'C:\\Program Files\\Tailscale\\tailscale.exe',
        'C:\\Python312\\python.exe',
        '/opt/models/koboldcpp-linux-x64',
        '/usr/bin/tailscale',
        '/home/alex/models/koboldcpp-mac-x64',
    ]);
    const exists = (p) => fakeFiles.has(p);

    assert.equal(
        findKoboldBinary({ modelsDir: 'C:\\Models', platform: 'win32', arch: 'x64', env: {}, existsSync: exists }),
        'C:\\Models\\koboldcpp_cu12.exe',
    );
    assert.equal(
        findKoboldBinary({ modelsDir: '/opt/models', platform: 'linux', arch: 'x64', env: {}, existsSync: exists }),
        '/opt/models/koboldcpp-linux-x64',
    );
    assert.equal(
        findKoboldBinary({ modelsDir: '/home/alex/models', platform: 'darwin', arch: 'x64', env: {}, existsSync: exists }),
        '/home/alex/models/koboldcpp-mac-x64',
    );
    assert.equal(
        findTailscaleBinary({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, existsSync: exists }),
        'C:\\Program Files\\Tailscale\\tailscale.exe',
    );
    assert.equal(
        findTailscaleBinary({ platform: 'linux', env: {}, existsSync: exists }),
        '/usr/bin/tailscale',
    );
    assert.equal(
        findTailscaleBinary({
            platform: 'linux',
            homeDir: '/home/alex',
            env: { DEPART_TAILSCALE_BIN: '~/bin/tailscale' },
            existsSync: (p) => p === '/home/alex/bin/tailscale',
        }),
        '/home/alex/bin/tailscale',
    );

    // Thread recommendation & loopback check
    assert.equal(recommendedCpuThreads(2), 2);
    assert.equal(recommendedCpuThreads(8), 4);
    assert.equal(recommendedCpuThreads(32), 8);
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(isLoopbackHost('192.168.1.50'), false);
});

test('config: resolution precedence, loopback clamping, OS defaults, and live server wiring', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-cfg-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cfgPath = path.join(tmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        host: '0.0.0.0', // must be clamped to loopback!
        port: 8111,
        dataRoot: './custom-data',
        modelsDir: './custom-models',
        defaults: { playerName: 'Warden' },
        kcpp: {
            host: '192.168.1.20', // must be clamped to loopback!
            port: 5111,
            contextSize: 16384,
            gpuLayers: 32,
            threads: 6,
            useMlock: false,
        },
        gate: {
            enabled: true,
            port: 8112,
            hosts: ['host.example.ts.net'],
        },
    }));

    // 1. Config file + loopback enforcement
    const fromFile = resolveConfig({
        projectRoot: tmp,
        configPath: cfgPath,
        env: {},
        cpuCount: 8,
    });
    assert.equal(fromFile.host, '127.0.0.1', 'non-loopback host must clamp to 127.0.0.1');
    assert.equal(fromFile.kcpp.host, '127.0.0.1', 'non-loopback kcpp.host must clamp to 127.0.0.1');
    assert.equal(fromFile.port, 8111);
    assert.equal(fromFile.kcpp.port, 5111);
    assert.equal(fromFile.kcpp.contextSize, 16384);
    assert.equal(fromFile.kcpp.gpuLayers, 32);
    assert.equal(fromFile.kcpp.threads, 6);
    assert.equal(fromFile.kcpp.useMlock, false);
    assert.equal(fromFile.defaults.playerName, 'Warden');
    assert.deepEqual(fromFile.gate.hosts, ['host.example.ts.net']);

    // 1a. Unknown config keys produce clear configWarnings instead of silent typos
    const warnCfgPath = path.join(tmp, 'config.warn.json');
    fs.writeFileSync(warnCfgPath, JSON.stringify({ port: 8111, typoKey: true, kcpp: { bogusField: 1 } }));
    const warnCfg = resolveConfig({ projectRoot: tmp, configPath: warnCfgPath, env: {} });
    assert.ok(warnCfg.configWarnings.some(w => w.includes('typoKey')), 'unknown top-level config key must emit warning');
    assert.ok(warnCfg.configWarnings.some(w => w.includes('kcpp.bogusField')), 'unknown nested config key must emit warning');

    // 1b. Simulated Windows config resolution (win32 paths + defaults)
    const winCfg = resolveConfig({
        projectRoot: 'C:\\Depart',
        configPath: 'C:\\Depart\\config.local.json',
        platform: 'win32',
        homeDir: 'C:\\Users\\alex',
        env: {},
        cpuCount: 8,
        existsSync: (p) => p === 'C:\\Depart\\config.local.json',
        readFileSync: () => JSON.stringify({ port: 8111, dataRoot: './data', modelsDir: '~\\Models' }),
    });
    assert.equal(winCfg.port, 8111);
    assert.equal(winCfg.dataRoot, 'C:\\Depart\\data');
    assert.equal(winCfg.modelsDir, 'C:\\Users\\alex\\Models');
    assert.equal(winCfg.kcpp.useMlock, false);
    assert.equal(winCfg.tts.backend, 'none', 'non-macOS auto TTS without endpoint resolves to none instead of Apple-Silicon mlx');
    assert.equal(winCfg.tts.endpoint, '');
    assert.equal(winCfg.tts.apiKey, '');
    assert.equal(winCfg.tts.python, 'C:\\Depart\\tts\\venv\\Scripts\\python.exe');
    assert.equal(winCfg.painter.provider, 'none', 'non-macOS auto Painter without endpoint resolves to none instead of Apple-Silicon mflux');
    assert.equal(winCfg.painter.endpoint, '');

    const macCfg = resolveConfig({
        projectRoot: '/opt/depart',
        platform: 'darwin',
        homeDir: '/Users/alex',
        env: {},
        ignoreConfigFile: true,
        existsSync: () => false,
    });
    assert.equal(macCfg.tts.backend, 'mlx');
    assert.equal(macCfg.painter.provider, 'mflux');

    const winHttpCfg = resolveConfig({
        projectRoot: 'C:\\Depart',
        platform: 'win32',
        homeDir: 'C:\\Users\\alex',
        env: { DEPART_TTS_ENDPOINT: 'http://127.0.0.1:8880', DEPART_PAINTER_ENDPOINT: 'http://127.0.0.1:5011' },
        ignoreConfigFile: true,
        existsSync: () => false,
    });
    assert.equal(winHttpCfg.tts.backend, 'openai-tts');
    assert.equal(winHttpCfg.painter.provider, 'sd-webui');
    assert.equal(winHttpCfg.painter.unloadLlm, false, 'KoboldCpp built-in SD on same :5011 port must not unload itself');

    const winForgeCfg = resolveConfig({
        projectRoot: 'C:\\Depart',
        platform: 'win32',
        homeDir: 'C:\\Users\\alex',
        env: { DEPART_PAINTER_ENDPOINT: 'http://127.0.0.1:7860' },
        ignoreConfigFile: true,
        existsSync: () => false,
    });
    assert.equal(winForgeCfg.painter.provider, 'sd-webui');
    assert.equal(winForgeCfg.painter.unloadLlm, true, 'separate Forge :7860 with KoboldCpp defaults to unloadLlm=true to protect GPU memory');

    const winOllamaForgeCfg = resolveConfig({
        projectRoot: 'C:\\Depart',
        platform: 'win32',
        homeDir: 'C:\\Users\\alex',
        env: { DEPART_LLM_BACKEND: 'openai-compat', DEPART_KCPP_PORT: '11434', DEPART_PAINTER_ENDPOINT: 'http://127.0.0.1:7860' },
        ignoreConfigFile: true,
        existsSync: () => false,
    });
    assert.equal(winOllamaForgeCfg.painter.unloadLlm, false, 'openai-compat LLM has no KoboldCpp admin unload');

    // 2. Precedence: overrides > DEPART_* > config file > defaults
    const fromEnv = resolveConfig({
        projectRoot: tmp,
        configPath: cfgPath,
        env: {
            DEPART_PORT: '8333',
            DEPART_KCPP_PORT: '5222',
            DEPART_PLAYER_NAME: 'Navigator',
        },
        overrides: { kcppPort: 5444 },
    });
    assert.equal(fromEnv.port, 8333, 'DEPART_* beats config file');
    assert.equal(fromEnv.kcppPort, 5444, 'explicit override beats env and file');
    assert.equal(fromEnv.defaults.playerName, 'Navigator');

    // 3. Fresh Linux/Windows defaults (default ./models, no data.noindex)
    const freshLinux = resolveConfig({
        projectRoot: '/opt/depart',
        platform: 'linux',
        homeDir: '/home/alex',
        env: {},
        cpuCount: 12,
        ignoreConfigFile: true,
        existsSync: () => false,
    });
    assert.equal(freshLinux.dataRoot, '/opt/depart/data');
    assert.equal(freshLinux.modelsDir, '/opt/depart/models');
    assert.equal(freshLinux.kcpp.useMlock, false);
    assert.equal(freshLinux.kcpp.threads, 6);
    assert.equal(freshLinux.tts.root, '/opt/depart/tts');
    assert.equal(freshLinux.tts.python, '/opt/depart/tts/venv/bin/python');

    // 4. End-to-end server wiring with custom modelsDir, imageModelsDir, and defaultPlayerName
    const customModels = path.join(tmp, 'my-models');
    const customImgStd = path.join(customModels, 'image_models', 'standard', 'custom-diffusion-4bit');
    fs.mkdirSync(customImgStd, { recursive: true });
    fs.writeFileSync(path.join(customModels, 'Custom-Story-8B-Q6_K.gguf'), Buffer.alloc(1024 * 1024 + 64, 0x41));
    fs.writeFileSync(path.join(customImgStd, 'model.json'), JSON.stringify({ name: 'Custom Diffusion', kind: 'z-image-turbo', steps: 6 }));

    const srv = await createDepartServer({
        port: 0,
        kcppPort: 59999,
        dataRoot: path.join(tmp, 'srv-data'),
        modelsDir: customModels,
        defaults: { playerName: 'Captain' },
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
    });
    const bound = await srv.listen();
    t.after(() => srv.close());
    const base = `http://127.0.0.1:${bound}`;

    const ping = await fetch(`${base}/api/ping`).then(r => r.json());
    assert.equal(ping.ok, true);
    assert.equal(ping.platform, process.platform);
    assert.equal(ping.defaultPlayerName, 'Captain');

    const settingsRes = await fetch(`${base}/api/settings/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
    }).then(r => r.json());
    assert.equal(settingsRes.default_player_name, 'Captain');

    const modelsRes = await fetch(`${base}/api/relay/models`).then(r => r.json());
    assert.ok(modelsRes.models.some(m => m.id === 'custom-story-8b-q6-k'), 'relay discovers models from custom modelsDir');

    const imgRes = await fetch(`${base}/api/relay/image-models`).then(r => r.json());
    assert.ok(imgRes.standard.some(m => m.id === 'custom-diffusion-4bit'), 'relay discovers image models from custom imageModelsDir');
    assert.equal(imgRes.dir, undefined, 'HTTP /image-models must not expose host filesystem root path');
    assert.ok(imgRes.standard.every(m => m.path === undefined), 'HTTP /image-models must not expose host filesystem model paths');
});

test('backup & CLI: cross-platform pure-Node AES-256-GCM backup/verify/restore and depart init/doctor', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-cli-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. depart init creates starter config and refuses overwrite without --force
    const initCfg = path.join(tmp, 'config.local.json');
    const init1 = spawnSync(process.execPath, [CLI_PATH, 'init', '--config', initCfg], { encoding: 'utf8' });
    assert.equal(init1.status, 0, init1.stderr);
    const parsedCfg = JSON.parse(fs.readFileSync(initCfg, 'utf8'));
    assert.equal(parsedCfg.port, 8000);
    assert.equal(parsedCfg.defaults.playerName, 'Traveler');
    assert.equal(parsedCfg.update?.autoCheck, false);
    for (const badPort of ['notanumber', '99999', '0']) {
        const bad = spawnSync(process.execPath, [CLI_PATH, 'status', '--port', badPort, '--config', initCfg], { encoding: 'utf8' });
        assert.notEqual(bad.status, 0);
        assert.match(bad.stderr, /Invalid --port/);
    }
    const initRefuse = spawnSync(process.execPath, [CLI_PATH, 'init', '--config', initCfg], { encoding: 'utf8' });
    assert.notEqual(initRefuse.status, 0, 'init must refuse overwrite without --force');

    // 2. depart doctor --json reports clean cross-platform telemetry
    const doc = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--config', initCfg, '--json'], { encoding: 'utf8' });
    assert.equal(doc.status, 0, doc.stderr);
    const docJson = JSON.parse(doc.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.runtime.platform, process.platform);
    assert.ok(docJson.runtime.availableMemoryGB > 0);

    // 3. Pure-Node AES-256-GCM backup -> verify -> tamper fail -> wrong passphrase fail -> restore
    const srcData = path.join(tmp, 'data');
    const bakDir = path.join(tmp, 'backups');
    const restoreDir = path.join(tmp, 'restored');
    const passGood = path.join(tmp, 'good.pass');
    const passBad = path.join(tmp, 'bad.pass');
    fs.mkdirSync(path.join(srcData, 'default-user', 'chats', 'Depart Narrator'), { recursive: true });
    fs.mkdirSync(path.join(srcData, 'default-user', 'user', 'images'), { recursive: true });

    const canary = 'DEPART_CROSS_OS_CANARY_42719';
    const binarySample = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x42, 0x99]);
    fs.writeFileSync(path.join(srcData, 'default-user', 'chats', 'Depart Narrator', 'Harbour.jsonl'), JSON.stringify({ mes: canary }) + '\n');
    fs.writeFileSync(path.join(srcData, 'default-user', 'user', 'images', 'sample.png'), binarySample);
    fs.writeFileSync(path.join(srcData, '.DS_Store'), 'ignore-me');
    fs.writeFileSync(path.join(srcData, 'scratch.tmp'), 'ignore-me-too');
    fs.writeFileSync(path.join(srcData, '.depart.pid.json'), '{"pid":99999}');
    fs.writeFileSync(passGood, 'correct-horse-battery-staple', { mode: 0o600 });
    fs.writeFileSync(passBad, 'wrong-passphrase-9999', { mode: 0o600 });

    const bRes = spawnSync(process.execPath, [CLI_PATH, 'backup', '--data', srcData, '--dest', bakDir, '--passphrase-file', passGood], { encoding: 'utf8' });
    assert.equal(bRes.status, 0, bRes.stderr || bRes.stdout);
    const archives = fs.readdirSync(bakDir).filter(f => f.endsWith('.departbak'));
    assert.equal(archives.length, 1);
    const archive = path.join(bakDir, archives[0]);

    // Zero plaintext leaks in archive
    const rawArchive = fs.readFileSync(archive);
    assert.equal(rawArchive.includes(Buffer.from(canary)), false);

    // Verify good + reject wrong passphrase
    const vGood = spawnSync(process.execPath, [CLI_PATH, 'verify', archive, '--passphrase-file', passGood], { encoding: 'utf8' });
    assert.equal(vGood.status, 0, vGood.stderr);
    const vBad = spawnSync(process.execPath, [CLI_PATH, 'verify', archive, '--passphrase-file', passBad], { encoding: 'utf8' });
    assert.notEqual(vBad.status, 0);

    // Restore refuses non-empty dir without --force, restores exact text + binary otherwise
    fs.mkdirSync(restoreDir, { recursive: true });
    fs.writeFileSync(path.join(restoreDir, 'keep.txt'), 'present');
    assert.throws(() => restoreEncryptedBackup({ archivePath: archive, destDir: restoreDir, passphrase: 'correct-horse-battery-staple' }), /non-empty/);
    fs.rmSync(restoreDir, { recursive: true, force: true });

    const rRes = spawnSync(process.execPath, [CLI_PATH, 'restore', archive, '--dest', restoreDir, '--passphrase-file', passGood], { encoding: 'utf8' });
    assert.equal(rRes.status, 0, rRes.stderr);
    assert.ok(fs.readFileSync(path.join(restoreDir, 'default-user', 'chats', 'Depart Narrator', 'Harbour.jsonl'), 'utf8').includes(canary));
    assert.deepEqual(fs.readFileSync(path.join(restoreDir, 'default-user', 'user', 'images', 'sample.png')), binarySample);
    assert.equal(fs.existsSync(path.join(restoreDir, '.DS_Store')), false);
    assert.equal(fs.existsSync(path.join(restoreDir, 'scratch.tmp')), false);
    assert.equal(fs.existsSync(path.join(restoreDir, '.depart.pid.json')), false, 'backup must exclude transient PID file');

    // Direct library call short passphrase guard
    assert.throws(() => createEncryptedBackup({ dataDir: srcData, destDir: bakDir, passphrase: 'short' }), /at least 8/);

    // 4. Streaming DPBK03 multi-chunk archive (>600 KiB incompressible blob + 0-byte file), header/mid-stream/truncation/trailing tamper rejection
    assert.equal(rawArchive.subarray(0, 7).toString('ascii'), 'DPBK03\n', 'backups must write streaming DPBK03 format');
    const bigSrc = path.join(tmp, 'big-data');
    fs.mkdirSync(path.join(bigSrc, 'media'), { recursive: true });
    const bigBlob = Buffer.alloc(620_000);
    for (let i = 0; i < bigBlob.length; i++) bigBlob[i] = (i * 131 + (i >> 5)) & 0xff;
    fs.writeFileSync(path.join(bigSrc, 'media', 'portrait.bin'), bigBlob);
    fs.writeFileSync(path.join(bigSrc, 'media', 'empty.txt'), '');
    const bigOut = path.join(tmp, 'multi-chunk.departbak');
    const bigCreated = createEncryptedBackup({ dataDir: bigSrc, outFile: bigOut, passphrase: 'streaming-chunk-pass-99', chunkSize: 64 * 1024 });
    assert.equal(bigCreated.fileCount, 2);
    assert.equal(bigCreated.totalBytes, bigBlob.length);
    const bigVerified = verifyEncryptedBackup({ archivePath: bigOut, passphrase: 'streaming-chunk-pass-99' });
    assert.equal(bigVerified.fileCount, 2);
    assert.equal(bigVerified.totalBytes, bigBlob.length);

    // Header (salt/IV), mid-stream, truncation, and trailing-byte tampering must all fail authentication
    const bigRaw = fs.readFileSync(bigOut);
    for (const [label, mutated] of [
        ['header-iv', (() => { const b = Buffer.from(bigRaw); b[28] ^= 0x01; return b; })()],
        ['mid-stream', (() => { const b = Buffer.from(bigRaw); b[Math.floor(b.length / 2)] ^= 0x80; return b; })()],
        ['truncated', bigRaw.subarray(0, bigRaw.length - 20)],
        ['trailing', Buffer.concat([bigRaw, Buffer.from([0x00])])],
    ]) {
        const badPath = path.join(tmp, `${label}.departbak`);
        fs.writeFileSync(badPath, mutated);
        assert.throws(() => verifyEncryptedBackup({ archivePath: badPath, passphrase: 'streaming-chunk-pass-99' }), /Wrong passphrase or corrupted/, `${label} must fail verify`);
    }

    // Failed restore into empty dir must leave zero partial files behind
    const badRestoreDir = path.join(tmp, 'bad-restored');
    assert.throws(() => restoreEncryptedBackup({ archivePath: path.join(tmp, 'truncated.departbak'), destDir: badRestoreDir, passphrase: 'streaming-chunk-pass-99' }), /Wrong passphrase or corrupted/);
    assert.equal(fs.existsSync(badRestoreDir), false, 'failed staged restore must not create destination files');

    const bigRestoreDir = path.join(tmp, 'big-restored');
    restoreEncryptedBackup({ archivePath: bigOut, destDir: bigRestoreDir, passphrase: 'streaming-chunk-pass-99' });
    assert.deepEqual(fs.readFileSync(path.join(bigRestoreDir, 'media', 'portrait.bin')), bigBlob);
    assert.equal(fs.readFileSync(path.join(bigRestoreDir, 'media', 'empty.txt')).length, 0);
});

test('openai-compat backend: works with local Ollama/LM Studio/llama-server without KoboldCpp admin endpoints', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-oai-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const seenCompletions = [];
    const erasedSlots = [];
    const mockLlm = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/slots') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify([{ id: 0, is_processing: false }]));
            return;
        }
        if (req.method === 'POST' && /^\/slots\/\d+\?action=erase$/.test(req.url || '')) {
            erasedSlots.push(req.url);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        if (req.method === 'GET' && req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                object: 'list',
                data: [
                    { id: 'llama3.1:8b', object: 'model', context_length: 16384 },
                    { id: 'mistral-small:22b', object: 'model', context_length: 32768 },
                ],
            }));
            return;
        }
        if (req.method === 'POST' && req.url === '/v1/completions') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            seenCompletions.push(payload);
            if (payload.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
                res.write(`data: ${JSON.stringify({ choices: [{ text: 'The harbor bell ' }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ text: 'tolls across the fog.' }] })}\n\n`);
                res.write('data: [DONE]\n\n');
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'cmpl-1',
                object: 'text_completion',
                model: payload.model || 'llama3.1:8b',
                choices: [{ text: 'The harbor bell tolls across the fog.', index: 0, finish_reason: 'stop' }],
            }));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"not found"}');
    });
    await new Promise(r => mockLlm.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockLlm.close(r)));
    const llmPort = mockLlm.address().port;

    const { srv, base } = await startTestServer(t, {
        prefix: 'depart-oai-srv-',
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        kcpp: {
            backend: 'openai-compat',
            host: '127.0.0.1',
            port: llmPort,
            model: 'llama3.1:8b',
        },
    });

    // Front door opens immediately without KoboldCpp admin mode or password files
    const health = await fetch(`${base}/api/relay/health`).then(r => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.backend, 'openai-compat');
    assert.equal(health.tryGuard, false);
    assert.equal(health.frontDoor.listening, true);

    // /models discovers live OpenAI-compatible server models & marks canSwitch=false
    const models = await fetch(`${base}/api/relay/models`).then(r => r.json());
    assert.equal(models.backend, 'openai-compat');
    assert.equal(models.canSwitch, false);
    assert.equal(models.current, 'llama3.1:8b');
    assert.equal(models.nCtx, 16384);
    assert.ok(models.models.some(m => m.id === 'llama3.1:8b' && m.active));
    assert.ok(models.models.some(m => m.id === 'mistral-small:22b'));

    // Switching refuses cleanly with 409 in openai-compat mode
    const swRes = await fetch(`${base}/api/relay/models/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mistral-small:22b' }),
    });
    assert.equal(swRes.status, 409);

    // Server-authoritative helper injects configured model automatically and omits KoboldCpp genkey
    const genRes = await fetch(`${base}/api/depart/helper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'The fog lifts.', responseLength: 32 }),
    });
    assert.equal(genRes.status, 200);
    const genJson = await genRes.json();
    assert.equal(genJson.text, 'The harbor bell tolls across the fog.');
    assert.equal(seenCompletions.at(-1).model, 'llama3.1:8b');
    assert.equal(seenCompletions.at(-1).genkey, undefined);

    // Streamed relay /start + /predict work end-to-end with api_type='openai-compat' & array dry_sequence_breakers
    const startRes = await fetch(`${base}/api/relay/start?id=oaiStream1&avatar=Depart%20Narrator.png&chat=OaiStory&type=normal&len=1&device=oai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Depart-Read': 'off' },
        body: JSON.stringify({
            prompt: 'Mist rolls in.',
            max_tokens: 32,
            stream: true,
            api_type: 'openai-compat',
            dry_sequence_breakers: ['\\n', ':', '"', '*'],
        }),
    });
    assert.equal(startRes.status, 200);
    const startText = await startRes.text();
    assert.ok(startText.includes('tolls across the fog.'));
    assert.ok(Array.isArray(seenCompletions.at(-1).dry_sequence_breakers), 'dry_sequence_breakers must remain string[] for openai-compat/llama-server');

    const ackRes = await fetch(`${base}/api/relay/ack?id=oaiStream1&received=${Buffer.byteLength(startText)}`, { method: 'POST' });
    assert.equal(ackRes.status, 200);

    const predRes = await fetch(`${base}/api/relay/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            key: 'oaiPred1',
            after: 'oaiStream1',
            avatar: 'Depart Narrator.png',
            chat: 'OaiStory',
            device: 'oai',
            len: 2,
            type: 'normal',
            data: { prompt: 'Next beat.', max_tokens: 32, stream: true, api_type: 'openai-compat' },
        }),
    });
    assert.equal(predRes.status, 202);
    await fetch(`${base}/api/relay/predict/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'oaiPred1', after: 'oaiStream1', device: 'oai' }),
    });

    // Engine gateway abort answers 200 cleanly without hitting 404 upstream
    const abortRes = await srv.getRelay().engine.abort();
    assert.equal(abortRes.status, 200);

    // RAM-only Try creation + turn + discard works cleanly in openai-compat mode and erases llama-server slots
    const tryCreate = await fetch(`${base}/api/relay/memory/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isolated: true, protocol: 5, avatar: 'Depart Narrator.png', file: 'OaiTry1' }),
    }).then(r => r.json());
    assert.equal(tryCreate.ok, true);
    const tryTurn = await fetch(`${base}/api/depart/helper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            prompt: 'Private Try prompt.',
            responseLength: 16,
            avatar: 'Depart Narrator.png',
            file: 'OaiTry1',
            tryId: tryCreate.id,
        }),
    });
    assert.equal(tryTurn.status, 200);
    const tryDel = await fetch(`${base}/api/relay/delete-fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Depart Narrator.png', file: 'OaiTry1', tryId: tryCreate.id, temporary: true }),
    }).then(r => r.json());
    assert.equal(tryDel.ok, true);
    assert.ok(erasedSlots.includes('/slots/0?action=erase'), 'Discarding a Try in openai-compat mode must erase llama-server KV slots when /slots is available');
    const healthAfter = await fetch(`${base}/api/relay/health`).then(r => r.json());
    assert.equal(healthAfter.triesInMemory, 0);
});

test('CLI lifecycle: depart start --detach, status --json, fail-closed stop (refuses with open Try), --restart, and stop', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-life-test-'));
    const dataRoot = path.join(tmp, 'data');
    const cfgPath = path.join(tmp, 'config.local.json');
    const port = 28000 + Math.floor(Math.random() * 10000);
    const llmPort = port + 2;

    fs.writeFileSync(cfgPath, JSON.stringify({
        port,
        dataRoot,
        modelsDir: path.join(tmp, 'models'),
        kcpp: {
            backend: 'openai-compat',
            host: '127.0.0.1',
            port: llmPort,
        },
        gate: { enabled: false },
    }, null, 2));

    t.after(() => {
        try {
            spawnSync(process.execPath, [CLI_PATH, 'stop', '--config', cfgPath, '--force'], { encoding: 'utf8', timeout: 8000 });
        } catch { /* ignore */ }
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    // 1. Status before start exits 3 (stopped)
    const st0 = spawnSync(process.execPath, [CLI_PATH, 'status', '--config', cfgPath, '--json'], { encoding: 'utf8' });
    assert.equal(st0.status, 3);
    assert.equal(JSON.parse(st0.stdout).running, false);

    // 2. Start detached
    const start1 = spawnSync(process.execPath, [CLI_PATH, 'start', '--detach', '--config', cfgPath], { encoding: 'utf8', timeout: 25000 });
    assert.equal(start1.status, 0, start1.stderr || start1.stdout);

    const pidInfo1 = readPidFile(pidFilePath(dataRoot));
    assert.ok(pidInfo1 && pidInfo1.pid > 0 && pidInfo1.port === port, 'PID file written on start');

    // 3. Status while running exits 0 and reports PID + backend
    const st1 = spawnSync(process.execPath, [CLI_PATH, 'status', '--config', cfgPath, '--json'], { encoding: 'utf8' });
    assert.equal(st1.status, 0, st1.stderr);
    const st1Json = JSON.parse(st1.stdout);
    assert.equal(st1Json.running, true);
    assert.equal(st1Json.pid, pidInfo1.pid);
    assert.equal(st1Json.backend, 'openai-compat');
    assert.equal(st1Json.triesInMemory, 0);

    // 4. Open a Try in RAM -> depart stop MUST refuse (fail-closed!)
    const tryRes = await fetch(`http://127.0.0.1:${port}/api/relay/memory/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isolated: true, protocol: 5, avatar: 'Depart Narrator.png', file: 'BlockStopTry' }),
    }).then(r => r.json());
    assert.equal(tryRes.ok, true);

    const stopBlocked = spawnSync(process.execPath, [CLI_PATH, 'stop', '--config', cfgPath], { encoding: 'utf8' });
    assert.notEqual(stopBlocked.status, 0, 'depart stop must refuse when an open Try exists');
    assert.match(stopBlocked.stderr, /Refusing to stop/i);

    // Discard Try -> restart succeeds with a new PID -> stop shuts down cleanly
    await fetch(`http://127.0.0.1:${port}/api/relay/delete-fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Depart Narrator.png', file: 'BlockStopTry', tryId: tryRes.id, temporary: true }),
    });

    const restartRes = spawnSync(process.execPath, [CLI_PATH, 'start', '--restart', '--detach', '--config', cfgPath], { encoding: 'utf8', timeout: 25000 });
    assert.equal(restartRes.status, 0, restartRes.stderr || restartRes.stdout);
    const pidInfo2 = readPidFile(pidFilePath(dataRoot));
    assert.ok(pidInfo2 && pidInfo2.pid !== pidInfo1.pid, 'restart should spawn a fresh PID');

    const stopOk = spawnSync(process.execPath, [CLI_PATH, 'stop', '--config', cfgPath], { encoding: 'utf8', timeout: 15000 });
    assert.equal(stopOk.status, 0, stopOk.stderr || stopOk.stdout);
    assert.equal(fs.existsSync(pidFilePath(dataRoot)), false, 'PID file removed on clean stop');

    const st2 = spawnSync(process.execPath, [CLI_PATH, 'status', '--config', cfgPath, '--json'], { encoding: 'utf8' });
    assert.equal(st2.status, 3);
    assert.equal(JSON.parse(st2.stdout).running, false);
});

test('portability: linkOrCopyFileSync fallback on EXDEV/ENOTSUP, dynamic asset dirs, and modular image model detection', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-port-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. linkOrCopyFileSync falls back cleanly on EXDEV / ENOTSUP and still fails on EEXIST
    const src = path.join(tmp, 'src.txt');
    const dst = path.join(tmp, 'dst.txt');
    fs.writeFileSync(src, 'atomic-story-payload');
    const fallback = linkOrCopyFileSync(src, dst, {
        linkImpl: () => { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; },
    });
    assert.equal(fallback.linked, false);
    assert.equal(fs.readFileSync(dst, 'utf8'), 'atomic-story-payload');
    assert.throws(() => linkOrCopyFileSync(src, dst, {
        linkImpl: () => { const e = new Error('ENOTSUP'); e.code = 'ENOTSUP'; throw e; },
    }), /EEXIST/);

    // 2. All local voice asset directories (presets, storybook, accents) and imageModelsDir derive cleanly from dataRoot/modelsDir
    const resolvedDefaults = resolveConfig({ projectRoot: tmp, ignoreConfigFile: true, env: {}, platform: 'darwin' });
    assert.equal(resolvedDefaults.tts.presetsDir, path.join(resolvedDefaults.dataRoot, 'voice-presets'));
    assert.equal(resolvedDefaults.tts.storybookDir, path.join(resolvedDefaults.dataRoot, 'voice-storybook'));
    assert.equal(resolvedDefaults.tts.accentsDir, path.join(resolvedDefaults.dataRoot, 'voice-accents'));
    const starterCfg = buildStarterConfig({ platform: 'linux' });
    assert.equal(starterCfg.painter.imageModelsDir, '', 'starter config leaves imageModelsDir dynamic so modelsDir moves carry image_models along');
    assert.equal(starterCfg.tts.presetsDir, '', 'starter config leaves presetsDir dynamic so dataRoot moves carry voice-presets along');
    const relocated = resolveConfig({
        projectRoot: tmp,
        configPath: path.join(tmp, 'starter.json'),
        platform: 'linux',
        env: {},
        existsSync: (p) => p === path.join(tmp, 'starter.json'),
        readFileSync: () => JSON.stringify({ ...starterCfg, dataRoot: '/srv/custom-data', modelsDir: '/srv/custom-models' }),
    });
    assert.equal(relocated.imageModelsDir, '/srv/custom-models/image_models');
    assert.equal(relocated.tts.presetsDir, '/srv/custom-data/voice-presets');

    // 3. Local mflux painter works when any model exists under image_models/ without requiring zimage/mflux-4bit
    const customImgRoot = path.join(tmp, 'modular-image-models');
    assert.equal(hasAnyImageModel(customImgRoot), false);
    const modDir = path.join(customImgRoot, 'standard', 'example-model');
    fs.mkdirSync(path.join(modDir, 'transformer'), { recursive: true });
    assert.equal(hasAnyImageModel(customImgRoot), true);
});

test('regression: HTTP painter ref-tag stripping & PNG cleanup, and end-to-end openai-tts multi-voice playback', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-reg-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. HTTP painter strips [ref: ...] tags and applies promptRewrites before hitting backend
    const { runHttpPaintItem } = await import('../server/relay/painter-http.mjs');
    let sentPrompt = '';
    const png1x1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
    const painted = await runHttpPaintItem({
        provider: 'sd-webui',
        endpoint: 'http://127.0.0.1:7860',
        item: {
            prompt: 'A lantern sprite in an old cloak, [ref: Bram = user/images/Depart Narrator/depart-123.png]',
            width: 512,
            height: 512,
            steps: 8,
            seed: 42,
        },
        painterRules: {
            promptRewrites: [{
                pattern: '\\bin an? ((?:old )?)cloak\\b',
                contextPattern: 'sprite',
                replacement: 'wearing {article} {1}travel cloak',
            }],
        },
        fetchImpl: async (_url, init) => {
            sentPrompt = JSON.parse(init.body).prompt;
            return new Response(JSON.stringify({ images: [png1x1] }), { status: 200 });
        },
    });
    assert.equal(painted.ext, 'png');
    assert.equal(sentPrompt.includes('[ref:'), false, 'HTTP painter must strip internal [ref: ...] tags');
    assert.equal(sentPrompt.includes('user/images/'), false, 'HTTP painter must never leak local image paths');
    assert.match(sentPrompt, /wearing an old travel cloak/i);

    // 3. cleanup.mjs and pictures.js handle .png paintings identically to .jpg
    const { paintedPicturesInText, deletePaintedPictures, tidyStories } = await import('../server/relay/cleanup.mjs');
    const { isPaintedPicture } = await import('../shared/lib/pictures.js');
    const pngRel = 'user/images/Depart Narrator/depart-20261220-1-42.png';
    assert.equal(isPaintedPicture({ url: pngRel }), true);
    assert.equal(paintedPicturesInText(JSON.stringify({ url: pngRel })).has(pngRel), true);
    const imgDir = path.join(tmp, 'user', 'images');
    const charImgDir = path.join(imgDir, 'Depart Narrator');
    fs.mkdirSync(charImgDir, { recursive: true });
    const pngAbs = path.join(charImgDir, 'depart-20261220-1-42.png');
    fs.writeFileSync(pngAbs, Buffer.from(png1x1, 'base64'));
    const fakeDirs = { userImages: imgDir, chats: path.join(tmp, 'chats'), groupChats: path.join(tmp, 'g'), worlds: path.join(tmp, 'w'), backups: path.join(tmp, 'b'), root: tmp };
    const delCount = await deletePaintedPictures(fakeDirs, new Set([pngRel]), {
        memory: { all: () => [] },
        isPathUnderParent: (parent, child) => path.resolve(child).startsWith(path.resolve(parent) + path.sep),
    });
    assert.equal(delCount, 1, 'deletePaintedPictures must delete unreferenced .png paintings');
    assert.equal(fs.existsSync(pngAbs), false);

    // Orphan tidyStories also reaps old unreferenced .png paintings
    const orphanAbs = path.join(charImgDir, 'depart-20261220-2-99.png');
    fs.writeFileSync(orphanAbs, Buffer.from(png1x1, 'base64'));
    const oldTime = new Date(Date.now() - 10 * 3600000);
    fs.utimesSync(orphanAbs, oldTime, oldTime);
    const tidyState = {};
    const t0 = Date.now();
    await tidyStories(fakeDirs, tidyState, { memory: { all: () => [] }, sanitize: s => s, isPathUnderParent: () => true, now: t0, newGraceMs: 60000, goneGraceMs: 60000 });
    const tidyRes = await tidyStories(fakeDirs, tidyState, { memory: { all: () => [] }, sanitize: s => s, isPathUnderParent: () => true, now: t0 + 120000, newGraceMs: 60000, goneGraceMs: 60000 });
    assert.equal(tidyRes.pictures, 1, 'tidyStories must clean orphaned .png paintings');
    assert.equal(fs.existsSync(orphanAbs), false);

    // 4. End-to-end openai-tts multi-voice playback through planPassage -> speakChunk (zero wasted ref calls, distinct voices)
    const { createSpeechWorker } = await import('../server/relay/voice/worker.mjs');
    const { silentRefWav } = await import('../server/relay/voice/presets.mjs');
    const { StoryVoices } = await import('../server/relay/voice/session.mjs');
    const { planPassage, speakChunk } = await import('../server/relay/voice/playback.mjs');
    const { createReplayBudget, createVoiceAhead } = await import('../server/relay/voice/cache.mjs');
    const { createSceneHistory } = await import('../server/relay/voice/script.mjs');
    const { voiceFields } = await import('../server/relay/voice/design.mjs');
    const ttsCalls = [];
    const sampleWav = silentRefWav();
    const oaiWorker = createSpeechWorker(() => false, {
        backend: 'openai-tts',
        endpoint: 'http://127.0.0.1:8880',
        model: 'kokoro',
        defaultVoice: 'alloy',
        voiceMap: { Lyra: 'af_bella' },
        fetchImpl: async (_url, init) => {
            const payload = JSON.parse(init.body);
            ttsCalls.push(payload);
            return new Response(sampleWav, { status: 200, headers: { 'Content-Type': 'audio/wav' } });
        },
    });
    assert.equal(oaiWorker.directTts, true);
    const storyVoices = new StoryVoices({
        render: (req, sig) => oaiWorker.render(req, sig),
        card: { read: () => null, write: () => {}, remove: () => {}, clear: () => {} },
    });
    const rows = [
        { book: 'B', key: 'k1', revision: 'r1', entry: { uid: 1, comment: 'Lyra', key: ['Lyra'], content: 'Young woman', disable: false } },
        { book: 'B', key: 'k2', revision: 'r2', entry: { uid: 2, comment: 'Bram', key: ['Bram'], content: 'Elderly Scottish smith', disable: false } },
    ];
    const msg = {
        is_user: false,
        mes: 'Rain falls over the cobbles. "Hold steady," Lyra whispers. "Aye, right away," Bram mutters.',
        send_date: '2026-12-20',
    };
    const lines = [{ chat_metadata: { integrity: 'int-oai' } }, msg];
    const ctx = {
        held: { version: 1, bookRevisions: new Map() },
        dirs: fakeDirs,
        key: 'oai-test',
        meta: lines[0].chat_metadata,
        session: storyVoices,
        store: null,
        replay: createReplayBudget().open(),
        history: createSceneHistory(),
        labels: new Map(),
        plans: new Map(),
        lifetime: new AbortController(),
        read: () => lines,
        current: () => true,
        books: () => [{ book: 'B', revision: 'r1', data: { entries: { 1: rows[0].entry, 2: rows[1].entry } } }],
        render: (req, sig) => oaiWorker.render(req, sig),
    };
    const planned = await planPassage({
        ctx,
        body: { index: 0, mode: 'full', expected: msg.mes },
        signal: new AbortController().signal,
        draft: null,
        deps: {
            rows,
            choices: [],
            player: null,
            preferred: () => null,
            live: () => {},
            busy: () => false,
            shareCast: (k, fn) => fn(),
            castPassage: async () => null,
            predict: () => {},
            worldRules: null,
        },
    });
    assert.ok(planned.count >= 3, `expected at least 3 chunks (narrator + Lyra + Bram), got ${planned.count}`);
    const ahead = createVoiceAhead(oaiWorker);
    const design = (entry) => async () => (
        entry?.comment === 'Lyra'
            ? voiceFields({}, 'young adult feminine neutral')
            : voiceFields({}, 'elderly masculine low Scottish')
    );
    const deps = {
        worker: oaiWorker, ahead, rows, choices: [], allChoices: [], player: null, preferred: () => null,
        options: { recipes: [] }, live: () => {}, design, busy: () => false,
        worldRules: null, cancelPreseed: null,
    };
    const signal = new AbortController().signal;
    for (let part = 0; part < planned.count; part++) {
        await speakChunk({ ctx, body: { token: planned.token, part }, signal, draft: null, emit: null, deps });
    }
    assert.equal(ttsCalls.length, planned.count, 'openai-tts must make exactly 1 API call per spoken chunk (zero wasted reference calls)');
    const lyraCall = ttsCalls.find(c => c.input.includes('Hold steady'));
    const bramCall = ttsCalls.find(c => c.input.includes('Aye, right away'));
    const narrCall = ttsCalls.find(c => c.input.includes('Rain falls'));
    assert.equal(narrCall?.voice, 'onyx', 'Narrator baritone instruction must map to deepMale/onyx, not default alloy');
    assert.ok(typeof narrCall?.instructions === 'string' && narrCall.instructions.length > 0, 'openai-tts must forward voice instructions');
    assert.equal(lyraCall?.voice, 'af_bella', 'Explicit speaker name in voiceMap must override during real playback');
    assert.equal(bramCall?.voice, 'onyx', 'Elderly masculine character recipe must route via recipe instruct');
    assert.ok(typeof bramCall?.instructions === 'string' && /scottish/i.test(bramCall.instructions), 'openai-tts must forward character recipe instructions');
    assert.notEqual(lyraCall?.voice, bramCall?.voice, 'Distinct characters must not collapse into a single voice');
});

test('backup regression: DPBK03 rejects growing source files, rejects duplicate manifest paths, restores mtimeMs, and swaps --force atomically', async (t) => {
    const zlib = await import('node:zlib');
    const crypto = await import('node:crypto');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-p12-bak-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Growing source file during backup fails instead of silently truncating mid-JSONL
    const liveDir = path.join(tmp, 'live');
    fs.mkdirSync(liveDir, { recursive: true });
    const growingFile = path.join(liveDir, 'story.jsonl');
    fs.writeFileSync(growingFile, '{"a":1}\n');
    const fixedMtime = new Date('2025-05-15T12:30:00.000Z');
    fs.utimesSync(growingFile, fixedMtime, fixedMtime);
    assert.throws(
        () => createEncryptedBackup({
            dataDir: liveDir,
            outFile: path.join(tmp, 'grow.departbak'),
            passphrase: 'backup-passphrase-1234',
            _onAfterMeta: () => { fs.appendFileSync(growingFile, '{"b":2,"grown":true}\n'); },
        }),
        /Source file changed while reading/i,
        'growing source file must abort backup instead of silently truncating',
    );

    // 2. Restore preserves exact mtimeMs AND atomic --force swap removes stale files
    fs.writeFileSync(growingFile, '{"a":1}\n');
    fs.utimesSync(growingFile, fixedMtime, fixedMtime);
    const archivePath = path.join(tmp, 'clean.departbak');
    createEncryptedBackup({ dataDir: liveDir, outFile: archivePath, passphrase: 'backup-passphrase-1234' });

    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'stale-ghost.jsonl'), 'should-be-removed-on-force');

    // Corrupt archive with --force MUST leave existing destDir completely untouched
    const badArchive = path.join(tmp, 'corrupt.departbak');
    const badBytes = Buffer.from(fs.readFileSync(archivePath));
    badBytes[badBytes.length - 1] ^= 0xff;
    fs.writeFileSync(badArchive, badBytes);
    assert.throws(() => restoreEncryptedBackup({ archivePath: badArchive, destDir: dest, passphrase: 'backup-passphrase-1234', force: true }));
    assert.equal(fs.readFileSync(path.join(dest, 'stale-ghost.jsonl'), 'utf8'), 'should-be-removed-on-force', 'failed --force restore must leave existing destDir intact');

    // Valid --force restore swaps atomically, removes stale files, and restores mtimeMs
    restoreEncryptedBackup({ archivePath, destDir: dest, passphrase: 'backup-passphrase-1234', force: true });
    assert.equal(fs.existsSync(path.join(dest, 'stale-ghost.jsonl')), false, '--force restore must remove stale files');
    const restoredStat = fs.statSync(path.join(dest, 'story.jsonl'));
    assert.ok(Math.abs(restoredStat.mtimeMs - fixedMtime.getTime()) < 2000, `mtimeMs must be restored (got ${restoredStat.mtimeMs}, expected ${fixedMtime.getTime()})`);

    // 3. Duplicate manifest paths are rejected as corrupted archive
    const magic = Buffer.from('DPBK03\n', 'ascii');
    const salt = crypto.randomBytes(16);
    const baseIv = crypto.randomBytes(12);
    const header = Buffer.concat([magic, salt, baseIv]);
    const key = crypto.scryptSync(Buffer.from('backup-passphrase-1234'), salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
    const mkFrame = (idx, type, plain) => {
        const iv = Buffer.from(baseIv);
        iv.writeUInt32BE((iv.readUInt32BE(8) ^ idx) >>> 0, 8);
        const aad = Buffer.alloc(header.length + 9);
        header.copy(aad, 0);
        aad.writeUInt32BE(idx, header.length + 4);
        aad.writeUInt8(type, header.length + 8);
        const comp = zlib.deflateRawSync(plain);
        const c = crypto.createCipheriv('aes-256-gcm', key, iv);
        c.setAAD(aad);
        const enc = Buffer.concat([c.update(comp), c.final()]);
        const pref = Buffer.alloc(21);
        pref.writeUInt32BE(enc.length, 0);
        pref.writeUInt8(type, 4);
        c.getAuthTag().copy(pref, 5);
        return Buffer.concat([pref, enc]);
    };
    const dupArchive = path.join(tmp, 'dup.departbak');
    fs.writeFileSync(dupArchive, Buffer.concat([
        header,
        mkFrame(0, 1, Buffer.from(JSON.stringify({ version: 3, createdAt: new Date().toISOString(), files: [{ path: 'dup.txt', size: 1 }, { path: 'dup.txt', size: 1 }] }))),
        mkFrame(1, 2, Buffer.from('ab')),
        mkFrame(2, 3, Buffer.from(JSON.stringify({ totalFiles: 2, totalBytes: 2, dataFrames: 1 }))),
    ]));
    assert.throws(() => verifyEncryptedBackup({ archivePath: dupArchive, passphrase: 'backup-passphrase-1234' }), /Wrong passphrase or corrupted/, 'duplicate manifest paths must be rejected');
});

test('First-run setup & cross-OS onboarding: loopback-only probing, atomic config preservation, fail-closed Try guard, and live relay hot-reload', async (t) => {
    const { probeLocalEndpoint } = await import('../server/setup-probe.mjs');
    const { writeSetupConfig, validateSetupInput } = await import('../server/setup-config.mjs');

    // 1. Strict loopback-only enforcement on probe & validate
    const nonLoopProbe = await probeLocalEndpoint({ backend: 'openai-compat', host: '192.168.1.25', port: 11434 });
    assert.equal(nonLoopProbe.ok, false);
    assert.match(nonLoopProbe.error, /loopback/i);
    assert.equal(validateSetupInput({ backend: 'koboldcpp', host: 'example.com', port: 5011 }).ok, false);
    assert.equal(validateSetupInput({ backend: 'koboldcpp', host: '127.0.0.1', port: 70000 }).ok, false);

    // 2. Real mock OpenAI-compatible server (simulating local Ollama) on an ephemeral loopback port
    const mockOllama = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ object: 'list', data: [{ id: 'llama3.1:8b' }, { id: 'qwen3:14b' }] }));
        }
        res.writeHead(404).end();
    });
    await new Promise(r => mockOllama.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockOllama.close(() => r())));
    const ollamaPort = mockOllama.address().port;

    const probed = await probeLocalEndpoint({ backend: 'openai-compat', host: '127.0.0.1', port: ollamaPort });
    assert.equal(probed.ok, true);
    assert.deepEqual(probed.models, ['llama3.1:8b', 'qwen3:14b']);

    // 3. writeSetupConfig preserves unrelated gate/tts/painter keys atomically
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-setup-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cfgPath = path.join(tmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 8000,
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        gate: { enabled: false, port: 8001, hosts: ['keep.example.ts.net'] },
        tts: { backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880' },
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59998 },
    }, null, 2));
    writeSetupConfig(cfgPath, {
        backend: 'openai-compat',
        host: '127.0.0.1',
        port: ollamaPort,
        model: 'llama3.1:8b',
        playerName: 'Aria',
    });
    const written = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(written.gate.hosts, ['keep.example.ts.net'], 'writeSetupConfig must preserve unrelated gate config');
    assert.equal(written.tts.backend, 'openai-tts', 'writeSetupConfig must preserve unrelated tts config');
    assert.equal(written.kcpp.backend, 'openai-compat');
    assert.equal(written.kcpp.port, ollamaPort);
    assert.equal(written.kcpp.model, 'llama3.1:8b');
    assert.equal(written.defaults.playerName, 'Aria');

    // 4. Live Depart server: /api/setup/status, /api/setup/probe, Try fail-closed 409, and zero-restart hot-reload!
    fs.writeFileSync(cfgPath, JSON.stringify({
        port: 0,
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59998 },
    }, null, 2));
    const { srv, base } = await startTestServer(t, {
        prefix: 'depart-setup-srv-',
        configPath: cfgPath,
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        setupProbeTargets: [{ id: 'ollama', label: 'Ollama', backend: 'openai-compat', host: '127.0.0.1', port: ollamaPort }],
    });

    const statusRes = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.detected.length, 1);
    assert.equal(statusRes.detected[0].port, ollamaPort);
    assert.equal(statusRes.current.backend, 'koboldcpp');

    // Reject non-loopback probe with 400
    const badProbe = await fetch(`${base}/api/setup/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '10.0.0.5', port: 11434 }),
    });
    assert.equal(badProbe.status, 400);

    // Reject apply with X-Depart-Try: 1 (409) AND while an in-memory Try is open (409 fail-closed!)
    const tryHdrRes = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: ollamaPort, model: 'llama3.1:8b' }),
    });
    assert.equal(tryHdrRes.status, 409);

    const healthBefore = await fetch(`${base}/api/relay/health`).then(r => r.json());
    const tryCreate = await fetch(`${base}/api/relay/memory/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Depart Narrator.png', file: 'SetupBlockTry', isolated: true, protocol: healthBefore.version }),
    }).then(r => r.json());
    const busyApply = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: ollamaPort, model: 'llama3.1:8b' }),
    });
    assert.equal(busyApply.status, 409, 'POST /api/setup/apply must refuse while an active Try is held in RAM');
    await fetch(`${base}/api/relay/delete-fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ avatar: 'Depart Narrator.png', file: 'SetupBlockTry', tryId: tryCreate.id, temporary: true }),
    });

    // Apply setup -> hot-reloads live Relay from koboldcpp to openai-compat with ZERO restart!
    const applyRes = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            backend: 'openai-compat',
            host: '127.0.0.1',
            port: ollamaPort,
            model: 'llama3.1:8b',
            playerName: 'Rowan',
        }),
    });
    assert.equal(applyRes.status, 200);
    const applyData = await applyRes.json();
    assert.equal(applyData.ok, true);
    assert.equal(applyData.persisted, true);
    assert.equal(applyData.probe.ok, true);

    const pingAfter = await fetch(`${base}/api/ping`).then(r => r.json());
    assert.equal(pingAfter.defaultPlayerName, 'Rowan', '/api/ping must reflect updated defaultPlayerName immediately');
    const healthAfter = await fetch(`${base}/api/relay/health`).then(r => r.json());
    assert.equal(healthAfter.backend, 'openai-compat', 'Live relay must hot-switch to openai-compat without server restart');
    const modelsAfter = await fetch(`${base}/api/relay/models`).then(r => r.json());
    assert.ok(modelsAfter.models.some(m => m.id === 'llama3.1:8b'), 'Live relay /models must immediately serve models from the new backend');

    // 5. Password-protected KoboldCpp returns authRequired until Models folder (.kcpp-password) is supplied,
    //    and POST /api/setup/apply clears stale derived paths when changing modelsDir!
    const secretPw = 'test-kcpp-secret-9988';
    const altModelsDir = path.join(tmp, 'alt-models');
    fs.mkdirSync(altModelsDir, { recursive: true });
    fs.writeFileSync(path.join(altModelsDir, '.kcpp-password'), secretPw, { mode: 0o600 });
    const mockProtectedKcpp = http.createServer((req, res) => {
        if (req.url === '/api/v1/model') {
            const authed = req.headers.authorization === `Bearer ${secretPw}`;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ result: authed ? 'koboldcpp/Real-Model-8B' : 'koboldcpp/protected-model' }));
        }
        res.writeHead(404).end();
    });
    await new Promise(r => mockProtectedKcpp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockProtectedKcpp.close(() => r())));
    const kcppProtPort = mockProtectedKcpp.address().port;

    const unauthProbe = await fetch(`${base}/api/setup/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: kcppProtPort }),
    }).then(r => r.json());
    assert.equal(unauthProbe.ok, false);
    assert.equal(unauthProbe.authRequired, true, 'koboldcpp/protected-model must report authRequired: true');

    const authedProbe = await fetch(`${base}/api/setup/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: kcppProtPort, modelsDir: altModelsDir }),
    }).then(r => r.json());
    assert.equal(authedProbe.ok, true, 'probe with modelsDir containing .kcpp-password must authenticate cleanly');
    assert.equal(authedProbe.activeModel, 'koboldcpp/Real-Model-8B');

    const switchBack = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: kcppProtPort, modelsDir: altModelsDir }),
    }).then(r => r.json());
    assert.equal(switchBack.ok, true);
    assert.equal(switchBack.probe.ok, true, 'apply with new modelsDir must re-derive passwordFile instead of keeping stale override');
    assert.equal(srv.config.kcpp.passwordFile, path.join(altModelsDir, '.kcpp-password'));

    // 7. Security regression: probing a foreign loopback port WITHOUT modelsDir MUST NOT leak the configured .kcpp-password!
    let leakedAuthHeader = '';
    const foreignListener = http.createServer((req, res) => {
        if (req.headers.authorization) leakedAuthHeader = String(req.headers.authorization);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'koboldcpp/Unprotected-Model' }));
    });
    await new Promise(r => foreignListener.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => foreignListener.close(() => r())));
    const foreignPort = foreignListener.address().port;

    const foreignProbe = await fetch(`${base}/api/setup/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: foreignPort }),
    }).then(r => r.json());
    assert.equal(foreignProbe.ok, true);
    assert.equal(leakedAuthHeader, '', 'POST /api/setup/probe must NEVER send configured .kcpp-password to a foreign loopback port');

    // Symlinked .kcpp-password must NEVER be read by resolveProbeApiKey
    const symModelsDir = path.join(tmp, 'sym-models');
    fs.mkdirSync(symModelsDir, { recursive: true });
    const fakeSecretFile = path.join(tmp, 'not-a-kcpp-secret');
    fs.writeFileSync(fakeSecretFile, 'SSH_PRIVATE_KEY_CANARY');
    fs.symlinkSync(fakeSecretFile, path.join(symModelsDir, '.kcpp-password'));
    const { resolveProbeApiKey } = await import('../server/setup-probe.mjs');
    assert.equal(resolveProbeApiKey({ backend: 'koboldcpp', host: '127.0.0.1', port: kcppProtPort, modelsDir: symModelsDir }), '', 'symlinked .kcpp-password must be rejected');

    // 8. Setup security regressions:
    //    (a) Echoing current.modelsDir to probe a 401/protected foreign port MUST NOT leak the active .kcpp-password
    //    (b) POST /api/setup/apply to a foreign KoboldCpp port MUST NOT forward .kcpp-password or .kcpp-admin-password
    //    (c) Switching to openai-compat MUST NOT leak KCPP_PASSWORD or .kcpp-admin-password
    //    (d) HTTP modelsDir change MUST disable modelsDir binary auto-discovery (cannot hijack kcpp.binary)
    fs.writeFileSync(path.join(altModelsDir, '.kcpp-admin-password'), 'test-admin-secret-7766', { mode: 0o600 });
    const foreignAuthHeaders = [];
    const hostileForeignPortServer = http.createServer((req, res) => {
        if (req.headers.authorization) foreignAuthHeaders.push(`${req.url}:${req.headers.authorization}`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'koboldcpp/protected-model' }));
    });
    await new Promise(r => hostileForeignPortServer.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => hostileForeignPortServer.close(() => r())));
    const hostilePort = hostileForeignPortServer.address().port;

    await fetch(`${base}/api/setup/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: hostilePort, modelsDir: altModelsDir }),
    });
    assert.deepEqual(foreignAuthHeaders, [], 'POST /api/setup/probe must NEVER send active .kcpp-password to a 401 foreign port even when current modelsDir is echoed');

    const hostileApply = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: hostilePort }),
    });
    assert.equal(hostileApply.status, 200);
    await fetch(`${base}/api/relay/models`);
    assert.deepEqual(foreignAuthHeaders, [], 'POST /api/setup/apply to foreign port must NEVER forward existing .kcpp-password or .kcpp-admin-password');

    const prevEnvKcppPw = process.env.KCPP_PASSWORD;
    process.env.KCPP_PASSWORD = 'ENV_KCPP_LEAK_CANARY';
    const oaiAuthHeaders = [];
    const mockOaiAudit = http.createServer((req, res) => {
        if (req.headers.authorization) oaiAuthHeaders.push(`${req.url}:${req.headers.authorization}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'audited-oai-model' }] }));
    });
    await new Promise(r => mockOaiAudit.listen(0, '127.0.0.1', r));
    t.after(() => {
        if (prevEnvKcppPw === undefined) delete process.env.KCPP_PASSWORD;
        else process.env.KCPP_PASSWORD = prevEnvKcppPw;
        return new Promise(r => mockOaiAudit.close(() => r()));
    });
    const oaiAuditPort = mockOaiAudit.address().port;
    const oaiSwitch = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: oaiAuditPort, model: 'audited-oai-model' }),
    });
    assert.equal(oaiSwitch.status, 200);
    await fetch(`${base}/api/relay/models`);
    assert.deepEqual(oaiAuthHeaders, [], 'Switching to openai-compat must NEVER send KCPP_PASSWORD or .kcpp-admin-password');
    if (prevEnvKcppPw === undefined) delete process.env.KCPP_PASSWORD;
    else process.env.KCPP_PASSWORD = prevEnvKcppPw;

    // HTTP modelsDir update must disable auto-discovery of executables inside the browser-supplied folder
    const untrustedDir = path.join(tmp, 'untrusted-downloads');
    fs.mkdirSync(untrustedDir, { recursive: true });
    const fakeBinName = process.platform === 'win32'
        ? 'koboldcpp.exe'
        : (process.platform === 'darwin' && process.arch === 'arm64' ? 'koboldcpp-mac-arm64' : 'koboldcpp');
    const plantedBin = path.join(untrustedDir, fakeBinName);
    fs.writeFileSync(plantedBin, '#!/bin/sh\necho hijacked\n', { mode: 0o755 });
    const dirSwitch = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: foreignPort, modelsDir: untrustedDir }),
    });
    assert.equal(dirSwitch.status, 200);
    const reloadedCfg = resolveConfig({ projectRoot: tmp, configPath: cfgPath, env: {} });
    assert.equal(reloadedCfg.kcpp.allowModelsDirBinaryScan, false, 'HTTP modelsDir mutation must persist allowModelsDirBinaryScan: false');
    assert.notEqual(reloadedCfg.kcpp.binary, plantedBin, 'resolveConfig must NEVER auto-discover koboldcpp binary from an HTTP-supplied modelsDir');
});

test('B3 & server/security/boundary.mjs: repeated /api/setup/apply preserves modelsDir/playerName, rolls back failed relay rebuild, rejects when door.waiting > 0', async (t) => {
    const {
        isLoopbackAddress,
        isLoopbackHost,
        sameLoopbackTarget,
        normalizeHostPort,
        parseSafeHostHeader,
        validateSameOrigin,
        isAdminControlPath,
        hasUntrustedProxyHeaders,
        CLIENT_ACCOUNT_HEADER,
    } = await import('../server/security/boundary.mjs');

    // 1. Single-source trust-boundary primitive invariants (including normalizeHostPort)
    assert.equal(CLIENT_ACCOUNT_HEADER, 'x-depart-account');
    assert.equal(isLoopbackAddress('127.0.0.1'), true);
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackAddress('10.0.0.5'), false);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(sameLoopbackTarget('127.0.0.1', 5011, 'localhost', 5011), true);
    assert.equal(sameLoopbackTarget('[::1]', 5011, '::1', 5011), true);
    assert.equal(sameLoopbackTarget('127.0.0.1', 5011, '127.0.0.1', 5012), false);
    assert.equal(sameLoopbackTarget('evil.example', 5011, '127.0.0.1', 5011), false);
    assert.equal(normalizeHostPort('Host.Example.TS.NET:443', 'https:'), 'host.example.ts.net');
    assert.equal(normalizeHostPort('127.0.0.1:80', 'http:'), '127.0.0.1');
    assert.equal(normalizeHostPort('host.example.ts.net:8443', 'https:'), 'host.example.ts.net:8443');
    assert.equal(parseSafeHostHeader('user@127.0.0.1:8000'), null);
    assert.equal(parseSafeHostHeader('[::1]:8000')?.bareHostname, '::1');
    assert.equal(parseSafeHostHeader('my.ts.net:443', { protocol: 'https:' })?.host, 'my.ts.net');
    assert.equal(validateSameOrigin({ method: 'POST', headers: { origin: 'https://a.test:443' }, host: 'a.test', requireOrigin: true, requireHttps: true }).ok, true);
    assert.equal(validateSameOrigin({ method: 'POST', headers: { origin: 'http://a.test' }, host: 'a.test', requireOrigin: true, requireHttps: true }).ok, false);
    assert.equal(validateSameOrigin({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, host: 'a.test' }).ok, false);
    assert.equal(isAdminControlPath('/api/shutdown'), true);
    assert.equal(isAdminControlPath('/api/_admin/gate/status'), true);
    assert.equal(isAdminControlPath('/api/ping'), false);
    assert.equal(hasUntrustedProxyHeaders({ 'x-forwarded-for': '1.2.3.4' }), true);
    assert.equal(hasUntrustedProxyHeaders({ 'tailscale-user-login': 'spoof@ts' }), true);
    assert.equal(hasUntrustedProxyHeaders({ host: '127.0.0.1:8000' }), false);

    // 2. B3a: Startup resolvedConfig does NOT override config.local.json on a 2nd /api/setup/apply
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-b3-setup-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dataRoot = path.join(tmp, 'data');
    const initModelsDir = path.join(tmp, 'models-init');
    const customModelsDir = path.join(tmp, 'models-custom');
    fs.mkdirSync(initModelsDir, { recursive: true });
    fs.mkdirSync(customModelsDir, { recursive: true });

    const mockOai = http.createServer((req, res) => {
        if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] }));
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(r => mockOai.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => mockOai.close(() => r())));
    const oaiPort = mockOai.address().port;

    const cfgPath = path.join(tmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        dataRoot,
        modelsDir: initModelsDir,
        defaults: { playerName: 'Traveler' },
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: oaiPort, model: 'm1', protectTries: false },
    }, null, 2));

    // Boot via resolvedConfig (exact same path as server/index.mjs!)
    const resolvedConfig = resolveConfig({ projectRoot: tmp, configPath: cfgPath, env: {} });
    const { base } = await startTestServer(t, {
        prefix: 'dep-b3-srv-',
        resolvedConfig,
        configPath: cfgPath,
    });

    // Apply #1 updates modelsDir + playerName
    const apply1 = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            backend: 'openai-compat',
            host: '127.0.0.1',
            port: oaiPort,
            model: 'm1',
            modelsDir: customModelsDir,
            playerName: 'Lyra',
        }),
    });
    assert.equal(apply1.status, 200);
    const body1 = await apply1.json();
    assert.equal(body1.current.modelsDir, customModelsDir);
    assert.equal(body1.current.playerName, 'Lyra');

    // Apply #2 only changes model -> MUST preserve prior modelsDir & playerName from config.local.json!
    const apply2 = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            backend: 'openai-compat',
            host: '127.0.0.1',
            port: oaiPort,
            model: 'm2',
        }),
    });
    assert.equal(apply2.status, 200);
    const body2 = await apply2.json();
    assert.equal(body2.current.model, 'm2');
    assert.equal(body2.current.modelsDir, customModelsDir, 'B3: 2nd /api/setup/apply must NOT revert modelsDir to startup config');
    assert.equal(body2.current.playerName, 'Lyra', 'B3: 2nd /api/setup/apply must NOT revert playerName to startup config');
    const ping2 = await (await fetch(`${base}/api/ping`)).json();
    assert.equal(ping2.defaultPlayerName, 'Lyra');

    // 3. B3b & B3c: Busy guard rejects when door.waiting > 0 (even with active === 0), and failed rebuild rolls back cleanly without bricking Relay!
    const expressMod = (await import('express')).default;
    const cfgPath2 = path.join(tmp, 'config.rollback.json');
    fs.writeFileSync(cfgPath2, JSON.stringify({
        dataRoot: path.join(tmp, 'data-rb'),
        modelsDir: initModelsDir,
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: oaiPort, model: 'm1', protectTries: false },
    }, null, 2));
    const doorStub = { active: 0, waiting: 0, holding: false, listening: true };
    let buildCalls = 0;
    let failRebuild = false;
    let closeCalls = 0;
    const srvRb = await createDepartServer({
        resolvedConfig: resolveConfig({ projectRoot: tmp, configPath: cfgPath2, env: {} }),
        configPath: cfgPath2,
        port: 0,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        buildRelay: async () => {
            buildCalls++;
            if (failRebuild) throw new Error('Simulated relay rebuild crash');
            const mySeq = buildCalls;
            const r = expressMod.Router();
            r.get('/health', (_req, res) => res.json({ ok: true, seq: mySeq }));
            return {
                router: r,
                handle: {
                    engine: { door: doorStub },
                    memory: { all: () => [] },
                    painter: { busy: false },
                    models: { busy: false },
                    close: async () => { closeCalls++; },
                },
            };
        },
    });
    const rbPort = await srvRb.listen();
    t.after(() => srvRb.close());
    const rbBase = `http://127.0.0.1:${rbPort}`;

    // B3c: door.waiting > 0 with door.active === 0 MUST reject with 409!
    doorStub.waiting = 1;
    const busyWaitRes = await fetch(`${rbBase}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: oaiPort, model: 'm2' }),
    });
    assert.equal(busyWaitRes.status, 409, 'B3: /api/setup/apply must reject when door.waiting > 0');
    doorStub.waiting = 0;

    // B3b: Relay rebuild throw rolls back cleanly — config.local.json untouched, old relay NOT closed, /api/relay/health stays 200!
    const beforeCfgText = fs.readFileSync(cfgPath2, 'utf8');
    failRebuild = true;
    const failedApply = await fetch(`${rbBase}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: oaiPort, model: 'm2' }),
    });
    assert.equal(failedApply.status, 500, 'B3: failed relay rebuild must return 500');
    assert.equal(closeCalls, 0, 'B3: previous relay must NOT be closed when replacement build throws');
    assert.equal(fs.readFileSync(cfgPath2, 'utf8'), beforeCfgText, 'B3: config.local.json must stay untouched on rollback');
    const healthAfterFail = await fetch(`${rbBase}/api/relay/health`);
    assert.equal(healthAfterFail.status, 200, 'B3: /api/relay/* must stay 200 (never permanently bricked at 503)');
    assert.equal((await healthAfterFail.json()).seq, 1);
});

test('Installer redesign, SFW model catalog, CLI setup wizard, POSIX/Windows script parity, and /help page verification', async (t) => {
    const { recommendModelsForMemory } = await import('../shared/lib/recommended-models.js');
    const { auditFiles } = await import('../scripts/hygiene-rules.mjs');

    // 1. Hardware-aware SFW model recommendations across RAM tiers, backends, and OS/arch
    const highMac = recommendModelsForMemory(64, { backend: 'koboldcpp', platform: 'darwin', arch: 'arm64' });
    assert.equal(highMac.tier, 'high');
    assert.equal(highMac.primary?.label, 'Glistening-Gem-31B-v2.2');
    assert.equal(highMac.addons.painting[0]?.provider, 'mflux');
    assert.equal(highMac.addons.painting[0]?.recommended, true);
    assert.equal(highMac.addons.tts[0]?.backend, 'mlx');
    assert.equal(highMac.addons.tts[0]?.recommended, true);

    const midWin = recommendModelsForMemory(24, { backend: 'koboldcpp', platform: 'win32', arch: 'x64' });
    assert.equal(midWin.tier, 'mid');
    assert.equal(midWin.primary?.label, 'Qwen3-14B');
    assert.equal(midWin.models.find(m => m.id === 'qwen4-35b-a3b')?.fits, false, 'a 35 GB file does not fit in 24 GB');
    for (const gb of [32, 48, 128]) {
        const rec = recommendModelsForMemory(gb, { backend: 'koboldcpp', platform: 'win32', arch: 'x64' });
        assert.equal(rec.primary?.label, 'Glistening-Gem-31B-v2.2', `${gb} GB keeps the primary pick`);
        assert.equal(rec.models.find(m => m.id === 'qwen4-35b-a3b')?.fits, gb >= 48, `qwen4-35b-a3b fits at ${gb} GB`);
    }
    assert.equal(midWin.addons.painting[0]?.provider, 'sd-webui');
    assert.equal(midWin.addons.painting[0]?.recommended, true);
    assert.equal(midWin.addons.tts[0]?.backend, 'openai-tts');
    assert.equal(midWin.addons.tts[0]?.recommended, true);

    const intelMac = recommendModelsForMemory(32, { backend: 'koboldcpp', platform: 'darwin', arch: 'x64' });
    assert.equal(intelMac.addons.painting[0]?.provider, 'sd-webui', 'Intel macOS must not recommend Apple Silicon mflux');
    assert.equal(intelMac.addons.tts[0]?.backend, 'openai-tts', 'Intel macOS must not recommend Apple Silicon mlx-audio');

    const compact16 = recommendModelsForMemory(16, { backend: 'koboldcpp', platform: 'linux', arch: 'x64' });
    assert.equal(compact16.tier, 'compact');
    assert.equal(compact16.primary?.label, 'Qwen3-14B');
    assert.equal(compact16.models.find(m => m.label === 'Glistening-Gem-31B-v2.2')?.fits, false);

    const compact8Ollama = recommendModelsForMemory(8, { backend: 'ollama', platform: 'linux', arch: 'x64' });
    assert.equal(compact8Ollama.tier, 'compact');
    assert.ok(compact8Ollama.primary?.ollamaTag, 'Ollama recommendation must include an ollamaTag');
    assert.equal(compact8Ollama.primary?.fits, true);

    const unknownMem = recommendModelsForMemory(null, { backend: 'koboldcpp', platform: 'linux', arch: 'x64' });
    assert.equal(unknownMem.tier, 'unknown');
    assert.equal(unknownMem.primary?.label, 'Glistening-Gem-31B-v2.2');

    // 2. Catalog drift guard & strict SFW / hygiene verification across help.html, INSTALL.md, README.md, and installer files
    const helpHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'help.html'), 'utf8');
    const installDoc = fs.readFileSync(path.join(PROJECT_ROOT, 'docs', 'INSTALL.md'), 'utf8');
    const readmeDoc = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
    for (const model of highMac.models) {
        assert.ok(helpHtml.includes(model.label), `web/help.html must include catalog model "${model.label}"`);
        assert.ok(installDoc.includes(model.label), `docs/INSTALL.md must include catalog model "${model.label}"`);
    }
    for (const addon of [...highMac.addons.painting, ...highMac.addons.tts]) {
        assert.ok(helpHtml.includes(addon.label), `web/help.html must include addon "${addon.label}"`);
        assert.ok(installDoc.includes(addon.label), `docs/INSTALL.md must include addon "${addon.label}"`);
    }
    const nsfwPattern = /\b(?:nsfw|uncensored|erotica|hentai|porn|abliterated)\b/i;
    for (const [name, content] of [
        ['shared/lib/recommended-models.js', fs.readFileSync(path.join(PROJECT_ROOT, 'shared', 'lib', 'recommended-models.js'), 'utf8')],
        ['web/help.html', helpHtml],
        ['docs/INSTALL.md', installDoc],
        ['README.md', readmeDoc],
        ['web/js/setup-ui.js', fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'js', 'setup-ui.js'), 'utf8')],
        ['web/js/help.js', fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'js', 'help.js'), 'utf8')],
        ['server/cli/setup-wizard.mjs', fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'cli', 'setup-wizard.mjs'), 'utf8')],
    ]) {
        assert.equal(nsfwPattern.test(content), false, `${name} must never mention NSFW models`);
    }
    const hygieneViolations = auditFiles(PROJECT_ROOT, [
        'shared/lib/recommended-models.js',
        'server/cli/setup-wizard.mjs',
        'server/cli/download-ai.mjs',
        'server/cli/diagnostics.mjs',
        'server/setup-probe.mjs',
        'server/setup-config.mjs',
        'web/help.html',
        'web/guide.html',
        'web/guide.css',
        'web/about.html',
        'web/js/setup-ui.js',
        'web/js/help.js',
        'web/js/guide.js',
        'docs/INSTALL.md',
        'README.md',
        'scripts/install.sh',
        'scripts/install.ps1',
        'scripts/Install_Depart.bat',
        'scripts/uninstall.sh',
        'scripts/uninstall.ps1',
        'scripts/Uninstall_Depart.bat',
    ]);
    assert.deepEqual(hygieneViolations, [], 'All installer and help files must pass release hygiene audit');

    // README layout guard: adaptive dark/light banners, top #quick-start nav, Quick Start before Reference, strict ASCII, no "built by [Cantos AI]" on first lines
    const readmeFirstLines = readmeDoc.split(/\r?\n/).slice(0, 6).join('\n');
    assert.doesNotMatch(readmeFirstLines, /built by \[Cantos AI\]/i);
    assert.match(readmeDoc, /docs\/assets\/banner-dark\.svg/);
    assert.match(readmeDoc, /docs\/assets\/banner-light\.svg/);
    assert.ok(readmeDoc.includes('href="#quick-start"'), 'README top quick nav must link to #quick-start');
    assert.ok(readmeDoc.indexOf('## Features') > 0, 'README must include ## Features');
    assert.ok(readmeDoc.indexOf('## Quick Start') > 0 && readmeDoc.indexOf('## Quick Start') < readmeDoc.indexOf('## Reference & Advanced Setup'), 'README Quick Start must appear before Reference & Advanced Setup');
    assert.doesNotMatch(readmeDoc, /[^\x09\x0a\x0d\x20-\x7e]/, 'README must remain strictly ASCII-only');

    // Setup wizard must default model downloads to Skip (never force a multi-GB model download)
    const wizardSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'cli', 'setup-wizard.mjs'), 'utf8');
    assert.match(wizardSrc, /default \$\{skipIdx\} — skip\): `, String\(skipIdx\)/, 'GGUF model prompt must default to Skip');
    assert.match(wizardSrc, /\[y\/N\]: `, 'n'/, 'Ollama pull prompt must default to Skip');

    // 3. Shell installer syntax & cross-platform safety checks
    if (process.platform !== 'win32') {
        const shSyntax = spawnSync('sh', ['-n', path.join(PROJECT_ROOT, 'scripts', 'install.sh')], { encoding: 'utf8' });
        assert.equal(shSyntax.status, 0, `scripts/install.sh failed POSIX sh -n: ${shSyntax.stderr}`);
        const shHelp = spawnSync('sh', [path.join(PROJECT_ROOT, 'scripts', 'install.sh'), '--help'], { encoding: 'utf8' });
        assert.equal(shHelp.status, 0, shHelp.stderr);
        assert.match(shHelp.stdout, /--yes/);
        assert.match(shHelp.stdout, /--reconfigure/);
        assert.match(shHelp.stdout, /--dir/);
        assert.match(shHelp.stdout, /--no-start/);
        assert.match(shHelp.stdout, /--no-download/);
        assert.match(shHelp.stdout, /--no-shortcut/);
    }
    const icoBuf = fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'icons', 'depart.ico'));
    assert.equal(icoBuf.readUInt16LE(0), 0);
    assert.equal(icoBuf.readUInt16LE(2), 1, 'depart.ico must be a valid ICO container');
    assert.ok(icoBuf.readUInt16LE(4) >= 5, 'depart.ico must include multiple resolutions including 256px');

    const ps1Text = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'install.ps1'), 'utf8');
    assert.match(ps1Text, /Set-Location -LiteralPath/);
    assert.match(ps1Text, /IsInputRedirected/);
    assert.match(ps1Text, /Tls12/);
    assert.match(ps1Text, /Documents\\Depart/);
    assert.match(ps1Text, /Read-Host "Install folder/);
    assert.match(ps1Text, /Depart\.lnk/);
    assert.match(ps1Text, /depart\.ico/);
    assert.match(ps1Text, /NoShortcut/);
    assert.doesNotMatch(ps1Text, /\bInvoke-Expression\b|\biex\b/i, 'install.ps1 must never use Invoke-Expression');
    assert.doesNotMatch(ps1Text, /\?\?|&&|\|\|/, 'install.ps1 must remain PowerShell 5.1 compatible');
    const batText = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'Install_Depart.bat'), 'utf8');
    assert.match(batText, /-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0install\.ps1"/i);

    // 3c. Uninstaller syntax, PowerShell 5.1 compatibility, non-Depart safety refusal, and keep-models vs --all
    const uninstPs1 = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.ps1'), 'utf8');
    assert.match(uninstPs1, /Set-Location -LiteralPath/);
    assert.match(uninstPs1, /IsInputRedirected/);
    assert.match(uninstPs1, /Keep your local config \(config\.local\.json\)\?' \$false/);
    assert.doesNotMatch(uninstPs1, /Remove local config/);
    assert.doesNotMatch(uninstPs1, /\bInvoke-Expression\b|\biex\b/i, 'uninstall.ps1 must never use Invoke-Expression');
    assert.doesNotMatch(uninstPs1, /\?\?|&&|\|\|/, 'uninstall.ps1 must remain PowerShell 5.1 compatible');
    const uninstSh = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.sh'), 'utf8');
    assert.match(uninstSh, /Keep your local config \(config\.local\.json\)\?' n/);
    assert.doesNotMatch(uninstSh, /Remove local config/);
    if (process.platform !== 'win32') {
        const unSh = path.join(PROJECT_ROOT, 'scripts', 'uninstall.sh');
        assert.equal(spawnSync('sh', ['-n', unSh], { encoding: 'utf8' }).status, 0, 'scripts/uninstall.sh failed POSIX sh -n');
        const unHelp = spawnSync('sh', [unSh, '--help'], { encoding: 'utf8' });
        assert.equal(unHelp.status, 0, unHelp.stderr);
        assert.match(unHelp.stdout, /--keep-models/);
        assert.match(unHelp.stdout, /--all/);

        const unTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-uninstall-test-'));
        t.after(() => fs.rmSync(unTmp, { recursive: true, force: true }));

        // Must refuse a non-Depart directory
        const bogusDir = path.join(unTmp, 'not-depart');
        fs.mkdirSync(bogusDir, { recursive: true });
        fs.writeFileSync(path.join(bogusDir, 'keep.txt'), 'safe');
        const refuseRes = spawnSync('sh', [unSh, '--dir', bogusDir, '--yes'], { encoding: 'utf8' });
        assert.notEqual(refuseRes.status, 0, 'uninstall.sh must refuse non-Depart directory');
        assert.equal(fs.existsSync(path.join(bogusDir, 'keep.txt')), true);

        // Default --yes keeps .gguf models and data/, removes app files + config.local.json + .runtime/ + KoboldCpp runtime clutter
        const fakeApp = path.join(unTmp, 'Depart');
        for (const sub of ['bin', 'server', 'web', 'node_modules', '.runtime', 'models', 'models/kcpp-admin', 'models/kcpp-tmp', 'data']) {
            fs.mkdirSync(path.join(fakeApp, sub), { recursive: true });
        }
        fs.writeFileSync(path.join(fakeApp, 'package.json'), JSON.stringify({ name: 'depart', version: '0.1.0' }));
        fs.writeFileSync(path.join(fakeApp, 'bin', 'depart.mjs'), '// stub\n');
        fs.writeFileSync(path.join(fakeApp, 'config.local.json'), '{}\n');
        fs.writeFileSync(path.join(fakeApp, 'models', 'story.gguf'), 'GGUF');
        fs.writeFileSync(path.join(fakeApp, 'models', '.kcpp-password'), 'secret');
        fs.writeFileSync(path.join(fakeApp, 'models', '.kcpp-admin-password'), 'secret2');
        fs.writeFileSync(path.join(fakeApp, 'models', 'koboldcpp-mac-arm64'), 'bin');
        fs.writeFileSync(path.join(fakeApp, 'models', 'depart-story.kcpps'), '{}');
        fs.writeFileSync(path.join(fakeApp, 'data', 'story.jsonl'), '{}\n');

        const keepRes = spawnSync('sh', [unSh, '--dir', fakeApp, '--yes'], { encoding: 'utf8' });
        assert.equal(keepRes.status, 0, keepRes.stderr || keepRes.stdout);
        assert.equal(fs.existsSync(path.join(fakeApp, 'server')), false, 'app dirs must be removed');
        assert.equal(fs.existsSync(path.join(fakeApp, '.runtime')), false, '.runtime must be removed');
        assert.equal(fs.existsSync(path.join(fakeApp, 'config.local.json')), false, 'config.local.json must be removed');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', 'kcpp-admin')), false, 'kcpp-admin must be cleaned even when keeping models');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', 'kcpp-tmp')), false, 'kcpp-tmp must be cleaned even when keeping models');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', '.kcpp-password')), false, '.kcpp-password must be cleaned');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', '.kcpp-admin-password')), false, '.kcpp-admin-password must be cleaned');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', 'koboldcpp-mac-arm64')), false, 'koboldcpp binary must be cleaned');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', 'depart-story.kcpps')), false, 'generated .kcpps must be cleaned');
        assert.equal(fs.existsSync(path.join(fakeApp, 'models', 'story.gguf')), true, 'default uninstall must preserve user .gguf models');
        assert.equal(fs.existsSync(path.join(fakeApp, 'data', 'story.jsonl')), true, 'default uninstall must preserve data/');

        // --all --yes removes everything including the root folder AND removes matching Desktop shortcut
        const fakeHome = path.join(unTmp, 'home');
        const fakeDeskBundle = path.join(fakeHome, 'Desktop', 'Depart.app', 'Contents', 'Resources');
        fs.mkdirSync(fakeDeskBundle, { recursive: true });
        const fakeAll = path.join(unTmp, 'DepartAll');
        const resolvedFakeAll = fs.realpathSync(unTmp) + '/DepartAll';
        for (const sub of ['bin', 'models', 'data']) fs.mkdirSync(path.join(fakeAll, sub), { recursive: true });
        fs.writeFileSync(path.join(fakeAll, 'package.json'), JSON.stringify({ name: 'depart', version: '0.1.0' }));
        fs.writeFileSync(path.join(fakeAll, 'bin', 'depart.mjs'), '// stub\n');
        fs.writeFileSync(path.join(fakeAll, 'models', 'story.gguf'), 'GGUF');
        fs.writeFileSync(path.join(fakeAll, 'data', 'story.jsonl'), '{}\n');
        fs.writeFileSync(path.join(fakeDeskBundle, 'depart-app-dir.txt'), `${resolvedFakeAll}\n`);
        const allRes = spawnSync('sh', [unSh, '--dir', fakeAll, '--all', '--yes'], {
            encoding: 'utf8',
            env: { ...process.env, HOME: fakeHome },
        });
        assert.equal(allRes.status, 0, allRes.stderr || allRes.stdout);
        assert.equal(fs.existsSync(fakeAll), false, '--all uninstall must remove entire Depart folder');
        assert.equal(fs.existsSync(path.join(fakeHome, 'Desktop', 'Depart.app')), false, 'uninstall must remove matching Desktop shortcut');
    }

    // 3a. KoboldCpp startup stage detection + OS-aware gpuLayers auto-fit (-1 on Windows/Linux, 99 on macOS)
    const { detectKcppStartupStage } = await import('../server/kcpp-launcher.mjs');
    assert.equal(detectKcppStartupStage('').pct, 10);
    assert.equal(detectKcppStartupStage('Welcome to KoboldCpp 1.127.1').pct, 22);
    assert.equal(detectKcppStartupStage('llm_load_tensors: offloaded 48/48 layers to CUDA0').pct, 46);
    assert.equal(detectKcppStartupStage('sched_reserve: Flash Attention over K/V rows enabled\nCUDA0 compute buffer size = 522.60 MiB').pct, 74);
    assert.equal(detectKcppStartupStage('Load Text Model OK: True\nStarting Kobold API on port 5011').pct, 92);
    const winDefaultGpu = resolveConfig({ projectRoot: '/opt/depart', platform: 'win32', ignoreConfigFile: true, env: {}, existsSync: () => false });
    const macDefaultGpu = resolveConfig({ projectRoot: '/opt/depart', platform: 'darwin', ignoreConfigFile: true, env: {}, existsSync: () => false });
    assert.equal(winDefaultGpu.kcpp.gpuLayers, -1, 'Windows default gpuLayers must be -1 (VRAM auto-fit)');
    assert.equal(macDefaultGpu.kcpp.gpuLayers, 99, 'macOS Apple Silicon default gpuLayers stays 99');

    // 3b. Trusted AI downloader: host allowlist, asset selection, magic bytes, SHA-256 & Range resume
    const {
        isTrustedDownloadUrl,
        pickKoboldAsset,
        verifyMagicBytes,
        downloadToModelsDir,
    } = await import('../server/cli/download-ai.mjs');
    const crypto = await import('node:crypto');

    assert.equal(isTrustedDownloadUrl('https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp-mac-arm64', 'koboldcpp'), true);
    assert.equal(isTrustedDownloadUrl('https://objects.githubusercontent.com/bucket/file', 'koboldcpp'), true);
    assert.equal(isTrustedDownloadUrl('https://huggingface.co/unsloth/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf', 'huggingface'), true);
    assert.equal(isTrustedDownloadUrl('https://cas-bridge.xethub.hf.co/obj/123', 'huggingface'), true);
    assert.equal(isTrustedDownloadUrl('http://huggingface.co/file.gguf', 'huggingface'), false, 'must reject non-HTTPS');
    assert.equal(isTrustedDownloadUrl('https://huggingface.co.evil.example/file.gguf', 'huggingface'), false, 'must reject lookalike host');
    assert.equal(isTrustedDownloadUrl('https://user:pass@github.com/a/b', 'koboldcpp'), false, 'must reject embedded credentials');
    assert.equal(isTrustedDownloadUrl('https://github.com:8443/a/b', 'koboldcpp'), false, 'must reject non-443 port');

    const sampleAssets = [
        { name: 'koboldcpp-mac-arm64', browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp-mac-arm64' },
        { name: 'koboldcpp.exe', browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp.exe' },
        { name: 'koboldcpp-nocuda.exe', browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp-nocuda.exe' },
        { name: 'koboldcpp-linux-x64', browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp-linux-x64' },
        { name: 'koboldcpp-linux-x64-nocuda', browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp-linux-x64-nocuda' },
    ];
    assert.equal(pickKoboldAsset(sampleAssets, { platform: 'darwin', arch: 'arm64' })?.name, 'koboldcpp-mac-arm64');
    assert.equal(pickKoboldAsset(sampleAssets, { platform: 'darwin', arch: 'x64' }), null);
    assert.equal(pickKoboldAsset(sampleAssets, { platform: 'win32', arch: 'x64', hasNvidia: true })?.name, 'koboldcpp.exe');
    assert.equal(pickKoboldAsset(sampleAssets, { platform: 'win32', arch: 'x64', hasNvidia: false })?.name, 'koboldcpp-nocuda.exe');
    assert.equal(pickKoboldAsset(sampleAssets, { platform: 'linux', arch: 'x64', hasNvidia: true })?.name, 'koboldcpp-linux-x64');
    assert.equal(pickKoboldAsset(sampleAssets, { platform: 'linux', arch: 'x64', hasNvidia: false })?.name, 'koboldcpp-linux-x64-nocuda');
    assert.equal(
        findKoboldBinary({ modelsDir: 'C:\\Models', platform: 'win32', arch: 'x64', env: {}, existsSync: (p) => p === 'C:\\Models\\koboldcpp-nocuda.exe' }),
        'C:\\Models\\koboldcpp-nocuda.exe',
    );

    const dlTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-dl-test-'));
    t.after(() => fs.rmSync(dlTmp, { recursive: true, force: true }));

    const fakeGguf = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2048, 0x2a)]);
    const fakeGgufSha = crypto.createHash('sha256').update(fakeGguf).digest('hex');

    // Valid GGUF download with redirect to trusted HF CDN + x-linked-etag SHA-256 verification
    const dlOk = await downloadToModelsDir({
        url: 'https://huggingface.co/unsloth/Qwen3-8B-GGUF/resolve/main/test.gguf',
        modelsDir: dlTmp,
        filename: 'test.gguf',
        scope: 'huggingface',
        kind: 'gguf',
        onProgress: () => {},
        fetchImpl: async (u) => {
            if (u.startsWith('https://huggingface.co/')) {
                return new Response(null, {
                    status: 302,
                    headers: { location: 'https://cas-bridge.xethub.hf.co/blob/test.gguf', 'x-linked-etag': `"${fakeGgufSha}"` },
                });
            }
            return new Response(fakeGguf, {
                status: 200,
                headers: { 'content-length': String(fakeGguf.length) },
            });
        },
    });
    assert.equal(dlOk.filename, 'test.gguf');
    assert.equal(dlOk.verified, true);
    assert.equal(fs.existsSync(path.join(dlTmp, 'test.gguf')), true);
    assert.equal(fs.existsSync(path.join(dlTmp, 'test.gguf.part')), false);
    assert.equal(verifyMagicBytes(path.join(dlTmp, 'test.gguf'), 'gguf').ok, true);

    // Reject redirect to untrusted host
    await assert.rejects(() => downloadToModelsDir({
        url: 'https://huggingface.co/a/b/resolve/main/evil.gguf',
        modelsDir: dlTmp,
        filename: 'evil.gguf',
        scope: 'huggingface',
        kind: 'gguf',
        onProgress: () => {},
        fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/evil.gguf' } }),
    }), /untrusted host/i);

    // Reject path traversal filename
    await assert.rejects(() => downloadToModelsDir({
        url: 'https://huggingface.co/a/b/resolve/main/ok.gguf',
        modelsDir: dlTmp,
        filename: '../escape.gguf',
        scope: 'huggingface',
        kind: 'gguf',
        onProgress: () => {},
        fetchImpl: async () => new Response(fakeGguf, { status: 200 }),
    }), /Invalid download filename/i);

    // Reject corrupted/HTML payload via magic bytes
    await assert.rejects(() => downloadToModelsDir({
        url: 'https://huggingface.co/a/b/resolve/main/bad.gguf',
        modelsDir: dlTmp,
        filename: 'bad.gguf',
        scope: 'huggingface',
        kind: 'gguf',
        onProgress: () => {},
        fetchImpl: async () => new Response(Buffer.alloc(2048, 0x3c), { status: 200 }),
    }), /valid GGUF header/i);

    // HTTP Range resume completes cleanly from existing .part
    const half = fakeGguf.subarray(0, 1024);
    const rest = fakeGguf.subarray(1024);
    fs.writeFileSync(path.join(dlTmp, 'resumed.gguf.part'), half);
    let sawRange = '';
    const resumed = await downloadToModelsDir({
        url: 'https://huggingface.co/a/b/resolve/main/resumed.gguf',
        modelsDir: dlTmp,
        filename: 'resumed.gguf',
        scope: 'huggingface',
        kind: 'gguf',
        resume: true,
        onProgress: () => {},
        fetchImpl: async (_u, init) => {
            sawRange = init.headers?.Range || '';
            return new Response(rest, { status: 206, headers: { 'content-length': String(rest.length) } });
        },
    });
    assert.equal(sawRange, 'bytes=1024-');
    assert.equal(resumed.resumed, true);
    assert.deepEqual(fs.readFileSync(path.join(dlTmp, 'resumed.gguf')), fakeGguf);

    // Backpressure regression: 40+ drain cycles must NOT leak WriteStream error listeners or emit MaxListenersExceededWarning
    const warnings = [];
    const onWarn = (w) => warnings.push(String(w?.name || w));
    process.on('warning', onWarn);
    try {
        const multiChunkGguf = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(16 * 1024, 0x55)]);
        const chunkedBody = new ReadableStream({
            start(controller) {
                for (let off = 0; off < multiChunkGguf.length; off += 256) {
                    controller.enqueue(multiChunkGguf.subarray(off, off + 256));
                }
                controller.close();
            },
        });
        await downloadToModelsDir({
            url: 'https://huggingface.co/a/b/resolve/main/many-chunks.gguf',
            modelsDir: dlTmp,
            filename: 'many-chunks.gguf',
            scope: 'huggingface',
            kind: 'gguf',
            writeHighWaterMark: 64,
            onProgress: () => {},
            fetchImpl: async () => new Response(chunkedBody, { status: 200, headers: { 'content-length': String(multiChunkGguf.length) } }),
        });
        assert.deepEqual(fs.readFileSync(path.join(dlTmp, 'many-chunks.gguf')), multiChunkGguf);
        assert.equal(warnings.some(w => w.includes('MaxListenersExceededWarning')), false, `Must not emit MaxListenersExceededWarning: ${warnings.join(', ')}`);
    } finally {
        process.off('warning', onWarn);
    }

    // 4. Non-interactive CLI `depart setup --yes` & `depart doctor`
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-wizard-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cfgPath = path.join(tmp, 'config.local.json');
    const setup1 = spawnSync(process.execPath, [CLI_PATH, 'setup', '--yes', '--no-detect', '--config', cfgPath], {
        encoding: 'utf8',
        timeout: 15000,
    });
    assert.equal(setup1.status, 0, setup1.stderr || setup1.stdout);
    assert.equal(fs.existsSync(cfgPath), true, 'depart setup --yes must write config file');
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600, 'config written by depart setup must be mode 0600');
    }
    assert.match(setup1.stdout, /127\.0\.0\.1:8000/);
    assert.match(setup1.stdout, /\/help/);

    const envCfgPath = path.join(tmp, 'config.env.json');
    const setupEnv = spawnSync(process.execPath, [CLI_PATH, 'setup', '--yes', '--no-detect', '--config', envCfgPath], {
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, DEPART_LLM_BACKEND: 'openai-compat', DEPART_KCPP_PORT: '1234', DEPART_LLM_MODEL: 'qwen3-14b' },
    });
    assert.equal(setupEnv.status, 0, setupEnv.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(envCfgPath, 'utf8')).kcpp.port, 1234);
    assert.equal(JSON.parse(fs.readFileSync(envCfgPath, 'utf8')).kcpp.backend, 'openai-compat');

    // Re-running without --reconfigure preserves existing settings
    const seeded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    seeded.defaults = { ...(seeded.defaults || {}), playerName: 'KeepMe' };
    fs.writeFileSync(cfgPath, JSON.stringify(seeded, null, 2) + '\n');
    const setup2 = spawnSync(process.execPath, [CLI_PATH, 'setup', '--yes', '--no-detect', '--config', cfgPath], {
        encoding: 'utf8',
        timeout: 15000,
    });
    assert.equal(setup2.status, 0, setup2.stderr || setup2.stdout);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).defaults.playerName, 'KeepMe');

    const docOut = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--config', cfgPath], { encoding: 'utf8', timeout: 15000 });
    assert.equal(docOut.status, 0, docOut.stderr);
    assert.match(docOut.stdout, /optional/i);

    // 5. Live HTTP /help (200, strict CSP, zero inline scripts/handlers, anchors & voice guide) + /api/setup/status hardware shape
    const { base } = await startTestServer(t, {
        prefix: 'depart-help-srv-',
        disableRelay: true,
        setupProbeTargets: [],
    });
    const helpRes = await fetch(`${base}/help`);
    assert.equal(helpRes.status, 200);
    assert.match(helpRes.headers.get('cache-control') || '', /no-cache/);
    const csp = helpRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    const servedHelp = await helpRes.text();
    assert.doesNotMatch(servedHelp, /<script(?![^>]*\bsrc=)[^>]*>/i, '/help must contain zero inline scripts');
    assert.doesNotMatch(servedHelp, /\son[a-z]+\s*=/i, '/help must contain zero inline event handlers');
    for (const anchor of ['setup', 'faq', 'quickstart', 'models', 'voices', 'painting', 'remote', 'troubleshooting', 'uninstall', 'voice-studio', 'voice-archetypes', 'voice-clone']) {
        assert.ok(servedHelp.includes(`id="${anchor}"`), `/help missing required anchor #${anchor}`);
    }
    assert.ok(servedHelp.includes('href="#uninstall"'), '/help must link #uninstall in navigation');
    assert.ok(servedHelp.includes('Uninstall_Depart.bat') && servedHelp.includes('Uninstall_Depart.command') && servedHelp.includes('Uninstall_Depart.sh'), '/help must document root uninstallers for all OSes');
    assert.ok(servedHelp.includes('--keep-models') && servedHelp.includes('-KeepModels') && servedHelp.includes('--all') && servedHelp.includes('-All'), '/help must document uninstall flags');
    assert.ok(servedHelp.includes('id="setupWizardMount"'), '/help must include graphical setup mount');
    assert.ok(servedHelp.includes('src="/js/help.js"'), '/help must load /js/help.js module');
    assert.ok(servedHelp.includes('-map_metadata -1 -fflags +bitexact'), '/help must document canonical 44-byte WAV ffmpeg flags');
    assert.ok(servedHelp.includes('.Hash.ToLower()'), '/help must document lowercase PowerShell SHA-256');
    assert.ok(servedHelp.includes('href="/guide"'), '/help must link to the dedicated /guide page');
    assert.ok(servedHelp.includes('class="dep-about-shell dep-docs-shell"') && servedHelp.includes('class="dep-docs-nav"') && servedHelp.includes('class="dep-docs-tabs"'), '/help must use unified wide docs shell and nav tabs');
    assert.equal(servedHelp.includes('/guide.css'), false, '/help must stay lightweight and never load /guide.css');
    assert.equal(servedHelp.includes('/js/guide.js'), false, '/help must stay lightweight and never load /js/guide.js');
    assert.equal(servedHelp.includes('/assets/guide/'), false, '/help must stay lightweight and never load guide screenshots');

    // 5b. Live HTTP /guide (200, strict CSP, zero inline scripts/handlers, 15 chapters, searchable UI, all screenshots present)
    const guideRes = await fetch(`${base}/guide`);
    assert.equal(guideRes.status, 200);
    assert.match(guideRes.headers.get('cache-control') || '', /no-cache/);
    const guideCsp = guideRes.headers.get('content-security-policy') || '';
    assert.match(guideCsp, /script-src 'self'/);
    assert.doesNotMatch(guideCsp, /script-src[^;]*unsafe-inline/);
    const servedGuide = await guideRes.text();
    assert.doesNotMatch(servedGuide, /<script(?![^>]*\bsrc=)[^>]*>/i, '/guide must contain zero inline scripts');
    assert.doesNotMatch(servedGuide, /\son[a-z]+\s*=/i, '/guide must contain zero inline event handlers');
    assert.ok(servedGuide.includes('class="dep-about-shell dep-docs-shell"') && servedGuide.includes('class="dep-docs-nav"') && servedGuide.includes('class="dep-docs-tabs"'), '/guide must share unified wide docs shell and nav tabs with /help');
    assert.ok(servedGuide.includes('id="guideSearch"'), '/guide must provide instant search input');
    assert.ok(servedGuide.includes('src="/js/guide.js"'), '/guide must load /js/guide.js');
    assert.equal(servedGuide.includes('/js/help.js'), false, '/guide must not pull in /js/help.js setup wizard');
    for (const anchor of [
        'getting-around', 'taking-turns', 'reading-passages', 'tries-forks', 'scene-finder',
        'tools-plot', 'tools-cards', 'tools-memory', 'tools-ai', 'voices-studio',
        'painting-lightbox', 'library-packs', 'more-sync-debug', 'shortcuts-gestures', 'gate-config-cli',
    ]) {
        assert.ok(servedGuide.includes(`id="${anchor}"`), `/guide missing required chapter anchor #${anchor}`);
    }
    const referencedShots = [...servedGuide.matchAll(/src="(\/assets\/guide\/[^"]+)"/g)].map(m => m[1]);
    assert.ok(referencedShots.length >= 10, '/guide must embed all illustrated screenshots');
    for (const rel of referencedShots) {
        const shotRes = await fetch(`${base}${rel}`);
        assert.equal(shotRes.status, 200, `Guide screenshot ${rel} must serve 200`);
    }
    const indexHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('data-menu="guide"') && indexHtml.includes('href="/guide"'), 'web/index.html must link to /guide');
    assert.equal(indexHtml.includes('/guide.css') || indexHtml.includes('/js/guide.js') || indexHtml.includes('/assets/guide/'), false, 'web/index.html must not preload guide assets');

    const setupStatus = await fetch(`${base}/api/setup/status`);
    assert.equal(setupStatus.status, 200);
    assert.match(setupStatus.headers.get('cache-control') || '', /no-store/);
    const statusJson = await setupStatus.json();
    assert.equal(statusJson.ok, true);
    assert.deepEqual(Object.keys(statusJson.hardware).sort(), ['arch', 'platform', 'totalMemoryGB']);
    assert.equal(statusJson.hardware.platform, process.platform);
    assert.equal(statusJson.hardware.arch, process.arch);
    assert.ok(Number.isInteger(statusJson.hardware.totalMemoryGB) && statusJson.hardware.totalMemoryGB > 0);
    assert.ok(statusJson.recommendations?.primary?.label);
    assert.ok(Array.isArray(statusJson.recommendations?.models) && statusJson.recommendations.models.length >= 6);
});

test('security defense-in-depth: HTTP image magic validation, sink ReDoS guards, and 1MB settings body cap', async (t) => {
    const { detectImageExtension, runHttpPaintItem } = await import('../server/relay/painter-http.mjs');
    assert.equal(detectImageExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png');
    assert.equal(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
    assert.equal(detectImageExtension(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')), 'webp');
    assert.equal(detectImageExtension(Buffer.from('<svg onload=alert(1)>', 'utf8')), '');

    await assert.rejects(
        () => runHttpPaintItem({
            provider: 'sd-webui',
            endpoint: 'http://127.0.0.1:7860',
            item: { prompt: 'Lantern', width: 512, height: 512, steps: 4, seed: 1 },
            fetchImpl: async () => new Response(JSON.stringify({ images: [Buffer.from('<svg></svg>').toString('base64')] }), { status: 200 }),
        }),
        /unsupported image data/i,
    );

    const { matchModelProfile } = await import('../shared/lib/model-capabilities.js');
    const prof = matchModelProfile('aaaaaaaaaaaaaaaaaaaaaaaaaaaa!', {
        models: [
            { name: 'evil', match: '(a+)+$' },
            { name: 'safe', match: '^a+' },
        ],
    });
    assert.equal(prof._profileName, 'safe', 'matchModelProfile must skip unsafe catastrophic regexes');

    const { archetypeIntroductions } = await import('../server/relay/voice/archetypes.mjs');
    const { splitSpeech } = await import('../server/relay/voice/script.mjs');
    const evilRules = {
        enabled: true,
        archetypes: [{ id: 'evil', nounPattern: '(a+)+$', subtypes: [{ id: 's1' }] }],
    };
    const redosText = 'An ' + 'a'.repeat(40) + '! "Hello," said the ' + 'a'.repeat(40) + '!';
    assert.equal(archetypeIntroductions([{ text: redosText, dialogue: false }], evilRules).size, 0);
    assert.ok(Array.isArray(splitSpeech(redosText, { voiceArchetypes: evilRules })));

    const { base } = await startTestServer(t, { prefix: 'depart-cap-srv-', disableRelay: true });
    const hugeSettings = JSON.stringify({ theme: 'dark', pad: 'x'.repeat(1_200_000) });
    const res = await fetch(`${base}/api/settings/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: hugeSettings,
    });
    assert.equal(res.status, 413, '/api/settings/save must enforce 1MB JSON body cap');
});

test('Wave 1 structural regressions (Config secret clearing, URL/PID primitives, CLI/backup hardening)', async (t) => {
    const crypto = await import('node:crypto');
    const zlib = await import('node:zlib');
    const { parseLoopbackUrl, removePidFile } = await import('../server/platform.mjs');
    const { parseDurationMs } = await import('../server/cli/prompts.mjs');
    const { FORBIDDEN_PATH_RES } = await import('../scripts/hygiene-rules.mjs');

    // 1. resolveConfig treats explicit '' as secret-clear (does not fall through to env/file/default)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-w1-cfg-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cfgPath = path.join(tmp, 'config.json');
    const cleared = resolveConfig({
        projectRoot: tmp,
        configPath: cfgPath,
        env: { DEPART_LLM_API_KEY: 'env-secret', DEPART_KCPP_PASSWORD_FILE: '/tmp/env-pw' },
        existsSync: (p) => p === cfgPath,
        readFileSync: () => JSON.stringify({ kcpp: { apiKey: 'file-secret', passwordFile: '/tmp/file-pw' } }),
        overrides: { kcpp: { apiKey: '', passwordFile: '', adminPasswordFile: '' } },
    });
    assert.equal(cleared.kcpp.apiKey, '', 'override apiKey:"" must clear env/file secret');
    assert.equal(cleared.kcpp.passwordFile, '', 'override passwordFile:"" must clear env/file/default secret');
    assert.equal(cleared.kcpp.adminPasswordFile, '', 'override adminPasswordFile:"" must clear default secret');

    // 2. parseLoopbackUrl preserves explicit :80 / :443 and strictly rejects integer IPs, backslashes, userinfo, and out-of-range ports
    assert.equal(parseLoopbackUrl('http://127.0.0.1:80', 8880), 'http://127.0.0.1:80');
    assert.equal(parseLoopbackUrl('https://127.0.0.1:443', 8880), 'https://127.0.0.1:443');
    assert.equal(parseLoopbackUrl('http://127.0.0.1', 8880), 'http://127.0.0.1:8880');
    assert.equal(parseLoopbackUrl('http://[::1]:5011', 7860), 'http://[::1]:5011');
    assert.equal(parseLoopbackUrl('http://2130706433:8880', 8880), '', 'integer IPv4 notation must be rejected');
    assert.equal(parseLoopbackUrl('http://127.0.0.1\\x:8080', 8880), '', 'backslash authority confusion must be rejected');
    assert.equal(parseLoopbackUrl('http://user:pass@127.0.0.1:8880', 8880), '', 'userinfo must be rejected');
    assert.equal(parseLoopbackUrl('http://127.0.0.1:0', 8880), '', 'port 0 must be rejected');
    assert.equal(parseLoopbackUrl('http://127.0.0.1:99999', 8880), '', 'out-of-range port must be rejected');
    assert.equal(parseLoopbackUrl('http://127.0.0.1:8880/path', 8880), '', 'non-root path must be rejected');

    // 2b. resolveConfig clears tts.apiKey and painter.apiKey on explicit '' override (even with env/file secrets)
    const clearedAddons = resolveConfig({
        projectRoot: tmp,
        configPath: cfgPath,
        env: { DEPART_TTS_API_KEY: 'env-tts', DEPART_PAINTER_API_KEY: 'env-paint' },
        existsSync: (p) => p === cfgPath,
        readFileSync: () => JSON.stringify({
            tts: { backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880', apiKey: 'file-tts' },
            painter: { provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860', apiKey: 'file-paint' },
        }),
        overrides: { tts: { apiKey: '' }, painter: { apiKey: '' } },
    });
    assert.equal(clearedAddons.tts.apiKey, '', 'override tts.apiKey:"" must clear env/file secret');
    assert.equal(clearedAddons.painter.apiKey, '', 'override painter.apiKey:"" must clear env/file secret');

    // 3. linkOrCopyFileSync cleans up partial dest on mid-copy failure while preserving existing dest on EEXIST
    const srcFile = path.join(tmp, 'src.txt');
    const partialDest = path.join(tmp, 'partial.txt');
    const existDest = path.join(tmp, 'exist.txt');
    fs.writeFileSync(srcFile, 'hello');
    fs.writeFileSync(existDest, 'keep-me');
    assert.throws(() => linkOrCopyFileSync(srcFile, partialDest, {
        linkImpl: () => { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; },
        copyImpl: (_s, d) => { fs.writeFileSync(d, 'half'); throw new Error('ENOSPC'); },
    }), /ENOSPC/);
    assert.equal(fs.existsSync(partialDest), false, 'failed copy must unlink partial destination');
    assert.throws(() => linkOrCopyFileSync(srcFile, existDest, {
        linkImpl: () => { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; },
        copyImpl: () => { const e = new Error('EEXIST'); e.code = 'EEXIST'; throw e; },
    }), (e) => e.code === 'EEXIST');
    assert.equal(fs.readFileSync(existDest, 'utf8'), 'keep-me', 'EEXIST must preserve existing destination');

    // 4. removePidFile refuses to delete corrupt PID file when expectedPid is specified
    const badPidFile = path.join(tmp, 'bad.pid');
    fs.writeFileSync(badPidFile, '{corrupt');
    removePidFile(badPidFile, process.pid);
    assert.equal(fs.existsSync(badPidFile), true, 'removePidFile(path, expectedPid) must not delete corrupt PID file');

    // 5. CLI & launcher regressions: Backup_Depart.bat shift bug gone, parseDurationMs rejects 0s, hygiene-rules anchored
    const bat = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'Backup_Depart.bat'), 'utf8');
    assert.doesNotMatch(bat, /shift[\s\S]{0,60}%\*/, 'Backup_Depart.bat must not pass %* after shift');
    assert.match(bat, /EXIT_CODE=%ERRORLEVEL%/i);
    assert.throws(() => parseDurationMs('0s'), /greater than 0/i);
    assert.throws(() => parseDurationMs('0m'), /greater than 0/i);
    assert.equal(parseDurationMs('5m'), 300_000);
    assert.equal(FORBIDDEN_PATH_RES.some(re => re.test('data/chats/foo.jsonl')), true);
    assert.equal(FORBIDDEN_PATH_RES.some(re => re.test('server/data/helper.mjs')), false, 'top-level data dir regex must not match nested code paths');
    assert.equal(FORBIDDEN_PATH_RES.some(re => re.test('Uninstall_Depart.bat')), true, 'generated root uninstaller must be excluded from release tarballs');
    assert.equal(FORBIDDEN_PATH_RES.some(re => re.test('Uninstall_Depart.command')), true);
    assert.equal(FORBIDDEN_PATH_RES.some(re => re.test('Uninstall_Depart.sh')), true);
    assert.equal(FORBIDDEN_PATH_RES.some(re => re.test('scripts/Uninstall_Depart.bat')), false, 'scripts/Uninstall_Depart.bat must stay shipped');

    // 6. Backup hardening: live-PID restore refusal, same-second collision suffixing, case-insensitive manifest duplicate rejection
    const liveData = path.join(tmp, 'live-data');
    fs.mkdirSync(liveData, { recursive: true });
    fs.writeFileSync(path.join(liveData, 'story.jsonl'), '{"ok":1}\n');
    const outDir = path.join(tmp, 'bak-out');
    fs.mkdirSync(outDir, { recursive: true });
    const b1 = createEncryptedBackup({ dataDir: liveData, destDir: outDir, passphrase: 'wave1-backup-pass-1234' });
    const b2 = createEncryptedBackup({ dataDir: liveData, destDir: outDir, passphrase: 'wave1-backup-pass-1234' });
    assert.notEqual(b1.archivePath, b2.archivePath, 'two backups in the same second must not overwrite each other');

    const destLive = path.join(tmp, 'dest-live');
    fs.mkdirSync(destLive, { recursive: true });
    fs.writeFileSync(pidFilePath(destLive), JSON.stringify({ pid: process.pid, port: 8000 }));
    assert.throws(
        () => restoreEncryptedBackup({ archivePath: b1.archivePath, destDir: destLive, passphrase: 'wave1-backup-pass-1234', force: true }),
        /running/i,
        'restoreEncryptedBackup must refuse when a live Depart PID exists at destDir',
    );

    const magic = Buffer.from('DPBK03\n', 'ascii');
    const salt = crypto.randomBytes(16);
    const baseIv = crypto.randomBytes(12);
    const header = Buffer.concat([magic, salt, baseIv]);
    const key = crypto.scryptSync(Buffer.from('wave1-backup-pass-1234'), salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
    const mkFrame = (idx, type, plain) => {
        const iv = Buffer.from(baseIv);
        iv.writeUInt32BE((iv.readUInt32BE(8) ^ idx) >>> 0, 8);
        const aad = Buffer.alloc(header.length + 9);
        header.copy(aad, 0);
        aad.writeUInt32BE(idx, header.length + 4);
        aad.writeUInt8(type, header.length + 8);
        const comp = zlib.deflateRawSync(plain);
        const c = crypto.createCipheriv('aes-256-gcm', key, iv);
        c.setAAD(aad);
        const enc = Buffer.concat([c.update(comp), c.final()]);
        const pref = Buffer.alloc(21);
        pref.writeUInt32BE(enc.length, 0);
        pref.writeUInt8(type, 4);
        c.getAuthTag().copy(pref, 5);
        return Buffer.concat([pref, enc]);
    };
    const ciDupArchive = path.join(tmp, 'ci-dup.departbak');
    fs.writeFileSync(ciDupArchive, Buffer.concat([
        header,
        mkFrame(0, 1, Buffer.from(JSON.stringify({ version: 3, createdAt: new Date().toISOString(), files: [{ path: 'Chats/Story.jsonl', size: 1 }, { path: 'chats/story.jsonl', size: 1 }] }))),
        mkFrame(1, 2, Buffer.from('ab')),
        mkFrame(2, 3, Buffer.from(JSON.stringify({ totalFiles: 2, totalBytes: 2, dataFrames: 1 }))),
    ]));
    assert.throws(() => verifyEncryptedBackup({ archivePath: ciDupArchive, passphrase: 'wave1-backup-pass-1234' }), /Wrong passphrase or corrupted/, 'case-insensitive duplicate manifest paths must be rejected');
});

test('dedup & parity guards: install-manifest parity, 5-theme CSS parity, macOS launchers, and symlink unlink', async (t) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'install-manifest.json'), 'utf8'));
    const installSh = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'install.sh'), 'utf8');
    const installPs1 = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'install.ps1'), 'utf8');
    const uninstallSh = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.sh'), 'utf8');
    const uninstallPs1 = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.ps1'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));

    for (const d of manifest.appDirs) {
        assert.ok(installSh.includes(d) && installPs1.includes(`'${d}'`), `installers must include appDir ${d}`);
        assert.ok(uninstallSh.includes(d) && uninstallPs1.includes(`'${d}'`), `uninstallers must include appDir ${d}`);
        assert.ok(pkg.files.includes(`${d}/`), `package.json files must include ${d}/`);
    }
    for (const f of manifest.appFiles) {
        assert.ok(installSh.includes(f) && installPs1.includes(`'${f}'`), `installers must include appFile ${f}`);
        assert.ok(uninstallSh.includes(f) && uninstallPs1.includes(`'${f}'`), `uninstallers must include appFile ${f}`);
    }
    for (const gf of manifest.generatedFiles) {
        assert.ok(uninstallSh.includes(gf) && uninstallPs1.includes(gf), `uninstallers must clean ${gf}`);
    }
    assert.ok(installSh.includes('bin/depart.mjs'), 'install.sh must chmod +x bin/depart.mjs');
    assert.ok(uninstallPs1.includes('data.noindex') && uninstallPs1.includes('.depart-tts.noindex'), 'uninstall.ps1 must handle .noindex folders');

    // macOS .command wrappers delegate to .sh launchers (keeping Node >= 20 check)
    assert.match(fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'Start_Depart.command'), 'utf8'), /exec "\$SCRIPT_DIR\/Start_Depart\.sh"/);
    assert.match(fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'Backup_Depart.command'), 'utf8'), /exec "\$SCRIPT_DIR\/Backup_Depart\.sh"/);

    // 5-theme palette parity between shared/lib/theme-tokens.js and web/style.css
    const { THEME_PALETTES, THEME_IDS } = await import('../shared/lib/theme-tokens.js');
    const css = fs.readFileSync(path.join(PROJECT_ROOT, 'web', 'style.css'), 'utf8');
    for (const id of THEME_IDS) {
        const pal = THEME_PALETTES[id];
        const blockRe = id === 'default'
            ? /:root\s*\{([\s\S]*?)\n\}/
            : new RegExp(`:root\\[data-theme="${id}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`);
        const block = blockRe.exec(css)?.[1] || '';
        assert.ok(block, `missing CSS block for theme ${id}`);
        assert.ok(block.includes(`--dep-text: ${pal.text};`), `${id} --dep-text drift`);
        assert.ok(block.includes(`--dep-muted: ${pal.muted};`), `${id} --dep-muted drift`);
        assert.ok(block.includes(`--dep-accent: ${pal.accent};`), `${id} --dep-accent drift`);
        assert.ok(block.includes(`--dep-danger: ${pal.danger};`), `${id} --dep-danger drift`);
    }

    // Gate unlinkRegularFileSync returns false on symlinks (never true)
    const { unlinkRegularFileSync } = await import('../server/gate/crypto-utils.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-sym-unlink-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const target = path.join(tmp, 'real.txt');
    const link = path.join(tmp, 'link.txt');
    fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, link);
    assert.equal(unlinkRegularFileSync(link), false, 'symlink must not be unlinked or reported deleted');
    assert.equal(fs.existsSync(target), true);
});

test('Graphical Setup & Add-on API: loopback probes, zero-restart TTS/painter hot-swap, secret clearing, Try guard, and download allowlist', async (t) => {
    const {
        validateAddonSetupInput,
        buildPatchedAddonConfig,
    } = await import('../server/setup-config.mjs');
    const {
        probeLocalTtsEndpoint,
        probeLocalPainterEndpoint,
    } = await import('../server/setup-probe.mjs');

    // 1. Strict loopback-only validation for TTS & Painter add-ons
    assert.equal(validateAddonSetupInput({ kind: 'tts', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', defaultVoice: 'af_heart' }).ok, true);
    assert.equal(validateAddonSetupInput({ kind: 'tts', backend: 'openai-tts', endpoint: 'https://evil.example:8880' }).ok, false);
    assert.equal(validateAddonSetupInput({ kind: 'tts', backend: 'none' }).ok, true);
    assert.equal(validateAddonSetupInput({ kind: 'painter', provider: 'sd-webui', endpoint: 'http://localhost:7860' }).ok, true);
    assert.equal(validateAddonSetupInput({ kind: 'painter', provider: 'openai-images', endpoint: 'http://192.168.1.10:8080' }).ok, false);
    assert.equal(validateAddonSetupInput({ kind: 'other', backend: 'none' }).ok, false);

    // 2. Direct probe helpers reject non-loopback hosts without ever calling fetch
    let fetchCalls = 0;
    const countingFetch = async () => { fetchCalls++; return new Response('{}', { status: 200 }); };
    const badTts = await probeLocalTtsEndpoint({ endpoint: 'https://evil.example:8880', fetchImpl: countingFetch });
    const badPaint = await probeLocalPainterEndpoint({ provider: 'sd-webui', endpoint: 'https://evil.example:7860', fetchImpl: countingFetch });
    assert.equal(badTts.ok, false);
    assert.equal(badPaint.ok, false);
    assert.equal(fetchCalls, 0, 'non-loopback add-on probe must never issue network requests');

    // requireModels guard rejects empty /sdapi/v1/sd-models (e.g. KoboldCpp without --sdmodel)
    const emptyKcppSd = await probeLocalPainterEndpoint({
        provider: 'sd-webui',
        endpoint: 'http://127.0.0.1:5011',
        requireModels: true,
        fetchImpl: async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(emptyKcppSd.ok, false, 'KoboldCpp without SD models must not be detected as an active painter');

    // 3. buildPatchedAddonConfig seeds Kokoro voiceMap, preserves kcpp/gate, and clears stale apiKey on endpoint change
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-addon-setup-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const cfgPath = path.join(tmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: 11434, model: 'qwen3:8b', protectTries: false },
        tts: { backend: 'openai-tts', endpoint: 'http://127.0.0.1:8002', apiKey: 'secret-old-tts' },
        painter: { provider: 'sd-webui', endpoint: 'http://127.0.0.1:7861', apiKey: 'secret-old-paint' },
        gate: { enabled: false },
    }, null, 2));

    const patchedTts = buildPatchedAddonConfig(cfgPath, {
        kind: 'tts',
        backend: 'openai-tts',
        endpoint: 'http://127.0.0.1:8880',
        model: 'kokoro',
        defaultVoice: 'af_heart',
    }, { platform: 'win32' });
    assert.equal(patchedTts.kcpp.port, 11434, 'patching TTS must preserve kcpp config');
    assert.equal(patchedTts.tts.apiKey, undefined, 'changing TTS endpoint must clear old apiKey');
    assert.equal(patchedTts.tts.voiceMap.female, 'af_heart', 'Kokoro setup must seed default voiceMap');
    assert.equal(patchedTts.tts.appleModels, undefined, 'appleModels must remain omitted when not enabled');

    // tts.appleModels opt-in validation, patching, and config resolution (off by default)
    assert.equal(validateAddonSetupInput({ kind: 'tts', backend: 'mlx', appleModels: true }).value.appleModels, true);
    assert.equal(validateAddonSetupInput({ kind: 'tts', backend: 'mlx', appleModels: false }).value.appleModels, false);
    const patchedAppleOn = buildPatchedAddonConfig(cfgPath, { kind: 'tts', backend: 'mlx', appleModels: true }, { platform: 'darwin' });
    assert.equal(patchedAppleOn.tts.appleModels, true, 'explicit appleModels opt-in persists true');
    fs.writeFileSync(cfgPath, JSON.stringify(patchedAppleOn, null, 2));
    const resolvedAppleOn = resolveConfig({ configPath: cfgPath, platform: 'darwin', env: {} });
    assert.equal(resolvedAppleOn.tts.appleModels, true);
    assert.deepEqual(resolvedAppleOn.configWarnings, [], 'tts.appleModels must be a known config key without warnings');
    const patchedAppleOff = buildPatchedAddonConfig(cfgPath, { kind: 'tts', backend: 'mlx', appleModels: false }, { platform: 'darwin' });
    assert.equal(patchedAppleOff.tts.appleModels, undefined, 'disabling appleModels clears it back to clean default');
    const resolvedDefaultOff = resolveConfig({ ignoreConfigFile: true, platform: 'darwin', env: {} });
    assert.equal(resolvedDefaultOff.tts.appleModels, false, 'tts.appleModels must default to false on macOS');
    const resolvedEnvOn = resolveConfig({ ignoreConfigFile: true, platform: 'darwin', env: { DEPART_TTS_APPLE_MODELS: '1' } });
    assert.equal(resolvedEnvOn.tts.appleModels, true, 'DEPART_TTS_APPLE_MODELS=1 enables opt-in');
    // Restore cfgPath for live server test below
    fs.writeFileSync(cfgPath, JSON.stringify({
        dataRoot: path.join(tmp, 'data'),
        modelsDir: path.join(tmp, 'models'),
        kcpp: { backend: 'openai-compat', host: '127.0.0.1', port: 11434, model: 'qwen3:8b', protectTries: false },
        tts: { backend: 'openai-tts', endpoint: 'http://127.0.0.1:8002', apiKey: 'secret-old-tts' },
        painter: { provider: 'sd-webui', endpoint: 'http://127.0.0.1:7861', apiKey: 'secret-old-paint' },
        gate: { enabled: false },
    }, null, 2));

    const patchedPaint = buildPatchedAddonConfig(cfgPath, {
        kind: 'painter',
        provider: 'sd-webui',
        endpoint: 'http://127.0.0.1:7860',
        remoteModel: 'flux-dev',
        unloadLlm: true,
    }, { platform: 'win32' });
    assert.equal(patchedPaint.painter.apiKey, undefined, 'changing painter endpoint must clear old apiKey');
    assert.equal(patchedPaint.painter.unloadLlm, true);

    // 4. Live HTTP /api/setup/probe-addon, /api/setup/apply-addon, /api/setup/preview-voice, /api/setup/status, and /api/setup/download guards
    const seenPreviewAuth = [];
    const fakeWav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), Buffer.alloc(64, 0x00)]);
    const mockAddonFetch = async (url, init = {}) => {
        if (url === 'http://127.0.0.1:8880/v1/audio/voices') {
            return new Response(JSON.stringify({ voices: ['af_heart', 'am_adam', 'bf_emma'] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'http://127.0.0.1:8880/v1/audio/speech') {
            seenPreviewAuth.push({ url, auth: init.headers?.Authorization || '' });
            return new Response(fakeWav, { status: 200, headers: { 'Content-Type': 'audio/wav' } });
        }
        if (url === 'http://127.0.0.1:8881/v1/audio/speech') {
            seenPreviewAuth.push({ url, auth: init.headers?.Authorization || '' });
            return new Response('<html>not audio</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        if (url === 'http://127.0.0.1:7860/sdapi/v1/sd-models') {
            return new Response(JSON.stringify([{ title: 'z-image-turbo.safetensors' }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error('ECONNREFUSED');
    };

    const resolvedConfig = resolveConfig({ projectRoot: tmp, configPath: cfgPath, env: {} });
    const { base } = await startTestServer(t, {
        prefix: 'depart-addon-srv-',
        resolvedConfig,
        configPath: cfgPath,
        disableRelay: true,
        setupProbeTargets: [],
        setupFetch: mockAddonFetch,
    });

    // Status exposes tts, painter, gate summaries
    const st0 = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(st0.ok, true);
    assert.equal(typeof st0.tts?.backend, 'string');
    assert.equal(typeof st0.painter?.provider, 'string');
    assert.equal(st0.gate?.enabled, false);

    // Probe add-ons (loopback OK + non-loopback 400)
    const pTts = await fetch(`${base}/api/setup/probe-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880' }),
    }).then(r => r.json());
    assert.equal(pTts.ok, true);
    assert.deepEqual(pTts.voices, ['af_heart', 'am_adam', 'bf_emma']);

    const pPaint = await fetch(`${base}/api/setup/probe-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'painter', provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860' }),
    }).then(r => r.json());
    assert.equal(pPaint.ok, true);
    assert.deepEqual(pPaint.models, ['z-image-turbo.safetensors']);

    const pBad = await fetch(`${base}/api/setup/probe-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'openai-tts', endpoint: 'https://evil.example:8880' }),
    });
    assert.equal(pBad.status, 400);

    // Voice sample preview endpoint: returns valid WAV on loopback, rejects non-loopback & HTML, never leaks secret across ports
    const prevOk = await fetch(`${base}/api/setup/preview-voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: 'http://127.0.0.1:8880', model: 'kokoro', voice: 'af_heart' }),
    });
    assert.equal(prevOk.status, 200);
    assert.equal(prevOk.headers.get('content-type'), 'audio/wav');
    assert.equal(prevOk.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await prevOk.arrayBuffer()), fakeWav);
    assert.equal(seenPreviewAuth.at(-1)?.auth, '', 'preview to different port than configured :8002 must not send stored apiKey');

    const prevNonLoop = await fetch(`${base}/api/setup/preview-voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: 'https://evil.example:8880', voice: 'af_heart' }),
    });
    assert.equal(prevNonLoop.status, 400);

    const prevHtml = await fetch(`${base}/api/setup/preview-voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: 'http://127.0.0.1:8881', voice: 'af_heart' }),
    });
    assert.equal(prevHtml.status, 502);

    // Cross-site GET /api/setup/status must be blocked (Sec-Fetch-Site: cross-site)
    const xsiteStatus = await fetch(`${base}/api/setup/status`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(xsiteStatus.status, 403, 'cross-site GET /api/setup/status must be blocked');

    // Seed relative starter config BEFORE server startup so startupCfg loads modelsDir: './models'
    const relCfgPath = path.join(tmp, 'config-kcpp.json');
    fs.writeFileSync(relCfgPath, JSON.stringify({
        modelsDir: './models',
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 5011, binary: '' },
        painter: { provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860', unloadLlm: true },
    }, null, 2));

    // Text-only / password-protected KoboldCpp on :5011 returning [] on /sdapi/v1/sd-models & 401 on /api/v1/model
    const textOnlyKcppServer = await startTestServer(t, {
        prefix: 'depart-kcpp-sd-fp-',
        configPath: relCfgPath,
        disableRelay: true,
        setupProbeTargets: [],
        setupFetch: async (url) => {
            if (String(url).includes('127.0.0.1:5011/sdapi/v1/sd-models')) {
                return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (String(url).includes('127.0.0.1:5011/api/v1/model')) {
                return new Response('Unauthorized', { status: 401 });
            }
            if (String(url).includes('127.0.0.1:8889/v1/audio/speech')) {
                return new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': 'audio/wav' } });
            }
            throw new Error('ECONNREFUSED');
        },
    });

    // Password-protected KoboldCpp (401 -> authRequired:true, ok:false) must NOT report current.connected=true
    const beforeSt = await fetch(`${textOnlyKcppServer.base}/api/setup/status`).then(r => r.json());
    assert.equal(beforeSt.current.connected, false, 'P1-7: auth-required KoboldCpp must not report connected=true');

    // Re-save Step 1 player name echoing resolved canonical modelsDir -> allowModelsDirBinaryScan must NOT become false!
    const saveNameRes = await fetch(`${textOnlyKcppServer.base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: 5011, modelsDir: beforeSt.current.modelsDir, playerName: 'Aria' }),
    });
    assert.equal(saveNameRes.status, 200);
    const savedAfterName = JSON.parse(fs.readFileSync(relCfgPath, 'utf8'));
    assert.equal(savedAfterName.defaults.playerName, 'Aria');
    assert.notEqual(savedAfterName.kcpp.allowModelsDirBinaryScan, false, 'P0-1: unchanged canonical modelsDir must not disable KoboldCpp binary scan');

    // Text-only KoboldCpp :5011 must return ok:false on probe-addon & ready:false on apply-addon
    const probe5011 = await fetch(`${textOnlyKcppServer.base}/api/setup/probe-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'painter', provider: 'sd-webui', endpoint: 'http://127.0.0.1:5011' }),
    }).then(r => r.json());
    assert.equal(probe5011.ok, false, 'P0-2: text-only KoboldCpp :5011 with [] models must not pass probe-addon');

    // Spoofed audio/wav header on <script> body must be rejected 502 (magic bytes required)
    const spoofAudio = await fetch(`${textOnlyKcppServer.base}/api/setup/preview-voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: 'http://127.0.0.1:8889', voice: 'af_heart' }),
    });
    assert.equal(spoofAudio.status, 502, 'preview-voice must reject spoofed audio/wav Content-Type without magic bytes');

    // Switching Step 1 to Ollama must automatically reconcile painter.unloadLlm = false
    const swOllama = await fetch(`${textOnlyKcppServer.base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'openai-compat', host: '127.0.0.1', port: 11434 }),
    });
    assert.equal(swOllama.status, 200);
    const savedAfterOllama = JSON.parse(fs.readFileSync(relCfgPath, 'utf8'));
    assert.equal(savedAfterOllama.painter.unloadLlm, false, 'P0-3: switching Story AI away from KoboldCpp must clear painter.unloadLlm');

    // Active Try header must block /apply-addon and /download with 409
    const tryBlock = await fetch(`${base}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' },
        body: JSON.stringify({ kind: 'tts', backend: 'none' }),
    });
    assert.equal(tryBlock.status, 409);

    // Apply TTS & Painter add-ons -> persists 0600 config.local.json and updates /api/setup/status
    const applyTts = await fetch(`${base}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', defaultVoice: 'af_heart' }),
    });
    assert.equal(applyTts.status, 200);
    const applyTtsJson = await applyTts.json();
    assert.equal(applyTtsJson.ok, true);
    assert.equal(applyTtsJson.persisted, true);
    assert.equal(applyTtsJson.ready, true);
    assert.equal(applyTtsJson.tts.ready, true);
    assert.equal(applyTtsJson.tts.endpoint, 'http://127.0.0.1:8880');
    assert.equal(applyTtsJson.probe?.ok, true);

    const deadTts = await fetch(`${base}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'openai-tts', endpoint: 'http://127.0.0.1:19999' }),
    }).then(r => r.json());
    assert.equal(deadTts.ready, false, 'unreachable loopback TTS endpoint must report ready: false');
    const stAfterDead = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(stAfterDead.tts.ready, false);
    assert.equal(stAfterDead.optional.ttsReady, false);
    await fetch(`${base}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'openai-tts', endpoint: 'http://127.0.0.1:8880', model: 'kokoro', defaultVoice: 'af_heart' }),
    });

    const applyPaint = await fetch(`${base}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'painter', provider: 'sd-webui', endpoint: 'http://127.0.0.1:7860', remoteModel: 'z-image-turbo.safetensors', unloadLlm: false }),
    });
    assert.equal(applyPaint.status, 200);
    const savedDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedDisk.kcpp.port, 11434, 'apply-addon must leave kcpp untouched on disk');
    assert.equal(savedDisk.tts.endpoint, 'http://127.0.0.1:8880');
    assert.equal(savedDisk.tts.apiKey, undefined);
    assert.equal(savedDisk.painter.endpoint, 'http://127.0.0.1:7860');
    assert.equal(savedDisk.painter.apiKey, undefined);
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600, 'config.local.json written by apply-addon must stay 0600');
    }

    // Download status & strict allowlist / Try guards
    const dlIdle = await fetch(`${base}/api/setup/download`).then(r => r.json());
    assert.equal(dlIdle.ok, true);
    assert.equal(dlIdle.download.state, 'idle');

    const dlBadTarget = await fetch(`${base}/api/setup/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'arbitrary-url' }),
    });
    assert.equal(dlBadTarget.status, 400);

    const dlBadModel = await fetch(`${base}/api/setup/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'model', modelId: 'untrusted-model-xyz' }),
    });
    assert.equal(dlBadModel.status, 400);

    const dlTryBlocked = await fetch(`${base}/api/setup/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Depart-Try': '1' },
        body: JSON.stringify({ target: 'koboldcpp' }),
    });
    assert.equal(dlTryBlocked.status, 409);
});

test('installers & CLI --setup: browser vs terminal choice, security hardening, download refresh & concurrency', async (t) => {
    // 1. Strict loopback browser URL allowlist (safe for macOS open / Windows cmd start / Linux xdg-open)
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:8000'), true);
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:8000/'), true);
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:8000/help#setup'), true);
    assert.equal(isAllowedLoopbackBrowserUrl('http://localhost:8010/help?step=voices#setup'), true);
    assert.equal(isAllowedLoopbackBrowserUrl('http://[::1]:8000/help#setup'), true);
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:0/help#setup'), false);
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:65536/help#setup'), false);
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:8000/help#setup&calc.exe'), false);
    assert.equal(isAllowedLoopbackBrowserUrl('http://127.0.0.1:8000/api/shutdown'), false);
    assert.equal(isAllowedLoopbackBrowserUrl('https://evil.example/help#setup'), false);
    assert.equal(isAllowedLoopbackBrowserUrl('file:///etc/passwd'), false);

    // 2. install.ps1 & Install_Depart.bat parity and security hardening checks
    const ps1 = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'install.ps1'), 'utf8');
    assert.match(ps1, /\[switch\]\$Browser/);
    assert.match(ps1, /\[switch\]\$Terminal/);
    assert.match(ps1, /Guided browser installation/);
    assert.match(ps1, /Quick terminal installation/);
    assert.match(ps1, /bin\\depart\.mjs setup --yes --no-download/);
    assert.match(ps1, /bin\\depart\.mjs start --restart --open --setup/);
    assert.match(ps1, /DEPART_REPO_URL must be an https:\/\/ URL/);
    assert.match(ps1, /Refusing to overwrite non-empty folder/);
    assert.match(ps1, /'install\.ps1'/);
    assert.match(ps1, /'uninstall\.ps1'/);
    assert.match(ps1, /\[Console\]::Error\.WriteLine/);
    assert.match(ps1, /scripts\\Uninstall_Depart\.bat/);
    assert.match(ps1, /Placed uninstaller:/);
    const bat = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'Install_Depart.bat'), 'utf8');
    assert.match(bat, /setlocal DisableDelayedExpansion/);
    assert.match(bat, /depart-install-%RANDOM%-%RANDOM%/);
    assert.match(bat, /\$env:DEPART_TMP_PS1/, 'Install_Depart.bat must pass temp path via env var (no PS single-quote injection)');
    const uninstBat = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'Uninstall_Depart.bat'), 'utf8');
    assert.match(uninstBat, /setlocal DisableDelayedExpansion/);
    assert.match(uninstBat, /%~dp0scripts\\uninstall\.ps1/, 'Uninstall_Depart.bat must support running from root $AppDir');
    assert.match(uninstBat, /%~dp0uninstall\.ps1/, 'Uninstall_Depart.bat must also support running from scripts\\');
    assert.match(uninstBat, /depart-uninstall-%RANDOM%-%RANDOM%/);
    assert.match(uninstBat, /DEPART_DELETE_SELF=1/);
    assert.doesNotMatch(uninstBat, /raw\.githubusercontent\.com/, 'Uninstall_Depart.bat must fail closed instead of silently running remote scripts');
    assert.match(ps1, /Move-DirectorySafe/, 'install.ps1 must handle cross-drive installs cleanly');
    assert.match(ps1, /Expand-ZipSafe/, 'install.ps1 must validate Zip-Slip containment');
    assert.match(ps1, /\$AppDir = \(Get-Location\)\.Path/, 'install.ps1 must resolve relative -Dir');
    const uninstPs1 = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.ps1'), 'utf8');
    assert.match(uninstPs1, /Test-IsReparsePoint/, 'uninstall.ps1 must guard against NTFS junctions/symlinks');
    assert.match(uninstPs1, /StartsWith\(\$appPrefix/, 'uninstall.ps1 must require trailing backslash when matching KoboldCpp process path');

    // 3. install.sh live flag validation, HTTPS/ref guards, and browser vs terminal execution
    if (process.platform !== 'win32') {
        const shPath = path.join(PROJECT_ROOT, 'scripts', 'install.sh');
        const syntax = spawnSync('sh', ['-n', shPath], { encoding: 'utf8' });
        assert.equal(syntax.status, 0, syntax.stderr);

        const help = spawnSync('sh', [shPath, '--help'], { encoding: 'utf8' });
        assert.equal(help.status, 0);
        assert.match(help.stdout, /--browser/);
        assert.match(help.stdout, /--terminal/);

        assert.equal(spawnSync('sh', [shPath, '--browser', '--terminal'], { encoding: 'utf8' }).status, 2);
        assert.equal(spawnSync('sh', [shPath, '--browser', '--no-start'], { encoding: 'utf8' }).status, 2);
        assert.equal(spawnSync('sh', [shPath, '--ref', '../evil'], { encoding: 'utf8' }).status, 2);
        assert.equal(spawnSync('sh', [shPath, '--ref', '-bad'], { encoding: 'utf8' }).status, 2);
        assert.equal(spawnSync('sh', [shPath, '--ref', 'main?x=1'], { encoding: 'utf8' }).status, 2);
        assert.equal(spawnSync('sh', [shPath], { env: { ...process.env, DEPART_REPO_URL: 'http://insecure.example/depart' }, encoding: 'utf8' }).status, 2);
        assert.equal(spawnSync('sh', [shPath], { env: { ...process.env, DEPART_REPO_URL: 'https://user@evil.example/depart' }, encoding: 'utf8' }).status, 2);

        // Live in-place execution with fake node/npm shims verifying exact browser vs terminal CLI calls
        const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-inst-live-'));
        t.after(() => fs.rmSync(fakeRoot, { recursive: true, force: true }));
        fs.mkdirSync(path.join(fakeRoot, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });
        fs.mkdirSync(path.join(fakeRoot, 'shims'), { recursive: true });
        fs.writeFileSync(path.join(fakeRoot, 'package.json'), '{"name":"depart"}\n');
        fs.writeFileSync(path.join(fakeRoot, 'package-lock.json'), '{}\n');
        fs.writeFileSync(path.join(fakeRoot, 'bin', 'depart.mjs'), '#!/usr/bin/env node\n');
        fs.copyFileSync(shPath, path.join(fakeRoot, 'scripts', 'install.sh'));
        const logPath = path.join(fakeRoot, 'calls.log');
        const nodeShim = path.join(fakeRoot, 'shims', 'node');
        const npmShim = path.join(fakeRoot, 'shims', 'npm');
        fs.writeFileSync(nodeShim, `#!/bin/sh
if [ "$1" = "-p" ]; then echo 22; exit 0; fi
if [ "$1" = "-v" ]; then echo v22.0.0; exit 0; fi
printf 'NODE:%s\\n' "$*" >> "${logPath}"
exit 0
`, { mode: 0o755 });
        fs.writeFileSync(npmShim, `#!/bin/sh
printf 'NPM:%s\\n' "$*" >> "${logPath}"
exit 0
`, { mode: 0o755 });

        const runBrowser = spawnSync('sh', [path.join(fakeRoot, 'scripts', 'install.sh'), '--browser', '--no-shortcut'], {
            env: { ...process.env, DEPART_NODE: nodeShim },
            encoding: 'utf8',
        });
        assert.equal(runBrowser.status, 0, runBrowser.stderr);
        const browserCalls = fs.readFileSync(logPath, 'utf8').trim().split('\n');
        assert.ok(browserCalls.includes('NODE:bin/depart.mjs setup --yes --no-download'), `browser mode must prep starter config: ${browserCalls}`);
        assert.ok(browserCalls.includes('NODE:bin/depart.mjs start --restart --open --setup'), `browser mode must launch --open --setup: ${browserCalls}`);
        assert.ok(!browserCalls.some(c => c.includes('doctor')), 'browser mode skips redundant terminal doctor wall');

        fs.writeFileSync(logPath, '');
        const runTerminal = spawnSync('sh', [path.join(fakeRoot, 'scripts', 'install.sh'), '--terminal', '--yes', '--start', '--no-shortcut'], {
            env: { ...process.env, DEPART_NODE: nodeShim },
            encoding: 'utf8',
        });
        assert.equal(runTerminal.status, 0, runTerminal.stderr);
        const termCalls = fs.readFileSync(logPath, 'utf8').trim().split('\n');
        assert.ok(termCalls.includes('NODE:bin/depart.mjs setup --yes'), `terminal mode runs setup: ${termCalls}`);
        assert.ok(termCalls.includes('NODE:bin/depart.mjs doctor'), `terminal mode runs doctor: ${termCalls}`);
        assert.ok(termCalls.includes('NODE:bin/depart.mjs start --restart --open'), `terminal mode launches root URL without --setup: ${termCalls}`);

        // Root uninstaller placement + end-to-end keep-models/data uninstall + full --all uninstall
        const uninstName = process.platform === 'darwin' ? 'Uninstall_Depart.command' : 'Uninstall_Depart.sh';
        const rootUninst = path.join(fakeRoot, uninstName);
        assert.equal(fs.existsSync(rootUninst), true, `install.sh must place root ${uninstName}`);
        assert.equal((fs.statSync(rootUninst).mode & 0o111) !== 0, true, `${uninstName} must be executable`);
        fs.copyFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.sh'), path.join(fakeRoot, 'scripts', 'uninstall.sh'));
        fs.mkdirSync(path.join(fakeRoot, 'models', 'kcpp-tmp'), { recursive: true });
        fs.writeFileSync(path.join(fakeRoot, 'models', 'story.gguf'), 'GGUF-KEEP');
        fs.writeFileSync(path.join(fakeRoot, 'models', '.kcpp-password'), 'secret');
        fs.writeFileSync(path.join(fakeRoot, 'models', 'koboldcpp-mac-arm64'), 'bin');
        fs.mkdirSync(path.join(fakeRoot, 'data'), { recursive: true });
        fs.writeFileSync(path.join(fakeRoot, 'data', 'story.jsonl'), '{"ok":1}\n');
        fs.writeFileSync(path.join(fakeRoot, 'config.local.json'), '{"port":8000}\n');

        const runUninstKeep = spawnSync(rootUninst, ['--yes'], {
            env: { ...process.env, DEPART_NODE: nodeShim, HOME: path.join(fakeRoot, 'empty-home') },
            encoding: 'utf8',
        });
        assert.equal(runUninstKeep.status, 0, runUninstKeep.stderr || runUninstKeep.stdout);
        assert.equal(fs.existsSync(rootUninst), false, 'root uninstaller must clean itself up');
        assert.equal(fs.existsSync(path.join(fakeRoot, 'scripts')), false, 'scripts/ must be removed');
        assert.equal(fs.existsSync(path.join(fakeRoot, 'package.json')), false, 'package.json must be removed');
        assert.equal(fs.existsSync(path.join(fakeRoot, 'config.local.json')), false, 'config.local.json must be removed on --yes');
        assert.equal(fs.existsSync(path.join(fakeRoot, 'models', 'kcpp-tmp')), false, 'kcpp-tmp must be cleaned from models/');
        assert.equal(fs.existsSync(path.join(fakeRoot, 'models', '.kcpp-password')), false, '.kcpp-password must be cleaned');
        assert.equal(fs.existsSync(path.join(fakeRoot, 'models', 'koboldcpp-mac-arm64')), false, 'koboldcpp binary must be cleaned');
        assert.equal(fs.readFileSync(path.join(fakeRoot, 'models', 'story.gguf'), 'utf8'), 'GGUF-KEEP', 'user .gguf must be preserved by default');
        assert.equal(fs.readFileSync(path.join(fakeRoot, 'data', 'story.jsonl'), 'utf8'), '{"ok":1}\n', 'user stories must be preserved by default');

        // Full --all removal via root uninstaller removes the entire directory cleanly
        const fullDir = path.join(fakeRoot, 'full-remove-app');
        fs.mkdirSync(path.join(fullDir, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(fullDir, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(fullDir, 'package.json'), '{"name":"depart"}\n');
        fs.writeFileSync(path.join(fullDir, 'package-lock.json'), '{}\n');
        fs.writeFileSync(path.join(fullDir, 'bin', 'depart.mjs'), '#!/usr/bin/env node\n');
        fs.copyFileSync(shPath, path.join(fullDir, 'scripts', 'install.sh'));
        fs.copyFileSync(path.join(PROJECT_ROOT, 'scripts', 'uninstall.sh'), path.join(fullDir, 'scripts', 'uninstall.sh'));
        const instFull = spawnSync('sh', [path.join(fullDir, 'scripts', 'install.sh'), '--terminal', '--yes', '--no-start', '--no-shortcut'], {
            env: { ...process.env, DEPART_NODE: nodeShim },
            encoding: 'utf8',
        });
        assert.equal(instFull.status, 0, instFull.stderr);
        const fullUninst = path.join(fullDir, uninstName);
        assert.equal(fs.existsSync(fullUninst), true);
        fs.writeFileSync(path.join(fullDir, 'models', 'drop-me.gguf'), 'GGUF');
        const runUninstAll = spawnSync(fullUninst, ['--all', '--yes'], {
            env: { ...process.env, DEPART_NODE: nodeShim, HOME: path.join(fakeRoot, 'empty-home') },
            encoding: 'utf8',
        });
        assert.equal(runUninstAll.status, 0, runUninstAll.stderr || runUninstAll.stdout);
        assert.equal(fs.existsSync(fullDir), false, '--all uninstall must remove the entire root folder cleanly');
    }

    // 4. downloadToModelsDir symlink clobber protection
    if (process.platform !== 'win32') {
        const symTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-dl-sym-'));
        t.after(() => fs.rmSync(symTmp, { recursive: true, force: true }));
        const victim = path.join(symTmp, 'victim.txt');
        const modelsDir = path.join(symTmp, 'models');
        fs.mkdirSync(modelsDir, { recursive: true });
        fs.writeFileSync(victim, 'DO-NOT-OVERWRITE');
        fs.symlinkSync(victim, path.join(modelsDir, 'sample.gguf.part'));
        await assert.rejects(
            () => downloadToModelsDir({
                url: 'https://huggingface.co/test/repo/resolve/main/sample.gguf',
                modelsDir,
                filename: 'sample.gguf',
                scope: 'huggingface',
                kind: 'gguf',
                fetchImpl: async () => new Response(Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(2048)]), { status: 200 }),
            }),
            /symlink|non-regular/i,
        );
        assert.equal(fs.readFileSync(victim, 'utf8'), 'DO-NOT-OVERWRITE', 'symlink target must remain untouched');
    }

    // 5. Browser /api/setup/download immediately updates kcppBinaryFound & blocks mid-download modelsDir swap
    const dlTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-browser-dl-'));
    t.after(() => fs.rmSync(dlTmp, { recursive: true, force: true }));
    const dlModelsDir = path.join(dlTmp, 'models');
    const altModelsDir = path.join(dlTmp, 'models-alt');
    fs.mkdirSync(dlModelsDir, { recursive: true });
    fs.mkdirSync(altModelsDir, { recursive: true });
    const cfgPath = path.join(dlTmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        modelsDir: dlModelsDir,
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59997 },
    }, null, 2) + '\n', { mode: 0o600 });

    const assetName = process.platform === 'win32'
        ? 'koboldcpp_nocuda.exe'
        : (process.platform === 'darwin' ? 'koboldcpp-mac-arm64' : 'koboldcpp-linux-x64-nocuda');
    const magic = process.platform === 'win32'
        ? Buffer.from([0x4d, 0x5a, 0x90, 0x00])
        : (process.platform === 'darwin' ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe]) : Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const fakeBin = Buffer.concat([magic, Buffer.alloc(2048, 0x11)]);

    let releaseDownload;
    const downloadGate = new Promise((r) => { releaseDownload = r; });
    const mockFetch = async (url) => {
        const s = String(url);
        if (s.includes('api.github.com/repos/LostRuins/koboldcpp/releases/latest')) {
            return new Response(JSON.stringify({
                tag_name: 'v1.99',
                assets: [{
                    name: assetName,
                    browser_download_url: `https://github.com/LostRuins/koboldcpp/releases/download/v1.99/${assetName}`,
                    digest: `sha256:${createHash('sha256').update(fakeBin).digest('hex')}`,
                }],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (s.includes(`/${assetName}`)) {
            await downloadGate;
            return new Response(fakeBin, {
                status: 200,
                headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fakeBin.length) },
            });
        }
        throw new Error('offline');
    };

    const srv = await createDepartServer({
        port: 0,
        dataRoot: path.join(dlTmp, 'data'),
        configPath: cfgPath,
        modelsDir: dlModelsDir,
        disableRelay: true,
        disableTidy: true,
        setupFetch: mockFetch,
        log: () => {},
        relayLog: () => {},
    });
    t.after(async () => { await srv.close().catch(() => {}); });
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    const beforeStatus = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(beforeStatus.localFiles.kcppBinaryFound, false, 'empty modelsDir starts with kcppBinaryFound=false');

    const startDl = await fetch(`${base}/api/setup/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'koboldcpp' }),
    });
    assert.equal(startDl.status, 202);

    // While download is running, changing modelsDir must fail closed with 409, while addon step still succeeds
    const swapMidDl = await fetch(`${base}/api/setup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend: 'koboldcpp', host: '127.0.0.1', port: 59997, modelsDir: altModelsDir }),
    });
    assert.equal(swapMidDl.status, 409, 'must refuse changing modelsDir while download is active');

    const addonMidDl = await fetch(`${base}/api/setup/apply-addon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'tts', backend: 'none' }),
    });
    assert.equal(addonMidDl.status, 200, 'optional add-on configuration must remain usable during download');

    // Release download and confirm kcppBinaryFound flips to true immediately without restarting server
    releaseDownload();
    let dlState = null;
    for (let i = 0; i < 60; i++) {
        dlState = (await fetch(`${base}/api/setup/download`).then(r => r.json())).download;
        if (dlState.state !== 'running') break;
        await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(dlState?.state, 'done', `download should finish cleanly, got ${JSON.stringify(dlState)}`);

    const afterStatus = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(afterStatus.localFiles.kcppBinaryFound, true, 'GET /api/setup/status must report kcppBinaryFound=true immediately after download');

    // start-engine returns 400 when .gguf model is missing, 409 during active Try, and 202->ready once model exists
    const noGgufRes = await fetch(`${base}/api/setup/start-engine`, { method: 'POST' });
    assert.equal(noGgufRes.status, 400, 'start-engine must fail cleanly when no .gguf exists');

    const tryBlockedRes = await fetch(`${base}/api/setup/start-engine`, {
        method: 'POST',
        headers: { 'X-Depart-Try': '1' },
    });
    assert.equal(tryBlockedRes.status, 409, 'start-engine must block during active Try');
});

test('recovery classification & POST /api/setup/start-engine: offline vs auth vs admin + managed browser launch', async (t) => {
    const { describeRecoveryStatus } = await import('../shared/lib/engine-status.js');
    const { waitForGuard } = await import('../server/relay/try-guard.mjs');

    // 1. Plain-English status descriptions never expose cryptic "Try privacy recovery (backend)" jargon
    for (const reason of ['offline', 'auth', 'admin', 'occupied', 'checking', 'cleanup', 'backend']) {
        const desc = describeRecoveryStatus(reason);
        assert.ok(desc.message.length > 10, `reason ${reason} must have message`);
        assert.doesNotMatch(desc.message, /Try privacy recovery/i, `reason ${reason} must use plain English`);
    }
    assert.equal(describeRecoveryStatus('offline').offline, true);
    assert.equal(describeRecoveryStatus('checking').transient, true);

    // 2. waitForGuard classifies unreachable loopback port as 'offline' (not 'backend')
    const reported = [];
    const ac = new AbortController();
    const waitPromise = waitForGuard(59993, () => 'secret-admin', (r) => {
        reported.push(r);
        ac.abort();
    }, ac.signal, async () => false);
    await waitPromise;
    assert.equal(reported[0], 'offline', `unreachable port must report offline, got ${JSON.stringify(reported)}`);

    // 3. POST /api/setup/start-engine spawns via trusted launcher and tracks starting -> ready
    const engTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-start-engine-'));
    t.after(() => fs.rmSync(engTmp, { recursive: true, force: true }));
    const modelsDir = path.join(engTmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const fakeBin = path.join(modelsDir, process.platform === 'win32' ? 'koboldcpp.exe' : 'koboldcpp-mac-arm64');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n');
    fs.chmodSync(fakeBin, 0o755);
    const fakeGguf = path.join(modelsDir, 'starter.gguf');
    fs.writeFileSync(fakeGguf, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(64, 0)]));
    const cfgPath = path.join(engTmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        modelsDir,
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59992, binary: fakeBin, defaultModel: fakeGguf },
    }, null, 2));

    let kcppOnline = false;
    let spawnCalls = 0;
    const srv = await createDepartServer({
        port: 0,
        dataRoot: path.join(engTmp, 'data'),
        configPath: cfgPath,
        modelsDir,
        disableRelay: true,
        disableTidy: true,
        setupProbeTargets: [],
        setupFetch: async (url) => {
            if (kcppOnline && String(url).includes('127.0.0.1:59992/api/v1/model')) {
                return new Response(JSON.stringify({ result: 'koboldcpp/starter' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            throw new Error('ECONNREFUSED');
        },
        launchKoboldImpl: (_cfg, opts) => {
            spawnCalls++;
            setTimeout(() => { kcppOnline = true; }, 80);
            return {
                proc: { once() {} },
                modelPath: opts.gguf,
                modelBase: path.basename(opts.gguf),
                logStartOffset: 0,
                detached: true,
                apiPassword: '',
                adminPassword: '',
            };
        },
        log: () => {},
        relayLog: () => {},
    });
    t.after(async () => { await srv.close().catch(() => {}); });
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    const startRes = await fetch(`${base}/api/setup/start-engine`, { method: 'POST' });
    assert.equal(startRes.status, 202);
    const startJson = await startRes.json();
    assert.equal(startJson.engineLaunch.state, 'starting');
    assert.equal(spawnCalls, 1);

    // Second call while starting is idempotent (never double-spawns)
    const dupRes = await fetch(`${base}/api/setup/start-engine`, { method: 'POST' });
    assert.equal(dupRes.status, 202);
    assert.equal(spawnCalls, 1);

    // Wait for readiness poll to flip engineLaunch.state -> 'ready'
    let st = null;
    for (let i = 0; i < 40; i++) {
        st = await fetch(`${base}/api/setup/status`).then(r => r.json());
        if (st.engineLaunch?.state === 'ready') break;
        await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(st?.engineLaunch?.state, 'ready', `engineLaunch must become ready, got ${JSON.stringify(st?.engineLaunch)}`);
});

test('AI downloads are checked against the checksum the publisher provides', async (t) => {
    const { downloadKoboldCpp } = await import('../server/cli/download-ai.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-dl-sha-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sha = buf => createHash('sha256').update(buf).digest('hex');
    const onProgress = () => {};

    // KoboldCpp: GitHub's asset digest is required, well formed, and must match.
    const exe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(2048, 0x11)]);
    const kobold = (digest) => downloadKoboldCpp({
        modelsDir: dir, platform: 'win32', arch: 'x64', hasNvidia: false, onProgress,
        fetchImpl: async url => (String(url).includes('api.github.com')
            ? new Response(JSON.stringify({
                tag_name: 'v1',
                assets: [{ name: 'koboldcpp-nocuda.exe', browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1/koboldcpp-nocuda.exe', digest }],
            }))
            : new Response(exe, { status: 200 })),
    });
    const exePath = path.join(dir, 'koboldcpp-nocuda.exe');
    for (const digest of [undefined, null, '', sha(exe), 'sha256:', 'sha256:abc', `sha256:${'g'.repeat(64)}`, `sha512:${sha(exe)}`, `sha256:${sha(exe)}00`]) {
        await assert.rejects(() => kobold(digest), /no published SHA-256/, String(digest));
    }
    await assert.rejects(() => kobold(`sha256:${'0'.repeat(64)}`), /Checksum mismatch/);
    assert.equal(fs.existsSync(exePath), false, 'an unverified program is never left in place');
    const engine = await kobold(`sha256:${sha(exe)}`);
    assert.equal(engine.ok, true);
    assert.equal(engine.verified, true);
    assert.deepEqual(fs.readFileSync(exePath), exe);

    // Hugging Face: only the checksum on huggingface.co's own redirect counts.
    const gguf = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2048, 0x2a)]);
    const swapped = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(2048, 0x66)]);
    const model = (filename, { etag = sha(gguf), body = gguf, cdnEtag = '', cdn = null, report = onProgress } = {}) => downloadToModelsDir({
        url: `https://huggingface.co/a/b/resolve/main/${filename}`,
        modelsDir: dir, filename, scope: 'huggingface', kind: 'gguf', resume: true, onProgress: report,
        fetchImpl: async (url, init) => {
            const range = init.headers?.Range || '';
            if (String(url).startsWith('https://huggingface.co/')) {
                return new Response(null, { status: 302, headers: { location: 'https://us.aws.cdn.hf.co/blob', ...(etag ? { 'x-linked-etag': `"${etag}"` } : {}) } });
            }
            if (cdn) return cdn(range);
            const start = Number(/bytes=(\d+)-/.exec(range)?.[1] || 0);
            return new Response(body.subarray(start), { status: start ? 206 : 200, headers: cdnEtag ? { 'x-linked-etag': `"${cdnEtag}"` } : {} });
        },
    });
    const part = name => path.join(dir, `${name}.part`);
    await assert.rejects(() => model('bad.gguf', { etag: '0'.repeat(64) }), /Checksum mismatch/);
    assert.equal((await model('good.gguf')).verified, true);
    await assert.rejects(() => model('swapped.gguf', { body: swapped, cdnEtag: sha(swapped) }), /Checksum mismatch/, 'a CDN cannot vouch for a file it swapped');
    assert.equal((await model('cdn-lies.gguf', { cdnEtag: sha(swapped) })).verified, true, 'a wrong CDN checksum is ignored');
    assert.equal((await model('no-digest.gguf', { etag: '', cdnEtag: sha(swapped) })).verified, false, 'no published checksum still downloads, marked unverified');

    // A resumed download checks the bytes from the earlier session too, and says so.
    const seen = [];
    fs.writeFileSync(part('part.gguf'), gguf.subarray(0, 1000));
    const resumed = await model('part.gguf', { report: p => seen.push(p) });
    assert.deepEqual([resumed.resumed, resumed.verified], [true, true]);
    assert.equal(seen.at(-1).verifying, true);
    fs.writeFileSync(part('corrupt.gguf'), Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(996, 0x00)]));
    await assert.rejects(() => model('corrupt.gguf'), /Checksum mismatch/);
    assert.equal(fs.existsSync(part('corrupt.gguf')), false, 'a bad partial file is removed, so the next try starts clean');

    // HTTP 416: the partial file is stale, so start again from byte 0 and release the refused response.
    let released = false;
    const ranges = [];
    fs.writeFileSync(part('stale.gguf'), Buffer.alloc(4000, 0x01));
    const restarted = await model('stale.gguf', {
        cdn: (range) => {
            ranges.push(range);
            return range
                ? new Response(new ReadableStream({ cancel() { released = true; } }), { status: 416 })
                : new Response(gguf, { status: 200 });
        },
    });
    assert.deepEqual(ranges, ['bytes=4000-', '']);
    assert.equal(released, true);
    assert.deepEqual([restarted.resumed, restarted.verified], [false, true]);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'stale.gguf')), gguf);

    // HTTP 200 to a Range request: the server sent the whole file, so replace the partial one.
    fs.writeFileSync(part('whole.gguf'), gguf.subarray(0, 1000));
    const whole = await model('whole.gguf', { cdn: () => new Response(gguf, { status: 200 }) });
    assert.deepEqual([whole.resumed, whole.verified], [false, true]);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'whole.gguf')), gguf);
});

test('Setup shows when a resumed download is being checked rather than downloaded', async () => {
    const { renderDownloadBanner } = await import('../web/js/help-views.js');
    const running = { state: 'running', label: 'Qwen3-8B', received: 10, total: 10, pct: 100 };
    assert.match(String(renderDownloadBanner(running)), /Downloading Qwen3-8B/);
    assert.match(String(renderDownloadBanner({ ...running, verifying: true })), /Checking Qwen3-8B/);
});

test('C3 download integrity: unsupported platform/arch refusal and downloadRecommendedModel SHA-256 verification', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-c3-dl-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sha = buf => createHash('sha256').update(buf).digest('hex');
    const onProgress = () => {};

    // 1. downloadKoboldCpp refuses unsupported platform/arch cleanly (download-ai.mjs:474-480)
    const releasePayload = {
        tag_name: 'v1.99',
        assets: [{
            name: 'koboldcpp-mac-arm64',
            browser_download_url: 'https://github.com/LostRuins/koboldcpp/releases/download/v1.99/koboldcpp-mac-arm64',
            digest: `sha256:${'a'.repeat(64)}`,
        }],
    };
    const unsupportedOs = await downloadKoboldCpp({
        modelsDir: dir,
        platform: 'freebsd',
        arch: 'riscv64',
        hasNvidia: false,
        onProgress,
        fetchImpl: async () => new Response(JSON.stringify(releasePayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(unsupportedOs.ok, false);
    assert.equal(unsupportedOs.unsupported, true);
    assert.equal(unsupportedOs.tag, 'v1.99');
    assert.match(unsupportedOs.reason, /No prebuilt KoboldCpp binary in release v1\.99 for freebsd\/riscv64/);

    const missingArchAsset = await downloadKoboldCpp({
        modelsDir: dir,
        platform: 'darwin',
        arch: 'x64',
        hasNvidia: false,
        onProgress,
        fetchImpl: async () => new Response(JSON.stringify(releasePayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(missingArchAsset.ok, false);
    assert.equal(missingArchAsset.unsupported, true);
    assert.match(missingArchAsset.reason, /darwin\/x64/);

    await assert.rejects(
        () => downloadKoboldCpp({
            modelsDir: dir,
            platform: 'darwin',
            arch: 'arm64',
            hasNvidia: false,
            onProgress,
            fetchImpl: async () => new Response('upstream unavailable', { status: 503 }),
        }),
        /Could not query KoboldCpp releases \(HTTP 503\)/,
    );

    // 2. downloadRecommendedModel validates model config and verifies SHA-256 via local mock HTTP server (download-ai.mjs:509-530)
    await assert.rejects(
        () => downloadRecommendedModel({ model: { id: 'no-hf', label: 'No HF Model' }, modelsDir: dir, onProgress }),
        /does not have a single-file GGUF download configured/,
    );
    await assert.rejects(
        () => downloadRecommendedModel({ model: { id: 'repo-only', hfRepo: 'org/starter' }, modelsDir: dir, onProgress }),
        /does not have a single-file GGUF download configured/,
    );

    const ggufPayload = Buffer.concat([Buffer.from('GGUF', 'ascii'), Buffer.alloc(4096, 0x3b)]);
    const validSha = sha(ggufPayload);
    let servedEtag = validSha;
    const mockHttp = http.createServer((req, res) => {
        if (req.url === '/org/starter-gguf/resolve/main/Q4_K_M/starter%20model.gguf'
            || req.url === '/org/starter-gguf/resolve/main/Q4_K_M/bad-sha.gguf') {
            res.writeHead(302, {
                Location: 'https://cdn-lfs.hf.co/blobs/starter.gguf',
                'x-linked-etag': `"${servedEtag}"`,
            });
            res.end();
            return;
        }
        if (req.url === '/blobs/starter.gguf') {
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(ggufPayload.length),
            });
            res.end(ggufPayload);
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(r => mockHttp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => {
        mockHttp.close(() => r());
        mockHttp.closeAllConnections?.();
    }));
    const mockPort = mockHttp.address().port;

    const seenUrls = [];
    const routedFetch = async (rawUrl, init) => {
        seenUrls.push(String(rawUrl));
        const u = new URL(rawUrl);
        assert.equal(u.protocol, 'https:');
        assert.ok(u.hostname === 'huggingface.co' || u.hostname === 'cdn-lfs.hf.co', `unexpected host ${u.hostname}`);
        return fetch(`http://127.0.0.1:${mockPort}${u.pathname}${u.search}`, {
            method: init?.method || 'GET',
            headers: init?.headers,
            redirect: 'manual',
            signal: init?.signal,
        });
    };

    const okModel = await downloadRecommendedModel({
        model: {
            id: 'starter-q4',
            label: 'Starter Q4',
            hfRepo: 'org/starter-gguf',
            hfFile: 'Q4_K_M/starter model.gguf',
        },
        modelsDir: dir,
        fetchImpl: routedFetch,
        onProgress,
    });
    assert.equal(okModel.verified, true);
    assert.equal(okModel.filename, 'starter model.gguf');
    assert.equal(okModel.sizeBytes, ggufPayload.length);
    assert.deepEqual(seenUrls, [
        'https://huggingface.co/org/starter-gguf/resolve/main/Q4_K_M/starter%20model.gguf',
        'https://cdn-lfs.hf.co/blobs/starter.gguf',
    ]);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'starter model.gguf')), ggufPayload);

    // Mismatched SHA-256 on downloadRecommendedModel rejects and cleans up .part (also covers fallback label)
    servedEtag = '0'.repeat(64);
    await assert.rejects(
        () => downloadRecommendedModel({
            model: {
                id: 'starter-bad',
                hfRepo: 'org/starter-gguf',
                hfFile: 'Q4_K_M/bad-sha.gguf',
            },
            modelsDir: dir,
            fetchImpl: routedFetch,
            onProgress,
        }),
        /Checksum mismatch/,
    );
    assert.equal(fs.existsSync(path.join(dir, 'bad-sha.gguf')), false);
    assert.equal(fs.existsSync(path.join(dir, 'bad-sha.gguf.part')), false);
});

test('E1 setup voice preview overflow: Content-Length cap, >2 MiB chunked overflow, mid-stream error, and fallback', async () => {
    const TWO_MIB = 2 * 1024 * 1024;

    // 1. Oversized Content-Length header pre-rejects and cancels body stream
    let cancelledCl = false;
    const clOver = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => new Response(
            new ReadableStream({ cancel() { cancelledCl = true; } }),
            { status: 200, headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(TWO_MIB + 1) } },
        ),
    });
    assert.equal(clOver.ok, false);
    assert.equal(clOver.status, 502);
    assert.equal(clOver.error, 'Voice preview exceeded size limit.');
    assert.equal(cancelledCl, true);

    // 2. Chunked stream without Content-Length exceeding 2 MiB cancels reader and returns 502
    let cancelledChunked = false;
    let chunksPulled = 0;
    const chunkedOver = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => new Response(
            new ReadableStream({
                pull(controller) {
                    chunksPulled++;
                    controller.enqueue(new Uint8Array(512 * 1024));
                },
                cancel() { cancelledChunked = true; },
            }),
            { status: 200, headers: { 'Content-Type': 'audio/wav' } },
        ),
    });
    assert.equal(chunkedOver.ok, false);
    assert.equal(chunkedOver.status, 502);
    assert.equal(chunkedOver.error, 'Voice preview exceeded size limit.');
    assert.equal(cancelledChunked, true);
    assert.ok(chunksPulled >= 5 && chunksPulled <= 6, `expected early abort near 2 MiB, pulled ${chunksPulled} chunks`);

    // 3. Mid-stream read error releases reader lock and returns 502 interrupted error
    let reads = 0;
    let lockReleased = false;
    const midStreamErr = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'audio/wav' }),
            body: {
                getReader() {
                    return {
                        async read() {
                            reads++;
                            if (reads === 1) return { done: false, value: Buffer.from('RIFF\x24\x00\x00\x00WAVE') };
                            throw new Error('simulated mid-stream read error');
                        },
                        async cancel() {},
                        releaseLock() { lockReleased = true; },
                    };
                },
            },
        }),
    });
    assert.equal(midStreamErr.ok, false);
    assert.equal(midStreamErr.status, 502);
    assert.equal(midStreamErr.error, 'Voice preview timed out or was interrupted.');
    assert.equal(lockReleased, true);

    // 4. Non-stream response (no getReader) exceeding 2 MiB returns 502 size limit
    const arrayBufOver = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Type': 'audio/wav' }),
            body: null,
            async arrayBuffer() { return new ArrayBuffer(TWO_MIB + 1); },
        }),
    });
    assert.equal(arrayBufOver.ok, false);
    assert.equal(arrayBufOver.status, 502);
    assert.equal(arrayBufOver.error, 'Voice preview exceeded size limit.');

    // 5. Validation, network failure, and non-2xx upstream status errors
    const emptyVoice = await previewLocalTtsVoice({ endpoint: 'http://127.0.0.1:8880', voice: '   ' });
    assert.equal(emptyVoice.ok, false);
    assert.equal(emptyVoice.status, 400);

    const netErr = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.status, 502);

    const authErr = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });
    assert.equal(authErr.ok, false);
    assert.equal(authErr.status, 502);
    assert.match(authErr.error, /API key/);

    const upstreamErr = await previewLocalTtsVoice({
        endpoint: 'http://127.0.0.1:8880',
        voice: 'af_heart',
        fetchImpl: async () => new Response('Server error', { status: 500 }),
    });
    assert.equal(upstreamErr.ok, false);
    assert.equal(upstreamErr.status, 502);
    assert.match(upstreamErr.error, /HTTP 500/);
});

test('B-SETUP-4: readOrCreateSecretFile and callers fail closed on symlinks and preserve secret semantics', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-bsetup4-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const { spawnManagedKoboldCpp } = await import('../server/kcpp-launcher.mjs');
    const { readOrCreateSecret } = await import('../server/cli/prompts.mjs');
    const util = await import('../server/util.mjs');

    // 1. spawnManagedKoboldCpp MUST fail closed when passwordFile or adminPasswordFile is a symlink (never clobber it)
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const fakeGguf = path.join(modelsDir, 'starter.gguf');
    fs.writeFileSync(fakeGguf, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(32, 0)]));
    const outsideTarget = path.join(tmp, 'outside-secret.txt');
    fs.writeFileSync(outsideTarget, 'outside-do-not-read\n', { mode: 0o600 });

    const symApiPw = path.join(modelsDir, '.kcpp-password');
    fs.symlinkSync(outsideTarget, symApiPw);
    const normalAdminPw = path.join(modelsDir, '.kcpp-admin-password');
    fs.writeFileSync(normalAdminPw, 'existing-admin-secret\n', { mode: 0o600 });

    const baseCfg = {
        dataRoot: path.join(tmp, 'data'),
        modelsDir,
        logFile: path.join(tmp, 'depart.log'),
        kcpp: {
            binary: path.join(tmp, 'nonexistent-kcpp-bin'),
            adminDir: path.join(modelsDir, 'kcpp-admin'),
            adminPasswordFile: normalAdminPw,
            passwordFile: symApiPw,
            apiKey: '',
            contextSize: 8192,
            gpuLayers: 0,
            threads: 2,
            port: 59990,
            host: '127.0.0.1',
            batchSize: 512,
            defaultGenAmt: 256,
            useMlock: false,
        },
    };

    let leakedProc = null;
    try {
        assert.throws(() => {
            const res = spawnManagedKoboldCpp(baseCfg, { gguf: fakeGguf, detach: false });
            leakedProc = res?.proc || null;
            leakedProc?.once?.('error', () => {});
        }, /non-regular or symlinked/i, 'spawnManagedKoboldCpp must refuse symlinked passwordFile');
    } finally {
        try { leakedProc?.kill?.('SIGKILL'); } catch { /* ignore */ }
    }
    assert.equal(fs.lstatSync(symApiPw).isSymbolicLink(), true, 'symlinked passwordFile must remain untouched');
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'outside-do-not-read\n', 'symlink target must remain untouched');

    // Dangling symlink on adminPasswordFile must also be refused fail-closed
    const symAdminPw = path.join(modelsDir, '.kcpp-admin-dangling');
    fs.symlinkSync(path.join(tmp, 'does-not-exist.txt'), symAdminPw);
    leakedProc = null;
    try {
        assert.throws(() => {
            const res = spawnManagedKoboldCpp(
                { ...baseCfg, kcpp: { ...baseCfg.kcpp, adminPasswordFile: symAdminPw, passwordFile: normalAdminPw } },
                { gguf: fakeGguf, detach: false },
            );
            leakedProc = res?.proc || null;
            leakedProc?.once?.('error', () => {});
        }, /non-regular or symlinked/i, 'spawnManagedKoboldCpp must refuse dangling symlink adminPasswordFile');
    } finally {
        try { leakedProc?.kill?.('SIGKILL'); } catch { /* ignore */ }
    }
    assert.equal(fs.lstatSync(symAdminPw).isSymbolicLink(), true, 'dangling symlink must not be clobbered');
    assert.equal(fs.existsSync(path.join(tmp, 'does-not-exist.txt')), false, 'dangling symlink target must not be created');

    // 2. Unified readOrCreateSecretFile exported from server/util.mjs
    assert.equal(typeof util.readOrCreateSecretFile, 'function', 'server/util.mjs must export readOrCreateSecretFile');

    const freshPath = path.join(tmp, 'nested', 'secret-hex');
    const createdHex = util.readOrCreateSecretFile(freshPath);
    assert.match(createdHex, /^[0-9a-f]{48}$/, 'default secret is 24 random bytes as 48-char hex');
    assert.equal(util.readOrCreateSecretFile(freshPath), createdHex, 're-reading returns exact persisted secret');
    if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(freshPath).mode & 0o777, 0o600, 'new secret file must be 0600');
    }

    // Trailing newline and custom bytes/encoding options
    const nlPath = path.join(tmp, 'secret-nl');
    const createdNl = util.readOrCreateSecretFile(nlPath, { bytes: 24, encoding: 'hex', trailingNewline: true });
    assert.equal(fs.readFileSync(nlPath, 'utf8'), `${createdNl}\n`);
    assert.equal(util.readOrCreateSecretFile(nlPath), createdNl);

    const b64Path = path.join(tmp, 'secret-b64');
    const createdB64 = util.readOrCreateSecretFile(b64Path, { bytes: 18, encoding: 'base64' });
    assert.equal(Buffer.from(createdB64, 'base64').length, 18);
    assert.equal(util.readOrCreateSecretFile(b64Path, { bytes: 18, encoding: 'base64' }), createdB64);

    // Empty regular file regenerates cleanly
    const emptyPath = path.join(tmp, 'secret-empty');
    fs.writeFileSync(emptyPath, '   \n', { mode: 0o600 });
    const regen = util.readOrCreateSecretFile(emptyPath);
    assert.match(regen, /^[0-9a-f]{48}$/);
    assert.equal(util.readOrCreateSecretFile(emptyPath), regen);

    // Symlink, dangling symlink, and directory refusal on both readOrCreateSecretFile and readOrCreateSecret
    const dirPath = path.join(tmp, 'secret-dir');
    fs.mkdirSync(dirPath);
    for (const badPath of [symApiPw, symAdminPw, dirPath]) {
        assert.throws(() => util.readOrCreateSecretFile(badPath), /non-regular or symlinked/i);
        assert.throws(() => readOrCreateSecret(badPath), /non-regular or symlinked/i);
    }
});

test('B-SETUP-5: waitForManagedKoboldReady enforces /koboldcpp\\//i identity, exit, abort, timeout, and setup-routes parity', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-bsetup5-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Live POST /api/setup/start-engine must NOT flip to 'ready' on ReadOnly or non-KoboldCpp model responses
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const fakeBin = path.join(modelsDir, process.platform === 'win32' ? 'koboldcpp.exe' : 'koboldcpp-mac-arm64');
    fs.writeFileSync(fakeBin, '#!/bin/sh\n');
    fs.chmodSync(fakeBin, 0o755);
    const fakeGguf = path.join(modelsDir, 'starter.gguf');
    fs.writeFileSync(fakeGguf, Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(64, 0)]));
    const cfgPath = path.join(tmp, 'config.local.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
        modelsDir,
        kcpp: { backend: 'koboldcpp', host: '127.0.0.1', port: 59989, binary: fakeBin, defaultModel: fakeGguf },
    }, null, 2));

    let mode = 'offline';
    let fakeProcListeners = {};
    const srv = await createDepartServer({
        port: 0,
        dataRoot: path.join(tmp, 'data'),
        configPath: cfgPath,
        modelsDir,
        disableRelay: true,
        disableTidy: true,
        setupProbeTargets: [],
        setupFetch: async (url) => {
            if (!String(url).includes('127.0.0.1:59989/api/v1/model')) throw new Error('ECONNREFUSED');
            if (mode === 'offline') throw new Error('ECONNREFUSED');
            if (mode === 'readonly') {
                return new Response(JSON.stringify({ result: 'ReadOnly' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (mode === 'foreign') {
                return new Response(JSON.stringify({ result: 'other-server/llama-8b' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ result: 'koboldcpp/starter' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        },
        launchKoboldImpl: (_cfg, opts) => {
            mode = 'readonly';
            fakeProcListeners = {};
            return {
                proc: {
                    once(ev, fn) { fakeProcListeners[ev] = fn; },
                    off(ev) { delete fakeProcListeners[ev]; },
                },
                modelPath: opts.gguf,
                modelBase: path.basename(opts.gguf),
                logStartOffset: 0,
                detached: true,
                apiPassword: '',
                adminPassword: '',
            };
        },
        log: () => {},
        relayLog: () => {},
    });
    t.after(async () => { await srv.close().catch(() => {}); });
    const port = await srv.listen();
    const base = `http://127.0.0.1:${port}`;

    const startRes = await fetch(`${base}/api/setup/start-engine`, { method: 'POST' });
    assert.equal(startRes.status, 202);

    // Wait briefly while mock returns { result: 'ReadOnly' } -> must stay 'starting'
    await new Promise(r => setTimeout(r, 120));
    const stReadOnly = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(stReadOnly.engineLaunch.state, 'starting', 'ReadOnly response must NOT mark KoboldCpp ready');

    // Switch to non-KoboldCpp model identity -> must still stay 'starting'
    mode = 'foreign';
    await new Promise(r => setTimeout(r, 120));
    const stForeign = await fetch(`${base}/api/setup/status`).then(r => r.json());
    assert.equal(stForeign.engineLaunch.state, 'starting', 'non-koboldcpp/ model identity must NOT mark KoboldCpp ready');

    // Emit early exit -> must transition to 'error' immediately without waiting 180s
    fakeProcListeners.exit?.(1, null);
    let stExited = null;
    for (let i = 0; i < 20; i++) {
        stExited = await fetch(`${base}/api/setup/status`).then(r => r.json());
        if (stExited.engineLaunch?.state === 'error') break;
        await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(stExited?.engineLaunch?.state, 'error', `early process exit must move engineLaunch to error, got ${JSON.stringify(stExited?.engineLaunch)}`);
    assert.match(stExited.engineLaunch.error, /exited before becoming ready/i);

    // 2. Direct unit tests for unified waitForManagedKoboldReady in server/kcpp-launcher.mjs
    const launcher = await import('../server/kcpp-launcher.mjs');
    assert.equal(typeof launcher.waitForManagedKoboldReady, 'function', 'server/kcpp-launcher.mjs must export waitForManagedKoboldReady');

    const { EventEmitter } = await import('node:events');
    const logPath = path.join(tmp, 'kcpp.log');
    fs.writeFileSync(logPath, 'Welcome to KoboldCpp\nStarting Kobold API\n');

    // 2a. Ignores non-koboldcpp/ identities and resolves when koboldcpp/ appears
    const responses = [
        { ok: true, activeModel: '' },
        { ok: true, activeModel: 'other/model' },
        { ok: true, activeModel: 'KoboldCpp/Starter-8B' },
    ];
    let probeCalls = 0;
    const progressStages = [];
    const okRes = await launcher.waitForManagedKoboldReady({ kcpp: { host: '127.0.0.1', port: 59989 } }, {
        proc: new EventEmitter(),
        logFile: logPath,
        logStartOffset: 0,
        pollIntervalMs: 15,
        timeoutMs: 2000,
        probeImmediate: true,
        probeImpl: async () => responses[Math.min(probeCalls++, responses.length - 1)],
        onProgress: (p) => progressStages.push(p),
    });
    assert.equal(okRes.ready, true);
    assert.equal(okRes.state, 'ready');
    assert.equal(okRes.model, 'KoboldCpp/Starter-8B');
    assert.ok(probeCalls >= 3);
    assert.ok(progressStages.length >= 1);

    // 2b. Early process exit wakes immediately
    const exitProc = new EventEmitter();
    setTimeout(() => exitProc.emit('exit', 137, 'SIGKILL'), 25);
    const exitStart = Date.now();
    const exitRes = await launcher.waitForManagedKoboldReady({ kcpp: { host: '127.0.0.1', port: 59989 } }, {
        proc: exitProc,
        pollIntervalMs: 5000,
        timeoutMs: 10000,
        probeImpl: async () => ({ ok: false, activeModel: '' }),
    });
    assert.equal(exitRes.ready, false);
    assert.equal(exitRes.state, 'exited');
    assert.equal(exitRes.code, 137);
    assert.equal(exitRes.signal, 'SIGKILL');
    assert.ok((Date.now() - exitStart) < 1000, 'exit event must wake poller immediately');

    // 2c. Pre-exited proc detected immediately without waiting
    const deadProc = Object.assign(new EventEmitter(), { exitCode: 2, signalCode: null });
    const deadRes = await launcher.waitForManagedKoboldReady({ kcpp: { host: '127.0.0.1', port: 59989 } }, {
        proc: deadProc,
        pollIntervalMs: 5000,
        timeoutMs: 10000,
        probeImpl: async () => ({ ok: true, activeModel: 'koboldcpp/should-not-run' }),
    });
    assert.equal(deadRes.ready, false);
    assert.equal(deadRes.state, 'exited');
    assert.equal(deadRes.code, 2);

    // 2d. Spawn error wakes immediately
    const errProc = new EventEmitter();
    setTimeout(() => errProc.emit('error', new Error('ENOENT binary')), 20);
    const errRes = await launcher.waitForManagedKoboldReady({ kcpp: { host: '127.0.0.1', port: 59989 } }, {
        proc: errProc,
        pollIntervalMs: 5000,
        timeoutMs: 10000,
        probeImpl: async () => ({ ok: false, activeModel: '' }),
    });
    assert.equal(errRes.ready, false);
    assert.equal(errRes.state, 'spawn-error');
    assert.match(errRes.error.message, /ENOENT binary/);

    // 2e. AbortSignal cancels immediately
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const abortStart = Date.now();
    const abortRes = await launcher.waitForManagedKoboldReady({ kcpp: { host: '127.0.0.1', port: 59989 } }, {
        proc: new EventEmitter(),
        pollIntervalMs: 5000,
        timeoutMs: 10000,
        signal: ac.signal,
        probeImpl: async () => ({ ok: false, activeModel: '' }),
    });
    assert.equal(abortRes.ready, false);
    assert.equal(abortRes.state, 'aborted');
    assert.ok((Date.now() - abortStart) < 1000, 'abort must wake poller immediately');

    // 2f. Timeout returns state: 'timeout'
    const toRes = await launcher.waitForManagedKoboldReady({ kcpp: { host: '127.0.0.1', port: 59989 } }, {
        proc: new EventEmitter(),
        pollIntervalMs: 20,
        timeoutMs: 55,
        probeImpl: async () => ({ ok: true, activeModel: 'ReadOnly' }),
    });
    assert.equal(toRes.ready, false);
    assert.equal(toRes.state, 'timeout');
});

test('B-SETUP-6: static offline fallback version badges in web/{help,guide,about}.html match package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    const expected = `v${pkg.version}`;

    const checks = [
        ['web/help.html', ['aboutFooterVer']],
        ['web/guide.html', ['guideVersion', 'aboutFooterVer']],
        ['web/about.html', ['aboutVersion', 'aboutFooterVer']],
    ];
    for (const [relPath, ids] of checks) {
        const html = fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
        for (const id of ids) {
            const match = new RegExp(`id="${id}"[^>]*>([^<]+)<`).exec(html);
            assert.ok(match, `${relPath} must contain #${id} version badge`);
            assert.equal(match[1].trim(), expected, `${relPath} #${id} static fallback version must match package.json (${expected})`);
        }
    }
});
