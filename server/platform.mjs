/**
 * Cross-platform OS, filesystem, memory, and subprocess helpers for Depart.
 * Supports macOS (darwin), Linux (linux), and Windows (win32) with pure Node built-ins.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { formatHostForUrl, isLoopbackHost, parseLoopbackUrl } from '../shared/lib/loopback.js';

export { formatHostForUrl, isLoopbackHost, parseLoopbackUrl };

const GIB = 1073741824;
const KOBOLD_BINARIES = JSON.parse(
    fs.readFileSync(new URL('../scripts/install-manifest.json', import.meta.url), 'utf8'),
).koboldBinaries;

export function pathLib(platform = process.platform) {
    return platform === 'win32' ? path.win32 : path.posix;
}

/** Expands leading `~` or `~/` / `~\` against `homeDir`. */
export function expandHome(inputPath, homeDir = os.homedir(), platform = process.platform) {
    const raw = String(inputPath || '').trim();
    if (!raw) return '';
    if (raw === '~') return homeDir;
    if (raw.startsWith('~/') || raw.startsWith('~\\')) {
        const p = pathLib(platform);
        return p.join(homeDir, raw.slice(2));
    }
    return raw;
}

/** Resolves a user-configured path (supporting `~` and relative paths anchored at `baseDir`). */
export function resolveUserPath(inputPath, { baseDir = process.cwd(), homeDir = os.homedir(), platform = process.platform } = {}) {
    const expanded = expandHome(inputPath, homeDir, platform);
    if (!expanded) return '';
    const p = pathLib(platform);
    return p.isAbsolute(expanded) ? p.normalize(expanded) : p.resolve(baseDir, expanded);
}

/** Normalizes any OS file path into forward-slash URL form. */
export function toPosixUrlPath(filePath) {
    return String(filePath || '').replace(/\\/g, '/');
}

/**
 * Checks whether `child` is contained inside `parent` across POSIX and Windows.
 * Handles Windows case-insensitive drive letters and path components safely.
 */
export function isPathContained(parent, child, { allowEqual = false, platform = process.platform } = {}) {
    if (!parent || !child) return false;
    const p = pathLib(platform);
    const resolvedParent = p.resolve(parent);
    const resolvedChild = p.resolve(child);
    const normParent = platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent;
    const normChild = platform === 'win32' ? resolvedChild.toLowerCase() : resolvedChild;
    const rel = p.relative(normParent, normChild);
    if (rel === '') return allowEqual;
    return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

/** Applies POSIX file permissions on macOS/Linux; safely no-ops on Windows. */
export function safeChmodSync(filePath, mode, { platform = process.platform } = {}) {
    if (platform === 'win32') return;
    fs.chmodSync(filePath, mode);
}

/** Creates a directory recursively with private mode on POSIX and clean defaults on Windows. */
export function safeMkdirSync(dirPath, { mode = 0o700, platform = process.platform } = {}) {
    if (platform === 'win32') {
        fs.mkdirSync(dirPath, { recursive: true });
    } else {
        fs.mkdirSync(dirPath, { recursive: true, mode });
    }
}

/** Synchronously sleeps for `ms` milliseconds using `Atomics.wait` with busy-wait fallback. */
export function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
        const end = Date.now() + ms;
        while (Date.now() < end) { /* fallback */ }
    }
}

/**
 * Renames `src` to `dest` with bounded retry on Windows for transient EPERM/EACCES/EBUSY
 * locks (such as real-time AV scanners touching freshly written temp files).
 */
export function renameAtomicSync(src, dest, { platform = process.platform, retries = 3 } = {}) {
    const maxAttempts = platform === 'win32' ? Math.max(1, retries + 1) : 1;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            fs.renameSync(src, dest);
            return;
        } catch (err) {
            lastErr = err;
            const retryable = platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY');
            if (!retryable || attempt + 1 >= maxAttempts) throw err;
            sleepSync(15 * (attempt + 1));
        }
    }
    throw lastErr;
}

/** Returns the Python executable path inside a virtualenv for the target OS. */
export function venvPythonPath(venvDir, { platform = process.platform } = {}) {
    const p = pathLib(platform);
    return platform === 'win32'
        ? p.join(venvDir, 'Scripts', 'python.exe')
        : p.join(venvDir, 'bin', 'python');
}

