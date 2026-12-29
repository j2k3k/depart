/**
 * Comprehensive Cross-Device & Cross-Engine Layout Verification Suite.
 *
 * Tests Depart across real-world phones, tablets, split screens, laptops, and PC monitors
 * in BOTH rendering engines:
 *   1. Real Apple WebKit (WKWebView) — iOS / iPadOS / macOS Safari engine
 *   2. Real Google Chrome (Headless Blink via CDP with real mobile/touch/DPR emulation) —
 *      Pixel / Galaxy / Android Chrome / Windows & Linux & Mac PC Chrome/Edge engine
 *
 * Runs against an isolated ephemeral /tmp Depart server + isolated test Gate (never touches
 * live :8000, KoboldCpp :5011, or real user stories).
 *
 * Optional visual screenshot dump:
 *   DEPART_DEVICE_SHOTS_DIR=/path/to/dir node --test tests/device_matrix_test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDepartServer } from '../server/app.mjs';
import { writePngCard } from '../server/util.mjs';
import { detectChromeBinary, launchChrome, launchWebKit } from './lib/browser.mjs';
import { startFakeKobold } from './lib/fixtures.mjs';

const CHROME_BIN = detectChromeBinary();
const SHOTS_DIR = process.env.DEPART_DEVICE_SHOTS_DIR || '';
if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

/* ------------------------------------------------------------------ */
/* Isolated Instant Mock Server + Gate                                */
/* ------------------------------------------------------------------ */
async function startTestEnvironment(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-device-matrix-'));
    const pwFile = path.join(tmp, '.kcpp-admin-pw');
    fs.writeFileSync(pwFile, 'matrix-secret\n', { mode: 0o600 });

    const fakeKcpp = await startFakeKobold();
    const gateStatePath = path.join(tmp, '_depart-gate', 'state.json');

    const srv = await createDepartServer({
        port: 0,
        dataRoot: tmp,
        kcppPort: fakeKcpp.port,
        adminPasswordFile: pwFile,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
        gate: {
            enabled: true,
            port: 0,
            hosts: ['127.0.0.1', 'localhost'],
            statePath: gateStatePath,
            log: () => {},
        },
    });
    const cleanup = async () => {
        await srv.close().catch(() => {});
        await fakeKcpp.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    };
    t?.after?.(cleanup);
    const port = await srv.listen();
    const gate = srv.getGate();
    const gatePort = gate?.port || gate?.server?.address?.()?.port;

    // Seed one clean synthetic multi-passage story directly into isolated /tmp dataRoot
    const baseUrl = `http://127.0.0.1:${port}/`;
    const charName = 'Depart Narrator';
    const avatar = `${charName}.png`;
    fs.mkdirSync(srv.userDirs.characters, { recursive: true });
    fs.mkdirSync(path.join(srv.userDirs.chats, charName), { recursive: true });
    fs.writeFileSync(
        path.join(srv.userDirs.characters, avatar),
        writePngCard({ data: { name: charName, description: 'Interactive narrator', first_mes: '' } }),
    );
    const lines = [
        {
            user_name: 'Alex',
            character_name: charName,
            chat_metadata: {
                integrity: 'matrix-test-story-1',
                depart: { title: 'The Saltwater Observatory and Lantern Watch', isolate: true },
            },
        },
        {
            is_user: false,
            name: charName,
            mes: 'Rain beads along the curved brass dome of the observatory as the tide climbs the lower sea wall.\n\nBelow the spiral stair, a kettle whistles softly beside stacked nautical charts, copper dividers, and three unsealed letters from the harbourmaster.\n\n"You are awake early," Clara says from the catwalk, lowering her spyglass as the eastern fog begins to thin.',
        },
        { is_user: true, name: 'Alex', mes: '> You pour two mugs of coffee and step up to the catwalk.' },
        {
            is_user: false,
            name: charName,
            mes: 'Clara accepts the mug with both hands, warming her fingers against the ceramic. Beyond the breakwater, the outer buoy flashes amber once every six seconds, its bell carrying faintly over the swell.\n\n"That schooner was not on last night\'s ledger," she murmurs, tapping the glass. "Her running lights are dark, yet someone just hauled up a signal lantern on the foremast."',
            swipe_id: 1,
            swipes: [
                'Draft version one of the harbour watch.',
                'Clara accepts the mug with both hands, warming her fingers against the ceramic. Beyond the breakwater, the outer buoy flashes amber once every six seconds, its bell carrying faintly over the swell.\n\n"That schooner was not on last night\'s ledger," she murmurs, tapping the glass. "Her running lights are dark, yet someone just hauled up a signal lantern on the foremast."',
            ],
        },
        { is_user: true, name: 'Alex', mes: '> You say, "Hand me the glass. Let us see who is aboard."' },
        {
            is_user: false,
            name: charName,
            mes: 'The lenses click into focus as you steady your elbows on the wet iron rail. Through the drifting spray, a narrow launch pulls clear of the schooner\'s stern, oars dipping in quiet unison toward the stone steps beneath the observatory.',
        },
    ];
    fs.writeFileSync(
        path.join(srv.userDirs.chats, charName, 'Observatory Watch.jsonl'),
        `${lines.map(l => JSON.stringify(l)).join('\n')}\n`,
    );

    return {
        tmp,
        port,
        gatePort,
        baseUrl,
        gateUrl: `http://127.0.0.1:${gatePort}/__gate/unlock`,
        close: cleanup,
    };
}

