/**
 * Cross-platform local AI downloader for Depart CLI setup & installers.
 *
 * Security invariants:
 *   - HTTPS-only with an explicit per-scope host allowlist enforced on every redirect hop.
 *   - Destination filenames are strictly basename-validated and confined inside `modelsDir`.
 *   - Downloads stream to a `.part` file, validate file magic bytes (GGUF / MZ / ELF / Mach-O)
 *     and the publisher's SHA-256 checksum, then atomically rename into place.
 *   - The KoboldCpp program is never installed without a matching checksum.
 *   - Supports HTTP Range resume for large `.gguf` model downloads.
 */
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findInPath, isPathContained, renameAtomicSync, safeChmodSync, safeMkdirSync } from '../platform.mjs';
import { assertTrustedHttpsUrl, fetchTrustedHttps } from '../security/boundary.mjs';

const KOBOLD_DOWNLOAD_ASSETS = JSON.parse(
    fs.readFileSync(new URL('../../scripts/install-manifest.json', import.meta.url), 'utf8'),
).koboldBinaries.downloadAssets;
const KOBOLD_RELEASES_API = 'https://api.github.com/repos/LostRuins/koboldcpp/releases/latest';
const USER_AGENT = 'Depart-Installer/0.1';
const MAX_REDIRECTS = 6;
const MIN_GGUF_BYTES = 1024;
const MIN_BINARY_BYTES = 1024;

const SCOPE_POLICIES = Object.freeze({
    koboldcpp: Object.freeze({
        hosts: Object.freeze(['api.github.com', 'github.com']),
        suffixes: Object.freeze(['.githubusercontent.com']),
        label: 'download',
    }),
    huggingface: Object.freeze({
        hosts: Object.freeze(['huggingface.co']),
        suffixes: Object.freeze(['.huggingface.co', '.hf.co']),
        label: 'download',
    }),
});

/** Validates that a URL is HTTPS on an explicit allowlisted host with no embedded credentials. */
export function isTrustedDownloadUrl(rawUrl, scope) {
    const policy = SCOPE_POLICIES[scope];
    if (!policy) return false;
    try {
        assertTrustedHttpsUrl(rawUrl, policy);
        return true;
    } catch {
        return false;
    }
}

/** Detects whether an NVIDIA GPU / driver is present (used to pick CUDA vs NoCUDA KoboldCpp). */
export function detectNvidiaGpu({
    platform = process.platform,
    env = process.env,
    existsSync = fs.existsSync,
    spawnSyncImpl = spawnSync,
} = {}) {
    if (platform === 'darwin') return false;
    if (platform === 'linux' && existsSync('/dev/nvidia0')) return true;
    const candidates = platform === 'win32'
        ? [
            findInPath(['nvidia-smi.exe'], { platform, env, existsSync }),
            'C:\\Windows\\System32\\nvidia-smi.exe',
            'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
        ].filter(Boolean)
        : [findInPath(['nvidia-smi'], { platform, env, existsSync })].filter(Boolean);

    for (const bin of candidates) {
        if (!existsSync(bin)) continue;
        try {
            const res = spawnSyncImpl(bin, ['-L'], { encoding: 'utf8', timeout: 3000, stdio: 'pipe' });
            if (res && res.status === 0 && /GPU\s+\d+/i.test(String(res.stdout || ''))) {
                return true;
            }
        } catch { /* ignore */ }
    }
    return false;
}

