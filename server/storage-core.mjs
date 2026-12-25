import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { commitFiles } from './commit-files.mjs';
import { TRY_CHAT_RE, isTryArtifact } from './story-files.mjs';

// Per-server event bus for committed writes & moves. A failure in an observer
// (such as optional speech sync) must never turn a committed story save into an error.
export function createStoryEvents() {
    return new EventEmitter();
}

export function storySaved(file, lines, events = null) {
    if (!events) return;
    try { events.emit('saved', file, lines); } catch { /* speech is optional */ }
}

// Atomic replacements change the inode even when two saves have the same size and timestamp.
export function storyStamp(file) {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : 'missing';
}

export class StoryConflict extends Error {}

// Run immediately before the synchronous atomic write, after any asynchronous integrity checks.
export function checkStoryWrite(file, lines, serialized, expected) {
    const baseName = path.basename(file, '.jsonl');
    const chatMeta = lines?.[0]?.chat_metadata || null;
    if (isTryArtifact({ baseName, meta: chatMeta, serialized })) {
        throw new StoryConflict('A Try can only be saved by Keep.');
    }
    const stamp = storyStamp(file);
    if (expected !== undefined && stamp !== expected) throw new StoryConflict('This story changed on another device.');
    // Only the relay may create a Try's file. An old page must never recreate a discarded fork.
    if (TRY_CHAT_RE.test(baseName) && stamp === 'missing') {
        throw new StoryConflict('This Try is no longer open.');
    }
}

export function moveStory(dirs, avatar, from, to = null, events = null) {
    if (!fs.existsSync(from)) return false;
    const files = new Map([[from, to]]);
    if (avatar && events) events.emit('moving', dirs, avatar, from, to, files);
    const ops = [...files].map(([src, dest]) => (
        dest ? { op: 'move', from: src, to: dest } : { op: 'delete', from: src }
    ));
    commitFiles(dirs.root, ops, {
        markerIndex: 0,
        onDeferredCleanup: () => console.warn('Voice cleanup pending until restart'),
    });
    if (events) {
        try { events.emit('moved', dirs, avatar, from, to); } catch { /* observer is optional */ }
    }
    return true;
}