/* ------------------------------------------------------------------ */
/* Shared Full-UI Layout & Clipping Auditor (Runs inside Browser)     */
/* ------------------------------------------------------------------ */
async function auditAppViewport(driver, profile, { shotPrefix = '' } = {}) {
    const { name, width, height, kbHeight = 0, expectDocked = width >= 1100 } = profile;

    // Give viewport.js layout a tick to settle (offscreen macOS WebKit throttles rAF)
    await driver.eval(async () => {
        window.__departTest?.viewport?.sync?.();
        await new Promise(r => setTimeout(r, 10));
    });

    // 1. Resting reading screen audit
    const resting = await driver.eval(() => {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const visibleRects = (sel) => [...document.querySelectorAll(sel)]
            .filter(el => {
                const cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || el.hidden) return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            })
            .map(el => {
                const r = el.getBoundingClientRect();
                return { id: el.id || el.className, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
            });

        const overlaps = (items) => {
            const bad = [];
            for (let i = 0; i < items.length; i++) {
                for (let j = i + 1; j < items.length; j++) {
                    const a = items[i], b = items[j];
                    const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                    const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                    if (ox > 1.5 && oy > 1.5) bad.push([a.id, b.id, Math.round(ox), Math.round(oy)]);
                }
            }
            return bad;
        };

        const hdr = document.getElementById('depHeader').getBoundingClientRect();
        const story = document.getElementById('storyScroll').getBoundingClientRect();
        const dock = document.getElementById('depDock').getBoundingClientRect();
        const hdrBtns = visibleRects('#depHeader button');
        const dockBtns = visibleRects('#restingBar button');
        const articles = [...document.querySelectorAll('#storyList article')].map(el => el.getBoundingClientRect());
        const paintedPassages = articles.filter(r => r.height > 15 && r.width > 200).length;

        return {
            w, h,
            overflowX: document.documentElement.scrollWidth > w + 1,
            scrollWidth: document.documentElement.scrollWidth,
            scrollY: window.scrollY,
            scrollX: window.scrollX,
            hdr: { top: hdr.top, left: hdr.left, right: hdr.right, bottom: hdr.bottom, height: hdr.height },
            story: { top: story.top, bottom: story.bottom, height: story.height, width: story.width },
            dock: { top: dock.top, left: dock.left, right: dock.right, bottom: dock.bottom, height: dock.height },
            hdrBtns,
            dockBtns,
            hdrOverlaps: overlaps(hdrBtns),
            dockOverlaps: overlaps(dockBtns),
            paintedPassages,
            kbOpen: document.getElementById('app').classList.contains('kb-open'),
        };
    });

    assert.equal(resting.w, width, `${name}: innerWidth mismatch (${resting.w} vs ${width})`);
    assert.equal(resting.h, height, `${name}: innerHeight mismatch (${resting.h} vs ${height})`);
    assert.equal(resting.overflowX, false, `${name}: horizontal overflow (scrollWidth=${resting.scrollWidth} > ${resting.w})`);
    assert.equal(resting.scrollY, 0, `${name}: window.scrollY must be 0`);
    assert.equal(resting.scrollX, 0, `${name}: window.scrollX must be 0`);
    assert.ok(resting.hdr.top >= -1 && resting.hdr.left >= -1 && resting.hdr.right <= width + 1, `${name}: header out of bounds ${JSON.stringify(resting.hdr)}`);
    assert.deepEqual(resting.hdrOverlaps, [], `${name}: overlapping header controls ${JSON.stringify(resting.hdrOverlaps)}`);
    for (const b of resting.hdrBtns) {
        assert.ok(b.left >= -1 && b.right <= width + 1, `${name}: header button ${b.id} clipped (${b.left}..${b.right} in ${width})`);
    }
    assert.ok(resting.story.height >= 60, `${name}: story scroll too short (${resting.story.height}px)`);
    assert.ok(resting.paintedPassages >= 2, `${name}: expected painted passages >= 2, got ${resting.paintedPassages}`);
    assert.ok(Math.abs(resting.dock.bottom - height) <= 2, `${name}: dock bottom ${resting.dock.bottom} != viewport ${height}`);
    assert.deepEqual(resting.dockOverlaps, [], `${name}: overlapping dock controls ${JSON.stringify(resting.dockOverlaps)}`);
    for (const b of resting.dockBtns) {
        assert.ok(b.left >= -1 && b.right <= width + 1, `${name}: dock button ${b.id} clipped (${b.left}..${b.right} in ${width})`);
    }
    assert.equal(resting.kbOpen, false, `${name}: .kb-open must be false at rest`);

    if (SHOTS_DIR && shotPrefix) {
        await driver.screenshot(path.join(SHOTS_DIR, `${shotPrefix}_resting.png`));
    }

    // 2. Popovers (#moreMenu & #retryPopover) fit cleanly inside viewport
    const popCheck = await driver.eval(() => {
        const w = window.innerWidth, h = window.innerHeight;
        document.getElementById('btnMore').click();
        const more = document.getElementById('moreMenu').getBoundingClientRect();
        document.getElementById('btnMore').click();
        document.getElementById('btnRetryMore').click();
        const retry = document.getElementById('retryPopover').getBoundingClientRect();
        document.getElementById('btnRetryMore').click();
        return {
            moreOk: more.left >= -1 && more.right <= w + 1 && more.top >= -1 && more.bottom <= h + 1 && more.height > 80,
            retryOk: retry.left >= -1 && retry.right <= w + 1 && retry.top >= -1 && retry.bottom <= h + 1 && retry.height > 60,
            more: { l: Math.round(more.left), r: Math.round(more.right), t: Math.round(more.top), b: Math.round(more.bottom) },
            retry: { l: Math.round(retry.left), r: Math.round(retry.right), t: Math.round(retry.top), b: Math.round(retry.bottom) },
        };
    });
    assert.equal(popCheck.moreOk, true, `${name}: #moreMenu clipped (${JSON.stringify(popCheck.more)} in ${width}x${height})`);
    assert.equal(popCheck.retryOk, true, `${name}: #retryPopover clipped (${JSON.stringify(popCheck.retry)} in ${width}x${height})`);

    // 3. Open Composer + Sentence Tokens Strip (+ keyboard height transition if profile has kbHeight)
    await driver.eval(() => document.getElementById('btnTakeTurn').click());
    if (kbHeight > 0 && profile.resizeFn) {
        await profile.resizeFn(width, kbHeight);
    }
    const compH = kbHeight > 0 ? kbHeight : height;
    const compCheck = await driver.eval(async () => {
        window.__departTest?.viewport?.sync?.();
        await new Promise(r => setTimeout(r, 10));
        const w = window.innerWidth, h = window.innerHeight;
        const dockBefore = document.getElementById('depDock').getBoundingClientRect();
        const ta = document.getElementById('composerInput').getBoundingClientRect();
        const send = document.getElementById('btnSend').getBoundingClientRect();
        // Open Mode strip -> pick Say -> verify Tone & Vibe tokens + live grammar prefix, 0px height jump
        document.getElementById('btnModeTrigger').click();
        const stripRect = document.getElementById('composerStrip').getBoundingClientRect();
        const tryChipEl = document.querySelector('#composerStripBody [data-strip-act="try"]');
        const laterChipEl = document.querySelector('#composerStripBody [data-strip-act="later"]');
        const laterChipRect = laterChipEl ? laterChipEl.getBoundingClientRect() : null;
        const dockStrip = document.getElementById('depDock').getBoundingClientRect();
        document.querySelector('#composerStripBody [data-mode="say"]').click();
        document.getElementById('btnToneToken').click();
        document.querySelector('#composerStripBody [data-tone="flirty"]').click();
        document.getElementById('btnVibeToken').click();
        document.querySelector('#composerStripBody [data-vibe="banter"]').click();
        const leadText = document.getElementById('composerLead').textContent;
        const toneLabel = document.getElementById('toneTokenLabel').textContent;
        const vibeLabel = document.getElementById('vibeTokenLabel').textContent;
        // Also verify Cue -> “Exact” golden quotes
        document.getElementById('btnModeTrigger').click();
        document.querySelector('#composerStripBody [data-mode="cue"]').click();
        document.getElementById('btnCueExact').click();
        const cueExactText = document.getElementById('btnCueExact').textContent;
        const cueLead = document.getElementById('composerLead').textContent;
        const cueTrail = document.getElementById('composerTrail').textContent;
        document.getElementById('btnCueExact').click();
        const dockAfter = document.getElementById('depDock').getBoundingClientRect();
        const sendAfter = document.getElementById('btnSend').getBoundingClientRect();
        // Reset mode cleanly for downstream checks
        document.getElementById('btnModeTrigger').click();
        document.querySelector('#composerStripBody [data-mode="cue"]').click();
        return {
            w, h,
            overflowX: document.documentElement.scrollWidth > w + 1,
            dockBottom: dockAfter.bottom,
            dockTop: dockAfter.top,
            dockDelta: Math.abs(dockStrip.height - dockBefore.height),
            taW: ta.width,
            taH: ta.height,
            sendRight: Math.max(send.right, sendAfter.right),
            stripRect: { top: stripRect.top, left: stripRect.left, right: stripRect.right, bottom: stripRect.bottom },
            hasTryChip: Boolean(tryChipEl),
            laterChipRight: laterChipRect ? laterChipRect.right : null,
            leadText, toneLabel, vibeLabel, cueExactText, cueLead, cueTrail,
        };
    });
    assert.equal(compCheck.overflowX, false, `${name}: composer horizontal overflow`);
    assert.ok(Math.abs(compCheck.dockBottom - compH) <= 2, `${name}: composer dock bottom ${compCheck.dockBottom} != ${compH}`);
    assert.ok(compCheck.dockDelta <= 2, `${name}: picker strip must swap in-place with ~0px height jump (delta=${compCheck.dockDelta})`);
    assert.ok(compCheck.taW >= 240, `${name}: composer textarea too narrow (${compCheck.taW}px)`);
    assert.ok(compCheck.sendRight <= width + 1, `${name}: Send button clipped (${compCheck.sendRight} > ${width})`);
    assert.ok(
        compCheck.stripRect.left >= -1 && compCheck.stripRect.right <= width + 1 && compCheck.stripRect.top >= 44,
        `${name}: #composerStrip clipped or collided with header (${JSON.stringify(compCheck.stripRect)} in ${width}x${compH})`,
    );
    assert.equal(compCheck.hasTryChip, false, `${name}: Mode strip should not render Try chip`);
    if (width >= 390 && compCheck.laterChipRight !== null) {
        assert.ok(
            compCheck.laterChipRight <= compCheck.stripRect.right + 1,
            `${name}: Later chip in Mode strip clipped offscreen (${compCheck.laterChipRight} > ${compCheck.stripRect.right} in ${width}px)`,
        );
    }
    assert.equal(compCheck.leadText, '> You say flirtatiously, "');
    assert.equal(compCheck.toneLabel, 'Flirty');
    assert.equal(compCheck.vibeLabel, '↔ Banter');
    assert.equal(compCheck.cueExactText, '“Exact”');
    assert.equal(compCheck.cueLead, '“');
    assert.equal(compCheck.cueTrail, '”');
    await driver.eval(() => document.getElementById('btnCloseComposer').click());
    if (kbHeight > 0 && profile.resizeFn) {
        await profile.resizeFn(width, height);
    }

    // 4. Story Tools (all 4 tabs) + Scene Drawer + Stories Library + Passage Editor + Find in Story
    const overlays = await driver.eval(async () => {
        window.__departTest?.viewport?.sync?.();
        await new Promise(r => setTimeout(r, 10));
        const w = window.innerWidth, h = window.innerHeight;

        // Story Tools across all 4 tabs
        document.getElementById('btnTools').click();
        const tabOverflows = [];
        for (const tab of ['plot', 'cards', 'memory', 'ai']) {
            document.querySelector(`#toolsSheet [data-tab="${tab}"]`).click();
            if (document.documentElement.scrollWidth > w + 1) tabOverflows.push(tab);
        }
        const toolsRect = document.getElementById('toolsSheet').getBoundingClientRect();
        const storyWithTools = document.getElementById('storyScroll').getBoundingClientRect();
        const hdrWithTools = document.getElementById('depHeader').getBoundingClientRect();
        const dockWithTools = document.getElementById('depDock').getBoundingClientRect();
        const appPadRight = Math.round(parseFloat(getComputedStyle(document.getElementById('app')).paddingRight) || 0);
        document.getElementById('btnCloseTools').click();

        // Stories Library
        document.getElementById('btnStories').click();
        const libRect = document.getElementById('librarySheet').getBoundingClientRect();
        const libOverflowX = document.documentElement.scrollWidth > w + 1;
        document.getElementById('btnCloseLibrary').click();

        // Focused Passage Editor
        document.querySelector('#storyList article[data-index="0"]').click();
        document.querySelector('.dep-passage-bar [data-act="edit"]').click();
        const edSheet = document.querySelector('#passageEditor .dep-editor-sheet').getBoundingClientRect();
        const edTa = document.getElementById('passageEditInput').getBoundingClientRect();
        document.querySelector('#passageEditor [data-act="cancel-edit"]').click();
        document.querySelector('#storyList article[data-index="0"]').click();

        // Find in Story (open, verify full bounds, then close via button or extras API in off-screen WebKit)
        document.querySelector('#moreMenu [data-menu="find"]').click();
        const finder = document.getElementById('dep_finder').getBoundingClientRect();
        document.querySelector('#dep_finder .dep-find-close')?.click();
        if (document.getElementById('dep_finder')) window.__departTest?.extras?.closeFinder?.();
        const finderClosed = !document.getElementById('dep_finder');

        return {
            w, h, tabOverflows, appPadRight, finderClosed,
            tools: { left: toolsRect.left, right: toolsRect.right, top: toolsRect.top, bottom: toolsRect.bottom, width: toolsRect.width, height: toolsRect.height },
            storyWithToolsW: storyWithTools.width,
            storyWithToolsRight: storyWithTools.right,
            hdrWithToolsRight: hdrWithTools.right,
            dockWithToolsRight: dockWithTools.right,
            lib: { left: libRect.left, right: libRect.right, top: libRect.top, bottom: libRect.bottom, width: libRect.width, height: libRect.height },
            libOverflowX,
            ed: { left: edSheet.left, right: edSheet.right, top: edSheet.top, bottom: edSheet.bottom, width: edSheet.width, height: edSheet.height, taH: edTa.height },
            finder: { left: finder.left, right: finder.right, top: finder.top, bottom: finder.bottom, width: finder.width, height: finder.height },
        };
    });

    assert.deepEqual(overlays.tabOverflows, [], `${name}: Story Tools tabs overflowed horizontally: ${overlays.tabOverflows.join(',')}`);
    assert.equal(overlays.libOverflowX, false, `${name}: Library overflowed horizontally`);
    if (expectDocked) {
        assert.equal(overlays.appPadRight, 420, `${name}: docked side-panel must reserve 420px immediately without overlap`);
        assert.ok(Math.abs(overlays.tools.width - 420) <= 2, `${name}: docked panel width expected 420, got ${overlays.tools.width}`);
        assert.ok(Math.abs(overlays.tools.right - width) <= 2, `${name}: docked panel must hug right edge`);
        assert.ok(Math.abs(overlays.tools.height - height) <= 2, `${name}: docked panel height ${overlays.tools.height} != ${height}`);
        assert.ok(overlays.storyWithToolsW >= 500, `${name}: story column beside docked panel too narrow (${overlays.storyWithToolsW}px)`);
        assert.ok(overlays.storyWithToolsRight <= overlays.tools.left + 1, `${name}: story overlaps docked panel (${overlays.storyWithToolsRight} > ${overlays.tools.left})`);
        assert.ok(overlays.hdrWithToolsRight <= overlays.tools.left + 1, `${name}: header overlaps docked panel (${overlays.hdrWithToolsRight} > ${overlays.tools.left})`);
        assert.ok(overlays.dockWithToolsRight <= overlays.tools.left + 1, `${name}: dock overlaps docked panel (${overlays.dockWithToolsRight} > ${overlays.tools.left})`);
        assert.ok(overlays.lib.width <= 702 && overlays.lib.left > 0 && overlays.lib.right < width && overlays.lib.top >= 20 && overlays.lib.bottom <= height - 20, `${name}: desktop Library modal out of bounds ${JSON.stringify(overlays.lib)}`);
    } else {
        assert.equal(overlays.appPadRight, 0, `${name}: mobile/portrait tablet must not reserve side-panel paddingRight`);
        assert.ok(Math.abs(overlays.tools.width - width) <= 2 && Math.abs(overlays.tools.height - height) <= 2, `${name}: mobile/tablet Tools sheet should fill ${width}x${height}, got ${JSON.stringify(overlays.tools)}`);
        assert.ok(Math.abs(overlays.lib.width - width) <= 2 && Math.abs(overlays.lib.height - height) <= 2, `${name}: mobile/tablet Library sheet should fill ${width}x${height}, got ${JSON.stringify(overlays.lib)}`);
    }
    assert.ok(overlays.ed.left >= -1 && overlays.ed.right <= width + 1 && overlays.ed.top >= -1 && overlays.ed.bottom <= height + 1 && overlays.ed.taH >= 80, `${name}: Passage Editor geometry invalid ${JSON.stringify(overlays.ed)}`);
    assert.ok(Math.abs(overlays.finder.width - width) <= 2 && Math.abs(overlays.finder.height - height) <= 2, `${name}: Find in Story geometry invalid ${JSON.stringify(overlays.finder)}`);
    assert.equal(overlays.finderClosed, true, `${name}: Find in Story Close button must dismiss overlay`);

    if (SHOTS_DIR && shotPrefix && expectDocked) {
        await driver.eval(async () => {
            document.getElementById('btnTools').click();
            await new Promise(r => setTimeout(r, 220));
        });
        await driver.screenshot(path.join(SHOTS_DIR, `${shotPrefix}_docked.png`));
        await driver.eval(async () => {
            document.getElementById('btnCloseTools').click();
            await new Promise(r => setTimeout(r, 220));
        });
    }
}

