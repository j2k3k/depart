#!/usr/bin/env node
/**
 * Unified Fast Depart Test Runner.
 *
 * Usage:
 *   node tests/run_all.mjs           # Parallel syntax + all Node suites + 160-passage stress + real WebKit E2E (~1.8s)
 *   node tests/run_all.mjs --fast    # Skip WebKit E2E (~0.45s)
 *   node tests/run_all.mjs --e2e     # Only real WebKit full-app E2E (~1.3s)
 *   node tests/run_all.mjs --devices # Also run 21-device WebKit + Chrome/Blink layout matrix (~6s)
 *   node tests/run_all.mjs --live    # Also run live throwaway-Try benchmark against warm :8000 (~5s)
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBrowserEngine } from './lib/browser.mjs';

const TESTS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TESTS, '..');
const flags = new Set(process.argv.slice(2));
const fast = flags.has('--fast');
const e2eOnly = flags.has('--e2e');
const devices = flags.has('--devices');
const live = flags.has('--live');

function runStepAsync(label, args) {
    const t0 = performance.now();
    return new Promise((resolve) => {
        const proc = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', c => { stdout += c.toString('utf8'); });
        proc.stderr.on('data', c => { stderr += c.toString('utf8'); });
        proc.on('close', (code) => {
            const s = ((performance.now() - t0) / 1000).toFixed(2);
            resolve({ label, ok: code === 0, s, stdout, stderr });
        });
    });
}

const tTotal = performance.now();
const tasks = [];

if (!e2eOnly) {
    tasks.push(runStepAsync('static AST lint (syntax + no-undef + no-unused-vars + imports)', [path.join(TESTS, 'lint.mjs')]));
    const unitSuites = [
        'platform_config_test.mjs',
        'remote_api_test.mjs',
        'llm_router_test.mjs',
        'updater_test.mjs',
        'prompt_parity_test.mjs',
        'story_cards_test.mjs',
        'server_core_test.mjs',
        'external_addons_test.mjs',
        'importers_addon_test.mjs',
        'multi_account_auth_test.mjs',
        'server_world_rules_test.mjs',
        'server_voice_test.mjs',
        'audio_tuning_test.mjs',
        'web_core_test.mjs',
        'web_studios_test.mjs',
    ].map(f => path.join(TESTS, f));
    tasks.push(runStepAsync(`node:test suites (${unitSuites.length} files)`, ['--test', ...unitSuites]));
    tasks.push(runStepAsync('story stress test (160 passages + Try isolation)', [path.join(TESTS, 'story_test.mjs'), '--quiet']));
}

if (!fast) {
    const engine = resolveBrowserEngine();
    if (engine) {
        tasks.push(runStepAsync(`real ${engine === 'webkit' ? 'WebKit' : 'Chrome/Edge CDP'} full-app E2E + keyboard`, ['--test', path.join(TESTS, 'e2e_app_test.mjs')]));
    } else if (e2eOnly) {
        console.log(`SKIP  real browser full-app E2E requires macOS WebKit or Chrome/Edge (current platform: ${process.platform})`);
    }
}
if (devices) {
    tasks.push(runStepAsync('21-device WebKit + Chrome/Blink matrix', ['--test', path.join(TESTS, 'device_matrix_test.mjs')]));
}

const results = await Promise.all(tasks);
let failed = 0;
for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label} (${r.s}s)`);
    if (!r.ok) {
        failed++;
        if (r.stdout) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
    }
}

if (live) {
    const tLive = performance.now();
    const ok = await new Promise((resolve) => {
        const proc = spawn(process.execPath, [path.join(TESTS, 'story_test.mjs'), '--live'], { cwd: ROOT, stdio: 'inherit' });
        proc.on('close', code => resolve(code === 0));
    });
    console.log(`${ok ? 'PASS' : 'FAIL'}  live throwaway-Try benchmark (${((performance.now() - tLive) / 1000).toFixed(2)}s)`);
    if (!ok) failed++;
}

console.log(`\nTotal: ${((performance.now() - tTotal) / 1000).toFixed(2)}s (${failed ? `${failed} FAILED` : 'ALL PASSED'})`);
process.exit(failed ? 1 : 0);
