/**
 * Depart Web UI Core Tests.
 * Covers api.js, store.js, stream.js/live-reveal.js, viewport.js, static asset & theme invariants,
 * branding checks, persistence/undo/redo/Do/Say grammar, and Gate wake recovery.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    startTestServer,
    makeSseResponse,
    makeMemoryStorage,
    withMockGlobals,
    makeMockEl,
    makeComposerEls,
    makeTurnRunnerOptions,
    makeSessionFlowOptions,
} from './lib/fixtures.mjs';
import { createApi } from '../web/js/api.js';
import { createStore } from '../web/js/store.js';
import { splitReasoning, parseSseChunk, streamRelayTurn, resumePendingTurn } from '../web/js/stream.js';
import { formatStaticProseHtml, createLiveReveal } from '../web/js/live-reveal.js';
import { html, raw, setHtml } from '../web/js/html.js';
import { createUiDialogs } from '../web/js/modals.js';
import { bindViewport, opensSoftwareKeyboard } from '../web/js/viewport.js';
import { createTurnRunner } from '../web/js/turn-runner.js';
import { createPersistenceController } from '../web/js/persistence.js';
import { createContinuityController } from '../web/js/continuity-ui.js';
import { createExtrasController } from '../web/js/extras.js';
import { readExpansion, ideasPrompt, parseMoves, sceneGuidance, sceneForTurn } from '../shared/lib/gameplay.js';
import { findStoryNames, mentionSentences, recapText, parseMemoryOutput, forkMetadata, jumpPrefix, selectMemories, MEMORY_REPLY_TOKENS } from '../shared/lib/memory.js';
import { setFact, currentFacts, continuityBank, summaryAt, invalidateRange, readContinuity, writeManualSummary, refreshRecap } from '../shared/lib/continuity.js';
import { buildStoryRequest } from '../shared/prompt-builder.mjs';
import { readCardDraft } from '../shared/lib/cards.js';
import { substituteMacros, scanStoryCards } from '../shared/story-cards.mjs';
import { createContinueBuffer } from '../shared/lib/prediction.js';
import {
    isSayLine,
    formatInput,
    toSecondPerson,
    properNouns,
    storyNameStats,
    fixNameCase,
    findSentenceBreaks,
    trimToLastSentence,
    wantsPlayerSpeech,
    parseIdeas,
    parseCardDraft,
    storyToText,
} from '../shared/lib/text.js';

test('api.js: strictly isolates Try endpoints from disk endpoints and retries once after Gate unlock', async () => {
    const calls = [];
    let lockedOnce = true;
    let unlockedCount = 0;

    const fakeFetch = async (url, opts = {}) => {
        calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
        if (url === '/api/ping' && lockedOnce) {
            lockedOnce = false;
            return new Response(JSON.stringify({ error: 'locked' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json', 'X-Depart-Gate': 'locked' },
            });
        }
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'X-Depart-Stamp': 'st-1', 'X-Depart-Book': '2' },
        });
    };

    const api = createApi({ fetchImpl: fakeFetch, onLocked: async () => { unlockedCount++; } });

    // Gate 401 retry
    const ping = await api.ping();
    assert.equal(ping.ok, true);
    assert.equal(unlockedCount, 1);

    // Try save MUST go to Relay memory, NEVER /api/chats/save
    await api.saveStory({ avatar: 'A.png', file: 'Try1', tryId: 'try-abc', lines: [{ chat_metadata: {} }] });
    assert.equal(calls.at(-1).url, '/api/relay/memory/chats/save');

    // Try book save MUST go to Relay memory, NEVER /api/books/edit
    await api.saveBook({ name: 'Book1', data: { entries: {} }, avatar: 'A.png', file: 'Try1', tryId: 'try-abc' });
    assert.equal(calls.at(-1).url, '/api/relay/memory/books/edit');

    // Saved story goes to /api/chats/save with X-Depart-If-Stamp
    await api.saveStory({ avatar: 'A.png', file: 'Main', lines: [{ chat_metadata: {} }], expectedStamp: 'st-0' });
    assert.equal(calls.at(-1).url, '/api/chats/save');
    assert.equal(calls.at(-1).headers['X-Depart-If-Stamp'], 'st-0');

    // model switch sends { model: id } matching server/relay/index.mjs
    await api.switchModel('glistening-gem');
    assert.equal(calls.at(-1).url, '/api/relay/models/switch');
    assert.deepEqual(JSON.parse(calls.at(-1).body), { model: 'glistening-gem' });

    // deleteImage MUST isolate Try images strictly to Relay memory endpoint
    await api.deleteImage({ path: 'api/relay/memory/deadbeef01234567/depart-1.jpg', tryId: 'deadbeef01234567' });
    assert.equal(calls.at(-1).url, '/api/relay/memory/images/delete');
    await api.deleteImage({ path: 'user/images/Narrator/depart-2.jpg', tryId: '' });
    assert.equal(calls.at(-1).url, '/api/images/delete');
});

test('store.js: StorySession aborts on switch, isolates Try settings & drafts from storage, and undo/redo work', () => {
    const map = new Map();
    const fakeStorage = {
        getItem: k => map.get(k) ?? null,
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: k => map.delete(k),
    };
    const store = createStore({ storage: fakeStorage });

    // Saved story persists draft & settings (account-namespaced v2 key)
    const s1 = store.beginSession({ avatar: 'A.png', file: 'Main', lines: [{ chat_metadata: {} }, { is_user: false, mes: 'One' }] });
    store.saveDraft('Saved draft');
    assert.equal(map.get('depart_draft_v2:default-user:A.png::Main'), 'Saved draft');
    store.updateSetting('length', 'long');
    assert.equal(store.state.settings.length, 'long');

    // Switching to Try aborts old session controller, never writes Try draft or Try setting to persistent state
    const s2 = store.beginSession({ avatar: 'A.png', file: 'Try1', tryId: 'try-1', lines: [{ chat_metadata: {} }, { is_user: false, mes: 'Try start' }] });
    assert.equal(s1.controller.signal.aborted, true);
    assert.equal(s2.controller.signal.aborted, false);
    store.saveDraft('Secret Try draft');
    assert.equal([...map.keys()].some(k => k.includes('Try1')), false, 'Try draft must never hit localStorage');
    store.updateSetting('length', 'short');
    assert.equal(store.activeSettings().length, 'short');
    assert.equal(store.state.settings.length, 'long', 'Try setting change must not mutate saved settings');

    // Undo / Redo
    store.pushUndoSnapshot();
    store.state.session.lines.push({ is_user: true, mes: '> You look around.' });
    assert.equal(store.getMessages().length, 2);
    assert.equal(store.undo(), true);
    assert.equal(store.getMessages().length, 1);
    assert.equal(store.redo(), true);
    assert.equal(store.getMessages().length, 2);
});

test('stream.js: strips Qwen <think> & Gemma <|channel>thought, parses split SSE chunks, and splits sentences', () => {
    const q = splitReasoning('<think>hidden reasoning</think>\n\nThe lantern swings.');
    assert.equal(q.text, 'The lantern swings.');
    assert.equal(q.reasoning, 'hidden reasoning');
    assert.equal(q.inThought, false);

    const open = splitReasoning('<|channel>thought\nstill planning...');
    assert.equal(open.text, '');
    assert.equal(open.inThought, true);

    const g = splitReasoning('<|channel>thought\nplan<channel|>Eva nods once.');
    assert.equal(g.text, 'Eva nods once.');

    // Split SSE across two chunks
    const p1 = parseSseChunk('', 'data: {"choices":[{"text":"Hel');
    assert.equal(p1.delta, '');
    const p2 = parseSseChunk(p1.carry, 'lo!"}]}\n\ndata: [DONE]\n\n');
    assert.equal(p2.delta, 'Hello!');
    assert.equal(p2.done, true);

    const lineBreaks = findSentenceBreaks('First line. "Second line!" Third.');
    assert.equal(lineBreaks.length, 3);
});

test('viewport.js: tracks 402x812 -> 402x416 keyboard transitions cleanly and snaps scrollY to 0', () => {
    const listeners = new Map();
    const styles = new Map();
    const classes = new Set();
    let scrolledTo = null;
    const vvListeners = new Map();
    const vv = {
        height: 812,
        offsetTop: 0,
        addEventListener: (k, fn) => vvListeners.set(k, fn),
        removeEventListener: (k) => vvListeners.delete(k),
    };
    const fakeWin = {
        innerHeight: 812,
        scrollY: 0,
        scrollX: 0,
        visualViewport: vv,
        scrollTo: (x, y) => { scrolledTo = [x, y]; fakeWin.scrollX = x; fakeWin.scrollY = y; },
        addEventListener: (k, fn) => listeners.set(k, fn),
        removeEventListener: (k) => listeners.delete(k),
    };
    const appEl = {
        style: { setProperty: (k, v) => styles.set(k, v) },
        classList: { toggle: (c, on) => on ? classes.add(c) : classes.delete(c) },
    };
    const scrollEl = { scrollHeight: 1200, scrollTop: 700, clientHeight: 500 };

    const vp = bindViewport({ appEl, scrollEl, win: fakeWin });
    assert.equal(styles.get('--app-h'), '812px');
    assert.equal(vp.isKeyboardOpen(), false);

    // Simulate iPhone keyboard opening + iOS layout viewport scroll kick
    vv.height = 416;
    vv.offsetTop = 0;
    fakeWin.scrollY = 240;
    vvListeners.get('resize')();
    assert.equal(styles.get('--app-h'), '416px');
    assert.equal(vp.isKeyboardOpen(), true);
    assert.equal(classes.has('kb-open'), true);
    assert.deepEqual(scrolledTo, [0, 0]);
    assert.equal(scrollEl.scrollTop, 1200, 'near-bottom scroll stays pinned to latest text');

    // Simulate keyboard closing
    vv.height = 812;
    vvListeners.get('resize')();
    assert.equal(styles.get('--app-h'), '812px');
    assert.equal(vp.isKeyboardOpen(), false);
    assert.equal(classes.has('kb-open'), false);
    vp.destroy();
});

test('viewport.js: fixes iOS standalone black-translucent chin gap while staying exact on Safari, iPad Split View, Android, and desktop', () => {
    function makeEnv({ standalone = false, coarse = false, sw = 402, sh = 874, iw = 402, ih = 812, vvH = 812, safeTop = 0, activeTag = '' } = {}) {
        const listeners = new Map();
        const vvListeners = new Map();
        const appStyles = new Map();
        const rootStyles = new Map();
        const classes = new Set();
        const vv = {
            width: iw,
            height: vvH,
            offsetTop: 0,
            addEventListener: (k, fn) => vvListeners.set(k, fn),
            removeEventListener: (k) => vvListeners.delete(k),
        };
        const doc = {
            hidden: false,
            activeElement: activeTag ? { tagName: activeTag } : null,
            documentElement: { style: { setProperty: (k, v) => rootStyles.set(k, v) } },
            addEventListener() {},
            removeEventListener() {},
        };
        const win = {
            navigator: { standalone },
            screen: { width: sw, height: sh },
            innerWidth: iw,
            innerHeight: ih,
            scrollX: 0,
            scrollY: 0,
            visualViewport: vv,
            document: doc,
            matchMedia: (q) => ({ matches: q.includes('coarse') ? coarse : (q.includes('standalone') ? standalone : false) }),
            getComputedStyle: () => ({ paddingTop: `${safeTop}px` }),
            scrollTo() {},
            addEventListener: (k, fn) => listeners.set(k, fn),
            removeEventListener: (k) => listeners.delete(k),
        };
        const appEl = {
            style: { setProperty: (k, v) => appStyles.set(k, v) },
            classList: { toggle: (c, on) => on ? classes.add(c) : classes.delete(c) },
        };
        const vp = bindViewport({ appEl, win });
        return { vp, win, vv, doc, appStyles, rootStyles, classes, fireResize: () => vvListeners.get('resize')?.() };
    }

    // 1. iPhone 16 Pro standalone PWA (black-translucent): 62px chin shortfall compensated to 874px, keyboard still works, rotation snaps to 402px
    const ios = makeEnv({ standalone: true, coarse: true, sw: 402, sh: 874, iw: 402, ih: 812, vvH: 812, safeTop: 62 });
    assert.equal(ios.appStyles.get('--app-h'), '874px');
    assert.equal(ios.rootStyles.get('--app-h'), '874px', 'syncs --app-h onto :root for sibling overlays');
    assert.equal(ios.rootStyles.get('--app-full-h'), '874px');
    assert.equal(ios.vp.isKeyboardOpen(), false);
    // Open keyboard (538px visible above 336px keyboard)
    ios.doc.activeElement = { tagName: 'TEXTAREA' };
    ios.vv.height = 538;
    ios.fireResize();
    assert.equal(ios.appStyles.get('--app-h'), '538px');
    assert.equal(ios.rootStyles.get('--app-full-h'), '874px');
    assert.equal(ios.vp.isKeyboardOpen(), true);
    // Close keyboard -> restores full 874px without chin gap
    ios.doc.activeElement = null;
    ios.vv.height = 812;
    ios.fireResize();
    assert.equal(ios.appStyles.get('--app-h'), '874px');
    assert.equal(ios.vp.isKeyboardOpen(), false);
    // Rotate to landscape (874x402, safeTop=0)
    ios.win.innerWidth = 874;
    ios.win.innerHeight = 402;
    ios.vv.width = 874;
    ios.vv.height = 402;
    ios.win.getComputedStyle = () => ({ paddingTop: '0px' });
    ios.fireResize();
    assert.equal(ios.appStyles.get('--app-h'), '402px');
    assert.equal(ios.rootStyles.get('--app-full-h'), '402px');
    ios.vp.destroy();

    // 2. Old non-black-translucent iOS WebClip (safeTop=0): must NOT inflate 812px to 874px
    const oldClip = makeEnv({ standalone: true, coarse: true, sw: 402, sh: 874, iw: 402, ih: 812, vvH: 812, safeTop: 0 });
    assert.equal(oldClip.appStyles.get('--app-h'), '812px');
    oldClip.vp.destroy();

    // 3. Regular iOS Safari browser tab (standalone=false): respects Safari toolbar height (726px)
    const safariTab = makeEnv({ standalone: false, coarse: true, sw: 402, sh: 874, iw: 402, ih: 726, vvH: 726, safeTop: 0 });
    assert.equal(safariTab.appStyles.get('--app-h'), '726px');
    safariTab.vp.destroy();

    // 4. iPad Split View standalone (innerWidth 507 != screen.width 1024): uses scene height, not screen height
    const ipadSplit = makeEnv({ standalone: true, coarse: true, sw: 1024, sh: 1366, iw: 507, ih: 1300, vvH: 1300, safeTop: 24 });
    assert.equal(ipadSplit.appStyles.get('--app-h'), '1300px');
    ipadSplit.vp.destroy();

    // 5. Desktop browser vertical window shrink (1280x900 -> 1280x650): updates cleanly and NEVER triggers .kb-open
    const desk = makeEnv({ standalone: false, coarse: false, sw: 1728, sh: 1117, iw: 1280, ih: 900, vvH: 900, safeTop: 0 });
    assert.equal(desk.appStyles.get('--app-h'), '900px');
    desk.win.innerHeight = 650;
    desk.vv.height = 650;
    desk.fireResize();
    assert.equal(desk.appStyles.get('--app-h'), '650px');
    assert.equal(desk.rootStyles.get('--app-full-h'), '650px');
    assert.equal(desk.vp.isKeyboardOpen(), false);
    assert.equal(desk.classes.has('kb-open'), false);
    desk.vp.destroy();

    // 6. Android Chrome (interactive-widget=resizes-content): innerHeight & vv.height shrink together while typing
    const android = makeEnv({ standalone: false, coarse: true, sw: 412, sh: 915, iw: 412, ih: 840, vvH: 840, safeTop: 0 });
    android.doc.activeElement = { tagName: 'TEXTAREA' };
    android.win.innerHeight = 520;
    android.vv.height = 520;
    android.fireResize();
    assert.equal(android.appStyles.get('--app-h'), '520px');
    assert.equal(android.vp.isKeyboardOpen(), true);
    android.doc.activeElement = null;
    android.win.innerHeight = 840;
    android.vv.height = 840;
    android.fireResize();
    assert.equal(android.appStyles.get('--app-h'), '840px');
    assert.equal(android.vp.isKeyboardOpen(), false);
    android.vp.destroy();
});

test('viewport.js: iOS standalone focusin settle recovery, calibrated fallback when wedged, non-keyboard/Try/chip-bounce guards, sheet scrollIntoView, and instant real-vv yield', () => {
    // 0. Strict opensSoftwareKeyboard predicate rejects readonly, range, checkbox, file, disabled, inert, inputMode=none, select
    assert.equal(opensSoftwareKeyboard({ tagName: 'TEXTAREA' }), true);
    assert.equal(opensSoftwareKeyboard({ tagName: 'TEXTAREA', readOnly: true }), false, 'readonly textarea (#sharePreview) must NOT trigger keyboard fallback');
    assert.equal(opensSoftwareKeyboard({ tagName: 'TEXTAREA', getAttribute: (k) => (k === 'readonly' ? '' : null) }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'text' }), true);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'search' }), true);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'password' }), true);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'range' }), false, 'range slider must NOT trigger keyboard fallback');
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'checkbox' }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'file' }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'text', disabled: true }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'INPUT', type: 'text', inputMode: 'none' }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'SELECT' }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'TEXTAREA', isConnected: false }), false);
    assert.equal(opensSoftwareKeyboard({ tagName: 'DIV', isContentEditable: true }), true);

    const docListeners = new Map();
    const winListeners = new Map();
    const vvListeners = new Map();
    const timers = [];
    let nextTimerId = 1;
    const appStyles = new Map();
    const rootStyles = new Map();
    const classes = new Set();
    const storage = makeMemoryStorage();
    let allowPersist = false; // Simulate Try active first
    const vv = {
        width: 393,
        height: 793,
        offsetTop: 0,
        scale: 1,
        addEventListener: (k, fn) => vvListeners.set(k, fn),
        removeEventListener: (k) => vvListeners.delete(k),
    };
    const doc = {
        hidden: false,
        activeElement: null,
        documentElement: { style: { setProperty: (k, v) => rootStyles.set(k, v) } },
        addEventListener: (k, fn) => docListeners.set(k, fn),
        removeEventListener: (k) => docListeners.delete(k),
    };
    const win = {
        navigator: { standalone: true },
        screen: { width: 393, height: 852 },
        innerWidth: 393,
        innerHeight: 793,
        scrollX: 0,
        scrollY: 0,
        visualViewport: vv,
        document: doc,
        matchMedia: (q) => ({ matches: q.includes('coarse') || q.includes('standalone') }),
        getComputedStyle: () => ({ paddingTop: '59px' }),
        scrollTo: (x, y) => {
            win.scrollX = x;
            win.scrollY = y;
            if (y === 0) vv.offsetTop = 0;
        },
        setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.push({ id, ms, fn, cleared: false });
            return id;
        },
        clearTimeout: (id) => {
            const t = timers.find(x => x.id === id);
            if (t) t.cleared = true;
        },
        addEventListener: (k, fn) => winListeners.set(k, fn),
        removeEventListener: (k) => winListeners.delete(k),
    };
    const appEl = {
        style: { setProperty: (k, v) => appStyles.set(k, v) },
        classList: { toggle: (c, on) => on ? classes.add(c) : classes.delete(c) },
    };

    const vp = bindViewport({ appEl, win, storage, canPersist: () => allowPersist });
    assert.equal(appStyles.get('--app-h'), '852px');

    // 1. Dropped visualViewport.resize + innerHeight/vv desync + Try-safe calibration (RAM only during Try)
    const ta = { tagName: 'TEXTAREA' };
    doc.activeElement = ta;
    timers.length = 0;
    docListeners.get('focusin')({ target: ta });
    win.innerHeight = 480; // 852 - 480 = 372px real keyboard height
    win.scrollY = 180;
    vv.offsetTop = 180;
    const settle350 = timers.find(t => t.ms === 350 && !t.cleared);
    assert.ok(settle350, 'focusin must schedule settle timer');
    settle350.fn();
    assert.equal(appStyles.get('--app-h'), '480px', 'must honor shrunk innerHeight while typing even when vv.height is stale');
    assert.equal(appStyles.get('--app-y'), '0px', 'must re-read vv.offsetTop AFTER scrollTo(0,0)');
    assert.equal(vp.isKeyboardOpen(), true);
    assert.equal(classes.has('kb-open'), true);
    assert.equal(storage.map.size, 0, 'Try active (canPersist=false) must NOT persist calibration to localStorage');

    // Normal story (canPersist=true) persists calibration keyed by screen geometry
    allowPersist = true;
    win.innerHeight = 480;
    vv.height = 480;
    vvListeners.get('resize')();
    assert.deepEqual(JSON.parse(storage.getItem('depart_ios_kb_v1')), { '393x852': 372 });

    // 2. Dismissing keyboard restores full 852px cleanly
    doc.activeElement = null;
    win.innerHeight = 793;
    vv.height = 793;
    docListeners.get('focusout')();
    const blurSettle = timers.filter(t => t.ms === 320 && !t.cleared).pop();
    blurSettle.fn();
    assert.equal(appStyles.get('--app-h'), '852px');
    assert.equal(vp.isKeyboardOpen(), false);

    // 3. Wedged iOS 26 WebApp.app (vv.height & innerHeight BOTH frozen at 793): 280ms calibrated fallback engages + scrolls sheet input
    let scrolledSheetInput = 0;
    const sheetInput = {
        tagName: 'TEXTAREA',
        closest: (sel) => (sel.includes('.dep-sheet-body') ? {} : null),
        getBoundingClientRect: () => ({ top: 520, bottom: 600 }),
        scrollIntoView: () => { scrolledSheetInput++; },
    };
    doc.activeElement = sheetInput;
    timers.length = 0;
    docListeners.get('focusin')({ target: sheetInput });
    const armTimer = timers.find(t => t.ms === 280 && !t.cleared);
    assert.ok(armTimer, 'standalone phone focusin must arm 280ms fallback timer');
    armTimer.fn();
    // Calibrated 372px + 8px cushion = 380px -> 852 - 380 = 472px
    assert.equal(appStyles.get('--app-h'), '472px', 'calibrated fallback must lift --app-h above wedged keyboard');
    assert.equal(vp.isKeyboardOpen(), true);
    assert.equal(classes.has('kb-open'), true);
    assert.equal(scrolledSheetInput, 1, 'fallback must scroll focused sheet/modal input into view');
    const snap = vp.getLastFocusSnapshot();
    assert.equal(snap?.fallbackUsed, true);
    assert.equal(snap?.calibratedKbH, 372);
    assert.equal(snap?.appH, 472);

    // 4. Chip-tap bounce guard: brief focusout -> focusin within 100ms keeps fallback steady with 0ms drop
    doc.activeElement = null;
    docListeners.get('focusout')();
    const releaseTimer = timers.find(t => t.ms === 100 && !t.cleared);
    assert.ok(releaseTimer, 'focusout must debounce fallback teardown by 100ms');
    assert.equal(appStyles.get('--app-h'), '472px', 'must stay lifted during 100ms chip-tap debounce');
    doc.activeElement = ta;
    docListeners.get('focusin')({ target: ta });
    assert.equal(releaseTimer.cleared, true, 're-focusing keyboard target must cancel pending teardown');
    assert.equal(appStyles.get('--app-h'), '472px');

    // 5. Instant 0ms yield to real WebKit height if WebKit recovers mid-typing
    vv.height = 490;
    vvListeners.get('resize')();
    assert.equal(appStyles.get('--app-h'), '490px', 'real visualViewport shrink must override fallback immediately');
    assert.deepEqual(JSON.parse(storage.getItem('depart_ios_kb_v1')), { '393x852': 362 });

    // 6. External :root mutation (Gate syncStandaloneGateHeight) is overwritten on sync() / depart-foreground-ready
    doc.activeElement = null;
    vv.height = 793;
    vvListeners.get('resize')();
    rootStyles.set('--app-full-h', '793px');
    winListeners.get('depart-foreground-ready')();
    assert.equal(rootStyles.get('--app-full-h'), '852px', 'depart-foreground-ready must force-republish --app-full-h');

    // 7. iPad standalone (shortSide 820 > 500) must NEVER arm phone keyboard fallback
    win.screen = { width: 820, height: 1180 };
    win.innerWidth = 820;
    win.innerHeight = 1156;
    vv.width = 820;
    vv.height = 1156;
    const ipadVp = bindViewport({ appEl, win, storage });
    doc.activeElement = ta;
    timers.length = 0;
    docListeners.get('focusin')({ target: ta });
    assert.equal(timers.some(t => t.ms === 280 && !t.cleared), false, 'iPad standalone must never arm phone fallback');
    ipadVp.destroy();
    vp.destroy();
});

test('web/ static assets serve cleanly with zero 404s and preserve architecture boundaries', async t => {
    const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
    const { base } = await startTestServer(t, { prefix: 'dep-s2-', disableRelay: true });

    const webJsFiles = fs.readdirSync(path.join(webDir, 'js')).filter(f => f.endsWith('.js')).sort();
    const sharedDir = path.resolve(webDir, '../shared');
    const sharedLibFiles = fs.readdirSync(path.join(sharedDir, 'lib')).filter(f => f.endsWith('.js')).sort();
    const guideAssetsDir = path.join(webDir, 'assets', 'guide');
    const guideShots = fs.existsSync(guideAssetsDir)
        ? fs.readdirSync(guideAssetsDir).filter(f => /\.(?:jpg|jpeg|png|webp)$/i.test(f)).sort()
        : [];
    const paths = [
        '/', '/about', '/help', '/guide', '/manifest.json', '/style.css', '/guide.css', '/apple-touch-icon.png', '/icons/icon.svg',
        ...guideShots.map(f => `/assets/guide/${f}`),
        ...webJsFiles.map(f => `/js/${f}`),
        '/shared/prompt-presets.mjs', '/shared/prompt-format.mjs',
        ...sharedLibFiles.map(f => `/shared/lib/${f}`),
    ];
    for (const p of paths) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, `asset ${p} returned ${res.status}`);
    }

    // Architecture invariant: browser code must NOT load server-only prompt/capability/card compilers
    const forbiddenBrowserImports = /from\s+['"][^'"]*(?:prompt-builder\.mjs|story-cards\.mjs|model-capabilities\.js)['"]/;
    for (const ent of fs.readdirSync(path.join(webDir, 'js'))) {
        if (!ent.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(webDir, 'js', ent), 'utf8');
        assert.doesNotMatch(src, forbiddenBrowserImports, `web/js/${ent} must not import server-only prompt/capability modules`);
    }

    // Architecture invariant: single-source theme-tokens.js matches server/gate/themes.mjs and static web/style.css
    const { THEME_IDS, THEME_META_COLORS } = await import('../shared/lib/theme-tokens.js');
    const { GATE_THEMES, GATE_THEME_META } = await import('../server/gate/themes.mjs');
    const styleCss = fs.readFileSync(path.join(webDir, 'style.css'), 'utf8');
    assert.deepEqual(GATE_THEME_META, THEME_META_COLORS);
    for (const id of THEME_IDS) {
        assert.equal(GATE_THEMES[id]?.bgColor, THEME_META_COLORS[id], `GATE_THEMES.${id}.bgColor must match THEME_META_COLORS`);
        assert.ok(styleCss.toLowerCase().includes(THEME_META_COLORS[id].toLowerCase()), `web/style.css must contain theme color ${THEME_META_COLORS[id]} for ${id}`);
    }

    // /guide search helper unit checks (keeps exported search helpers exercised & verified)
    const { tokenizeQuery, matchesTerms } = await import('../web/js/guide.js');
    assert.deepEqual(tokenizeQuery('  Whisper   Banter  '), ['whisper', 'banter']);
    assert.deepEqual(tokenizeQuery(''), []);
    assert.equal(matchesTerms('Say mode with Whisper tone and Banter vibe', ['whisper', 'banter']), true);
    assert.equal(matchesTerms('Say mode with Whisper tone only', ['whisper', 'banter']), false);
    assert.equal(matchesTerms('Anything matches empty terms', []), true);
});

test('session regressions: Try draft/image isolation, Undo metadata vs bookmarks, private-view facts, and prediction allowlist', async () => {
    // 1. store.js: starting a Try clears saved story draft; Undo preserves Plot metadata while delete-Undo restores bookmarks
    const store = createStore({ storage: null });
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'MainStory',
        lines: [
            { chat_metadata: { depart: { title: 'Main', essentials: 'Initial', bookmarks: [{ index: 0 }, { index: 2 }], memories: [{ from: 0, to: 1, text: 'm0' }] } } },
            { is_user: false, mes: 'Passage 0' },
            { is_user: true, mes: '> You step forward.' },
            { is_user: false, mes: 'Passage 2' },
        ],
    });
    store.state.draftText = 'Secret saved draft';
    // Normal turn undo preserves subsequent Plot Essentials edits
    store.pushUndoSnapshot();
    store.state.session.lines.push({ is_user: false, mes: 'Passage 3' });
    store.getMeta().essentials = 'Updated Plot Essentials';
    assert.equal(store.undo(), true);
    assert.equal(store.getMessages().length, 3);
    assert.equal(store.getMeta().essentials, 'Updated Plot Essentials', 'Undo must not wipe Plot Essentials saved after turn');

    // Delete-passage undo restores bookmarks & memories without touching Plot Essentials
    store.pushUndoSnapshot({ trackBookmarks: true, trackMemories: true });
    store.state.session.lines.splice(1, 1); // delete Passage 0
    store.getMeta().bookmarks = [{ index: 1 }];
    store.getMeta().memories = [];
    assert.equal(store.undo(), true);
    assert.equal(store.getMessages().length, 3);
    assert.deepEqual(store.getMeta().bookmarks, [{ index: 0 }, { index: 2 }]);
    assert.equal(store.getMeta().memories.length, 1);
    assert.equal(store.getMeta().essentials, 'Updated Plot Essentials');
    assert.equal(store.redo(), true);
    assert.deepEqual(store.getMeta().bookmarks, [{ index: 1 }]);

    // Starting a Try clears saved draftText so saved drafts never leak into a fresh Try
    store.state.draftText = 'Saved draft leak test';
    store.beginSession({ avatar: 'Narrator.png', file: 'Depart Try abc', tryId: 'abc123', parent: 'MainStory', lines: [{}] });
    assert.equal(store.state.draftText, '');

    // 2. api.js: deleting an inherited parent picture inside a Try does NOT call disk or memory delete endpoints
    const calls = [];
    const api = createApi({
        fetchImpl: async (url) => {
            calls.push(url);
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
    });
    const inherited = await api.deleteImage({ path: '/user/images/Narrator/parent-pic.jpg', tryId: 'abc123' });
    assert.equal(inherited.ok, true);
    assert.equal(inherited.inherited, true);
    assert.equal(calls.length, 0, 'Inherited Try picture delete must never hit server delete endpoints');

    // 3. continuity.js: setFact rejects blank topic for private-view fields, accepts valid topic, allows reset
    const cMeta = {};
    assert.equal(setFact(cMeta, 'Maren', 'knowledge', 'Knows the cipher', 2, false, ''), false);
    assert.equal(setFact(cMeta, 'Maren', 'knowledge', 'Knows the cipher', 2, false, 'harbour key'), true);
    assert.equal(setFact(cMeta, 'Maren', 'knowledge', '', 2, true, ''), true);

    // 4. prediction.js: createContinueBuffer accepts depart_prompt_token and openai-compat
    let clock = 1000;
    const sent = [];
    const owner = { avatar: 'Narrator.png', file: 'MainStory', tryId: '' };
    const buf = createContinueBuffer({
        send: async (sub, body) => { sent.push({ sub, body }); return { status: 202 }; },
        device: 'dev-1',
        sameStory: (o) => o === owner,
        now: () => clock,
        makeKey: () => 'pred-key-1',
    });
    const sig1 = new AbortController().signal;
    buf.bind(sig1, owner);
    clock += 1000;
    buf.completed(1, owner, sig1, false, 'normal');
    clock += 2000;
    const sig2 = new AbortController().signal;
    buf.bind(sig2, owner);
    clock += 1000;
    buf.completed(2, owner, sig2, false, 'normal');
    clock += 8000;
    await buf.prepare(async () => ({
        depart_prompt_token: 'tok-123',
        depart_chat: owner.file,
        depart_avatar: owner.avatar,
        depart_try_id: '',
        api_type: 'openai-compat',
    }), () => true, 3);
    assert.equal(sent.length, 1, 'createContinueBuffer must submit /predict when depart_prompt_token + openai-compat are used');
    assert.equal(sent[0].sub, '/predict');
    assert.equal(sent[0].body.data.depart_prompt_token, 'tok-123');
    buf.cancel();
});

test('text & formatting regressions: properNouns/storyNameStats, sentence-initial toSecondPerson, and Do-mode formatInput', () => {
    // British single-quoted dialogue and stopwords never corrupt player text casing
    const nouns = properNouns("She looked toward the tower.' Behind her, Mara watched quietly.");
    assert.equal(nouns.includes('Behind'), false, 'Single-quoted sentence boundary must exclude Behind');
    assert.equal(nouns.includes('Mara'), true, 'Mid-sentence proper noun Mara must still be detected');

    const msgs = [
        { is_user: false, mes: "His Lordship arrived. 'Stay,' he said.' Behind the door, Mara waited." },
        { is_user: false, mes: "His Lordship smiled. 'Soon,' he said.' Behind the curtain, Mara listened." },
        { is_user: false, mes: "Behind the gate, Mara spoke to His Lordship." },
    ];
    const stats = storyNameStats(msgs);
    assert.equal(stats.has('his'), false, 'Stopword "his" must never be promoted into storyNameStats');
    assert.equal(stats.has('behind'), false, 'Stopword "behind" must never be promoted into storyNameStats');
    assert.equal(stats.get('mara')?.spelling, 'Mara');
    assert.equal(fixNameCase('I wait behind his chair and nod to mara', null, msgs), 'I wait behind his chair and nod to Mara');

    // sentence-initial I/My keep capitalization after sentence boundaries
    assert.equal(toSecondPerson('I wait. I listen.'), 'You wait. You listen.');
    assert.equal(toSecondPerson('I listen and I wait.'), 'You listen and you wait.');
    assert.equal(toSecondPerson("I'm ready. I've packed."), "You're ready. You've packed.");
    assert.equal(toSecondPerson('"Stop!" I shout.'), '"Stop!" you shout.');
    assert.equal(formatInput('I wait. I listen.', 'do', []).text, '> You wait. You listen.');
    assert.equal(formatInput('My hand shakes. My heart races.', 'do', []).text, '> Your hand shakes. Your heart races.');
    assert.equal(formatInput('I pause, then I step inside.', 'do', []).text, '> You pause, then you step inside.');

    // Do-mode formatInput never prepends "You " before We/If subordinate clauses
    assert.equal(formatInput('We ease the Patient Wren into Berth Four.', 'do', []).text, '> We ease the Patient Wren into Berth Four.');
    assert.equal(formatInput("We're stepping back quietly.", 'do', []).text, "> We're stepping back quietly.");
    assert.equal(formatInput('If Company-LEDGER is listening, I stay silent.', 'do', []).text, '> If Company-LEDGER is listening, you stay silent.');
    assert.equal(formatInput('When the guards pass, we slip through the gate.', 'do', []).text, '> When the guards pass, we slip through the gate.');
    assert.equal(formatInput('If the door is unlocked, open it', 'do', []).text, '> If the door is unlocked, open it.');
    assert.equal(formatInput('Inspect the lantern', 'do', []).text, '> You inspect the lantern.');
    assert.equal(formatInput('Slowly open the door', 'do', []).text, '> You slowly open the door.');
});

test('turn lifecycle regression: runGeneration enters active/progress immediately and aborts background helpers', async () => {
    const store = createStore();
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'TestStory',
        lines: [
            { chat_metadata: { depart: { title: 'Test' } } },
            { name: 'Narrator', is_user: false, mes: 'An iron lantern sways above the wet pier.' },
            { name: 'Alex', is_user: true, mes: '> You look toward the fog.' },
        ],
    });

    let bgAborted = false;
    let releaseNonBg = null;
    const api = {
        acquireWakeLock() {},
        releaseWakeLock() {},
        abortTurn() {},
        async helper(_params, signal) {
            return new Promise((resolve, reject) => {
                if (releaseNonBg === 'arm') {
                    releaseNonBg = () => resolve({ text: 'done', restored: true });
                }
                signal?.addEventListener('abort', () => {
                    bgAborted = true;
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                }, { once: true });
            });
        },
        async buildPrompt() { return { prompt: 'p', stop: [] }; },
    };

    const trOpts = makeTurnRunnerOptions({
        store,
        api,
        continuity: { runAutoMemory: async () => 0, memorizedThrough: () => 0 },
    });
    const { readProgressEl } = trOpts;
    const runner = createTurnRunner(trOpts);

    // 1. Background auto-memory helper is aborted immediately while generating.active & spinner are already on
    const bgJob = runner.runFaithfulHelper({ systemPrompt: 'sys', prompt: 'mem', background: true }).catch(() => 'aborted');
    const genPromise = runner.runGeneration({ type: 'normal' });
    assert.equal(store.state.generating.active, true, 'generating.active must turn true immediately before waiting');
    assert.equal(readProgressEl.hidden, false, 'progress spinner must show immediately before waiting');
    assert.equal(bgAborted, true, 'background helper signal must abort immediately when a turn starts');
    await bgJob;
    await runner.stopGeneration();
    await genPromise;
    assert.equal(store.state.generating.active, false, 'generating.active resets cleanly on abort');
    assert.equal(readProgressEl.hidden, true, 'progress spinner hides cleanly on abort');
    assert.equal(store.state.session.lines[0].chat_metadata.depart.title, 'Test', 'header line[0] untouched');

    // 2. Non-background helper is NOT aborted, but spinner is active and Stop cleans up safely without touching lines[0]
    releaseNonBg = 'arm';
    const manualJob = runner.runFaithfulHelper({ systemPrompt: 'sys', prompt: 'manual', background: false });
    const genPromise2 = runner.runGeneration({ type: 'normal' });
    assert.equal(store.state.generating.active, true, 'generating.active must turn true while awaiting manual helper');
    assert.equal(readProgressEl.hidden, false, 'progress spinner must show while awaiting manual helper');
    await runner.stopGeneration();
    await genPromise2;
    assert.equal(store.state.generating.active, false, 'stopGeneration while awaiting manual helper resets active=false');
    assert.equal(readProgressEl.hidden, true, 'stopGeneration while awaiting manual helper hides spinner');
    assert.equal(store.state.session.lines.length, 3, 'no phantom line pushed or header removed');
    releaseNonBg();
    await manualJob;
});

test('core regressions: continuity safety, undo/redo, fact shifting, parsers, prose edge cases, and SSE clean-EOF recovery', async () => {
    // 1. Undefined meta.memories never crashes currentFacts, summaryAt, invalidateRange, or forkMetadata
    const emptyMeta = {};
    assert.deepEqual(currentFacts(emptyMeta), []);
    assert.equal(summaryAt(emptyMeta), '');
    assert.equal(setFact(emptyMeta, 'Maren', 'location', 'harbor', 0), true);
    assert.equal(currentFacts(emptyMeta).length, 1);
    assert.equal(summaryAt(emptyMeta), '');
    const forked = forkMetadata({ depart: { continuityVersion: 1, bookmarks: [{ index: 1 }, { index: 8 }] } }, {
        index: 3, total: 10, parentId: 'p', parentTitle: 'P', title: 'F', rootTitle: 'P', integrity: 'id-1',
    });
    assert.deepEqual(forked.metadata.depart.bookmarks, [{ index: 1 }]);

    // 2. Deleting an earlier passage shifts tail pinned facts instead of deleting them
    const factMeta = { continuityVersion: 1, memories: [], factEdits: [{ subject: 'Maren', field: 'location', value: 'pier', at: 9 }] };
    invalidateRange(factMeta, 2, 9, true);
    assert.equal(factMeta.factEdits.length, 1);
    assert.equal(factMeta.factEdits[0].at, 8);

    // 3. writeManualSummary & refreshRecap keep user summary edits active in summaryAt
    const sumMeta = {
        continuityVersion: 1,
        memories: [{ id: 'm0', from: 0, to: 9, text: 'Raw arc one.', arc: 'Raw arc one.' }],
    };
    writeManualSummary(sumMeta, 'Condensed handcrafted recap.');
    assert.equal(summaryAt(sumMeta, 20), 'Condensed handcrafted recap.');
    refreshRecap(sumMeta);
    assert.equal(sumMeta.storySummary, 'Condensed handcrafted recap.');

    // 4. store.undo() restores full continuity state (storySummary, arcDigest, summaryBase, factEdits)
    const st = createStore();
    st.beginSession({
        avatar: 'Narrator.png',
        file: 'ContUndo',
        lines: [
            {
                chat_metadata: {
                    depart: {
                        continuityVersion: 1,
                        memories: [{ id: 'm0', from: 0, to: 2, text: 'Mira stole the key.', arc: 'Mira stole the key.' }],
                        storySummary: 'Mira stole the key.',
                        promptSummary: 'Mira stole the key.',
                        arcDigest: { to: 2, text: 'Digest.' },
                        summaryBase: { to: 2, at: 2, text: 'Base.' },
                        factEdits: [{ subject: 'Mira', field: 'holder', value: 'brass key', at: 2 }],
                    },
                },
            },
            { is_user: false, mes: 'Passage 0' },
            { is_user: true, mes: 'Passage 1' },
            { is_user: false, mes: 'Passage 2' },
        ],
    });
    st.pushUndoSnapshot({ trackBookmarks: true, trackMemories: true });
    st.state.session.lines.splice(2, 1);
    invalidateRange(st.getMeta(), 1, 2, true);
    assert.equal(st.undo(), true);
    assert.equal(st.getMeta().storySummary, 'Mira stole the key.');
    assert.equal(st.getMeta().arcDigest?.text, 'Digest.');
    assert.equal(st.getMeta().summaryBase?.text, 'Base.');
    assert.equal(st.getMeta().factEdits?.length, 1);

    // 5. findStoryNames Unicode/apostrophe/hyphen/camelCase & abbreviation-safe splitters
    const nameMsgs = Array.from({ length: 4 }, (_, i) => ({
        is_user: false,
        mes: `In room ${i}, O'Connor met Jean-Luc, K'Varr, McAllister, and Renée by the console.`,
    }));
    const foundNames = findStoryNames(nameMsgs, [], 3).map(x => x.name);
    for (const expected of ["O'Connor", 'Jean-Luc', "K'Varr", 'McAllister', 'Renée']) {
        assert.equal(foundNames.includes(expected), true, `findStoryNames must detect ${expected}`);
    }
    assert.equal(trimToLastSentence('You step into the ward. Dr. Hale lifts his lantern and walks toward'), 'You step into the ward.');
    assert.equal(recapText([{ text: 'Dr. Hale met Mr. Vance at the pier. They inspected the 3.5-meter hull.' }], 2), 'Dr. Hale met Mr. Vance at the pier. They inspected the 3.5-meter hull.');
    assert.equal(mentionSentences('Dr. Hale checked the compass. He frowned.', ['dr. hale']), 'Dr. Hale checked the compass. He frowned.');
    const splitParts = (s) => {
        const out = [];
        let start = 0;
        for (const end of findSentenceBreaks(s)) { out.push(s.slice(start, end).trim()); start = end; }
        if (s.slice(start).trim()) out.push(s.slice(start).trim());
        return out;
    };
    assert.deepEqual(splitParts('The ledge is 3.5 meters wide. Dr. Hale stepped forward.'), ['The ledge is 3.5 meters wide.', 'Dr. Hale stepped forward.']);
    assert.deepEqual(splitParts('...he whispered.'), ['...he whispered.']);

    // 6. Prose formatting, quotes, contractions, Time Skip, ideas/card/continuity parsers, story-cards Unicode
    assert.equal(formatInput("Let's search the cellar", 'do', []).text, "> Let's search the cellar.");
    assert.equal(formatInput('"Wait!" I shout and run', 'do', []).text, '> "Wait!" you shout and run.');
    assert.equal(formatInput('Dr. Hale and I walk outside', 'do', []).text, '> Dr. Hale and you walk outside.');
    assert.equal(formatInput('Am I bleeding?', 'do', []).text, '> Are you bleeding?');
    assert.equal(formatInput('Was I followed?', 'do', []).text, '> Were you followed?');
    assert.equal(formatInput('You grab my sword', 'do', []).text, '> You grab your sword.');
    assert.equal(toSecondPerson('I say "Stop!" I grab the lantern.'), 'You say "Stop!" You grab the lantern.');
    assert.equal(formatInput('don’t you see it', 'say', []).text, '> You say "Don’t you see it?"');
    assert.equal(formatInput("I'm ready. Are we leaving", 'say', []).text, '> You say "I\'m ready. Are we leaving?"');
    assert.equal(formatInput('What happened? I saw nothing', 'say', []).text, '> You say "What happened? I saw nothing."');
    assert.equal(formatInput('May 5th is tomorrow', 'say', []).text, '> You say "May 5th is tomorrow."');
    assert.equal(formatInput('Wait—', 'say', []).text, '> You say "Wait—"');
    const embeddedSay = formatInput('He called it "the vault"', 'say', []).text;
    assert.equal(embeddedSay, '> You say "He called it "the vault"."');
    assert.equal(isSayLine({ is_user: true, is_system: false, mes: embeddedSay }), true);
    assert.equal(wantsPlayerSpeech("> You're explaining the map to Mira."), true);
    assert.equal(wantsPlayerSpeech('> You tell her nothing.'), false);

    // Shouted caps don't corrupt lowercase player verbs; curly-apostrophe names match straight typing
    const shoutChat = [{ is_user: false, mes: '"RUN!" she screams. "DUCK! HIDE! FREEZE!" Across the deck, O’Connor handed the chart to K’Varr.' }];
    assert.equal(fixNameCase("I run and hide behind o'connor and k'varr", null, shoutChat), "I run and hide behind O’Connor and K’Varr");

    // Time skip recognition for both Skip ahead and Skip forward
    const skipMsg = { is_user: true, mes: '[Direction: Skip ahead to The next morning.]' };
    assert.match(sceneGuidance(sceneForTurn([{ is_user: false, mes: 'Night.' }, skipMsg], 'normal')), /Arrive at the requested time/);
    assert.match(storyToText([{ is_user: false, mes: 'Night.' }, skipMsg, { is_user: false, mes: 'Dawn.' }], 'Lighthouse'), /--- The next morning\.\.\. ---/);

    // Continuity, Card, Ideas, Expansion, Story Cards Unicode & macro escaping
    const cont = readContinuity('```\nTitle: The Vault\nMemory: Traveler and Mira went inside.\nKeys: Mira, vault\nArc: Mira entered the vault.\n1. Mira | condition | sprained left wrist\nState: Player | location | vault\n```', 'You and Mira went into the vault where Mira sprained her left wrist.', parseMemoryOutput, 'The Traveler');
    assert.equal(cont.title, 'The Vault');
    assert.equal(cont.text, 'Traveler and Mira went inside.');
    assert.equal(cont.changes.length, 2);
    assert.deepEqual(parseMemoryOutput('Keys: Mira, vault\n**Memory:** Mira opened the vault.'), { text: 'Mira opened the vault.', keys: ['Mira', 'vault'] });
    assert.equal(readCardDraft('**[[CARD]]**:\nMira is a harbor scout.\n**[[END]]**', { content: '' }, 'draft')?.content, 'Mira is a harbor scout.');
    assert.equal(parseCardDraft('Card: She has one rule about small talk: never ask about the harbor.\nLooks: Tall woman.').talk, '');
    assert.equal(parseMoves('Do | Ask about "the vault"')[0]?.text, 'Ask about "the vault"');
    assert.equal(parseIdeas('<THINK>plan</THINK>\nInspect the "lock"')[0], 'Inspect the "lock"');
    assert.equal(readExpansion('Direct: Focus on Mira.', 'direct'), 'Focus on Mira.');
    assert.equal(substituteMacros('Hello {{user}}!', { user: 'A$&B' }), 'Hello A$&B!');
    assert.equal(jumpPrefix('SYS oldsum END\nTurn 1 prose\nTurn 2 prose\n', {
        messages: [{ index: 0, text: 'Turn 1 prose' }, { index: 1, text: 'Turn 2 prose' }],
        nextIndex: 1, lastIndex: 1, oldSummary: 'oldsum', newSummary: '$$50 $&', sequences: ['Turn '],
    })?.includes('$$50 $&'), true);
    const bookData = { entries: { 0: { uid: 0, comment: 'Ren', order: 100, position: 0, key: ['Ren'], matchWholeWords: true, content: 'Ren card' } } };
    const accentedChat = [{ is_user: false, mes: 'René inspected the pier.' }];
    const scannedAccented = await scanStoryCards({
        chat: accentedChat,
        coreChat: accentedChat,
        books: { chatBook: 'B', loadBook: () => bookData },
        countTokens: async (s) => Math.ceil(String(s || '').length / 4),
    });
    assert.equal(scannedAccented.activatedEntries.length, 0, 'Whole-word match for Ren must not trigger inside René');
    const exactChat = [{ is_user: false, mes: 'Ren inspected the pier.' }];
    const scannedExact = await scanStoryCards({
        chat: exactChat,
        coreChat: exactChat,
        books: { chatBook: 'B', loadBook: () => bookData },
        countTokens: async (s) => Math.ceil(String(s || '').length / 4),
    });
    assert.equal(scannedExact.activatedEntries.length, 1, 'Whole-word match for Ren must trigger on exact word Ren');

    // 7. splitReasoning edge cases (Gemma +17, nested <think>, <think> inside Gemma thought, stray </think>)
    assert.equal(splitReasoning('<|channel>thought\nChecking the scene...').reasoning, 'Checking the scene...');
    assert.equal(splitReasoning('<think>outer <think>inner</think> still reasoning</think>Actual story.').text, 'Actual story.');
    assert.equal(splitReasoning('<|channel>thought\nDo not emit <think> tags.\n<channel|>The door opens.').text, 'The door opens.');
    assert.equal(splitReasoning('Planning the beat.\n</think>\nThe lantern glows.').text, 'The lantern glows.');

    // 8. streamRelayTurn clean premature EOF triggers Relay catch-up & preserves partial SSE carry; tail error throws
    const fullSse = 'data: {"choices":[{"text":"Hello"}]}\n\ndata: {"choices":[{"text":" world!"}]}\n\ndata: [DONE]\n\n';
    const fullBytes = new TextEncoder().encode(fullSse);
    const splitAt = 60;
    const mkStream = (bytes) => new Response(new ReadableStream({
        start(ctrl) { ctrl.enqueue(bytes); ctrl.close(); },
    }), { status: 200 });
    let statusCalls = 0, streamCalls = 0, ackedBytes = 0;
    const fakeApi = {
        async startTurn() { return mkStream(fullBytes.slice(0, splitAt)); },
        async statusTurn() { statusCalls++; return { state: 'done', bytes: fullBytes.length }; },
        async streamTurn(_id, from) { streamCalls++; return mkStream(fullBytes.slice(from)); },
        async ackTurn(_id, received) { ackedBytes = received; },
    };
    const streamed = await streamRelayTurn({ api: fakeApi, id: 'job1', avatar: 'a', chat: 'c', params: {}, delayMs: () => 0 });
    assert.equal(streamed.text, 'Hello world!');
    assert.ok(statusCalls >= 1 && streamCalls >= 1);
    assert.equal(ackedBytes, fullBytes.length);

    let resumeAttempt = 0;
    const resumed = await resumePendingTurn({
        api: {
            async statusTurn() { return { state: resumeAttempt === 0 ? 'running' : 'done', bytes: fullBytes.length }; },
            async streamTurn(_id, from) {
                resumeAttempt++;
                return resumeAttempt === 1 ? mkStream(fullBytes.slice(from, splitAt)) : mkStream(fullBytes.slice(from));
            },
            async ackTurn() {},
        },
        id: 'job2',
        delayMs: () => 0,
    });
    assert.equal(resumed.text, 'Hello world!');
});

test('SSE & input regressions: fatal HTTP-200 SSE error propagation, UTF-8 split reconnect, and multi-quote Say/Do distinction', async () => {
    // 1. Mid-stream HTTP 200 SSE error rejects immediately even when Relay statusTurn reports state:"done"
    const errBytes = new TextEncoder().encode('data: {"choices":[{"text":"Half"}]}\n\ndata: {"error":"Model OOM"}\n\n');
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() { return makeSseResponse(errBytes); },
                async statusTurn() { return { state: 'done', bytes: errBytes.length }; },
                async streamTurn(_id, from) { return makeSseResponse(errBytes.slice(from)); },
                async ackTurn() {},
            },
            id: 'sse-err-1', avatar: 'a', chat: 'c', params: {},
        }),
        /Model OOM/,
    );
    await assert.rejects(
        () => resumePendingTurn({
            api: {
                async statusTurn() { return { state: 'done', bytes: errBytes.length }; },
                async streamTurn(_id, from) { return makeSseResponse(errBytes.slice(from)); },
                async ackTurn() {},
            },
            id: 'sse-err-2',
        }),
        /Model OOM/,
    );

    // 2. Premature clean EOF splitting a 3-byte UTF-8 em-dash (E2 80 | 94) preserves exact em-dash on resume
    const utf8Bytes = new TextEncoder().encode('data: {"choices":[{"text":"Wait—what?"}]}\n\ndata: [DONE]\n\n');
    const emIdx = utf8Bytes.indexOf(0xe2);
    assert.ok(emIdx > 0);
    const splitPt = emIdx + 2;
    const utf8Out = await streamRelayTurn({
        api: {
            async startTurn() { return makeSseResponse(utf8Bytes.slice(0, splitPt)); },
            async statusTurn() { return { state: 'done', bytes: utf8Bytes.length }; },
            async streamTurn(_id, from) { return makeSseResponse(utf8Bytes.slice(from)); },
            async ackTurn() {},
        },
        id: 'utf8-split-1', avatar: 'a', chat: 'c', params: {}, delayMs: () => 0,
    });
    assert.equal(utf8Out.text, 'Wait—what?', 'UTF-8 em-dash split across HTTP reconnect must not corrupt into replacement chars');

    // 3. Do-mode multi-quote action is rejected by isSayLine; Say-mode dual-quoted utterance preserves quotes
    const doMulti = formatInput('say "Hold on" and ask "Who\'s there?"', 'do', []);
    assert.equal(isSayLine({ is_user: true, is_system: false, mes: doMulti.text }), false);
    const sayDual = formatInput('"Yes" is better than "no"', 'say', []);
    assert.equal(sayDual.text, '> You say ""Yes" is better than "no"."');
    assert.equal(isSayLine({ is_user: true, is_system: false, mes: sayDual.text }), true);
});

test('SSE & Say punctuation regressions: fatal SSE error retires Relay job, Say punctuation/curly-quotes/em-dash Do rejection, and trailing whitespace Say agreement', async () => {
    // 1. Fatal HTTP-200 SSE error calls abortTurn + ackTurn before rejecting
    const errBytes = new TextEncoder().encode('data: {"choices":[{"text":"Partial"}]}\n\ndata: {"error":"Transient OOM"}\n\n');
    let abortedId = null, ackedId = null;
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() { return makeSseResponse(errBytes); },
                async abortTurn(id) { abortedId = id; },
                async ackTurn(id) { ackedId = id; },
            },
            id: 'retire-err-1', avatar: 'a', chat: 'c', params: {},
        }),
        /Transient OOM/,
    );
    assert.equal(abortedId, 'retire-err-1', 'Fatal SSE error must retire Relay job via abortTurn');
    assert.equal(ackedId, 'retire-err-1', 'Fatal SSE error must also ack received bytes');

    // 2. Say formatting avoids double punctuation, unwraps nested curly quotes, rejects em-dash Do actions, and trims trailing whitespace consistently
    assert.equal(formatInput('He shouted "Stop!"', 'say', []).text, '> You say "He shouted "Stop!""');
    assert.equal(formatInput('He asked "Where are you?"', 'say', []).text, '> You say "He asked "Where are you?""');
    assert.equal(formatInput('“He called it “the pit””', 'say', []).text, '> You say "He called it “the pit”."');
    const emDashDo = formatInput('You say "Wait,"—then you whisper—"don\'t move."', 'do', []).text;
    assert.equal(isSayLine({ is_user: true, is_system: false, mes: emDashDo }), false);
    assert.equal(isSayLine({ is_user: true, is_system: false, mes: '> You say "Hello there."   ' }), true);
});

test('SSE tail flush regression: streamRelayTurn unterminated SSE error retires Relay job via flushTail', async () => {
    const noNlErr = new TextEncoder().encode('data: {"error":"No-newline OOM"}');
    let abortedId = null, ackedId = null;
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() { return makeSseResponse(noNlErr); },
                async statusTurn() { return { state: 'done', bytes: noNlErr.length }; },
                async streamTurn(_id, from) { return makeSseResponse(noNlErr.slice(from)); },
                async abortTurn(id) { abortedId = id; },
                async ackTurn(id) { ackedId = id; },
            },
            id: 'tail-err-1', avatar: 'a', chat: 'c', params: {}, delayMs: () => 0,
        }),
        /No-newline OOM/,
    );
    assert.equal(abortedId, 'tail-err-1', 'Unterminated tail SSE error must still retire Relay job via abortTurn');
    assert.equal(ackedId, 'tail-err-1', 'Unterminated tail SSE error must still ack received bytes');
});

test('SSE reconnect regression: single catchUpFromRelay pass on clean premature EOF & instant bailout on already-delivered Relay job', async () => {
    const partial = new TextEncoder().encode('data: {"choices":[{"text":"Half"}]}\n\n');

    // 1. Clean premature EOF followed by Relay terminal error runs catchUpFromRelay ONCE (not twice!)
    let statusCalls = 0;
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() { return makeSseResponse(partial); },
                async statusTurn() { statusCalls++; return { state: 'error', error: 'Upstream crashed' }; },
                async ackTurn() {},
            },
            id: 'r7-single-catchup', avatar: 'a', chat: 'c', params: {}, delayMs: () => 0,
        }),
        /Upstream crashed/,
    );
    assert.equal(statusCalls, 1, 'Clean premature EOF error must run catchUpFromRelay only once');

    // 2. Multi-device already-delivered Relay job with cleared chunks bails out immediately (1 status poll, 0 streamTurn retries)
    let deliveredStatusCalls = 0, deliveredStreamCalls = 0;
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() { return makeSseResponse(partial); },
                async statusTurn() { deliveredStatusCalls++; return { state: 'done', delivered: true, bytes: partial.length + 100 }; },
                async streamTurn() { deliveredStreamCalls++; return makeSseResponse(new Uint8Array(0)); },
                async ackTurn() {},
            },
            id: 'r7-delivered-stream', avatar: 'a', chat: 'c', params: {}, delayMs: () => 0,
        }),
        /already delivered/i,
    );
    assert.equal(deliveredStatusCalls, 1, 'streamRelayTurn must bail immediately when job was already delivered elsewhere');
    assert.equal(deliveredStreamCalls, 0);

    let resumeStatusCalls = 0, resumeStreamCalls = 0;
    await assert.rejects(
        () => resumePendingTurn({
            api: {
                async statusTurn() { resumeStatusCalls++; return { state: 'done', delivered: true, bytes: 256 }; },
                async streamTurn() { resumeStreamCalls++; return makeSseResponse(new Uint8Array(0)); },
                async ackTurn() {},
            },
            id: 'r7-delivered-resume',
        }),
        /already delivered/i,
    );
    assert.equal(resumeStatusCalls, 1, 'resumePendingTurn must bail immediately when job was already delivered elsewhere');
    assert.equal(resumeStreamCalls, 0);
});

test('resume & openStory regressions: resumePendingTurn abort-aware sleep & no post-abort ack, plus openStory boolean return', async () => {
    // 1. Aborting signal during resumePendingTurn reconnect sleep rejects immediately with AbortError and never calls ackTurn
    const partial = new TextEncoder().encode('data: {"choices":[{"text":"Part"}]}\n\n');
    const ac = new AbortController();
    let acked = false;
    let streamCalls = 0;
    const t0 = Date.now();
    await assert.rejects(
        () => resumePendingTurn({
            api: {
                async statusTurn() { return { state: 'running', bytes: partial.length + 50 }; },
                async streamTurn() {
                    streamCalls++;
                    if (streamCalls === 1) return makeSseResponse(partial);
                    throw new Error('transient network drop');
                },
                async ackTurn() { acked = true; },
            },
            id: 'r8-abort-sleep',
            signal: ac.signal,
            onReconnecting: () => setTimeout(() => ac.abort(), 15),
        }),
        (err) => err?.name === 'AbortError',
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 350, `Expected immediate abort wake (<350ms), took ${elapsed}ms`);
    assert.equal(acked, false, 'Must never ackTurn after abort');

    // 2. createSessionFlow.openStory returns false when loadStory fails (allowing discardTry/delete-fork fallback to run)
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const store = createStore();
    const toasts = [];
    const flow = createSessionFlow(makeSessionFlowOptions({
        store,
        api: { async loadStory() { throw new Error('Failed to fetch'); } },
        toast: (m, k) => toasts.push({ m, k }),
    }));
    const opened = await flow.openStory('Narrator.png', 'Missing');
    assert.equal(opened, false, 'openStory must return false on network failure');
    assert.ok(toasts.some(t => /Failed to fetch/.test(t.m)));
});

test('core grammar & persistence: do-mode main-clause subject rule, transactional persistence + symmetric Book 409 recovery, and unified Relay reader', async () => {
    const { transactMeta, transactPassage, transactBookEntry } = await import('../web/js/persistence.js');

    // 1. Structural do-mode clause subject rule handles fronted modifiers, -ly openers, and auxiliary questions
    assert.equal(formatInput('Quickly, I duck behind the stone pillar', 'do', []).text, '> Quickly, you duck behind the stone pillar.');
    assert.equal(formatInput('Hands shaking, I turn the brass key', 'do', []).text, '> Hands shaking, you turn the brass key.');
    assert.equal(formatInput('Without a sound, my fingers slip the latch', 'do', []).text, '> Without a sound, your fingers slip the latch.');
    assert.equal(formatInput('My hand drops to the iron latch', 'do', []).text, '> Your hand drops to the iron latch.');
    assert.equal(formatInput('Grab the rope, my dagger, and the lantern', 'do', []).text, '> You grab the rope, your dagger, and the lantern.');
    assert.equal(formatInput('Slowly I reach for the lantern', 'do', []).text, '> Slowly you reach for the lantern.');
    assert.equal(formatInput('Can I pry the chest open?', 'do', []).text, '> Can you pry the chest open?');
    assert.equal(formatInput("Wasn't I invited to the council?", 'do', []).text, "> Weren't you invited to the council?");
    assert.equal(formatInput('tell him I am ready', 'do', []).text, '> You tell him you are ready.');
    assert.equal(formatInput('say "I refuse."', 'do', []).text, '> You say "I refuse."');
    assert.equal(formatInput('Do the dishes before dawn', 'do', []).text, '> You do the dishes before dawn.');

    // 2. Synchronous optimistic transactMeta & transactPassage + automatic container rollback on network error
    const store = createStore();
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'TransactStory',
        book: 'Chat Book TransactStory',
        stamp: 's1',
        bookStamp: 'b1',
        bookData: { entries: { 0: { uid: 0, comment: 'Clara', content: 'Original bio' } } },
        lines: [
            { chat_metadata: { depart: { title: 'Before', essentials: 'Keep lantern' }, note_prompt: 'Calm' } },
            { is_user: false, mes: 'Version A', swipe_id: 0, swipes: ['Version A', 'Version B'] },
        ],
    });

    let rolledBack = false;
    const metaFail = await transactMeta(store, async () => {
        // Optimistic mutation must already be visible in RAM while network request is in flight!
        assert.equal(store.getMeta().title, 'Mutated');
        throw new Error('Tailscale timeout');
    }, (meta, header) => {
        meta.title = 'Mutated';
        header.chat_metadata.note_prompt = 'Changed';
    }, { onRollback: () => { rolledBack = true; } });
    assert.equal(metaFail.status, 'error');
    assert.equal(rolledBack, true);
    assert.equal(store.getMeta().title, 'Before');
    assert.equal(store.getHeader().chat_metadata.note_prompt, 'Calm');

    const passFail = await transactPassage(store, async () => {
        assert.equal(store.state.session.lines[1].swipe_id, 1);
        throw new Error('Offline');
    }, 0, (msg) => {
        msg.swipe_id = 1;
        msg.mes = msg.swipes[1];
    });
    assert.equal(passFail.status, 'error');
    assert.equal(store.state.session.lines[1].swipe_id, 0);
    assert.equal(store.state.session.lines[1].mes, 'Version A');

    // 3. Symmetric persistCurrentBook HTTP 409 conflict reload unbricks subsequent Story Card saves
    const toasts = [];
    let renderCount = 0;
    let bookSaves = 0;
    let deletedChats = 0;
    let savedStories = 0;
    const persistence = createPersistenceController({
        store,
        api: {
            async saveStory() { savedStories++; return { stamp: 's2' }; },
            async loadStory() { return { lines: store.state.session.lines, stamp: 's2' }; },
            async saveBook({ expectedStamp }) {
                bookSaves++;
                if (expectedStamp === 'b1') {
                    const err = new Error('Conflict');
                    err.status = 409;
                    throw err;
                }
                assert.equal(expectedStamp, 'b2-remote');
                return { stamp: 'b3-saved' };
            },
            async loadBook() {
                return {
                    stamp: 'b2-remote',
                    data: { entries: { 0: { uid: 0, comment: 'Clara', content: 'Updated on tablet' } } },
                };
            },
            async deleteChat() { deletedChats++; },
            async deleteFork() {},
        },
        toast: (m, k) => toasts.push({ m, k }),
        onRenderAll: () => { renderCount++; },
        onStopGeneration: async () => { store.state.generating.active = false; },
    });

    const firstBookSave = await transactBookEntry(store, persistence.persistCurrentBook, 0, (entries) => {
        entries[0] = { uid: 0, comment: 'Clara', content: 'Stale phone edit' };
    }, { toast: (m, k) => toasts.push({ m, k }) });
    assert.equal(firstBookSave.status, 'conflicted', '409 on persistCurrentBook must resolve conflicted instead of permanent error');
    assert.equal(store.state.session.bookStamp, 'b2-remote', '409 recovery must refresh session.bookStamp from server');
    assert.equal(store.state.session.bookData.entries[0].content, 'Updated on tablet', '409 recovery must keep freshly loaded server bookData');
    assert.equal(renderCount, 1);

    const secondBookSave = await transactBookEntry(store, persistence.persistCurrentBook, 0, (entries) => {
        entries[0] = { ...entries[0], content: 'Fresh merged edit' };
    });
    assert.equal(secondBookSave.status, 'saved', 'Next Story Card save after 409 reload must succeed');
    assert.equal(store.state.session.bookStamp, 'b3-saved');
    assert.equal(bookSaves, 2);

    // 4. Unified deleteStoryOrFork detaches session generation before deleteChat so late saves become no-ops
    store.state.generating.active = true;
    const stalePersistGen = store.state.session.generation;
    const deleted = await persistence.deleteStoryOrFork({
        avatar: 'Narrator.png',
        file: 'TransactStory',
        isFork: false,
        successMessage: 'Story deleted',
    });
    assert.equal(deleted, true);
    assert.equal(deletedChats, 1);
    assert.equal(store.isCurrent(stalePersistGen), false);
    await persistence.persistCurrentStory();
    assert.equal(savedStories, 0, 'Detached session after deleteStoryOrFork must never write story back to disk');

    // 5. Unified createRelayReader retires errored jobs identically in resumePendingTurn
    let ackedId = '';
    const errChunk = new TextEncoder().encode('data: {"error":{"message":"Upstream slot busy"}}\n\n');
    await assert.rejects(
        () => resumePendingTurn({
            api: {
                async statusTurn() { return { state: 'error', bytes: errChunk.length, error: 'Upstream slot busy' }; },
                async streamTurn() { return makeSseResponse(errChunk); },
                async ackTurn(jid) { ackedId = jid; },
            },
            id: 'resume-err-1',
        }),
        /Upstream slot busy/,
    );
    assert.equal(ackedId, 'resume-err-1', 'resumePendingTurn must retire errored Relay turn via shared reader');
});

test('grammar & rollback regressions: Do-mode imperative grammar, overlapping transactMeta rollback safety, and 409 undo-stack reset', async () => {
    const { transactMeta } = await import('../web/js/persistence.js');

    // 1. Imperative actions with "and I/you" or comma + pronoun must keep leading "You "
    assert.equal(formatInput('grab the torch and I run', 'do', []).text, '> You grab the torch and you run.');
    assert.equal(formatInput('walk over to her and I hug her', 'do', []).text, '> You walk over to her and you hug her.');
    assert.equal(formatInput('look at him and you smile', 'do', []).text, '> You look at him and you smile.');
    assert.equal(formatInput("Tell Marcus, I'm coming", 'do', []).text, "> You tell Marcus, you're coming.");
    assert.equal(formatInput('Grab the dagger, you fool', 'do', []).text, '> You grab the dagger, you fool.');
    assert.equal(formatInput("Tell the sleeping guard, I'm leaving", 'do', []).text, "> You tell the sleeping guard, you're leaving.");
    assert.equal(formatInput('The captain and I board the ship', 'do', []).text, '> The captain and you board the ship.');
    assert.equal(formatInput('Elena and I step inside', 'do', []).text, '> Elena and you step inside.');
    assert.equal(formatInput('Without a sound, I slip past the sentry', 'do', []).text, '> Without a sound, you slip past the sentry.');

    // 2. Overlapping transactMeta: failing save A must NOT clobber queued mutation B in RAM
    const store = createStore();
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'OverlapStory',
        stamp: 's1',
        lines: [
            { chat_metadata: { depart: { title: 'Initial', voiceMode: 'off' } } },
            { is_user: false, mes: 'Opening line.' },
        ],
    });
    let callNum = 0;
    let releaseFirst;
    let notifyFirstStarted;
    const firstStarted = new Promise(r => { notifyFirstStarted = r; });
    const savedSnapshots = [];
    const persistence = createPersistenceController({
        store,
        api: {
            async saveStory({ lines }) {
                callNum++;
                if (callNum === 1) {
                    notifyFirstStarted();
                    await new Promise(r => { releaseFirst = r; });
                    throw new Error('Transient drop');
                }
                savedSnapshots.push(structuredClone(lines[0]));
                return { stamp: `s${callNum + 1}` };
            },
            async loadStory() {
                return {
                    stamp: 's-remote',
                    lines: [
                        { chat_metadata: { depart: { title: 'Remote Title', voiceMode: 'off' } } },
                        { is_user: false, mes: 'Remote line.' },
                    ],
                };
            },
        },
    });
    const pA = transactMeta(store, persistence.persistCurrentStory, (m) => { m.title = 'Edited Title'; });
    const pB = transactMeta(store, persistence.persistCurrentStory, (m) => { m.voiceMode = 'full'; });
    await firstStarted;
    releaseFirst();
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.status, 'error');
    assert.equal(resB.status, 'saved');
    assert.equal(store.getMeta().voiceMode, 'full', 'Failing mutation A must never overwrite newer queued mutation B');
    assert.equal(savedSnapshots[0].chat_metadata.depart.voiceMode, 'full');

    // 3. HTTP 409 conflict reload clears stale undo/redo stacks and persistCurrentBook rolls back book binding on failure
    store.pushUndoSnapshot();
    assert.equal(store.state.session.undoStack.length, 1);
    const conflictPersist = createPersistenceController({
        store,
        api: {
            async saveStory() {
                const err = new Error('Conflict');
                err.status = 409;
                throw err;
            },
            async loadStory() {
                return {
                    stamp: 's-conflict',
                    lines: [
                        { chat_metadata: { depart: { title: 'Reloaded', voiceMode: 'off' } } },
                        { is_user: false, mes: 'Latest from other device.' },
                    ],
                };
            },
        },
    });
    const cRes = await conflictPersist.persistCurrentStory();
    assert.equal(cRes.conflicted, true);
    assert.equal(store.state.session.undoStack.length, 0, '409 reload must clear undoStack');
    assert.equal(store.state.session.redoStack.length, 0, '409 reload must clear redoStack');

    const failBookPersist = createPersistenceController({
        store,
        api: {
            async saveStory() { throw new Error('Disk full'); },
            async saveBook() { throw new Error('Should not run'); },
        },
    });
    store.state.session.book = '';
    delete store.getHeader().chat_metadata.book;
    await assert.rejects(() => failBookPersist.persistCurrentBook(), /Disk full/);
    assert.equal(store.state.session.book, '', 'Failed initial book bind must roll back session.book');
    assert.equal(store.getHeader().chat_metadata.book, undefined, 'Failed initial book bind must roll back chat_metadata.book');
});

test('Gate client offline wake recovery: SW ?fresh= rescue succeeds automatically when direct fetch fails', async () => {
    const seenUrls = [];
    let swChecks = 0;
    const fakeListeners = new Map();
    await withMockGlobals({
        window: {
            isSecureContext: true,
            addEventListener(k, fn) { fakeListeners.set(k, fn); },
            removeEventListener(k) { fakeListeners.delete(k); },
        },
        document: {
            hidden: false,
            visibilityState: 'visible',
            documentElement: makeMockEl(),
            head: makeMockEl(),
            body: makeMockEl(),
            getElementById: () => null,
            createElement: () => makeMockEl(),
            querySelector: () => null,
            addEventListener() {},
            removeEventListener() {},
        },
        navigator: {
            userAgent: 'iPhone',
            serviceWorker: {
                register: async () => ({}),
                controller: {
                    postMessage(msg, [port]) {
                        assert.equal(msg, 'depart-check-gate');
                        swChecks++;
                        port.postMessage('reachable');
                    },
                },
            },
        },
        location: { origin: 'https://host.test', pathname: '/', search: '', href: 'https://host.test/', replace() {} },
        fetch: async (url) => {
            seenUrls.push(String(url));
            if (String(url).includes('?fresh=')) {
                return { ok: true, json: async () => ({ gate: true, locked: false }) };
            }
            throw new TypeError('Load failed');
        },
    }, async () => {
        const mod = await import(`../server/gate/client.js?test=${Date.now()}`);
        await mod.lockScreen();
        assert.equal(swChecks, 1, 'waitForGate must invoke SW depart-check-gate rescue after direct fetch fails');
        assert.ok(seenUrls.some(u => u.includes('/__gate/status?fresh=')), 'waitForGate must opt page into SW forwarding via ?fresh=');
    });
});

test('frontend concurrency & state regressions: settings/Picture Cards isolation, flushPersist barrier, Keep lock & Try Picture Cards, 409 turn-runner stop, and manual memory shift', async () => {
    const { createPictureCardsController } = await import('../web/js/picture-cards.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');

    // 1. Ordinary persistSettings() omits Picture Card fields and preserves live rawSettings.pictureCardsRevision
    const store = createStore();
    store.state.rawSettings = {
        theme: 'default',
        pictureCards: [{ id: 'pc-1', name: 'Mira', looks: 'Silver compass' }],
        pictureCardsRevision: 7,
    };
    const postedSettings = [];
    const persistence = createPersistenceController({
        store,
        api: {
            async saveSettings(body) {
                postedSettings.push(structuredClone(body));
                return { result: 'ok', revision: body.pictureCardsRevision };
            },
        },
    });
    store.updateSetting('theme', 'grimoire');
    await persistence.persistSettings();
    assert.equal(postedSettings.length, 1);
    assert.equal('pictureCards' in postedSettings[0], false, 'ordinary settings save must omit pictureCards');
    assert.equal('pictureCardsRevision' in postedSettings[0], false, 'ordinary settings save must omit pictureCardsRevision');
    assert.equal(store.state.rawSettings.pictureCardsRevision, 7, 'live rawSettings.pictureCardsRevision must stay intact');

    // 2. Picture Cards 409 updates live store.state.rawSettings without false "saved" toast; Try Picture Cards persist into Try header
    const toasts = [];
    let persistStoryCalls = 0;
    const picCtrl = createPictureCardsController({
        store,
        toast: (m, k) => toasts.push({ m, k }),
        persistStory: async () => { persistStoryCalls++; },
        persistSettings: async () => {
            // Simulate rawSettings object swap + 409 conflict
            store.state.rawSettings = { ...store.state.rawSettings };
            const err = new Error('Conflict');
            err.status = 409;
            err.data = { pictureCards: [{ id: 'pc-remote', name: 'Bram', looks: 'Wool coat' }], revision: 9 };
            throw err;
        },
        onRender: () => {},
    });
    // Render minimal DOM-like host to verify save click handler skips "Picture Card saved" toast on 409
    const listeners = new Map();
    const values = { '#pcName': { value: 'New' }, '#pcKeys': { value: 'New' }, '#pcLooks': { value: 'Lantern' }, '#pcNote': { value: '' }, '#pcNamed': { checked: true } };
    const mkBtn = (id) => ({
        id, disabled: false, isConnected: true, hidden: false,
        addEventListener(ev, fn) { listeners.set(`${id}:${ev}`, fn); },
    });
    const host = {
        innerHTML: '',
        querySelector(sel) {
            if (values[sel]) return values[sel];
            if (sel === '#picCardList') return { innerHTML: '', querySelectorAll: () => [] };
            if (sel === '#picCardForm') return { hidden: false };
            if (sel === '#btnAddPicCard') return mkBtn('add');
            if (sel === '#pcCancel') return mkBtn('cancel');
            if (sel === '#pcSave') return mkBtn('save');
            if (sel === 'summary') return { textContent: '' };
            return null;
        },
    };
    picCtrl.renderSection(host);
    await listeners.get('save:click')();
    assert.equal(store.state.rawSettings.pictureCardsRevision, 9, '409 conflict must update live store.state.rawSettings');
    assert.equal(store.state.rawSettings.pictureCards[0].id, 'pc-remote');
    assert.equal(toasts.some(t => t.m === 'Picture Card saved'), false, '409 conflict must NEVER toast "Picture Card saved"');

    // Inside a Try: editing Picture Cards writes meta.tryPictureCards via persistStory() so Keep (share: true) sees it!
    store.beginSession({
        avatar: 'Narrator.png',
        file: 'Depart Try pc-test',
        tryId: 'try-pc-1',
        lines: [{ chat_metadata: { depart: { title: 'Try PC' } } }, { is_user: false, mes: 'Hi.' }],
    });
    picCtrl.renderSection(host);
    await listeners.get('save:click')();
    assert.equal(persistStoryCalls, 1, 'Try Picture Card edit must persist into Try RAM header');
    assert.equal(store.getMeta().tryPictureCards.base[0].id, 'pc-remote');
    assert.ok(store.getMeta().tryPictureCards.cards.some(c => c.name === 'New'));

    // 3. openStory & startTry await flushPersist() before beginSession(), Keep locks across modal+API and applies pictureState
    const events = [];
    let modalOpts = null;
    let keepFinished = false;
    let discardCalled = false;
    const flowStore = createStore();
    flowStore.beginSession({
        avatar: 'Narrator.png',
        file: 'StoryA',
        stamp: 's1',
        lines: [{ chat_metadata: { depart: { title: 'Story A' } } }, { is_user: false, mes: 'Line 1' }],
    });
    const origSignal = flowStore.state.session.controller.signal;
    const flow = createSessionFlow(makeSessionFlowOptions({
        store: flowStore,
        api: {
            async loadStory({ file }) {
                return { stamp: 's2', lines: [{ chat_metadata: { depart: { title: file } } }, { is_user: false, mes: 'Opened' }] };
            },
            async listTries() { return []; },
            async createTry() { return { id: 'try-new-1' }; },
            async saveStory() { return { stamp: 'memory:1' }; },
            async saveBook() { return { rev: 1 }; },
            async reviewTry() { return { revision: 'rev-1', books: [], pictures: true }; },
            async keepTry() {
                await new Promise(r => setTimeout(r, 20));
                keepFinished = true;
                return {
                    file: 'KeptFork',
                    pictureState: { pictureCards: [{ id: 'pc-kept', name: 'Kept', looks: 'Gold' }], pictureCardsRemoved: [], pictureCardsRevision: 'rev-kept' },
                };
            },
            async deleteFork() { discardCalled = true; },
        },
        openModal: (opts) => { modalOpts = opts; },
        flushPersist: async () => { events.push(`flush:aborted=${origSignal.aborted}`); },
    }));
    await flow.openStory('Narrator.png', 'StoryB');
    assert.equal(events[0], 'flush:aborted=false', 'openStory must flushPersist() BEFORE beginSession() aborts prior signal');

    // Keep modal holds keepingTry lock (blocks concurrent discardTry) and applies kept.pictureState
    flowStore.beginSession({
        avatar: 'Narrator.png',
        file: 'Depart Try keep-1',
        tryId: 'try-keep-1',
        stamp: 'memory:2',
        lines: [{ chat_metadata: { depart: { title: 'Keep Try' } } }, { is_user: false, mes: 'Hi' }],
    });
    await flow.keepCurrentTry();
    assert.ok(modalOpts, 'Keep modal should open');
    await flow.discardTry();
    assert.equal(discardCalled, false, 'discardTry must be blocked while Keep modal is open');
    const saveForkBtn = modalOpts.buttons.find(b => b.primary);
    await withMockGlobals({
        document: { getElementById: (id) => (id === 'keepShareToggle' ? { checked: true } : { value: 'Kept Title' }) },
    }, () => saveForkBtn.onClick(() => modalOpts.onClose?.()));
    assert.equal(keepFinished, true);
    assert.equal(flowStore.state.rawSettings.pictureCardsRevision, 'rev-kept', 'keepCurrentTry must sync kept.pictureState into rawSettings');
    assert.equal(flowStore.state.rawSettings.pictureCards[0].id, 'pc-kept');

    // 4. runGeneration stops live reveal and skips continueBuf/voices.onStorySaved/turnWork when persistCurrentStory() returns { conflicted: true }
    const turnStore = createStore();
    turnStore.beginSession({
        avatar: 'Narrator.png',
        file: 'ConflictTurn',
        stamp: 's1',
        lines: [{ chat_metadata: { depart: { title: 'ConflictTurn' } } }, { is_user: true, mes: '> Look.' }],
    });
    let stopLiveCalled = false;
    let voiceSavedCalled = false;
    let continueCompletedCalled = false;
    let turnWorkScheduled = false;
    const sseOk = new TextEncoder().encode('data: {"choices":[{"text":"A fresh narrator sentence."}]}\n\ndata: [DONE]\n\n');
    const runner = createTurnRunner(makeTurnRunnerOptions({
        store: turnStore,
        api: {
            acquireWakeLock: () => {},
            releaseWakeLock: () => {},
            buildPrompt: async () => ({ params: { prompt: 'P' }, promptToken: 'pt_1' }),
            startTurn: async () => makeSseResponse(sseOk),
            ackTurn: async () => {},
            abortTurn: async () => {},
        },
        persistCurrentStory: async () => ({ stamp: 's-remote', conflicted: true }),
        renderer: {
            render: () => {},
            updateLiveText: () => {},
            finishLiveReveal: async () => {},
            stopLiveReveal: () => { stopLiveCalled = true; },
            scrollToBottom: () => {},
        },
        voices: {
            mode: 'off', autoMode: () => 'off', bindTurn: () => {}, stop: () => {},
            onTurnReceived: () => {}, currentOwner: () => ({ key: 'o1' }),
            onStorySaved: () => { voiceSavedCalled = true; },
        },
        continueBuf: { cancel: () => {}, consume: () => null, completed: () => { continueCompletedCalled = true; } },
        turnWork: { cancel: () => {}, schedule: () => { turnWorkScheduled = true; } },
    }));
    await runner.runGeneration({ type: 'normal' });
    assert.equal(stopLiveCalled, true, '409 conflict during turn save must call renderer.stopLiveReveal()');
    assert.equal(voiceSavedCalled, false, '409 conflict must skip voices.onStorySaved');
    assert.equal(continueCompletedCalled, false, '409 conflict must skip continueBuf.completed');
    assert.equal(turnWorkScheduled, false, '409 conflict must skip turnWork.schedule');

    // 5. P2: invalidateRange shifts manual memory indices down on structural deletion
    const mState = {
        memories: [
            { id: 'm1', from: 0, to: 1, manual: true, text: 'Opening' },
            { id: 'm2', from: 3, to: 4, manual: true, text: 'Later chapter' },
        ],
    };
    invalidateRange(mState, 2, 5, true);
    assert.deepEqual(mState.memories.map(m => [m.id, m.from, m.to]), [['m1', 0, 1], ['m2', 2, 3]], 'P2: manual memory after deleted passage must shift down by 1');
});

test('frontend architecture: html tagged templates, batched store slices, markdown live reveal, focus-trap modals, and WebKit/a11y invariants', async () => {
    // 1. html.js auto-escaping, composition, arrays, 0/falsy handling, raw(), and setHtml()
    const xss = '<img src=x onerror="alert(1)"> & \'quote\'';
    const items = ['A < B', 'C & D'];
    const frag = html`<div data-n="${0}" data-x="${xss}">${false}${null}${undefined}${items.map(i => html`<span>${i}</span>`)}${raw('<b>trusted</b>')}</div>`;
    const rendered = String(frag);
    assert.match(rendered, /data-n="0"/);
    assert.ok(!rendered.includes('<img'), 'html template must escape interpolated markup');
    assert.match(rendered, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; &#39;quote&#39;/);
    assert.match(rendered, /<span>A &lt; B<\/span><span>C &amp; D<\/span>/);
    assert.match(rendered, /<b>trusted<\/b>/);
    const fakeEl = { innerHTML: '' };
    setHtml(fakeEl, frag);
    assert.equal(typeof fakeEl.innerHTML, 'string');
    assert.equal(fakeEl.innerHTML, rendered);

    // 2. store.js: microtask-batched slice notifications + 100% legacy sync backwards compatibility
    const store = createStore({ storage: null });
    const legacyCalls = [];
    const batchedCalls = [];
    const syncSliceCalls = [];
    const wildCalls = [];
    const unsubLegacy = store.subscribe((_s, topic) => legacyCalls.push(topic));
    const unsubBatched = store.subscribe(['settings', 'messages'], (_s, topics) => batchedCalls.push([...topics].sort()));
    const unsubSync = store.subscribe('models', (_s, topics) => syncSliceCalls.push([...topics]), { sync: true });
    const unsubWild = store.subscribe('*', (_s, topics) => wildCalls.push([...topics].sort()));
    let droppedFired = false;
    const unsubDrop = store.subscribe('settings', () => { droppedFired = true; });
    store.subscribe('settings', () => { throw new Error('isolated subscriber failure'); });

    store.notify('settings');
    store.notify('models');
    store.notify('settings');
    store.notify('messages');
    unsubDrop(); // unsubscribing before microtask flush cancels delivery

    assert.deepEqual(legacyCalls, ['settings', 'models', 'settings', 'messages'], 'legacy 1-arg subscribe remains synchronous');
    assert.deepEqual(syncSliceCalls, [['models']], 'sync slice subscriber fires immediately');
    assert.equal(batchedCalls.length, 0, 'batched slice subscriber waits for microtask');

    await Promise.resolve();
    assert.deepEqual(batchedCalls, [['messages', 'settings']], 'batched slice coalesces matched topics and excludes unrelated topics');
    assert.deepEqual(wildCalls, [['messages', 'models', 'settings']], 'wildcard slice receives all coalesced topics');
    assert.equal(droppedFired, false, 'unsubscribed slice must not fire on microtask flush');
    assert.equal(syncSliceCalls.length, 1, 'sync slice must not double-fire during microtask flush');

    // Unrelated topic never triggers filtered subscriber
    store.notify('painting');
    await Promise.resolve();
    assert.equal(batchedCalls.length, 1);
    unsubLegacy();
    unsubBatched();
    unsubSync();
    unsubWild();

    // 3. live-reveal.js: markdown-aware incremental DOM reveal + XSS safety + span identity
    assert.equal(formatStaticProseHtml('**bold** and *italic* and ***both***'), '<p><strong>bold</strong> and <em>italic</em> and <strong><em>both</em></strong></p>');
    assert.equal(formatStaticProseHtml('2 * 3 * 4 and foo*bar*baz and * * *'), '<p>2 * 3 * 4 and foo*bar*baz and * * *</p>');
    assert.equal(formatStaticProseHtml('Line one\nLine two\n\n*unclosed and **also'), '<p>Line one<br>Line two</p><p>*unclosed and **also</p>');
    assert.equal(formatStaticProseHtml('**<img src=x onerror=alert(1)>**'), '<p><strong>&lt;img src=x onerror=alert(1)&gt;</strong></p>');

    // Minimal fake DOM node tree to exercise real createLiveReveal DOM mutations in Node
    const makeFakeDoc = () => {
        const mkNode = (nodeType, tagName = '', data = '') => {
            const node = {
                nodeType,
                tagName: tagName.toUpperCase(),
                className: '',
                data,
                parentNode: null,
                childNodes: [],
                get firstChild() { return this.childNodes[0] || null; },
                get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; },
                get lastElementChild() {
                    for (let i = this.childNodes.length - 1; i >= 0; i--) {
                        if (this.childNodes[i].nodeType === 1) return this.childNodes[i];
                    }
                    return null;
                },
                classList: {
                    contains(c) { return node.className.split(/\s+/).includes(c); },
                },
                appendChild(child) {
                    if (child.parentNode) child.parentNode.removeChild(child);
                    child.parentNode = this;
                    this.childNodes.push(child);
                    return child;
                },
                insertBefore(child, ref) {
                    if (child.parentNode) child.parentNode.removeChild(child);
                    child.parentNode = this;
                    const idx = ref ? this.childNodes.indexOf(ref) : -1;
                    if (idx >= 0) this.childNodes.splice(idx, 0, child);
                    else this.childNodes.push(child);
                    return child;
                },
                removeChild(child) {
                    const idx = this.childNodes.indexOf(child);
                    if (idx >= 0) this.childNodes.splice(idx, 1);
                    child.parentNode = null;
                    return child;
                },
                remove() { this.parentNode?.removeChild(this); },
                querySelector() { return null; },
                get textContent() {
                    if (this.nodeType === 3) return this.data;
                    return this.childNodes.map(c => c.textContent).join('');
                },
                set textContent(v) {
                    this.childNodes = v ? [mkNode(3, '', String(v))] : [];
                },
                toHtml() {
                    if (this.nodeType === 3) return this.data.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
                    const tag = this.tagName.toLowerCase();
                    if (tag === 'br') return '<br>';
                    const inner = this.childNodes.map(c => c.toHtml()).join('');
                    return `<${tag}>${inner}</${tag}>`;
                },
            };
            return node;
        };
        return {
            createElement: (tag) => mkNode(1, tag),
            createTextNode: (txt) => mkNode(3, '', String(txt)),
        };
    };

    const prevDoc = globalThis.document;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.document = makeFakeDoc();
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    try {
        // 3a. Sentences mode: cross-sentence italic, nested bold, span identity, and XSS-safe DOM nodes
        const sentContainer = globalThis.document.createElement('div');
        const sentReveal = createLiveReveal({ container: sentContainer, mode: 'sentences' });
        sentReveal.update('She whispered, *Do not open the **iron** door. ', false);
        const p0 = sentContainer.childNodes[0];
        const firstSpan = p0.childNodes[0];
        assert.equal(firstSpan.className, 'dep-sentence-in');
        assert.match(firstSpan.toHtml(), /<em>Do not open the <\/em><strong><em>iron<\/em><\/strong><em> door\. <\/em>/);
        sentReveal.update('She whispered, *Do not open the **iron** door. Something moved.* **<img src=x>**', true);
        sentReveal.flushNow();
        assert.equal(p0.childNodes[0], firstSpan, 'earlier .dep-sentence-in span must keep exact DOM identity');
        const fullSentHtml = p0.toHtml();
        assert.ok(!fullSentHtml.includes('<img'), 'live reveal must never create raw HTML elements from prose');
        assert.match(fullSentHtml, /<strong>&lt;img src=x&gt;<\/strong>/);
        assert.equal(p0.textContent, 'She whispered, Do not open the iron door. Something moved. <img src=x>');
        sentReveal.destroy();

        // 3b. Words mode: bold split across words renders <strong> incrementally with zero raw **
        const wordContainer = globalThis.document.createElement('div');
        const wordReveal = createLiveReveal({ container: wordContainer, mode: 'words' });
        wordReveal.update('The **iron ', false);
        wordReveal.update('The **iron door** creaked.', true);
        wordReveal.flushNow();
        const wordP = wordContainer.childNodes[0];
        assert.match(wordP.toHtml(), /<strong>iron <\/strong>.*<strong>door<\/strong>/);
        assert.equal(wordP.textContent, 'The iron door creaked.');
        wordReveal.destroy();

        // 3c. Instant mode: renders bold/em live and restores literal unmatched '*' at finish
        const instContainer = globalThis.document.createElement('div');
        const instReveal = createLiveReveal({ container: instContainer, mode: 'instant' });
        instReveal.update('The **lantern', false);
        assert.match(instContainer.childNodes[0].toHtml(), /<strong>lantern<\/strong>/, 'instant mode eagerly styles active bold without raw ** flash');
        instReveal.update('The **lantern** and *unclosed', true);
        assert.equal(instContainer.childNodes[0].toHtml(), '<p>The <strong>lantern</strong> and *unclosed</p>');
        instReveal.destroy();

        // 3d. Unmatched opener & trailing bare */** in sentences/words modes preserve literal stars and handle split openers
        const unclosedContainer = globalThis.document.createElement('div');
        const unclosedReveal = createLiveReveal({ container: unclosedContainer, mode: 'sentences' });
        unclosedReveal.update('He muttered *oops.', true);
        unclosedReveal.flushNow();
        assert.equal(unclosedContainer.childNodes[0].textContent, 'He muttered *oops.');
        assert.ok(!unclosedContainer.childNodes[0].toHtml().includes('<em>'));
        unclosedReveal.destroy();

        const trailStarContainer = globalThis.document.createElement('div');
        const trailStarReveal = createLiveReveal({ container: trailStarContainer, mode: 'words' });
        trailStarReveal.update('Note 1 *', true);
        trailStarReveal.flushNow();
        assert.equal(trailStarContainer.childNodes[0].textContent, 'Note 1 *', 'trailing bare * at EOF must flush literally');
        trailStarReveal.destroy();

        const trailDblContainer = globalThis.document.createElement('div');
        const trailDblReveal = createLiveReveal({ container: trailDblContainer, mode: 'sentences' });
        trailDblReveal.update('Note 2 **', true);
        trailDblReveal.flushNow();
        assert.equal(trailDblContainer.childNodes[0].textContent, 'Note 2 **', 'trailing bare ** at EOF must flush literally');
        trailDblReveal.destroy();

        const splitOpenerContainer = globalThis.document.createElement('div');
        const splitOpenerReveal = createLiveReveal({ container: splitOpenerContainer, mode: 'words' });
        splitOpenerReveal.update('She spoke **', false);
        splitOpenerReveal.update('She spoke **softly** now.', true);
        splitOpenerReveal.flushNow();
        assert.match(splitOpenerContainer.childNodes[0].toHtml(), /<strong>softly<\/strong>/);
        assert.equal(splitOpenerContainer.childNodes[0].textContent, 'She spoke softly now.');
        splitOpenerReveal.destroy();

        const splitSentenceContainer = globalThis.document.createElement('div');
        const splitSentenceReveal = createLiveReveal({ container: splitSentenceContainer, mode: 'sentences' });
        splitSentenceReveal.update('First line. **', false);
        splitSentenceReveal.update('First line. **Second line.**', true);
        splitSentenceReveal.flushNow();
        assert.match(splitSentenceContainer.childNodes[0].toHtml(), /<strong>Second line\.<\/strong>/);
        assert.equal(splitSentenceContainer.childNodes[0].textContent, 'First line. Second line.');
        splitSentenceReveal.destroy();

    } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevRaf !== undefined) globalThis.requestAnimationFrame = prevRaf;
        if (prevCancelRaf !== undefined) globalThis.cancelAnimationFrame = prevCancelRaf;
    }
});

test('live-session regressions: settings-SSE stamp echo skip, GBNF continuity schema forwarding, and dynamic --dep-dock-h toast clearance', async () => {
    // 1. persistSettings synchronously marks isSaving() + increments settingsSaveSeq() + records settingsStamp
    const store = createStore();
    let resolveSave;
    let markSaveEntered;
    const saveEntered = new Promise((r) => { markSaveEntered = r; });
    const savedPayloads = [];
    const persistence = createPersistenceController({
        store,
        api: {
            saveSettings(raw) {
                savedPayloads.push(structuredClone(raw));
                markSaveEntered();
                return new Promise((r) => { resolveSave = () => r({ stamp: '123:42:1700000000000', revision: 3 }); });
            },
        },
        toast: () => {},
        onStatus: () => {},
        onAfterStorySave: () => {},
        onConflict: () => {},
    });
    assert.equal(persistence.isSaving(), false);
    const seq0 = persistence.settingsSaveSeq();
    store.updateSetting('theme', 'grimoire');
    const pSave = persistence.persistSettings();
    assert.equal(persistence.isSaving(), true, 'persistSettings must mark isSaving() synchronously on queue');
    assert.ok(persistence.settingsSaveSeq() > seq0, 'persistSettings must advance settingsSaveSeq() synchronously');
    await saveEntered;
    resolveSave();
    const res = await pSave;
    assert.equal(res?.status, 'saved');
    assert.equal(persistence.isSaving(), false);
    assert.equal(store.state.settingsStamp, '123:42:1700000000000');

    // 2. runFaithfulHelper forwards `schema` and continuity-ui requests `schema: "continuity"` + JSON instructions
    const helperPayloads = [];
    const runner = createTurnRunner(makeTurnRunnerOptions({
        store,
        api: {
            helper(payload) {
                helperPayloads.push(payload);
                return Promise.resolve({
                    text: JSON.stringify({ title: 'Observatory Clue', memory: 'Rowan found a silver key.', keys: ['Rowan', 'silver key'], arc: 'Investigation begins.', changes: [] }),
                    restored: true,
                    usedGrammar: true,
                });
            },
        },
        persistCurrentStory: async () => true,
        flushPersist: async () => true,
    }));
    store.state.session.avatar = 'Depart Narrator.png';
    store.state.session.file = 'TestStory';
    store.state.session.lines = [
        { chat_metadata: { integrity: 'i1', depart: { title: 'Test' } } },
        ...Array.from({ length: 14 }, (_, i) => ({ name: i % 2 ? 'Rowan' : 'Narrator', is_user: i % 2 === 1, mes: `Passage ${i + 1} at the clockwork observatory.` })),
    ];
    const cont = createContinuityController({
        store,
        toast: () => {},
        runFaithfulHelper: runner.runFaithfulHelper,
        persistStory: async () => true,
        onRenderTools: () => {},
    });
    const completed = await cont.catchUpMemories({ maxBlocks: 1 });
    assert.equal(completed, 1);
    assert.equal(helperPayloads.length, 1);
    assert.equal(helperPayloads[0].schema, 'continuity', 'catchUpMemories must forward schema: "continuity" for GBNF decoding');
    assert.equal(helperPayloads[0].responseLength, MEMORY_REPLY_TOKENS, 'catchUpMemories must forward MEMORY_REPLY_TOKENS');
    assert.match(helperPayloads[0].prompt, /Return one JSON object only/, 'catchUpMemories must request JSON continuity format');

    // 3. bindViewport tracks #depDock height into --dep-dock-h so .dep-toasts clears #voicePlayer and open composer
    let dockHeight = 62;
    let roCallback = null;
    const vars = {};
    const dockEl = { getBoundingClientRect: () => ({ height: dockHeight }) };
    const appEl = {
        style: { setProperty: (k, v) => { vars[k] = v; } },
        classList: { toggle() {} },
        querySelector: (sel) => (sel === '#depDock' ? dockEl : null),
    };
    const fakeWin = {
        innerWidth: 402,
        innerHeight: 812,
        scrollX: 0,
        scrollY: 0,
        addEventListener() {},
        removeEventListener() {},
        ResizeObserver: class {
            constructor(cb) { roCallback = cb; }
            observe() {}
            disconnect() { roCallback = null; }
        },
        document: {
            hidden: false,
            documentElement: { style: { setProperty: (k, v) => { vars[k] = v; } } },
            addEventListener() {},
            removeEventListener() {},
        },
    };
    const vp = bindViewport({ appEl, win: fakeWin });
    assert.equal(vars['--dep-dock-h'], '62px');
    dockHeight = 118;
    roCallback?.();
    assert.equal(vars['--dep-dock-h'], '118px', 'ResizeObserver must update --dep-dock-h when #voicePlayer or composer expands #depDock');
    vp.destroy();

    // 4. Unified SAY_TONES + EXCHANGE_VIBES engine, toned "> You say…" grammar, merged Exchange & voice playback
    const { SAY_TONES, EXCHANGE_VIBES } = await import('../shared/prompt-presets.mjs');
    const { parseSayLine, matchSayLine, replyShape } = await import('../shared/lib/text.js');
    const { buildDepartPromptBlocks } = await import('../shared/prompt-format.mjs');
    const { deliveries, styles } = await import('../server/relay/voice/script.mjs');
    const { passage } = await import('../server/relay/voice/playback.mjs');

    const toneByKey = new Map(SAY_TONES.map(t => [t.key, t]));
    assert.equal(toneByKey.get('flirty')?.label, 'Flirty');
    assert.equal(toneByKey.get('playful')?.label, 'Playful');
    assert.equal(toneByKey.get('whisper')?.label, 'Whisper');
    assert.equal(toneByKey.get('scowl')?.label, 'Scowling');
    assert.equal(toneByKey.get('yell')?.label, 'Yelling');
    assert.equal(toneByKey.get('beg')?.label, 'Pleading');
    assert.equal(toneByKey.get('pain')?.label, 'Pained');
    assert.deepEqual(EXCHANGE_VIBES.map(v => v.key), ['natural', 'banter', 'spark', 'open', 'push', 'peace']);
    assert.deepEqual([...deliveries].sort(), ['beg', 'cry', 'gasp', 'pain', 'scream', 'sob', 'whine', 'yell']);
    assert.deepEqual([...styles].sort(), ['beg', 'cry', 'flirty', 'gasp', 'pain', 'playful', 'scowl', 'scream', 'sob', 'whine', 'whisper', 'yell']);

    // Literary toned formatting + O(1) parseSayLine round-trip
    assert.equal(formatInput('Wait for me', 'say', []).text, '> You say "Wait for me."');
    assert.equal(formatInput('Is that an invitation', 'say', [], { tone: 'flirty' }).text, '> You say flirtatiously, "Is that an invitation?"');
    assert.equal(formatInput('Put it back', 'say', [], { tone: 'scowl' }).text, '> You say with a scowl, "Put it back."');
    assert.equal(formatInput('Watch out', 'say', [], { tone: 'yell' }).text, '> You yell, "Watch out!"');
    assert.equal(formatInput('Are you okay', 'say', [], { tone: 'yell' }).text, '> You yell, "Are you okay?"');
    assert.equal(formatInput('Keep your voice down', 'say', [], { tone: 'whisper' }).text, '> You whisper, "Keep your voice down."');
    assert.equal(formatInput('Please stay', 'say', [], { tone: 'beg' }).text, '> You plead, "Please stay."');
    for (const t of SAY_TONES) {
        const line = formatInput('Hello there', 'say', [], { tone: t.key }).text;
        const parsed = parseSayLine(line);
        assert.equal(parsed?.tone, t.key, `parseSayLine must round-trip tone "${t.key}" (${line})`);
        assert.equal(matchSayLine(line), parsed?.text);
        assert.equal(replyShape(line), 'brief');
    }

    // Merged Say + Exchange prompt guidance (both standard and Qwen4) + legacy compat
    const flirtyOnly = buildDepartPromptBlocks({
        chat: [{ is_user: false, mes: 'Mara glances up.' }, { is_user: true, mes: '> You say flirtatiously, "Is that an invitation?"' }],
        generationType: 'normal',
        qwen4: true,
    });
    assert.equal(flirtyOnly.turn.isSay, true);
    assert.equal(flirtyOnly.turn.talk, false);
    assert.equal(flirtyOnly.turn.tone, 'flirty');
    assert.match(flirtyOnly.finalInstruction, /Give the listener’s reply.*flirtatiously/i);

    const scowlExchange = buildDepartPromptBlocks({
        chat: [
            { is_user: false, mes: 'Mara slides the compass over.' },
            { is_user: true, mes: '> You say with a scowl, "Put it back."', extra: { depart_exchange: 'push' } },
        ],
        generationType: 'normal',
    });
    assert.equal(scowlExchange.turn.isSay, true);
    assert.equal(scowlExchange.turn.talk, true);
    assert.equal(scowlExchange.turn.tone, 'scowl');
    assert.equal(scowlExchange.turn.exchange, 'push');
    assert.match(scowlExchange.finalInstruction, /already spoke that opening line/i);
    assert.match(scowlExchange.finalInstruction, /with a scowl/i);
    assert.match(scowlExchange.finalInstruction, /challenge one assumption/i);

    // Voice playback: strips lead-in, reads style from prose (including everyday scowl & whisper) & legacy extra.depart_steer
    const flirtySpans = passage({ is_user: true, mes: '> You say flirtatiously, "Is that an invitation?"' }, 'full', { id: 'p' });
    assert.equal(flirtySpans[0]?.text, 'Is that an invitation?');
    assert.equal(flirtySpans[0]?.style, 'flirty');
    const scowlSpans = passage({ is_user: true, mes: '> You say with a scowl, "Put it back."' }, 'full', { id: 'p' });
    assert.equal(scowlSpans[0]?.text, 'Put it back.');
    assert.equal(scowlSpans[0]?.style, 'scowl');
    const whisperSpans = passage({ is_user: true, mes: '> You whisper, "Keep your voice down."' }, 'full', { id: 'p' });
    assert.equal(whisperSpans[0]?.text, 'Keep your voice down.');
    assert.equal(whisperSpans[0]?.style, 'whisper');
    const legacyFlirty = passage({ is_user: true, mes: '> You say "Come a little closer."', extra: { depart_steer: 'flirty' } }, 'full', { id: 'p' });
    assert.equal(legacyFlirty[0]?.style, 'flirty', 'Legacy depart_steer must remain backward compatible');

    // 5. Sentence Tokens composer: 4 modes (Do/Say/Cue/See), Cue Guide<->Exact golden quotes, Say Tone+Exchange, legacy migration
    const { createComposer } = await import('../web/js/composer.js');
    const cStore = createStore({ storage: makeMemoryStorage() });
    cStore.hydrateSettings({ mode: 'talk' });
    assert.equal(cStore.activeSettings().mode, 'say', 'Legacy saved mode:"talk" must normalize to "say"');
    cStore.hydrateSettings({ mode: 'story' });
    assert.equal(cStore.activeSettings().mode, 'cue', 'Legacy saved mode:"story" must normalize to "cue"');
    assert.equal(cStore.state.cueExact, true, 'Legacy saved mode:"story" must enable cueExact');
    cStore.hydrateSettings({ mode: 'direct' });
    assert.equal(cStore.activeSettings().mode, 'cue', 'Legacy saved mode:"direct" must normalize to "cue"');
    cStore.beginSession({ avatar: 'Hero.png', file: 's.jsonl', lines: [{ chat_metadata: { depart: {} } }, { is_user: false, mes: 'Night.' }] });
    assert.equal(cStore.state.cueExact, false, 'beginSession resets cueExact');

    const submittedTurns = [];
    let continued = 0;
    const cEls = makeComposerEls();
    const comp = createComposer({
        els: cEls,
        store: cStore,
        onSubmit: (p) => submittedTurns.push(p),
        onContinue: () => { continued++; },
    });
    const clickStripBtn = (dataset) => {
        const btn = { dataset, closest: () => btn };
        cEls.stripBody.dispatch('click', { target: btn });
    };
    comp.open(true);
    assert.equal(cStore.activeSettings().mode, '');
    cEls.modeTrigger.click();
    assert.equal(cEls.composerStrip.hidden, false);
    assert.equal(cEls.composerFooter.hidden, true);
    assert.match(cEls.stripBody.innerHTML, /data-mode="say"/);
    assert.doesNotMatch(cEls.stripBody.innerHTML, /data-strip-act="try"/, 'Mode strip omits crowded Try chip');
    clickStripBtn({ mode: 'say' });
    assert.equal(cStore.activeSettings().mode, 'say');
    assert.equal(cEls.composerStrip.hidden, true);
    assert.equal(cEls.toneToken.hidden, false);
    assert.equal(cEls.vibeToken.hidden, false);
    assert.equal(cEls.composerLead.textContent, '> You say "');

    cEls.toneToken.click();
    assert.match(cEls.stripBody.innerHTML, /data-tone="flirty"/);
    assert.doesNotMatch(cEls.stripBody.innerHTML, /data-tone="sob"/, 'More 5 dramatic tones stay behind More ▸ initially');
    clickStripBtn({ stripAct: 'more-tones' });
    assert.match(cEls.stripBody.innerHTML, /data-tone="sob"/, 'More ▸ expands dramatic tones inline');
    clickStripBtn({ tone: 'flirty' });
    assert.equal(cEls.toneTokenLabel.textContent, 'Flirty');
    assert.equal(cEls.composerLead.textContent, '> You say flirtatiously, "');

    cEls.vibeToken.click();
    clickStripBtn({ vibe: 'banter' });
    assert.equal(cEls.vibeTokenLabel.textContent, '↔ Banter');

    cEls.input.value = 'Is that an invitation?';
    cEls.input.dispatch('input');
    cEls.btnSend.click();
    assert.deepEqual(submittedTurns, [{ mode: 'say', text: 'Is that an invitation?', tone: 'flirty', exchange: 'banter' }]);
    assert.equal(cStore.state.sayTone, '', 'Tone must be one-shot and reset to Natural after submit');
    assert.equal(cStore.state.sayExchange, 'banter', 'Exchange vibe must stay sticky after submit');

    // Cue mode: Guide (default -> direct) vs Exact (golden quotes -> story)
    comp.open(true);
    cEls.modeTrigger.click();
    assert.match(cEls.stripBody.innerHTML, /data-mode="cue"/);
    assert.doesNotMatch(cEls.stripBody.innerHTML, /data-mode="(direct|story)"/);
    clickStripBtn({ mode: 'cue' });
    assert.equal(cEls.btnCueExact.hidden, false);
    assert.equal(cEls.btnCueExact.textContent, 'Guide');
    assert.equal(cEls.composerMirror.hidden, true);
    cEls.input.value = 'Mara sighs and slides the compass back';
    cEls.input.dispatch('input');
    cEls.btnSend.click();
    assert.deepEqual(submittedTurns.at(-1), { mode: 'direct', text: 'Mara sighs and slides the compass back', tone: '', exchange: '' });

    comp.open(true);
    cEls.modeTrigger.click();
    clickStripBtn({ mode: 'cue' });
    cEls.btnCueExact.click();
    assert.equal(cEls.btnCueExact.textContent, '“Exact”');
    assert.equal(cEls.composerMirror.hidden, false);
    assert.equal(cEls.composerLead.textContent, '“');
    assert.equal(cEls.composerTrail.textContent, '”');
    cEls.input.value = 'Rain hammers the high stone windows.';
    cEls.input.dispatch('input');
    assert.equal(cEls.composerMirrorText.textContent, 'Rain hammers the high stone windows.');
    cEls.btnSend.click();
    assert.deepEqual(submittedTurns.at(-1), { mode: 'story', text: 'Rain hammers the high stone windows.', tone: '', exchange: '' });

    // Toggle active See OFF -> Go triggers 1-click Continue; See shows NSFW token in footer
    comp.open(true);
    cEls.modeTrigger.click();
    clickStripBtn({ mode: 'see' });
    assert.equal(cEls.btnSeeNsfw.hidden, false);
    cEls.btnSeeNsfw.click();
    assert.equal(cStore.activeSettings().seeNsfw, true);
    cEls.modeTrigger.click();
    clickStripBtn({ mode: 'see' });
    assert.equal(cStore.activeSettings().mode, '');
    cEls.btnSend.click();
    assert.equal(continued, 1);

    // 6. Live reveal never pulls reader back to bottom after upward scroll / iOS momentum scroll
    const makeDomNode = (tag) => {
        const node = {
            tagName: tag.toUpperCase(),
            nodeType: 1,
            className: '',
            textContent: '',
            children: [],
            childNodes: [],
            classList: { contains: () => false },
            querySelector: () => null,
            appendChild(child) {
                child.parentNode = node;
                node.childNodes.push(child);
                if (child.nodeType === 1) node.children.push(child);
                return child;
            },
            remove() {},
        };
        return node;
    };
    await withMockGlobals({
        document: {
            createElement: makeDomNode,
            createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
        },
    }, () => {
        const scrollEl = Object.assign(makeMockEl('main'), { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 });
        const rev = createLiveReveal({ container: makeDomNode('div'), scrollEl, mode: 'instant' });
        assert.equal(rev.isFollowing(), true, 'Starts following when at bottom');

        // Simulate a short upward iOS flick + momentum scroll (fires scroll events without wheel/touchmove)
        scrollEl.scrollTop = 1480; // only 20px up!
        scrollEl.dispatch('scroll');
        assert.equal(rev.isFollowing(), false, 'Even a small upward scroll must immediately detach auto-follow');
        scrollEl.scrollTop = 700; // iOS momentum carries user far up
        scrollEl.dispatch('scroll');

        // New streamed content grows scrollHeight and finishes -> MUST NOT pull user back down!
        scrollEl.scrollHeight = 2600;
        rev.update('First paragraph.\n\nSecond paragraph.', false);
        rev.flushNow();
        assert.equal(scrollEl.scrollTop, 700, 'Streaming and flushNow must never yank a scrolled-up reader back to bottom');

        // User scrolls all the way back to bottom -> re-attaches follow
        scrollEl.scrollTop = 2090; // gap = 10 <= 24
        scrollEl.dispatch('scroll');
        assert.equal(rev.isFollowing(), true, 'Scrolling back to bottom re-attaches auto-follow');
        rev.destroy();

        // Starting reveal while ALREADY scrolled up must begin detached
        scrollEl.scrollHeight = 2600;
        scrollEl.scrollTop = 400;
        const revUp = createLiveReveal({ container: makeDomNode('div'), scrollEl, mode: 'instant' });
        assert.equal(revUp.isFollowing(), false, 'Reveal started while scrolled up must not auto-follow');
        revUp.flushNow();
        assert.equal(scrollEl.scrollTop, 400);
        revUp.destroy();
    });
});

test('multi-account & accessible auth frontend: X-Depart-Account 409, gate-ui handle guard, namespaced drafts, member AI UI, BroadcastChannel isolation, and depart-status queued SSE byte accounting', async () => {
    const { createGateUiController } = await import('../web/js/gate-ui.js');
    const { renderAiTab } = await import('../web/js/tools-ai.js');

    // 1. api.js sends X-Depart-Account on /api/* (except /api/ping) and triggers onAccountChanged on 409 account-changed with ZERO retry
    const seenHeaders = [];
    let accountChangedCalls = 0;
    const api = createApi({
        fetchImpl: async (url, opts = {}) => {
            seenHeaders.push({ url, headers: opts.headers || {} });
            if (url === '/api/stories') {
                return new Response(JSON.stringify({ error: 'Account changed', code: 'account-changed' }), {
                    status: 409,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
        onAccountChanged: () => { accountChangedCalls++; },
    });
    api.setAccountHandle('alice');
    await api.ping();
    assert.equal(seenHeaders[0].headers['X-Depart-Account'], undefined, '/api/ping must not require X-Depart-Account');
    await api.getSettings();
    assert.equal(seenHeaders[1].headers['X-Depart-Account'], 'alice', 'Authenticated /api/* must send X-Depart-Account');
    await assert.rejects(() => api.listStories(), /Account changed/);
    assert.equal(accountChangedCalls, 1, '409 account-changed must trigger onAccountChanged immediately');
    assert.equal(seenHeaders.filter(x => x.url === '/api/stories').length, 1, '409 account-changed must NOT retry');

    // 2. store.js: namespaced depart_draft_v2:<handle>:... with one-time v1 fallback ONLY for default-user
    const storage = makeMemoryStorage([['depart_draft_v1:Guide.png::Legacy', 'Old v1 draft']]);
    const { map } = storage;
    const store = createStore({ storage });
    store.beginSession({ avatar: 'Guide.png', file: 'Legacy', lines: [{}] });
    assert.equal(store.state.draftText, 'Old v1 draft', 'default-user falls back once to depart_draft_v1');
    store.setAccount({ handle: 'alice', username: 'alice', role: 'member', isAdmin: false, multiAccount: true });
    store.beginSession({ avatar: 'Guide.png', file: 'Legacy', lines: [{}] });
    assert.equal(store.state.draftText, '', 'Non-default account must NEVER read default-user v1 draft');
    store.saveDraft('Alice private draft');
    assert.equal(map.get('depart_draft_v2:alice:Guide.png::Legacy'), 'Alice private draft');
    assert.equal(map.get('depart_draft_v1:Guide.png::Legacy'), 'Old v1 draft');

    // 3. extras.js: BroadcastChannel tags handle, ignores cross-account sync messages, and reloads on account-changed
    const bcHandlers = [];
    const postedMsgs = [];
    let extrasReloaded = 0;
    let bookReloads = 0;
    const extras = createExtrasController({
        store,
        api: {},
        toast: () => {},
        openModal: () => {},
        closeModal: () => {},
        onBookChanged: () => { bookReloads++; },
        onAccountChanged: () => { extrasReloaded++; },
        broadcastChannelFactory: () => ({
            postMessage: (m) => postedMsgs.push(m),
            addEventListener: (ev, fn) => { if (ev === 'message') bcHandlers.push(fn); },
            removeEventListener: () => {},
            close: () => {},
        }),
    });
    extras.broadcastSync({ type: 'book-saved', stamp: 'b1' });
    assert.equal(postedMsgs[0].handle, 'alice', 'BroadcastChannel messages must carry account handle');
    for (const fn of bcHandlers) fn({ data: { type: 'book-saved', tabId: 'other', handle: 'default-user', stamp: 'b2' } });
    assert.equal(bookReloads, 0, 'Cross-account BroadcastChannel sync event must be ignored');
    for (const fn of bcHandlers) fn({ data: { type: 'book-saved', tabId: 'other', handle: 'alice', stamp: 'b3' } });
    assert.equal(bookReloads, 1, 'Same-account BroadcastChannel sync event must be processed');
    for (const fn of bcHandlers) fn({ data: { type: 'account-changed', tabId: 'other' } });
    assert.equal(extrasReloaded, 1, 'account-changed BroadcastChannel message must trigger reload');
    extras.destroy();

    // 4. tools-ai.js: member view hides #btnOpenSetup and renders readable host-managed text with ZERO disabled model buttons
    store.state.models = {
        list: [{ id: 'gem-31b', name: 'Gem 31B', active: true, available: true }],
        current: 'gem-31b',
        loadedName: 'Gem 31B',
        capabilities: null,
        backend: 'koboldcpp',
        canSwitch: false,
        checked: true,
        switching: false,
        phase: 'idle',
    };
    const mkStubEl = () => ({
        innerHTML: '',
        addEventListener() {},
        querySelector: () => mkStubEl(),
        querySelectorAll: () => [],
    });
    const fakeBody = mkStubEl();
    renderAiTab({
        bodyEl: fakeBody,
        store,
        toast: () => {},
        voices: { mountSettings() {} },
        painter: { imageModels: { standard: [], nsfw: [] }, refreshImageModels: async () => {} },
        onSaveSettings: async () => {},
        onRefreshModels: async () => {},
        onSwitchModel: async () => {},
        onOpenSetup: () => {},
        state: { aiRulesDraft: null },
    });
    assert.equal(fakeBody.innerHTML.includes('id="btnOpenSetup"'), false, 'Member AI tab must hide Setup button');
    assert.equal(fakeBody.innerHTML.includes('data-model='), false, 'Member AI tab must never render disabled model buttons');
    assert.match(fakeBody.innerHTML, /Story model:.*Gem 31B.*managed by host/);

    // Member view when host has no model configured yet
    store.state.models = { list: [], current: '', loadedName: '', capabilities: null, backend: 'koboldcpp', canSwitch: false, checked: true, switching: false, phase: 'idle' };
    renderAiTab({
        bodyEl: fakeBody,
        store,
        toast: () => {},
        voices: { mountSettings() {} },
        painter: { imageModels: { standard: [], nsfw: [] }, refreshImageModels: async () => {} },
        onSaveSettings: async () => {},
        onRefreshModels: async () => {},
        onSwitchModel: async () => {},
        onOpenSetup: () => {},
        state: { aiRulesDraft: null },
    });
    assert.match(fakeBody.innerHTML, /The host hasn't finished setting up Depart yet\./);

    // 5. gate-ui.js: visibilitychange & pageshow (bfcache persisted) detect account handle mismatch and reload while keeping gateCover visible
    const docListeners = new Map();
    const winListeners = new Map();
    await withMockGlobals({
        document: {
            hidden: false,
            addEventListener: (k, fn) => (docListeners.get(k) || docListeners.set(k, []).get(k)).push(fn),
            removeEventListener: () => {},
        },
        window: {
            addEventListener: (k, fn) => (winListeners.get(k) || winListeners.set(k, []).get(k)).push(fn),
            removeEventListener: () => {},
        },
    }, async () => {
        const appEl = { inert: false };
        const gateCoverEl = { hidden: true };
        let gateReloads = 0;
        let checkResult = { gate: true, locked: false, account: { handle: 'bob' } };
        createGateUiController({
            appEl,
            gateCoverEl,
            store,
            getApi: () => ({ gateEnabled: true, checkGate: async () => checkResult, touchGate() {} }),
            getControllers: () => ({}),
            getBootHandle: () => 'alice',
            onAccountChanged: () => { gateReloads++; },
            onResume: () => {},
        });
        for (const fn of docListeners.get('visibilitychange') || []) await fn();
        assert.equal(gateReloads, 1, 'visibilitychange must hard-reload when active Gate handle changed from alice to bob');
        assert.equal(gateCoverEl.hidden, false, 'gateCover must remain up on handle mismatch');

        // bfcache pageshow (e.persisted === true) must also check and reload on mismatch
        gateCoverEl.hidden = true;
        checkResult = { gate: true, locked: false, account: { handle: 'charlie' } };
        for (const fn of winListeners.get('pageshow') || []) await fn({ persisted: true });
        assert.equal(gateReloads, 2, 'bfcache persisted pageshow must hard-reload on handle mismatch');
        assert.equal(gateCoverEl.hidden, false);
    });

    // 6. stream.js: HTTP 202 Accepted queued /start fires onQueued, polls statusTurn while queued, streams 1:1 chunks via /stream, and propagates terminal error
    const chunkPayload = 'data: {"choices":[{"text":"Queued reply"}]}\n\ndata: [DONE]\n\n';
    const chunkBytes = new TextEncoder().encode(chunkPayload);
    let queuedCount = 0;
    let statusCalls = 0;
    const resumeFroms = [];
    let ackedBytes = -1;
    const queuedOut = await streamRelayTurn({
        api: {
            async startTurn() {
                return new Response(JSON.stringify({ id: 'queued-turn-1', state: 'queued', bytes: 0 }), {
                    status: 202,
                    headers: { 'Content-Type': 'application/json', 'X-Relay-Job': 'queued-turn-1' },
                });
            },
            async statusTurn() {
                statusCalls++;
                if (statusCalls === 1) return { id: 'queued-turn-1', state: 'queued', bytes: 0 };
                return { id: 'queued-turn-1', state: 'done', bytes: chunkBytes.length };
            },
            async streamTurn(_id, from) {
                resumeFroms.push(from);
                // First /stream returns 18 bytes then drops; second resumes from exact byte 18!
                return from === 0 ? makeSseResponse(chunkBytes.slice(0, 18)) : makeSseResponse(chunkBytes.slice(from));
            },
            async ackTurn(_id, received) { ackedBytes = received; },
        },
        id: 'queued-turn-1',
        avatar: 'Guide.png',
        chat: 'Story',
        params: {},
        onQueued: () => { queuedCount++; },
        delayMs: () => 0,
        queuedDelayMs: () => 0,
    });
    assert.equal(queuedCount, 1, 'HTTP 202 queued /start must invoke onQueued exactly once');
    assert.deepEqual(resumeFroms, [0, 18], 'Stream resume offsets must map 1:1 to raw Relay chunk bytes');
    assert.equal(ackedBytes, chunkBytes.length, 'ackTurn must match exact Relay chunk byte count');
    assert.equal(queuedOut.text, 'Queued reply');

    // Terminal error on queued job via statusTurn propagates as fatal error
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() {
                    return new Response(JSON.stringify({ id: 'queued-err-1', state: 'queued', bytes: 0 }), {
                        status: 202,
                        headers: { 'Content-Type': 'application/json' },
                    });
                },
                async statusTurn() { return { id: 'queued-err-1', state: 'error', status: 502, error: 'Upstream failed', bytes: 0 }; },
                async abortTurn() {},
                async ackTurn() {},
            },
            id: 'queued-err-1',
            avatar: 'Guide.png',
            chat: 'Story',
            params: {},
            delayMs: () => 0,
            queuedDelayMs: () => 0,
        }),
        /Upstream failed/,
    );
});

test('Security audit regressions (Shared-Device Client, Stream, Persistence & Display)', async () => {
    const { createGateUiController } = await import('../web/js/gate-ui.js');
    const { renderDisplaySection } = await import('../web/js/tools-display.js');

    // H1 & M11: fail-closed hasAccountMismatch when account.handle is missing + extras.disconnectEvents() called on lock
    const docListeners = new Map();
    await withMockGlobals({
        document: {
            hidden: false,
            addEventListener: (k, fn) => (docListeners.get(k) || docListeners.set(k, []).get(k)).push(fn),
            removeEventListener: () => {},
        },
        window: { addEventListener: () => {}, removeEventListener: () => {} },
    }, async () => {
        const appEl = { inert: false };
        const gateCoverEl = { hidden: true };
        const store = createStore();
        let reloads = 0;
        let disconnected = 0;
        const ctrl = createGateUiController({
            appEl,
            gateCoverEl,
            store,
            getApi: () => ({ gateEnabled: true, checkGate: async () => ({ gate: true, locked: false, account: null }), touchGate() {} }),
            getControllers: () => ({ extras: { disconnectEvents: () => { disconnected++; } } }),
            getBootHandle: () => 'alice',
            onAccountChanged: () => { reloads++; },
            onResume: () => {},
        });
        for (const fn of docListeners.get('visibilitychange') || []) await fn();
        assert.equal(reloads, 1, 'H1: missing account.handle while bootHandle is set must fail closed and reload');
        assert.equal(gateCoverEl.hidden, false, 'H1: gateCover must stay visible on fail-closed mismatch');

        // M11: handleGateLocked disconnects SSE immediately
        let lockPending = ctrl.handleGateLocked().catch(() => {});
        await new Promise(r => setTimeout(r, 10));
        assert.ok(disconnected >= 1, 'M11: handleGateLocked must call extras.disconnectEvents()');
        assert.equal(gateCoverEl.hidden, false);
        void lockPending;
    });

    // H1 & LM4: api.js attaches X-Depart-Account to /user/images/*, /characters/*, and /__gate/touch, and triggers onAccountChanged on touchGate 409
    const seen = [];
    let apiAccountChanges = 0;
    await withMockGlobals({
        fetch: async (url, init = {}) => {
            const u = String(url);
            if (u.includes('/__gate/status')) {
                return new Response(JSON.stringify({ gate: true, locked: false, account: { handle: 'alice' } }), { status: 200 });
            }
            seen.push({ url: u, headers: init.headers || {} });
            if (u.includes('/__gate/touch')) {
                return new Response(JSON.stringify({ code: 'account-changed' }), { status: 409 });
            }
            return new Response('{}', { status: 200 });
        },
    }, async () => {
        const api = createApi({ onAccountChanged: () => { apiAccountChanges++; } });
        api.setAccountHandle('alice');
        await api.checkGate();
        assert.equal(api.gateEnabled, true);
        await api.ping();
        await api.rawFetch('/user/images/Guide/pic.png', { method: 'GET' });
        await api.rawFetch('/characters/Guide.png', { method: 'GET' });
        api.touchGate();
        await new Promise(r => setTimeout(r, 15));
        assert.equal(seen[0].headers['X-Depart-Account'], undefined, '/api/ping must omit X-Depart-Account');
        assert.equal(seen[1].headers['X-Depart-Account'], 'alice', 'H1: /user/images/* must include X-Depart-Account');
        assert.equal(seen[2].headers['X-Depart-Account'], 'alice', 'H1: /characters/* must include X-Depart-Account');
        assert.equal(seen[3].headers['X-Depart-Account'], 'alice', 'LM4: /__gate/touch must include X-Depart-Account');
        assert.equal(apiAccountChanges, 1, 'LM4: 409 account-changed on touchGate must invoke onAccountChanged');
    });

    // M11: persistence.js ignores 409 account-changed (never triggers conflict modal or Sync copy)
    const pStore = createStore();
    pStore.beginSession({
        avatar: 'Guide.png',
        file: 'S1',
        lines: [{ chat_metadata: { integrity: 'i1', depart: {} } }, { is_user: false, mes: 'Hi' }],
        stamp: '1:1:1',
    });
    let conflictPrompted = 0;
    let savedCopy = 0;
    const persist = createPersistenceController({
        store: pStore,
        api: {
            async saveStory(payload) {
                if (payload.file !== 'S1') savedCopy++;
                const err = new Error('Account changed');
                err.status = 409;
                err.code = 'account-changed';
                throw err;
            },
        },
        toast: () => {},
        onOpenStory: async () => { conflictPrompted++; return true; },
        onAfterSaved: () => {},
    });
    await assert.rejects(() => persist.persistCurrentStory(), (err) => err?.code === 'account-changed');
    assert.equal(conflictPrompted, 0, 'M11: 409 account-changed must NOT trigger multi-device conflict reload');
    assert.equal(savedCopy, 0, 'M11: 409 account-changed must NOT create a (Sync copy)');

    // M12 & M11: stream.js empty-byte drop resumes at byte 0, empty state:error rejects fatally, & account-changed stops retries immediately
    const fullChunk = new TextEncoder().encode('data: {"choices":[{"text":"Recovered cleanly"}]}\n\ndata: [DONE]\n\n');
    let midDropFrom = -1;
    const midDropOut = await streamRelayTurn({
        api: {
            async startTurn() { return makeSseResponse(new Uint8Array(0)); },
            async statusTurn() { return { state: 'done', bytes: fullChunk.length }; },
            async streamTurn(_id, from) { midDropFrom = from; return makeSseResponse(fullChunk.slice(from)); },
            async ackTurn() {},
        },
        id: 'mid-status-drop',
        avatar: 'Guide.png',
        chat: 'Story',
        params: {},
        delayMs: () => 0,
    });
    assert.equal(midDropFrom, 0, 'M12: empty-body drop must resume at byte 0 without skew');
    assert.equal(midDropOut.text, 'Recovered cleanly');

    // M12: state:error with empty error field still rejects fatally
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() {
                    return new Response(JSON.stringify({ id: 'empty-err-status', state: 'queued', bytes: 0 }), {
                        status: 202,
                        headers: { 'Content-Type': 'application/json' },
                    });
                },
                async statusTurn() { return { state: 'error', error: '', bytes: 0 }; },
                async abortTurn() {},
                async ackTurn() {},
            },
            id: 'empty-err-status',
            avatar: 'Guide.png',
            chat: 'Story',
            params: {},
            delayMs: () => 0,
            queuedDelayMs: () => 0,
        }),
        /Generation error|stopped unexpectedly/i,
        'M12: empty state:error must reject as fatal error',
    );

    // M11: account-changed error stops retry loop immediately (1 status call max, never 8 retries)
    let startCalls = 0;
    await assert.rejects(
        () => streamRelayTurn({
            api: {
                async startTurn() {
                    startCalls++;
                    const err = new Error('Account changed');
                    err.status = 409;
                    err.code = 'account-changed';
                    throw err;
                },
            },
            id: 'acct-chg-stream',
            avatar: 'Guide.png',
            chat: 'Story',
            params: {},
            delayMs: () => 0,
        }),
        (err) => err?.code === 'account-changed',
    );
    assert.equal(startCalls, 1, 'M11: streamRelayTurn must not retry on account-changed');

    // L10: tools-display.js coerces & clamps tampered fontScale before HTML interpolation
    const dispStore = createStore();
    dispStore.updateSetting('fontScale', '1"><img src=x onerror=alert(1)>');
    const fakeSlot = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    renderDisplaySection({ slotEl: fakeSlot, store: dispStore, onSaveSettings: () => {} });
    assert.equal(fakeSlot.innerHTML.includes('onerror'), false, 'L10: tampered fontScale must not inject HTML attributes');
    assert.match(fakeSlot.innerHTML, /value="1"/);
});

test('B1 & shared/lib/account-session.js: same-tab BroadcastChannel self-delivery does not reload on unlock/confirmFresh, while cross-tab sign-out & account switch reload', async () => {
    const {
        TAB_ID,
        SESSION_KEYS,
        broadcastAccountChanged,
        shouldTriggerAccountChange,
        watchAccountSwitch,
        signOutGateSession,
        writeSavedAccount,
        readSavedAccount,
        draftKey,
        lastStoryKey,
    } = await import('../shared/lib/account-session.js');
    const { createSyncController } = await import('../web/js/sync.js');

    // Simulate HTML spec BroadcastChannel semantics: multiple instances in the SAME tab receive each other's postMessage!
    const openChannels = new Set();
    const makeBcFactory = () => (_name) => {
        const listeners = new Set();
        const ch = {
            onmessage: null,
            addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
            removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
            postMessage(data) {
                for (const peer of [...openChannels]) {
                    if (peer === ch) continue;
                    const ev = { data };
                    peer.onmessage?.(ev);
                    for (const fn of [...peer._listeners]) fn(ev);
                }
            },
            close() { openChannels.delete(ch); listeners.clear(); ch.onmessage = null; },
            _listeners: listeners,
        };
        openChannels.add(ch);
        return ch;
    };
    const bcFactory = makeBcFactory();

    // 1. Direct contract checks on shouldTriggerAccountChange
    assert.equal(shouldTriggerAccountChange({ type: 'account-changed', tabId: TAB_ID, handle: 'alice' }, 'alice'), false, 'B1: same-tab self-delivery must not reload');
    assert.equal(shouldTriggerAccountChange({ type: 'account-changed', tabId: TAB_ID, handle: '' }, 'alice'), false, 'B1: same-tab sign-out self-delivery must not race');
    assert.equal(shouldTriggerAccountChange({ type: 'account-changed', tabId: 'other-tab', handle: 'alice' }, 'alice'), false, 'B1: cross-tab same-account re-auth must not reload');
    assert.equal(shouldTriggerAccountChange({ type: 'account-changed', tabId: 'other-tab', handle: 'bob' }, 'alice'), true, 'B1: cross-tab different-account sign-in must reload');
    assert.equal(shouldTriggerAccountChange({ type: 'account-changed', tabId: 'other-tab', handle: '' }, 'alice'), true, 'B1: cross-tab sign-out must reload');

    // 2. watchAccountSwitch ignores same-tab unlock & confirmFresh(), reloads on cross-tab switch/sign-out
    let watchReloads = 0;
    const stopWatch = watchAccountSwitch({
        getExpectedHandle: () => 'alice',
        onChanged: () => { watchReloads++; },
        win: null,
        broadcastChannelFactory: bcFactory,
        once: false,
    });
    try {
        // Same-tab ephemeral broadcast (default tabId: TAB_ID) during in-place unlock or confirmFresh()
        broadcastAccountChanged({ handle: 'alice', reason: 'unlock', broadcastChannelFactory: bcFactory });
        broadcastAccountChanged({ handle: 'alice', reason: 'confirm-fresh', broadcastChannelFactory: bcFactory });
        assert.equal(watchReloads, 0, 'B1: same-tab unlock/confirmFresh must NEVER trigger reload');

        // Cross-tab same-account re-auth
        broadcastAccountChanged({ handle: 'alice', reason: 'unlock', tabId: 'sibling-tab-1', broadcastChannelFactory: bcFactory });
        assert.equal(watchReloads, 0, 'B1: cross-tab same-account unlock must not reload');

        // Cross-tab different-account login -> MUST reload
        broadcastAccountChanged({ handle: 'bob', reason: 'password', tabId: 'sibling-tab-1', broadcastChannelFactory: bcFactory });
        assert.equal(watchReloads, 1, 'B1: cross-tab different-account login must trigger reload');

        // Cross-tab sign-out -> MUST reload
        broadcastAccountChanged({ handle: '', reason: 'signout', tabId: 'sibling-tab-1', broadcastChannelFactory: bcFactory });
        assert.equal(watchReloads, 2, 'B1: cross-tab sign-out must trigger reload');
    } finally {
        stopWatch();
    }

    // 3. web/js/sync.js createSyncController honors the exact same TAB_ID + handle B1 guard
    let syncReloads = 0;
    const store = createStore({ storage: null });
    store.setAccount({ handle: 'alice', username: 'alice', role: 'member', isAdmin: false, multiAccount: true });
    const sync = createSyncController({
        store,
        api: {},
        broadcastChannelFactory: bcFactory,
        onAccountChanged: () => { syncReloads++; },
    });
    try {
        broadcastAccountChanged({ handle: 'alice', reason: 'unlock', broadcastChannelFactory: bcFactory });
        assert.equal(syncReloads, 0, 'B1: sync.js must ignore same-tab unlock broadcast');

        broadcastAccountChanged({ handle: 'alice', reason: 'confirm-fresh', tabId: 'sibling-tab-2', broadcastChannelFactory: bcFactory });
        assert.equal(syncReloads, 0, 'B1: sync.js must ignore cross-tab same-account broadcast');

        broadcastAccountChanged({ handle: 'bob', reason: 'login', tabId: 'sibling-tab-2', broadcastChannelFactory: bcFactory });
        assert.equal(syncReloads, 1, 'B1: sync.js must reload on cross-tab account switch');

        broadcastAccountChanged({ handle: '', reason: 'signout', tabId: 'sibling-tab-2', broadcastChannelFactory: bcFactory });
        assert.equal(syncReloads, 2, 'B1: sync.js must reload on cross-tab sign-out');
    } finally {
        sync.destroy();
    }

    // 4. Unified signOutGateSession sends X-Depart-Account, purges only signing-out user's storage, clears account, and broadcasts signout
    const fakeStorage = makeMemoryStorage([
        [draftKey('alice', 'Guide.png', 'S1'), 'Alice unsent draft'],
        [lastStoryKey('alice'), '{"file":"S1"}'],
        [draftKey('bob', 'Guide.png', 'S2'), 'Bob untouched draft'],
        [SESSION_KEYS.DEVICE_ID_KEY, 'dev-shared'],
        ['depart_draft_v1:Guide.png::Old', 'Legacy admin draft'],
    ]);
    const storageMap = fakeStorage.map;
    writeSavedAccount({ handle: 'alice' }, fakeStorage);
    assert.deepEqual(readSavedAccount(fakeStorage), { handle: 'alice' });

    const seenBroadcasts = [];
    const probeCh = bcFactory(SESSION_KEYS.SYNC_CHANNEL_NAME);
    probeCh.addEventListener('message', (e) => seenBroadcasts.push(e.data));
    const lockReqs = [];
    try {
        const out = await signOutGateSession({
            accountHandle: 'alice',
            storage: fakeStorage,
            broadcastChannelFactory: bcFactory,
            fetchImpl: async (url, init) => {
                lockReqs.push({ url, method: init.method, headers: init.headers });
                return new Response('{}', { status: 200 });
            },
        });
        assert.equal(out.ok, true);
        assert.equal(lockReqs[0].url, '/__gate/lock');
        assert.equal(lockReqs[0].headers[SESSION_KEYS.ACCOUNT_HEADER], 'alice');
        assert.equal(readSavedAccount(fakeStorage), null);
        assert.equal(storageMap.has(draftKey('alice', 'Guide.png', 'S1')), false);
        assert.equal(storageMap.has(lastStoryKey('alice')), false);
        assert.equal(storageMap.has(SESSION_KEYS.DEVICE_ID_KEY), false);
        assert.equal(storageMap.get(draftKey('bob', 'Guide.png', 'S2')), 'Bob untouched draft');
        assert.equal(storageMap.has('depart_draft_v1:Guide.png::Old'), true, 'v1 draft kept until default-user signs out');
        assert.equal(seenBroadcasts.length, 1);
        assert.equal(seenBroadcasts[0].tabId, TAB_ID);
        assert.equal(seenBroadcasts[0].handle, '');
        assert.equal(seenBroadcasts[0].reason, 'signout');
        await signOutGateSession({
            accountHandle: 'default-user',
            storage: fakeStorage,
            broadcastChannelFactory: bcFactory,
            fetchImpl: async () => new Response('{}', { status: 200 }),
        });
        assert.equal(storageMap.has('depart_draft_v1:Guide.png::Old'), false, 'default-user sign-out purges legacy v1 draft');
    } finally {
        probeCh.close();
    }
});

test('Playtest P2-2..P2-5 & P3-2..P3-11 frontend regressions: paint 409 rebase, empty turn toast, stale Try 409, composer disabled attr, toast cap/dedupe, Library loading/placeholder, Try discard Undo/Redo, prose/recap hygiene & fast SSE lock check', async () => {
    const { createComposer } = await import('../web/js/composer.js');
    const { createLibrary } = await import('../web/js/library.js');
    const { createPainterController } = await import('../web/js/painter.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const { createSyncController } = await import('../web/js/sync.js');
    const { sanitizeRecapProse } = await import('../shared/lib/memory.js');

    // 1. P3-11b/c/d: Lantern title noun not capitalized, Rain filtered from suggestions, raw JSON stripped from Catch-Up Recap
    const lanternMsgs = [
        { is_user: false, mes: 'Welcome to The Emerald Lantern where Mara watches the harbor.' },
    ];
    assert.equal(storyNameStats(lanternMsgs).has('lantern'), false, 'P3-11b: common noun "lantern" from title must not enter storyNameStats');
    assert.equal(fixNameCase("I trim the green lantern's wick for mara", null, lanternMsgs), "I trim the green lantern's wick for Mara");

    const rainMsgs = [
        { is_user: false, mes: 'Cold rain fell. — Rain hammered the glass while Mara stood by the door.' },
        { is_user: false, mes: 'Soft rain drifted. "Wait," Rain whispered? No, Mara laughed at the rain.' },
        { is_user: false, mes: 'Heavy rain echoed. — Rain pooled beside Mara and Mara stepped back.' },
    ];
    const sugNames = findStoryNames(rainMsgs, [], 3).map(s => s.name);
    assert.equal(sugNames.includes('Rain'), false, 'P3-11c: common lowercase word / post-punctuation "Rain" must not be suggested as a card');
    assert.equal(sugNames.includes('Mara'), true, 'Real recurring name Mara must still be suggested');

    assert.equal(sanitizeRecapProse('{"summary":"Kael crossed the bridge."}'), 'Kael crossed the bridge.');
    assert.equal(sanitizeRecapProse('{"ok":true,"facts":[]}'), '', 'P3-11d: raw non-prose JSON must be dropped from recap');
    assert.equal(sanitizeRecapProse('[1,2,3]'), '', 'P3-11d: JSON arrays must be dropped from recap');
    assert.equal(recapText([{ text: '{"raw":123}' }, { text: 'Mara opened the gate.' }], 2), 'Mara opened the gate.');

    // 2. P3-4: Toast deduplication + cap at 3 + body.dep-has-toast
    const toastNodes = [];
    const bodyClasses = new Set();
    const docVars = new Map();
    const fakeToastStack = {
        get children() { return toastNodes; },
        appendChild(el) { toastNodes.push(el); el.isConnected = true; return el; },
        getBoundingClientRect: () => ({ height: toastNodes.length * 40 }),
    };
    await withMockGlobals({
        document: {
            body: { classList: { toggle: (c, on) => (on ? bodyClasses.add(c) : bodyClasses.delete(c)), add: (c) => bodyClasses.add(c), remove: (c) => bodyClasses.delete(c) } },
            documentElement: { style: { setProperty: (k, v) => docVars.set(k, v), removeProperty: (k) => docVars.delete(k) } },
            createElement: () => ({
                className: '', textContent: '', isConnected: false,
                remove() { this.isConnected = false; const i = toastNodes.indexOf(this); if (i >= 0) toastNodes.splice(i, 1); },
            }),
        },
    }, async () => {
        const { toast } = createUiDialogs({
            toastStackEl: fakeToastStack,
            modalBackdropEl: { hidden: true, addEventListener() {} },
            modalTitleEl: {}, modalBodyEl: {}, modalFooterEl: {}, closeBtn: null, dialogEl: null,
        });
        toast('Saved', 'ok', 60_000);
        toast('Saved', 'ok', 60_000); // duplicate coalesced
        assert.equal(toastNodes.length, 1, 'P3-4: identical visible toasts must coalesce');
        toast('Second', 'info', 60_000);
        toast('Third', 'info', 60_000);
        toast('Fourth', 'error', 60_000);
        assert.equal(toastNodes.length, 3, 'P3-4: toast stack must cap at 3 visible items');
        assert.deepEqual(toastNodes.map(n => n.textContent), ['Second', 'Third', 'Fourth']);
        assert.equal(bodyClasses.has('dep-has-toast'), true, 'P3-4: dep-has-toast class must activate when toasts are shown');
        toast('c1', 'info', 1); toast('c2', 'info', 1); toast('c3', 'info', 1);
        await new Promise(r => setTimeout(r, 15));
        assert.equal(toastNodes.length, 0);
        assert.equal(bodyClasses.has('dep-has-toast'), false);
    });

    // 3. P3-2: Composer renders standard boolean `disabled` (never literal `?disabled=`) when Ideas request is in flight
    const compStore = createStore({ storage: null });
    compStore.beginSession({ avatar: 'Guide.png', file: 'S1', lines: [{ chat_metadata: { depart: {} } }, { is_user: false, mes: 'Hi.' }] });
    const compEls = makeComposerEls();
    let resolveIdeas;
    const comp = createComposer({
        els: compEls,
        store: compStore,
        onRequestIdeas: () => new Promise(r => { resolveIdeas = r; }),
    });
    comp.open(true);
    compEls.modeTrigger.click();
    assert.doesNotMatch(compEls.stripBody.innerHTML, /\?disabled=/, 'P3-2: composer mode strip must never render broken ?disabled= attribute');
    // Trigger Ideas in flight, then open mode strip again while still in flight -> standard ` disabled` attribute appears
    const ideasBtn = { dataset: { stripAct: 'ideas' }, closest: () => ideasBtn };
    compEls.stripBody.dispatch('click', { target: ideasBtn });
    compEls.modeTrigger.click();
    assert.match(compEls.stripBody.innerHTML, /data-strip-act="ideas" disabled>/, 'P3-2: Ideas button must render valid disabled attribute while in flight');
    resolveIdeas([]);
    await new Promise(r => setTimeout(r, 5));

    // 4. P3-6 & P3-11a: Library shows "Loading stories…" before first fetch resolves (no empty flash) & uses placeholder="Traveler"
    let resolveListStories;
    let listCalls = 0;
    const libStore = createStore({ storage: null });
    const libBody = {
        innerHTML: '',
        addEventListener() {},
        querySelector(sel) {
            if (sel === '#libSearchInput') return null;
            if (sel === '#libResults') return this._results;
            return null;
        },
        querySelectorAll: () => [],
        _results: { innerHTML: '' },
    };
    const origSetHtmlBody = libBody;
    const lib = createLibrary({
        sheetEl: { hidden: true, querySelector: () => null },
        titleEl: { textContent: '' },
        bodyEl: origSetHtmlBody,
        store: libStore,
        api: {
            listStories: () => (++listCalls === 1
                ? new Promise(r => { resolveListStories = r; })
                : Promise.resolve({ stories: [], characters: [], tries: [] })),
            listWorldRuleSources: async () => ({ packs: [] }),
        },
        toast: () => {},
    });
    // Use real mock querySelector for #libResults after setHtml
    origSetHtmlBody.querySelector = (sel) => {
        if (sel === '#libResults') return origSetHtmlBody._results;
        if (sel === '#libSearchInput') return origSetHtmlBody._search || (origSetHtmlBody._search = { value: '', addEventListener() {} });
        return { value: '', checked: false, hidden: false, disabled: false, addEventListener() {}, querySelectorAll: () => [] };
    };
    const openP = lib.open('list');
    assert.match(origSetHtmlBody._results.innerHTML, /Loading stories…/, 'P3-6: Library must show Loading state before first listStories resolves');
    resolveListStories({ stories: [], characters: [], tries: [] });
    await openP;
    assert.match(origSetHtmlBody._results.innerHTML, /No stories match yet/, 'P3-6: Empty state shows only after fetch completes');
    await lib.open('new');
    assert.match(origSetHtmlBody.innerHTML, /id="newPlayerName"[^>]*placeholder="Traveler"/, 'P3-11a: rendered New Story form uses placeholder="Traveler"');
    assert.doesNotMatch(origSetHtmlBody.innerHTML, /id="newPlayerName"[^>]*value="Traveler"/);

    // 5. P2-2: Concurrent paint 409 conflict rebases onto refreshed session.lines and retries save once
    const paintStore = createStore({ storage: null });
    const pMsg = { name: 'Narrator', is_user: false, is_system: false, send_date: '2026-12-23T01:00:00Z', mes: 'Lantern glow on wet stone.' };
    paintStore.beginSession({
        avatar: 'Guide.png',
        file: 'PaintRace',
        stamp: 's1',
        lines: [{ chat_metadata: { depart: {} } }, pMsg],
    });
    let persistAttempts = 0;
    const paintToasts = [];
    const deletedImgs = [];
    const paintOptsSeen = [];
    const painter = createPainterController({
        store: paintStore,
        api: {
            paintStart: async () => ({ job: 'pj1' }),
            paintStatus: async () => ({ phase: 'done', endedAt: Date.now(), results: [{ url: '/user/images/Guide/tab2.png', seed: 42, engine: 'mock' }] }),
            deleteImage: async (p) => { deletedImgs.push(p); },
        },
        toast: (m, k) => paintToasts.push({ m, k }),
        runFaithfulHelper: async () => 'Wet stone street glowing softly.',
        persistStory: async (opts) => {
            paintOptsSeen.push(opts || {});
            persistAttempts++;
            if (persistAttempts === 1) {
                // Simulate Tab 1 saved a different passage's picture & refreshed our session.lines from disk!
                paintStore.state.session.stamp = 's2';
                paintStore.state.session.lines = [
                    { chat_metadata: { depart: {} } },
                    { name: 'Narrator', is_user: false, is_system: false, send_date: '2026-12-23T01:00:00Z', mes: 'Lantern glow on wet stone.' },
                    { name: 'Narrator', is_user: false, is_system: false, send_date: '2026-12-23T01:01:00Z', mes: 'Tab 1 passage.' },
                ];
                return { conflicted: true };
            }
            return { conflicted: false };
        },
        onRender: () => {},
    });
    await painter.paintPassage(0, { seeText: 'Wet cobblestones' });
    assert.equal(persistAttempts, 2, 'P2-2: painter must rebase and retry persist once on 409 conflict');
    assert.equal(paintOptsSeen[0].quietConflict, true, 'P2-2: initial paint persist must suppress spurious conflict toast before rebase');
    assert.equal(paintStore.state.session.lines[1].extra?.media?.[0]?.url, '/user/images/Guide/tab2.png', 'P2-2: rebased picture must attach to refreshed passage');
    assert.equal(deletedImgs.length, 0, 'P2-2: successfully rebased picture must not be deleted');
    assert.ok(paintToasts.some(t => t.m === 'Picture ready' && t.k === 'ok'));

    // 6. P2-3 & P2-4: Empty 0-byte turn rollback shows error toast; stale Try 409 on both Continue and Do/Say shows actionable toast & banner
    const trStore = createStore({ storage: null });
    trStore.beginSession({
        avatar: 'Guide.png',
        file: 'TryStale',
        tryId: 'try-expired-1',
        lines: [{ chat_metadata: { depart: {} } }, { is_user: false, mes: 'Opening line.' }],
    });
    const trToasts = [];
    const tr = createTurnRunner(makeTurnRunnerOptions({
        store: trStore,
        api: {
            acquireWakeLock: () => {},
            releaseWakeLock: () => {},
            buildPrompt: async () => { throw Object.assign(new Error('This Try is no longer open.'), { status: 409 }); },
        },
        toast: (m, k) => trToasts.push({ m, k }),
        persistCurrentStory: async () => { throw Object.assign(new Error('This Try is no longer open.'), { status: 409 }); },
        lastNonSystemText: () => 'Opening line.',
    }));
    await tr.runGeneration({ type: 'normal', fromContinue: true });
    assert.ok(trToasts.some(t => /expired after a server restart/i.test(t.m) && t.k === 'error'), 'P2-4: stale Try 409 on Continue must show actionable error toast');
    assert.match(trStore.state.ui.offlineMessage, /expired after a server restart/i);
    trToasts.length = 0;
    trStore.state.ui.offlineMessage = '';
    await tr.submitPlayerTurn({ mode: 'do', text: 'Look around the pier.' });
    assert.equal(trToasts.length, 1, 'P2-4: stale Try 409 on Do/Say must emit a single actionable toast (no duplicate generic error)');
    assert.ok(trToasts.some(t => /expired after a server restart/i.test(t.m) && t.k === 'error'), 'P2-4: stale Try 409 on Do/Say must show actionable error toast');
    assert.match(trStore.state.ui.offlineMessage, /expired after a server restart/i);

    // 7. P3-9: Discarding an active Try restores saved parent story Undo/Redo stacks when parent stamp is unchanged
    const sfStore = createStore({ storage: null });
    const parentLines = [
        { chat_metadata: { integrity: 'p-int-1', depart: { title: 'Harbor' } } },
        { is_user: false, mes: 'Line 1' },
        { is_user: false, mes: 'Line 2' },
    ];
    sfStore.beginSession({
        avatar: 'Guide.png',
        file: 'Harbor',
        stamp: 'parent-stamp-1',
        lines: structuredClone(parentLines),
        character: { name: 'Narrator' },
    });
    sfStore.pushUndoSnapshot();
    assert.equal(sfStore.state.session.undoStack.length, 1);

    const sf = createSessionFlow(makeSessionFlowOptions({
        store: sfStore,
        api: {
            createTry: async () => ({ id: 'try-undo-1' }),
            saveStory: async () => ({ stamp: 'try-s1' }),
            saveBook: async () => ({ rev: 1 }),
            deleteFork: async () => ({ ok: true }),
            loadStory: async () => ({ lines: structuredClone(parentLines), stamp: 'parent-stamp-1' }),
            loadBook: async () => ({ data: { entries: {} }, stamp: 'b1' }),
            getCharacter: async () => ({ name: 'Narrator' }),
            listTries: async () => ({ tries: [] }),
            pendingTurn: async () => null,
        },
    }));
    await sf.startTry();
    assert.equal(sfStore.state.session.tryId, 'try-undo-1');
    await sf.discardTry();
    assert.equal(sfStore.state.session.file, 'Harbor');
    assert.equal(sfStore.state.session.tryId, '');
    assert.equal(sfStore.state.session.undoStack.length, 1, 'P3-9: discarding Try must restore parent story Undo stack when stamp unchanged');

    // 8. P3-11f: sync.js fires onEventsDropped immediately when an active Gate SSE stream closes unexpectedly
    let droppedCount = 0;
    let closeSseStream;
    const sseStream = new ReadableStream({
        start(controller) { closeSseStream = () => controller.close(); },
    });
    const syncStore = createStore({ storage: null });
    const syncCtl = createSyncController({
        store: syncStore,
        api: {
            gateEnabled: true,
            openEvents: async () => new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        },
        onEventsDropped: () => { droppedCount++; },
    });
    try {
        syncCtl.startEvents();
        await new Promise(r => setTimeout(r, 20));
        closeSseStream();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(droppedCount, 1, 'P3-11f: unexpected close of active Gate SSE stream must immediately notify onEventsDropped');
    } finally {
        syncCtl.destroy();
    }
});

test('Wave 3 Pillar 8 regressions (boot reload fallback, serialized persistence 409/rollback, shared SSE parser, anySignal cleanup, gate teardown, deferred session teardown)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { parseSseFrames, anySignal } = await import('../web/js/api.js');
    const { transactMeta } = await import('../web/js/persistence.js');
    const { createGateUiController } = await import('../web/js/gate-ui.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

    // 1. JS-failure reload fallback CSS is strictly gated on body.dep-booted and app.js sets dep-booted
    const css = fs.readFileSync(path.join(rootDir, 'web', 'style.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(rootDir, 'web', 'js', 'app.js'), 'utf8');
    assert.match(css, /body\.dep-booted\s+\.dep-reload-fallback\s*\{\s*display:\s*none;\s*\}/);
    assert.doesNotMatch(css, /^\.dep-reload-fallback\s*\{\s*display:\s*none/m);
    assert.match(appJs, /classList\.add\(['"]dep-booted['"]\)/);

    // 2. Serialized persistence queue: op1 fails & rolls back ONLY itself; op2 sees clean state and saves;
    //    on 409 conflict, queued sibling is cancelled with status 'conflicted' without mutating reloaded state!
    const pStore = createStore({ storage: null });
    pStore.beginSession({
        avatar: 'Guide.png',
        file: 'QueueStory',
        lines: [{ chat_metadata: { depart: { title: 'Init', noteA: '', noteB: '' } } }],
    });
    let releaseFirst;
    let calls = 0;
    const persistOrdered = async () => {
        calls++;
        if (calls === 1) {
            await new Promise(r => { releaseFirst = r; });
            throw new Error('disk busy');
        }
        return { stamp: 's2' };
    };
    const p1 = transactMeta(pStore, persistOrdered, (m) => { m.noteA = 'FAIL_A'; });
    const p2 = transactMeta(pStore, persistOrdered, (m) => { m.noteB = 'OK_B'; });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 'error');
    assert.equal(r2.status, 'saved');
    assert.equal(pStore.getMeta().noteA, '', 'failed op1 must roll back without leaking into op2');
    assert.equal(pStore.getMeta().noteB, 'OK_B', 'op2 must run cleanly after op1 rollback');

    // 409 conflict cancels queued sibling cleanly
    let releaseConflict;
    let siblingMutated = false;
    const persistConflict = async () => {
        await new Promise(r => { releaseConflict = r; });
        pStore.getMeta().title = 'RemoteWinner';
        return { stamp: 's-remote', conflicted: true };
    };
    const c1 = transactMeta(pStore, persistConflict, (m) => { m.title = 'Local1'; });
    const c2 = transactMeta(pStore, persistConflict, (m) => { siblingMutated = true; m.title = 'StaleLocal2'; });
    releaseConflict();
    const [cr1, cr2] = await Promise.all([c1, c2]);
    assert.equal(cr1.status, 'conflicted');
    assert.equal(cr2.status, 'conflicted');
    assert.equal(siblingMutated, false, 'queued sibling must NOT mutate reloaded state after 409 conflict');
    assert.equal(pStore.getMeta().title, 'RemoteWinner');

    // 3. Shared parseSseFrames handles split CRLF across chunks in both block and line modes
    const b1 = parseSseFrames('', 'event: story-saved\r\ndata: {"seq":1}\r', { mode: 'block' });
    assert.equal(b1.events.length, 0);
    const b2 = parseSseFrames(b1.carry, '\n\r\n', { mode: 'block' });
    assert.equal(b2.events.length, 1);
    assert.equal(b2.events[0].event, 'story-saved');
    assert.equal(b2.events[0].data, '{"seq":1}');
    const l1 = parseSseFrames('', 'data: {"choices":[{"text":"Hi"}]}\r', { mode: 'line' });
    assert.equal(l1.events.length, 0);
    const l2 = parseSseFrames(l1.carry, '\ndata: [DONE]\n', { mode: 'line' });
    assert.equal(l2.events.length, 2);

    // 4. anySignal fallback detaches listeners from remaining signals on abort
    const origAny = AbortSignal.any;
    try {
        AbortSignal.any = undefined;
        let removed = 0;
        const makeTracked = () => {
            const ac = new AbortController();
            const origRemove = ac.signal.removeEventListener.bind(ac.signal);
            ac.signal.removeEventListener = (...a) => { removed++; return origRemove(...a); };
            return ac;
        };
        const a = makeTracked();
        const b = makeTracked();
        const combo = anySignal([a.signal, b.signal]);
        a.abort();
        assert.equal(combo.aborted, true);
        assert.ok(removed >= 2, 'anySignal fallback must detach listeners from all input signals on abort');
    } finally {
        AbortSignal.any = origAny;
    }

    // 5. gate-ui teardownForAccountExit clears library, tools, sceneDrawer, painter, and extras
    const cleared = [];
    const gStore = createStore({ storage: null });
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    try {
        const gateUi = createGateUiController({
            appEl: { inert: false },
            gateCoverEl: { hidden: true, innerHTML: '', appendChild() {} },
            storyListEl: { replaceChildren() { cleared.push('storyList'); } },
            store: gStore,
            getApi: () => ({ gateEnabled: true, setAccountHandle() {} }),
            getControllers: () => ({
                turnWork: { cancel() { cleared.push('turnWork'); } },
                continueBuf: { reset() { cleared.push('continueBuf'); } },
                voices: { clear() { cleared.push('voices'); } },
                extras: { disconnectEvents() {}, clearSession() { cleared.push('extras'); } },
                library: { clearSession() { cleared.push('library'); } },
                tools: { clearSession() { cleared.push('tools'); } },
                sceneDrawer: { clearSession() { cleared.push('sceneDrawer'); } },
                painter: { clearSession() { cleared.push('painter'); } },
            }),
            onResume: () => {},
        });
        gateUi.teardownForAccountExit();
    } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
    }
    for (const key of ['library', 'tools', 'sceneDrawer', 'painter', 'extras', 'voices']) {
        assert.ok(cleared.includes(key), `teardownForAccountExit must clear ${key}`);
    }

    // 6. Deferred session teardown: failed openStory must NOT wipe currently open story or studios
    const fStore = createStore({ storage: null });
    fStore.beginSession({
        avatar: 'Guide.png',
        file: 'KeepMe',
        lines: [{ chat_metadata: { depart: { title: 'Keep Me' } } }, { is_user: false, mes: 'Still open.' }],
    });
    let studioCleared = false;
    const fFlow = createSessionFlow(makeSessionFlowOptions({
        store: fStore,
        api: {
            loadStory: async () => { throw new Error('network down'); },
            getCharacter: async () => ({ name: 'Guide' }),
        },
        painter: { hideUi() {}, clearSession() { studioCleared = true; }, restoreForStory() {} },
        voices: { stop() {}, clear() { studioCleared = true; } },
    }));
    await fFlow.openStory('Guide.png', 'MissingStory');
    assert.equal(fStore.state.session.file, 'KeepMe', 'failed openStory must preserve current open story');
    assert.equal(studioCleared, false, 'failed openStory must not prematurely tear down active studios');
});

test('iOS PWA app-switch resume: coalesces visibilitychange+pageshow+focus, retries transient wake failure, and lifts gateCover on focus', async () => {
    const { createGateUiController } = await import('../web/js/gate-ui.js');
    const docListeners = new Map();
    const winListeners = new Map();
    const doc = {
        hidden: false,
        addEventListener: (k, fn) => (docListeners.get(k) || docListeners.set(k, []).get(k)).push(fn),
        removeEventListener: () => {},
        querySelector: () => null,
    };
    const win = {
        addEventListener: (k, fn) => (winListeners.get(k) || winListeners.set(k, []).get(k)).push(fn),
        removeEventListener: () => {},
    };
    await withMockGlobals({ document: doc, window: win }, async () => {
        const store = createStore({ storage: null });
        const appEl = { inert: false };
        const gateCoverEl = { hidden: true };
        let checks = 0;
        let resumes = 0;
        let failFirst = false;
        let resolveGateCheck = null;

        const ctrl = createGateUiController({
            appEl,
            gateCoverEl,
            store,
            getApi: () => ({
                gateEnabled: true,
                touchGate() {},
                async checkGate() {
                    checks++;
                    if (failFirst) {
                        failFirst = false;
                        return null;
                    }
                    if (resolveGateCheck) {
                        const fn = resolveGateCheck;
                        resolveGateCheck = null;
                        return new Promise((r) => fn(r));
                    }
                    return { gate: true, locked: false, account: { handle: 'alice' } };
                },
            }),
            getControllers: () => ({}),
            getBootHandle: () => 'alice',
            onResume: () => { resumes++; },
        });

        // 1. Switch away -> privacy veil shows; switch back with overlapping visibilitychange + pageshow + focus
        doc.hidden = true;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        assert.equal(gateCoverEl.hidden, false);

        let releaseCheck;
        resolveGateCheck = (r) => { releaseCheck = r; };
        doc.hidden = false;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        for (const fn of winListeners.get('pageshow') || []) fn({ persisted: false });
        for (const fn of winListeners.get('focus') || []) fn();
        assert.equal(checks, 1, 'overlapping visibilitychange + pageshow + focus must coalesce into one check');
        releaseCheck({ gate: true, locked: false, account: { handle: 'alice' } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(gateCoverEl.hidden, true, 'gateCover must lift after coalesced check resolves');
        assert.equal(appEl.inert, false);
        assert.equal(resumes, 1, 'onResume must fire once after coalesced foreground resume');

        // 2. Transient first-fetch null on iOS wake retries once and lifts gateCover without wedging
        doc.hidden = true;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        assert.equal(gateCoverEl.hidden, false);
        failFirst = true;
        doc.hidden = false;
        for (const fn of docListeners.get('visibilitychange') || []) fn();
        await new Promise((r) => setTimeout(r, 380));
        assert.equal(gateCoverEl.hidden, true, 'transient wake null must retry and lift gateCover');
        assert.equal(resumes, 2);

        // 3. focus alone while gateCover is up (iOS missed visibilitychange) lifts gateCover
        gateCoverEl.hidden = false;
        appEl.inert = true;
        for (const fn of winListeners.get('focus') || []) fn();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(gateCoverEl.hidden, true, 'window focus must lift stranded gateCover');
        assert.equal(appEl.inert, false);
        assert.equal(resumes, 3);
        ctrl.destroy();
    });
});

test('Gate SW recovery & api.js rawFetch self-healing: 30m sliding TTL, sign-out forwarding, and dead-fetch retry without unsafe POST replay', async () => {
    const vm = await import('node:vm');
    const swPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../server/gate/sw.js');
    const swSrc = fs.readFileSync(swPath, 'utf8');

    // 1. Service Worker sliding recovery TTL survives >15s (e.g. 20s and 45m active) and forwards sign-out before clearing
    let fakeNow = 1_700_000_000_000;
    const swHandlers = {};
    const swFetched = [];
    const FakeDate = class extends Date { static now() { return fakeNow; } };
    const swSandbox = {
        Date: FakeDate,
        URL,
        Response,
        Map,
        Set,
        Promise,
        AbortController,
        setTimeout,
        clearTimeout,
        self: {
            location: { origin: 'https://host.test' },
            skipWaiting() {},
            clients: { claim() {} },
            addEventListener(ev, fn) { swHandlers[ev] = fn; },
        },
        fetch: async (req) => {
            swFetched.push(`${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`);
            return { ok: true, redirected: false, status: 200 };
        },
    };
    vm.runInNewContext(swSrc, swSandbox);

    const dispatchSwFetch = async (url, { method = 'GET', clientId = 'win-1', mode = 'cors' } = {}) => {
        let responded = null;
        swHandlers.fetch({
            clientId,
            resultingClientId: '',
            request: { url, method, mode, cache: 'no-store' },
            respondWith(p) { responded = p; },
        });
        if (responded) await responded;
        return Boolean(responded);
    };

    assert.equal(await dispatchSwFetch('https://host.test/__gate/status?fresh=1'), true, '?fresh=1 must arm SW recovery');
    fakeNow += 25_000; // Previously broke after 15s RECOVERING_TTL_MS!
    assert.equal(await dispatchSwFetch('https://host.test/api/relay/paint/status?job=j1'), true, 'active paint poll at +25s must remain SW-forwarded');
    fakeNow += 25 * 60_000; // Still within 30m sliding window from last activity
    assert.equal(await dispatchSwFetch('https://host.test/api/relay/voices', { method: 'POST' }), true, 'sliding TTL must keep active tab forwarded past 25m');
    fakeNow += 25 * 60_000; // Renewed again by previous request -> total 50m active!
    assert.equal(await dispatchSwFetch('https://host.test/api/depart/helper', { method: 'POST' }), true, 'renewed sliding TTL must stay active at 50m');
    // Sign-out must forward through SW on a rescued client AND clear recovery for subsequent calls
    assert.equal(await dispatchSwFetch('https://host.test/__gate/lock', { method: 'POST' }), true, 'sign-out on rescued client must be SW-forwarded');
    assert.equal(await dispatchSwFetch('https://host.test/api/ping'), false, 'subsequent fetch after lock must not be SW-forwarded');

    // 2. api.js rawFetch re-arms SW forwarding after iOS SW restart when direct window.fetch is dead
    let swArmed = false;
    let paintStartCalls = 0;
    const seenUrls = [];
    await withMockGlobals({
        navigator: { serviceWorker: { controller: {} } },
    }, async () => {
        const api = createApi({
            fetchImpl: async (url) => {
                const u = String(url);
                seenUrls.push(u);
                if (u.startsWith('/__gate/status?fresh=')) {
                    swArmed = true;
                    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ gate: true, locked: false, account: { handle: 'admin' } }) };
                }
                if (u === '/__gate/status') {
                    if (!swArmed) throw new TypeError('Load failed');
                    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ gate: true, locked: false, account: { handle: 'admin' } }) };
                }
                if (u === '/api/relay/paint') {
                    paintStartCalls++;
                    if (!swArmed) throw new TypeError('Load failed');
                    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ job: 'paint-rescued' }) };
                }
                return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
            },
        });
        // Prime gateEnabled via initial checkGate (simulating earlier unlock before SW restart)
        swArmed = true;
        await api.checkGate();
        api.setAccountHandle('admin');
        // Now simulate iOS restarting the idle SW (wiping recovering map while window.fetch stays dead)
        swArmed = false;
        const started = await api.paintStart({ avatar: 'A.png', chat: 'S1', items: [] });
        assert.equal(started.job, 'paint-rescued', 'rawFetch must re-arm SW and retry when direct window.fetch is proven dead');
        assert.equal(paintStartCalls, 2);
        assert.ok(seenUrls.some(u => u.startsWith('/__gate/status?fresh=')), 'must probe SW via ?fresh=');

        // 3. When direct window.fetch IS alive (real mid-flight drop), rawFetch must NEVER replay a non-idempotent POST
        let livePostCalls = 0;
        const apiLive = createApi({
            fetchImpl: async (url) => {
                const u = String(url);
                if (u === '/__gate/status') {
                    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ gate: true, locked: false, account: { handle: 'admin' } }) };
                }
                if (u === '/api/relay/paint') {
                    livePostCalls++;
                    throw new TypeError('Load failed');
                }
                return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) };
            },
        });
        await apiLive.checkGate();
        await assert.rejects(() => apiLive.paintStart({ avatar: 'A.png', chat: 'S1', items: [] }), TypeError);
        assert.equal(livePostCalls, 1, 'must NOT replay non-idempotent POST when direct window.fetch is healthy');
    });
});

test('Consensus Track 2 UI invariants: Say/Cue validation, coarse Cmd+Enter, generating composer lock, Try banner & non-destructive openStory, painter pre-check/repaint/delete, and dock h=0 reset', async () => {
    const { createComposer } = await import('../web/js/composer.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const { createPainterController } = await import('../web/js/painter.js');

    // 1. P1 #3: empty straight/padded quotes and bare say:/[Direction:] format to '' and never wipe composer input
    assert.equal(formatInput('""', 'say', []).text, '');
    assert.equal(formatInput('"   "', 'say', []).text, '');
    assert.equal(formatInput('say:', 'say', []).text, '');
    assert.equal(formatInput('[Direction:]', 'direct', []).text, '');

    const store = createStore({ storage: null });
    store.beginSession({ avatar: 'Guide.png', file: 'S1', lines: [{ chat_metadata: { depart: {} } }, { is_user: false, mes: 'Night.' }] });
    const els = makeComposerEls();
    const sent = [];
    const comp = createComposer({ els, store, onSubmit: (p) => sent.push(p) });
    comp.open(true);
    store.updateSetting('mode', 'say');
    store.state.sayTone = 'flirty';
    els.input.value = '""';
    els.btnSend.click();
    assert.equal(sent.length, 0, 'P1 #3: empty quoted Say must not submit');
    assert.equal(store.state.composerOpen, true, 'P1 #3: invalid submit must keep composer open');
    assert.equal(els.input.value, '""', 'P1 #3: invalid submit must not wipe draft');
    assert.equal(store.state.sayTone, 'flirty', 'P1 #3: invalid submit must preserve selected tone');

    // 2. P1 #6 & P1 #2: Cmd+Enter submits on coarse pointers while Alt+Enter is ignored; generating.active closes composer
    els.input.value = 'Hello';
    await withMockGlobals({ matchMedia: () => ({ matches: true }) }, () => {
        els.input.dispatch('keydown', { key: 'Enter', altKey: true, preventDefault() {} });
        assert.equal(sent.length, 0, 'P1 #6: Alt+Enter must never submit');
        els.input.dispatch('keydown', { key: 'Enter', metaKey: true, preventDefault() {} });
        assert.equal(sent.length, 1, 'P1 #6: Cmd+Enter must submit even on coarse pointers');
    });
    comp.open(true);
    assert.equal(store.state.composerOpen, true);
    store.state.generating.active = true;
    comp.render();
    assert.equal(store.state.composerOpen, false, 'P1 #2: generating.active must force composer closed');
    comp.open(true);
    assert.equal(store.state.composerOpen, false, 'P1 #2: open() must block while generating.active');
    store.state.generating.active = false;

    // 3. P1 #8 & P1 #9: discarding unrelated Try keeps open story unfinishedTry; missing target keeps open story alive
    store.state.tries = [
        { id: 'tA', avatar: 'Guide.png', file: 'TryA', parent: 'S1' },
        { id: 'tB', avatar: 'Guide.png', file: 'TryB', parent: 'S2' },
    ];
    store.state.ui.unfinishedTry = store.state.tries[0];
    const sf = createSessionFlow(makeSessionFlowOptions({
        store,
        api: {
            deleteFork: async () => ({ ok: true }),
            loadStory: async () => ({ lines: [], stamp: '' }),
        },
    }));
    await sf.discardTry(store.state.tries[1]);
    assert.equal(store.state.ui.unfinishedTry?.id, 'tA', 'P1 #8: discarding Try B must keep S1 unfinishedTry banner');
    assert.equal(await sf.openStory('Guide.png', 'DeletedParent'), false);
    assert.equal(store.state.session.file, 'S1', 'P1 #9: missing target must not destroy open session');

    // 4. P1 #22 & Painter P2s: unconfigured paintPing skips LLM helper; Repaint preserves mature slot & title; deletePassageImage renders synchronously
    let helperCalls = 0, modalCount = 0, renderCount = 0, releaseSave = null;
    store.state.session.lines[1].extra = {
        media: [{ url: '/user/images/Guide/a.png', title: 'Moonlit pier', slot: 'mature' }, { url: '/user/images/Guide/b.png', title: 'Scene picture' }],
        media_index: 1,
    };
    let pingAvail = false;
    const paintedItems = [];
    const painter = createPainterController({
        store,
        api: {
            paintPing: async () => ({ available: pingAvail, problems: pingAvail ? [] : ['Not configured'] }),
            paintStart: async (p) => { paintedItems.push(p.items[0]); return { job: 'j1' }; },
            paintStatus: async () => ({ phase: 'done', endedAt: Date.now(), results: [{ url: '/user/images/Guide/new.png', seed: 1 }] }),
            deleteImage: async () => ({ ok: true }),
        },
        toast: () => {},
        openModal: () => { modalCount++; },
        runFaithfulHelper: async () => { helperCalls++; return 'helper prompt'; },
        persistStory: () => releaseSave ? new Promise(r => { releaseSave = r; }) : Promise.resolve({}),
        onRender: () => { renderCount++; },
    });
    await painter.paintPassage(0, { seeText: 'Harbor' });
    assert.equal(helperCalls, 0, 'Unconfigured paintPing must skip LLM helper call');
    assert.equal(modalCount, 1, 'Unconfigured paintPing must open setup modal');

    pingAvail = true;
    await painter.paintPassage(0, { replaceIndex: 0 });
    assert.equal(paintedItems[0].slot, 'mature', 'Repaint must preserve mature/direct slot');
    assert.equal(store.state.session.lines[1].extra.media[0].title, 'Moonlit pier', 'Repaint must preserve custom See title');

    renderCount = 0;
    releaseSave = true;
    await withMockGlobals({ confirm: () => true }, async () => {
        const delP = painter.deletePassageImage(0, 1);
        assert.equal(renderCount, 1, 'P1 #22: deletePassageImage must project to DOM synchronously before save resolves');
        releaseSave({});
        await delP;
    });

    // 5. P1 #36: bindViewport updates --dep-dock-h to 0px when #depDock is hidden
    let h = 64, ro = null;
    const vars = {};
    const vp = bindViewport({
        appEl: { style: { setProperty: (k, v) => { vars[k] = v; } }, classList: { toggle() {} }, querySelector: () => ({ getBoundingClientRect: () => ({ height: h }) }) },
        win: { innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0, addEventListener() {}, removeEventListener() {}, ResizeObserver: class { constructor(cb) { ro = cb; } observe() {} disconnect() {} }, document: { hidden: false, documentElement: { style: { setProperty: (k, v) => { vars[k] = v; } } }, addEventListener() {}, removeEventListener() {} } },
    });
    assert.equal(vars['--dep-dock-h'], '64px');
    h = 0;
    ro?.();
    assert.equal(vars['--dep-dock-h'], '0px', 'P1 #36: hidden dock must reset --dep-dock-h to 0px');
    vp.destroy();
});

test('Round 2 Track A invariants: Try draft isolation, submitting save-window lock, Lightbox inert & Escape z-order, undo bookmark pruning, double-delete lock, AI Read aloud preservation, formatInput & CSS guards', async () => {
    const { createComposer } = await import('../web/js/composer.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const { createPainterController } = await import('../web/js/painter.js');
    const { createLightboxController } = await import('../web/js/lightbox.js');
    const { bindShortcuts } = await import('../web/js/shortcuts.js');
    const { renderAiTab } = await import('../web/js/tools-ai.js');
    const { createVoiceStudioUi } = await import('../web/js/voice-studio-ui.js');

    // 1. formatInput bare '>' and quote-only Say inputs (#299 P2 #2)
    assert.equal(formatInput('>', 'do', []).text, '');
    assert.equal(formatInput('>   ', 'say', []).text, '');
    assert.equal(formatInput('"', 'say', []).text, '');
    assert.equal(formatInput('"" ""', 'say', []).text, '');
    assert.equal(formatInput('“ ”', 'say', []).text, '');
    assert.equal(formatInput('> You nod.', 'do', []).text, '> You nod.');
    assert.equal(formatInput('...', 'say', []).text, '> You say "..."');

    // 2. Try carried draft deletes parent localStorage draft & 0-passage Try sets forkOf.at = null (#297 P1 #1 & P2 #3)
    const storage = makeMemoryStorage();
    const store = createStore({ storage });
    const parentLines = [{ chat_metadata: { integrity: 'p-1', depart: { title: 'Harbor' } } }, { is_user: false, mes: 'Waves.' }];
    store.beginSession({ avatar: 'Guide.png', file: 'S1', lines: structuredClone(parentLines) });
    store.saveDraft('PRIVATE_TRY_SECRET_DRAFT');
    const parentDraftKey = 'depart_draft_v2:default-user:Guide.png::S1';
    assert.equal(storage.getItem(parentDraftKey), 'PRIVATE_TRY_SECRET_DRAFT');

    const compEls = makeComposerEls();
    const comp = createComposer({ els: compEls, store });
    compEls.input.value = 'PRIVATE_TRY_SECRET_DRAFT';
    const sfOpts = makeSessionFlowOptions({
        store,
        api: {
            createTry: async () => ({ id: 'try-99' }),
            saveStory: async () => ({ stamp: 'st-try' }),
            saveBook: async () => ({ rev: 1 }),
            deleteFork: async () => ({ ok: true }),
            loadStory: async () => ({ lines: structuredClone(parentLines), stamp: 'st-p' }),
            loadBook: async () => ({ data: { entries: {} }, stamp: 'b-1' }),
            listTries: async () => [],
            pendingTurn: async () => null,
        },
        cleanupTransientStudios: () => { comp.close(); comp.clearInput(); },
    });
    sfOpts.getDeps = () => ({ ...sfOpts.ctx, composer: comp, renderer: { scrollToBottom() {} }, turnRunner: { stopGeneration: async () => {} } });
    const sf = createSessionFlow(sfOpts);

    await sf.startTry({ carryDraft: 'PRIVATE_TRY_SECRET_DRAFT' });
    assert.equal(store.state.session.tryId, 'try-99');
    assert.equal(storage.getItem(parentDraftKey), null, 'Parent localStorage draft must be cleared when moved into Try');
    assert.equal(store.state.draftText, 'PRIVATE_TRY_SECRET_DRAFT', 'Carried draft must live strictly in Try RAM');
    assert.equal([...storage.map.values()].some(v => v.includes('PRIVATE_TRY_SECRET_DRAFT')), false);

    store.clearDraft();
    await sf.discardTry();
    assert.equal(store.state.session.file, 'S1');
    assert.equal(store.state.draftText, '', 'Returning to parent after Try must not resurrect carried draft');

    // 0-passage Try forkOf.at === null
    store.beginSession({ avatar: 'Guide.png', file: 'EmptyStory', lines: [{ chat_metadata: { integrity: 'e-1', depart: { title: 'Blank' } } }] });
    await sf.startTry();
    assert.equal(store.getMeta().forkOf?.at, null, '0-passage Try must set forkOf.at to null, not 0');

    // 3. submittingTurn save-window locks composer & generation-guards cleanup + Undo bookmark pruning (#299 P1 #2 & #305 P1 #5)
    store.beginSession({
        avatar: 'Guide.png',
        file: 'S1',
        lines: [
            { chat_metadata: { integrity: 'p-2', depart: { bookmarks: [{ index: 0, createdAt: 1 }] } } },
            { is_user: false, mes: 'Opening.' },
        ],
    });
    // Simulate Turn 1 (indices 1 & 2), bookmark them, Undo twice, check Redo preserves, Undo twice, then new turn prunes
    store.pushUndoSnapshot();
    store.state.session.lines.push({ is_user: true, mes: '> You knock.' });
    store.pushUndoSnapshot();
    store.state.session.lines.push({ is_user: false, mes: 'No answer.' });
    store.getMeta().bookmarks.push({ index: 1, createdAt: 2 }, { index: 2, createdAt: 3 });
    assert.equal(store.undo(), true);
    assert.equal(store.undo(), true);
    assert.equal(store.redo(), true);
    assert.equal(store.redo(), true);
    assert.deepEqual(store.getMeta().bookmarks.map(b => b.index), [0, 1, 2], 'Undo -> Redo must preserve bookmarks');
    assert.equal(store.undo(), true);
    assert.equal(store.undo(), true);

    let releaseTurnSave = null;
    const trOpts = makeTurnRunnerOptions({
        store,
        composer: comp,
        renderAll: () => comp.render(),
        persistCurrentStory: () => new Promise((r) => { releaseTurnSave = r; }),
        api: {
            buildPrompt: async () => ({ params: {}, cardPosition: null }),
            relayTurn: async () => makeSseResponse('data: {"choices":[{"text":"A door creaks."}]}\n\ndata: [DONE]\n\n'),
            acquireWakeLock() {},
            releaseWakeLock() {},
        },
    });
    const tr = createTurnRunner(trOpts);
    const turnP = tr.submitPlayerTurn({ mode: 'do', text: 'step up the stairs' });
    assert.equal(store.state.generating.submitting, true, 'submitting flag must be active while save is in flight');
    assert.equal(compEls.btnTakeTurn.disabled, true, '#btnTakeTurn must disable during save window');
    assert.equal(compEls.btnStop.hidden, true, '#btnStop must stay hidden until generation stream starts');
    comp.open(true);
    assert.equal(store.state.composerOpen, false, 'composer.open() must refuse while generating.submitting');
    compEls.input.value = 'Second turn draft';
    compEls.btnSend.click();
    assert.equal(compEls.input.value, 'Second turn draft', 'composer submit must not wipe input during save window');
    assert.deepEqual(store.getMeta().bookmarks.map(b => b.index), [0], 'New user turn after Undo must prune ghost bookmarks >= curCount');

    // Verify generation-guarded finally: switching sessions before stale save settles never clears new session submitting
    store.beginSession({ avatar: 'Guide.png', file: 'S2', lines: [{ chat_metadata: { depart: {} } }, { is_user: false, mes: 'Other.' }] });
    store.state.generating.submitting = true;
    releaseTurnSave({ stamp: 'st-late' });
    await turnP;
    assert.equal(store.state.generating.submitting, true, 'Stale session save completion must not clear new session submitting flag');
    store.state.generating.submitting = false;

    // 4. Overlay Escape z-order (Lightbox -> Modal -> Finder) & Lightbox sibling inert + Tab wrap (#305 P1 #3 & #4)
    const docListeners = new Map();
    const winCapListeners = [];
    const makeOverlayChild = (id, tag = 'div') => {
        const node = makeMockEl(tag);
        node.id = id;
        node.inert = false;
        node.contains = (other) => other === node || (node._kids || []).includes(other);
        return node;
    };
    const appRoot = makeOverlayChild('app');
    const finderNode = makeOverlayChild('dep_finder', 'section');
    const modalNode = makeOverlayChild('modalBackdrop');
    modalNode.hidden = true;
    const toastNode = makeOverlayChild('toastStack');
    const lbNode = makeOverlayChild('lightbox');
    lbNode.hidden = true;
    const lbBtn1 = makeOverlayChild('lbZoomOut', 'button');
    const lbCloseBtn = makeOverlayChild('lbClose', 'button');
    const lbImg = makeOverlayChild('lbImage', 'img');
    lbImg.removeAttribute = () => {};
    for (const b of [lbBtn1, lbCloseBtn]) {
        b.getClientRects = () => [{ width: 30, height: 30 }];
        b.hasAttribute = (a) => a === 'inert' && !!b.inert;
    }
    let activeFocus = finderNode;
    lbBtn1.focus = () => { activeFocus = lbBtn1; };
    lbCloseBtn.focus = () => { activeFocus = lbCloseBtn; };
    finderNode.focus = () => { activeFocus = finderNode; };
    lbNode._kids = [lbBtn1, lbCloseBtn, lbImg];
    lbNode.querySelector = (s) => (s === '#lbClose' ? lbCloseBtn : (s === '#lbImage' ? lbImg : null));
    lbNode.querySelectorAll = () => [lbBtn1, lbCloseBtn];
    appRoot.children = [finderNode, modalNode, toastNode, lbNode];
    for (const c of appRoot.children) c.parentElement = appRoot;

    let modalClosedCalls = 0;
    await withMockGlobals({
        HTMLElement: Object,
        window: {
            innerWidth: 1280,
            addEventListener: (ev, fn) => { if (ev === 'keydown') winCapListeners.push(fn); },
        },
        document: {
            hidden: false,
            get activeElement() { return activeFocus; },
            body: { classList: { contains: () => false, add() {}, remove() {}, toggle() {} } },
            contains: () => true,
            getElementById: (id) => (id === 'dep_finder' ? finderNode : null),
            addEventListener: (ev, fn) => docListeners.set(ev, fn),
        },
    }, () => {
        const lbCtrl = createLightboxController({ lightboxEl: lbNode, normalizeImageUrl: u => u });
        bindShortcuts({
            appEl: appRoot, gateCoverEl: { hidden: true }, modalBackdropEl: modalNode,
            moreMenuEl: { hidden: true, querySelectorAll: () => [] }, btnMoreEl: makeMockEl('button'),
            lightboxEl: lbNode, passageEditorEl: { hidden: true }, sceneSheetEl: { hidden: true }, toolsSheetEl: { hidden: true },
            store, composer: comp, renderer: { closeEditor() {}, render() {} }, library: { close() {} },
            sceneDrawer: { close() {} }, tools: { close() {} }, voices: { getPlayback: () => null }, extras: {},
            closeModal: () => { modalClosedCalls++; modalNode.hidden = true; return true; },
            renderHeader: () => {}, onToggleTools: () => {}, onToggleScene: () => {},
        });

        // Escape with Modal open over Finder MUST close Modal
        modalNode.hidden = false;
        finderNode.inert = true;
        let escDefaultPrevented = false;
        docListeners.get('keydown')({ key: 'Escape', preventDefault() { escDefaultPrevented = true; } });
        assert.equal(modalClosedCalls, 1, 'Escape must close Modal even when #dep_finder is mounted beneath it');
        assert.equal(escDefaultPrevented, true);
        finderNode.inert = false;

        // Opening Lightbox over Finder sets Finder inert (leaving toastStack non-inert), traps Tab, and restores focus after un-inerting
        activeFocus = finderNode;
        lbCtrl.open([{ url: '/user/images/Guide/a.png', title: 'Pic' }], 0);
        assert.equal(finderNode.inert, true, 'Lightbox must mark sibling #dep_finder inert');
        assert.equal(toastNode.inert, false, 'Lightbox must never mark #toastStack inert');
        assert.equal(activeFocus, lbCloseBtn);
        let tabPrevented = false;
        winCapListeners[0]({ key: 'Tab', shiftKey: false, preventDefault() { tabPrevented = true; } });
        assert.equal(tabPrevented, true);
        assert.equal(activeFocus, lbBtn1, 'Tab on last Lightbox control must wrap back to first control');

        let finderInertDuringRestore = null;
        finderNode.focus = () => { finderInertDuringRestore = finderNode.inert; activeFocus = finderNode; };
        lbCtrl.close();
        assert.equal(finderNode.inert, false, 'Closing Lightbox must clear sibling inert');
        assert.equal(finderInertDuringRestore, false, 'Sibling inert must clear BEFORE restoring returnFocus');
    });

    // 5. Painter: 5ms double-click delete lock, runPortraitPaint paintPing preflight, and Repaint URL match (#301 P1 #6, P2 #2 & #4)
    store.beginSession({
        avatar: 'Guide.png',
        file: 'S1',
        lines: [
            { chat_metadata: { depart: { playerName: 'Rowan', playerLooks: 'dark wool coat' } } },
            {
                is_user: false,
                mes: 'Lantern light.',
                extra: {
                    media: [
                        { url: '/user/images/Guide/img1.png', title: 'One' },
                        { url: '/user/images/Guide/img2.png', title: 'Two', slot: 'mature' },
                        { url: '/user/images/Guide/img3.png', title: 'Three' },
                    ],
                    media_index: 2,
                },
            },
        ],
    });
    let confirmCalls = 0, portraitModals = 0, paintStarts = 0, pingOk = false;
    let releaseDelSave = null, releasePaintPoll = null;
    const deletedPaths = [];
    const painter = createPainterController({
        store,
        api: {
            paintPing: async () => ({ available: pingOk, problems: pingOk ? [] : ['Painter offline'] }),
            paintStart: async () => { paintStarts++; return { job: 'job-r2' }; },
            paintStatus: () => new Promise((r) => { releasePaintPoll = r; }),
            deleteImage: async ({ path: p }) => { deletedPaths.push(p); return { ok: true }; },
        },
        toast: () => {},
        openModal: () => { portraitModals++; },
        persistStory: () => releaseDelSave ? new Promise((r) => { const prev = releaseDelSave; releaseDelSave = prev; prev.push(r); }) : Promise.resolve({}),
    });

    // Unconfigured portrait paint must preflight paintPing and open setup modal without paintStart (#301 P2 #2)
    await painter.paintPlayerPortrait();
    assert.equal(paintStarts, 0, 'Unconfigured runPortraitPaint must not call paintStart');
    assert.equal(portraitModals, 1, 'Unconfigured runPortraitPaint must open setup modal');

    // Rapid double-click deletePassageImage deletes strictly 1 image (#301 P1 #6)
    const pendingSaves = [];
    releaseDelSave = pendingSaves;
    await withMockGlobals({ confirm: () => { confirmCalls++; return true; } }, async () => {
        const d1 = painter.deletePassageImage(0, 2);
        const d2 = painter.deletePassageImage(0, 1); // simulates 5ms click on shifted button before d1 settles
        assert.equal(confirmCalls, 1, 'In-flight delete lock must block second confirm()');
        for (const r of pendingSaves.splice(0)) r({});
        await Promise.all([d1, d2]);
    });
    assert.deepEqual(store.state.session.lines[1].extra.media.map(m => m.title), ['One', 'Two'], 'Double-click must delete only 1 image (3 -> 2)');

    // Repaint matches target URL/ref even if an earlier image is deleted mid-paint (#301 P2 #4)
    pingOk = true;
    releaseDelSave = null;
    const repaintP = painter.paintPassage(0, { replaceIndex: 1 }); // targets 'Two' (img2.png)
    await new Promise(r => setTimeout(r, 10));
    await withMockGlobals({ confirm: () => true }, () => painter.deletePassageImage(0, 0)); // deletes 'One', shifting 'Two' to index 0
    releasePaintPoll({ phase: 'done', endedAt: Date.now(), results: [{ url: '/user/images/Guide/img2_new.png', seed: 7 }] });
    await repaintP;
    assert.deepEqual(store.state.session.lines[1].extra.media.map(m => m.url), ['/user/images/Guide/img2_new.png'], 'Repaint must replace target image at shifted index');
    assert.equal(deletedPaths.at(-1), '/user/images/Guide/img2.png', 'Repaint must delete replaced target URL');

    // 6. renderAiTab preserves open Read aloud <details> across async rerenders (#303 P1 #7) & Voice Studio abort/select (#303 P2, #306 P3)
    const voiceDetails = makeMockEl('details');
    const voiceSelect = makeMockEl('select');
    voiceSelect.value = 'off';
    voiceDetails.open = true;
    voiceDetails.querySelector = (s) => (s === 'select' ? voiceSelect : null);
    let mountedVoiceCount = 0;
    let currentAutoMode = 'dialogue';
    let slotChild = voiceDetails;
    const fakeVoiceSlot = {
        querySelector: (s) => (s === 'details.dep-voice-settings' ? slotChild : null),
        replaceChildren: (node) => { slotChild = node; },
    };
    const fakeAiBody = {
        _html: '',
        get innerHTML() { return this._html; },
        set innerHTML(v) { this._html = v; slotChild = null; },
        querySelector: (s) => (s === '#voiceSettingsSlot' ? fakeVoiceSlot : makeMockEl()),
        querySelectorAll: () => [],
    };
    renderAiTab({
        bodyEl: fakeAiBody,
        store,
        api: {},
        toast: () => {},
        voices: {
            autoMode: () => currentAutoMode,
            mountSettings: () => { mountedVoiceCount++; },
        },
        painter: { imageModels: { standard: [], nsfw: [] } },
        state: { aiRulesDraft: null },
        bindSettingControls: () => {},
    });
    assert.equal(mountedVoiceCount, 0, 'In-place renderAiTab must preserve existing Read aloud <details> instead of remounting closed');
    assert.equal(slotChild, voiceDetails);
    assert.equal(voiceDetails.open, true);
    assert.equal(voiceSelect.value, 'dialogue', 'Preserved Read aloud <details> must sync autoMode select value');

    // Voice Studio UI: unconfigured skips ensureKey, abort restores baseStatus, Recent voices uses dep-select-mini
    const createdNodes = [];
    const makeDomNode = (tag) => {
        const kids = [];
        const listeners = new Map();
        const node = {
            tagName: String(tag).toUpperCase(),
            className: '',
            textContent: '',
            value: '',
            hidden: false,
            disabled: false,
            open: true,
            isConnected: true,
            children: kids,
            _html: '',
            get innerHTML() { return node._html; },
            set innerHTML(v) { node._html = String(v); },
            setAttribute() {},
            append: (...n) => kids.push(...n),
            prepend: (...n) => kids.unshift(...n),
            replaceChildren: (...n) => { kids.length = 0; kids.push(...n); },
            addEventListener: (ev, fn) => listeners.set(ev, fn),
            click: () => listeners.get('click')?.({ preventDefault() {} }),
            querySelectorAll: () => [],
            querySelector: (sel) => {
                if (sel === '.dep-voice-state') return node._status || (node._status = makeDomNode('small'));
                if (sel === '.dep-voice-choices') return node._choices || (node._choices = makeDomNode('div'));
                if (sel === '.dep-voice-controls') return node._controls || (node._controls = makeDomNode('div'));
                if (sel === '.dep-voice-privacy') return node._priv || (node._priv = makeDomNode('small'));
                if (sel === 'textarea') return node._ta || (node._ta = makeDomNode('textarea'));
                if (sel === 'input') return node._inp || (node._inp = makeDomNode('input'));
                return makeDomNode('div');
            },
        };
        createdNodes.push(node);
        return node;
    };
    let ensureKeyCalls = 0, activeSig = null, nextInfoAvail = false;
    await withMockGlobals({
        Option: function (t, v) { this.text = t; this.value = v; },
        document: {
            hidden: false,
            body: { classList: { contains: () => false } },
            createElement: (tag) => makeDomNode(tag),
        },
    }, async () => {
        const owner = { generation: 1 };
        const studio = createVoiceStudioUi({
            audio: {
                isPlaying: () => false,
                start: () => { const c = new AbortController(); activeSig = c; return c.signal; },
                stop: () => {},
                isCurrentSignal: () => false,
                call: async (_o, fields) => {
                    if (fields.action === 'info') return { available: nextInfoAvail, attached: nextInfoAvail, presets: [], target: { uid: 1 } };
                    if (fields.action === 'recent') return { recent: [{ id: 'r1', name: 'Vera', remaining: 4 }], cards: [] };
                    if (fields.action === 'listen') {
                        activeSig.abort();
                        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
                    }
                    const err = new Error('Missing TTS');
                    err.reason = 'voice_missing';
                    throw err;
                },
                play: async () => {},
            },
            current: () => owner,
            same: () => true,
            request: async () => ({}),
            flush: async () => {},
            createCard: async () => ({}),
            notify: () => {},
            confirm: async () => true,
            isLocked: () => false,
        });
        const cardHost = makeDomNode('div');
        studio.mountCardEditor(cardHost, 'Book1', { uid: 1, comment: 'Elena', depart_type: 'character' }, async () => { ensureKeyCalls++; });
        await new Promise(r => setTimeout(r, 0));
        const editorContainer = cardHost.children[0];
        assert.match(editorContainer.innerHTML, /Read Aloud isn’t set up yet/, 'Unconfigured Voice Studio must show unavailable state');
        assert.match(editorContainer.innerHTML, /id="btnCvTweak"[^>]*disabled/, 'Unconfigured Create voice button must be disabled');
        assert.equal(ensureKeyCalls, 0, 'Unconfigured Voice Studio must not persist depart_speaker_id via ensureKey');

        nextInfoAvail = true;
        const cardHost2 = makeDomNode('div');
        studio.mountCardEditor(cardHost2, 'Book1', { uid: 1, comment: 'Elena', depart_type: 'character' }, async () => { ensureKeyCalls++; });
        await new Promise(r => setTimeout(r, 0));
        assert.match(cardHost2.children[0].innerHTML, /Saved voice/, 'Configured attached Voice Studio must show Saved voice');
        assert.match(cardHost2.children[0].innerHTML, /Delivery takes \(0\/5\)/, 'Card voice editor must render Delivery takes contact sheet');

        const recentHost = makeDomNode('div');
        studio.mountRecent(recentHost);
        recentHost.children[0].ontoggle();
        await new Promise(r => setTimeout(r, 0));
        assert.ok(createdNodes.some(n => n.tagName === 'SELECT' && n.className === 'dep-select-mini'), 'Recent voices select must use dep-select-mini');
    });

    // 7. Static CSS regression guards (#298, #299, #304, #306)
    const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/style.css');
    const cssSrc = fs.readFileSync(cssPath, 'utf8');
    const stepBlock = cssSrc.match(/\.dep-setup-step\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(stepBlock && !/\btransition\s*:/.test(stepBlock), '.dep-setup-step must not transition custom-property background in WebKit');
    assert.equal(cssSrc.includes('.has-side-panel:not(.has-library):not([data-empty="1"])'), false, 'Desktop splash docked Tools must center #toastStack in left column');
    const overflowRightBlock = cssSrc.match(/\.dep-strip-scroll\.has-overflow-right[^{]*\{[^}]*\}/)?.[0] || '';
    assert.ok(overflowRightBlock && !/padding-right\s*:\s*18px/.test(overflowRightBlock), '.has-overflow-right must not oscillate padding-right');
    assert.match(cssSrc, /body\.dep-help-member\s+:is\(\[data-jump-step\],\s*\.dep-admin-only\)/, 'Member /help CSS must hide .dep-admin-only');
    assert.match(cssSrc, /@media\s*\(display-mode:\s*standalone\),\s*\(display-mode:\s*fullscreen\)\s*\{\s*html,\s*body\s*\{\s*height:\s*var\(--app-full-h,\s*100vh\);/, 'Standalone PWA html/body must size to --app-full-h so overflow:hidden never clips the bottom dock on iOS black-translucent');
});

test('background-switch turn recovery: foreground wait without burning retries, build-prompt/relay dedup recovery, reload recovery, Try privacy, and missing-reply banner', async () => {
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const { createRenderer } = await import('../web/js/render.js');

    // Helper for a controllable foreground/background mock document + window
    function makeVisGlobals(sessionStorage = makeMemoryStorage()) {
        const docListeners = new Map();
        const winListeners = new Map();
        const gateCoverEl = { hidden: true };
        const appEl = { inert: false };
        const add = (map, ev, fn) => { (map.get(ev) || map.set(ev, []).get(ev)).push(fn); };
        const remove = (map, ev, fn) => {
            const list = map.get(ev);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
        };
        const fire = (map, ev) => { for (const fn of [...(map.get(ev) || [])]) fn({ type: ev }); };
        const doc = {
            hidden: false,
            getElementById: (id) => (id === 'gateCover' ? gateCoverEl : (id === 'app' ? appEl : null)),
            addEventListener: (ev, fn) => add(docListeners, ev, fn),
            removeEventListener: (ev, fn) => remove(docListeners, ev, fn),
        };
        const win = {
            addEventListener: (ev, fn) => add(winListeners, ev, fn),
            removeEventListener: (ev, fn) => remove(winListeners, ev, fn),
            dispatchEvent: (e) => { fire(winListeners, e?.type || String(e)); return true; },
        };
        return {
            doc, win, gateCoverEl, appEl, sessionStorage,
            goBackground() { doc.hidden = true; gateCoverEl.hidden = false; appEl.inert = true; fire(docListeners, 'visibilitychange'); },
            returnLocked() { doc.hidden = false; fire(docListeners, 'visibilitychange'); },
            unlockForeground() { doc.hidden = false; gateCoverEl.hidden = true; appEl.inert = false; fire(docListeners, 'visibilitychange'); fire(winListeners, 'depart-foreground-ready'); },
        };
    }

    // 1. streamRelayTurn pauses passively while hidden or behind #gateCover without burning reconnect attempts
    {
        const env = makeVisGlobals();
        const sseDone = new TextEncoder().encode('data: {"choices":[{"text":"Recovered after unlock."}]}\n\ndata: [DONE]\n\n');
        let statusCalls = 0;
        const reconnectAttempts = [];
        await withMockGlobals({ document: env.doc, window: env.win, sessionStorage: env.sessionStorage }, async () => {
            env.goBackground();
            const streamP = streamRelayTurn({
                api: {
                    async startTurn() { throw new TypeError('Load failed'); },
                    async statusTurn() {
                        statusCalls++;
                        return { state: 'done', bytes: sseDone.length };
                    },
                    async streamTurn() { return makeSseResponse(sseDone); },
                    async ackTurn() {},
                },
                id: 'bg-stream-1',
                avatar: 'Narrator.png',
                chat: 'Story1',
                params: {},
                delayMs: () => 5,
                onReconnecting: (a) => reconnectAttempts.push(a),
            });

            // Even after waiting well past delayMs while backgrounded and behind Gate lock, 0 retries are burned!
            await new Promise((r) => setTimeout(r, 35));
            assert.equal(statusCalls, 0, 'resumeRelayLoop must not poll statusTurn while hidden');
            assert.equal(reconnectAttempts.length, 0, 'resumeRelayLoop must not burn attempts while hidden');

            env.returnLocked();
            await new Promise((r) => setTimeout(r, 35));
            assert.equal(statusCalls, 0, 'resumeRelayLoop must wait past #gateCover Face ID lock');

            env.unlockForeground();
            const out = await streamP;
            assert.equal(out.text, 'Recovered after unlock.');
            assert.equal(statusCalls, 1, 'Resumes immediately on foreground unlock in 1 attempt');
            assert.deepEqual(reconnectAttempts, [1]);
        });
    }

    // 2. turn-runner.js: build-prompt killed in background recovers cleanly on foreground return (Branch A: no server job -> retry)
    {
        const env = makeVisGlobals();
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'DobbyStory',
            stamp: 'st-1',
            lines: [
                { chat_metadata: { depart: { title: 'Dobby' } } },
                { is_user: false, mes: 'Thistle keeps hacking at the earth.' },
            ],
        });
        let buildCalls = 0;
        let pendingCalls = 0;
        let startCalls = 0;
        const toasts = [];
        const sseReply = new TextEncoder().encode('data: {"choices":[{"text":"Dobby clenches his fists, trembling with fury."}]}\n\ndata: [DONE]\n\n');

        await withMockGlobals({ document: env.doc, window: env.win, sessionStorage: env.sessionStorage }, async () => {
            const runner = createTurnRunner(makeTurnRunnerOptions({
                store,
                toast: (m, k) => toasts.push({ m, k }),
                persistCurrentStory: async () => ({ stamp: 'st-2' }),
                api: {
                    acquireWakeLock() {},
                    releaseWakeLock() {},
                    async buildPrompt() {
                        buildCalls++;
                        if (buildCalls === 1) {
                            env.goBackground();
                            throw new TypeError('Load failed');
                        }
                        return { params: { prompt: 'P' }, promptToken: 'tok-1' };
                    },
                    async pendingTurn() { pendingCalls++; return {}; },
                    async startTurn() { startCalls++; return makeSseResponse(sseReply); },
                    async ackTurn() {},
                    async abortTurn() {},
                },
            }));

            const turnP = runner.submitPlayerTurn({ mode: 'direct', text: 'dobby is angry and hurt' });
            await new Promise((r) => setTimeout(r, 25));
            assert.equal(buildCalls, 1, 'Must pause in foreground wait before retrying buildPrompt');
            assert.equal(store.state.generating.active, true, 'Must stay active instead of rolling back while backgrounded');
            assert.equal(toasts.length, 0, 'Must not flash hidden error toast behind gateCover');

            env.unlockForeground();
            await turnP;
            assert.equal(buildCalls, 2, 'Retries buildPrompt once back in foreground');
            assert.equal(pendingCalls, 1, 'Checks /api/relay/pending before retrying');
            assert.equal(startCalls, 1);
            assert.equal(store.getMessages().at(-1).is_user, false);
            assert.equal(store.getMessages().at(-1).mes, 'Dobby clenches his fists, trembling with fury.');
            assert.equal(env.sessionStorage.map.size, 0, 'Clears pending-turn sessionStorage marker after reply saves');
        });
    }

    // 3. turn-runner.js dedup (Branch B): if /api/relay/start already landed on server, attaches to pending job without duplicate startTurn
    {
        const env = makeVisGlobals();
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'DedupStory',
            stamp: 'st-1',
            lines: [
                { chat_metadata: { depart: { title: 'Dedup' } } },
                { is_user: true, send_date: '2026-12-25T17:12:00.000Z', mes: '[Direction: dobby is angry and hurt]' },
            ],
        });
        let startCalls = 0;
        let streamedJobId = '';
        const sseServerJob = new TextEncoder().encode('data: {"choices":[{"text":"Server job finished cleanly."}]}\n\ndata: [DONE]\n\n');

        await withMockGlobals({ document: env.doc, window: env.win, sessionStorage: env.sessionStorage }, async () => {
            const runner = createTurnRunner(makeTurnRunnerOptions({
                store,
                persistCurrentStory: async () => ({ stamp: 'st-2' }),
                api: {
                    acquireWakeLock() {},
                    releaseWakeLock() {},
                    async buildPrompt() { return { params: { prompt: 'P' } }; },
                    async startTurn() {
                        startCalls++;
                        env.goBackground();
                        throw new TypeError('Load failed');
                    },
                    async statusTurn(jid) {
                        if (jid === 'server-job-99') return { state: 'done', bytes: sseServerJob.length };
                        return { state: 'missing', bytes: 0 };
                    },
                    async pendingTurn() {
                        return { id: 'server-job-99', state: 'done', type: 'normal', bytes: sseServerJob.length };
                    },
                    async streamTurn(jid) {
                        streamedJobId = jid;
                        return makeSseResponse(sseServerJob);
                    },
                    async ackTurn() {},
                    async abortTurn() {},
                },
            }));

            const genP = runner.runGeneration({ type: 'normal' });
            await new Promise((r) => setTimeout(r, 25));
            env.unlockForeground();
            await genP;
            assert.equal(startCalls, 1, 'Must NOT call startTurn a second time when server already has pending job');
            assert.equal(streamedJobId, 'server-job-99', 'Must attach and stream existing server pending job');
            assert.equal(store.getMessages().at(-1).mes, 'Server job finished cleanly.');
        });
    }

    // 4. session-flow.js: full PWA reload recovery via sessionStorage (after book loads) + Try privacy invariant + in-flight race wait
    {
        const sharedSessionStorage = makeMemoryStorage();
        const env = makeVisGlobals(sharedSessionStorage);
        await withMockGlobals({ document: env.doc, window: env.win, sessionStorage: sharedSessionStorage }, async () => {
            // 4a. Try privacy: submitting a player turn inside a Try NEVER writes to sessionStorage
            const tryStore = createStore({ storage: makeMemoryStorage() });
            tryStore.beginSession({
                avatar: 'Narrator.png',
                file: 'Depart Try priv-1',
                tryId: 'priv-1',
                lines: [{ chat_metadata: { depart: { title: 'Try' } } }, { is_user: false, mes: 'Opening.' }],
            });
            const tryRunner = createTurnRunner(makeTurnRunnerOptions({
                store: tryStore,
                persistCurrentStory: async () => ({ stamp: 'mem:1' }),
                api: {
                    acquireWakeLock() {},
                    releaseWakeLock() {},
                    async buildPrompt() { throw Object.assign(new Error('503'), { status: 503 }); },
                },
            }));
            await tryRunner.submitPlayerTurn({ mode: 'do', text: 'open the secret box' });
            assert.equal(sharedSessionStorage.map.size, 0, 'Try pending-turn intent must NEVER touch sessionStorage');

            // 4b. Normal story saved turn -> tab reloaded before /relay/start -> openStory waits for book then auto-resumes!
            const savedDate = '2026-12-25T17:12:00.000Z';
            sharedSessionStorage.setItem('depart_pending_turn_v1:default-user', JSON.stringify({
                avatar: 'Narrator.png',
                file: 'ReloadStory',
                mesIndex: 1,
                sendDate: savedDate,
                at: Date.now(),
            }));
            const events = [];
            let resolveBook;
            const reloadedStore = createStore({ storage: makeMemoryStorage() });
            const sseResumed = new TextEncoder().encode('data: {"choices":[{"text":"Auto-resumed after reload."}]}\n\ndata: [DONE]\n\n');
            const deps = {};
            const reloadedRunner = createTurnRunner(makeTurnRunnerOptions({
                store: reloadedStore,
                persistCurrentStory: async () => ({ stamp: 'st-3' }),
                api: {
                    acquireWakeLock() {},
                    releaseWakeLock() {},
                    async buildPrompt() {
                        events.push(`build:cards=${Object.keys(reloadedStore.state.session.bookData?.entries || {}).length}`);
                        return { params: { prompt: 'P' } };
                    },
                    async startTurn() { return makeSseResponse(sseResumed); },
                    async ackTurn() {},
                    async abortTurn() {},
                },
            }));
            deps.turnRunner = reloadedRunner;
            deps.renderer = { render() {}, scrollToBottom() {}, updateLiveText() {}, finishLiveReveal: async () => {}, stopLiveReveal() {} };
            deps.tools = { render() {} };
            const flow = createSessionFlow({
                ...makeSessionFlowOptions({
                    store: reloadedStore,
                    api: {
                        async loadStory() {
                            return {
                                stamp: 'st-2',
                                lines: [
                                    { chat_metadata: { book: 'Chat Book ReloadStory', depart: { title: 'Reload' } } },
                                    { is_user: false, mes: 'Earlier passage.' },
                                    { is_user: true, send_date: savedDate, mes: '[Direction: dobby is angry and hurt]' },
                                ],
                            };
                        },
                        async loadBook() {
                            await new Promise((r) => { resolveBook = r; });
                            events.push('book-loaded');
                            return { data: { entries: { 0: { uid: 0, comment: 'Dobby' } } }, stamp: 'b1' };
                        },
                        async listTries() { return []; },
                        async pendingTurn() { return {}; },
                    },
                }),
                getDeps: () => deps,
            });
            const openP = flow.openStory('Narrator.png', 'ReloadStory');
            await new Promise((r) => setTimeout(r, 15));
            assert.equal(events.length, 0, 'Reload recovery must wait for bookTask before calling buildPrompt');
            resolveBook();
            await openP;
            await reloadedStore.state.generating.done;
            assert.deepEqual(events, ['book-loaded', 'build:cards=1'], 'Reload recovery runs buildPrompt with loaded Story Cards');
            assert.equal(reloadedStore.getMessages().at(-1).mes, 'Auto-resumed after reload.');
            assert.equal(sharedSessionStorage.map.size, 0, 'Consumes sessionStorage pending-turn marker on reload recovery');

            // 4c. recoverPendingTurn race: if generating.active is true, awaits generating.done and then recovers server job
            let releaseInflight;
            const inflightDone = new Promise((r) => { releaseInflight = r; });
            reloadedStore.state.generating = { active: true, submitting: false, jobId: 'old', done: inflightDone };
            let recoveredJob = false;
            const raceSse = new TextEncoder().encode('data: {"choices":[{"text":"Caught after inflight settled."}]}\n\ndata: [DONE]\n\n');
            const raceFlow = createSessionFlow({
                ...makeSessionFlowOptions({
                    store: reloadedStore,
                    persistCurrentStory: async () => ({ stamp: 'st-4' }),
                    api: {
                        async pendingTurn() {
                            recoveredJob = true;
                            return { id: 'race-job-1', state: 'done', type: 'normal', bytes: raceSse.length };
                        },
                        async statusTurn() { return { state: 'done', bytes: raceSse.length }; },
                        async streamTurn() { return makeSseResponse(raceSse); },
                        async ackTurn() {},
                    },
                }),
                getDeps: () => deps,
            });
            const recP = raceFlow.recoverPendingTurn();
            await new Promise((r) => setTimeout(r, 10));
            assert.equal(recoveredJob, false, 'Must wait for in-flight generating.done before checking pendingTurn');
            reloadedStore.state.generating = { active: false, submitting: false, jobId: '' };
            releaseInflight();
            await recP;
            assert.equal(recoveredJob, true, 'Must check and recover pendingTurn once in-flight generation settles');
            assert.equal(reloadedStore.getMessages().at(-1).mes, 'Caught after inflight settled.');
        });
    }

    // 5. render.js: Tier-2 unanswered trailing player turn banner renders, triggers onGetReply, and hides when generating or answered
    {
        const makeTreeNode = (tag) => {
            const kids = [];
            const listeners = new Map();
            const classes = new Set();
            const attrs = new Map();
            const node = {
                tagName: String(tag).toUpperCase(),
                children: kids,
                dataset: {},
                className: '',
                innerHTML: '',
                textContent: '',
                hidden: false,
                parentNode: null,
                get lastElementChild() { return kids.at(-1) || null; },
                classList: {
                    add: (...c) => c.forEach((x) => classes.add(x)),
                    remove: (...c) => c.forEach((x) => classes.delete(x)),
                    toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                    contains: (c) => classes.has(c),
                },
                setAttribute: (k, v) => attrs.set(k, String(v)),
                getAttribute: (k) => attrs.get(k) ?? null,
                insertBefore(child, ref) {
                    const prev = kids.indexOf(child);
                    if (prev >= 0) kids.splice(prev, 1);
                    const at = ref ? kids.indexOf(ref) : -1;
                    if (at >= 0) kids.splice(at, 0, child);
                    else kids.push(child);
                    child.parentNode = node;
                    return child;
                },
                appendChild(child) { return node.insertBefore(child, null); },
                remove() {
                    if (!node.parentNode) return;
                    const idx = node.parentNode.children.indexOf(node);
                    if (idx >= 0) node.parentNode.children.splice(idx, 1);
                    node.parentNode = null;
                },
                addEventListener: (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
                dispatch(ev, payload = {}) {
                    for (const fn of listeners.get(ev) || []) fn({ target: node, preventDefault() {}, stopPropagation() {}, ...payload });
                },
                querySelector: () => null,
                closest: () => null,
            };
            return node;
        };

        const listEl = makeTreeNode('div');
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'BannerStory',
            lines: [
                { chat_metadata: { depart: { title: 'Banner' } } },
                { is_user: false, mes: 'The lantern flickers.' },
                { is_user: true, mes: '[Direction: dobby is angry and hurt]' },
            ],
        });
        let getReplyCalls = 0;
        await withMockGlobals({
            document: {
                hidden: false,
                createElement: (tag) => makeTreeNode(tag),
                getElementById: () => null,
            },
            window: { addEventListener() {}, removeEventListener() {} },
        }, () => {
            const renderer = createRenderer({
                listEl,
                scrollEl: null,
                emptyEl: { hidden: false, closest: () => null },
                latestBtn: null,
                store,
                onGetReply: () => { getReplyCalls++; },
            });
            renderer.render();
            const articles = listEl.children.filter((c) => c.tagName === 'ARTICLE');
            const banner = listEl.children.find((c) => c.className === 'dep-missing-reply');
            assert.equal(articles.length, 2, 'Missing-reply banner must not change <article> passage count');
            assert.ok(banner, 'Must render .dep-missing-reply when trailing passage is an unanswered user turn');
            assert.equal(banner.getAttribute('role'), 'status');
            assert.match(banner.innerHTML, /data-act="resume-reply"/);

            // Clicking Get reply triggers onGetReply
            listEl.dispatch('click', {
                target: { closest: (sel) => (sel === '[data-act="resume-reply"]' ? { dataset: { act: 'resume-reply' } } : null) },
            });
            assert.equal(getReplyCalls, 1, 'Clicking Get reply must invoke onGetReply');

            // Hides cleanly while generating
            store.state.generating.active = true;
            renderer.render();
            assert.equal(listEl.children.some((c) => c.className === 'dep-missing-reply'), false, 'Must hide banner while generating');

            // Stays hidden once narrator reply arrives
            store.state.generating.active = false;
            store.state.session.lines.push({ is_user: false, mes: 'Dobby glares at Thistle.' });
            renderer.render();
            assert.equal(listEl.children.some((c) => c.className === 'dep-missing-reply'), false, 'Must not show banner once narrator replied');
        });
    }
});

test('responder hygiene: gate-ui and modals blur focused descendants BEFORE setting inert=true', async () => {
    const { createGateUiController } = await import('../web/js/gate-ui.js');
    const { createSiblingInert } = await import('../web/js/modals.js');

    // 1. gate-ui.js blurs activeElement inside #app before marking #app inert on visibilitychange(hidden)
    const order = [];
    const docListeners = new Map();
    const focusedInput = { blur: () => order.push('blur') };
    let appInertVal = false;
    const appEl = {
        get inert() { return appInertVal; },
        set inert(v) { appInertVal = v; if (v) order.push('inert'); },
        contains: (el) => el === focusedInput,
    };
    const gateCoverEl = { hidden: true, querySelector: () => null };
    const doc = {
        hidden: false,
        activeElement: focusedInput,
        addEventListener: (ev, fn) => docListeners.set(ev, fn),
        removeEventListener: (ev) => docListeners.delete(ev),
    };
    await withMockGlobals({
        document: doc,
        window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } },
    }, () => {
        const ctrl = createGateUiController({
            appEl,
            gateCoverEl,
            store: createStore({ storage: makeMemoryStorage() }),
            getApi: () => ({ gateEnabled: true, checkGate: async () => ({ gate: true, locked: false }) }),
            getControllers: () => ({}),
            onResume() {},
        });
        doc.hidden = true;
        docListeners.get('visibilitychange')();
        assert.deepEqual(order, ['blur', 'inert'], 'gate-ui must blur focused #app descendant BEFORE setting appEl.inert=true');
        ctrl.destroy();
    });

    // 2. modals.js createSiblingInert blurs focused descendant of sibling BEFORE setting child.inert=true
    const modalOrder = [];
    const modalFocused = { blur: () => modalOrder.push('blur') };
    let sibInert = false;
    const sibling = {
        id: 'storyScroll',
        get inert() { return sibInert; },
        set inert(v) { sibInert = v; if (v) modalOrder.push('inert'); },
        contains: (el) => el === modalFocused,
    };
    const overlay = { id: 'modalBackdrop', inert: false, parentElement: { children: [sibling] } };
    overlay.parentElement.children.push(overlay);
    await withMockGlobals({ document: { activeElement: modalFocused } }, () => {
        const setInert = createSiblingInert(overlay);
        setInert(true);
        assert.deepEqual(modalOrder, ['blur', 'inert'], 'createSiblingInert must blur focused descendant BEFORE marking sibling inert');
        setInert(false);
        assert.equal(sibInert, false);
    });
});

test('UX & Batch 1+2 regressions: undo rollback, no_engine, portraitRefState, wide modal, Kokoro blend & OpenAI directions, bookshop scenario, zero lore/emojis', async () => {
    const { createPainterController } = await import('../web/js/painter.js');
    const { createUiDialogs } = await import('../web/js/modals.js');
    const { SCENARIOS } = await import('../shared/lib/scenarios.js');
    const { defaultAuditionTextForLanguage, QWEN_LANGUAGES } = await import('../shared/lib/voice-traits.js');
    const { openVoiceStudioModal } = await import('../web/js/voice-studio-modal.js');
    const { createLlmBackend } = await import('../server/relay/llm-backend.mjs');

    // 1. turn-runner rollback pops orphan undo snapshot + no_engine actionable message
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'UndoReg',
            stamp: 'st-1',
            lines: [
                { chat_metadata: { depart: { title: 'UndoReg' } } },
                { is_user: false, mes: 'The kettle whistles on the hob.' },
            ],
        });
        store.state.account = { isAdmin: true };
        const toasts = [];
        const runner = createTurnRunner(makeTurnRunnerOptions({
            store,
            toast: (m, k) => toasts.push({ m, k }),
            persistCurrentStory: async () => ({ stamp: 'st-2' }),
            api: {
                acquireWakeLock() {},
                releaseWakeLock() {},
                async buildPrompt() {
                    const err = new Error('No AI engine is configured yet.');
                    err.code = 'no_engine';
                    throw err;
                },
                async pendingTurn() { return {}; },
                async startTurn() { throw new Error('should not start'); },
                async ackTurn() {},
                async abortTurn() {},
            },
        }));
        await runner.runGeneration({ type: 'normal', fromContinue: true });
        assert.equal(store.state.session.undoStack.length, 0, '0-token failure must pop orphan undo snapshot');
        assert.equal(store.getMessages().length, 1, '0-token failure must roll back placeholder passage');
        assert.ok(toasts.some(t => /Connect an AI|AI engine/i.test(t.m)), 'no_engine must show actionable setup copy');

        store.state.account = { isAdmin: false };
        toasts.length = 0;
        await runner.runGeneration({ type: 'normal', fromContinue: true });
        assert.ok(toasts.some(t => /Ask the host/i.test(t.m)), 'no_engine for member must point to host instead of Setup');
    }

    // 2. painter portraitRefState distinguishes provider vs auto-no-ref vs explicit model
    {
        const makePainter = async ({ provider = 'mflux', autoSupportsRefs = false, standard = [], paintStandardModel = 'auto' }) => {
            const store = createStore({ storage: makeMemoryStorage() });
            store.updateSetting('paintStandardModel', paintStandardModel);
            const p = createPainterController({
                store,
                api: {
                    listImageModels: async () => ({ standard, nsfw: [] }),
                    paintPing: async () => ({ available: true, provider, autoSupportsRefs, autoMaxRefs: autoSupportsRefs ? 4 : 0 }),
                },
                toast: () => {},
                persistStory: async () => ({}),
                onRender: () => {},
                pollMs: 0,
            });
            await p.refreshImageModels();
            return p;
        };
        const stProvider = await makePainter({ provider: 'http', autoSupportsRefs: false, standard: [{ id: 'sdxl', supportsRefs: false }] });
        assert.equal(stProvider.portraitRefState().offReason, 'provider');

        const stAuto = await makePainter({ provider: 'mflux', autoSupportsRefs: false, standard: [{ id: 'z-image-turbo', supportsRefs: false }], paintStandardModel: 'auto' });
        assert.equal(stAuto.portraitRefState().offReason, 'auto-no-ref');

        const stModel = await makePainter({ provider: 'mflux', autoSupportsRefs: true, standard: [{ id: 'z-image-turbo', supportsRefs: false }, { id: 'flux2-klein-4b', supportsRefs: true }], paintStandardModel: 'z-image-turbo' });
        assert.equal(stModel.portraitRefState().offReason, 'model');
    }

    // 3. modals wide option toggles .is-wide and closeModal always clears it
    {
        const makeEl = () => {
            const cls = new Set();
            return {
                hidden: true, innerHTML: '', textContent: '', children: [],
                classList: {
                    add: (...a) => a.forEach(c => cls.add(c)),
                    remove: (...a) => a.forEach(c => cls.delete(c)),
                    toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)),
                    contains: (c) => cls.has(c),
                },
                addEventListener() {}, removeEventListener() {}, append() {}, focus() {},
                querySelector: () => null, querySelectorAll: () => [],
            };
        };
        const dialogEl = makeEl();
        await withMockGlobals({
            document: {
                createElement: () => makeEl(),
                body: { classList: makeEl().classList },
                documentElement: { style: { setProperty() {}, removeProperty() {} } },
                activeElement: null,
                contains: () => false,
            },
        }, () => {
            const ui = createUiDialogs({
                toastStackEl: makeEl(),
                modalBackdropEl: makeEl(),
                modalTitleEl: makeEl(),
                modalBodyEl: makeEl(),
                modalFooterEl: makeEl(),
                closeBtn: makeEl(),
                dialogEl,
            });
            ui.openModal({ title: 'Rules', wide: true, onMount() {} });
            assert.equal(dialogEl.classList.contains('is-wide'), true, 'wide:true must add .is-wide');
            ui.closeModal({ force: true });
            assert.equal(dialogEl.classList.contains('is-wide'), false, 'closeModal must clear .is-wide');
            ui.openModal({ title: 'Standard', onMount() {} });
            assert.equal(dialogEl.classList.contains('is-wide'), false, 'default modal must stay standard width');
            ui.closeModal({ force: true });
        });
    }

    // 4. Scenarios order & Bookshop + neutral audition prose
    assert.equal(SCENARIOS[0].id, 'fantasy', 'SCENARIOS[0] must remain The Drowned Road for test stability');
    assert.equal(SCENARIOS[1].id, 'bookshop', 'SCENARIOS[1] must be Second Chances Bookshop');
    assert.equal(SCENARIOS.length, 7);
    const defaultAudition = defaultAuditionTextForLanguage('english');
    assert.doesNotMatch(defaultAudition, /hear that|again\?/i);
    assert.equal(QWEN_LANGUAGES[0].auditionText, defaultAudition);

    // 5. Voice Studio modal: Kokoro blend weight round-trip + hiding Directions only on Kokoro (not gpt-4o-mini-tts)
    {
        const renderModalHtml = (engine, existingRecipe = null) => {
            let htmlOut = '';
            const body = {
                get innerHTML() { return htmlOut; },
                set innerHTML(v) { htmlOut = String(v); },
                querySelector: () => null,
                querySelectorAll: () => [],
            };
            let closeFn = null;
            openVoiceStudioModal({
                openModal: ({ onMount, onClose }) => {
                    closeFn = onClose;
                    const ctl = { setButtons() {}, close: () => onClose?.() };
                    onMount(body, ctl);
                    return ctl;
                },
                audio: { stop() {}, isPlaying: () => false, start: () => new AbortController().signal, isCurrentSignal: () => false, play: async () => {} },
                request: async () => ({}),
                toast: () => {},
                owner: { generation: 1 },
                target: { kind: 'narrator', scope: 'story' },
                engine,
                existingRecipe,
            });
            closeFn?.();
            return htmlOut;
        };

        const kokoroHtml = renderModalHtml(
            { kind: 'openai-tts', model: 'kokoro', voices: ['af_nicole', 'af_bella'], supportsBlend: true, defaultVoice: 'af_heart' },
            { ttsVoice: 'af_nicole(0.40)+af_bella(0.60)', speed: 1.0 },
        );
        assert.match(kokoroHtml, /40% \/ 60%/, 'Kokoro blend weight must round-trip saved 0.40/0.60 ratio');
        assert.doesNotMatch(kokoroHtml, /id="vsDirections"/, 'Kokoro must hide unsupported Directions textarea');
        assert.match(kokoroHtml, /3 speeds to compare/, 'OpenAI-TTS 3-take mode must label speed comparison honestly');

        const oaiTtsHtml = renderModalHtml(
            { kind: 'openai-tts', model: 'gpt-4o-mini-tts', voices: ['alloy', 'nova'], supportsBlend: false, defaultVoice: 'alloy' },
            { ttsVoice: 'alloy', directions: 'Warm fireside storyteller' },
        );
        assert.match(oaiTtsHtml, /id="vsDirections"/, 'Non-Kokoro OpenAI-TTS must keep Directions textarea');
        assert.match(oaiTtsHtml, /Sent as instructions; models that don't support them ignore it/, 'Non-Kokoro OpenAI-TTS must show delivery instructions hint');
    }

    // 6. llm-backend negative caching of /props on OpenAI-compat servers
    {
        const http = await import('node:http');
        let propsHits = 0;
        const srv = http.createServer((req, res) => {
            if (req.url === '/props') {
                propsHits++;
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end('{}');
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'mock-oai' }] }));
        });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const llm = createLlmBackend({ host: '127.0.0.1', port: srv.address().port, backend: 'openai-compat', configuredModel: 'mock-oai' });
        try {
            const r1 = await llm.modelProps();
            const r2 = await llm.modelProps();
            assert.equal(r1, null);
            assert.equal(r2, null);
            assert.equal(propsHits, 1, 'OpenAI-compat /props failure must negative-cache so second call does not hit upstream');
        } finally {
            llm.destroy?.();
            srv.close();
        }
    }

    // 7. Zero franchise lore, zero empty guide lightbox img[src=""], #menuAppearance present, zero emojis in updated UI
    {
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const rulesSrc = fs.readFileSync(path.join(root, 'shared/lib/world-rules.js'), 'utf8')
            + fs.readFileSync(path.join(root, 'web/js/world-rules-subeditors.js'), 'utf8');
        assert.doesNotMatch(rulesSrc, /Middle-earth|Aragorn|Gandalf/i, 'World rules must contain zero franchise lore');

        const guideHtml = fs.readFileSync(path.join(root, 'web/guide.html'), 'utf8');
        assert.doesNotMatch(guideHtml, /<img[^>]+id="guideLbImg"[^>]+src=""/, 'guideLbImg must not use empty src=""');

        const indexHtml = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
        assert.match(indexHtml, /id="menuAppearance"/, 'More menu must include Text & theme shortcut');

        const emojiRe = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF\u25B6\u25A0]/u;
        for (const rel of [
            'web/index.html',
            'web/js/render.js',
            'web/js/voice-studio-ui.js',
            'web/js/voice-studio-modal.js',
            'web/js/world-rules-ui.js',
            'web/js/world-rules-subeditors.js',
            'web/js/tools-cards.js',
            'web/js/tools-memory.js',
            'web/js/setup-ui.js',
            'web/js/turn-runner.js',
        ]) {
            const content = fs.readFileSync(path.join(root, rel), 'utf8');
            assert.equal(emojiRe.test(content), false, `${rel} must contain zero emojis or Unicode play/stop symbols`);
        }
    }
});

test('Security & bug audit regressions: URL secret redaction, transient /props non-poisoning, extend rollback, Kokoro blend ratios, library uniqueness, toast coalescing & backdrop', async () => {
    const os = await import('node:os');
    const { resolveConfig } = await import('../server/config.mjs');
    const { createLlmBackend } = await import('../server/relay/llm-backend.mjs');
    const { finalizeTurnOnError, createTurnSlot } = await import('../web/js/turn-runner.js');
    const { saveLibraryEntry, renameLibraryEntry } = await import('../server/relay/voice/library.mjs');
    const { newRecipe } = await import('../server/relay/voice/design.mjs');
    const { openVoiceStudioModal } = await import('../web/js/voice-studio-modal.js');
    const { createUiDialogs } = await import('../web/js/modals.js');
    const { createPainterController } = await import('../web/js/painter.js');

    // 1. server/config.mjs: redact query secrets, fragments, and @-in-password credentials from configWarnings
    {
        const cfg = resolveConfig({
            configPath: path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`),
            env: {},
            overrides: {
                api: { enabled: true, baseUrl: 'https://user:p@ss@api.example.com/v1?key=SECRET_API_KEY#tok=FRAG_SECRET' },
                update: { repoUrl: 'https://ghp_TOPSECRET_TOKEN@github.com/org/repo?x=1' },
            },
        });
        const joined = (cfg.configWarnings || []).join('\n');
        assert.doesNotMatch(joined, /SECRET_API_KEY|FRAG_SECRET|p@ss|ghp_TOPSECRET_TOKEN/, 'Startup configWarnings must never leak URL credentials, query secrets, or fragments');
        assert.match(joined, /\[redacted\]/, 'Redacted placeholder must appear in sanitized URL warning');
    }

    // 2. llm-backend.mjs: transient 503 on /props must NOT poison negative cache; 404 with reachable /v1/models caches cleanly
    {
        const http = await import('node:http');
        let propsCalls = 0;
        const srv = http.createServer((req, res) => {
            if (req.url === '/props') {
                propsCalls++;
                if (propsCalls === 1) {
                    res.writeHead(503, { 'content-type': 'application/json' });
                    res.end('{}');
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 16384 } }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'llama-test' }] }));
        });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const llm = createLlmBackend({ host: '127.0.0.1', port: srv.address().port, backend: 'openai-compat', configuredModel: 'llama-test' });
        try {
            const first = await llm.modelProps();
            assert.equal(first, null, '503 returns null');
            const second = await llm.modelProps();
            assert.equal(second?.total_slots, 2, 'Transient 503 must NOT permanently poison propsCache');
            assert.equal(propsCalls, 2);
        } finally {
            llm.destroy?.();
            srv.close();
        }
    }

    // 3. turn-runner.js: failed extend with 0 new tokens restores existingPrefix (no trailing \n\n) and pops pushedUndo
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'ExtendReg',
            stamp: 'st-1',
            lines: [
                { chat_metadata: {} },
                { is_user: false, mes: '  Rain tapped the glass.' },
            ],
        });
        const session = store.state.session;
        const slot = createTurnSlot(store, { isExtend: true, isSwipe: false, pushUndo: true });
        assert.equal(session.undoStack.length, 1);
        slot.msg.mes = `${slot.existingPrefix}\n\n`;
        await finalizeTurnOnError(session, slot, {});
        assert.equal(session.undoStack.length, 0, '0-token failed extend must pop pushedUndo');
        assert.equal(slot.msg.mes, '  Rain tapped the glass.', '0-token failed extend must restore exact existingPrefix without trailing blank lines');
    }

    // 4. server/relay/voice/library.mjs: server-side duplicate-name auto-suffix on save + 409 on rename collision
    {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-lib-dup-'));
        try {
            const sampleRecipe = newRecipe({ accent: 'neutral', age: 'adult', register: 'androgynous', pitch: 'mid', texture: 'clear', pace: 'conversational', tone: 'warm' });
            const a = saveLibraryEntry(tmpRoot, { name: 'Warm Narrator', recipe: sampleRecipe });
            const b = saveLibraryEntry(tmpRoot, { name: 'warm   narrator', recipe: sampleRecipe });
            assert.equal(a.name, 'Warm Narrator');
            assert.equal(b.name, 'warm narrator (2)', 'Whitespace-normalized case-insensitive duplicate save must auto-suffix');
            assert.throws(
                () => renameLibraryEntry(tmpRoot, b.id, '  WARM   NARRATOR  '),
                (err) => err?.status === 409,
                'Whitespace-normalized case-insensitive duplicate rename must throw 409',
            );
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }

    // 5. voice-studio-modal.js: non-normalized Kokoro blend ratios, whitespace around +, and <label for="vsTtsVoice">
    {
        const renderKokoro = (ttsVoice) => {
            let htmlOut = '';
            const body = { get innerHTML() { return htmlOut; }, set innerHTML(v) { htmlOut = String(v); }, querySelector: () => null, querySelectorAll: () => [] };
            let closeFn = null;
            openVoiceStudioModal({
                openModal: ({ onMount, onClose }) => {
                    closeFn = onClose;
                    const ctl = { setButtons() {}, close: () => onClose?.() };
                    onMount(body, ctl);
                    return ctl;
                },
                audio: { stop() {}, isPlaying: () => false, start: () => new AbortController().signal, isCurrentSignal: () => false, play: async () => {} },
                request: async () => ({}),
                toast: () => {},
                owner: { generation: 1 },
                target: { kind: 'narrator', scope: 'story' },
                engine: { kind: 'openai-tts', model: 'kokoro', voices: ['af_nicole', 'af_bella'], supportsBlend: true, defaultVoice: 'af_heart' },
                existingRecipe: { ttsVoice, speed: 1.0 },
            });
            closeFn?.();
            return htmlOut;
        };
        const ratioHtml = renderKokoro('af_nicole(2)+af_bella(1)');
        assert.match(ratioHtml, /65% \/ 35%/, 'Non-normalized 2:1 ratio must parse to ~65%/35% instead of inverting to 10%/90%');
        assert.match(ratioHtml, /<label for="vsTtsVoice">/, 'When <=12 voices, Server voice label must target #vsTtsVoice');

        const spacedHtml = renderKokoro('af_nicole(0.40) + af_bella(0.60)');
        assert.match(spacedHtml, /40% \/ 60%/, 'Spaces around + in Kokoro blend must parse cleanly');
    }

    // 6. modals.js: coalesced toast moves to end (:last-child) so mobile <=560px CSS does not hide it
    {
        const kids = [];
        const stack = {
            appendChild(el) {
                const i = kids.indexOf(el);
                if (i >= 0) kids.splice(i, 1);
                kids.push(el);
            },
            getBoundingClientRect: () => ({ height: 40 }),
        };
        const makeEl = () => ({
            hidden: true, innerHTML: '', textContent: '', isConnected: true, className: '',
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            addEventListener() {}, removeEventListener() {}, append() {}, focus() {}, remove() {},
            querySelector: () => null, querySelectorAll: () => [],
        });
        await withMockGlobals({
            document: {
                createElement: () => makeEl(),
                body: { classList: makeEl().classList },
                documentElement: { style: { setProperty() {}, removeProperty() {} } },
                activeElement: null,
                contains: () => false,
            },
        }, () => {
            const ui = createUiDialogs({
                toastStackEl: stack, modalBackdropEl: makeEl(), modalTitleEl: makeEl(),
                modalBodyEl: makeEl(), modalFooterEl: makeEl(), closeBtn: makeEl(), dialogEl: makeEl(),
            });
            ui.toast('First', 'info', 5000);
            ui.toast('Second', 'info', 5000);
            ui.toast('First', 'info', 5000);
            assert.equal(kids.at(-1)?.textContent, 'First', 'Re-triggered coalesced toast must move to :last-child');
        });
    }

    // 7. painter.js: mflux without any ref-capable models reports auto-no-ref even on explicit non-ref model; unknown provider without ref models reports provider
    {
        const mk = async ({ provider, autoSupportsRefs, standard, paintStandardModel }) => {
            const store = createStore({ storage: makeMemoryStorage() });
            store.updateSetting('paintStandardModel', paintStandardModel);
            const p = createPainterController({
                store,
                api: {
                    listImageModels: async () => ({ standard, nsfw: [] }),
                    paintPing: async () => (provider === null ? null : { available: true, provider, autoSupportsRefs }),
                },
                toast: () => {}, persistStory: async () => ({}), onRender: () => {}, pollMs: 0,
            });
            await p.refreshImageModels();
            return p.portraitRefState();
        };
        assert.equal((await mk({ provider: 'mflux', autoSupportsRefs: false, standard: [{ id: 'z-image-turbo', supportsRefs: false }], paintStandardModel: 'z-image-turbo' })).offReason, 'auto-no-ref');
        assert.equal((await mk({ provider: null, autoSupportsRefs: false, standard: [{ id: 'sdxl', supportsRefs: false }], paintStandardModel: 'auto' })).offReason, 'provider');
    }

    // 8. HTML/CSS structural guards: #libraryBackdrop, .dep-sheet background-image, button.dep-chip coarse target
    {
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const indexHtml = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(root, 'web/style.css'), 'utf8');
        assert.match(indexHtml, /id="libraryBackdrop"[^>]+class="dep-sheet-backdrop"/);
        assert.match(cssSrc, /\.dep-sheet\s*\{[^}]*background-color:\s*var\(--dep-bg\);\s*background-image:\s*var\(--dep-sheet-bg\);/);
        assert.match(cssSrc, /\.dep-lib-actions\s+button\.dep-chip/);
        assert.doesNotMatch(cssSrc, /0 0 0 100vmax var\(--dep-scrim\)/, 'Must use real clickable #libraryBackdrop instead of non-interactive 100vmax box-shadow scrim');
    }
});

test('Boot performance & Gate resilience: gzip compression on JS/JSON, Gate 96 in-flight burst without 429, fallback delay & #bootLoading', async () => {
    const http = await import('node:http');
    const os = await import('node:os');
    const zlib = await import('node:zlib');
    const { createDepartServer } = await import('../server/app.mjs');
    const { createStreamTracker } = await import('../server/gate/streams.mjs');

    // 1. Gate stream tracker allows 25+ parallel ES module GETs without 429, while still capping long SSE streams at 6
    {
        const tracker = createStreamTracker({ store: { sessions: [], findAccountById: () => null } });
        try {
            const entries = [];
            for (let i = 0; i < 30; i++) {
                assert.equal(tracker.canAccept('sessA', false).ok, true, `static module burst #${i + 1} must not 429`);
                const e = { hash: 'sessA', accountId: 'a1', isLongStream: false, destroy() {} };
                tracker.track(e);
                entries.push(e);
            }
            for (const e of entries) tracker.untrack(e);

            const streams = [];
            for (let i = 0; i < 6; i++) {
                assert.equal(tracker.canAccept('sessA', true).ok, true);
                const e = { hash: 'sessA', accountId: 'a1', isLongStream: true, destroy() {} };
                tracker.track(e);
                streams.push(e);
            }
            assert.equal(tracker.canAccept('sessA', true).ok, false, '7th concurrent long stream must still be capped');
            for (const e of streams) tracker.untrack(e);
        } finally {
            tracker.close();
        }
    }

    // 2. server/app.mjs gzip-compresses JS & large story JSON when Accept-Encoding: gzip is sent, and skips identity/small responses
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depart-gz-'));
        const chatDir = path.join(tmp, 'default-user', 'chats', 'Narrator');
        fs.mkdirSync(chatDir, { recursive: true });
        const lines = [JSON.stringify({ chat_metadata: { depart: { title: 'Gzip Story' } } })];
        for (let i = 0; i < 120; i++) {
            lines.push(JSON.stringify({ is_user: false, mes: `Passage ${i}. The lanterns glowed along the wet stone pier while rain drummed steadily.` }));
        }
        fs.writeFileSync(path.join(chatDir, 'Big.jsonl'), lines.join('\n') + '\n');
        const srv = await createDepartServer({ port: 0, host: '127.0.0.1', dataRoot: tmp, disableRelay: true, disableTidy: true, log: () => {} });
        const port = await srv.listen();
        const rawReq = (method, urlPath, headers = {}, body = null) => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
            });
            req.on('error', reject);
            if (body) req.write(body);
            req.end();
        });
        try {
            const jsGz = await rawReq('GET', '/js/app.js', { 'Accept-Encoding': 'gzip' });
            assert.equal(jsGz.status, 200);
            assert.equal(jsGz.headers['content-encoding'], 'gzip');
            assert.match(String(jsGz.headers.vary || ''), /Accept-Encoding/i);
            const jsDecoded = zlib.gunzipSync(jsGz.buf).toString('utf8');
            assert.ok(jsDecoded.includes('dep-booted') && jsGz.buf.length < jsDecoded.length * 0.5, 'app.js must compress >2x cleanly');

            const chatPayload = JSON.stringify({ avatar_url: 'Narrator.png', file_name: 'Big' });
            const chatGz = await rawReq('POST', '/api/chats/get', { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip' }, chatPayload);
            assert.equal(chatGz.status, 200);
            assert.equal(chatGz.headers['content-encoding'], 'gzip');
            const parsed = JSON.parse(zlib.gunzipSync(chatGz.buf).toString('utf8'));
            assert.equal(parsed.length, 121);
            assert.ok(chatGz.buf.length < 3000, 'Repetitive story JSON must compress dramatically');

            const pingSmall = await rawReq('GET', '/api/ping', { 'Accept-Encoding': 'gzip' });
            assert.equal(pingSmall.status, 200);
            assert.equal(pingSmall.headers['content-encoding'], undefined, 'Small <1024B JSON must skip gzip overhead');

            const jsRaw = await rawReq('GET', '/js/app.js', { 'Accept-Encoding': 'identity' });
            assert.equal(jsRaw.status, 200);
            assert.equal(jsRaw.headers['content-encoding'], undefined);
        } finally {
            await srv.close();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // 3. Inline fallback hides until 6s + #bootLoading present
    {
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const indexHtml = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
        const cssSrc = fs.readFileSync(path.join(root, 'web/style.css'), 'utf8');
        assert.match(indexHtml, /\.dep-reload-fallback\{[^}]*opacity:0;[^}]*animation:dep-fallback-show\s+\.15s\s+6s\s+both/);
        assert.match(indexHtml, /id="bootLoading"[^>]+class="dep-boot-loading"/);
        assert.match(cssSrc, /\.dep-app\[data-ready="1"\]\s+\.dep-boot-loading/);
    }
});

test('W0-E Shared client helpers: library.js base64 chunks, extras.js copyText/clipboard paths, and guide.js copy/gate/lightbox', async () => {
    const { createLibrary } = await import('../web/js/library.js');
    const { RECONNECT_URL } = await import('../shared/lib/account-session.js');

    // 1. library.js:16-23 base64 conversion path (0B, 0x00..0xFF high bytes, >32 KiB multi-chunk)
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'Base64Story',
            lines: [{ chat_metadata: { depart: { title: 'Base64' } } }],
        });
        const uploaded = [];
        const toasts = [];
        let fileInputFile = null;
        const nodesById = new Map();
        const getOrMake = (id, tag = 'div') => {
            if (!nodesById.has(id)) {
                const el = makeMockEl(tag);
                el.id = id;
                el.isConnected = true;
                if (id === 'impCharFile') {
                    Object.defineProperty(el, 'files', { get: () => (fileInputFile ? [fileInputFile] : []) });
                }
                if (id === 'impStoryChar') el.options = [];
                nodesById.set(id, el);
            }
            return nodesById.get(id);
        };
        const bodyEl = makeMockEl('div');
        bodyEl.querySelector = (sel) => {
            if (sel === '#impStoryFile') return getOrMake('impStoryFile', 'input');
            if (sel === '#impCharFile') return getOrMake('impCharFile', 'input');
            if (sel === '#impBookFile') return getOrMake('impBookFile', 'input');
            if (sel === '#impStoryChar') return getOrMake('impStoryChar', 'select');
            if (sel === '#btnImpBack') return getOrMake('btnImpBack', 'button');
            if (sel === '#btnDoImpStory') return getOrMake('btnDoImpStory', 'button');
            if (sel === '#btnDoImpBook') return getOrMake('btnDoImpBook', 'button');
            if (sel === '#btnDoImpChar') return getOrMake('btnDoImpChar', 'button');
            if (sel === '#libSearchInput') return getOrMake('libSearchInput', 'input');
            if (sel === '#libResults') return getOrMake('libResults', 'div');
            return null;
        };
        const sheetEl = makeMockEl('section');
        sheetEl.hidden = true;
        const titleEl = makeMockEl('h2');
        const lib = createLibrary({
            sheetEl,
            titleEl,
            bodyEl,
            store,
            api: {
                async listStories() { return { characters: [{ avatar: 'Narrator.png', name: 'Narrator' }], stories: [], tries: [] }; },
                async importCharacter(payload) {
                    uploaded.push(payload);
                    return { name: payload.file_name };
                },
            },
            toast: (m, k) => toasts.push({ m, k }),
        });

        const zeroBytes = new Uint8Array(0);
        const allBytes = new Uint8Array(256);
        for (let i = 0; i < 256; i++) allBytes[i] = i;
        const multiChunk = new Uint8Array(36000);
        for (let i = 0; i < multiChunk.length; i++) multiChunk[i] = (i * 31 + 17) & 0xff;

        const cases = [
            { name: 'empty.png', bytes: zeroBytes, label: '0B payload' },
            { name: 'highbytes.png', bytes: allBytes, label: '0x00..0xFF payload' },
            { name: 'large.png', bytes: multiChunk, label: '>32 KiB multi-chunk payload' },
        ];

        await withMockGlobals({ document: { activeElement: null } }, async () => {
            for (const c of cases) {
                nodesById.delete('btnDoImpChar');
                await lib.open('import');
                fileInputFile = {
                    name: c.name,
                    arrayBuffer: async () => c.bytes.buffer.slice(c.bytes.byteOffset, c.bytes.byteOffset + c.bytes.byteLength),
                };
                getOrMake('btnDoImpChar', 'button').click();
                await new Promise((r) => setTimeout(r, 10));
            }
        });

        assert.equal(uploaded.length, 3, 'All three character card binary uploads must complete');
        for (let i = 0; i < cases.length; i++) {
            const expected = Buffer.from(cases[i].bytes).toString('base64');
            assert.equal(uploaded[i].pngBase64, expected, `Base64 mismatch for ${cases[i].label}`);
        }
        assert.equal(toasts.filter((t) => t.k === 'ok').length, 3);
    }

    // 2. extras.js: clipboard copyText path (Clipboard API success, execCommand fallback, isAppLocked abort)
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'ShareStory',
            lines: [
                { chat_metadata: { depart: { title: 'Harbor Tale' } } },
                { is_user: false, mes: 'The fog rolls across the pier.' },
            ],
        });
        const gateCoverEl = { hidden: true };
        const appEl = { inert: false };
        let shareSelected = 0;
        const shareTa = { select: () => { shareSelected++; } };
        const execCalls = [];
        const createdTextareas = [];
        const doc = {
            hidden: false,
            body: {
                appendChild(el) { createdTextareas.push(el); },
                classList: { contains: () => false },
            },
            documentElement: { style: { getPropertyValue: () => '' } },
            getElementById: (id) => {
                if (id === 'gateCover') return gateCoverEl;
                if (id === 'app') return appEl;
                if (id === 'sharePreview') return shareTa;
                return null;
            },
            createElement: (tag) => ({
                tagName: String(tag).toUpperCase(),
                value: '',
                style: {},
                setAttribute() {},
                select() {},
                remove() {},
            }),
            execCommand: (cmd) => {
                execCalls.push(cmd);
                return true;
            },
        };
        let clipMode = 'ok';
        const clipWrites = [];
        const toasts = [];
        let lastModal = null;

        await withMockGlobals({
            document: doc,
            window: {
                innerWidth: 1024,
                innerHeight: 768,
                visualViewport: null,
                matchMedia: () => ({ matches: false }),
            },
            navigator: {
                clipboard: {
                    async writeText(text) {
                        clipWrites.push(text);
                        if (clipMode === 'reject') throw new Error('clipboard denied');
                        if (clipMode === 'lock-on-ok') {
                            gateCoverEl.hidden = false;
                            return;
                        }
                        if (clipMode === 'lock-on-reject') {
                            gateCoverEl.hidden = false;
                            throw new Error('clipboard denied');
                        }
                    },
                },
            },
        }, async () => {
            const extras = createExtrasController({
                store,
                api: {
                    relayHealth: async () => ({ ok: true, version: '0.1.11', backend: 'koboldcpp' }),
                    paintPing: async () => ({ available: false, problems: [] }),
                    checkGate: async () => ({ locked: false, passkeys: 0 }),
                },
                toast: (m, k) => toasts.push({ m, k }),
                openModal: (cfg) => { lastModal = cfg; },
                closeModal: () => {},
            });

            // 2a. isAppLocked() prevents openShareModal from opening at all
            gateCoverEl.hidden = false;
            extras.openShareModal();
            assert.equal(lastModal, null, 'openShareModal must abort when isAppLocked() is true');
            gateCoverEl.hidden = true;

            // 2b. Open Share modal and locate Copy text button
            extras.openShareModal();
            assert.ok(lastModal, 'openShareModal must open modal when unlocked');
            const copyBtn = lastModal.buttons.find((b) => b.label === 'Copy text');
            assert.ok(copyBtn, 'Share modal must provide Copy text button');

            // 2c. Clipboard API success
            clipMode = 'ok';
            await copyBtn.onClick();
            assert.equal(clipWrites.length, 1);
            assert.match(clipWrites[0], /The fog rolls across the pier\./);
            assert.equal(toasts.at(-1)?.k, 'ok', 'Clipboard API success must show ok toast');

            // 2d. Clipboard API failure -> execCommand('copy') fallback
            clipMode = 'reject';
            toasts.length = 0;
            execCalls.length = 0;
            await copyBtn.onClick();
            assert.deepEqual(execCalls, ['copy'], 'Fallback must invoke document.execCommand("copy")');
            assert.ok(shareSelected > 0 || createdTextareas.length > 0, 'Fallback must select a textarea');
            assert.equal(toasts.at(-1)?.k, 'ok', 'execCommand fallback must show ok toast');

            // 2e. isAppLocked() during await aborts fallback & suppresses toast
            clipMode = 'lock-on-reject';
            toasts.length = 0;
            execCalls.length = 0;
            await copyBtn.onClick();
            assert.equal(execCalls.length, 0, 'Locked state must abort execCommand fallback');
            assert.equal(toasts.length, 0, 'Locked state must suppress copy toast on reject');
            gateCoverEl.hidden = true;

            clipMode = 'lock-on-ok';
            toasts.length = 0;
            await copyBtn.onClick();
            assert.equal(toasts.length, 0, 'Locked state must suppress copy toast on resolve');
            gateCoverEl.hidden = true;

            // 2f. Debug modal Copy report button exercises second clipboard site
            lastModal = null;
            toasts.length = 0;
            clipMode = 'ok';
            await extras.openDebugModal();
            assert.ok(lastModal && lastModal.title.includes('Diagnostics'));
            const copyReportBtn = lastModal.buttons.find((b) => b.label === 'Copy report');
            await copyReportBtn.onClick();
            assert.equal(toasts.at(-1)?.k, 'ok');
            extras.destroy();
        });
    }

    // 3. guide.js: headless unit tests for wrapCodeCopy/initCopyButtons, syncGateAndVersion, and initLightbox
    {
        const makeGuideNode = (tag, { id = '', className = '', attrs = {}, dataset = {}, textContent = '' } = {}) => {
            const kids = [];
            const listeners = new Map();
            const attrMap = new Map(Object.entries(attrs));
            const classes = new Set(className ? className.split(/\s+/).filter(Boolean) : []);
            const node = {
                nodeType: 1,
                tagName: String(tag).toUpperCase(),
                id,
                children: kids,
                dataset: { ...dataset },
                hidden: false,
                inert: false,
                open: false,
                value: '',
                src: '',
                currentSrc: '',
                alt: '',
                type: '',
                isConnected: true,
                parentNode: null,
                get parentElement() { return node.parentNode; },
                style: {
                    overflow: '',
                    position: '',
                    opacity: '',
                    backgroundColor: '',
                    vars: new Map(),
                    setProperty(k, v) { this.vars.set(k, v); },
                    getPropertyValue(k) { return this.vars.get(k) || ''; },
                },
                get className() { return [...classes].join(' '); },
                set className(v) {
                    classes.clear();
                    for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c);
                },
                classList: {
                    add: (...cs) => cs.forEach((c) => classes.add(c)),
                    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
                    toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                    contains: (c) => classes.has(c),
                },
                _text: textContent,
                get textContent() {
                    if (kids.length === 0) return node._text;
                    return node._text + kids.map((k) => k.textContent || '').join('');
                },
                set textContent(v) {
                    kids.length = 0;
                    node._text = String(v ?? '');
                },
                get previousElementSibling() {
                    if (!node.parentNode) return null;
                    const idx = node.parentNode.children.indexOf(node);
                    return idx > 0 ? node.parentNode.children[idx - 1] : null;
                },
                setAttribute(k, v) { attrMap.set(k, String(v)); },
                getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
                insertBefore(child, ref) {
                    if (child.parentNode) child.remove();
                    const at = ref ? kids.indexOf(ref) : -1;
                    if (at >= 0) kids.splice(at, 0, child);
                    else kids.push(child);
                    child.parentNode = node;
                    return child;
                },
                appendChild(child) { return node.insertBefore(child, null); },
                remove() {
                    if (!node.parentNode) return;
                    const i = node.parentNode.children.indexOf(node);
                    if (i >= 0) node.parentNode.children.splice(i, 1);
                    node.parentNode = null;
                },
                replaceChild(next, prev) {
                    const i = kids.indexOf(prev);
                    if (i >= 0) {
                        kids.splice(i, 1, next);
                        prev.parentNode = null;
                        next.parentNode = node;
                    }
                    return prev;
                },
                normalize() {},
                getBoundingClientRect: () => ({ top: 0, bottom: 48, height: 48 }),
                scrollIntoView() {},
                focus() { activeEl = node; focusLog.push(node.id || node.className || node.tagName); },
                blur() { if (activeEl === node) activeEl = null; },
                select() { selectedNodes.push(node); },
                addEventListener(ev, fn) { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
                removeEventListener(ev, fn) {
                    const list = listeners.get(ev);
                    if (!list) return;
                    const i = list.indexOf(fn);
                    if (i >= 0) list.splice(i, 1);
                },
                dispatch(ev, payload = {}) {
                    const event = { target: node, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...payload };
                    for (const fn of [...(listeners.get(ev) || [])]) fn(event);
                    return event;
                },
                matches(sel) {
                    const s = sel.trim();
                    if (s === 'pre' || s === 'h2' || s === 'img' || s === 'figcaption' || s === 'figure' || s === 'button') return node.tagName === s.toUpperCase();
                    if (s === 'mark.dep-guide-hl') return node.tagName === 'MARK' && classes.has('dep-guide-hl');
                    if (s === 'tbody tr') return node.tagName === 'TR';
                    if (s === '[data-guide-cat]') return Object.hasOwn(node.dataset, 'guideCat');
                    if (s === 'meta[name="theme-color"]') return node.tagName === 'META' && attrMap.get('name') === 'theme-color';
                    if (s.startsWith('.')) return classes.has(s.slice(1));
                    if (s.startsWith('#')) return node.id === s.slice(1);
                    return false;
                },
                closest(sel) {
                    let cur = node;
                    while (cur) {
                        if (cur.matches?.(sel)) return cur;
                        cur = cur.parentNode;
                    }
                    return null;
                },
                querySelectorAll(selector) {
                    const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
                    const out = [];
                    const walk = (n) => {
                        for (const c of n.children || []) {
                            if (parts.some((p) => c.matches?.(p))) out.push(c);
                            walk(c);
                        }
                    };
                    walk(node);
                    return out;
                },
                querySelector(selector) { return node.querySelectorAll(selector)[0] || null; },
            };
            return node;
        };

        let activeEl = null;
        const focusLog = [];
        const selectedNodes = [];
        const docRoot = makeGuideNode('div', { id: 'docRoot' });
        const themeMeta = makeGuideNode('meta', { attrs: { name: 'theme-color', content: '' } });
        const shell = makeGuideNode('div', { className: 'dep-docs-shell' });
        const toolbar = makeGuideNode('div', { className: 'dep-guide-toolbar' });
        const badgeVer = makeGuideNode('span', { id: 'guideVersion', textContent: 'v0.0.0' });
        const footVer = makeGuideNode('span', { id: 'aboutFooterVer', textContent: 'v0.0.0' });
        const searchEl = makeGuideNode('input', { id: 'guideSearch' });
        const clearBtn = makeGuideNode('button', { id: 'guideSearchClear' });
        const hintEl = makeGuideNode('span', { id: 'guideSearchHint' });
        const catsEl = makeGuideNode('div', { id: 'guideCategories' });
        const catAll = makeGuideNode('button', { dataset: { guideCat: 'all' } });
        const catVoice = makeGuideNode('button', { dataset: { guideCat: 'voice' } });
        catsEl.appendChild(catAll);
        catsEl.appendChild(catVoice);
        const countEl = makeGuideNode('span', { id: 'guideCount' });
        const emptyEl = makeGuideNode('div', { id: 'guideEmpty' });
        emptyEl.hidden = true;
        const resetEmptyBtn = makeGuideNode('button', { id: 'guideResetEmpty' });
        const contentEl = makeGuideNode('main', { id: 'guideContent' });

        // Chapter 1: contains an unwrapped <pre>, an already-wrapped <pre>, a blank <pre>, and a figure button
        const ch1 = makeGuideNode('section', { id: 'ch-start', className: 'dep-guide-chapter', dataset: { cat: 'play', keywords: 'start commands' } });
        const ch1H2 = makeGuideNode('h2', { textContent: 'Getting Started' });
        const preCmd = makeGuideNode('pre', { textContent: '  npm run dev  ' });
        const existingWrap = makeGuideNode('div', { className: 'dep-code-wrap' });
        const preAlreadyWrapped = makeGuideNode('pre', { textContent: 'already wrapped' });
        existingWrap.appendChild(preAlreadyWrapped);
        const preBlank = makeGuideNode('pre', { textContent: '   ' });
        const figure = makeGuideNode('figure');
        const figBtn = makeGuideNode('button', { id: 'figBtn1', className: 'dep-guide-figure-btn' });
        const figImg = makeGuideNode('img');
        figImg.src = '/assets/guide/composer.png';
        figImg.alt = 'Composer bar';
        figBtn.appendChild(figImg);
        const figCap = makeGuideNode('figcaption', { textContent: 'Sentence tokens composer bar' });
        figure.appendChild(figBtn);
        figure.appendChild(figCap);
        ch1.appendChild(ch1H2);
        ch1.appendChild(preCmd);
        ch1.appendChild(existingWrap);
        ch1.appendChild(preBlank);
        ch1.appendChild(figure);

        // Chapter 2: voice category for filter coverage
        const ch2 = makeGuideNode('section', { id: 'ch-voice', className: 'dep-guide-chapter', dataset: { cat: 'voice', keywords: 'read aloud' } });
        ch2.appendChild(makeGuideNode('h2', { textContent: 'Read Aloud' }));
        contentEl.appendChild(ch1);
        contentEl.appendChild(ch2);

        const lb = makeGuideNode('div', { id: 'guideLightbox' });
        lb.hidden = true;
        const lbStage = makeGuideNode('div', { id: 'guideLbStage' });
        const lbImg = makeGuideNode('img', { id: 'guideLbImg' });
        const lbCap = makeGuideNode('p', { id: 'guideLbCap' });
        const lbClose = makeGuideNode('button', { id: 'guideLbClose' });
        lbStage.appendChild(lbImg);
        lb.appendChild(lbStage);
        lb.appendChild(lbCap);
        lb.appendChild(lbClose);

        const body = makeGuideNode('body');
        shell.appendChild(toolbar);
        shell.appendChild(badgeVer);
        shell.appendChild(footVer);
        shell.appendChild(searchEl);
        shell.appendChild(clearBtn);
        shell.appendChild(hintEl);
        shell.appendChild(catsEl);
        shell.appendChild(countEl);
        shell.appendChild(emptyEl);
        shell.appendChild(resetEmptyBtn);
        shell.appendChild(contentEl);
        docRoot.appendChild(themeMeta);
        docRoot.appendChild(shell);
        docRoot.appendChild(lb);
        docRoot.appendChild(body);

        const docListeners = new Map();
        const winListeners = new Map();
        const addL = (m, ev, fn) => { (m.get(ev) || m.set(ev, []).get(ev)).push(fn); };
        const fireL = (m, ev, payload = {}) => {
            const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...payload };
            for (const fn of [...(m.get(ev) || [])]) fn(e);
            return e;
        };
        const execCmdCalls = [];
        const timers = [];
        let nextTimer = 1;
        const fakeSetTimeout = (fn, ms) => {
            const id = nextTimer++;
            timers.push({ id, ms, fn, cleared: false });
            return id;
        };
        const fakeClearTimeout = (id) => {
            const t = timers.find((x) => x.id === id);
            if (t) t.cleared = true;
        };
        const bcInstances = [];
        class FakeBroadcastChannel {
            constructor(name) { this.name = name; this.onmessage = null; bcInstances.push(this); }
            postMessage() {}
            close() {}
            addEventListener(ev, fn) { if (ev === 'message') this.onmessage = fn; }
            removeEventListener() {}
        }

        const localStore = makeMemoryStorage([
            ['depart_theme', 'dark'],
            ['depart_gate_account', JSON.stringify({ handle: 'alice' })],
        ]);
        const replacedUrls = [];
        const pingQueue = [
            { status: 200, ok: true, body: { version: '0.1.11', user: { handle: 'alice' } } },
            { status: 401, ok: false, body: {} },
            { status: 403, ok: false, body: {} },
            { status: 200, ok: true, body: { version: '0.1.11', user: { handle: 'bob' } } },
        ];
        let pingCalls = 0;
        let clipShouldFail = false;
        const guideClipWrites = [];

        const mockDoc = {
            hidden: false,
            body,
            documentElement: { dataset: {}, style: { backgroundColor: '', setProperty() {}, getPropertyValue: () => '' } },
            get activeElement() { return activeEl; },
            getElementById: (id) => docRoot.querySelector(`#${id}`),
            querySelector: (sel) => docRoot.querySelector(sel),
            querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
            createElement: (tag) => makeGuideNode(tag),
            createTextNode: (t) => ({ nodeType: 3, nodeValue: String(t ?? ''), textContent: String(t ?? ''), parentNode: null }),
            createDocumentFragment: () => makeGuideNode('fragment'),
            createTreeWalker: () => ({ nextNode: () => null }),
            execCommand: (cmd) => { execCmdCalls.push(cmd); return true; },
            addEventListener: (ev, fn) => addL(docListeners, ev, fn),
            removeEventListener() {},
        };
        const mockWin = {
            addEventListener: (ev, fn) => addL(winListeners, ev, fn),
            removeEventListener() {},
            matchMedia: () => ({ matches: false, addEventListener() {} }),
        };

        await withMockGlobals({
            document: mockDoc,
            window: mockWin,
            localStorage: localStore,
            location: { search: '', hash: '', replace: (u) => replacedUrls.push(u) },
            BroadcastChannel: FakeBroadcastChannel,
            setTimeout: fakeSetTimeout,
            clearTimeout: fakeClearTimeout,
            navigator: {
                clipboard: {
                    async writeText(text) {
                        guideClipWrites.push(text);
                        if (clipShouldFail) throw new Error('denied');
                    },
                },
            },
            fetch: async (url) => {
                assert.equal(url, '/api/ping');
                pingCalls++;
                const next = pingQueue.shift() || { status: 200, ok: true, body: {} };
                return { status: next.status, ok: next.ok, json: async () => next.body };
            },
        }, async () => {
            const flushTicks = async () => {
                for (let i = 0; i < 8; i++) await Promise.resolve();
            };
            await import('../web/js/guide.js?w0e_boot=1');
            await flushTicks();

            // 3a. syncGateAndVersion: hydrates version badges on initial /api/ping
            assert.equal(pingCalls, 1);
            assert.equal(badgeVer.textContent, 'v0.1.11', 'syncGateAndVersion must populate #guideVersion');
            assert.equal(footVer.textContent, 'v0.1.11', 'syncGateAndVersion must populate #aboutFooterVer');
            assert.equal(mockDoc.documentElement.dataset.theme, 'dark', 'bootGuidePage must apply saved theme');

            // 3b. syncGateAndVersion: visibilitychange & pageshow lifecycle + 401/403/account-switch redirect
            mockDoc.hidden = true;
            fireL(docListeners, 'visibilitychange');
            assert.equal(pingCalls, 1, 'Hidden visibilitychange must not ping /api/ping');
            mockDoc.hidden = false;
            fireL(docListeners, 'visibilitychange');
            await flushTicks();
            assert.equal(pingCalls, 2);
            assert.equal(replacedUrls.at(-1), RECONNECT_URL, '401 on visibilitychange must redirect to RECONNECT_URL');

            fireL(winListeners, 'pageshow', { persisted: false });
            assert.equal(pingCalls, 2, 'Non-persisted pageshow must not ping /api/ping');
            fireL(winListeners, 'pageshow', { persisted: true });
            await flushTicks();
            assert.equal(pingCalls, 3);
            assert.equal(replacedUrls.at(-1), RECONNECT_URL, '403 on persisted pageshow must redirect to RECONNECT_URL');

            // Account mismatch redirect using real /api/ping user.handle payload
            fireL(docListeners, 'visibilitychange');
            await flushTicks();
            assert.equal(pingCalls, 4);
            assert.equal(replacedUrls.length, 3, 'Account handle mismatch must redirect to RECONNECT_URL');

            // 3c. wrapCodeCopy / initCopyButtons: wraps unwrapped <pre>, skips already-wrapped, copies via Clipboard & fallback
            assert.equal(preCmd.parentNode.classList.contains('dep-code-wrap'), true, 'Unwrapped <pre> must be wrapped in .dep-code-wrap');
            assert.equal(existingWrap.querySelectorAll('.dep-code-copy').length, 0, 'Already-wrapped <pre> must not get duplicate copy button');
            const copyBtn = preCmd.parentNode.querySelector('.dep-code-copy');
            assert.ok(copyBtn && copyBtn.textContent === 'Copy');

            // Clipboard API success + 1600ms label restore
            clipShouldFail = false;
            copyBtn.dispatch('click');
            await flushTicks();
            assert.equal(guideClipWrites.at(-1), 'npm run dev', 'Copy button must trim command text');
            assert.equal(copyBtn.textContent, 'Copied');
            const restoreTimer = timers.find((t) => t.ms === 1600 && !t.cleared);
            assert.ok(restoreTimer, 'Copy success must schedule 1600ms label reset');
            restoreTimer.fn();
            assert.equal(copyBtn.textContent, 'Copy', 'Timer must restore Copy button label');

            // Clipboard API rejection -> execCommand fallback
            clipShouldFail = true;
            execCmdCalls.length = 0;
            copyBtn.dispatch('click');
            await flushTicks();
            assert.deepEqual(execCmdCalls, ['copy'], 'guide.js copyText fallback must call execCommand("copy")');
            assert.equal(copyBtn.textContent, 'Copied');

            // Blank <pre> does nothing
            const blankBtn = preBlank.parentNode.querySelector('.dep-code-copy');
            const writesBeforeBlank = guideClipWrites.length;
            blankBtn.dispatch('click');
            await flushTicks();
            assert.equal(guideClipWrites.length, writesBeforeBlank, 'Blank <pre> must not invoke clipboard');

            // 3d. initLightbox: open from figure button, caption/inert/overflow/focus, Tab trap, close via btn/stage/Escape
            figBtn.dispatch('click');
            assert.equal(lb.hidden, false, 'Clicking figure button must open #guideLightbox');
            assert.equal(lbImg.src, '/assets/guide/composer.png');
            assert.equal(lbImg.alt, 'Composer bar');
            assert.equal(lbCap.textContent, 'Sentence tokens composer bar');
            assert.equal(shell.inert, true, 'Opening lightbox must mark .dep-docs-shell inert');
            assert.equal(body.style.overflow, 'hidden');
            assert.equal(activeEl, lbClose, 'Opening lightbox must focus #guideLbClose');

            // Tab traps focus on #guideLbClose
            activeEl = null;
            const tabEv = lb.dispatch('keydown', { key: 'Tab' });
            assert.equal(tabEv.defaultPrevented, true, 'Tab inside lightbox must preventDefault');
            assert.equal(activeEl, lbClose, 'Tab trap must keep focus on #guideLbClose');

            // Close via close button restores shell.inert, overflow, gif placeholder, and trigger focus
            lbClose.dispatch('click');
            assert.equal(lb.hidden, true);
            assert.equal(shell.inert, false);
            assert.equal(body.style.overflow, '');
            assert.match(lbImg.src, /^data:image\/gif;base64,/);
            assert.equal(activeEl, figBtn, 'Closing lightbox must return focus to trigger button');

            // Close via stage backdrop click
            figBtn.dispatch('click');
            assert.equal(lb.hidden, false);
            lbStage.dispatch('click', { target: lbStage });
            assert.equal(lb.hidden, true, 'Clicking lightbox stage backdrop must close lightbox');

            // Close via Escape key
            figBtn.dispatch('click');
            assert.equal(lb.hidden, false);
            const escEv = fireL(docListeners, 'keydown', { key: 'Escape' });
            assert.equal(escEv.defaultPrevented, true);
            assert.equal(lb.hidden, true, 'Escape must close open lightbox');

            // 3e. Category filter + search reset sanity
            catsEl.dispatch('click', { target: catVoice });
            assert.equal(ch1.hidden, true, 'Voice category filter must hide play chapter');
            assert.equal(ch2.hidden, false, 'Voice category filter must keep voice chapter visible');
            catsEl.dispatch('click', { target: catAll });
            assert.equal(ch1.hidden, false);
        });
    }
});

test('W0-E Turn Runner, Composer See Cast & Render: 410 silent rebuild, See Cast controls, and multi-image media nav', async () => {
    const { createComposer } = await import('../web/js/composer.js');
    const { createRenderer } = await import('../web/js/render.js');

    // 1. turn-runner.js: client 1x silent rebuild on 410 prompt_expired + queued/thinking progress + background recovery
    {
        const makeTwoChunkSse = (c1, c2) => {
            const enc = new TextEncoder();
            return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(enc.encode(c1));
                    controller.enqueue(enc.encode(c2));
                    controller.close();
                },
            }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        };

        // 1a. 410 prompt_expired -> 1x silent state restore + refreshModels() + 202 queued + thinking + prose delivery
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Narrator.png',
            file: 'RouteSwitchStory',
            stamp: 'st-1',
            lines: [
                { chat_metadata: { depart: { title: 'RouteSwitch', windowPin: 3, promptSummary: 'old summary' } } },
                { is_user: false, mes: 'The harbor bell tolls.' },
                { is_user: true, mes: '> You step onto the quay.' },
            ],
        });
        store.state.session.cardPosition = { turn: 1 };
        store.state.session.windowStats = { old: 1 };

        const buildArgs = [];
        const startIds = [];
        const boundTurns = [];
        const progressLabels = [];
        let listModelsCalls = 0;
        const turnAnnouncerEl = { textContent: '' };
        const sseChunk1 = 'data: {"choices":[{"text":"<think>weighing the tide"}]}\n\n';
        const sseChunk2 = 'data: {"choices":[{"text":"</think>Salt mist curls around your boots."}]}\n\ndata: [DONE]\n\n';
        const totalBytes = new TextEncoder().encode(sseChunk1 + sseChunk2).length;

        const trOpts = makeTurnRunnerOptions({
            store,
            persistCurrentStory: async () => ({ stamp: 'st-2' }),
            voices: {
                mode: 'off',
                stop() {},
                bindTurn: (id) => boundTurns.push(id),
                autoMode: () => 'off',
                onTurnReceived() {},
                currentOwner: () => null,
                onStorySaved() {},
            },
            api: {
                acquireWakeLock() {},
                releaseWakeLock() {},
                async buildPrompt(payload) {
                    buildArgs.push({
                        previousCardPosition: payload.previousCardPosition,
                        windowStats: payload.windowStats,
                        windowPin: store.getMeta().windowPin,
                        promptSummary: store.getMeta().promptSummary,
                    });
                    return {
                        params: { prompt: `P${buildArgs.length}` },
                        promptToken: `tok-${buildArgs.length}`,
                        cardPosition: { turn: 99 },
                        windowStats: { updated: buildArgs.length },
                        steady: { updatedPin: 9, updatedPromptSummary: 'new summary' },
                    };
                },
                async listModels() {
                    listModelsCalls++;
                    return {
                        models: [{ id: 'remote-model', active: true }],
                        current: 'remote-model',
                        backend: 'none',
                        nCtx: 32768,
                        routing: { apiEnabled: true, storyRoute: 'api', providerLabel: 'OpenRouter' },
                    };
                },
                async startTurn(payload) {
                    startIds.push(payload.id);
                    if (startIds.length === 1) {
                        return new Response(JSON.stringify({ error: 'Prompt expired', code: 'prompt_expired' }), {
                            status: 410,
                            headers: { 'Content-Type': 'application/json' },
                        });
                    }
                    return new Response(JSON.stringify({ id: 'srv-410-q1', state: 'queued', bytes: 0 }), {
                        status: 202,
                        headers: { 'Content-Type': 'application/json', 'X-Relay-Job': 'srv-410-q1' },
                    });
                },
                async statusTurn(id) {
                    assert.equal(id, 'srv-410-q1');
                    return { state: 'done', bytes: totalBytes };
                },
                async streamTurn() { return makeTwoChunkSse(sseChunk1, sseChunk2); },
                async ackTurn() {},
                async abortTurn() {},
            },
        });
        const labelProxy = {
            _val: '',
            get textContent() { return this._val; },
            set textContent(v) { this._val = String(v); progressLabels.push(this._val); },
        };
        trOpts.readProgressLabelEl = labelProxy;
        trOpts.turnAnnouncerEl = turnAnnouncerEl;

        const runner = createTurnRunner(trOpts);
        await runner.runGeneration({ type: 'normal' });

        assert.equal(buildArgs.length, 2, '410 prompt_expired must rebuild prompt exactly once');
        assert.deepEqual(buildArgs[1].previousCardPosition, { turn: 1 }, 'Rebuild must restore cardPosition');
        assert.deepEqual(buildArgs[1].windowStats, { old: 1 }, 'Rebuild must restore windowStats');
        assert.equal(buildArgs[1].windowPin, 3, 'Rebuild must restore meta.windowPin');
        assert.equal(buildArgs[1].promptSummary, 'old summary', 'Rebuild must restore meta.promptSummary');
        assert.equal(listModelsCalls, 1, '410 rebuild must refreshModels()');
        assert.equal(startIds.length, 2);
        assert.notEqual(startIds[0], startIds[1], '410 rebuild must allocate a fresh turn job id');
        assert.ok(boundTurns.includes('srv-410-q1'), 'onJobId must rebind voices to server job id');
        assert.match(turnAnnouncerEl.textContent, /Waiting for OpenRouter\./, 'onQueued must announce remote provider wait');
        assert.ok(progressLabels.some((l) => l.startsWith('Thinking')), 'inThought token must show Thinking progress');
        assert.equal(store.getMessages().at(-1).mes, 'Salt mist curls around your boots.');

        // 1b. Two consecutive 410 prompt_expired responses stop after 1 silent rebuild (no infinite loop)
        let double410Builds = 0;
        const doubleToasts = [];
        const runnerDouble = createTurnRunner(makeTurnRunnerOptions({
            store,
            toast: (m, k) => doubleToasts.push({ m, k }),
            persistCurrentStory: async () => ({ stamp: 'st-3' }),
            api: {
                acquireWakeLock() {},
                releaseWakeLock() {},
                async buildPrompt() { double410Builds++; return { params: { prompt: 'P' } }; },
                async listModels() { return { models: [], backend: 'koboldcpp', nCtx: 8192 }; },
                async startTurn() {
                    return new Response(JSON.stringify({ error: 'Prompt expired', code: 'prompt_expired' }), {
                        status: 410,
                        headers: { 'Content-Type': 'application/json' },
                    });
                },
                async ackTurn() {},
                async abortTurn() {},
            },
        }));
        const countBefore = store.getMessages().length;
        await runnerDouble.runGeneration({ type: 'normal' });
        assert.equal(double410Builds, 2, 'Consecutive 410s must cap silent rebuild at 1 retry');
        assert.equal(store.getMessages().length, countBefore, 'Exhausted 410 must roll back placeholder');
        assert.ok(doubleToasts.some((t) => t.k === 'error'), 'Exhausted 410 must surface error toast');

        // 1c. 410 silent rebuild followed by background-switch interruption + checkPendingOnWake transient retry
        const docListeners = new Map();
        const winListeners = new Map();
        const gateCoverEl = { hidden: true };
        const appEl = { inert: false };
        const fire = (map, ev) => { for (const fn of [...(map.get(ev) || [])]) fn({ type: ev }); };
        const envDoc = {
            hidden: false,
            getElementById: (id) => (id === 'gateCover' ? gateCoverEl : (id === 'app' ? appEl : null)),
            addEventListener: (ev, fn) => (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push(fn),
            removeEventListener() {},
        };
        const envWin = {
            addEventListener: (ev, fn) => (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn),
            removeEventListener() {},
        };
        const wakeSse = new TextEncoder().encode('data: {"choices":[{"text":"Recovered after 410 and background wake."}]}\n\ndata: [DONE]\n\n');
        let bgStartCalls = 0;
        let bgPendingCalls = 0;
        await withMockGlobals({ document: envDoc, window: envWin, sessionStorage: makeMemoryStorage() }, async () => {
            const bgRunner = createTurnRunner(makeTurnRunnerOptions({
                store,
                persistCurrentStory: async () => ({ stamp: 'st-4' }),
                api: {
                    acquireWakeLock() {},
                    releaseWakeLock() {},
                    async buildPrompt() { return { params: { prompt: 'P' } }; },
                    async listModels() { return { models: [], backend: 'koboldcpp', nCtx: 8192 }; },
                    async startTurn() {
                        bgStartCalls++;
                        if (bgStartCalls === 1) {
                            return new Response(JSON.stringify({ error: 'Prompt expired', code: 'prompt_expired' }), {
                                status: 410,
                                headers: { 'Content-Type': 'application/json' },
                            });
                        }
                        envDoc.hidden = true;
                        gateCoverEl.hidden = false;
                        appEl.inert = true;
                        fire(docListeners, 'visibilitychange');
                        throw new TypeError('Load failed');
                    },
                    async pendingTurn() {
                        bgPendingCalls++;
                        if (bgPendingCalls === 1) throw new TypeError('Transient wake error');
                        return { id: 'wake-after-410', state: 'done', type: 'normal', bytes: wakeSse.length };
                    },
                    async statusTurn(jid) {
                        if (jid === 'wake-after-410') return { state: 'done', bytes: wakeSse.length };
                        return { state: 'missing', bytes: 0 };
                    },
                    async streamTurn() { return makeSseResponse(wakeSse); },
                    async ackTurn() {},
                    async abortTurn() {},
                },
            }));
            const p = bgRunner.runGeneration({ type: 'normal' });
            await new Promise((r) => setTimeout(r, 25));
            envDoc.hidden = false;
            gateCoverEl.hidden = true;
            appEl.inert = false;
            fire(docListeners, 'visibilitychange');
            fire(winListeners, 'depart-foreground-ready');
            await p;
        });
        assert.equal(bgStartCalls, 2);
        assert.equal(bgPendingCalls, 2, 'checkPendingOnWake must retry once after transient pendingTurn error');
        assert.equal(store.getMessages().at(-1).mes, 'Recovered after 410 and background wake.');
    }

    // 2. composer.js: headless See Cast tests (250ms debounce, mood override, leave-out toggle, NSFW status, one-shot reset)
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'CastStory',
            lines: [
                { chat_metadata: { depart: { title: 'Cast' } } },
                { is_user: false, mes: 'Mara, Dobby, and Theo stand by the lantern.' },
            ],
        });
        const els = { ...makeComposerEls(), btnSeeCast: makeMockEl('button') };
        const submitted = [];
        const previewCalls = [];
        let persistCount = 0;
        let includeMara = true;

        const timers = [];
        let nextTid = 1;
        const fakeSetTimeout = (fn, ms) => {
            const id = nextTid++;
            timers.push({ id, ms, fn, cleared: false });
            return id;
        };
        const fakeClearTimeout = (id) => {
            const t = timers.find((x) => x.id === id);
            if (t) t.cleared = true;
        };
        const clickStripBtn = (dataset) => {
            els.stripBody.dispatch('click', {
                target: { closest: (sel) => (sel === 'button' ? { dataset } : null) },
            });
        };

        await withMockGlobals({
            document: { activeElement: null, addEventListener() {}, removeEventListener() {} },
            setTimeout: fakeSetTimeout,
            clearTimeout: fakeClearTimeout,
        }, () => {
            const comp = createComposer({
                els,
                store,
                onPersistSettings: () => { persistCount++; },
                onSubmit: (payload) => submitted.push(payload),
                onPreviewSeeShot: ({ seeText, mature, overrides }) => {
                    previewCalls.push({ seeText, mature, excluded: [...overrides.excluded], moods: { ...overrides.moods } });
                    const cast = [];
                    if (includeMara) {
                        cast.push({
                            key: 'c:mara',
                            name: 'Mara',
                            avatarUrl: '/user/images/Guide/mara.png',
                            refUsed: !mature,
                            autoPoseKey: 'happy',
                            excluded: overrides.excluded.has('c:mara'),
                        });
                    }
                    cast.push(
                        {
                            key: 'c:dobby',
                            name: 'Dobby',
                            avatarUrl: '',
                            refUsed: !mature,
                            loraRule: { hasRef: true },
                            autoPoseKey: 'scared',
                            excluded: overrides.excluded.has('c:dobby'),
                        },
                        {
                            key: 'c:theo',
                            name: 'Theo',
                            avatarUrl: '',
                            refUsed: false,
                            reason: 'cap',
                            excluded: overrides.excluded.has('c:theo'),
                        },
                    );
                    return {
                        available: true,
                        refCount: mature ? 0 : 2,
                        refCaps: { offReason: mature ? 'nsfw' : '', maxRefs: mature ? 0 : 2 },
                        slots: [
                            { key: 'happy', label: 'Happy / smiling' },
                            { key: 'scared', label: 'Scared / startled' },
                        ],
                        cast,
                    };
                },
            });

            comp.open(true);
            store.updateSetting('mode', 'see');
            comp.render();

            assert.equal(els.btnSeeCast.hidden, false, 'See Cast token must show when cast preview has members');
            assert.match(els.btnSeeCast.innerHTML, /Cast 3/);
            assert.match(els.btnSeeCast.innerHTML, /\/user\/images\/Guide\/mara\.png/);

            // 2a. Open Cast strip and inspect auto mood, LoRA, and cap tooltip
            els.btnSeeCast.click();
            assert.equal(els.composerStrip.dataset.strip, 'cast');
            assert.match(els.stripBody.innerHTML, /Mara/);
            assert.match(els.stripBody.innerHTML, /Happy/);
            assert.match(els.stripBody.innerHTML, /Dobby/);
            assert.match(els.stripBody.innerHTML, /Scared .* LoRA/);
            assert.match(els.stripBody.innerHTML, /Only 2 portrait references fit in one picture/);

            // 2b. Mood override sub-strip + back navigation + Neutral + Auto + explicit mood
            clickStripBtn({ castKey: 'c:mara' });
            assert.equal(els.composerStrip.dataset.strip, 'cast-mood');
            assert.equal(els.btnStripBack.getAttribute('aria-label'), 'Back to Cast');
            assert.match(els.stripBody.innerHTML, /Auto \(Happy\)/);
            assert.match(els.stripBody.innerHTML, /Leave out/);

            els.btnStripBack.click();
            assert.equal(els.composerStrip.dataset.strip, 'cast', 'Strip back from cast-mood must return to cast');

            els.btnStripBack.click();
            assert.equal(els.composerStrip.hidden, true, 'Strip back from cast must close strip to footer');
            els.btnSeeCast.click();
            assert.equal(els.composerStrip.dataset.strip, 'cast');

            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ stripAct: 'cast-back' });
            assert.equal(els.composerStrip.dataset.strip, 'cast');

            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ castMood: 'neutral' });
            assert.equal(els.composerStrip.dataset.strip, 'cast');
            assert.match(els.stripBody.innerHTML, /Neutral/);
            assert.equal(els.btnSeeCast.classList.contains('is-on'), true);

            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ castMood: '' });
            assert.equal(els.btnSeeCast.classList.contains('is-on'), false, 'Selecting Auto must clear mood override');

            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ castMood: 'scared' });
            assert.equal(els.btnSeeCast.classList.contains('is-on'), true);
            assert.match(els.stripBody.innerHTML, /data-strip-act="cast-reset"/);

            // Disappearing activeCastKey in cast-mood falls back to cast cleanly
            clickStripBtn({ castKey: 'c:mara' });
            assert.equal(els.composerStrip.dataset.strip, 'cast-mood');
            includeMara = false;
            comp.render();
            assert.equal(els.composerStrip.dataset.strip, 'cast', 'Missing activeCastKey must fall back to cast strip');
            includeMara = true;
            comp.render();

            // 2c. Leave-out toggle, immediate re-include, and Reset
            clickStripBtn({ castKey: 'c:dobby' });
            clickStripBtn({ stripAct: 'cast-leave-out' });
            assert.equal(els.composerStrip.dataset.strip, 'cast');
            assert.match(els.btnSeeCast.innerHTML, /Cast 2/, 'Leaving out 1 member must decrement Cast count');
            assert.match(els.stripBody.innerHTML, /<s>Dobby<\/s>/);
            assert.match(els.stripBody.innerHTML, /Tap to include Dobby again/);

            clickStripBtn({ castKey: 'c:dobby' });
            assert.equal(els.composerStrip.dataset.strip, 'cast', 'Tapping excluded member must re-include without opening mood sub-strip');
            assert.match(els.btnSeeCast.innerHTML, /Cast 3/);

            clickStripBtn({ castKey: 'c:dobby' });
            clickStripBtn({ stripAct: 'cast-leave-out' });
            clickStripBtn({ stripAct: 'cast-reset' });
            assert.equal(els.btnSeeCast.classList.contains('is-on'), false, 'Reset must clear both mood and leave-out overrides');
            assert.match(els.btnSeeCast.innerHTML, /Cast 3/);

            // 2d. NSFW toggle renders Portraits off with NSFW on status
            els.btnSeeNsfw.click();
            assert.equal(persistCount, 1);
            assert.equal(els.btnSeeNsfw.textContent, 'NSFW: On');
            assert.equal(els.btnSeeNsfw.getAttribute('aria-pressed'), 'true');
            assert.match(els.stripBody.innerHTML, /Portraits off with NSFW on/);
            assert.match(els.stripBody.innerHTML, /text only/);
            els.btnSeeNsfw.click();
            assert.equal(els.btnSeeNsfw.textContent, 'NSFW: Off');

            // 2e. 250ms debounce on typing in See mode
            els.btnSeeCast.click(); // close strip
            assert.equal(els.composerStrip.hidden, true);
            const callsBeforeTyping = previewCalls.length;
            timers.length = 0;

            els.input.value = 'rain';
            els.input.dispatch('input');
            const first250 = timers.find((t) => t.ms === 250 && !t.cleared);
            assert.ok(first250, 'Typing in See mode must schedule 250ms debounce timer');
            assert.equal(previewCalls.length, callsBeforeTyping, 'Preview must not recompute synchronously on input');

            // Rapid second keystroke cancels first 250ms timer
            els.input.value = 'rain on the lantern';
            els.input.dispatch('input');
            assert.equal(first250.cleared, true, 'Rapid typing must cancel previous 250ms debounce timer');
            const second250 = timers.filter((t) => t.ms === 250 && !t.cleared).at(-1);
            assert.ok(second250);

            // Intermediate render while debounce is active reuses cached preview
            comp.render();
            assert.equal(previewCalls.length, callsBeforeTyping, 'Render during pending debounce must reuse cached preview');

            // Firing 250ms debounce recomputes with latest input
            second250.fn();
            assert.equal(previewCalls.length, callsBeforeTyping + 1);
            assert.equal(previewCalls.at(-1).seeText, 'rain on the lantern');

            // 2f. One-shot reset on submit, on mode switch, and on session switch
            els.btnSeeCast.click();
            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ castMood: 'scared' });
            clickStripBtn({ castKey: 'c:dobby' });
            clickStripBtn({ stripAct: 'cast-leave-out' });
            els.btnSend.click();
            assert.equal(submitted.length, 1);
            assert.equal(submitted[0].mode, 'see');
            assert.deepEqual([...submitted[0].seeOverrides.excluded], ['c:dobby']);
            assert.deepEqual(submitted[0].seeOverrides.moods, { 'c:mara': 'scared' });

            // Re-open in See mode -> one-shot overrides were cleared on submit
            comp.open(true);
            store.updateSetting('mode', 'see');
            comp.render();
            assert.deepEqual(previewCalls.at(-1).excluded, [], 'Submit must reset excluded overrides');
            assert.deepEqual(previewCalls.at(-1).moods, {}, 'Submit must reset mood overrides');

            // Leaving See mode resets overrides
            els.btnSeeCast.click();
            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ castMood: 'scared' });
            store.updateSetting('mode', 'do');
            comp.render();
            store.updateSetting('mode', 'see');
            comp.render();
            assert.deepEqual(previewCalls.at(-1).moods, {}, 'Switching away from See mode must reset overrides');

            // Session change resets overrides
            els.btnSeeCast.click();
            clickStripBtn({ castKey: 'c:mara' });
            clickStripBtn({ castMood: 'scared' });
            store.beginSession({ avatar: 'Guide.png', file: 'OtherStory', lines: [{ chat_metadata: {} }, { is_user: false, mes: 'New.' }] });
            comp.open(true);
            store.updateSetting('mode', 'see');
            comp.render();
            assert.deepEqual(previewCalls.at(-1).moods, {}, 'Session switch must reset See overrides');
        });
    }

    // 3. render.js: multi-image .dep-media-nav render, in-place index switch, swipe switcher, and media clicks
    {
        const makeMediaTreeNode = (tag) => {
            const kids = [];
            const listeners = new Map();
            const classes = new Set();
            const attrs = new Map();
            const node = {
                tagName: String(tag).toUpperCase(),
                children: kids,
                dataset: {},
                className: '',
                innerHTML: '',
                textContent: '',
                hidden: false,
                parentNode: null,
                style: { minHeight: '', opacity: '' },
                _imgEl: null,
                _navEl: null,
                get lastElementChild() { return kids.at(-1) || null; },
                classList: {
                    add: (...c) => c.forEach((x) => classes.add(x)),
                    remove: (...c) => c.forEach((x) => classes.delete(x)),
                    toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                    contains: (c) => classes.has(c),
                },
                setAttribute: (k, v) => attrs.set(k, String(v)),
                getAttribute: (k) => attrs.get(k) ?? null,
                insertBefore(child, ref) {
                    const prev = kids.indexOf(child);
                    if (prev >= 0) kids.splice(prev, 1);
                    const at = ref ? kids.indexOf(ref) : -1;
                    if (at >= 0) kids.splice(at, 0, child);
                    else kids.push(child);
                    child.parentNode = node;
                    return child;
                },
                appendChild(child) { return node.insertBefore(child, null); },
                remove() {
                    if (!node.parentNode) return;
                    const idx = node.parentNode.children.indexOf(node);
                    if (idx >= 0) node.parentNode.children.splice(idx, 1);
                    node.parentNode = null;
                },
                addEventListener: (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
                dispatch(ev, payload = {}) {
                    for (const fn of listeners.get(ev) || []) fn({ target: node, preventDefault() {}, stopPropagation() {}, ...payload });
                },
                querySelector(sel) {
                    if (sel === '.dep-media-img' && node.className === 'dep-media-box') {
                        if (!node._imgEl) {
                            node._imgEl = {
                                src: '',
                                alt: '',
                                dataset: {},
                                style: { minHeight: '', opacity: '' },
                                complete: false,
                                naturalWidth: 0,
                                onload: null,
                                onerror: null,
                                getBoundingClientRect: () => ({ height: 240 }),
                            };
                        }
                        return node._imgEl;
                    }
                    if (sel === '.dep-media-nav' && node.className === 'dep-media-box') {
                        if (!node._navEl) node._navEl = { innerHTML: '' };
                        return node._navEl;
                    }
                    const artMatch = /^article\.dep-passage\[data-index="(\d+)"\]$/.exec(sel);
                    if (artMatch) {
                        return kids.find((c) => c.tagName === 'ARTICLE' && c.dataset.index === artMatch[1]) || null;
                    }
                    return null;
                },
                closest: () => null,
            };
            return node;
        };

        const listEl = makeMediaTreeNode('div');
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'GalleryStory',
            lines: [
                { chat_metadata: { depart: { title: 'Gallery' } } },
                {
                    is_user: false,
                    mes: 'Three sketches of the harbor.',
                    swipes: ['First version.', 'Three sketches of the harbor.'],
                    swipe_id: 1,
                    swipe_info: [{ extra: {} }, { extra: { retry_note: 'more mist' } }],
                    extra: {
                        media: [
                            { url: '/user/images/Guide/pic1.png', title: 'Lantern glow' },
                            { url: '/user/images/Guide/pic2.png', title: 'Harbor fog' },
                            { url: '/user/images/Guide/pic3.png', title: 'Stone pier' },
                        ],
                        media_index: 0,
                    },
                },
            ],
        });

        const flips = [];
        const lightboxes = [];
        const paints = [];
        const deletes = [];
        const swipes = [];
        let compares = 0;

        await withMockGlobals({
            document: {
                hidden: false,
                createElement: (tag) => makeMediaTreeNode(tag),
                getElementById: () => null,
            },
            window: { addEventListener() {}, removeEventListener() {} },
        }, () => {
            const renderer = createRenderer({
                listEl,
                scrollEl: null,
                emptyEl: { hidden: false, closest: () => null },
                latestBtn: null,
                store,
                onFlipImage: (idx, delta) => flips.push({ idx, delta }),
                onOpenLightbox: (list, idx) => lightboxes.push({ len: list.length, idx }),
                onPaintPassage: (idx, opts) => paints.push({ idx, opts }),
                onDeleteImage: (idx, mediaIdx) => deletes.push({ idx, mediaIdx }),
                onSwipe: (idx, nextSid) => swipes.push({ idx, nextSid }),
                onCompareVersions: () => { compares++; },
            });

            renderer.render();
            const art = listEl.children.find((c) => c.tagName === 'ARTICLE');
            assert.ok(art && art._mediaEl, 'Multi-image passage must mount .dep-media-box');
            assert.ok(art._verEl, 'Multi-swipe last narrator passage must mount .dep-ver-row');
            assert.match(art._verEl.innerHTML, /Version 2 of 2/);
            assert.match(art._verEl.innerHTML, /Note: more mist/);
            assert.match(art._mediaEl.innerHTML, /data-img-act="prev"/);
            assert.match(art._mediaEl.innerHTML, /1 \/ 3/);
            assert.match(art._mediaEl.innerHTML, /data-img-act="next"/);
            const firstBoxRef = art._mediaEl;

            const clickInArt = (selMatch) => {
                listEl.dispatch('click', {
                    target: {
                        closest: (sel) => {
                            if (sel === 'article.dep-passage') return art;
                            if (sel === selMatch.sel) return selMatch.val;
                            return null;
                        },
                    },
                });
            };

            // Delegated next/prev/lightbox/add/guide/repaint/delete + swipe/compare clicks
            clickInArt({ sel: '[data-img-act]', val: { dataset: { imgAct: 'next' } } });
            assert.deepEqual(flips.at(-1), { idx: 0, delta: 1 });

            // Flip index 0 -> 1 and re-render: .dep-media-box stays identical, img swaps in place with settle, nav shows 2 / 3
            const msg = store.state.session.lines[1];
            msg.extra.media_index = 1;
            renderer.renderPassage(0);
            assert.equal(art._mediaEl, firstBoxRef, 'Index switch must reuse mounted .dep-media-box in place');
            const imgNode = art._mediaEl.querySelector('.dep-media-img');
            const navNode = art._mediaEl.querySelector('.dep-media-nav');
            assert.equal(imgNode.src, '/user/images/Guide/pic2.png');
            assert.equal(imgNode.alt, 'Harbor fog');
            assert.equal(imgNode.style.minHeight, '240px', 'In-place image flip must lock previous height while loading');
            assert.equal(imgNode.style.opacity, '0.72');
            imgNode.onload();
            assert.equal(imgNode.style.minHeight, '', 'onload settle must release minHeight');
            assert.equal(imgNode.style.opacity, '', 'onload settle must restore opacity');
            assert.match(navNode.innerHTML, /2 \/ 3/);
            assert.match(navNode.innerHTML, /data-img-act="prev"/);
            assert.match(navNode.innerHTML, /data-img-act="next"/);

            // Lightbox, prev, add, guide, repaint, delete, swipe, compare dispatch checks
            clickInArt({ sel: '.dep-media-img', val: {} });
            assert.deepEqual(lightboxes.at(-1), { len: 3, idx: 1 });
            clickInArt({ sel: '[data-img-act]', val: { dataset: { imgAct: 'prev' } } });
            assert.deepEqual(flips.at(-1), { idx: 0, delta: -1 });
            clickInArt({ sel: '[data-img-act]', val: { dataset: { imgAct: 'add' } } });
            assert.deepEqual(paints.at(-1), { idx: 0, opts: { replaceIndex: null, sourceIndex: 1 } });
            clickInArt({ sel: '[data-img-act]', val: { dataset: { imgAct: 'guide' } } });
            assert.deepEqual(paints.at(-1), { idx: 0, opts: { replaceIndex: null, sourceIndex: 1, guided: true } });
            clickInArt({ sel: '[data-img-act]', val: { dataset: { imgAct: 'repaint' } } });
            assert.deepEqual(paints.at(-1), { idx: 0, opts: { replaceIndex: 1 } });
            clickInArt({ sel: '[data-img-act]', val: { dataset: { imgAct: 'delete' } } });
            assert.deepEqual(deletes.at(-1), { idx: 0, mediaIdx: 1 });
            clickInArt({ sel: '[data-swipe]', val: { dataset: { swipe: '-1' } } });
            assert.deepEqual(swipes.at(-1), { idx: 0, nextSid: 0 });
            clickInArt({ sel: '[data-act="compare"]', val: {} });
            assert.equal(compares, 1);

            // Reduce to single image -> nav switches cleanly to static "Picture" label
            msg.extra.media = [msg.extra.media[0]];
            msg.extra.media_index = 0;
            renderer.renderPassage(0);
            assert.equal(art._mediaEl, firstBoxRef);
            assert.match(navNode.innerHTML, /Picture/);
            assert.doesNotMatch(navNode.innerHTML, /data-img-act="prev"/);

            // Remove last image -> .dep-media-box unmounts cleanly
            msg.extra.media = [];
            renderer.renderPassage(0);
            assert.equal(art._mediaEl, null);
        });
    }
});

test('W0-E CSS invariants & finder.js isAppLocked() smoke test', async () => {
    const { readingList, openFinder } = await import('../web/js/finder.js');

    // 1. Static CSS invariants (valid on HEAD f9a5e45 AND after Wave 1B removes duplicate/shadowed lines)
    {
        const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        const cssSrc = fs.readFileSync(path.join(root, 'web/style.css'), 'utf8');

        // 1a. .dep-sheet base padding-bottom + .dep-app.kb-open .dep-sheet override after .dep-sheet
        const sheetRule = /^\.dep-sheet\s*\{([^}]*)\}/m.exec(cssSrc);
        assert.ok(sheetRule, '.dep-sheet rule must exist');
        assert.match(sheetRule[1], /padding-bottom:\s*env\(safe-area-inset-bottom,\s*0px\)/, '.dep-sheet must preserve safe-area bottom inset');
        const kbSheetMatches = [...cssSrc.matchAll(/\.dep-app\.kb-open\s+\.dep-sheet\s*\{([^}]*)\}/g)];
        assert.ok(kbSheetMatches.length >= 1, '.dep-app.kb-open .dep-sheet rule must exist');
        for (const m of kbSheetMatches) {
            assert.match(m[1], /padding-bottom:\s*0\s*;/, 'Every .dep-app.kb-open .dep-sheet rule must zero bottom padding');
        }
        assert.ok(
            kbSheetMatches.some((m) => m.index > sheetRule.index),
            'At least one .dep-app.kb-open .dep-sheet rule must appear after .dep-sheet in cascade order',
        );

        // 1b. .dep-composer & .dep-popover-menu receive --dep-card-inset-shadow across all 5 themes
        assert.match(
            cssSrc,
            /:root\s+:is\(\.dep-card,\s*\.dep-composer,\s*\.dep-popover-menu\)\s*\{[^}]*box-shadow:\s*var\(--dep-card-inset-shadow\)\s*;/,
            ':root :is(.dep-card, .dep-composer, .dep-popover-menu) must apply var(--dep-card-inset-shadow)',
        );
        const insetShadowDefs = [...cssSrc.matchAll(/--dep-card-inset-shadow\s*:/g)];
        assert.equal(insetShadowDefs.length, 5, 'All 5 themes must define --dep-card-inset-shadow');
        // No higher-or-equal specificity rule (:root ...) may override box-shadow on .dep-composer or .dep-popover-menu away from --dep-card-inset-shadow
        const highSpecShadowOverrides = [...cssSrc.matchAll(/:root[^{]*(?:\.dep-composer|\.dep-popover-menu)[^{]*\{([^}]*)\}/g)];
        for (const m of highSpecShadowOverrides) {
            if (/box-shadow\s*:/.test(m[1])) {
                assert.match(m[1], /var\(--dep-card-inset-shadow\)/, 'High-specificity composer/popover rule must keep --dep-card-inset-shadow');
            }
        }
    }

    // 2. finder.js: readingList + openFinder isAppLocked() smoke test
    {
        const rows = readingList([
            { is_user: false, mes: 'The brass lantern hums softly.' },
            { is_user: true, mes: '[Direction: hide this direction]' },
            { is_user: true, mes: '> You lift the brass key.' },
        ]);
        assert.equal(rows.length, 2, 'readingList must exclude directions and keep story/player passages');

        const makeFinderEl = (tag) => {
            const kids = [];
            const listeners = new Map();
            const classes = new Set();
            const attrs = new Map();
            const el = {
                tagName: String(tag).toUpperCase(),
                id: '',
                className: '',
                type: '',
                value: '',
                maxLength: 100,
                hidden: false,
                disabled: false,
                inert: false,
                isConnected: false,
                scrollTop: 0,
                clientHeight: 400,
                dataset: {},
                style: { height: '', top: '' },
                children: kids,
                parentNode: null,
                _text: '',
                _html: '',
                get textContent() { return el._text; },
                set textContent(v) { el._text = String(v ?? ''); },
                get innerHTML() { return el._html; },
                set innerHTML(v) { el._html = String(v ?? ''); },
                classList: {
                    add: (...cs) => cs.forEach((c) => classes.add(c)),
                    remove: (...cs) => cs.forEach((c) => classes.delete(c)),
                    toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                    contains: (c) => classes.has(c),
                },
                setAttribute: (k, v) => attrs.set(k, String(v)),
                getAttribute: (k) => attrs.get(k) ?? null,
                append(...items) {
                    for (const item of items) {
                        if (item && item._isFrag) {
                            for (const c of item.children) {
                                c.parentNode = el;
                                kids.push(c);
                            }
                            item.children.length = 0;
                        } else if (item && typeof item === 'object') {
                            item.parentNode = el;
                            kids.push(item);
                        }
                    }
                },
                replaceChildren(...items) {
                    kids.length = 0;
                    el.append(...items);
                },
                remove() { el.isConnected = false; },
                focus() {},
                getBoundingClientRect: () => ({ top: 0, bottom: 20 }),
                getClientRects: () => [{ width: 20, height: 20 }],
                contains: (target) => target === el || kids.includes(target),
                addEventListener: (ev, fn) => (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn),
                removeEventListener() {},
                click() { el.dispatch('click', { target: el }); },
                dispatch(ev, payload = {}) {
                    const event = { target: el, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...payload };
                    for (const fn of [...(listeners.get(ev) || [])]) fn(event);
                    return event;
                },
                querySelector: () => null,
                querySelectorAll: () => [],
                closest: (sel) => (sel === 'button' && el.tagName === 'BUTTON' ? el : null),
            };
            return el;
        };

        const gateCoverEl = { hidden: true };
        const appEl = makeFinderEl('div');
        appEl.id = 'app';
        appEl.isConnected = true;
        const winKeyListeners = [];
        let mountedPanel = null;
        let closeCalls = 0;

        const fieldEl = makeFinderEl('input');
        const listEl = makeFinderEl('div');
        const detailEl = makeFinderEl('article');
        detailEl.hidden = true;
        const orderEl = makeFinderEl('button');
        const clearEl = makeFinderEl('button');
        const backEl = makeFinderEl('button');
        backEl.hidden = true;
        const catchupEl = makeFinderEl('button');
        const prevEl = makeFinderEl('button');
        const nextEl = makeFinderEl('button');
        const closeBtnEl = makeFinderEl('button');
        const statusEl = makeFinderEl('span');
        const h2El = makeFinderEl('h2');
        const controlsEl = makeFinderEl('div');
        const stepEl = makeFinderEl('div');
        stepEl.hidden = true;
        const scopeAllEl = makeFinderEl('button');
        scopeAllEl.dataset.scope = 'all';

        const panelSelectors = {
            input: fieldEl,
            '.dep-find-scroll': listEl,
            article: detailEl,
            '.dep-find-order': orderEl,
            '.dep-find-clear': clearEl,
            '.dep-find-back': backEl,
            '.dep-find-catchup': catchupEl,
            '.dep-find-prev': prevEl,
            '.dep-find-next': nextEl,
            '.dep-find-close': closeBtnEl,
            '[role="status"]': statusEl,
            h2: h2El,
            '.dep-find-controls': controlsEl,
            '.dep-find-step': stepEl,
        };

        const bodyEl = makeFinderEl('body');
        appEl.append = (panel) => {
            mountedPanel = panel;
            panel.isConnected = true;
        };

        const mockDoc = {
            hidden: false,
            activeElement: null,
            body: bodyEl,
            documentElement: { style: { getPropertyValue: () => '' } },
            getElementById: (id) => (id === 'gateCover' ? gateCoverEl : (id === 'app' ? appEl : null)),
            createDocumentFragment: () => ({ _isFrag: true, children: [], append(...items) { this.children.push(...items); } }),
            createElement: (tag) => {
                const el = makeFinderEl(tag);
                if (tag === 'section') {
                    el.querySelector = (sel) => panelSelectors[sel] || null;
                    el.querySelectorAll = (sel) => (sel === '[data-scope]' ? [scopeAllEl] : []);
                    closeBtnEl.click = () => el.dispatch('click', { target: closeBtnEl });
                }
                return el;
            },
        };
        const mockWin = {
            innerHeight: 800,
            visualViewport: null,
            addEventListener: (ev, fn) => { if (ev === 'keydown') winKeyListeners.push(fn); },
            removeEventListener: (ev, fn) => {
                if (ev !== 'keydown') return;
                const i = winKeyListeners.indexOf(fn);
                if (i >= 0) winKeyListeners.splice(i, 1);
            },
        };

        await withMockGlobals({ document: mockDoc, window: mockWin }, () => {
            const closeFinder = openFinder(rows, () => true, () => { closeCalls++; });
            assert.ok(mountedPanel && mountedPanel.isConnected, 'openFinder must mount #dep_finder');
            const firstRowBtn = listEl.children[0];
            assert.ok(firstRowBtn && firstRowBtn.dataset.passage !== undefined);

            // Unlocked: clicking passage opens detail view, back returns to list
            mountedPanel.dispatch('click', { target: firstRowBtn });
            assert.equal(detailEl.hidden, false, 'Unlocked click must open passage detail');
            mountedPanel.dispatch('click', { target: backEl });
            assert.equal(detailEl.hidden, true, 'Clicking back must return to results list');

            // Locked via #gateCover: isAppLocked() blocks click & Escape
            gateCoverEl.hidden = false;
            mountedPanel.dispatch('click', { target: firstRowBtn });
            assert.equal(detailEl.hidden, true, 'isAppLocked() (#gateCover visible) must block finder clicks');
            for (const fn of [...winKeyListeners]) fn({ key: 'Escape', target: mountedPanel, preventDefault() {}, stopImmediatePropagation() {} });
            assert.equal(closeCalls, 0, 'isAppLocked() (#gateCover visible) must block Escape close');
            gateCoverEl.hidden = true;

            // Locked via #app.inert: isAppLocked() blocks Escape
            appEl.inert = true;
            for (const fn of [...winKeyListeners]) fn({ key: 'Escape', target: mountedPanel, preventDefault() {}, stopImmediatePropagation() {} });
            assert.equal(closeCalls, 0, 'isAppLocked() (#app.inert) must block Escape close');
            appEl.inert = false;

            // Unlocked again: Escape closes finder cleanly
            for (const fn of [...winKeyListeners]) fn({ key: 'Escape', target: mountedPanel, preventDefault() {}, stopImmediatePropagation() {} });
            assert.equal(closeCalls, 1, 'Unlocked Escape must close finder');
            assert.equal(winKeyListeners.length, 0, 'Closing finder must remove window keydown listener');
            closeFinder();
        });
    }
});

test('B-SETUP-1: syncDocsSession and /guide detect live account switch via /api/ping data.user.handle', async () => {
    const { RECONNECT_URL } = await import('../shared/lib/account-session.js');
    const { syncDocsSession } = await import('../web/js/docs-common.js');

    const flushTicks = async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    class NoopBroadcastChannel {
        constructor() { this.onmessage = null; }
        postMessage() {}
        close() {}
        addEventListener() {}
        removeEventListener() {}
    }

    // 1. Direct syncDocsSession({ watchGate: true }) with real /api/ping shape (user.handle only, no data.account)
    {
        const docListeners = new Map();
        const winListeners = new Map();
        const replacedUrls = [];
        const badgeEl = { textContent: 'v0.0.0' };
        const pingQueue = [
            { status: 200, ok: true, body: { ok: true, version: '0.1.11', user: { handle: 'alice', username: 'alice', role: 'admin', isAdmin: true } } },
            { status: 200, ok: true, body: { ok: true, version: '0.1.11', user: { handle: 'bob', username: 'bob', role: 'member', isAdmin: false } } },
        ];
        const mockDoc = {
            hidden: false,
            getElementById: (id) => (id === 'aboutFooterVer' ? badgeEl : null),
            addEventListener: (ev, fn) => (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push(fn),
            removeEventListener() {},
        };
        const mockWin = {
            addEventListener: (ev, fn) => (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn),
            removeEventListener() {},
        };
        await withMockGlobals({
            document: mockDoc,
            window: mockWin,
            localStorage: makeMemoryStorage(),
            location: { replace: (u) => replacedUrls.push(u) },
            BroadcastChannel: NoopBroadcastChannel,
            fetch: async (url) => {
                assert.equal(url, '/api/ping');
                const next = pingQueue.shift();
                return { status: next.status, ok: next.ok, json: async () => next.body };
            },
        }, async () => {
            syncDocsSession({ versionIds: ['aboutFooterVer'], watchGate: true });
            await flushTicks();
            assert.equal(badgeEl.textContent, 'v0.1.11');
            assert.deepEqual(replacedUrls, [], 'Initial /api/ping should seed expectedHandle without redirecting');

            for (const fn of docListeners.get('visibilitychange') || []) fn();
            await flushTicks();
            assert.deepEqual(replacedUrls, [RECONNECT_URL], 'Changing data.user.handle on /api/ping must redirect to RECONNECT_URL');
        });
    }

    // 2. Full /guide boot with real /api/ping shape (user.handle only, no data.account)
    {
        const docListeners = new Map();
        const winListeners = new Map();
        const replacedUrls = [];
        const pingQueue = [
            { status: 200, ok: true, body: { ok: true, version: '0.1.11', user: { handle: 'alice', username: 'alice', role: 'admin', isAdmin: true } } },
            { status: 200, ok: true, body: { ok: true, version: '0.1.11', user: { handle: 'bob', username: 'bob', role: 'member', isAdmin: false } } },
        ];
        const contentEl = {
            querySelectorAll: () => [],
            querySelector: () => null,
        };
        const mockDoc = {
            hidden: false,
            activeElement: null,
            body: { style: { overflow: '' } },
            documentElement: { dataset: {}, style: { backgroundColor: '', setProperty() {}, getPropertyValue: () => '' } },
            getElementById: (id) => (id === 'guideContent' ? contentEl : null),
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: (ev, fn) => (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push(fn),
            removeEventListener() {},
        };
        const mockWin = {
            addEventListener: (ev, fn) => (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn),
            removeEventListener() {},
            matchMedia: () => ({ matches: false, addEventListener() {} }),
        };
        await withMockGlobals({
            document: mockDoc,
            window: mockWin,
            localStorage: makeMemoryStorage([['depart_gate_account', JSON.stringify({ handle: 'alice' })]]),
            location: { search: '', hash: '', replace: (u) => replacedUrls.push(u) },
            BroadcastChannel: NoopBroadcastChannel,
            fetch: async (url) => {
                assert.equal(url, '/api/ping');
                const next = pingQueue.shift();
                return { status: next.status, ok: next.ok, json: async () => next.body };
            },
        }, async () => {
            await import('../web/js/guide.js?b_setup_1=1');
            await flushTicks();
            assert.deepEqual(replacedUrls, []);

            for (const fn of docListeners.get('visibilitychange') || []) fn();
            await flushTicks();
            assert.deepEqual(replacedUrls, [RECONNECT_URL], '/guide must detect live account switch from data.user.handle');
        });
    }
});

test('B-SETUP-2: /guide lightbox blurs focused descendant inside .dep-docs-shell before setting shell.inert = true', async () => {
    const orderLog = [];
    let activeEl = null;

    const makeNode = (tag, { id = '', className = '' } = {}) => {
        const kids = [];
        const listeners = new Map();
        const classes = new Set(className ? className.split(/\s+/).filter(Boolean) : []);
        let inertVal = false;
        const node = {
            tagName: String(tag).toUpperCase(),
            id,
            children: kids,
            dataset: {},
            hidden: false,
            src: '',
            currentSrc: '',
            alt: '',
            textContent: '',
            parentNode: null,
            style: { overflow: '', setProperty() {}, getPropertyValue: () => '' },
            classList: {
                add: (...cs) => cs.forEach((c) => classes.add(c)),
                remove: (...cs) => cs.forEach((c) => classes.delete(c)),
                toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                contains: (c) => classes.has(c),
            },
            get inert() { return inertVal; },
            set inert(v) {
                inertVal = Boolean(v);
                if (id === 'b2Shell') orderLog.push(`inert:${inertVal}`);
            },
            appendChild(child) {
                child.parentNode = node;
                kids.push(child);
                return child;
            },
            contains(target) {
                if (!target) return false;
                let cur = target;
                while (cur) {
                    if (cur === node) return true;
                    cur = cur.parentNode;
                }
                return false;
            },
            focus() {
                activeEl = node;
                orderLog.push(`focus:${id || tag}`);
            },
            blur() {
                orderLog.push(`blur:${id || tag}`);
                if (activeEl === node) activeEl = null;
            },
            addEventListener(ev, fn) {
                (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn);
            },
            dispatch(ev, payload = {}) {
                const event = { target: node, preventDefault() {}, stopPropagation() {}, ...payload };
                for (const fn of [...(listeners.get(ev) || [])]) fn(event);
                return event;
            },
            matches(sel) {
                const s = sel.trim();
                if (s === 'img' || s === 'figure' || s === 'figcaption') return node.tagName === s.toUpperCase();
                if (s.startsWith('.')) return classes.has(s.slice(1));
                if (s.startsWith('#')) return node.id === s.slice(1);
                return false;
            },
            closest(sel) {
                let cur = node;
                while (cur) {
                    if (cur.matches(sel)) return cur;
                    cur = cur.parentNode;
                }
                return null;
            },
            querySelectorAll(selector) {
                const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
                const out = [];
                const walk = (n) => {
                    for (const c of n.children || []) {
                        if (parts.some((p) => c.matches(p))) out.push(c);
                        walk(c);
                    }
                };
                walk(node);
                return out;
            },
            querySelector(selector) { return node.querySelectorAll(selector)[0] || null; },
        };
        return node;
    };

    const docRoot = makeNode('div', { id: 'b2Root' });
    const shell = makeNode('div', { id: 'b2Shell', className: 'dep-docs-shell' });
    const contentEl = makeNode('main', { id: 'guideContent' });
    const figure = makeNode('figure');
    const figBtn = makeNode('button', { id: 'b2FigBtn', className: 'dep-guide-figure-btn' });
    const figImg = makeNode('img');
    figImg.src = '/assets/guide/shot.png';
    figImg.alt = 'Shot alt';
    figBtn.appendChild(figImg);
    figure.appendChild(figBtn);
    contentEl.appendChild(figure);
    shell.appendChild(contentEl);

    const outsideBtn = makeNode('button', { id: 'b2OutsideBtn' });
    const lb = makeNode('div', { id: 'guideLightbox' });
    lb.hidden = true;
    const lbStage = makeNode('div', { id: 'guideLbStage' });
    const lbImg = makeNode('img', { id: 'guideLbImg' });
    const lbCap = makeNode('p', { id: 'guideLbCap' });
    const lbClose = makeNode('button', { id: 'guideLbClose' });
    lbStage.appendChild(lbImg);
    lb.appendChild(lbStage);
    lb.appendChild(lbCap);
    lb.appendChild(lbClose);
    const body = makeNode('body');
    docRoot.appendChild(shell);
    docRoot.appendChild(outsideBtn);
    docRoot.appendChild(lb);
    docRoot.appendChild(body);

    class NoopBroadcastChannel {
        constructor() { this.onmessage = null; }
        postMessage() {}
        close() {}
        addEventListener() {}
        removeEventListener() {}
    }

    const mockDoc = {
        hidden: false,
        body,
        documentElement: { dataset: {}, style: { backgroundColor: '', setProperty() {}, getPropertyValue: () => '' } },
        get activeElement() { return activeEl; },
        getElementById: (id) => docRoot.querySelector(`#${id}`),
        querySelector: (sel) => docRoot.querySelector(sel),
        querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
        addEventListener() {},
        removeEventListener() {},
    };
    const mockWin = {
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
    };

    await withMockGlobals({
        document: mockDoc,
        window: mockWin,
        localStorage: makeMemoryStorage(),
        location: { search: '', hash: '', replace() {} },
        BroadcastChannel: NoopBroadcastChannel,
        fetch: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, version: '0.1.11', user: { handle: 'alice' } }) }),
    }, async () => {
        await import('../web/js/guide.js?b_setup_2=1');

        // 1. Focused descendant inside shell MUST be blurred strictly before shell.inert = true
        figBtn.focus();
        orderLog.length = 0;
        figBtn.dispatch('click');
        const blurIdx = orderLog.indexOf('blur:b2FigBtn');
        const inertIdx = orderLog.indexOf('inert:true');
        assert.notEqual(blurIdx, -1, 'Focused descendant inside shell must call activeElement.blur()');
        assert.notEqual(inertIdx, -1, 'Opening lightbox must set shell.inert = true');
        assert.ok(blurIdx < inertIdx, `activeElement.blur() must run BEFORE shell.inert = true (got ${JSON.stringify(orderLog)})`);
        assert.equal(lb.hidden, false);
        assert.equal(activeEl, lbClose);

        // Close and verify an element outside shell is NOT blurred
        lbClose.dispatch('click');
        assert.equal(lb.hidden, true);
        assert.equal(shell.inert, false);

        outsideBtn.focus();
        orderLog.length = 0;
        figBtn.dispatch('click');
        assert.equal(orderLog.includes('blur:b2OutsideBtn'), false, 'Elements outside shell must not be blurred');
        assert.equal(orderLog.includes('inert:true'), true);
    });
});

test('B-UI-2: downloadBlob appends <a download> to document.body before click, removes it, and powers world-rules-ui.js and extras.js', async () => {
    const htmlMod = await import('../web/js/html.js');
    const { openWorldRulesManager } = await import('../web/js/world-rules-ui.js');

    function makeDownloadEnv({ throwOnClick = false } = {}) {
        const ops = [];
        const timers = [];
        const createdAnchors = [];
        const createdBlobs = [];
        let nextUrlId = 1;
        const bodyChildren = new Set();

        const mockDoc = {
            hidden: false,
            getElementById: () => null,
            body: {
                appendChild(el) {
                    bodyChildren.add(el);
                    el.isConnected = true;
                    ops.push('appendChild');
                    return el;
                },
                removeChild(el) {
                    bodyChildren.delete(el);
                    el.isConnected = false;
                    ops.push('removeChild');
                    return el;
                },
            },
            createElement(tag) {
                const el = {
                    tagName: String(tag).toUpperCase(),
                    href: '',
                    download: '',
                    isConnected: false,
                    attachedAtClick: false,
                    click() {
                        el.attachedAtClick = bodyChildren.has(el);
                        ops.push('click');
                        if (throwOnClick) throw new Error('click failed');
                    },
                    remove() {
                        bodyChildren.delete(el);
                        el.isConnected = false;
                        ops.push('remove');
                    },
                };
                if (tag === 'a') createdAnchors.push(el);
                return el;
            },
        };
        const mockUrl = {
            createObjectURL(blob) {
                const url = `blob:mock-${nextUrlId++}`;
                createdBlobs.push({ url, blob });
                ops.push(`createObjectURL:${url}`);
                return url;
            },
            revokeObjectURL(url) {
                ops.push(`revokeObjectURL:${url}`);
            },
        };
        const mockSetTimeout = (fn, ms) => {
            timers.push({ fn, ms });
            return timers.length;
        };
        return { ops, timers, createdAnchors, createdBlobs, bodyChildren, mockDoc, mockUrl, mockSetTimeout };
    }

    // 1. world-rules-ui.js Export JSON must append <a> to document.body BEFORE click and remove it afterwards
    {
        const env = makeDownloadEnv();
        const wrStore = createStore({ storage: null });
        wrStore.beginSession({
            avatar: 'N.png',
            file: 'Main',
            lines: [{ chat_metadata: { depart: { title: 'Main', worldRules: { enabled: true, id: 'harbor', name: 'Harbor Pack' } } } }],
        });
        let modalSpec = null;
        const toasts = [];
        const exportListeners = [];
        const fakeBody = {
            innerHTML: '',
            contains: () => false,
            querySelector: () => null,
            querySelectorAll(sel) {
                if (sel === '#btnWrExportJson') {
                    return [{ addEventListener: (ev, fn) => { if (ev === 'click') exportListeners.push(fn); } }];
                }
                return [];
            },
        };
        await withMockGlobals({
            document: env.mockDoc,
            URL: env.mockUrl,
            setTimeout: env.mockSetTimeout,
        }, () => {
            openWorldRulesManager({
                store: wrStore,
                api: { listWorldRuleSources: async () => ({ packs: [], anchors: [], dramaticPresets: [] }) },
                toast: (m, k) => toasts.push({ m, k }),
                openModal: (spec) => { modalSpec = spec; },
                voices: {},
                onApplied: async () => ({ status: 'saved' }),
            });
            modalSpec.onMount(fakeBody);
            assert.equal(exportListeners.length, 1, '#btnWrExportJson click listener must be mounted');
            exportListeners[0]();
            modalSpec.onClose();
        });
        assert.equal(env.createdAnchors.length, 1);
        assert.equal(env.createdAnchors[0].download, 'harbor.worldpack.json');
        assert.equal(env.createdAnchors[0].attachedAtClick, true, 'world-rules-ui.js must append <a download> to document.body BEFORE a.click()');
        assert.equal(env.bodyChildren.size, 0, 'world-rules-ui.js must remove <a download> from document.body after click');
        const appendIdx = env.ops.indexOf('appendChild');
        const clickIdx = env.ops.indexOf('click');
        const removeIdx = env.ops.indexOf('remove');
        assert.ok(appendIdx >= 0 && clickIdx > appendIdx && removeIdx > clickIdx, `Expected appendChild -> click -> remove (got ${JSON.stringify(env.ops)})`);
        assert.equal(env.timers.length, 1);
        env.timers[0].fn();
        assert.equal(env.ops.at(-1), 'revokeObjectURL:blob:mock-1');
        assert.equal(toasts.at(-1)?.m, 'Exported harbor.worldpack.json');
    }

    // 2. extras.js Share/Export Download .txt must use the same body-attached download lifecycle
    {
        const env = makeDownloadEnv();
        const store = createStore({ storage: null });
        store.beginSession({
            avatar: 'N.png',
            file: 'Harbor Tale',
            lines: [
                { chat_metadata: { depart: { title: 'Harbor Tale' } } },
                { is_user: false, mes: 'The fog lifts over the quay.' },
            ],
        });
        let modalSpec = null;
        const toasts = [];
        await withMockGlobals({
            document: env.mockDoc,
            URL: env.mockUrl,
            setTimeout: env.mockSetTimeout,
            navigator: {},
        }, () => {
            const extras = createExtrasController({
                store,
                api: {},
                toast: (m, k) => toasts.push({ m, k }),
                openModal: (spec) => { modalSpec = spec; },
                closeModal: () => {},
            });
            extras.openShareModal();
            const dlBtn = modalSpec.buttons.find((b) => b.label === 'Download .txt');
            assert.ok(dlBtn);
            dlBtn.onClick();
            extras.destroy();
        });
        assert.equal(env.createdAnchors.length, 1);
        assert.equal(env.createdAnchors[0].download, 'Harbor Tale.txt');
        assert.equal(env.createdAnchors[0].attachedAtClick, true, 'extras.js must append <a download> to document.body BEFORE a.click()');
        assert.equal(env.bodyChildren.size, 0, 'extras.js must remove <a download> after click');
        assert.equal(env.timers.length, 1);
        env.timers[0].fn();
        assert.equal(env.ops.at(-1), 'revokeObjectURL:blob:mock-1');
        assert.equal(toasts.at(-1)?.m, 'Downloaded Harbor Tale.txt');
    }

    // 3. Direct downloadBlob(blob, filename) contract including cleanup when click throws
    {
        assert.equal(typeof htmlMod.downloadBlob, 'function', 'web/js/html.js must export downloadBlob');
        const env = makeDownloadEnv();
        const blob = new Blob(['hello'], { type: 'text/plain' });
        let ok = false;
        await withMockGlobals({
            document: env.mockDoc,
            URL: env.mockUrl,
            setTimeout: env.mockSetTimeout,
        }, () => {
            ok = htmlMod.downloadBlob(blob, 'sample.txt');
        });
        assert.equal(ok, true);
        assert.deepEqual(env.ops, ['createObjectURL:blob:mock-1', 'appendChild', 'click', 'remove']);
        assert.equal(env.createdAnchors[0].download, 'sample.txt');
        assert.equal(env.createdAnchors[0].attachedAtClick, true);
        env.timers[0].fn();
        assert.equal(env.ops.at(-1), 'revokeObjectURL:blob:mock-1');

        const errEnv = makeDownloadEnv({ throwOnClick: true });
        await withMockGlobals({
            document: errEnv.mockDoc,
            URL: errEnv.mockUrl,
            setTimeout: errEnv.mockSetTimeout,
        }, () => {
            assert.throws(() => htmlMod.downloadBlob(blob, 'boom.txt'), /click failed/);
        });
        assert.equal(errEnv.bodyChildren.size, 0, 'downloadBlob must clean up anchor in finally even if click throws');
        assert.equal(errEnv.timers.length, 1, 'downloadBlob must still schedule revokeObjectURL if click throws');
        errEnv.timers[0].fn();
        assert.equal(errEnv.ops.at(-1), 'revokeObjectURL:blob:mock-1');
    }
});

test('boot dedup, deferred listStories, and composer onDraftActivity speculative /predict cancel', async () => {
    const { createChromeController } = await import('../web/js/chrome.js');
    const { createRemoteSyncHandlers } = await import('../web/js/sync.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');
    const { createComposer } = await import('../web/js/composer.js');
    const { createLibrary } = await import('../web/js/library.js');

    // 1. chrome.checkRelayRecovery coalesces concurrent in-flight /api/relay/health calls and re-runs after completion
    await withMockGlobals({
        document: {
            title: '',
            activeElement: null,
            documentElement: { style: { setProperty() {} } },
            getElementById: () => null,
            addEventListener() {},
            removeEventListener() {},
        },
    }, async () => {
        let healthCalls = 0;
        let resolveHealth = null;
        const chromeStore = createStore({ storage: null });
        const chrome = createChromeController({
            els: {
                app: { dataset: {}, classList: { toggle() {} }, style: { setProperty() {} } },
                storyTitle: { textContent: '' },
                btnUndo: { disabled: false },
                btnRedo: { disabled: false },
                tryBar: { hidden: true },
                tryTurns: { textContent: '' },
                menuParentBtn: { hidden: true },
                menuDeleteForkBtn: { hidden: true },
                menuGateBtn: { hidden: true, textContent: '' },
                moreMenu: { querySelector: () => null },
                unfinishedTryBanner: { hidden: true },
                statusBanner: { hidden: true },
                statusBannerText: { textContent: '' },
                toolsSheet: { hidden: true },
                sceneSheet: { hidden: true },
                librarySheet: { hidden: true },
            },
            store: chromeStore,
            api: {
                relayHealth: () => {
                    healthCalls++;
                    return new Promise((r) => { resolveHealth = r; });
                },
            },
        });
        const r1 = chrome.checkRelayRecovery();
        const r2 = chrome.checkRelayRecovery();
        assert.strictEqual(r1, r2, 'concurrent checkRelayRecovery calls must share the in-flight promise');
        assert.equal(healthCalls, 1, 'concurrent checkRelayRecovery must issue only 1 relayHealth request');
        resolveHealth({ ok: true });
        await Promise.all([r1, r2]);
        const r3 = chrome.checkRelayRecovery();
        assert.equal(healthCalls, 2, 'subsequent checkRelayRecovery after completion must fire a fresh request');
        resolveHealth({ ok: true });
        await r3;
    });

    // 2. sync.refreshNameBreakers deduplicates concurrent identical requests & sessionFlow.openStory fires it once (and skips listTries when knownTries passed)
    const sfStore = createStore({ storage: null });
    let nbCalls = 0;
    let resolveNb = null;
    let listTriesCalls = 0;
    const sfApi = {
        loadStory: async () => ({
            lines: [
                { chat_metadata: { book: 'Chat Book Harbor', depart: { title: 'Harbor', playerName: 'Alex' } } },
                { is_user: false, mes: 'Lanterns sway.' },
            ],
            stamp: 'st-1',
        }),
        loadBook: async () => ({
            data: { entries: { 0: { uid: 0, comment: 'Mira', depart_type: 'character' } } },
            stamp: 'b-1',
        }),
        listTries: async () => { listTriesCalls++; return []; },
        pendingTurn: async () => null,
        nameBreakers: ({ names }) => {
            nbCalls++;
            return new Promise((r) => { resolveNb = () => r({ breakers: names.map(() => 1) }); });
        },
    };
    const remoteSync = createRemoteSyncHandlers({
        store: sfStore,
        api: sfApi,
        persistence: { isSaving: () => false, settingsSaveSeq: () => 0 },
        storyScrollEl: { scrollHeight: 0, scrollTop: 0, clientHeight: 0 },
        applyAppearance() {},
        cancelBackgroundWork() {},
        getDeps: () => ({ tools: { render() {} }, sceneDrawer: { render() {} } }),
    });
    const flow = createSessionFlow(makeSessionFlowOptions({
        store: sfStore,
        api: sfApi,
        refreshNameBreakers: remoteSync.refreshNameBreakers,
        loadExtraBooks: remoteSync.loadExtraBooksForSession,
    }));
    const opened = await flow.openStory('Depart Narrator.png', 'Harbor', { knownTries: [] });
    assert.equal(opened, true);
    assert.equal(listTriesCalls, 0, 'openStory with knownTries must not call api.listTries again');
    assert.equal(nbCalls, 1, 'openStory must call nameBreakers once (not prematurely inside loadExtraBooks)');
    // Concurrent refreshNameBreakers while first is still in flight coalesces cleanly
    const nbExtra = remoteSync.refreshNameBreakers();
    assert.equal(nbCalls, 1, 'concurrent refreshNameBreakers with identical key must coalesce');
    resolveNb();
    await nbExtra;
    assert.equal(sfStore.state.session.nameBreakers.length, 3);

    // 3. Deferred listStories: Library opens fresh with api.listStories() when cold-booted without it
    let libListCalls = 0;
    const libStore = createStore({ storage: null });
    const libResults = { innerHTML: '' };
    const libSearch = { value: '', addEventListener() {} };
    const libBody = {
        innerHTML: '',
        addEventListener() {},
        querySelector: (sel) => (sel === '#libResults' ? libResults : (sel === '#libSearchInput' ? libSearch : null)),
        querySelectorAll: () => [],
    };
    const lib = createLibrary({
        sheetEl: { hidden: true, querySelector: () => null },
        titleEl: { textContent: '' },
        bodyEl: libBody,
        store: libStore,
        api: {
            listStories: async () => {
                libListCalls++;
                return {
                    characters: [{ avatar: 'Depart Narrator.png', name: 'Depart Narrator' }],
                    tries: [],
                    stories: [{ avatar: 'Depart Narrator.png', file: 'Harbor', title: 'Harbor', preview: 'Rain.', characterName: 'Narrator', count: 2, mtime: 100 }],
                };
            },
        },
        toast: () => {},
    });
    assert.equal(libStore.state.characters.length, 0);
    await lib.open('list');
    assert.equal(libListCalls, 1, 'opening Library must fetch /api/stories');
    assert.equal(libStore.state.characters.length, 1);
    assert.match(libResults.innerHTML, /Harbor/);
    await lib.refresh();
    assert.equal(libListCalls, 2, 'library.refresh must stay fresh on SSE or local mutations');

    // 4. Composer open() and input cancel active speculative /predict immediately (Continue does not)
    let clock = 1000;
    const predCalls = [];
    const owner = { generation: 1, avatar: 'Depart Narrator.png', file: 'Harbor', tryId: '' };
    const compStore = createStore({ storage: null });
    compStore.beginSession({
        avatar: owner.avatar,
        file: owner.file,
        lines: [{ chat_metadata: { depart: { title: 'Harbor' } } }, { is_user: false, mes: 'Fog rolls in.' }],
    });
    owner.generation = compStore.state.session.generation;
    const buf = createContinueBuffer({
        send: async (sub, body, signal) => {
            predCalls.push({ sub, body, signal });
            return { status: 202 };
        },
        device: 'dev-boot-test',
        sameStory: (o) => !!(o && compStore.state.session.generation === o.generation && compStore.state.session.file === o.file),
        now: () => clock,
        makeKey: () => `pk-${predCalls.length + 1}`,
    });
    const armPrediction = async (afterId) => {
        const s1 = new AbortController().signal;
        buf.bind(s1, owner);
        clock += 500;
        buf.completed(afterId, owner, s1, false, 'normal');
        clock += 1000;
        const s2 = new AbortController().signal;
        buf.bind(s2, owner);
        clock += 500;
        buf.completed(afterId + 1, owner, s2, false, 'normal');
        clock += 7000;
        await buf.prepare(async () => ({
            depart_prompt_token: 'tok-p',
            depart_chat: owner.file,
            depart_avatar: owner.avatar,
            depart_try_id: '',
            api_type: 'koboldcpp',
        }), () => true, 2);
    };

    const compEls = makeComposerEls();
    let continueCount = 0;
    const comp = createComposer({
        els: compEls,
        store: compStore,
        viewport: { sync() {}, isKeyboardOpen: () => false },
        onContinue: () => { continueCount++; },
        onDraftActivity: () => buf.cancel(),
    });
    await armPrediction(1);
    assert.equal(predCalls.at(-1)?.sub, '/predict');

    // Clicking resting-bar Continue must NOT cancel speculative prediction
    compEls.btnContinue.dispatch('click');
    assert.equal(continueCount, 1);
    assert.equal(predCalls.filter(c => c.sub === '/predict/cancel').length, 0);

    // Opening composer cancels speculative prediction immediately
    comp.open(true);
    assert.equal(predCalls.filter(c => c.sub === '/predict/cancel').length, 1, 'composer.open must cancel active /predict immediately');

    // Typing input while composer is open also cancels an active prediction immediately
    await armPrediction(10);
    assert.equal(predCalls.at(-1)?.sub, '/predict');
    compEls.input.value = 'Look around';
    compEls.input.dispatch('input');
    assert.equal(predCalls.filter(c => c.sub === '/predict/cancel').length, 2, 'composer input must cancel active /predict immediately');
    comp.close();

    // 5. Structural wiring check on web/js/app.js boot path
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const appSrc = fs.readFileSync(path.join(rootDir, 'web', 'js', 'app.js'), 'utf8');
    assert.match(appSrc, /onDraftActivity:\s*\(\)\s*=>\s*continueBuf\.cancel\(\)/, 'app.js must wire onDraftActivity to continueBuf.cancel()');
    assert.match(appSrc, /api\.pingNoRetry\(\)/, 'app.js must run pingNoRetry in parallel with checkGate');
    assert.match(appSrc, /api\.listTries\(\)/, 'app.js must use lightweight listTries on remembered-story boot');
    const bootSrc = appSrc.slice(appSrc.indexOf('async function boot()'));
    assert.equal(bootSrc.includes('refreshImageModels'), false, 'boot() must not duplicate painter.refreshImageModels()');
    assert.equal(bootSrc.includes('checkRelayRecovery'), false, 'boot() must not duplicate chrome.checkRelayRecovery()');
});

test('Part 0: continuityBank drops stale off-topic scene-only personal facts while preserving move, topic, recent, and manual invariants', async () => {
    const baseState = {
        memories: [
            {
                id: 'm1',
                from: 0,
                to: 10,
                text: 'Earlier at the outer dock, Bram suspected smugglers hid a cipher ledger.',
                changes: [
                    { subject: 'Bram', field: 'unaware', topic: 'cipher ledger', value: 'does not know the ferryman hid it' },
                    { subject: 'Bram', field: 'belief', topic: 'marsh raiders', value: 'thinks marsh raiders are watching the cove' },
                    { subject: 'Bram', field: 'goal', value: 'confront the marsh raiders at dusk' },
                    { subject: 'Bram', field: 'condition', value: 'splinted left wrist' },
                ],
            },
            {
                id: 'm2',
                from: 11,
                to: 45,
                text: 'They moved inland to the boathouse.',
                changes: [
                    { subject: 'Bram', field: 'knowledge', topic: 'kettle', value: 'knows the brass kettle leaks at the spout' },
                ],
            },
        ],
        factEdits: [
            { subject: 'Bram', field: 'goal', value: 'keep the harbour lantern lit', at: 5, manual: true },
        ],
    };

    // 1. Stale off-topic scene-only personal facts dropped even when windowStart (before) === 0
    const calm = continuityBank(baseState, 0, '', 'Rain patters on the roof. Bram pours tea quietly.', '', selectMemories, 450, 'Traveler');
    assert.equal(calm.body.includes('marsh raiders'), false, 'stale off-topic scene-only belief must be dropped');
    assert.equal(calm.body.includes('cipher ledger'), false, 'stale off-topic scene-only unaware row must be dropped');
    assert.equal(calm.body.includes('confront the marsh raiders'), false, 'stale unpinned scene-only goal must be dropped');
    assert.equal(calm.body.includes('keep the harbour lantern lit'), true, 'manual pinned goal must be kept at any age');
    assert.equal(calm.body.includes('brass kettle leaks'), true, 'recent scene-only personal fact (within 20 passages) must be kept');
    assert.equal(calm.body.includes('splinted left wrist'), true, 'non-personal physical condition must stay active');
    assert.match(calm.body, /Background goals do not require immediate action or conflict/);

    // 2. Same stale unaware row kept immediately when its topic appears in recent scene (relevance = 2)
    const sceneTopic = continuityBank(baseState, 0, '', 'Bram glances at the cipher ledger on the table.', '', selectMemories, 450, 'Traveler');
    assert.equal(sceneTopic.body.includes('cipher ledger'), true, 'stale unaware row must stay protected when topic is in recent scene');

    // 3. Same stale unaware row kept when topic appears in player move (bystander-privacy, relevance = 10)
    const moveTopic = continuityBank(baseState, 0, '', 'Bram sits by the stove.', '> You mention the cipher ledger.', selectMemories, 450, 'Traveler');
    assert.equal(moveTopic.body.includes('cipher ledger'), true, 'stale unaware row must stay protected when topic is in player move');

    // 4. Stale personal fact kept when player directly addresses the character in focus (priority = 4)
    const moveSubject = continuityBank(baseState, 0, '', 'Rain patters.', '> You ask Bram what still worries him.', selectMemories, 450, 'Traveler');
    assert.equal(moveSubject.body.includes('marsh raiders'), true, 'move-matched character facts remain available when player asks directly');

    // 5. Quiet beats win over ambiguous suspense cues ("holds her breath") and Continue uses calm wording
    const quietTurn = sceneForTurn([
        { is_user: false, mes: 'Mara leans in close and holds her breath, her hand resting lightly over yours.' },
    ], 'normal');
    const quietGuide = sceneGuidance(quietTurn);
    assert.match(quietGuide, /Avoid a new interruption/);
    assert.equal(quietGuide.includes('sharpen the uncertainty'), false, 'quiet cues must beat suspense on holds her breath');
    assert.match(quietGuide, /No new interruption\./);
    assert.equal(quietGuide.includes('Show one new, concrete action or discovery'), false);

    // 6. Prompt-level buildStoryRequest validation on calm scene + stale depth-1 threats + Continue
    const built = await buildStoryRequest({
        chat: [
            { is_user: false, mes: 'Rain patters on the slate roof. Bram sets two mugs down by the hearth.' },
        ],
        chatMetadata: {
            depart: {
                playerName: 'Traveler',
                memories: [
                    {
                        id: 'old',
                        from: 0,
                        to: 8,
                        text: 'Old patrol note.',
                        changes: [
                            { subject: 'Bram', field: 'belief', topic: 'outer reef', value: 'believes raiders hide at the outer reef' },
                            { subject: 'Bram', field: 'goal', value: 'ambush the patrol on the outer reef' },
                        ],
                    },
                    {
                        id: 'recent',
                        from: 9,
                        to: 48,
                        text: 'They settled in at the boathouse for the night.',
                        changes: [],
                    },
                ],
                factEdits: [],
            },
        },
        generationType: 'normal',
        maxContext: 8192,
        maxTokens: 300,
        settings: { rulesEnabled: true, memoryEnabled: true, length: 'auto', turnReminder: true },
        modelName: 'test-model',
        apiType: 'koboldcpp',
        countTokens: (t) => Math.ceil(String(t || '').length / 4),
    });
    const fullPrompt = String(built.params?.prompt || '');
    assert.equal(fullPrompt.includes('outer reef'), false, 'assembled Continue prompt must omit stale off-topic depth-1 threats');
    assert.equal(fullPrompt.includes('Show one new, concrete action or discovery'), false, 'assembled Continue prompt must not force external disruptions');
    assert.match(fullPrompt, /No new interruption\./);
});

test('Option B: Ideas Events prompt/parser, spoiler-safe helper payload, and zero-GPU bottom nudge lifecycle', async () => {
    // 1. ideasPrompt + parseMoves support Peril / Twist / Surprise -> Cue without prefix
    const evPrompt = ideasPrompt(false, { kind: 'events', avoid: ['A lantern cracks in the wind'] });
    assert.match(evPrompt, /Peril \|, Twist \|, or Surprise \|/);
    assert.match(evPrompt, /Avoid repeating: A lantern cracks in the wind\./);

    const parsed = parseMoves([
        'Peril | A plank gives way under the supply cart on the outer pier.',
        'Twist | The harbour ledger seal turns out to be counterfeit.',
        'Surprise | A lantern skiff hails from the fog with fresh provisions.',
    ].join('\n'));
    assert.deepEqual(parsed, [
        { mode: 'cue', tag: 'Peril', text: 'A plank gives way under the supply cart on the outer pier.' },
        { mode: 'cue', tag: 'Twist', text: 'The harbour ledger seal turns out to be counterfeit.' },
        { mode: 'cue', tag: 'Surprise', text: 'A lantern skiff hails from the fog with fresh provisions.' },
    ]);

    // 2. turnRunner.requestIdeas sends creative:true and public-only context (never private facts)
    const helperCalls = [];
    const trStore = createStore({ storage: null });
    trStore.beginSession({
        avatar: 'Depart Narrator.png',
        file: 'Harbor',
        lines: [
            {
                chat_metadata: {
                    depart: {
                        essentials: 'Coastal watch station.',
                        storySummary: 'A quiet night by the pier.',
                        memories: [{
                            id: 'm1',
                            from: 0,
                            to: 2,
                            text: 'Secret plot.',
                            changes: [{ subject: 'Bram', field: 'knowledge', topic: 'secret key', value: 'Bram secretly stole the vault key' }],
                        }],
                    },
                },
            },
            { is_user: false, mes: 'Rain steadies against the slate roof.' },
        ],
    });
    const trOpts = makeTurnRunnerOptions({
        store: trStore,
        api: {
            helper: async (payload) => {
                helperCalls.push(payload);
                return { text: 'Twist | The brass bell rings once on its own.' };
            },
        },
    });
    const tr = createTurnRunner(trOpts);
    const evItems = await tr.requestIdeas({ kind: 'events', avoid: ['Old event'] });
    assert.equal(helperCalls.length, 1);
    assert.equal(helperCalls[0].creative, true);
    assert.equal(helperCalls[0].priority, 'fg');
    assert.match(helperCalls[0].systemPrompt, /Coastal watch station/);
    assert.match(helperCalls[0].systemPrompt, /Story so far: A quiet night by the pier/);
    assert.equal(helperCalls[0].systemPrompt.includes('stole the vault key'), false, 'requestIdeas must never leak private continuity facts');
    assert.equal(helperCalls[0].prompt.includes('stole the vault key'), false, 'requestIdeas prompt must never leak private continuity facts');
    assert.equal(evItems[0]?.tag, 'Twist');
    assert.equal(evItems[0]?.mode, 'cue');

    // 3. Composer Option B nudge, keyboard-down openEvents, snooze, draft suppression, Cue prefill, and Try isolation
    const { createComposer } = await import('../web/js/composer.js');
    await withMockGlobals({ document: { activeElement: null, addEventListener() {} } }, async () => {
        const storage = makeMemoryStorage();
        const store = createStore({ storage });
        const makeLines = (narratorCount, { lastDirection = false } = {}) => {
            const lines = [{ chat_metadata: { depart: { title: 'Harbor' } } }];
            for (let i = 1; i <= narratorCount; i++) {
                if (i > 1) {
                    lines.push({
                        is_user: true,
                        mes: (lastDirection && i === narratorCount) ? '[Direction: A bell rings.]' : `> You step forward (${i}).`,
                        extra: { depart: (lastDirection && i === narratorCount) ? 'direction' : 'action' },
                    });
                }
                lines.push({ is_user: false, mes: `Passage ${i}.`, swipes: [`Passage ${i}.`] });
            }
            return lines;
        };
        store.beginSession({ avatar: 'Depart Narrator.png', file: 'Harbor', lines: makeLines(4) });
        const els = makeComposerEls();
        let focusCalls = 0;
        let draftCancelCalls = 0;
        let offerShownCalls = 0;
        els.input.focus = () => { focusCalls++; };
        const ideaRequests = [];
        const submitted = [];
        const comp = createComposer({
            els,
            store,
            viewport: { sync() {}, isKeyboardOpen: () => false },
            onSubmit: (payload) => { submitted.push(payload); },
            onDraftActivity: () => { draftCancelCalls++; },
            onOfferShown: () => { offerShownCalls++; },
            onRequestIdeas: async (req) => {
                ideaRequests.push(req);
                if (req?.kind === 'events') {
                    return [
                        { mode: 'cue', tag: 'Peril', text: 'A plank gives way under the cart.' },
                        { mode: 'cue', tag: 'Twist', text: 'The ledger seal is counterfeit.' },
                    ];
                }
                return [{ mode: 'do', text: 'Check the rope lashings' }];
            },
        });

        // Default eventOffers is false -> hidden even on narratorCount 4
        comp.render();
        assert.equal(store.activeSettings().eventOffers, false);
        assert.equal(els.eventOffer.hidden, true);

        // Enable eventOffers -> visible on turn 4, calls onOfferShown once
        store.updateSetting('eventOffers', true);
        comp.render();
        assert.equal(els.eventOffer.hidden, false);
        assert.equal(offerShownCalls, 1);

        // Suppressed when unsent draft exists
        store.state.draftText = 'Half typed';
        comp.render();
        assert.equal(els.eventOffer.hidden, true);
        store.state.draftText = '';
        els.input.value = '';
        comp.render();
        assert.equal(els.eventOffer.hidden, false);

        // Regression: [Direction: ...] resets cadence; 4 subsequent Continue passages MUST show the nudge!
        const dirThenContinues = [
            { chat_metadata: { depart: { title: 'Harbor' } } },
            { is_user: false, mes: 'Opening.', swipes: ['Opening.'] },
            { is_user: true, mes: '[Direction: A bell rings.]', extra: { depart: 'direction' } },
            { is_user: false, mes: 'Reply to direction.', swipes: ['Reply to direction.'] },
        ];
        store.state.session.lines = [...dirThenContinues];
        comp.render();
        assert.equal(els.eventOffer.hidden, true, 'hidden on immediate reply to [Direction: ...]');
        for (let c = 1; c <= 4; c++) {
            dirThenContinues.push({ is_user: false, mes: `Continue ${c}.`, swipes: [`Continue ${c}.`] });
            store.state.session.lines = [...dirThenContinues];
            comp.render();
            assert.equal(els.eventOffer.hidden, c < 4, `Continue #${c} after direction must ${c < 4 ? 'hide' : 'show'} nudge`);
        }

        // Restore 4-passage story for nudge/tray interaction checks
        store.state.session.lines = makeLines(4);
        comp.render();
        assert.equal(els.eventOffer.hidden, false);

        // Tap [Events] on nudge -> opens stacked tray inside composer (hides inputWrap, keeps keyboard down), cancels /predict
        els.btnEventOfferOpen.click();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(store.state.composerOpen, true);
        assert.equal(focusCalls, 0, 'nudge [Events] must open composer without popping iOS keyboard');
        assert.equal(draftCancelCalls, 1, 'nudge [Events] must cancel speculative /predict');
        assert.equal(els.eventOffer.hidden, true);
        assert.equal(els.ideasTray.hidden, false, 'stacked Ideas tray must be visible');
        assert.equal(els.inputWrap.hidden, true, 'typing box must hide while picking from stacked tray');
        assert.equal(ideaRequests.length, 1);
        assert.equal(ideaRequests[0].kind, 'events');
        assert.match(els.stripBody.innerHTML, /data-idea-kind="events"[^>]*aria-pressed="true"/);
        assert.match(els.stripBody.innerHTML, /data-strip-act="ideas-refresh"/);
        assert.match(els.ideasTray.innerHTML, /dep-idea-card is-peril/);
        assert.match(els.ideasTray.innerHTML, /Tap to play, hold to edit/);

        // Tap [New] reroll button -> fetches fresh events with avoid: seenEvents
        els.stripBody.dispatch('click', {
            target: { closest: () => ({ dataset: { stripAct: 'ideas-refresh' } }) },
        });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(ideaRequests.length, 2);
        assert.equal(ideaRequests[1].refresh, true);
        assert.deepEqual(ideaRequests[1].avoid, [
            'A plank gives way under the cart.',
            'The ledger seal is counterfeit.',
        ]);

        // Closing without picking a card must NOT re-show the nudge on the same passage (snoozeUntil = 5)
        comp.close();
        assert.equal(els.eventOffer.hidden, true);
        assert.equal(els.ideasTray.hidden, true);
        assert.equal(els.inputWrap.hidden, false);

        // Short tap on an Event card -> plays immediately via onSubmit({ mode: 'direct' })
        comp.openEvents();
        await Promise.resolve();
        await Promise.resolve();
        const perilTarget = { closest: () => ({ dataset: { idea: 'A plank gives way under the cart.', ideaMode: 'cue' } }) };
        els.ideasTray.dispatch('click', { target: perilTarget });
        assert.equal(submitted.length, 1);
        assert.deepEqual(submitted[0], {
            mode: 'direct',
            text: 'A plank gives way under the cart.',
            tone: '',
            exchange: '',
        });
        assert.equal(store.state.composerOpen, false, 'short tap submits and closes composer');

        // Long press (420ms hold) on an Event card -> edits in Cue (Guide) with focus, suppresses trailing click
        store.state.cueExact = true;
        comp.openEvents();
        await Promise.resolve();
        await Promise.resolve();
        els.ideasTray.dispatch('pointerdown', { button: 0, clientX: 100, clientY: 200, target: perilTarget });
        await new Promise(r => setTimeout(r, 450));
        els.ideasTray.dispatch('pointerup', { target: perilTarget });
        els.ideasTray.dispatch('click', { target: perilTarget });
        assert.equal(submitted.length, 1, 'long press must NOT submit on trailing click');
        assert.equal(store.activeSettings().mode, 'cue');
        assert.equal(store.state.cueExact, false, 'long-pressing an Event card must force Guide mode (cueExact = false)');
        assert.equal(els.input.value, 'A plank gives way under the cart.');
        assert.equal(els.ideasTray.hidden, true);
        assert.equal(els.inputWrap.hidden, false);
        assert.equal(focusCalls, 1, 'long press focuses composer input for editing');

        // Contextmenu (right-click) on a card also opens edit without submitting
        store.clearDraft();
        els.input.value = '';
        comp.openEvents();
        await Promise.resolve();
        await Promise.resolve();
        let prevented = false;
        els.ideasTray.dispatch('contextmenu', {
            target: { closest: () => ({ dataset: { idea: 'The ledger seal is counterfeit.', ideaMode: 'cue' } }) },
            preventDefault: () => { prevented = true; },
        });
        assert.equal(prevented, true);
        assert.equal(submitted.length, 1);
        assert.equal(els.input.value, 'The ledger seal is counterfeit.');
        assert.equal(focusCalls, 2);
        store.clearDraft();
        els.input.value = '';
        comp.close();

        // Turn 8 becomes eligible again -> tap [x] to snooze 8 turns (hidden on 8 & 12, re-appears on 16)
        store.state.session.lines = makeLines(8);
        comp.render();
        assert.equal(els.eventOffer.hidden, false);
        els.btnEventOfferDismiss.click();
        assert.equal(els.eventOffer.hidden, true);
        store.state.session.lines = makeLines(12);
        comp.render();
        assert.equal(els.eventOffer.hidden, true, 'dismiss snooze must last 8 narrator turns');
        store.state.session.lines = makeLines(16);
        comp.render();
        assert.equal(els.eventOffer.hidden, false, 'offer resumes after 8-turn snooze');

        // Undo back to turn 15 hides offer immediately
        store.state.session.lines = makeLines(15);
        comp.render();
        assert.equal(els.eventOffer.hidden, true);

        // Try isolation: toggling eventOffers during a Try only writes to trySettingsOverlay, never saved settings
        store.beginSession({ avatar: 'Depart Narrator.png', file: 'Try1', tryId: 'try-events-1', lines: makeLines(4) });
        store.updateSetting('eventOffers', false);
        assert.equal(store.activeSettings().eventOffers, false);
        assert.equal(store.state.settings.eventOffers, true, 'Try toggle must not mutate persisted settings');
    });
});

test('Wave 1 T1-7: transactLines eliminates duplicate structuredClone while preserving rollback and undo isolation', async () => {
    const { transactLines } = await import('../web/js/persistence.js');
    const store = createStore({ storage: makeMemoryStorage() });
    store.beginSession({
        avatar: 'Guide.png',
        file: 'CloneStory',
        lines: [
            { chat_metadata: { depart: { title: 'CloneStory' } } },
            { is_user: false, mes: 'Original passage one.' },
            { is_user: true, mes: '> You look around.' },
        ],
    });

    const origClone = globalThis.structuredClone;
    let cloneCalls = 0;
    let failPersist = false;
    await withMockGlobals({
        structuredClone: (val) => {
            cloneCalls++;
            return origClone(val);
        },
    }, async () => {
        // 1. Successful commit: clones curSession.lines ONCE (reused for undoStack), zero aliasing!
        const resOk = await transactLines(
            store,
            async () => (failPersist ? { ok: false, error: 'disk full' } : { ok: true }),
            (cur) => {
                cur.lines[1].mes = 'Mutated passage one.';
                cur.lines.push({ is_user: false, mes: 'New reply.' });
            },
            { undoSnapshot: true },
        );
        assert.equal(resOk.status, 'saved');
        assert.equal(cloneCalls, 1, 'T1-7: transactLines with undoSnapshot must clone lines ONCE, not twice');
        assert.equal(store.state.session.undoStack.length, 1);
        assert.equal(store.state.session.undoStack[0].messages[0].mes, 'Original passage one.');
        assert.notEqual(store.state.session.undoStack[0].messages[0], store.state.session.lines[1], 'undo snapshot must not alias live lines');

        // 2. Failed persist: restores both lines and undoStack cleanly with zero stale push
        cloneCalls = 0;
        failPersist = true;
        const resFail = await transactLines(
            store,
            async () => { throw new Error('save failed'); },
            (cur) => {
                cur.lines[1].mes = 'Should be rolled back.';
            },
            { undoSnapshot: true },
        );
        assert.equal(resFail.status, 'error');
        assert.equal(cloneCalls, 1);
        assert.equal(store.state.session.lines[1].mes, 'Mutated passage one.');
        assert.equal(store.state.session.undoStack.length, 1, 'Failed transactLines must roll back undoStack');
        assert.equal(store.state.session.undoStack[0].messages[0].mes, 'Original passage one.');
    });
});

test('Wave 2 T2-2, T2-8, T2-9, T2-10 (frontend): memoized suggestions, layout/CSS/renderPassage trims, O(1) scans, lazy plot picker, sync echo guard, voice dedup & depth-2 prefetch', async () => {
    const { createRenderer } = await import('../web/js/render.js');
    const { createPassageActions } = await import('../web/js/passage-actions.js');
    const { createSceneDrawer } = await import('../web/js/scene-drawer.js');
    const { createSyncController } = await import('../web/js/sync.js');
    const { renderPlotTab } = await import('../web/js/tools-plot.js');
    const { renderAiTab } = await import('../web/js/tools-ai.js');
    const { createSessionFlow } = await import('../web/js/session-flow.js');

    // 1. T2-2: getSuggestedCards memoizes repeat calls and invalidates on message/card/dismiss changes
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'MemoStory',
            stamp: 'st-1',
            bookStamp: 'bk-1',
            lines: [
                { chat_metadata: { depart: { title: 'MemoStory', memories: [], factEdits: [], dismissedSuggestions: [] } } },
                { is_user: false, mes: 'Near the wharf, Bramwell opens the brass ledger.' },
                { is_user: false, mes: 'Later that evening, Bramwell counts the crates again.' },
                { is_user: false, mes: 'Down by the pier, Bramwell nods toward the lantern.' },
                { is_user: false, mes: 'At last, Bramwell locks the stone shed.' },
            ],
        });
        const cont = createContinuityController({
            store,
            persistStory: async () => ({ ok: true }),
            persistBook: async () => ({ ok: true }),
            runFaithfulHelper: async () => '',
            toast: () => {},
            reportEvent: () => {},
        });
        const first = cont.getSuggestedCards(6);
        const second = cont.getSuggestedCards(6);
        assert.strictEqual(second, first, 'T2-2: unchanged call must return exact memoized array');
        assert.ok(first.some(x => x.name === 'Bramwell'));
        store.state.session.bookData.entries[0] = { uid: 0, comment: 'Bramwell', key: ['Bramwell'] };
        const afterCard = cont.getSuggestedCards(6);
        assert.notStrictEqual(afterCard, first, 'T2-2: adding a card must invalidate suggestion cache');
        assert.equal(afterCard.some(x => x.name === 'Bramwell'), false);

        // Playtest regression: editing an OLDER passage via transactLines invalidates getSuggestedCards immediately before persist updates stamp
        const { transactLines } = await import('../web/js/persistence.js');
        let observedDuringMutate = null;
        await transactLines(
            store,
            async () => ({ ok: true }),
            (cur) => {
                cur.lines[1].mes = 'Near the wharf, Aldric opens the brass ledger.';
                cur.lines[2].mes = 'Later that evening, Aldric counts the crates again.';
                cur.lines[3].mes = 'Down by the pier, Aldric nods toward the lantern.';
            },
            {
                undoSnapshot: true,
                onMutated: () => { observedDuringMutate = cont.getSuggestedCards(6); },
            },
        );
        assert.ok(observedDuringMutate.some(x => x.name === 'Aldric'), 'T2-2: older-passage edit must invalidate suggestion cache synchronously via linesRev');
        store.undo();
        assert.equal(cont.getSuggestedCards(6).some(x => x.name === 'Aldric'), false, 'T2-2: undo must invalidate suggestion cache via linesRev');
    }

    // 2. T2-8a: live-reveal flushNow batches onProgress to 1 call instead of N per-word calls
    {
        let progressCalls = 0;
        const makeDomNode = (tag) => ({
            tagName: String(tag).toUpperCase(),
            className: '',
            textContent: '',
            children: [],
            appendChild(c) { this.children.push(c); return c; },
            querySelector: () => null,
            remove() {},
        });
        await withMockGlobals({
            document: {
                createElement: (t) => makeDomNode(t),
                createTextNode: (s) => ({ nodeType: 3, textContent: s }),
            },
            performance: { now: () => 1000 },
            requestAnimationFrame: () => 1,
            cancelAnimationFrame: () => {},
        }, () => {
            const container = makeDomNode('div');
            const rev = createLiveReveal({
                container,
                mode: 'words',
                onProgress: () => { progressCalls++; },
            });
            rev.update('One two three four five six seven eight.', false);
            assert.equal(progressCalls, 0);
            rev.flushNow();
            assert.equal(progressCalls, 1, 'T2-8: flushNow must batch onProgress to a single call');
            rev.destroy();
        });
    }

    // 3. T2-8b: viewport applyVar skips setProperty when current inline value matches
    {
        const appVars = new Map();
        const rootVars = new Map();
        let setCalls = 0;
        const mkStyle = (m) => ({
            getPropertyValue: (k) => m.get(k) || '',
            setProperty: (k, v) => { setCalls++; m.set(k, String(v)); },
        });
        const appEl = { style: mkStyle(appVars), classList: { toggle() {} }, dataset: {}, querySelector: () => null };
        const doc = {
            documentElement: { style: mkStyle(rootVars) },
            addEventListener() {},
            removeEventListener() {},
            activeElement: null,
        };
        const win = {
            innerHeight: 844,
            innerWidth: 390,
            visualViewport: { height: 844, offsetTop: 0, addEventListener() {}, removeEventListener() {} },
            matchMedia: () => ({ matches: false }),
            addEventListener() {},
            removeEventListener() {},
            setTimeout: () => 1,
            clearTimeout() {},
        };
        const vp = bindViewport({ appEl, win: { ...win, document: doc }, storage: null });
        const afterInit = setCalls;
        assert.ok(afterInit > 0);
        vp.sync();
        assert.equal(setCalls, afterInit, 'T2-8: no-op viewport.sync() must not rewrite unchanged CSS variables');
        vp.destroy();
    }

    // 4. T2-8c & T2-8d: render.js toggles .is-older on idx < messagesLen - 30; passage-actions uses renderPassage(idx)
    {
        const mkNode = (tag) => {
            const kids = [];
            const classes = new Set();
            const n = {
                tagName: String(tag).toUpperCase(),
                children: kids,
                dataset: {},
                className: '',
                innerHTML: '',
                textContent: '',
                hidden: false,
                parentNode: null,
                get lastElementChild() { return kids.at(-1) || null; },
                classList: {
                    add: (...c) => c.forEach(x => classes.add(x)),
                    remove: (...c) => c.forEach(x => classes.delete(x)),
                    toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                    contains: (c) => classes.has(c),
                },
                setAttribute() {},
                insertBefore(child, ref) {
                    const prev = kids.indexOf(child);
                    if (prev >= 0) kids.splice(prev, 1);
                    const at = ref ? kids.indexOf(ref) : -1;
                    if (at >= 0) kids.splice(at, 0, child);
                    else kids.push(child);
                    child.parentNode = n;
                    return child;
                },
                appendChild(child) { return n.insertBefore(child, null); },
                remove() {
                    if (!n.parentNode) return;
                    const idx = n.parentNode.children.indexOf(n);
                    if (idx >= 0) n.parentNode.children.splice(idx, 1);
                    n.parentNode = null;
                },
                addEventListener() {},
                querySelector: () => null,
                closest: () => null,
            };
            return n;
        };
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'OlderStory',
            lines: [
                { chat_metadata: { depart: { title: 'OlderStory', bookmarks: [] } } },
                ...Array.from({ length: 35 }, (_, i) => ({
                    is_user: false,
                    mes: `Passage ${i}`,
                    swipes: [`Passage ${i}`, `Alt ${i}`],
                    swipe_id: 0,
                })),
            ],
        });
        const listEl = mkNode('div');
        await withMockGlobals({
            document: { hidden: false, createElement: (t) => mkNode(t), getElementById: () => null },
            window: { addEventListener() {}, removeEventListener() {} },
        }, () => {
            const renderer = createRenderer({ listEl, scrollEl: null, emptyEl: { hidden: false, closest: () => null }, latestBtn: null, store });
            renderer.render();
            assert.equal(listEl.children[0].classList.contains('is-older'), true, 'T2-8: idx 0 of 35 must have .is-older');
            assert.equal(listEl.children[4].classList.contains('is-older'), true, 'T2-8: idx 4 of 35 must have .is-older');
            assert.equal(listEl.children[5].classList.contains('is-older'), false, 'T2-8: idx 5 of 35 (latest 30) must NOT have .is-older');
            assert.equal(listEl.children[34].classList.contains('is-older'), false);
        });

        // passage-actions calls renderPassage(idx) instead of full render()
        let fullRenders = 0;
        const singlePassages = [];
        const actions = createPassageActions({
            store,
            toast: () => {},
            openModal: () => {},
            closeModal: () => {},
            persistCurrentStory: async () => ({ ok: true }),
            getDeps: () => ({
                renderer: {
                    render: () => { fullRenders++; },
                    renderPassage: (idx) => { singlePassages.push(idx); },
                },
                sceneDrawer: { render: () => {} },
            }),
        });
        await actions.switchPassageVersion(34, 1);
        await actions.toggleBookmark(34);
        assert.equal(fullRenders, 0, 'T2-8: switchPassageVersion and toggleBookmark must NOT run full renderer.render()');
        assert.deepEqual(singlePassages, [34, 34], 'T2-8: must update only the single affected passage');
    }

    // 5. T2-9: scene-drawer preserves innerHTML on passage append; sync suppresses extraBooksData echo; tools-plot defers picker; session-flow passes preloaded
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({
            avatar: 'Guide.png',
            file: 'DrawerStory',
            bookStamp: 'main-1',
            lines: [
                { chat_metadata: { depart: { title: 'DrawerStory', recap: 'A misty harbor.' } } },
                { is_user: false, mes: 'Passage one.' },
            ],
        });
        store.state.session.extraBooksData.set('SharedBook', { data: { entries: {} }, stamp: 'extra-stamp-9' });

        // Scene Drawer #scenePassageCount updates via textContent with 0 innerHTML rebuilds
        let htmlSets = 0;
        const countNode = { textContent: '' };
        const bodyEl = {
            _html: '',
            get innerHTML() { return this._html; },
            set innerHTML(v) { htmlSets++; this._html = v; },
            querySelector: (s) => (s === '#scenePassageCount' ? countNode : null),
            querySelectorAll: () => [],
        };
        const drawer = createSceneDrawer({ sheetEl: { hidden: true }, bodyEl, store });
        drawer.open();
        assert.equal(htmlSets, 1);
        assert.equal(countNode.textContent, '1 passages');
        store.state.session.lines.push({ is_user: false, mes: 'Passage two.' });
        drawer.render();
        assert.equal(htmlSets, 1, 'T2-9: appending passage must NOT rewrite Scene Drawer innerHTML');
        assert.equal(countNode.textContent, '2 passages');

        // sync.js suppresses book-saved matching extraBooksData stamp
        let bookChanged = 0;
        let bcListener = null;
        class FakeBC {
            addEventListener(ev, fn) { if (ev === 'message') bcListener = fn; }
            removeEventListener() {}
            postMessage() {}
            close() {}
        }
        await withMockGlobals({ BroadcastChannel: FakeBC }, () => {
            const sync = createSyncController({
                store,
                api: {},
                onBookChanged: () => { bookChanged++; },
                reportEvent: () => {},
            });
            bcListener?.({ data: { type: 'book-saved', stamp: 'extra-stamp-9', tabId: 'other-tab' } });
            assert.equal(bookChanged, 0, 'T2-9: book-saved matching attached extraBooksData stamp must be suppressed');
            bcListener?.({ data: { type: 'book-saved', stamp: 'foreign-stamp-10', tabId: 'other-tab' } });
            assert.equal(bookChanged, 1, 'book-saved with foreign stamp must still trigger reload');
            sync.destroy();
        });

        // tools-plot defers listWorldRuleSources until #plotSetupDisclosure opens
        let listCalls = 0;
        let toggleCb = null;
        const disclosure = {
            open: false,
            addEventListener: (ev, fn) => { if (ev === 'toggle') toggleCb = fn; },
        };
        const plotBody = {
            innerHTML: '',
            querySelector: (s) => (s === '#plotSetupDisclosure' ? disclosure : (s === '#btnSavePlot' ? { addEventListener() {} } : null)),
            querySelectorAll: () => [],
        };
        renderPlotTab({
            bodyEl: plotBody,
            store,
            api: { listWorldRuleSources: async () => { listCalls++; return { packs: [], stories: [] }; } },
            state: { plotSetupOpen: false },
            capturePlotDraft: () => {},
            safeRerender: () => {},
        });
        assert.equal(listCalls, 0, 'T2-9: opening Plot tab with closed disclosure must NOT call listWorldRuleSources');
        disclosure.open = true;
        toggleCb?.();
        assert.equal(listCalls, 1, 'T2-9: opening #plotSetupDisclosure must load listWorldRuleSources once');

        // session-flow createNewStory & forkStoryHere pass preloaded -> 0 api.loadStory calls!
        let loadStoryCalls = 0;
        const sfStore = createStore({ storage: makeMemoryStorage() });
        sfStore.state.characters = [{ avatar: 'Depart Narrator.png', name: 'Depart Narrator' }];
        const sf = createSessionFlow(makeSessionFlowOptions({
            store: sfStore,
            api: {
                saveBook: async () => ({ ok: true, stamp: 'bk-new' }),
                saveStory: async () => ({ ok: true, stamp: 'st-new' }),
                loadStory: async () => { loadStoryCalls++; return { lines: [], stamp: '' }; },
                loadBook: async () => ({ data: { entries: {} }, stamp: 'bk-new' }),
                listTries: async () => [],
            },
        }));
        await sf.createNewStory({ title: 'Fresh', playerName: 'Alex', essentials: '', opening: 'Fog rolls in.' });
        assert.equal(loadStoryCalls, 0, 'T2-9: createNewStory must use preloaded lines without calling loadStory');
        assert.equal(sfStore.state.session.stamp, 'st-new');
        await sf.forkStoryHere(0);
        assert.equal(loadStoryCalls, 0, 'T2-9: forkStoryHere must use preloaded lines without calling loadStory');
    }

    // 6. T2-10 (frontend): tools-ai gates voices.refreshSettings() on story owner change
    {
        const store = createStore({ storage: makeMemoryStorage() });
        store.beginSession({ avatar: 'Guide.png', file: 'StoryA', lines: [{ chat_metadata: { depart: {} } }] });
        let mountCalls = 0;
        let refreshCalls = 0;
        const fakeVoiceBox = { isConnected: true, querySelector: () => null };
        const voices = {
            mountSettings: () => { mountCalls++; },
            refreshSettings: () => { refreshCalls++; },
            autoMode: () => 'off',
        };
        const aiState = {};
        const mkAiBody = (withBox) => ({
            innerHTML: '',
            querySelector: (s) => {
                if (s === '#voiceSettingsSlot') {
                    return {
                        querySelector: (q) => (q === 'details.dep-voice-settings' && withBox ? fakeVoiceBox : null),
                        replaceChildren() {},
                    };
                }
                if (s === '#displaySettingsSlot') return { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
                return { addEventListener() {}, value: '', disabled: false };
            },
            querySelectorAll: () => [],
        });
        const commonAi = { store, state: aiState, voices, onSaveSettings: () => {}, bindSettingControls: () => {} };
        renderAiTab({ ...commonAi, bodyEl: mkAiBody(false) });
        assert.equal(mountCalls, 1);
        assert.equal(refreshCalls, 0);
        // Same story re-render reuses voice box WITHOUT calling refreshSettings!
        renderAiTab({ ...commonAi, bodyEl: mkAiBody(true) });
        assert.equal(refreshCalls, 0, 'T2-10: AI tab re-render on same story must skip voices.refreshSettings()');
        // Switching to a different story calls refreshSettings ONCE
        store.beginSession({ avatar: 'Guide.png', file: 'StoryB', lines: [{ chat_metadata: { depart: {} } }] });
        renderAiTab({ ...commonAi, bodyEl: mkAiBody(true) });
        assert.equal(refreshCalls, 1, 'T2-10: AI tab re-render after story switch must refresh voice settings once');
    }
});

test('Wave 3 T3-2a: adaptive undoStack depth cap scales cleanly by story length (30 -> 15 -> 8)', () => {
    const mkLines = (n) => [
        { chat_metadata: { depart: { title: 'CapTest' } } },
        ...Array.from({ length: n }, (_, i) => ({ is_user: i % 2 === 1, mes: `P${i}` })),
    ];
    const store = createStore({ storage: makeMemoryStorage() });

    // Short story (100 passages): keeps full 30 snapshots
    store.beginSession({ avatar: 'Guide.png', file: 'Short', lines: mkLines(100) });
    for (let i = 0; i < 35; i++) store.pushUndoSnapshot({ preclonedMessages: [] });
    assert.equal(store.state.session.undoStack.length, 30, 'T3-2a: short story must keep 30 undo snapshots');

    // Mid-long story (1,000 passages): caps at floor(15000 / 1000) = 15 snapshots
    store.beginSession({ avatar: 'Guide.png', file: 'Mid', lines: mkLines(1000) });
    for (let i = 0; i < 20; i++) store.pushUndoSnapshot({ preclonedMessages: [] });
    assert.equal(store.state.session.undoStack.length, 15, 'T3-2a: 1,000-passage story must cap undoStack at 15');

    // Long story (3,000 passages): floors at 8 snapshots (never drops below 8)
    store.beginSession({ avatar: 'Guide.png', file: 'Long', lines: mkLines(3000) });
    for (let i = 0; i < 15; i++) store.pushUndoSnapshot({ preclonedMessages: [] });
    assert.equal(store.state.session.undoStack.length, 8, 'T3-2a: 3,000-passage story must floor undoStack at 8');
});

test('Thinking plumbing (Option A): broadened splitReasoning tags and SSE reasoning/heartbeat detection', () => {
    assert.equal(splitReasoning('Leading note.\n<channel|>The rain stops.').text, 'The rain stops.');
    assert.equal(splitReasoning('<|thought|>hidden plan<|thought|>The gate opens.').text, 'The gate opens.');
    assert.equal(splitReasoning('<thought>check lore</thought>\nLanterns glow.').text, 'Lanterns glow.');
    assert.equal(splitReasoning('<reasoning>step 1</reasoning>A bell rings.').text, 'A bell rings.');
    assert.equal(splitReasoning('[THINK]plan beat[/THINK]\nShe steps inside.').text, 'She steps inside.');

    const openMagistral = splitReasoning('[THINK]still thinking...');
    assert.equal(openMagistral.text, '');
    assert.equal(openMagistral.inThought, true);

    const openThought = splitReasoning('<thought>checking continuity');
    assert.equal(openThought.text, '');
    assert.equal(openThought.inThought, true);

    // parseSseChunk detects separate reasoning_content / reasoning / : thinking heartbeat without leaking prose
    const rc = parseSseChunk('', 'data: {"choices":[{"delta":{"reasoning_content":"planning"}}]}\n\n');
    assert.equal(rc.delta, '');
    assert.equal(rc.hasReasoning, true);

    const orR = parseSseChunk('', 'data: {"choices":[{"delta":{"reasoning":"planning"}}]}\n\n');
    assert.equal(orR.delta, '');
    assert.equal(orR.hasReasoning, true);

    const hb = parseSseChunk('', ': thinking\n\n');
    assert.equal(hb.delta, '');
    assert.equal(hb.hasReasoning, true);
});
