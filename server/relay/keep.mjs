// Created exclusively by explicit Keep. No draft, Try identifier, prompt
// or unapproved shared edits in a manifest. A link to the chat commits it.
import fs from 'node:fs';
import path from 'node:path';
import { commitFiles } from '../commit-files.mjs';
import { isPathContained } from '../platform.mjs';
import { readHeaderSync } from '../story-files.mjs';
import { safeFileName } from '../util.mjs';

/**
 * Lineage backfill: when keeping a Try whose header has `forkOf.chat`
 * without `forkOf.parentIntegrity`, resolves the parent's `chat_metadata.integrity`
 * from the sibling saved story file atomically before staging.
 */
function enrichKeptChatLineage(chatPath, data) {
    if (typeof data !== 'string' || !data) return data;
    const nl = data.indexOf('\n');
    const firstLine = nl >= 0 ? data.slice(0, nl) : data;
    if (!firstLine.includes('"forkOf"')) return data;
    try {
        const header = JSON.parse(firstLine);
        const forkOf = header?.chat_metadata?.depart?.forkOf;
        if (!forkOf || typeof forkOf !== 'object' || forkOf.temporary || forkOf.parentIntegrity || !forkOf.chat) {
            return data;
        }
        const safeParent = safeFileName(String(forkOf.chat).replace(/\.jsonl$/i, ''));
        if (!safeParent) return data;
        const dir = path.dirname(chatPath);
        const parentPath = path.join(dir, `${safeParent}.jsonl`);
        if (!isPathContained(dir, parentPath) || !fs.existsSync(parentPath)) return data;
        const parentInt = readHeaderSync(parentPath)?.chat_metadata?.integrity;
        if (typeof parentInt !== 'string' || !parentInt) return data;
        forkOf.parentIntegrity = parentInt;
        const rest = nl >= 0 ? data.slice(nl) : '';
        return JSON.stringify(header) + rest;
    } catch {
        return data;
    }
}

export function publish(userRoot, files) {
    const lastIdx = files.length - 1;
    const ops = files.map(([file, data, expected], i) => {
        const payload = (i === lastIdx && !expected && String(file || '').endsWith('.jsonl'))
            ? enrichKeptChatLineage(file, data)
            : data;
        return expected
            ? { op: 'replace', to: file, data: payload, expectedSha256: expected, conflictError: 'Cards changed. Review again.' }
            : { op: 'write', to: file, data: payload };
    });
    commitFiles(userRoot, ops, {
        markerIndex: lastIdx,
        validateMarker: (marker) => marker?.op === 'write' && String(marker.to || '').endsWith('.jsonl'),
    });
}
