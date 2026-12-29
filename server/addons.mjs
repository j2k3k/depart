/**
 * Optional Official Add-on Manager for Depart (`<projectRoot>/addons/<id>/`).
 *
 * Offline by default: zero outbound HTTPS requests unless explicitly triggered by a host admin.
 * Reuses `server/updater.mjs` trusted GitHub HTTPS policy, repo scoping, SHA-256 verification,
 * and Tar-Slip/symlink-safe extraction. Installed add-ons load dynamically without a restart
 * and survive core Depart updates (`addons` is in `PROTECTED_ROOT_NAMES`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { renameAtomicSync, safeMkdirSync } from './platform.mjs';
import {
    DEFAULT_UPDATE_REPO_URL,
    PublicUpdateError,
    assertRepoScopedUrl,
    extractTarGzSafe,
    fetchGitHubJson,
    fetchTrusted,
    parseGitHubRepo,
} from './updater.mjs';
import { isSafeRegularFileUnderSync, readJsonObjectSync } from './util.mjs';

const ADDON_ID = 'importers';
const ASSET_RE = /^depart-importers-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_ADDON_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_ADDON_UNPACKED_BYTES = 10 * 1024 * 1024;

const moduleCache = new Map(); // dir -> { sig, mod }

function addonBaseDir(projectRoot) {
    return path.join(path.resolve(projectRoot), 'addons', ADDON_ID);
}

function readValidManifest(addonDir) {
    const manifestPath = path.join(addonDir, 'addon.json');
    if (!isSafeRegularFileUnderSync(addonDir, manifestPath)) return null;
    const raw = readJsonObjectSync(manifestPath, { requireRegularFile: true });
    if (raw.id !== ADDON_ID) return null;
    const version = String(raw.version || '').trim();
    if (!SEMVER_RE.test(version)) return null;
    if (raw.entry !== 'index.mjs' || raw.uiEntry !== 'ui.js') return null;
    const entryPath = path.join(addonDir, 'index.mjs');
    const uiPath = path.join(addonDir, 'ui.js');
    if (!isSafeRegularFileUnderSync(addonDir, entryPath) || !isSafeRegularFileUnderSync(addonDir, uiPath)) return null;
    const formats = Array.isArray(raw.formats)
        ? raw.formats.map(s => String(s || '').trim()).filter(Boolean).slice(0, 12)
        : ['AI Dungeon', 'NovelAI', 'KoboldAI / KoboldAI Lite'];
    return {
        id: ADDON_ID,
        name: String(raw.name || 'Depart External Importers').trim().slice(0, 80),
        version,
        formats,
        entryPath,
        uiPath,
        installedAt: typeof raw.installedAt === 'string' ? raw.installedAt : '',
    };
}

/** 100% local/offline status probe for the optional Importers add-on. */
export function getImportersAddonStatus(projectRoot) {
    const dir = addonBaseDir(projectRoot);
    const meta = readValidManifest(dir);
    if (!meta) {
        return {
            id: ADDON_ID,
            installed: false,
            version: '',
            formats: ['AI Dungeon', 'NovelAI', 'KoboldAI / KoboldAI Lite'],
        };
    }
    return {
        id: meta.id,
        name: meta.name,
        installed: true,
        version: meta.version,
        formats: meta.formats,
        ...(meta.installedAt ? { installedAt: meta.installedAt } : {}),
    };
}

/** Returns the verified regular path to the installed add-on's browser UI module, or `null`. */
export function resolveImportersUiFile(projectRoot) {
    const meta = readValidManifest(addonBaseDir(projectRoot));
    return meta ? meta.uiPath : null;
}

