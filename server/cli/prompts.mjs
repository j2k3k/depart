/**
 * Shared Depart CLI argument parsing, config loading, unified secret-file reading,
 * masked interactive prompting, and account summary formatting.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { DEFAULT_PORTS, parsePort, resolveConfig } from '../config.mjs';
import { atomicWriteFileSync } from '../platform.mjs';
import { clampPasswordMinLength } from '../gate/password.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '..', '..');

const COMMON_FLAGS = Object.freeze({
    help: { type: 'boolean', short: 'h' },
    config: { type: 'string' },
});

export function printHelp(write = console.log) {
    write(`Depart (by Cantos AI) — Cross-platform self-hosted CLI

Usage:
  depart start [--detach] [--restart] [--force] [--open] [--setup] [--port N] [--config PATH] [--no-kcpp]
  depart status [--port N] [--config PATH] [--json]
  depart stop [--port N] [--config PATH] [--force]
  depart doctor [--port N] [--config PATH] [--json]
  depart setup [--yes] [--reconfigure] [--no-detect] [--no-download] [--download-engine] [--download-model ID] [--config PATH]
  depart init [--force] [--no-detect] [--config PATH]
  depart gate status [--config PATH] [--json]
  depart gate pair [username] [--expires 5m|24h] [--config PATH] [--json]
  depart gate revoke [username] [--sessions] [--config PATH] [--json]
  depart gate user list [--config PATH] [--json]
  depart gate user add <username> [--role admin|member] [--password|--password-file FILE] [--expires 24h] [--tailscale LOGIN] [--json]
  depart gate user password <username> [--password-file FILE|--clear] [--config PATH] [--json]
  depart gate user rename <old> <new> [--config PATH] [--json]
  depart gate user reset <username> [--expires 5m|24h] [--clear-tailscale] [--config PATH] [--json]
  depart gate user remove <username> --force [--delete-data] [--config PATH] [--json]
  depart gate reset --force [--config PATH] [--json]
  depart backup [--data DIR] [--dest DIR] [--out FILE] [--passphrase-file FILE]
  depart verify <archive> [--passphrase-file FILE]
  depart restore <archive> --dest DIR [--force] [--passphrase-file FILE]

Environment variables:
  DEPART_CONFIG, DEPART_PORT, DEPART_DATA_ROOT, DEPART_MODELS_DIR,
  DEPART_LLM_BACKEND, DEPART_LLM_MODEL, DEPART_KCPP_PORT,
  DEPART_KCPP_BIN, DEPART_DEFAULT_MODEL, DEPART_PLAYER_NAME,
  DEPART_GATE_ENABLED, DEPART_GATE_HOSTS, DEPART_GATE_PASSWORD_MIN_LENGTH,
  DEPART_UPDATE_AUTO_CHECK
`);
}

export function parseCommandArgs(argv, options = {}) {
    let values;
    let positionals;
    try {
        ({ values, positionals } = nodeParseArgs({
            args: argv,
            options: { ...COMMON_FLAGS, ...options },
            allowPositionals: true,
            strict: true,
        }));
    } catch (err) {
        console.error(`Error: ${err?.message || 'Invalid CLI arguments'}`);
        printHelp(console.error);
        process.exit(2);
    }
    if (values.help) {
        printHelp();
        process.exit(0);
    }
    return { flags: values, args: positionals };
}

export function loadCliConfig(flags, { withPort = false } = {}) {
    let portOverride;
    if (withPort && flags.port !== undefined) {
        portOverride = parsePort(flags.port, -1);
        if (portOverride < 1) {
            throw new Error(`Invalid --port "${flags.port}" (expected an integer between 1 and 65535).`);
        }
    }
    return resolveConfig({
        projectRoot: PROJECT_ROOT,
        configPath: flags.config ? String(flags.config) : '',
        defaultPort: DEFAULT_PORTS.app,
        defaultGatePort: DEFAULT_PORTS.gate,
        overrides: portOverride !== undefined ? { port: portOverride } : {},
    });
}

/**
 * Symlink-safe regular-file secret reader for explicit CLI `--*-file` flags.
 * Throws clear errors when absent, non-regular/symlinked, or shorter than `minLength`.
 */
function readRegularSecretFile(rawPath, {
    label = 'Secret',
    minLength = 0,
    warnPermissions = false,
} = {}) {
    if (!rawPath) throw new Error(`${label} file path is required.`);
    const file = path.resolve(String(rawPath));
    let st;
    try {
        st = fs.lstatSync(file);
    } catch (err) {
        if (err?.code === 'ENOENT') throw new Error(`${label} file not found: ${file}`);
        throw err;
    }
    if (!st.isFile()) {
        throw new Error(`Refusing to read non-regular or symlinked ${label.toLowerCase()} file: ${file}`);
    }
    if (warnPermissions && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
        console.warn(`Warning: ${file} is readable by group/others (mode ${(st.mode & 0o777).toString(8)}); recommend chmod 600.`);
    }
    const secret = fs.readFileSync(file, 'utf8').replace(/[\r\n]+$/, '');
    if (minLength > 0 && secret.length < minLength) {
        throw new Error(`${label} in file must be at least ${minLength} characters.`);
    }
    return secret;
}

