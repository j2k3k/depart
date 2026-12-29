/**
 * On-demand Depart Updater & Pure-Node Safe Tarball Extractor.
 *
 * Outbound HTTPS happens ONLY when explicitly called by an admin or opt-in daily check.
 * Enforces GitHub repo-scoped HTTPS allowlist, streaming byte caps, strict SemVer 2.0.0,
 * collision/Tar-Slip/symlink-safe extraction, pre-swap staged `npm ci`, and atomic rollback.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isPathContained, renameAtomicSync, runNpmAsync, safeChmodSync, safeMkdirSync } from './platform.mjs';
import { assertTrustedHttpsUrl, fetchTrustedHttps } from './security/boundary.mjs';
import { atomicWriteFileSync, isRealPathUnderParent, isSafeRegularFileUnderSync, readJsonObjectSync } from './util.mjs';

const INSTALL_MANIFEST = JSON.parse(
    fs.readFileSync(new URL('../scripts/install-manifest.json', import.meta.url), 'utf8'),
);

export const DEFAULT_UPDATE_REPO_URL = INSTALL_MANIFEST.repoUrl;
export const RESTART_EXIT_CODE = 75;

const META_FILE = '.depart-install.json';
const TRUSTED_HOSTS = new Set(['api.github.com', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const UPDATE_URL_POLICY = Object.freeze({ hosts: TRUSTED_HOSTS, label: 'update' });
const CORE_REQUIRED_DIRS = ['bin', 'server', 'shared', 'web', 'scripts'];
const PROTECTED_ROOT_NAMES = new Set([
    'addons', 'data', 'data.noindex', 'models', 'tts', '.depart-tts.noindex', 'backups',
    'output', 'logs', 'dist', 'node_modules', '.git', '.runtime',
    'config.json', 'config.local.json', '.env', '.depart.pid.json', '.depart-install.json',
]);
const HEX40 = /^[0-9a-f]{40}$/i;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const SEMVER_RE = /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 150 * 1024 * 1024;
const MAX_META_ENTRY_BYTES = 64 * 1024;
const MAX_NOTES_CHARS = 16 * 1024;
const MAX_LOCKFILE_BYTES = 20 * 1024 * 1024;
const STALE_TMP_MS = 60 * 60 * 1000;

export class PublicUpdateError extends Error {
    constructor(message, statusCode = 502) {
        super(message);
        this.isPublic = true;
        this.statusCode = statusCode;
    }
}

export function readInstalledState(projectRoot) {
    const pkg = readJsonObjectSync(path.join(projectRoot, 'package.json'), { requireRegularFile: true });
    const meta = readJsonObjectSync(path.join(projectRoot, META_FILE), { requireRegularFile: true });
    const commit = typeof meta.commit === 'string' && HEX40.test(meta.commit.trim()) ? meta.commit.trim().toLowerCase() : '';
    return {
        version: String(pkg.version || '0.1.0').trim(),
        commit,
        shortCommit: commit.slice(0, 7),
        ref: typeof meta.ref === 'string' ? meta.ref.trim() : '',
        updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt.trim() : '',
        lastCheckedAt: typeof meta.lastCheckedAt === 'string' ? meta.lastCheckedAt.trim() : '',
        isGitCheckout: fs.existsSync(path.join(projectRoot, '.git')),
    };
}

export function writeInstalledState(projectRoot, patch = {}) {
    const prev = readInstalledState(projectRoot);
    const nextCommit = patch.commit !== undefined
        ? (HEX40.test(String(patch.commit).trim()) ? String(patch.commit).trim().toLowerCase() : '')
        : prev.commit;
    const payload = {
        version: String(patch.version || prev.version || '0.1.0').trim(),
        commit: nextCommit,
        ref: String(patch.ref !== undefined ? patch.ref : prev.ref).trim().slice(0, 120),
        updatedAt: patch.updatedAt !== undefined ? String(patch.updatedAt) : (prev.updatedAt || new Date().toISOString()),
        ...(patch.lastCheckedAt || prev.lastCheckedAt ? { lastCheckedAt: String(patch.lastCheckedAt || prev.lastCheckedAt) } : {}),
    };
    atomicWriteFileSync(path.join(projectRoot, META_FILE), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return payload;
}

export function parseGitHubRepo(repoUrl = DEFAULT_UPDATE_REPO_URL) {
    let u;
    try { u = new URL(String(repoUrl || DEFAULT_UPDATE_REPO_URL).trim()); }
    catch { throw new PublicUpdateError('Invalid update repository URL.', 400); }
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || (u.port && u.port !== '443') || u.username || u.password || u.search || u.hash) {
        throw new PublicUpdateError('Update repository must be an HTTPS github.com URL.', 400);
    }
    const [owner = '', rawRepo = '', extra] = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    const repo = rawRepo.replace(/\.git$/i, '');
    if (extra !== undefined || !OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.startsWith('.') || repo.endsWith('.')) {
        throw new PublicUpdateError('Update repository must match https://github.com/<owner>/<repo>.', 400);
    }
    return { owner, repo, canonicalUrl: `https://github.com/${owner}/${repo}` };
}

export function assertTrustedUpdateUrl(rawUrl) {
    return assertTrustedHttpsUrl(rawUrl, UPDATE_URL_POLICY);
}

export function assertRepoScopedUrl(rawUrl, owner, repo) {
    const u = assertTrustedUpdateUrl(rawUrl);
    if (u.hostname.toLowerCase() === 'github.com') {
        const expectedPrefix = `/${owner}/${repo}/`.toLowerCase();
        if (!u.pathname.toLowerCase().startsWith(expectedPrefix)) {
            throw new PublicUpdateError('Refusing update URL outside configured GitHub repository.', 502);
        }
    }
    return u.toString();
}

function safeRepoHtmlUrl(candidate, owner, repo, fallback) {
    try {
        const u = new URL(String(candidate || '').trim());
        const prefix = `/${owner}/${repo}/`.toLowerCase();
        const exact = `/${owner}/${repo}`.toLowerCase();
        if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com' && !u.username && !u.password && (!u.port || u.port === '443')) {
            const p = u.pathname.toLowerCase();
            if (p === exact || p.startsWith(prefix)) return u.toString();
        }
    } catch { /* fallback */ }
    return fallback;
}