/** Dynamically imports the installed add-on module (reloads cleanly when replaced without restart). */
export async function loadImportersAddon(projectRoot) {
    const dir = addonBaseDir(projectRoot);
    const meta = readValidManifest(dir);
    if (!meta) {
        moduleCache.delete(dir);
        return null;
    }
    const st = fs.statSync(meta.entryPath);
    const sig = `${meta.version}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`;
    const hit = moduleCache.get(dir);
    if (hit && hit.sig === sig) return hit.mod;

    const url = `${pathToFileURL(meta.entryPath).href}?v=${encodeURIComponent(sig)}`;
    const mod = await import(url);
    if (typeof mod.inspectUpload !== 'function' || typeof mod.buildCommitItem !== 'function') {
        throw new PublicUpdateError('Installed Importers add-on is missing required exports.', 500);
    }
    moduleCache.set(dir, { sig, mod });
    return mod;
}

function parseSha256Text(rawText, expectedName) {
    for (const line of String(rawText || '').split(/\r?\n/)) {
        const m = /^\s*([0-9a-f]{64})(?:\s+\*?(.+?))?\s*$/i.exec(line);
        if (!m) continue;
        const hash = m[1].toLowerCase();
        const name = (m[2] || '').trim().split('/').pop();
        if (!name || !expectedName || name === expectedName) return hash;
    }
    return '';
}

function findImportersAssetInRelease(release) {
    if (!release || release.draft || !Array.isArray(release.assets)) return null;
    const tgzAsset = release.assets.find(a => a && typeof a.name === 'string' && ASSET_RE.test(a.name) && typeof a.browser_download_url === 'string');
    if (!tgzAsset) return null;
    const verMatch = ASSET_RE.exec(tgzAsset.name);
    const shaAsset = release.assets.find(a => a && a.name === `${tgzAsset.name}.sha256` && typeof a.browser_download_url === 'string');
    const digestMatch = typeof tgzAsset.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(tgzAsset.digest.trim()) : null;
    return {
        name: tgzAsset.name,
        version: verMatch ? verMatch[1] : '',
        downloadUrl: tgzAsset.browser_download_url,
        sha256Url: shaAsset?.browser_download_url || '',
        inlineSha256: digestMatch ? digestMatch[1].toLowerCase() : '',
    };
}

/**
 * Downloads, SHA-256 verifies, safely extracts, and atomically installs the official
 * `depart-importers-<ver>.tgz` release asset from the configured Depart GitHub repository.
 */