/** Default `uv tool` Python path for the optional mflux painter across OSes (honors UV_TOOL_DIR / XDG_DATA_HOME). */
export function defaultPainterPythonPath({ platform = process.platform, homeDir = os.homedir(), env = process.env } = {}) {
    const p = pathLib(platform);
    const uvToolsDir = expandHome(env.UV_TOOL_DIR || '', homeDir, platform);
    if (platform === 'win32') {
        const base = uvToolsDir || p.join(env.LOCALAPPDATA || p.join(homeDir, 'AppData', 'Local'), 'uv', 'tools');
        return p.join(base, 'mflux', 'Scripts', 'python.exe');
    }
    const xdgData = expandHome(env.XDG_DATA_HOME || '', homeDir, platform);
    const base = uvToolsDir || p.join(xdgData || p.join(homeDir, '.local', 'share'), 'uv', 'tools');
    return p.join(base, 'mflux', 'bin', 'python');
}

/**
 * Minimal child-process environment for isolated background helpers (e.g. try-watchdog).
 * Empty on POSIX; retains only Windows OS bootstrap variables on win32 so Winsock/DLLs initialize.
 */
export function minimalChildEnv({ platform = process.platform, env = process.env } = {}) {
    if (platform !== 'win32') return {};
    const out = {};
    for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PATH', 'Path']) {
        if (env[key] !== undefined) out[key] = env[key];
    }
    return out;
}

/**
 * Builds an offline-locked, cross-OS environment for local Python workers (TTS / Painter).
 * Never hardcodes `/opt/homebrew/bin` exclusively and preserves Windows/Linux/macOS runtime vars.
 */