export function compareSemver(a, b) {
    const parse = (s) => {
        const m = SEMVER_RE.exec(String(s || '').trim());
        if (!m) return null;
        return {
            n: [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)],
            pre: m[4] ? m[4].split('.') : [],
        };
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return 0;
    for (let i = 0; i < 3; i++) if (pa.n[i] !== pb.n[i]) return pa.n[i] > pb.n[i] ? 1 : -1;
    if (!pa.pre.length && !pb.pre.length) return 0;
    if (!pa.pre.length) return 1;
    if (!pb.pre.length) return -1;
    const len = Math.max(pa.pre.length, pb.pre.length);
    for (let i = 0; i < len; i++) {
        if (i >= pa.pre.length) return -1;
        if (i >= pb.pre.length) return 1;
        const sa = pa.pre[i], sb = pb.pre[i];
        const na = /^\d+$/.test(sa) ? Number(sa) : null;
        const nb = /^\d+$/.test(sb) ? Number(sb) : null;
        if (na !== null && nb !== null) { if (na !== nb) return na > nb ? 1 : -1; }
        else if (na !== null) return -1;
        else if (nb !== null) return 1;
        else if (sa !== sb) return sa > sb ? 1 : -1;
    }
    return 0;
}

async function readBodyCapped(res, maxBytes) {
    const rawCl = String(res.headers?.get?.('content-length') || '').trim();
    if (rawCl) {
        if (!/^\d+$/.test(rawCl) || Number(rawCl) > maxBytes) {
            try { await res.body?.cancel?.(); } catch { /* ignore */ }
            throw new PublicUpdateError('Download exceeds size limit.', 502);
        }
    }
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
                total += chunk.length;
                if (total > maxBytes) {
                    try { await reader.cancel(); } catch { /* ignore */ }
                    throw new PublicUpdateError('Download exceeds size limit.', 502);
                }
                chunks.push(chunk);
            }
        } catch (err) {
            if (err?.isPublic) throw err;
            throw new PublicUpdateError(
                err?.name === 'TimeoutError' || err?.name === 'AbortError'
                    ? 'Timed out while downloading from GitHub.'
                    : 'Interrupted while downloading from GitHub.',
                502,
            );
        } finally {
            try { reader.releaseLock?.(); } catch { /* ignore */ }
        }
        return Buffer.concat(chunks, total);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new PublicUpdateError('Download exceeds size limit.', 502);
    return buf;
}

export async function fetchTrusted(rawUrl, { fetchImpl = globalThis.fetch, headers = {}, maxBytes = 2 * 1024 * 1024, timeoutMs = 20_000, signal = null } = {}) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
        throw new PublicUpdateError('Refusing update download while TLS verification is disabled (NODE_TLS_REJECT_UNAUTHORIZED=0).', 500);
    }
    const wrappedFetch = async (url, init) => {
        try {
            return await fetchImpl(url, init);
        } catch (err) {
            if (err?.name === 'AbortError' && signal?.aborted) throw err;
            throw new PublicUpdateError(
                err?.name === 'TimeoutError' || err?.name === 'AbortError'
                    ? 'Timed out connecting to GitHub.'
                    : 'Could not connect to GitHub. Check your internet connection and try again.',
                502,
            );
        }
    };
    const { response: res } = await fetchTrustedHttps(rawUrl, {
        policy: UPDATE_URL_POLICY,
        headers: { 'User-Agent': 'Depart-Updater', ...headers },
        timeoutMs,
        maxRedirects: 6,
        signal,
        fetchImpl: wrappedFetch,
    });
    if (!res.ok) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        return { status: res.status, ok: false, headers: res.headers, buffer: Buffer.alloc(0) };
    }
    const buf = await readBodyCapped(res, maxBytes);
    return { status: res.status, ok: true, headers: res.headers, buffer: buf };
}