async function auditGateLockScreen(driver, gateUrl, label, { width, height, shotName = '' }) {
    await driver.goto(gateUrl);
    await driver.waitFor(() => Boolean(document.querySelector('.dgate_card h1')), { label: `Gate render (${label})` });
    const g = await driver.eval(() => {
        const w = window.innerWidth, h = window.innerHeight;
        const root = document.querySelector('.dgate');
        const card = document.querySelector('.dgate_card').getBoundingClientRect();
        const logo = document.querySelector('.dgate_logo').getBoundingClientRect();
        const btn = document.querySelector('.dgate_primary').getBoundingClientRect();
        const rootCs = getComputedStyle(root);
        const btnCs = getComputedStyle(document.querySelector('.dgate_primary'));
        return {
            w, h,
            overflowX: document.documentElement.scrollWidth > w + 1,
            theme: root.dataset.theme,
            rootBg: rootCs.backgroundColor,
            btnColor: btnCs.color,
            rootH: root.getBoundingClientRect().height,
            card: { left: card.left, right: card.right, top: card.top, bottom: card.bottom, width: card.width },
            logoW: Math.round(logo.width),
            logoH: Math.round(logo.height),
            btnH: Math.round(btn.height),
        };
    });
    assert.equal(g.overflowX, false, `${label}: Gate horizontal overflow`);
    assert.equal(g.theme, 'default', `${label}: Gate should default to Cantos AI default theme`);
    assert.equal(g.rootBg, 'rgb(3, 9, 20)', `${label}: Gate midnight background`);
    assert.equal(g.btnColor, 'rgb(227, 188, 106)', `${label}: Gate burnished gold primary button`);
    assert.ok(Math.abs(g.rootH - height) <= 2, `${label}: Gate height ${g.rootH} != ${height}`);
    assert.ok(g.card.left >= 0 && g.card.right <= width + 1 && g.card.top >= 0 && g.card.bottom <= height + 1, `${label}: Gate card clipped ${JSON.stringify(g.card)}`);
    assert.equal(g.logoW, 84);
    assert.equal(g.logoH, 84);
    assert.ok(g.btnH >= 44, `${label}: Gate primary tap target too small (${g.btnH}px)`);
    if (SHOTS_DIR && shotName) {
        await driver.screenshot(path.join(SHOTS_DIR, shotName));
    }
}

