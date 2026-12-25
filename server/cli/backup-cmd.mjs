/**
 * Depart CLI encrypted backup, verify, and restore commands.
 */
import path from 'node:path';
import { createEncryptedBackup, restoreEncryptedBackup, verifyEncryptedBackup } from '../backup.mjs';
import { PROJECT_ROOT, loadCliConfig, parseCommandArgs, resolvePassphrase } from './prompts.mjs';

const BACKUP_FLAGS = Object.freeze({
    data: { type: 'string' },
    dest: { type: 'string' },
    out: { type: 'string' },
    'passphrase-file': { type: 'string' },
});

const VERIFY_FLAGS = Object.freeze({
    'passphrase-file': { type: 'string' },
});

const RESTORE_FLAGS = Object.freeze({
    dest: { type: 'string' },
    force: { type: 'boolean' },
    'passphrase-file': { type: 'string' },
});

export async function runBackup(argv) {
    const { flags } = parseCommandArgs(argv, BACKUP_FLAGS);
    const cfg = loadCliConfig(flags);
    const dataDir = flags.data ? path.resolve(String(flags.data)) : cfg.dataRoot;
    const destDir = flags.dest ? path.resolve(String(flags.dest)) : path.join(PROJECT_ROOT, 'backups');
    const outFile = flags.out ? path.resolve(String(flags.out)) : '';
    const passphrase = await resolvePassphrase(flags, true);
    const res = createEncryptedBackup({ dataDir, destDir, outFile, passphrase });
    console.log(`Backup verified and saved (${Math.ceil(res.archiveBytes / 1024)} KB, ${res.fileCount} file(s)):`);
    console.log(`  ${res.archivePath}`);
}

export async function runVerify(argv) {
    const { flags, args } = parseCommandArgs(argv, VERIFY_FLAGS);
    const archivePath = args[0] ? path.resolve(String(args[0])) : '';
    if (!archivePath) {
        console.error('Usage: depart verify <archive> [--passphrase-file FILE]');
        process.exit(2);
    }
    const passphrase = await resolvePassphrase(flags, false);
    const res = verifyEncryptedBackup({ archivePath, passphrase });
    console.log(`PASS: archive decrypted and verified (${res.fileCount} file(s), ${Math.ceil(res.totalBytes / 1024)} KB).`);
}

export async function runRestore(argv) {
    const { flags, args } = parseCommandArgs(argv, RESTORE_FLAGS);
    const archivePath = args[0] ? path.resolve(String(args[0])) : '';
    const destDir = flags.dest ? path.resolve(String(flags.dest)) : '';
    if (!archivePath || !destDir) {
        console.error('Usage: depart restore <archive> --dest DIR [--force] [--passphrase-file FILE]');
        process.exit(2);
    }
    const passphrase = await resolvePassphrase(flags, false);
    const res = restoreEncryptedBackup({ archivePath, destDir, passphrase, force: flags.force === true });
    console.log(`Restore complete (${res.fileCount} file(s), ${Math.ceil(res.totalBytes / 1024)} KB): ${res.destDir}`);
}