export async function fetchGitHubJson(url, opts) {
    const res = await fetchTrusted(url, { ...opts, headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (res.status === 404) return null;
    if (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0') {
        throw new PublicUpdateError('GitHub API rate limit reached. Try again in a few minutes.', 429);
    }
    if (!res.ok) throw new PublicUpdateError(`GitHub returned HTTP ${res.status}.`, 502);
    try { return JSON.parse(res.buffer.toString('utf8')); }
    catch { throw new PublicUpdateError('Received invalid JSON from GitHub.', 502); }
}

/* Pure-Node hardened .tar.gz extractor (USTAR + PAX + GNU LongLink) */
function tarOctal(buf, off, len) {
    const s = buf.subarray(off, off + len).toString('ascii').replace(/\0.*$/, '').trim();
    if (!s) return 0;
    if (!/^[0-7]+$/.test(s)) throw new PublicUpdateError('Invalid octal field in update archive.', 502);
    return parseInt(s, 8);
}

function tarCstr(buf, off, len) {
    const s = buf.subarray(off, off + len);
    const z = s.indexOf(0);
    return (z >= 0 ? s.subarray(0, z) : s).toString('utf8');
}

function parsePax(buf) {
    const out = Object.create(null);
    let i = 0;
    while (i < buf.length) {
        const sp = buf.indexOf(0x20, i);
        if (sp <= i) throw new PublicUpdateError('Malformed PAX header in update archive.', 502);
        const lenStr = buf.subarray(i, sp).toString('ascii');
        if (!/^[1-9]\d*$/.test(lenStr)) throw new PublicUpdateError('Invalid PAX record length in update archive.', 502);
        const len = Number(lenStr);
        if (len < (sp - i + 2) || i + len > buf.length || buf[i + len - 1] !== 0x0a) {
            throw new PublicUpdateError('Malformed PAX record in update archive.', 502);
        }
        const body = buf.subarray(sp + 1, i + len - 1);
        const eq = body.indexOf(0x3d);
        if (eq <= 0) throw new PublicUpdateError('Malformed PAX key/value in update archive.', 502);
        out[body.subarray(0, eq).toString('utf8')] = body.subarray(eq + 1).toString('utf8');
        i += len;
    }
    return out;
}

function validateTarPath(raw, type, size) {
    if (typeof raw !== 'string' || /[\u0000-\u001f\u007f]/.test(raw)) {
        throw new PublicUpdateError('Archive contains an invalid path.', 502);
    }
    const norm = raw.replace(/\\/g, '/');
    if (/^[A-Za-z]:/.test(norm) || norm.startsWith('/')) {
        throw new PublicUpdateError('Archive contains an absolute path.', 502);
    }
    if (type === '0' && norm.endsWith('/')) throw new PublicUpdateError('Archive file path ends with slash.', 502);
    if (type === '5' && size > 0) throw new PublicUpdateError('Archive directory entry has non-zero payload.', 502);
    const isDir = type === '5';
    const clean = norm.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    if (!clean || clean === '.') {
        if (isDir) return { clean: '', isDir: true };
        throw new PublicUpdateError('Archive contains an empty file path.', 502);
    }
    if (clean.length > 240) throw new PublicUpdateError('Archive path exceeds maximum length.', 502);
    const segs = clean.split('/');
    if (segs.length > 32) throw new PublicUpdateError('Archive path exceeds maximum nesting depth.', 502);
    for (const seg of segs) {
        if (!seg || seg === '.' || seg === '..') throw new PublicUpdateError('Archive contains unsafe path traversal.', 502);
        if (/[:*?"<>|]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ') || WIN_RESERVED_RE.test(seg)) {
            throw new PublicUpdateError('Archive contains an unsafe or platform-reserved filename.', 502);
        }
    }
    return { clean, segs, isDir };
}

export function extractTarGzSafe(gzBuf, destDir, { maxFiles = 5000, maxEntries = 10_000, maxTotalBytes = MAX_UNPACKED_BYTES } = {}) {
    if (!Buffer.isBuffer(gzBuf) || gzBuf.length < 18 || gzBuf[0] !== 0x1f || gzBuf[1] !== 0x8b) {
        throw new PublicUpdateError('Update archive is not a valid gzip tarball.', 502);
    }
    if (gzBuf.length > MAX_ARCHIVE_BYTES) throw new PublicUpdateError('Update archive exceeds maximum compressed size.', 502);
    let tar;
    try { tar = zlib.gunzipSync(gzBuf, { maxOutputLength: maxTotalBytes + (4 * 1024 * 1024) }); }
    catch { throw new PublicUpdateError('Update archive is corrupted or exceeds unpacked size limit.', 502); }

    const rootAbs = path.resolve(destDir);
    if (fs.existsSync(rootAbs) && !fs.lstatSync(rootAbs).isDirectory()) {
        throw new PublicUpdateError('Extraction target is not a directory.', 500);
    }
    fs.mkdirSync(rootAbs, { recursive: true, mode: 0o755 });

    const seenFiles = new Set();
    const seenDirs = new Set();
    let off = 0, fileCount = 0, entryCount = 0, totalBytes = 0, zeroBlocks = 0;
    let nextPax = null, nextLong = null, gitCommit = '';

    while (off + 512 <= tar.length) {
        const h = tar.subarray(off, off + 512);
        if (h.every(b => b === 0)) {
            off += 512;
            if (++zeroBlocks >= 2) break;
            continue;
        }
        zeroBlocks = 0;
        const wantSum = tarOctal(h, 148, 8);
        let uSum = 0, sSum = 0;
        for (let i = 0; i < 512; i++) { const b = (i >= 148 && i < 156) ? 0x20 : h[i]; uSum += b; sSum += b < 128 ? b : b - 256; }
        if (wantSum !== uSum && wantSum !== sSum) throw new PublicUpdateError('Corrupted archive header checksum.', 502);

        const mode = tarOctal(h, 100, 8);
        const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
        const isMeta = type === 'g' || type === 'x' || type === 'L';
        let size = tarOctal(h, 124, 12);
        if (!isMeta && nextPax && Object.hasOwn(nextPax, 'size')) {
            if (!/^[0-9]+$/.test(nextPax.size)) throw new PublicUpdateError('Invalid PAX size in update archive.', 502);
            size = Number(nextPax.size);
        }
        off += 512;
        if (!Number.isSafeInteger(size) || size < 0 || off + size > tar.length) {
            throw new PublicUpdateError('Archive entry is truncated or invalid.', 502);
        }
        if (isMeta && size > MAX_META_ENTRY_BYTES) {
            throw new PublicUpdateError('Archive metadata entry exceeds size limit.', 502);
        }
        const data = tar.subarray(off, off + size);
        off += Math.ceil(size / 512) * 512;

        if (type === 'g') {
            if (nextPax || nextLong !== null) throw new PublicUpdateError('Unexpected global PAX header order.', 502);
            const g = parsePax(data);
            if (!gitCommit && HEX40.test(String(g.comment || '').trim())) gitCommit = g.comment.trim().toLowerCase();
            continue;
        }
        if (type === 'x') {
            if (nextPax) throw new PublicUpdateError('Consecutive PAX headers are not permitted.', 502);
            nextPax = parsePax(data);
            continue;
        }
        if (type === 'L') {
            if (nextLong !== null) throw new PublicUpdateError('Consecutive GNU LongLink headers are not permitted.', 502);
            const s = data.toString('utf8');
            const trimmed = s.endsWith('\0') ? s.slice(0, -1) : s;
            if (trimmed.includes('\0')) throw new PublicUpdateError('Archive LongLink contains interior NUL.', 502);
            nextLong = trimmed;
            continue;
        }

        const pax = nextPax; const longName = nextLong;
        nextPax = null; nextLong = null;
        if (type !== '0' && type !== '5') throw new PublicUpdateError(`Archive contains disallowed entry type "${type}".`, 502);

        const prefix = tarCstr(h, 257, 6).startsWith('ustar') ? tarCstr(h, 345, 155) : '';
        let raw;
        if (pax && Object.hasOwn(pax, 'path')) {
            if (!pax.path) throw new PublicUpdateError('Archive PAX path is empty.', 502);
            raw = pax.path;
        } else if (longName !== null) {
            if (!longName) throw new PublicUpdateError('Archive LongLink path is empty.', 502);
            raw = longName;
        } else {
            raw = prefix ? `${prefix}/${tarCstr(h, 0, 100)}` : tarCstr(h, 0, 100);
        }

        const { clean, segs, isDir } = validateTarPath(raw, type, size);
        if (!clean) continue;
        if (++entryCount > maxEntries) throw new PublicUpdateError(`Archive exceeds maximum entry count (${maxEntries}).`, 502);

        const normKey = clean.normalize('NFC').toLowerCase();
        // Check ancestor collisions (a path cannot traverse through an already-extracted file)
        for (let i = 1; i < segs.length; i++) {
            const ancKey = segs.slice(0, i).join('/').normalize('NFC').toLowerCase();
            if (seenFiles.has(ancKey)) throw new PublicUpdateError('Archive contains a file/directory path collision.', 502);
            seenDirs.add(ancKey);
        }
        const target = path.resolve(rootAbs, clean);
        if (!isPathContained(rootAbs, target, { allowEqual: false })) throw new PublicUpdateError('Archive path escapes target.', 502);

        if (isDir) {
            if (seenFiles.has(normKey)) throw new PublicUpdateError('Archive contains a file/directory path collision.', 502);
            seenDirs.add(normKey);
            fs.mkdirSync(target, { recursive: true, mode: 0o755 });
            continue;
        }
        if (seenFiles.has(normKey) || seenDirs.has(normKey)) {
            throw new PublicUpdateError('Archive contains duplicate or case-colliding paths.', 502);
        }
        seenFiles.add(normKey);

        if (++fileCount > maxFiles) throw new PublicUpdateError(`Archive exceeds maximum file count (${maxFiles}).`, 502);
        if ((totalBytes += size) > maxTotalBytes) throw new PublicUpdateError('Archive exceeds maximum unpacked size.', 502);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
        const fm = (mode & 0o100) ? 0o755 : 0o644;
        fs.writeFileSync(target, data, { flag: 'wx', mode: fm });
        safeChmodSync(target, fm);
    }
    if (nextPax || nextLong !== null) throw new PublicUpdateError('Archive ended with orphaned metadata header.', 502);
    return { fileCount, totalBytes, gitCommit };
}

function capNotes(raw) {
    const s = String(raw || '').trim();
    return s.length > MAX_NOTES_CHARS ? `${s.slice(0, MAX_NOTES_CHARS)}\n\n…(truncated)` : s;
}

function formatCommits(commits, heading) {
    const items = (Array.isArray(commits) ? commits : []).slice(0, 30);
    if (!items.length) return '';
    return capNotes([heading, '', ...items.map(c => {
        const sha = String(c?.sha || '').slice(0, 7);
        const msg = String(c?.commit?.message || '').split(/\r?\n/)[0]?.trim() || 'Update';
        return `- ${msg}${sha ? ` (\`${sha}\`)` : ''}`;
    })].join('\n'));
}

export async function checkForUpdates({ projectRoot, repoUrl = DEFAULT_UPDATE_REPO_URL, branch = 'main', fetchImpl = globalThis.fetch, timeoutMs = 15_000, signal = null } = {}) {
    const { owner, repo, canonicalUrl } = parseGitHubRepo(repoUrl);
    const local = readInstalledState(projectRoot);
    const apiBase = `https://api.github.com/repos/${owner}/${repo}`;
    const opts = { fetchImpl, timeoutMs, signal };
    const result = (fields) => ({
        ok: true, updateAvailable: false, kind: 'up-to-date',
        currentVersion: local.version, currentCommit: local.commit, currentShortCommit: local.shortCommit,
        latestVersion: local.version, latestTag: `v${local.version}`, latestCommit: local.commit, latestShortCommit: local.shortCommit,
        targetRef: branch, title: `Depart v${local.version}`, notes: '', publishedAt: '',
        releaseUrl: canonicalUrl, downloadUrl: '', sha256Url: '', archiveName: '', isGitCheckout: local.isGitCheckout, repoUrl: canonicalUrl, commitsAhead: 0,
        ...fields,
    });

    const rel = await fetchGitHubJson(`${apiBase}/releases/latest`, opts);
    if (rel && typeof rel === 'object' && typeof rel.tag_name === 'string') {
        const tag = rel.tag_name.trim();
        if (!tag || /[/\\]|\.\./.test(tag)) throw new PublicUpdateError('Invalid release tag from GitHub.', 502);
        const ver = tag.replace(/^v/i, '');
        const cmpRel = compareSemver(ver, local.version);
        if (cmpRel > 0) {
            const assets = Array.isArray(rel.assets) ? rel.assets : [];
            const tgz = assets.find(a => /\.(?:tgz|tar\.gz)$/i.test(String(a?.name || '')) && a?.browser_download_url);
            const sha = tgz
                ? assets.find(a => a?.browser_download_url && (a.name === `${tgz.name}.sha256` || /^SHA256SUMS(?:\.txt)?$/i.test(String(a.name || ''))))
                : null;
            const downloadUrl = assertRepoScopedUrl(
                tgz?.browser_download_url || `https://github.com/${owner}/${repo}/archive/refs/tags/${encodeURIComponent(tag)}.tar.gz`,
                owner, repo,
            );
            const sha256Url = sha?.browser_download_url ? assertRepoScopedUrl(sha.browser_download_url, owner, repo) : '';
            return result({
                updateAvailable: true, kind: 'release', latestVersion: ver, latestTag: tag, latestCommit: '', latestShortCommit: '',
                targetRef: tag, archiveName: tgz?.name || '', title: String(rel.name || `Depart ${tag}`).trim(),
                notes: capNotes(rel.body) || `Release ${tag} is available.`,
                publishedAt: String(rel.published_at || ''),
                releaseUrl: safeRepoHtmlUrl(rel.html_url, owner, repo, `${canonicalUrl}/releases/tag/${encodeURIComponent(tag)}`),
                downloadUrl, sha256Url,
            });
        }
        // If installed from a release tag (no commit SHA) at the same/newer version, do not loop into unverified main sync.
        if (!local.commit && local.ref && local.ref !== branch && cmpRel <= 0) {
            return result({
                latestTag: tag, publishedAt: String(rel.published_at || ''),
                title: `Depart ${tag}`,
                releaseUrl: safeRepoHtmlUrl(rel.html_url, owner, repo, `${canonicalUrl}/releases/tag/${encodeURIComponent(tag)}`),
                notes: capNotes(rel.body),
            });
        }
    }

    const head = await fetchGitHubJson(`${apiBase}/commits/${encodeURIComponent(branch)}`, opts);
    if (!head || typeof head !== 'object' || !head.sha) {
        return result({ notes: capNotes(rel?.body), publishedAt: String(rel?.published_at || '') });
    }
    const remoteSha = String(head.sha).trim().toLowerCase();
    if (!HEX40.test(remoteSha)) throw new PublicUpdateError('Invalid commit SHA returned by GitHub.', 502);
    const remoteShort = remoteSha.slice(0, 7);
    const remoteDate = String(head.commit?.committer?.date || head.commit?.author?.date || '');
    const archiveUrl = assertRepoScopedUrl(`https://github.com/${owner}/${repo}/archive/${remoteSha}.tar.gz`, owner, repo);
    const baseTag = String(rel?.tag_name || `v${local.version}`);

    if (local.commit && (local.commit === remoteSha || remoteSha.startsWith(local.commit))) {
        return result({
            latestTag: baseTag, latestCommit: remoteSha, latestShortCommit: remoteShort, publishedAt: remoteDate,
            title: `Depart v${local.version} (${remoteShort})`,
            releaseUrl: safeRepoHtmlUrl(head.html_url, owner, repo, `${canonicalUrl}/commit/${remoteSha}`),
            notes: capNotes(rel?.body) || formatCommits([head], '### Latest installed build'),
        });
    }

    if (local.commit) {
        const cmp = await fetchGitHubJson(`${apiBase}/compare/${encodeURIComponent(local.commit)}...${encodeURIComponent(remoteSha)}`, opts);
        if (cmp && typeof cmp === 'object' && !Array.isArray(cmp)) {
            const list = Array.isArray(cmp.commits) ? [...cmp.commits].reverse() : [];
            const ahead = Number(cmp.ahead_by) || 0;
            if (cmp.status !== 'ahead' || ahead <= 0) {
                return result({
                    latestTag: baseTag, latestCommit: remoteSha, latestShortCommit: remoteShort, publishedAt: remoteDate,
                    notes: cmp.status === 'behind'
                        ? 'Your local build is ahead of the published branch.'
                        : (cmp.status === 'diverged' ? 'Your local build has diverged from the published branch.' : capNotes(rel?.body)),
                });
            }
            return result({
                updateAvailable: true, kind: 'commits', latestTag: baseTag, latestCommit: remoteSha, latestShortCommit: remoteShort,
                publishedAt: remoteDate, commitsAhead: ahead, title: `Depart v${local.version} · Build ${remoteShort}`,
                notes: formatCommits(list, `### What's new (${ahead} ${ahead === 1 ? 'update' : 'updates'})`) || `Update to \`${remoteShort}\`.`,
                releaseUrl: safeRepoHtmlUrl(cmp.html_url, owner, repo, `${canonicalUrl}/compare/${local.shortCommit}...${remoteShort}`),
                downloadUrl: archiveUrl,
            });
        }
    }

    const recent = (await fetchGitHubJson(`${apiBase}/commits?sha=${encodeURIComponent(branch)}&per_page=10`, opts)) || [head];
    const list = Array.isArray(recent) ? recent : [head];
    if (local.isGitCheckout) {
        return result({
            latestTag: baseTag, latestCommit: remoteSha, latestShortCommit: remoteShort, publishedAt: remoteDate,
            notes: capNotes(`Running from a git checkout — pull updates with \`git pull\`.\n\n${capNotes(rel?.body) || formatCommits(list, '### Recent updates')}`),
        });
    }
    return result({
        updateAvailable: true, kind: 'sync', latestTag: baseTag, latestCommit: remoteSha, latestShortCommit: remoteShort,
        publishedAt: remoteDate, commitsAhead: list.length, title: `Depart v${local.version} · Latest build (${remoteShort})`,
        notes: capNotes(`Your install does not have a saved build ID yet. Review the latest changes below to sync.\n\n${formatCommits(list, '### Recent updates')}`),
        releaseUrl: `${canonicalUrl}/commits/${encodeURIComponent(branch)}`, downloadUrl: archiveUrl,
    });
}

function sha256RegularFile(parentDir, filePath) {
    if (!isSafeRegularFileUnderSync(parentDir, filePath, { expect: 'file' })) return '';
    const st = fs.lstatSync(filePath);
    if (st.size > MAX_LOCKFILE_BYTES) throw new PublicUpdateError('Lockfile exceeds size limit.', 502);
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function depsSignature(pkg) {
    return JSON.stringify({
        dependencies: pkg?.dependencies || {},
        optionalDependencies: pkg?.optionalDependencies || {},
        overrides: pkg?.overrides || {},
    });
}

function parseExpectedSha256(text, archiveName = '') {
    const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const base = archiveName ? path.basename(archiveName).toLowerCase() : '';
    const matches = [];
    for (const line of lines) {
        const m = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/i.exec(line);
        if (!m) continue;
        const hash = m[1].toLowerCase();
        const file = m[2] ? path.basename(m[2].trim()).toLowerCase() : '';
        if (base && file && file === base) return hash;
        matches.push({ hash, file });
    }
    if (matches.length === 1 && (!base || !matches[0].file || matches[0].file === base)) return matches[0].hash;
    return '';
}

function moveEntryStrict(src, dst) {
    try {
        renameAtomicSync(src, dst);
    } catch (err) {
        if (err?.code !== 'EXDEV') throw err;
        fs.cpSync(src, dst, { recursive: true, force: true });
        fs.rmSync(src, { recursive: true, force: true });
    }
}

function safeChmodNoFollow(projectRoot, rel) {
    const full = path.join(projectRoot, rel);
    if (!isSafeRegularFileUnderSync(projectRoot, full, { expect: 'file' })) return;
    if (process.platform === 'win32') return;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(full, flags);
    try { fs.fchmodSync(fd, 0o755); } finally { fs.closeSync(fd); }
}

function sweepStaleUpdateDirs(projectRoot) {
    try {
        const cutoff = Date.now() - STALE_TMP_MS;
        for (const ent of fs.readdirSync(projectRoot, { withFileTypes: true })) {
            if (!ent.name.startsWith('.depart-update-tmp-')) continue;
            const full = path.join(projectRoot, ent.name);
            const lst = fs.lstatSync(full);
            if (lst.isDirectory() && lst.mtimeMs < cutoff && isRealPathUnderParent(projectRoot, full)) {
                fs.rmSync(full, { recursive: true, force: true });
            }
        }
    } catch { /* non-fatal */ }
}

function resolveValidatedManifestEntries(srcRoot) {
    const isSafeEntryName = (name) => {
        if (typeof name !== 'string' || !name || /[/\\]|\.\./.test(name)) return false;
        if (name.startsWith('.') && name !== '.gitignore') return false;
        return !PROTECTED_ROOT_NAMES.has(name.toLowerCase());
    };
    const nextManifest = readJsonObjectSync(path.join(srcRoot, 'scripts', 'install-manifest.json'), { requireRegularFile: true });
    const appDirs = [...new Set([
        ...INSTALL_MANIFEST.appDirs,
        ...(Array.isArray(nextManifest.appDirs) ? nextManifest.appDirs.filter(isSafeEntryName) : []),
    ])];
    const appFiles = [...new Set([
        ...INSTALL_MANIFEST.appFiles,
        ...(Array.isArray(nextManifest.appFiles) ? nextManifest.appFiles.filter(isSafeEntryName) : []),
    ])];
    const execScripts = [...new Set([
        ...INSTALL_MANIFEST.execScripts,
        ...(Array.isArray(nextManifest.execScripts)
            ? nextManifest.execScripts.filter(s => typeof s === 'string' && /^(?:bin|scripts)\/[A-Za-z0-9._-]+$/.test(s))
            : []),
    ])];
    return { appDirs, appFiles, execScripts };
}

export async function applyUpdate({
    projectRoot, downloadUrl, sha256Url = '', archiveName = '', targetVersion = '', targetCommit = '', targetRef = 'main',
    repoUrl = DEFAULT_UPDATE_REPO_URL, allowGitOverwrite = false, allowDowngrade = false,
    beforeSwap = null, fetchImpl = globalThis.fetch,
    runNpmCi = (dir) => runNpmAsync(['ci', '--ignore-scripts', '--no-fund', '--no-audit'], { cwd: dir }),
    timeoutMs = 120_000,
} = {}) {
    if (!projectRoot || !isSafeRegularFileUnderSync(projectRoot, path.join(projectRoot, 'package.json'), { expect: 'file' })) {
        throw new PublicUpdateError('Invalid Depart installation.', 400);
    }
    const local = readInstalledState(projectRoot);
    if (local.isGitCheckout && !allowGitOverwrite) {
        throw new PublicUpdateError('This folder is a Git checkout. Run "git pull" instead.', 409);
    }
    const { owner, repo } = parseGitHubRepo(repoUrl);
    assertRepoScopedUrl(downloadUrl, owner, repo);
    if (sha256Url) assertRepoScopedUrl(sha256Url, owner, repo);

    const arc = await fetchTrusted(downloadUrl, { fetchImpl, headers: { Accept: 'application/octet-stream' }, maxBytes: MAX_ARCHIVE_BYTES, timeoutMs });
    if (!arc.ok) throw new PublicUpdateError(`Failed to download update (HTTP ${arc.status}).`, 502);
    if (sha256Url) {
        const s = await fetchTrusted(sha256Url, { fetchImpl, headers: { Accept: 'text/plain' }, maxBytes: 8192, timeoutMs: 15_000 });
        const expectedName = archiveName || path.basename(new URL(downloadUrl).pathname);
        const expected = s.ok ? parseExpectedSha256(s.buffer.toString('utf8'), expectedName) : '';
        const actual = crypto.createHash('sha256').update(arc.buffer).digest('hex');
        if (!expected || !crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))) {
            throw new PublicUpdateError('Update archive SHA-256 verification failed.', 502);
        }
    }

    sweepStaleUpdateDirs(projectRoot);
    const workDir = path.join(projectRoot, `.depart-update-tmp-${crypto.randomBytes(6).toString('hex')}`);
    const extractDir = path.join(workDir, 'extract');
    const backupDir = path.join(workDir, 'backup');
    safeMkdirSync(extractDir, { mode: 0o700 });
    safeMkdirSync(backupDir, { mode: 0o700 });

    const swapped = [];
    let rollbackFailed = false;
    try {
        const extracted = extractTarGzSafe(arc.buffer, extractDir);
        const isDepart = (d) => (
            ['package.json', 'package-lock.json', 'bin/depart.mjs', 'server/index.mjs', 'web/index.html'].every(f => {
                const p = path.join(d, f);
                return fs.existsSync(p) && fs.lstatSync(p).isFile();
            })
            && CORE_REQUIRED_DIRS.every(dir => {
                const p = path.join(d, dir);
                return fs.existsSync(p) && fs.lstatSync(p).isDirectory();
            })
        );
        const dirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter(e => e.isDirectory());
        const srcRoot = isDepart(extractDir)
            ? extractDir
            : (dirs.length === 1 && isDepart(path.join(extractDir, dirs[0].name)) ? path.join(extractDir, dirs[0].name) : '');
        if (!srcRoot) throw new PublicUpdateError('Update archive does not contain a complete Depart project.', 502);

        const oldPkg = readJsonObjectSync(path.join(projectRoot, 'package.json'), { requireRegularFile: true });
        const newPkg = readJsonObjectSync(path.join(srcRoot, 'package.json'), { requireRegularFile: true });
        if (newPkg.name !== 'depart' || typeof newPkg.version !== 'string' || !newPkg.version.trim()) {
            throw new PublicUpdateError('Archive package.json does not identify Depart.', 502);
        }
        if (!allowDowngrade && compareSemver(newPkg.version, local.version) < 0) {
            throw new PublicUpdateError(`Refusing version downgrade (${local.version} -> ${newPkg.version}).`, 409);
        }
        if (targetVersion && targetRef && targetRef !== 'main' && compareSemver(newPkg.version, targetVersion) !== 0) {
            throw new PublicUpdateError(`Archive version (${newPkg.version}) does not match expected release (${targetVersion}).`, 502);
        }
        const cleanTargetCommit = HEX40.test(String(targetCommit || '').trim()) ? String(targetCommit).trim().toLowerCase() : '';
        if (cleanTargetCommit && extracted.gitCommit && extracted.gitCommit !== cleanTargetCommit) {
            throw new PublicUpdateError('Archive commit SHA does not match expected update.', 502);
        }

        const { appDirs, appFiles, execScripts } = resolveValidatedManifestEntries(srcRoot);
        for (const name of appDirs) {
            const p = path.join(srcRoot, name);
            if (fs.existsSync(p) && !fs.lstatSync(p).isDirectory()) throw new PublicUpdateError(`Archive entry "${name}" must be a directory.`, 502);
        }
        for (const name of appFiles) {
            const p = path.join(srcRoot, name);
            if (fs.existsSync(p) && !fs.lstatSync(p).isFile()) throw new PublicUpdateError(`Archive entry "${name}" must be a regular file.`, 502);
        }

        // Stage npm dependencies in isolation BEFORE touching projectRoot so offline failures never brick node_modules!
        const prevLock = sha256RegularFile(projectRoot, path.join(projectRoot, 'package-lock.json'));
        const nextLock = sha256RegularFile(srcRoot, path.join(srcRoot, 'package-lock.json'));
        const needsDeps = Boolean(nextLock !== prevLock || depsSignature(newPkg) !== depsSignature(oldPkg));
        let stagedNodeModules = '';
        if (needsDeps && typeof runNpmCi === 'function') {
            const depsStage = path.join(workDir, 'deps-stage');
            safeMkdirSync(depsStage, { mode: 0o700 });
            fs.copyFileSync(path.join(srcRoot, 'package.json'), path.join(depsStage, 'package.json'));
            fs.copyFileSync(path.join(srcRoot, 'package-lock.json'), path.join(depsStage, 'package-lock.json'));
            await runNpmCi(depsStage);
            const nm = path.join(depsStage, 'node_modules');
            if (fs.existsSync(nm) && fs.lstatSync(nm).isDirectory()) stagedNodeModules = nm;
        }

        // Final pre-swap gate (closes download/npm TOCTOU window before touching any live file!)
        if (typeof beforeSwap === 'function') await beforeSwap();

        const swapList = [...appDirs, ...appFiles];
        for (const name of swapList) {
            const dst = path.join(projectRoot, name);
            try {
                if (fs.lstatSync(dst).isSymbolicLink()) {
                    throw new PublicUpdateError(`Refusing to overwrite symlinked path "${name}".`, 409);
                }
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
        }
        if (stagedNodeModules) {
            const nmDst = path.join(projectRoot, 'node_modules');
            try {
                if (fs.lstatSync(nmDst).isSymbolicLink()) {
                    throw new PublicUpdateError('Refusing to overwrite symlinked node_modules.', 409);
                }
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
        }

        for (const name of swapList) {
            const src = path.join(srcRoot, name);
            const hasSrc = fs.existsSync(src);
            const dst = path.join(projectRoot, name);
            let hadPrev = false;
            try { fs.lstatSync(dst); hadPrev = true; } catch { hadPrev = false; }
            if (!hasSrc && !hadPrev) continue;
            // Remove obsolete optional appFiles cleanly (never delete core dirs if omitted)
            if (!hasSrc && !appFiles.includes(name)) continue;
            const bak = path.join(backupDir, name);
            const rec = { hadPrev, dst, bak, movedToBak: false };
            swapped.push(rec);
            if (hadPrev) {
                moveEntryStrict(dst, bak);
                rec.movedToBak = true;
            }
            if (hasSrc) moveEntryStrict(src, dst);
        }

        if (stagedNodeModules) {
            const nmDst = path.join(projectRoot, 'node_modules');
            const nmBak = path.join(backupDir, 'node_modules');
            let hadNm = false;
            try { fs.lstatSync(nmDst); hadNm = true; } catch { hadNm = false; }
            const rec = { hadPrev: hadNm, dst: nmDst, bak: nmBak, movedToBak: false };
            swapped.push(rec);
            if (hadNm) {
                moveEntryStrict(nmDst, nmBak);
                rec.movedToBak = true;
            }
            moveEntryStrict(stagedNodeModules, nmDst);
        }

        for (const rel of execScripts) safeChmodNoFollow(projectRoot, rel);

        const meta = writeInstalledState(projectRoot, {
            version: newPkg.version,
            commit: cleanTargetCommit || extracted.gitCommit || '',
            ref: targetRef,
            updatedAt: new Date().toISOString(),
        });
        return { ok: true, previousVersion: local.version, version: meta.version, commit: meta.commit, shortCommit: meta.commit.slice(0, 7), depsUpdated: needsDeps };
    } catch (err) {
        for (let i = swapped.length - 1; i >= 0; i--) {
            const rec = swapped[i];
            try {
                if (rec.hadPrev && rec.movedToBak && fs.existsSync(rec.bak)) {
                    fs.rmSync(rec.dst, { recursive: true, force: true });
                    moveEntryStrict(rec.bak, rec.dst);
                } else if (!rec.hadPrev && fs.existsSync(rec.dst)) {
                    fs.rmSync(rec.dst, { recursive: true, force: true });
                }
            } catch {
                rollbackFailed = true;
            }
        }
        throw err;
    } finally {
        if (!rollbackFailed) {
            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    }
}