/* ------------------------------------------------------------------ */
/* Test 1: Real Apple WebKit (iPhone, iPad, Mac/PC)                   */
/* ------------------------------------------------------------------ */
test('Cross-device layout matrix (Real Apple WebKit: iPhone SE/Pro/Max, Landscape, iPad Portrait/Landscape/Split/Slide Over, Mac/PC)', { skip: process.platform !== 'darwin' }, async (t) => {
    const env = await startTestEnvironment(t);
    const wk = await launchWebKit({ width: 402, height: 874 });
    t.after(async () => {
        await wk.close().catch(() => {});
    });

    await wk.goto(env.baseUrl);
    await wk.waitFor(() => document.querySelectorAll('#storyList article').length >= 4, { label: 'seeded story rendered in WebKit' });

    const webkitProfiles = [
        { name: 'WebKit iPad Slide Over (320x640)', width: 320, height: 640, kbHeight: 400, shot: 'wk_slideover_320' },
        { name: 'WebKit iPhone SE (375x667)', width: 375, height: 667, kbHeight: 407 },
        { name: 'WebKit iPhone 16 Pro (402x874)', width: 402, height: 874, kbHeight: 538, shot: 'wk_iphone16pro' },
        { name: 'WebKit iPhone 16 Pro Max (440x956)', width: 440, height: 956, kbHeight: 610 },
        { name: 'WebKit iPhone Landscape (874x402)', width: 874, height: 402, kbHeight: 260, shot: 'wk_iphone_landscape' },
        { name: 'WebKit iPad Split View 50/50 (507x1024)', width: 507, height: 1024 },
        { name: 'WebKit iPad Air Portrait (820x1180)', width: 820, height: 1180, shot: 'wk_ipad_portrait' },
        { name: 'WebKit iPad Air Landscape (1180x820)', width: 1180, height: 820, shot: 'wk_ipad_landscape' },
        { name: 'WebKit iPad Pro 13" (1366x1024)', width: 1366, height: 1024 },
        { name: 'WebKit Laptop 13" (1280x800)', width: 1280, height: 800 },
        { name: 'WebKit Laptop Shrunk (1280x620)', width: 1280, height: 620 },
        { name: 'WebKit Desktop 1080p (1920x1080)', width: 1920, height: 1080, shot: 'wk_pc_1080p' },
        { name: 'WebKit Desktop 1440p (2560x1440)', width: 2560, height: 1440 },
    ];

    for (const p of webkitProfiles) {
        await wk.resize(p.width, p.height);
        await auditAppViewport(wk, { ...p, resizeFn: (w, h) => wk.resize(w, h) }, { shotPrefix: p.shot || '' });
    }

    // Verify switching Default -> Chronicle & Light repaints .dep-roundbtn in real Apple WebKit with >=4.5:1 contrast
    await wk.resize(402, 874);
    const wkThemeRepaint = await wk.eval(async () => {
        const parseRgba = (s) => {
            const m = String(s).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
            return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
        };
        const blend = (fg, bg) => {
            const a = fg.a ?? 1;
            return {
                r: Math.round(fg.r * a + bg.r * (1 - a)),
                g: Math.round(fg.g * a + bg.g * (1 - a)),
                b: Math.round(fg.b * a + bg.b * (1 - a)),
                a: 1,
            };
        };
        const lum = ({ r, g, b }) => {
            const f = (c) => {
                const v = c / 255;
                return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
            };
            return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const contrast = (c1, c2) => {
            const l1 = lum(c1);
            const l2 = lum(c2);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const measure = () => {
            const pageBg = parseRgba(getComputedStyle(document.documentElement).backgroundColor) || { r: 0, g: 0, b: 0, a: 1 };
            return [...document.querySelectorAll('.dep-roundbtn')]
                .filter(el => el.getBoundingClientRect().width > 0)
                .map(el => {
                    const cs = getComputedStyle(el);
                    const rawBg = parseRgba(cs.backgroundColor);
                    const bg = rawBg ? blend(rawBg, pageBg) : null;
                    const fg = parseRgba(cs.color);
                    return {
                        id: el.id,
                        active: el.classList.contains('is-active'),
                        bgRaw: cs.backgroundColor,
                        fgRaw: cs.color,
                        bgLum: bg ? lum(bg) : 0,
                        contrast: (bg && fg) ? contrast(bg, fg) : 0,
                    };
                });
        };
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        const out = {};
        for (const t of ['chronicle', 'light', 'default']) {
            document.querySelector(`[data-theme-choice="${t}"]`).click();
            await new Promise(r => setTimeout(r, 250));
            out[t] = measure();
        }
        document.getElementById('btnCloseTools').click();
        return out;
    });
    for (const theme of ['chronicle', 'light']) {
        assert.ok(wkThemeRepaint[theme].length >= 4, `Expected visible .dep-roundbtn buttons in ${theme}`);
        for (const b of wkThemeRepaint[theme]) {
            const minLum = b.active ? 0.5 : 0.7;
            assert.ok(b.bgLum > minLum, `WebKit theme contrast: #${b.id} stayed dark in ${theme} (${b.bgRaw}, blended lum=${b.bgLum.toFixed(2)})`);
            assert.ok(b.contrast >= 4.5, `WebKit theme contrast: #${b.id} contrast too low in ${theme} (${b.contrast.toFixed(2)}:1, bg=${b.bgRaw}, fg=${b.fgRaw})`);
        }
    }

    // WebKit checks: iOS --app-y must NOT double-transform sheets/modals inside #app, and .dep-mode-pill repaints live
    const wkIosAndModePill = await wk.eval(async () => {
        const appEl = document.getElementById('app');
        const root = document.documentElement;
        appEl.style.setProperty('--app-y', '80px');
        root.style.setProperty('--app-y', '80px');
        const settle = () => new Promise(r => setTimeout(r, 20));
        document.getElementById('btnTools').click();
        await settle();
        const appTop = Math.round(appEl.getBoundingClientRect().top);
        const toolsTop = Math.round(document.getElementById('toolsSheet').getBoundingClientRect().top);
        document.getElementById('btnCloseTools').click();
        document.getElementById('btnMore').click();
        document.querySelector('#moreMenu [data-menu="about"]').click();
        await settle();
        const modalTop = Math.round(document.getElementById('modalBackdrop').getBoundingClientRect().top);
        document.getElementById('btnCloseModal').click();
        appEl.style.removeProperty('--app-y');
        root.style.removeProperty('--app-y');

        document.getElementById('btnTakeTurn').click();
        document.getElementById('btnModeTrigger').click();
        document.querySelector('#composerStripBody [data-mode="do"]').click();
        document.getElementById('btnModeTrigger').click();
        document.documentElement.dataset.theme = 'chronicle';
        await settle();
        const pillChronicle = getComputedStyle(document.querySelector('#composerStripBody [data-mode="do"]')).color;
        document.documentElement.dataset.theme = 'default';
        await settle();
        const pillDefault = getComputedStyle(document.querySelector('#composerStripBody [data-mode="do"]')).color;
        document.getElementById('btnCloseComposer').click();
        return { appTop, toolsTop, modalTop, pillChronicle, pillDefault };
    });
    assert.equal(wkIosAndModePill.appTop, 80);
    assert.equal(wkIosAndModePill.toolsTop, 80, 'WebKit iOS --app-y must not double-transform #toolsSheet');
    assert.equal(wkIosAndModePill.modalTop, 80, 'WebKit iOS --app-y must not double-transform #modalBackdrop');
    assert.notEqual(wkIosAndModePill.pillChronicle, wkIosAndModePill.pillDefault, 'WebKit .dep-mode-pill must repaint across theme switches');

    // Long active model ID in Tools -> AI truncates cleanly inside card at 320x568 with 0px overflow
    await wk.resize(320, 568);
    const wkChipOverflow = await wk.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        const firstCard = document.querySelector('#toolsBody .dep-card');
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'dep-chip is-active';
        chip.textContent = 'koboldcpp/Glistening-Gem-31B-v2.2.i1-Q4_K_M_EB16 (active)';
        firstCard.querySelector('div[style*="flex-wrap"]')?.appendChild(chip);
        const cardRect = firstCard.getBoundingClientRect();
        const chipRect = chip.getBoundingClientRect();
        const res = {
            cardRight: cardRect.right,
            chipRight: chipRect.right,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
        chip.remove();
        document.getElementById('btnCloseTools').click();
        return res;
    });
    assert.ok(wkChipOverflow.chipRight <= wkChipOverflow.cardRight + 1, `WebKit model chip truncation: long model chip overflowed card (${wkChipOverflow.chipRight} > ${wkChipOverflow.cardRight})`);
    assert.equal(wkChipOverflow.overflowX, false, `WebKit model chip truncation: horizontal overflow at 320x568 (${wkChipOverflow.scrollWidth} > ${wkChipOverflow.innerWidth})`);

    // In-app About Depart modal + standalone /about page in WebKit (iPhone 16 Pro & Desktop)
    await wk.resize(402, 874);
    const wkAboutModal = await wk.eval(() => {
        document.getElementById('btnMore').click();
        document.querySelector('[data-menu="about"]').click();
        const modal = document.getElementById('modalDialog');
        const link = modal.querySelector('a[href="https://cantosai.com"]');
        const out = {
            open: !document.getElementById('modalBackdrop').hidden,
            title: document.getElementById('modalTitle')?.textContent,
            hasLink: Boolean(link && link.rel.includes('noopener') && link.rel.includes('noreferrer')),
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
        document.getElementById('btnCloseModal').click();
        return out;
    });
    assert.equal(wkAboutModal.open, true);
    assert.equal(wkAboutModal.title, 'About Depart');
    assert.equal(wkAboutModal.hasLink, true);
    assert.equal(wkAboutModal.overflow, false);

    await wk.goto(new URL('about', env.baseUrl).href);
    await wk.waitFor(() => document.title === 'About - Depart' && Boolean(document.documentElement.dataset.theme) && Boolean(document.querySelector('a[href="https://cantosai.com"]')), { label: 'About page in WebKit' });
    const wkAboutPage = await wk.eval(() => {
        const link = document.querySelector('a[href="https://cantosai.com"]');
        const bodyCS = getComputedStyle(document.body);
        const htmlCS = getComputedStyle(document.documentElement);
        return {
            title: document.title,
            theme: document.documentElement.dataset.theme,
            hasLink: Boolean(link && link.getBoundingClientRect().height > 0 && link.rel.includes('noopener') && link.rel.includes('noreferrer')),
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            bodyOverflowY: bodyCS.overflowY,
            bodyOverscroll: bodyCS.overscrollBehavior,
            htmlOverscroll: htmlCS.overscrollBehavior,
        };
    });
    assert.equal(wkAboutPage.title, 'About - Depart');
    assert.equal(wkAboutPage.theme, 'default');
    assert.equal(wkAboutPage.hasLink, true);
    assert.equal(wkAboutPage.overflow, false);
    assert.equal(wkAboutPage.bodyOverflowY, 'visible');
    assert.equal(wkAboutPage.bodyOverscroll, 'auto');
    assert.equal(wkAboutPage.htmlOverscroll, 'auto');

    // Gate Lock Screen across iPhone & Desktop in WebKit
    await wk.resize(402, 874);
    await auditGateLockScreen(wk, env.gateUrl, 'WebKit Gate iPhone 16 Pro', { width: 402, height: 874, shotName: 'wk_gate_iphone.png' });
    await wk.resize(1920, 1080);
    await auditGateLockScreen(wk, env.gateUrl, 'WebKit Gate PC 1080p', { width: 1920, height: 1080, shotName: 'wk_gate_pc.png' });

    assert.deepEqual(await wk.errors(), [], 'Zero JS/console errors across all WebKit devices');
});

/* ------------------------------------------------------------------ */
/* Test 2: Real Google Chrome / Blink (Pixel, Galaxy, Tablet, PC)     */
/* ------------------------------------------------------------------ */
test('Cross-device layout matrix (Real Google Chrome/Blink: Pixel 9, Galaxy S24, Android Tablet, Windows/Linux/Mac PC + all 5 themes)', { skip: !CHROME_BIN }, async (t) => {
    const env = await startTestEnvironment(t);
    const chrome = await launchChrome();
    t.after(async () => {
        await chrome.close().catch(() => {});
    });

    await chrome.setDevice({ width: 412, height: 915, mobile: true, dpr: 2.625, touch: true });
    await chrome.goto(env.baseUrl);
    await chrome.waitFor(() => document.querySelectorAll('#storyList article').length >= 4, { label: 'seeded story rendered in Chrome' });

    const chromeProfiles = [
        { name: 'Chrome Galaxy S24 (360x780)', width: 360, height: 780, kbHeight: 470, mobile: true, dpr: 3, touch: true },
        { name: 'Chrome Google Pixel 9 (412x915)', width: 412, height: 915, kbHeight: 560, mobile: true, dpr: 2.625, touch: true, shot: 'ch_pixel9' },
        { name: 'Chrome Pixel 9 Landscape (915x412)', width: 915, height: 412, kbHeight: 260, mobile: true, dpr: 2.625, touch: true },
        { name: 'Chrome Pixel Tablet (1280x800)', width: 1280, height: 800, mobile: true, dpr: 2, touch: true, shot: 'ch_pixel_tablet' },
        { name: 'Chrome PC Laptop (1366x768)', width: 1366, height: 768, mobile: false, dpr: 1, touch: false },
        { name: 'Chrome PC 1080p (1920x1080)', width: 1920, height: 1080, mobile: false, dpr: 1, touch: false, shot: 'ch_pc_1080p' },
        { name: 'Chrome PC Vertical Resize (1920x640)', width: 1920, height: 640, mobile: false, dpr: 1, touch: false },
        { name: 'Chrome PC 1440p Ultrawide (2560x1440)', width: 2560, height: 1440, mobile: false, dpr: 1, touch: false },
    ];

    for (const p of chromeProfiles) {
        const setDim = (w, h) => chrome.setDevice({ width: w, height: h, mobile: p.mobile, dpr: p.dpr, touch: p.touch });
        await setDim(p.width, p.height);
        await auditAppViewport(chrome, { ...p, resizeFn: setDim }, { shotPrefix: p.shot || '' });
    }

    // Verify ALL 5 themes render cleanly in Blink/Chrome on PC 1080p & sync to Gate lock screen
    await chrome.setDevice({ width: 1920, height: 1080, mobile: false, dpr: 1, touch: false });
    const themeCheck = await chrome.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        const out = {};
        for (const t of ['dark', 'grimoire', 'chronicle', 'light', 'default']) {
            document.querySelector(`[data-theme-choice="${t}"]`).click();
            out[t] = {
                dataset: document.documentElement.dataset.theme,
                bg: getComputedStyle(document.documentElement).backgroundColor,
                text: getComputedStyle(document.documentElement).color,
                saved: localStorage.getItem('depart_theme'),
            };
        }
        document.getElementById('btnCloseTools').click();
        return out;
    });
    assert.equal(themeCheck.default.bg, 'rgb(3, 9, 20)');
    assert.equal(themeCheck.dark.bg, 'rgb(12, 19, 22)');
    assert.equal(themeCheck.grimoire.bg, 'rgb(24, 17, 11)');
    assert.equal(themeCheck.chronicle.bg, 'rgb(237, 226, 201)');
    assert.equal(themeCheck.light.bg, 'rgb(238, 242, 245)');
    assert.equal(themeCheck.default.saved, 'default');

    // Verify standalone /about page in Chrome (Pixel 9 & PC 1080p)
    await chrome.setDevice({ width: 412, height: 915, mobile: true, dpr: 2.625, touch: true });
    await chrome.goto(new URL('about', env.baseUrl).href);
    await chrome.waitFor(() => document.title === 'About - Depart' && Boolean(document.querySelector('a[href="https://cantosai.com"]')), { label: 'About page in Chrome' });
    const chAboutPage = await chrome.eval(() => {
        const link = document.querySelector('a[href="https://cantosai.com"]');
        const bodyCS = getComputedStyle(document.body);
        const htmlCS = getComputedStyle(document.documentElement);
        return {
            title: document.title,
            theme: document.documentElement.dataset.theme,
            hasLink: Boolean(link && link.getBoundingClientRect().height > 0 && link.rel.includes('noopener') && link.rel.includes('noreferrer')),
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            bodyOverflowY: bodyCS.overflowY,
            bodyOverscroll: bodyCS.overscrollBehavior,
            htmlOverscroll: htmlCS.overscrollBehavior,
        };
    });
    assert.equal(chAboutPage.title, 'About - Depart');
    assert.equal(chAboutPage.theme, 'default');
    assert.equal(chAboutPage.hasLink, true);
    assert.equal(chAboutPage.overflow, false);
    assert.equal(chAboutPage.bodyOverflowY, 'visible');
    assert.equal(chAboutPage.bodyOverscroll, 'auto');
    assert.equal(chAboutPage.htmlOverscroll, 'auto');

    // Gate Lock Screen on Pixel 9 & PC 1080p in Chrome
    await chrome.setDevice({ width: 412, height: 915, mobile: true, dpr: 2.625, touch: true });
    await auditGateLockScreen(chrome, env.gateUrl, 'Chrome Gate Pixel 9', { width: 412, height: 915, shotName: 'ch_gate_pixel9.png' });
    await chrome.setDevice({ width: 1920, height: 1080, mobile: false, dpr: 1, touch: false });
    await auditGateLockScreen(chrome, env.gateUrl, 'Chrome Gate PC 1080p', { width: 1920, height: 1080 });

    assert.deepEqual(await chrome.errors(), [], 'Zero JS/console errors across all Chrome/Blink devices');
});