/** Chooses the best official LostRuins/koboldcpp release asset for the host OS/arch/GPU. */
export function pickKoboldAsset(assets, {
    platform = process.platform,
    arch = process.arch,
    hasNvidia = false,
} = {}) {
    if (!Array.isArray(assets) || !assets.length) return null;
    const byName = new Map();
    for (const asset of assets) {
        if (asset && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string') {
            byName.set(asset.name, asset);
        }
    }

    let preferred = [];
    if (platform === 'darwin') {
        preferred = arch === 'arm64' ? KOBOLD_DOWNLOAD_ASSETS.darwin.arm64 : KOBOLD_DOWNLOAD_ASSETS.darwin.x64;
    } else if (platform === 'win32') {
        preferred = hasNvidia ? KOBOLD_DOWNLOAD_ASSETS.win32.nvidia : KOBOLD_DOWNLOAD_ASSETS.win32.default;
    } else if (platform === 'linux') {
        preferred = arch === 'arm64'
            ? KOBOLD_DOWNLOAD_ASSETS.linux.arm64
            : (hasNvidia ? KOBOLD_DOWNLOAD_ASSETS.linux.x64.nvidia : KOBOLD_DOWNLOAD_ASSETS.linux.x64.default);
    }

    for (const name of preferred) {
        const match = byName.get(name);
        if (match) return match;
    }
    return null;
}

/** Validates file header magic bytes to reject truncated or HTML/captive-portal responses. */
export function verifyMagicBytes(filePath, kind, { platform = process.platform } = {}) {
    let st;
    try {
        st = fs.statSync(filePath);
    } catch {
        return { ok: false, reason: 'Downloaded file is missing.' };
    }
    const minBytes = kind === 'gguf' ? MIN_GGUF_BYTES : MIN_BINARY_BYTES;
    if (st.size < minBytes) {
        return { ok: false, reason: `Downloaded file is unexpectedly small (${st.size} bytes).` };
    }

    const head = Buffer.alloc(4);
    const fd = fs.openSync(filePath, 'r');
    try {
        const n = fs.readSync(fd, head, 0, 4, 0);
        if (n < 4) return { ok: false, reason: 'Downloaded file is truncated.' };
    } finally {
        fs.closeSync(fd);
    }

    if (kind === 'gguf') {
        if (head.toString('ascii') === 'GGUF') return { ok: true };
        return { ok: false, reason: 'Downloaded file does not have a valid GGUF header.' };
    }

    if (kind === 'koboldcpp') {
        if (platform === 'win32') {
            if (head[0] === 0x4d && head[1] === 0x5a) return { ok: true };
            return { ok: false, reason: 'Downloaded Windows binary does not have a valid PE (MZ) header.' };
        }
        if (platform === 'linux') {
            if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return { ok: true };
            return { ok: false, reason: 'Downloaded Linux binary does not have a valid ELF header.' };
        }
        if (platform === 'darwin') {
            const hex = head.toString('hex');
            const machO = new Set(['cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'bebafeca']);
            if (machO.has(hex)) return { ok: true };
            return { ok: false, reason: 'Downloaded macOS binary does not have a valid Mach-O header.' };
        }
    }

    return { ok: true };
}

/** Lists existing `.gguf` files in `modelsDir`. */
export function listLocalGgufFiles(modelsDir) {
    if (!modelsDir || !fs.existsSync(modelsDir)) return [];
    try {
        return fs.readdirSync(modelsDir, { withFileTypes: true })
            .filter(ent => ent.isFile() && /\.gguf$/i.test(ent.name))
            .map(ent => ent.name)
            .sort();
    } catch {
        return [];
    }
}

/** Locates an installed `ollama` CLI binary across macOS, Linux, and Windows. */
export function findOllamaBinary({
    platform = process.platform,
    env = process.env,
    existsSync = fs.existsSync,
} = {}) {
    const names = platform === 'win32' ? ['ollama.exe'] : ['ollama'];
    const found = findInPath(names, { platform, env, existsSync });
    if (found) return found;
    if (platform === 'darwin' && existsSync('/Applications/Ollama.app/Contents/Resources/ollama')) {
        return '/Applications/Ollama.app/Contents/Resources/ollama';
    }
    if (platform === 'win32' && env.LOCALAPPDATA) {
        const cand = path.win32.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe');
        if (existsSync(cand)) return cand;
    }
    return '';
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
}

function makeTerminalProgressPrinter(label) {
    const isTty = Boolean(process.stdout.isTTY);
    let lastDraw = 0;
    let lastPct = -1;
    const startedAt = Date.now();
    return ({ received, total, sessionBytes = received, done = false, verifying = false }) => {
        if (verifying) {
            console.log(`  ${label}: checking the whole file (${formatBytes(received)}). This can take a minute...`);
            return;
        }
        const now = Date.now();
        const pct = total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : -1;
        if (!done && now - lastDraw < 250 && pct === lastPct) return;
        lastDraw = now;
        lastPct = pct;

        const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
        const speedMB = (Math.max(0, sessionBytes) / 1048576) / elapsedSec;
        const speedText = `${speedMB.toFixed(1)} MB/s`;
        const sizeText = total > 0 ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received);

        if (isTty) {
            const barWidth = 22;
            const filled = pct >= 0 ? Math.round((pct / 100) * barWidth) : 0;
            const bar = pct >= 0 ? `[${'#'.repeat(filled)}${'-'.repeat(barWidth - filled)}] ${String(pct).padStart(3)}%` : '[downloading]';
            process.stdout.write(`\r  ${label}: ${bar} ${sizeText} (${speedText})   `);
            if (done) process.stdout.write('\n');
        } else if (done) {
            console.log(`  ${label}: downloaded ${sizeText}`);
        }
    };
}

function fetchDownload(initialUrl, {
    scope,
    headers = {},
    onRedirect = null,
    fetchImpl = fetch,
    timeoutMs = 30_000,
} = {}) {
    const policy = SCOPE_POLICIES[scope];
    if (!policy || !isTrustedDownloadUrl(initialUrl, scope)) {
        throw new Error(`Refusing download from untrusted host: ${initialUrl}`);
    }
    return fetchTrustedHttps(initialUrl, {
        policy,
        headers: { 'User-Agent': USER_AGENT, ...headers },
        timeoutMs,
        maxRedirects: MAX_REDIRECTS,
        streaming: true,
        onRedirect,
        fetchImpl,
    });
}

function parseOptionalSha256(etagHeader) {
    const clean = String(etagHeader || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
    return /^[0-9a-f]{64}$/i.test(clean) ? clean.toLowerCase() : '';
}

async function hashFile(hasher, filePath) {
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 })) hasher.update(chunk);
}

