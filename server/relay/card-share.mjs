import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import sanitize from 'sanitize-filename';
import { isPathUnderParent } from '../util.mjs';
import { assertSafeExistingPath } from '../story-files.mjs';
import { MEMORY_URL_RE, STAGED_URL_RE } from '../../shared/lib/constants.js';

export const digest = data => createHash('sha256').update(data).digest('hex');
const record = value => value && typeof value === 'object' && !Array.isArray(value);

// Propose only changes made inside the Try. Conflicts require explicit
// approval against this exact proposal, including edit versus deletion.
function applyTryChanges(base, mine, current, renumber = null, conflict = () => { throw new Error('Card conflict'); }) {
    const was = new Map(base), now = new Map(mine), out = new Map(current);
    for (const id of new Set([...was.keys(), ...now.keys()])) {
        const prior = was.get(id), next = now.get(id), live = out.get(id);
        if (equal(next, prior) || equal(next, live)) continue;
        if (!equal(prior, live)) {
            if (!was.has(id) && renumber) {
                const [fresh, item] = renumber(next, out);
                out.set(fresh, item);
                continue;
            }
            if (record(prior) && record(live) && record(next)) {
                const fields = new Map(Object.entries(live));
                for (const key of new Set([...Object.keys(prior), ...Object.keys(next)])) {
                    if (equal(next[key], prior[key]) || equal(next[key], live[key])) continue;
                    if (!equal(live[key], prior[key])) conflict(id, key);
                    if (Object.hasOwn(next, key)) fields.set(key, next[key]);
                    else fields.delete(key);
                }
                out.set(id, Object.fromEntries(fields));
                continue;
            }
            conflict(id);
        }
        if (now.has(id)) out.set(id, next);
        else out.delete(id);
    }
    return [...out];
}

export function bookFile(dirs, name) {
    if (!name || sanitize(name + '.json') !== name + '.json') throw new Error('Invalid book name');
    const file = path.join(dirs.worlds, name + '.json');
    if (!isPathUnderParent(dirs.worlds, file)) throw new Error('Invalid book name');
    assertSafeExistingPath(dirs.worlds, file, { expect: 'file', label: 'book path' });
    return file;
}

function load(file) {
    const raw = fs.readFileSync(file);
    return { value: JSON.parse(raw), expected: digest(raw) };
}

// Rebuild the proposal on commit, synchronously, from authenticated
// directories. Only the digest, book names and conflict count go to the UI.
export function reviewCards(story, dirs) {
    const files = [];
    const books = [...story.shared.keys()];
    const pictures = story.chat?.[0]?.chat_metadata?.depart?.tryPictureCards;
    const conflicts = new Set();
    let pictureState, blocked = false;
    const stage = (file, value, expected) => {
        const data = JSON.stringify(value, null, 4);
        if (MEMORY_URL_RE.test(data) || STAGED_URL_RE.test(data)) throw new Error('Private picture');
        files.push({ file, data, expected });
    };
    try {
        for (const [name, { base, data }] of story.shared) {
            const file = bookFile(dirs, name);
            const { value, expected } = load(file);
            const entries = applyTryChanges(Object.entries(base.entries), Object.entries(data.entries), Object.entries(value.entries),
                (item, taken) => {
                    let uid = 0;
                    while (taken.has(String(uid)) || Object.hasOwn(data.entries, uid)) uid++;
                    return [String(uid), { ...item, uid }];
                }, id => conflicts.add(JSON.stringify([name, id])));
            stage(file, { ...value, entries: Object.fromEntries(entries) }, expected);
        }
        if (pictures) {
            const file = path.join(dirs.root, 'settings.json');
            assertSafeExistingPath(dirs.root, file, { expect: 'file', label: 'settings path' });
            const { value, expected } = fs.existsSync(file) ? load(file) : { value: {}, expected: null };
            const byId = list => (Array.isArray(list) ? list : []).map(card => [card.id, card]);
            const cards = applyTryChanges(byId(pictures.base), byId(pictures.cards), byId(value.pictureCards), null,
                id => conflicts.add(JSON.stringify([null, id]))).map(([, item]) => item);
            const removed = [...new Set([...(value.pictureCardsRemoved || []), ...(pictures.removed || [])])];
            pictureState = { pictureCards: cards, pictureCardsRemoved: removed,
                pictureCardsRevision: digest(JSON.stringify([cards, removed])) };
            Object.assign(value, pictureState);
            stage(file, value, expected);
        }
    } catch {
        // Missing/deleted books or invalid private references never get
        // recreated. The player can still explicitly keep a private fork.
        blocked = true;
    }
    const revisions = [...story.bookRevisions];
    const revision = digest(JSON.stringify([story.id, story.version, revisions, blocked,
        files.map(({ expected, data }) => [expected, digest(data)])]));
    return { review: { revision, books, revisions, pictures: !!pictures, blocked, conflicts: conflicts.size }, files, pictureState };
}