export async function installImportersAddon(
    projectRoot,
    { repoUrl = DEFAULT_UPDATE_REPO_URL, fetchImpl = globalThis.fetch, signal = null } = {},
) {
    const rootAbs = path.resolve(projectRoot);
    const { owner, repo } = parseGitHubRepo(repoUrl || DEFAULT_UPDATE_REPO_URL);
    const apiBase = `https://api.github.com/repos/${owner}/${repo}`;

    // Check latest release first, then scan recent non-draft releases if latest had no add-on asset.
    let asset = null;
    const latest = await fetchGitHubJson(`${apiBase}/releases/latest`, { fetchImpl, signal });
    asset = findImportersAssetInRelease(latest);
    if (!asset) {
        const list = await fetchGitHubJson(`${apiBase}/releases?per_page=10`, { fetchImpl, signal });
        if (Array.isArray(list)) {
            for (const rel of list) {
                asset = findImportersAssetInRelease(rel);
                if (asset) break;
            }
        }
    }
    if (!asset) {
        throw new PublicUpdateError('No official Depart Importers add-on package was found in GitHub Releases yet.', 404);
    }

    const downloadUrl = assertRepoScopedUrl(asset.downloadUrl, owner, repo);
    let expectedSha = asset.inlineSha256;
    if (asset.sha256Url) {
        const shaUrl = assertRepoScopedUrl(asset.sha256Url, owner, repo);
        const shaRes = await fetchTrusted(shaUrl, { fetchImpl, maxBytes: 8192, timeoutMs: 15_000, signal });
        if (!shaRes.ok) throw new PublicUpdateError(`Could not download SHA-256 checksum (HTTP ${shaRes.status}).`, 502);
        const parsed = parseSha256Text(shaRes.buffer.toString('utf8'), asset.name);
        if (parsed) expectedSha = parsed;
    }
    if (!HEX64_RE.test(expectedSha)) {
        throw new PublicUpdateError('Refusing add-on download without a valid SHA-256 checksum.', 502);
    }

    const dl = await fetchTrusted(downloadUrl, { fetchImpl, maxBytes: MAX_ADDON_ARCHIVE_BYTES, timeoutMs: 30_000, signal });
    if (!dl.ok) throw new PublicUpdateError(`Could not download Importers add-on (HTTP ${dl.status}).`, 502);

    const actualSha = crypto.createHash('sha256').update(dl.buffer).digest('hex');
    if (actualSha !== expectedSha) {
        throw new PublicUpdateError('Importers add-on checksum mismatch (download refused).', 502);
    }

    const workDir = path.join(rootAbs, `.depart-addon-tmp-${crypto.randomBytes(6).toString('hex')}`);
    const extractDir = path.join(workDir, 'extract');
    const backupDir = path.join(workDir, 'backup');
    const addonsRoot = path.join(rootAbs, 'addons');
    const targetDir = path.join(addonsRoot, ADDON_ID);

    let movedPrev = false;
    try {
        safeMkdirSync(extractDir, { mode: 0o700 });
        extractTarGzSafe(dl.buffer, extractDir, {
            maxFiles: 100,
            maxEntries: 200,
            maxTotalBytes: MAX_ADDON_UNPACKED_BYTES,
        });

        const dirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter(e => e.isDirectory());
        const srcRoot = readValidManifest(extractDir)
            ? extractDir
            : (dirs.length === 1 && readValidManifest(path.join(extractDir, dirs[0].name)) ? path.join(extractDir, dirs[0].name) : '');
        if (!srcRoot) {
            throw new PublicUpdateError('Downloaded archive does not contain a valid Depart Importers add-on.', 502);
        }
        const meta = readValidManifest(srcRoot);
        if (asset.version && meta.version !== asset.version) {
            throw new PublicUpdateError(`Add-on version (${meta.version}) does not match release archive (${asset.version}).`, 502);
        }

        // Stamp installedAt cleanly in the staged manifest before swap
        const manifestObj = readJsonObjectSync(path.join(srcRoot, 'addon.json'), { requireRegularFile: true });
        manifestObj.installedAt = new Date().toISOString();
        fs.writeFileSync(path.join(srcRoot, 'addon.json'), `${JSON.stringify(manifestObj, null, 2)}\n`);

        if (fs.existsSync(addonsRoot) && fs.lstatSync(addonsRoot).isSymbolicLink()) {
            throw new PublicUpdateError('Refusing to install into symlinked addons directory.', 409);
        }
        safeMkdirSync(addonsRoot, { mode: 0o755 });

        if (fs.existsSync(targetDir)) {
            if (fs.lstatSync(targetDir).isSymbolicLink()) {
                throw new PublicUpdateError('Refusing to overwrite symlinked add-on directory.', 409);
            }
            renameAtomicSync(targetDir, backupDir);
            movedPrev = true;
        }
        renameAtomicSync(srcRoot, targetDir);
        moduleCache.delete(targetDir);
        return getImportersAddonStatus(rootAbs);
    } catch (err) {
        if (movedPrev && fs.existsSync(backupDir)) {
            try {
                fs.rmSync(targetDir, { recursive: true, force: true });
                renameAtomicSync(backupDir, targetDir);
            } catch { /* best-effort rollback */ }
        }
        throw err;
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

/** Cleanly removes the installed Importers add-on and clears cached ESM reference. */
export function removeImportersAddon(projectRoot) {
    const dir = addonBaseDir(projectRoot);
    moduleCache.delete(dir);
    try {
        const lst = fs.lstatSync(dir);
        if (lst.isSymbolicLink()) {
            throw new PublicUpdateError('Refusing to remove symlinked add-on directory.', 409);
        }
        fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    return getImportersAddonStatus(projectRoot);
}