function resolveSafeDest(modelsDir, filename) {
    const cleanName = String(filename || '').trim();
    if (!cleanName || cleanName !== path.basename(cleanName) || cleanName === '.' || cleanName === '..') {
        throw new Error(`Invalid download filename: "${filename}"`);
    }
    const resolvedDir = path.resolve(modelsDir);
    const destPath = path.resolve(resolvedDir, cleanName);
    if (!isPathContained(resolvedDir, destPath)) {
        throw new Error(`Download path escapes models directory: ${destPath}`);
    }
    return { resolvedDir, destPath };
}

function assertSafeTargetFile(filePath, label) {
    let st;
    try {
        st = fs.lstatSync(filePath);
    } catch (err) {
        if (err?.code === 'ENOENT') return;
        throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing to write ${label}: target path is a symlink or non-regular file.`);
    }
}

/**
 * Streams an HTTPS resource from an allowlisted host into `modelsDir/filename`,
 * verifying magic bytes and optional SHA-256 before atomically moving `.part` into place.
 */
export async function downloadToModelsDir({
    url,
    modelsDir,
    filename,
    scope,
    kind = 'generic',
    expectedSha256 = '',
    resume = false,
    label = filename,
    platform = process.platform,
    writeHighWaterMark = 4 * 1024 * 1024,
    fetchImpl = fetch,
    onProgress = null,
} = {}) {
    const { resolvedDir, destPath } = resolveSafeDest(modelsDir, filename);
    safeMkdirSync(resolvedDir, { mode: 0o755 });
    const partPath = `${destPath}.part`;
    assertSafeTargetFile(partPath, filename);
    assertSafeTargetFile(destPath, filename);

    let existingBytes = 0;
    if (resume && fs.existsSync(partPath)) {
        try {
            const st = fs.lstatSync(partPath);
            if (st.isFile() && st.size > 0) existingBytes = st.size;
        } catch { existingBytes = 0; }
    }

    const reqHeaders = existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {};
    // Hugging Face sends the file's SHA-256 in x-linked-etag on its own redirect, not on the CDN response after it.
    let linkedSha = '';
    // Only huggingface.co itself is believed. A checksum from the CDN would let a swapped file vouch for itself.
    const readLinkedSha = ({ url: from, headers }) => {
        if (scope !== 'huggingface' || new URL(from).hostname.toLowerCase() !== 'huggingface.co') return;
        linkedSha = parseOptionalSha256(headers?.get?.('x-linked-etag')) || linkedSha;
    };
    let { response, url: finalUrl } = await fetchDownload(url, { scope, headers: reqHeaders, onRedirect: readLinkedSha, fetchImpl });

    // If a stale .part caused 416 Range Not Satisfiable, restart cleanly from byte 0.
    if (response.status === 416 && existingBytes > 0) {
        try { await response.body?.cancel?.(); } catch { /* ignore */ }
        linkedSha = '';
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        existingBytes = 0;
        ({ response, url: finalUrl } = await fetchDownload(url, { scope, headers: {}, onRedirect: readLinkedSha, fetchImpl }));
    }

    if (!response.ok) {
        throw new Error(`Download failed with HTTP ${response.status} (${response.statusText || 'error'})`);
    }

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
        throw new Error(`Download returned an HTML page instead of a binary/model file (${url}).`);
    }

    const resuming = response.status === 206 && existingBytes > 0;
    const startOffset = resuming ? existingBytes : 0;
    const contentLength = Number(response.headers.get('content-length') || 0);
    const totalBytes = contentLength > 0 ? startOffset + contentLength : 0;

    readLinkedSha({ url: finalUrl, headers: response.headers });
    const targetSha = String(expectedSha256 || '').trim().toLowerCase() || linkedSha;
    const hasher = targetSha ? crypto.createHash('sha256') : null;

    if (!response.body) {
        throw new Error('Download response had no body stream.');
    }

    const report = onProgress || makeTerminalProgressPrinter(label || filename);
    const outStream = fs.createWriteStream(partPath, {
        flags: resuming ? 'a' : 'w',
        highWaterMark: writeHighWaterMark,
    });
    let streamErr = null;
    const onStreamError = (err) => { streamErr = err; };
    outStream.on('error', onStreamError);
    let received = startOffset;

    try {
        const reader = response.body.getReader();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (streamErr) throw streamErr;
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            received += buf.length;
            if (hasher && !resuming) hasher.update(buf);
            if (!outStream.write(buf)) {
                if (streamErr) throw streamErr;
                await once(outStream, 'drain');
            }
            report({ received, total: totalBytes, sessionBytes: received - startOffset, done: false });
        }
        if (streamErr) throw streamErr;
        // 'close', not 'finish': Windows can refuse to rename a file whose handle is still open.
        const closed = once(outStream, 'close');
        outStream.end();
        await closed;
        if (streamErr) throw streamErr;
        report({ received, total: totalBytes || received, sessionBytes: received - startOffset, done: true });
    } catch (err) {
        outStream.destroy();
        if (!resume) {
            try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        }
        throw err;
    } finally {
        outStream.off('error', onStreamError);
    }

    if (hasher) {
        // A resumed file is read back in full, so the part from the earlier session is checked too.
        if (resuming) {
            report({ received, total: received, sessionBytes: received - startOffset, verifying: true });
            await hashFile(hasher, partPath);
        }
        const actualSha = hasher.digest('hex');
        if (actualSha !== targetSha) {
            try { fs.unlinkSync(partPath); } catch { /* ignore */ }
            throw new Error(`Checksum mismatch for ${filename} (expected ${targetSha.slice(0, 16)}..., got ${actualSha.slice(0, 16)}...).`);
        }
    }

    const magic = verifyMagicBytes(partPath, kind, { platform });
    if (!magic.ok) {
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        throw new Error(magic.reason);
    }

    assertSafeTargetFile(partPath, filename);
    assertSafeTargetFile(destPath, filename);
    renameAtomicSync(partPath, destPath, { platform });
    if (kind === 'koboldcpp' && platform !== 'win32') {
        safeChmodSync(destPath, 0o755);
        if (platform === 'darwin') {
            try {
                spawnSync('xattr', ['-d', 'com.apple.quarantine', destPath], { stdio: 'ignore', timeout: 3000 });
            } catch { /* ignore */ }
        }
    }

    return {
        path: destPath,
        filename,
        sizeBytes: received,
        resumed: resuming,
        verified: Boolean(targetSha),
    };
}

/** Fetches the latest official LostRuins/koboldcpp GitHub release metadata. */
export async function fetchLatestKoboldRelease({ fetchImpl = fetch } = {}) {
    const { response } = await fetchDownload(KOBOLD_RELEASES_API, {
        scope: 'koboldcpp',
        headers: { Accept: 'application/vnd.github+json' },
        fetchImpl,
    });
    if (!response.ok) {
        throw new Error(`Could not query KoboldCpp releases (HTTP ${response.status}).`);
    }
    const data = await response.json();
    return {
        tag: String(data?.tag_name || 'latest'),
        assets: Array.isArray(data?.assets) ? data.assets : [],
    };
}

/** Downloads the OS/arch/GPU-matched official KoboldCpp binary into `modelsDir`. */
export async function downloadKoboldCpp({
    modelsDir,
    platform = process.platform,
    arch = process.arch,
    hasNvidia = detectNvidiaGpu({ platform }),
    fetchImpl = fetch,
    onProgress = null,
} = {}) {
    const release = await fetchLatestKoboldRelease({ fetchImpl });
    const asset = pickKoboldAsset(release.assets, { platform, arch, hasNvidia });
    if (!asset) {
        return {
            ok: false,
            unsupported: true,
            tag: release.tag,
            reason: `No prebuilt KoboldCpp binary in release ${release.tag} for ${platform}/${arch}.`,
        };
    }
    // This file gets run, so refuse it unless GitHub publishes a checksum to compare against.
    const expectedSha256 = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest || '').trim())?.[1] || '';
    if (!expectedSha256) {
        throw new Error(`KoboldCpp ${release.tag} has no published SHA-256 for ${asset.name}, so it was not downloaded.`);
    }
    const result = await downloadToModelsDir({
        url: asset.browser_download_url,
        modelsDir,
        filename: asset.name,
        scope: 'koboldcpp',
        kind: 'koboldcpp',
        expectedSha256,
        resume: true,
        label: asset.name,
        platform,
        fetchImpl,
        onProgress,
    });
    return {
        ok: true,
        tag: release.tag,
        assetName: asset.name,
        ...result,
    };
}

/** Downloads a single-file SFW recommended `.gguf` story model from Hugging Face into `modelsDir`. */
export async function downloadRecommendedModel({
    model,
    modelsDir,
    fetchImpl = fetch,
    onProgress = null,
} = {}) {
    if (!model?.hfRepo || !model?.hfFile) {
        throw new Error(`Model "${model?.label || model?.id || 'unknown'}" does not have a single-file GGUF download configured.`);
    }
    const encodedFile = model.hfFile.split('/').map(encodeURIComponent).join('/');
    const url = `https://huggingface.co/${model.hfRepo}/resolve/main/${encodedFile}`;
    return downloadToModelsDir({
        url,
        modelsDir,
        filename: path.basename(model.hfFile),
        scope: 'huggingface',
        kind: 'gguf',
        resume: true,
        label: model.label || path.basename(model.hfFile),
        fetchImpl,
        onProgress,
    });
}
