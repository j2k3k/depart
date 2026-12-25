#!/usr/bin/env node
/**
 * Depart (by Cantos AI) — Cross-Platform CLI router (macOS, Linux, Windows).
 */
import { printHelp } from '../server/cli/prompts.mjs';
import { runDoctor, runInit, runStatus } from '../server/cli/diagnostics.mjs';
import { runSetup } from '../server/cli/setup-wizard.mjs';
import { runStart, runStop } from '../server/cli/runtime.mjs';
import { runGate } from '../server/cli/gate-cmd.mjs';
import { runBackup, runRestore, runVerify } from '../server/cli/backup-cmd.mjs';

const rawArgs = process.argv.slice(2);
const command = rawArgs[0] || 'help';
const rest = rawArgs.slice(1);

if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    process.exit(0);
}

const COMMANDS = {
    setup: runSetup,
    init: runInit,
    doctor: runDoctor,
    status: runStatus,
    start: runStart,
    stop: runStop,
    gate: runGate,
    pair: (argv) => runGate(['pair', ...argv]),
    backup: runBackup,
    verify: runVerify,
    restore: runRestore,
};

const handler = COMMANDS[command];
if (!handler) {
    console.error(`Unknown command: ${command}`);
    printHelp(console.error);
    process.exit(2);
}

try {
    await handler(rest);
} catch (err) {
    console.error(`Error: ${err?.message || err}`);
    process.exit(1);
}