export function readOrCreateSecret(filePath) {
    try {
        const lst = fs.lstatSync(filePath);
        if (!lst.isFile()) {
            throw new Error(`Refusing to use non-regular or symlinked secret file: ${filePath}`);
        }
        const val = fs.readFileSync(filePath, 'utf8').trim();
        if (val) return val;
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    const secret = crypto.randomBytes(24).toString('hex');
    atomicWriteFileSync(filePath, secret, { mode: 0o600 });
    return secret;
}

async function promptMaskedLine(label) {
    if (!process.stdin.isTTY) {
        throw new Error('Interactive terminal required.');
    }
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
        rl._writeToOutput = (str) => {
            if (str.includes('\n') || str.includes('\r')) process.stderr.write('\n');
        };
        process.stderr.write(label);
        rl.question('', (answer) => {
            rl.close();
            resolve(answer);
        });
    });
}

async function promptMaskedConfirmed({
    noun,
    pluralNoun,
    promptText,
    confirmText,
    minLength,
    confirmTwice,
    fileFlagHint,
}) {
    if (!process.stdin.isTTY) {
        throw new Error(`Interactive terminal required (or pass ${fileFlagHint}).`);
    }
    const first = await promptMaskedLine(promptText);
    if (first.length < minLength) {
        throw new Error(`${noun} must be at least ${minLength} characters.`);
    }
    if (confirmTwice) {
        const second = await promptMaskedLine(confirmText);
        if (first !== second) throw new Error(`${pluralNoun} do not match.`);
    }
    return first;
}

export async function resolveAccountPassword(flags, minLength, { label = 'account password', confirmTwice = true } = {}) {
    const minLen = clampPasswordMinLength(minLength, 12);
    if (flags['password-file']) {
        return readRegularSecretFile(flags['password-file'], {
            label: 'Password',
            minLength: minLen,
            warnPermissions: true,
        });
    }
    return promptMaskedConfirmed({
        noun: 'Password',
        pluralNoun: 'Passwords',
        promptText: `Enter ${label} (min ${minLen} chars): `,
        confirmText: `Confirm ${label}: `,
        minLength: minLen,
        confirmTwice,
        fileFlagHint: '--password-file FILE',
    });
}

export async function resolvePassphrase(flags, confirmTwice) {
    if (flags['passphrase-file']) {
        return readRegularSecretFile(flags['passphrase-file'], {
            label: 'Passphrase',
            minLength: 8,
            warnPermissions: true,
        });
    }
    return promptMaskedConfirmed({
        noun: 'Passphrase',
        pluralNoun: 'Passphrases',
        promptText: 'Enter backup passphrase: ',
        confirmText: 'Confirm backup passphrase: ',
        minLength: 8,
        confirmTwice,
        fileFlagHint: '--passphrase-file FILE',
    });
}

export function parseDurationMs(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const m = /^(\d+)\s*(s|m|h|d)$/i.exec(String(raw).trim());
    if (!m) throw new Error(`Invalid duration "${raw}" (expected e.g. 5m, 10m, 24h, 72h).`);
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid duration "${raw}" (must be greater than 0, e.g. 5m, 10m, 24h, 72h).`);
    }
    const unit = m[2].toLowerCase();
    const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    return n * mult;
}

/** Single account-summary line formatter shared by `gate user list` and `gate status`. */
export function formatAccountSummary(account, { style = 'list' } = {}) {
    const passkeyText = account.passkeys
        ? `${account.passkeys} passkey${account.passkeys === 1 ? '' : 's'}${style === 'status' && account.passkeyHosts?.length ? ` @ ${account.passkeyHosts.join(', ')}` : ''}`
        : null;
    const emptyLabel = style === 'status' ? 'none yet' : 'unconfigured (needs invite link)';
    const methods = [passkeyText, account.hasPassword ? 'password' : null].filter(Boolean).join(' + ') || emptyLabel;
    if (style === 'status') {
        return `  - ${account.username} (${account.role}, handle=${account.handle}): ${methods} · sessions=${account.activeSessions}${account.tailscalePinned ? ' · ts-pinned' : ''}`;
    }
    return `  ${account.username.padEnd(18)} ${account.role.padEnd(7)} handle=${account.handle}  [${methods}]  sessions=${account.activeSessions}${account.tailscalePinned ? '  ts-pinned' : ''}`;
}
