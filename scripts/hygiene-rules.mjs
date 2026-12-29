/**
 * Single source of truth for Depart release hygiene and privacy checks.
 * Shared by scripts/build_release.mjs and tests/platform_config_test.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';

export const FORBIDDEN_PATH_RES = [
    /^(?:addons|addons-src|data|data\.noindex|backups|output|logs|models|tts|\.depart-tts\.noindex|\.runtime|dist)\//i,
    /(?:^|\/)node_modules\//i,
    /(?:^|\/)__pycache__\//,
    /\.pyc$/i,
    /\.local\.json$/i,
    /(?:^|\/)config\.json$/i,
    /(?:^|\/)\.env(?:\.|$)/i,
    /\.kcpp-/i,
    /\.depart\.pid\.json$/i,
    /(?:^|\/)\.depart-install\.json$/i,
    /(?:^|\/)\.depart-(?:update|addon)-tmp-/i,
    /^Uninstall_Depart\.(?:bat|command|sh)$/i,
    /(?:^|\/)state.*\.json$/i,
    /\.jsonl$/i,
    /\.wav$/i,
    /\.departbak$/i,
    /(?:^|\/)\.hygiene-local\.json$/i,
    /(?:^|\/)server\/relay\/(?:storybook|accents)\//i,
];

const TEXT_EXTS = new Set([
    '.js', '.mjs', '.cjs', '.json', '.html', '.css', '.py', '.md',
    '.yml', '.yaml', '.command', '.sh', '.bat', '.cmd', '.ps1', '.swift',
]);

// Generic structural privacy checks — zero hardcoded personal names, usernames, or private hostnames.
const PRIVACY_RULES = [
    { label: 'absolute macOS user path', re: /\/Users\/(?!alex\/|you\/)[A-Za-z0-9._-]+\// },
    { label: 'absolute Linux user path', re: /\/home\/(?!alex\/|you\/)[A-Za-z0-9._-]+\// },
    { label: 'absolute Windows user path', re: /\b[A-Za-z]:\\{1,2}Users\\{1,2}(?!alex\\|you\\)[A-Za-z0-9._-]+\\{1,2}/i },
    { label: 'private Tailscale tailnet domain', re: /\btail[0-9a-f]{4,}\.ts\.net\b/i },
    { label: 'private Tailscale CGNAT IP literal', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
    { label: 'personal home Documents/Models path', re: /~[/]Documents[/]Models\b/ },
    { label: 'leaked temp or relative file: path', re: /private[/]tmp[/]|"file:\.\.[/]/ },
];

const APP_COPY_RULES = [
    { label: 'macOS-specific UI copy', re: /\b(?:the Mac|your Mac|this Mac|on this Mac|Freeing Mac)\b/i },
];

function escapeRegexLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadLocalDenylist(rootDir) {
    const localFile = path.join(rootDir, '.hygiene-local.json');
    if (!fs.existsSync(localFile)) return [];
    try {
        const parsed = JSON.parse(fs.readFileSync(localFile, 'utf8'));
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.terms) ? parsed.terms : []);
        return list
            .map(s => String(s || '').trim())
            .filter(s => s.length >= 3)
            .map(term => ({ label: 'local denylist term', re: new RegExp(escapeRegexLiteral(term), 'i') }));
    } catch (err) {
        console.warn(`Warning: Failed to parse ${localFile}: ${err?.message || err}`);
        return [];
    }
}

export function auditFiles(rootDir, files) {
    const violations = [];
    const localRules = loadLocalDenylist(rootDir);
    for (const rel of files) {
        for (const re of FORBIDDEN_PATH_RES) {
            if (re.test(rel)) violations.push(`${rel}: forbidden release path`);
        }
        const ext = path.extname(rel).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        const full = path.join(rootDir, rel);
        if (!fs.existsSync(full)) continue;
        const text = fs.readFileSync(full, 'utf8');
        for (const r of PRIVACY_RULES) if (r.re.test(text)) violations.push(`${rel}: ${r.label}`);
        for (const r of localRules) if (r.re.test(text)) violations.push(`${rel}: ${r.label}`);
        if (/^(?:bin|server|shared|web)\//.test(rel)) {
            for (const r of APP_COPY_RULES) if (r.re.test(text)) violations.push(`${rel}: ${r.label}`);
        }
    }
    return violations;
}