export function buildPythonSubprocessEnv({
    root = '',
    scratchDir = '',
    extra = {},
    platform = process.platform,
    env = process.env,
    minimal = false,
} = {}) {
    const tmp = scratchDir || root || os.tmpdir();
    const out = {
        PYTHONUNBUFFERED: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1',
        DO_NOT_TRACK: '1',
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
    };

    if (platform === 'win32') {
        for (const key of [
            'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
            'PATH', 'Path', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
            'CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
        ]) {
            if (env[key] !== undefined) out[key] = env[key];
        }
        if (!minimal) {
            for (const key of ['HF_HOME', 'HF_HUB_CACHE', 'XDG_CACHE_HOME']) {
                if (env[key] !== undefined) out[key] = env[key];
            }
        }
        if (root && minimal) {
            out.HOME = root;
        } else if (env.HOME !== undefined) {
            out.HOME = env.HOME;
        } else if (root) {
            out.HOME = root;
        }
    } else {
        const defaultPath = platform === 'darwin'
            ? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
            : '/usr/local/bin:/usr/bin:/bin';
        const inheritedPath = env.PATH || '';
        if (minimal) {
            out.PATH = inheritedPath
                ? (platform === 'darwin' && !inheritedPath.includes('/opt/homebrew/bin')
                    ? `/opt/homebrew/bin:${inheritedPath}`
                    : inheritedPath)
                : defaultPath;
        } else {
            out.PATH = inheritedPath || defaultPath;
        }
        out.HOME = (minimal && root) ? root : (env.HOME || root || os.homedir());
        out.LANG = env.LANG || 'en_US.UTF-8';
        for (const key of [
            'USER', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
            'LD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCM_PATH',
            'HF_HOME', 'HF_HUB_CACHE', 'XDG_CACHE_HOME',
        ]) {
            if (!minimal && env[key] !== undefined) out[key] = env[key];
        }
    }

    for (const [k, v] of Object.entries(extra || {})) {
        if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
}

/** Parses macOS `vm_stat` output into reclaimable + free memory in GB. */
export function parseVmStatGB(stdout) {
    const text = String(stdout || '');
    if (!text.trim()) return null;
    const page = Number((text.match(/page size of (\d+)/) || [0, 16384])[1]);
    if (!Number.isFinite(page) || page <= 0) return null;
    const get = (k) => Number((text.match(new RegExp(`${k}:\\s+(\\d+)`)) || [0, 0])[1]);
    const pages = get('Pages free') + get('Pages inactive') + get('Pages speculative') + get('Pages purgeable');
    return (pages * page) / GIB;
}

/** Parses Linux `/proc/meminfo` into available memory in GB (preferring `MemAvailable`). */
export function parseLinuxMeminfoGB(text) {
    const str = String(text || '');
    if (!str.trim()) return null;
    const readKB = (key) => {
        const m = str.match(new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm'));
        return m ? Number(m[1]) : null;
    };
    const avail = readKB('MemAvailable');
    if (avail !== null && Number.isFinite(avail)) return (avail * 1024) / GIB;
    const free = readKB('MemFree');
    if (free === null) return null;
    const buffers = readKB('Buffers') || 0;
    const cached = readKB('Cached') || 0;
    const reclaimable = readKB('SReclaimable') || 0;
    return ((free + buffers + cached + reclaimable) * 1024) / GIB;
}

/**
 * Cross-platform available memory in GB (including reclaimable page cache on macOS & Linux).
 * Injectable dependencies allow deterministic unit tests for darwin, linux, and win32.
 */
export async function availableMemoryGB({
    platform = process.platform,
    execFileImpl = execFile,
    readFileImpl = (p) => fs.promises.readFile(p, 'utf8'),
    freememImpl = os.freemem,
} = {}) {
    if (platform === 'darwin') {
        return new Promise((resolve) => {
            execFileImpl('vm_stat', (error, out) => {
                if (error) return resolve(freememImpl() / GIB);
                const gb = parseVmStatGB(out);
                resolve(gb !== null ? gb : freememImpl() / GIB);
            });
        });
    }
    if (platform === 'linux') {
        try {
            const meminfo = await readFileImpl('/proc/meminfo');
            const gb = parseLinuxMeminfoGB(meminfo);
            if (gb !== null) return gb;
        } catch { /* fallback below */ }
        return freememImpl() / GIB;
    }
    return freememImpl() / GIB;
}

/** Recommends a safe default CPU thread count for local LLM inference. */
export function recommendedCpuThreads(cpuCount = os.cpus()?.length || 4) {
    const n = Number(cpuCount) || 4;
    return Math.max(2, Math.min(8, Math.floor(n / 2) || 4));
}

/** Searches PATH directories for any of `names` and returns the first existing path. */
export function findInPath(names, { platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
    const p = pathLib(platform);
    const sep = platform === 'win32' ? ';' : ':';
    const rawPath = env.PATH || env.Path || '';
    const dirs = rawPath.split(sep).map(s => s.trim()).filter(Boolean);
    if (platform === 'darwin') {
        for (const extra of ['/opt/homebrew/bin', '/usr/local/bin']) {
            if (!dirs.includes(extra)) dirs.push(extra);
        }
    }
    for (const dir of dirs) {
        for (const name of names) {
            const candidate = p.join(dir, name);
            if (existsSync(candidate)) return candidate;
        }
    }
    return '';
}

/** Locates the local KoboldCpp executable across macOS, Windows, and Linux. */
export function findKoboldBinary({
    modelsDir = '',
    configuredBinary = '',
    allowModelsDirScan = true,
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    existsSync = fs.existsSync,
} = {}) {
    if (configuredBinary && existsSync(configuredBinary)) return configuredBinary;
    const p = pathLib(platform);
    const names = platform === 'win32'
        ? KOBOLD_BINARIES.win32
        : platform === 'darwin'
            ? (arch === 'arm64' ? KOBOLD_BINARIES.darwin.arm64 : KOBOLD_BINARIES.darwin.x64)
            : (arch === 'arm64' ? KOBOLD_BINARIES.linux.arm64 : KOBOLD_BINARIES.linux.x64);

    if (modelsDir && allowModelsDirScan) {
        let dirSafe = true;
        if (platform !== 'win32' && existsSync === fs.existsSync) {
            try {
                // Never auto-discover executables from world-writable directories (e.g. /tmp).
                const st = fs.statSync(modelsDir);
                if (!st.isDirectory() || (st.mode & 0o002) !== 0) dirSafe = false;
            } catch {
                dirSafe = false;
            }
        }
        if (dirSafe) {
            for (const name of names) {
                const candidate = p.join(modelsDir, name);
                if (existsSync(candidate)) return candidate;
            }
        }
    }
    return findInPath(names, { platform, env, existsSync });
}

/** Locates the Tailscale CLI across macOS, Windows, and Linux (honors DEPART_TAILSCALE_BIN). */
export function findTailscaleBinary({ platform = process.platform, homeDir = os.homedir(), env = process.env, existsSync = fs.existsSync } = {}) {
    const explicit = expandHome(env.DEPART_TAILSCALE_BIN || '', homeDir, platform);
    if (explicit && existsSync(explicit)) return explicit;
    const p = pathLib(platform);
    const candidates = platform === 'darwin'
        ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
        : platform === 'win32'
            ? [
                p.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
                p.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
            ]
            : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
    for (const c of candidates) {
        if (c && existsSync(c)) return c;
    }
    return findInPath(platform === 'win32' ? ['tailscale.exe'] : ['tailscale'], { platform, env, existsSync });
}

/** Safely sends a termination signal to a child process across OSes. */
export function safeKill(proc, signal = 'SIGTERM') {
    if (!proc || proc.exitCode !== null) return false;
    try {
        proc.kill(signal);
        return true;
    } catch {
        return false;
    }
}

/**
 * Creates a hard link from `src` to `dest`, falling back to an exclusive file copy
 * (`COPYFILE_EXCL`) only on filesystems that do not support hard links (e.g., exFAT/FAT32/FUSE).
 * Never overwrites an existing destination file.
 */
export function linkOrCopyFileSync(src, dest, {
    mode = 0o600,
    platform = process.platform,
    linkImpl = fs.linkSync,
    copyImpl = fs.copyFileSync,
} = {}) {
    try {
        linkImpl(src, dest);
        return { linked: true };
    } catch (err) {
        const unsupported = err && ['EXDEV', 'ENOTSUP', 'ENOSYS', 'EPERM', 'EOPNOTSUPP', 'EINVAL'].includes(err.code);
        if (!unsupported) throw err;
        try {
            copyImpl(src, dest, fs.constants.COPYFILE_EXCL);
            safeChmodSync(dest, mode, { platform });
        } catch (copyErr) {
            if (copyErr?.code !== 'EEXIST') {
                try { fs.unlinkSync(dest); } catch { /* ignore */ }
            }
            throw copyErr;
        }
        return { linked: false };
    }
}

/** Returns the private PID metadata file path inside `dataRoot`. */
export function pidFilePath(dataRoot, { platform = process.platform } = {}) {
    const p = pathLib(platform);
    return p.join(dataRoot, '.depart.pid.json');
}

/** Cross-platform check for whether a numeric process ID is currently alive. */
export function isPidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    try {
        process.kill(n, 0);
        return true;
    } catch (err) {
        return err?.code === 'EPERM';
    }
}

/**
 * Atomic file write with flush + private mode (0o600 on POSIX, safe rename on Windows).
 */
export function atomicWriteFileSync(filePath, content, { mode = 0o600, platform = process.platform } = {}) {
    safeMkdirSync(path.dirname(filePath), { mode: 0o700, platform });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(tmp, content, { mode, flush: true });
        safeChmodSync(tmp, mode, { platform });
        renameAtomicSync(tmp, filePath, { platform });
        safeChmodSync(filePath, mode, { platform });
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
    }
}

/**
 * Spawns a child process with stdout/stderr redirected to `logFile` (creating its parent dir
 * with `0o700` and enforcing `0o600` on POSIX), closing the log file descriptor in a `finally`
 * block so it never leaks even if `spawn` throws synchronously.
 * Falls back to `stdio: 'ignore'` when `logFile` is empty, or when opening `logFile` fails
 * and `optionalLog: true` is set.
 */
export function spawnWithLogFile(cmd, args = [], {
    logFile = '',
    cwd,
    env,
    detached = false,
    windowsHide = true,
    optionalLog = false,
    platform = process.platform,
    spawnImpl = spawn,
} = {}) {
    let logFd = null;
    if (logFile) {
        try {
            safeMkdirSync(path.dirname(logFile), { mode: 0o700, platform });
            logFd = fs.openSync(logFile, 'a', 0o600);
            safeChmodSync(logFile, 0o600, { platform });
        } catch (err) {
            if (logFd !== null) {
                try { fs.closeSync(logFd); } catch { /* ignore */ }
                logFd = null;
            }
            if (!optionalLog) throw err;
        }
    }
    try {
        return spawnImpl(cmd, args, {
            ...(cwd !== undefined ? { cwd } : {}),
            ...(env !== undefined ? { env } : {}),
            detached,
            windowsHide,
            stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
        });
    } finally {
        if (logFd !== null) {
            try { fs.closeSync(logFd); } catch { /* ignore */ }
        }
    }
}

const SAFE_NPM_ENV_KEYS = new Set([
    'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT', 'COMSPEC', 'WINDIR',
    'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'NO_COLOR', 'FORCE_COLOR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);

function sanitizeNpmEnv(rawEnv) {
    const out = {};
    for (const [k, v] of Object.entries(rawEnv || process.env)) {
        if (v === undefined) continue;
        const upper = k.toUpperCase();
        if (SAFE_NPM_ENV_KEYS.has(upper) || upper.startsWith('NPM_CONFIG_')) {
            out[k] = v;
        }
    }
    return out;
}

function isRegularNpmCli(cand, p, existsSync) {
    if (!cand || p.basename(String(cand)).toLowerCase() !== 'npm-cli.js' || !existsSync(cand)) return false;
    try { return fs.lstatSync(cand).isFile(); } catch { return true; }
}

function resolveNpmInvocation({ platform = process.platform, execPath = process.execPath, env, existsSync = fs.existsSync } = {}) {
    const p = pathLib(platform);
    const nodeDir = p.dirname(execPath);
    const activeEnv = env ?? process.env;
    const candidates = [
        activeEnv?.npm_execpath,
        p.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        p.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    if (platform === 'win32') {
        const pathVar = activeEnv?.PATH || activeEnv?.Path || '';
        for (const dir of String(pathVar).split(';').map(s => s.trim()).filter(Boolean)) {
            candidates.push(p.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
        }
    }
    const cli = candidates.find(cand => isRegularNpmCli(cand, p, existsSync));
    if (cli) return { cmd: execPath, prefix: [cli], shell: false };
    return { cmd: platform === 'win32' ? 'npm.cmd' : 'npm', prefix: [], shell: platform === 'win32' };
}

/**
 * Runs an `npm` command synchronously using a verified `npm-cli.js` next to `process.execPath`
 * (avoiding Windows `.cmd` shell quirks and stripping Depart secret env vars).
 */
export function runNpmSync(args = [], {
    cwd,
    timeout = 180_000,
    stdio = 'pipe',
    env,
    encoding = 'utf8',
    platform = process.platform,
    execPath = process.execPath,
    existsSync = fs.existsSync,
    execFileSyncImpl = execFileSync,
} = {}) {
    const inv = resolveNpmInvocation({ platform, execPath, env, existsSync });
    return execFileSyncImpl(inv.cmd, [...inv.prefix, ...args], {
        ...(cwd !== undefined ? { cwd } : {}),
        env: sanitizeNpmEnv(env ?? process.env),
        timeout,
        stdio,
        encoding,
        windowsHide: true,
        ...(inv.shell ? { shell: true } : {}),
    });
}

/**
 * Non-blocking async `npm` runner so long `npm ci` runs never freeze the Node event loop.
 * Strips Depart secret env vars and resolves verified `npm-cli.js` without `shell: true`.
 */
export function runNpmAsync(args = [], {
    cwd,
    timeout = 180_000,
    env,
    platform = process.platform,
    execPath = process.execPath,
    existsSync = fs.existsSync,
} = {}) {
    const inv = resolveNpmInvocation({ platform, execPath, env, existsSync });
    return new Promise((resolve, reject) => {
        execFile(inv.cmd, [...inv.prefix, ...args], {
            ...(cwd !== undefined ? { cwd } : {}),
            env: sanitizeNpmEnv(env ?? process.env),
            timeout,
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
            ...(inv.shell ? { shell: true } : {}),
        }, (err, stdout) => {
            if (err) reject(err);
            else resolve(stdout);
        });
    });
}

/** Atomically writes private server PID metadata (`0o600` on POSIX). */
export function writePidFile(filePath, info, { platform = process.platform } = {}) {
    atomicWriteFileSync(filePath, JSON.stringify(info, null, 2) + '\n', { mode: 0o600, platform });
}

/** Reads server PID metadata safely (regular non-symlink file; returns `null` if absent or malformed). */
export function readPidFile(filePath) {
    try {
        if (!filePath) return null;
        const lst = fs.lstatSync(filePath);
        if (!lst.isFile()) return null;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && Number.isInteger(parsed.pid) ? parsed : null;
    } catch {
        return null;
    }
}

/** Removes a PID file only when it matches `expectedPid` (or unconditionally when `expectedPid == null`). */
export function removePidFile(filePath, expectedPid = null) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return false;
        if (expectedPid !== null && expectedPid !== undefined) {
            const cur = readPidFile(filePath);
            if (!cur || cur.pid !== expectedPid) return false;
        }
        fs.unlinkSync(filePath);
        return true;
    } catch {
        return false;
    }
}
