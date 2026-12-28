/**
 * Fast Cross-OS Full-App End-to-End Test (Real macOS Safari/WebKit or Chrome/Edge CDP).
 *
 * Uses `tests/lib/browser.mjs` (pre-compiled native `tests/.cache/wk-runner` on macOS, or
 * Chrome/Chromium/Edge CDP on Linux/Windows or when `DEPART_E2E_ENGINE=chrome`) against an
 * in-process Depart server on port 0 with an instant streaming fake KoboldCpp.
 * Exercises full stories, Try create/play/discard/keep, iPhone 402x812<->402x416 keyboard geometry,
 * Paced live reveal, incremental <img> preservation, Library search focus, Story Tools, and Reload fast-boot
 * with ZERO external dependencies, ZERO direct store.state mutations, and ZERO access to user stories.
 *
 * Optional screenshot:
 *   DEPART_E2E_SCREENSHOT=/tmp/depart-e2e.png node --test tests/e2e_app_test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDepartServer } from '../server/app.mjs';
import { launchBrowser, resolveBrowserEngine } from './lib/browser.mjs';
import { createTinyPng, startFakeKobold } from './lib/fixtures.mjs';

const BROWSER_ENGINE = resolveBrowserEngine();

test(`Real browser full-app E2E (${BROWSER_ENGINE || 'none'}): story play, Try lifecycle, iPhone keyboard, incremental DOM, Library search & reload fast-boot`, { skip: !BROWSER_ENGINE }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-e2e-'));
    const pwFile = path.join(tmp, '.kcpp-admin-pw');
    fs.writeFileSync(pwFile, 'e2e-admin-secret\n', { mode: 0o600 });

    const fakeKcpp = await startFakeKobold({
        streamChunks: (n) => [
            `Salt spray drifts across the lantern glass (turn ${n}). `,
            'A brass bell rings twice through the mist.',
        ],
        completionText: '1. Inspect the lantern.\n2. Open the harbour door.\n3. Call out into the fog.',
    });
    const srv = await createDepartServer({
        port: 0,
        dataRoot: tmp,
        kcppPort: fakeKcpp.port,
        adminPasswordFile: pwFile,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
    });
    const port = await srv.listen();
    const browser = await launchBrowser({ engine: BROWSER_ENGINE, width: 402, height: 812 });

    t.after(async () => {
        await browser.close().catch(() => {});
        await srv.close().catch(() => {});
        await fakeKcpp.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const baseUrl = `http://127.0.0.1:${port}/`;
    await browser.goto(baseUrl);
    await browser.waitFor(() => document.getElementById('app')?.dataset.ready === '1' && !document.getElementById('emptyState').hidden, { label: 'initial boot empty state' });

    // Switch Text reveal to 'instant' via real Story Tools -> AI UI during multi-turn loops
    // (we switch back to 'sentences' via UI and test real 2-chunk SSE streaming below).
    await browser.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        document.querySelector('[data-reveal="instant"]').click();
        document.getElementById('btnCloseTools').click();
    });

    // 1. Initial load: clean empty state
    const init = await browser.eval(() => ({
        emptyVisible: !document.getElementById('emptyState').hidden,
        articles: document.querySelectorAll('#storyList article').length,
    }));
    assert.equal(init.emptyVisible, true, 'empty state should show on fresh install');
    assert.equal(init.articles, 0);

    // 2. Create New Story -> Start story
    await browser.eval(() => document.getElementById('btnEmptyNew').click());
    await browser.waitFor(() => Boolean(document.getElementById('btnStartNew')), { label: 'New Story form' });
    await browser.eval(() => document.getElementById('btnStartNew').click());
    await browser.waitFor(() => document.querySelectorAll('#storyList article').length === 1, { label: 'opening passage rendered' });

    // 3. Take a Do turn via promptToken + omitted chat
    await browser.eval(() => {
        document.getElementById('btnTakeTurn').click();
        const inp = document.getElementById('composerInput');
        inp.value = 'open the brass lantern';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const afterTyping = await browser.eval(() => ({
        modeLabel: document.getElementById('modeTriggerLabel').textContent,
        composerMode: document.getElementById('composer').dataset.mode,
        sendDisabled: document.getElementById('btnSend').disabled,
    }));
    assert.equal(afterTyping.modeLabel, 'Do', 'typing while unselected must auto-select Do');
    assert.equal(afterTyping.composerMode, 'do');
    assert.equal(afterTyping.sendDisabled, false);

    await browser.eval(() => document.getElementById('btnSend').click());
    await browser.waitFor(() => {
        const arts = document.querySelectorAll('#storyList article');
        return document.getElementById('app').dataset.generating === '0' && arts.length === 3 && arts[2].textContent.includes('(turn 1)');
    }, { label: 'Do turn 1 streamed & persisted' });

    // 4. Resting-bar 1-click Continue -> turn 2
    await browser.eval(() => document.getElementById('btnContinue').click());
    await browser.waitFor(() => {
        const arts = document.querySelectorAll('#storyList article');
        return document.getElementById('app').dataset.generating === '0' && arts.length === 4 && arts[3].textContent.includes('(turn 2)');
    }, { label: 'Continue turn 2 streamed' });

    // 5. Retry (Swipe) -> Version 2 of 2 switcher + Compare modal + flip back to Version 1
    await browser.eval(() => document.getElementById('btnRetry').click());
    await browser.waitFor(() => {
        return document.getElementById('app').dataset.generating === '0'
            && Boolean(document.querySelector('.dep-ver-pill')?.textContent?.includes('Version 2 of 2'));
    }, { label: 'Swipe Version 2 of 2 rendered' });
    const verCheck = await browser.eval(() => {
        document.querySelector('[data-act="compare"]').click();
        const modalOpen = !document.getElementById('modalBackdrop').hidden;
        const choices = document.querySelectorAll('[data-pick-ver]').length;
        document.getElementById('btnCloseModal').click();
        return { modalOpen, choices };
    });
    assert.equal(verCheck.modalOpen, true);
    assert.equal(verCheck.choices, 2);

    // 6. Tap passage 0 -> inline toolbar (with Paint & Edit) -> Focused Passage Editor -> Escape cancel -> Edit -> Save
    const editCheck = await browser.eval(() => {
        const art0 = document.querySelector('#storyList article[data-index="0"]');
        art0.click();
        const hasPaint = !!art0.querySelector('[data-act="paint"]');
        const hasEdit = !!art0.querySelector('[data-act="edit"]');
        art0.querySelector('[data-act="edit"]').click();
        const ed = document.getElementById('passageEditor');
        const ta = ed.querySelector('.dep-edit-input');
        const edVisible = !ed.hidden;
        const taRect = ta.getBoundingClientRect();
        const fontSize = parseFloat(getComputedStyle(ta).fontSize);
        const countBefore = document.getElementById('passageEditorCount').textContent.trim();
        // Cancel via Escape first
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const closedOnEsc = ed.hidden;
        // Re-open, edit, and save
        if (!art0.querySelector('[data-act="edit"]')) art0.click();
        art0.querySelector('[data-act="edit"]').click();
        ta.value = ta.value + ' [edited]';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ed.querySelector('[data-act="save-edit"]').click();
        const closedOnSave = ed.hidden;
        return {
            hasPaint, hasEdit, edVisible, closedOnEsc, closedOnSave,
            taHeight: Math.round(taRect.height), taWidth: Math.round(taRect.width),
            fontSize, countBefore,
        };
    });
    assert.equal(editCheck.hasPaint, true);
    assert.equal(editCheck.hasEdit, true);
    assert.equal(editCheck.edVisible, true, 'focused passage editor overlay should open');
    assert.equal(editCheck.closedOnEsc, true, 'Escape should close passage editor');
    assert.equal(editCheck.closedOnSave, true, 'Save should close passage editor');
    assert.ok(editCheck.taHeight >= 240, `passage editor should be spacious (got ${editCheck.taHeight}px)`);
    assert.ok(editCheck.taWidth >= 300, `passage editor should be full column width (got ${editCheck.taWidth}px)`);
    assert.ok(editCheck.fontSize >= 16, `passage editor font should be >=16px to prevent iOS zoom (got ${editCheck.fontSize}px)`);
    assert.match(editCheck.countBefore, /\d+\s+words?/);
    await browser.waitFor(() => document.querySelector('#storyList article[data-index="0"]')?.textContent?.includes('[edited]'), { label: 'edited passage rendered' });

    // 6b. Composer rapid typing responsiveness check (keeps exact input DOM node without thrash)
    const typingBench = await browser.eval(() => {
        document.getElementById('btnTakeTurn').click();
        const inp = document.getElementById('composerInput');
        const phrase = 'I step quietly past the lantern and inspect the carved oak door.';
        const t0 = performance.now();
        let acc = '';
        for (const ch of phrase) {
            acc += ch;
            inp.value = acc;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const elapsedMs = performance.now() - t0;
        const sameInputNode = document.getElementById('composerInput') === inp;
        const sendEnabled = !document.getElementById('btnSend').disabled;
        const modeActive = document.getElementById('composer').dataset.mode;
        inp.value = '';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btnCloseComposer').click();
        return { chars: phrase.length, elapsedMs: Number(elapsedMs.toFixed(2)), sameInputNode, sendEnabled, modeActive };
    });
    assert.equal(typingBench.sameInputNode, true, 'typing must never recreate #composerInput');
    assert.equal(typingBench.sendEnabled, true);
    assert.ok(typingBench.modeActive, 'typing should auto-activate writing mode');
    assert.ok(typingBench.elapsedMs < 500, `64 rapid keystrokes should stay well under 500ms (got ${typingBench.elapsedMs}ms)`);

    // 7. Start a Try -> verify "0 turns" (never "RAM only"), Continue -> "1 turn", then Discard Try!
    await browser.eval(() => {
        document.getElementById('btnMore').click();
        document.querySelector('[data-menu="try"]').click();
    });
    await browser.waitFor(() => !document.getElementById('tryBar').hidden, { label: 'Try bar visible' });
    const tryInit = await browser.eval(() => ({
        turnsText: document.getElementById('tryTurns').textContent.trim(),
        barText: document.getElementById('tryBar').textContent,
        triesInHeader: !document.getElementById('tryBar').hidden,
    }));
    assert.equal(tryInit.turnsText, '0 turns', 'fresh Try must show 0 turns');
    assert.equal(/ram\s*only/i.test(tryInit.barText), false, 'Try bar must never say RAM only');

    await browser.eval(() => document.getElementById('btnContinue').click());
    await browser.waitFor(() => {
        return document.getElementById('app').dataset.generating === '0'
            && document.getElementById('tryTurns').textContent.trim() === '1 turn';
    }, { label: 'Try turn streamed and counter reached 1 turn' });

    // Discard Try (auto-confirmed by browser driver) -> original 4 passages return intact
    await browser.eval(() => document.getElementById('btnTryDiscard').click());
    await browser.waitFor(() => document.getElementById('tryBar').hidden && document.querySelectorAll('#storyList article').length === 4, { label: 'Try discarded & parent restored' });
    assert.equal(srv.getRelay().memory.all().length, 0, 'Relay must have 0 tries in RAM after discard');

    // 8. Second Try -> Keep as Fork!
    await browser.eval(() => {
        document.getElementById('btnMore').click();
        document.querySelector('[data-menu="try"]').click();
    });
    await browser.waitFor(() => !document.getElementById('tryBar').hidden, { label: 'second Try opened' });
    await browser.eval(() => document.getElementById('btnTryKeep').click());
    await browser.waitFor(() => !document.getElementById('modalBackdrop').hidden && Boolean(document.getElementById('keepTitleInput')), { label: 'Keep Try modal' });
    await browser.eval(() => document.querySelector('#modalFooter .dep-btn-primary').click());
    await browser.waitFor(() => document.getElementById('tryBar').hidden && !document.getElementById('menuParentBtn').hidden, { label: 'Kept fork opened with Back to original' });
    const forkDividerText = await browser.eval(() => document.querySelector('#storyList .dep-branch-divider')?.textContent?.trim() || '');
    assert.ok(forkDividerText.includes('Branched from'), `Expected branch divergence divider in kept fork, got "${forkDividerText}"`);
    assert.equal(srv.getRelay().memory.all().length, 0, 'Relay must have 0 tries in RAM after Keep');

    // 9. Return to original story via Back to original
    await browser.eval(() => {
        document.getElementById('btnMore').click();
        document.getElementById('menuParentBtn').click();
    });
    await browser.waitFor(() => document.getElementById('menuParentBtn').hidden && document.querySelectorAll('#storyList article').length === 4, { label: 'returned to parent story' });

    // 10. Stories Library search keeps #libSearchInput focused across debounced search
    await browser.eval(() => document.getElementById('btnStories').click());
    await browser.waitFor(() => !document.getElementById('librarySheet').hidden && Boolean(document.getElementById('libSearchInput')), { label: 'Library sheet open' });
    const searchCheck = await browser.eval(async () => {
        const inp = document.getElementById('libSearchInput');
        inp.focus();
        inp.value = 'Drowned';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 380));
        const afterInp = document.getElementById('libSearchInput');
        return {
            sameNode: inp === afterInp,
            stillFocused: document.activeElement === afterInp,
            cards: document.querySelectorAll('#libResults .dep-card').length,
        };
    });
    assert.equal(searchCheck.sameNode, true, '#libSearchInput must not be replaced during search');
    assert.equal(searchCheck.stillFocused, true, '#libSearchInput must stay focused (no iPhone keyboard drop)');
    assert.ok(searchCheck.cards >= 1);
    await browser.eval(() => document.getElementById('btnCloseLibrary').click());

    // 11. Story Tools (all 4 tabs, non-crushed AI Card Writer, Picture Cards counter), Finder, Lightbox
    const studioCheck = await browser.eval(() => {
        const t = window.__departTest;
        t.extras.openStoryFinder();
        const finderOpen = !!document.getElementById('dep_finder');
        t.extras.closeFinder();
        const finderClosed = !document.getElementById('dep_finder');
        t.painter.openLightbox([{ url: 'user/images/Depart Narrator/lantern.png', title: 'Test' }], 0);
        const lbOpen = !document.getElementById('lightbox').hidden;
        t.painter.clearSession();
        const lbClosed = document.getElementById('lightbox').hidden;

        document.getElementById('btnTools').click();
        const tabCounts = {};
        for (const tab of ['plot', 'cards', 'memory', 'ai']) {
            document.querySelector(`[data-tab="${tab}"]`).click();
            tabCounts[tab] = document.getElementById('toolsBody').children.length;
        }
        document.querySelector('[data-tab="cards"]').click();
        const picHeader = document.querySelector('#pictureCardsSlot details summary')?.textContent || '';
        document.getElementById('btnAddCard')?.click();
        const studioH = document.querySelector('details.dep-studio-box')?.getBoundingClientRect().height || 0;
        document.getElementById('btnCloseTools').click();
        const toastPE = getComputedStyle(document.getElementById('toastStack')).pointerEvents;
        return { finderOpen, finderClosed, lbOpen, lbClosed, tabCounts, picHeader, studioH, toastPE };
    });
    assert.equal(studioCheck.finderOpen && studioCheck.finderClosed, true);
    assert.equal(studioCheck.lbOpen && studioCheck.lbClosed, true);
    assert.ok(Object.values(studioCheck.tabCounts).every(n => n > 0));
    assert.ok(studioCheck.picHeader.includes('Picture Cards (0)'));
    assert.ok(studioCheck.studioH >= 30, `AI Card Writer should not be flex-crushed (got ${studioCheck.studioH}px)`);
    assert.equal(studioCheck.toastPE, 'none');

    // 11b. World Rules & Voice Archetypes Pack Manager modal: create archetype, save reusable pack & apply to story
    await browser.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="plot"]').click();
        document.getElementById('btnEditWorldRules').click();
    });
    await browser.waitFor(() => !document.getElementById('modalBackdrop').hidden && Boolean(document.getElementById('wrPackName')), { label: 'World Rules Manager modal open' });
    await browser.eval(() => {
        const nameEl = document.getElementById('wrPackName');
        nameEl.value = 'Harbor Mystery Pack';
        document.getElementById('btnWrAddArch').click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('wrArchNoun')), { label: 'Archetype editor view open' });
    await browser.eval(() => {
        document.getElementById('wrArchLabel').value = 'Lantern Keeper';
        document.getElementById('wrArchId').value = 'lantern-keeper';
        document.getElementById('wrArchNoun').value = '\\blantern keeper\\b';
        // Save as reusable pack, then save to story
        const footerBtns = [...document.querySelectorAll('#modalFooter button')];
        footerBtns.find(b => b.textContent.includes('Save as pack')).click();
    });
    await browser.waitFor(() => document.getElementById('toastStack').textContent.includes('Saved reusable pack'), { label: 'reusable pack saved toast' });
    await browser.eval(() => {
        const footerBtns = [...document.querySelectorAll('#modalFooter button')];
        footerBtns.find(b => b.textContent.includes('Save to story')).click();
    });
    await browser.waitFor(() => document.getElementById('modalBackdrop').hidden
        && document.getElementById('plotWorldRulesStatus')?.textContent?.includes('Harbor Mystery Pack'), { label: 'World Rules saved to story' });

    // 11c. Guided In-Browser Local AI Setup modal: opens from Tools -> AI -> Setup, scans loopback, tests live mock backend
    await browser.eval(() => {
        document.querySelector('[data-tab="ai"]').click();
        document.getElementById('btnOpenSetup').click();
    });
    await browser.waitFor(() => !document.getElementById('modalBackdrop').hidden
        && Boolean(document.getElementById('btnSetupProbe'))
        && !document.getElementById('btnSetupRescan')?.disabled, { label: 'Local AI Setup modal scanned' });
    await browser.eval(() => document.getElementById('btnSetupProbe').click());
    await browser.waitFor(() => (document.getElementById('setupProbeStatus')?.textContent || '').includes('Connected'), { label: 'Local AI Setup probe connected' });
    await browser.eval(() => document.querySelector('#modalFooter button').click());
    await browser.waitFor(() => document.getElementById('modalBackdrop').hidden, { label: 'Local AI Setup modal closed' });
    await browser.eval(() => document.getElementById('btnCloseTools').click());

    // 12. Real seeded <img> DOM identity across taps + real 2-chunk SSE sentence-reveal DOM identity
    // (Zero direct store.state mutations — exercises the real server PNG, real Library open, real AI tab toggle & real SSE stream!)
    const origTitle = await browser.eval(() => document.getElementById('storyTitle').textContent.trim());
    const imgDir = path.join(srv.userDirs.userImages, 'Depart Narrator');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'lantern.png'), createTinyPng());
    const mediaStoryLines = [
        { user_name: 'Traveler', character_name: 'Depart Narrator', chat_metadata: { integrity: 'media-check-1', depart: { title: 'Media Reveal Fixture', isolate: true } } },
        {
            is_user: false,
            name: 'Depart Narrator',
            mes: 'A brass harbour lantern glows on the stone pier.',
            extra: { media: [{ url: 'user/images/Depart Narrator/lantern.png', title: 'Lantern' }], media_index: 0 },
        },
        { is_user: false, name: 'Depart Narrator', mes: 'Fog curls softly around the pilings below.' },
    ];
    fs.writeFileSync(
        path.join(srv.userDirs.chats, 'Depart Narrator', 'Media Reveal Fixture.jsonl'),
        `${mediaStoryLines.map(l => JSON.stringify(l)).join('\n')}\n`,
    );

    await browser.eval(() => document.getElementById('btnStories').click());
    await browser.waitFor(() => [...document.querySelectorAll('#libResults .dep-card')].some(c => c.textContent.includes('Media Reveal Fixture')), { label: 'Media Reveal Fixture card in Library' });
    await browser.eval(() => {
        const card = [...document.querySelectorAll('#libResults .dep-card')].find(c => c.textContent.includes('Media Reveal Fixture'));
        card.querySelector('[data-open-story]')?.click() || card.click();
    });
    await browser.waitFor(() => Boolean(document.querySelector('#storyList article[data-index="0"] img.dep-media-img')), { label: 'seeded <img> rendered' });

    const imgCheck = await browser.eval(() => {
        const art0 = document.querySelector('#storyList article[data-index="0"]');
        const imgBefore = art0?.querySelector('img.dep-media-img');
        art0.click();
        const imgAfterSel = document.querySelector('#storyList article[data-index="0"] img.dep-media-img');
        const art1 = document.querySelector('#storyList article[data-index="1"]');
        art1.click();
        const imgAfterOther = document.querySelector('#storyList article[data-index="0"] img.dep-media-img');
        art1.click(); // deselect
        return {
            sameImg: !!imgBefore && imgBefore === imgAfterSel && imgBefore === imgAfterOther,
            decodingAsync: imgBefore?.getAttribute('decoding') === 'async',
        };
    });
    assert.equal(imgCheck.sameImg, true, 'mounted <img> must keep exact DOM identity across taps');
    assert.equal(imgCheck.decodingAsync, true);

    // Switch to 'sentences' reveal via real UI and stream a real 2-chunk timed SSE turn
    await browser.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        document.querySelector('[data-reveal="sentences"]').click();
        document.getElementById('btnCloseTools').click();
    });
    fakeKcpp.setStreamDelayMs(90);
    fakeKcpp.setStreamChunks(() => ['The lantern flickered. ', 'Rain tapped the cold glass.']);
    await browser.eval(() => document.getElementById('btnContinue').click());
    await browser.waitFor(() => {
        const span = document.querySelector('#storyList article[data-index="2"] .dep-sentence-in');
        if (!span) return false;
        window.__e2eFirstSpan = span;
        return true;
    }, { label: 'first sentence <span> mounted during live SSE stream' });
    await browser.waitFor(() => {
        const spans = document.querySelectorAll('#storyList article[data-index="2"] .dep-sentence-in');
        return spans.length >= 2 || document.getElementById('app').dataset.generating === '0';
    }, { label: 'second sentence chunk streamed' });
    const spanIdentity = await browser.eval(() => {
        const firstNow = document.querySelector('#storyList article[data-index="2"] .dep-sentence-in');
        const same = Boolean(window.__e2eFirstSpan && firstNow === window.__e2eFirstSpan);
        delete window.__e2eFirstSpan;
        return { same, text: document.querySelector('#storyList article[data-index="2"]')?.textContent || '' };
    });
    await browser.waitFor(() => document.getElementById('app').dataset.generating === '0', { label: 'timed SSE turn settled' });
    assert.equal(spanIdentity.same, true, 'earlier sentence <span> must keep exact DOM identity across chunks');
    assert.ok(spanIdentity.text.includes('The lantern flickered.'));
    fakeKcpp.setStreamDelayMs(0);

    // Return to original edited story via Library so remaining checks & fast-boot reload inspect it
    await browser.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        document.querySelector('[data-reveal="instant"]').click();
        document.getElementById('btnCloseTools').click();
        document.getElementById('btnStories').click();
    });
    await browser.waitFor(() => !document.getElementById('librarySheet').hidden && document.querySelectorAll('#libResults .dep-card').length >= 2, { label: 'Library reopened to return to original story' });
    await browser.eval((title) => {
        const card = [...document.querySelectorAll('#libResults .dep-card')].find(c => c.textContent.includes(title));
        card?.querySelector('[data-open-story]')?.click() || card?.click();
    }, origTitle);
    await browser.waitFor(() => document.querySelectorAll('#storyList article').length === 4 && document.querySelector('#storyList article[data-index="0"]')?.textContent?.includes('[edited]'), { label: 'returned to original edited story' });

    // 13. Real iPhone Keyboard Layout transitions (402x812 -> 402x416 Do -> Direct -> restore -> 812x340 landscape)
    const checkGeom = async (label, expectedH, expectComp) => {
        const g = await browser.eval(() => {
            const hdr = document.getElementById('depHeader').getBoundingClientRect();
            const story = document.getElementById('storyScroll');
            const sr = story.getBoundingClientRect();
            const dock = document.getElementById('depDock').getBoundingClientRect();
            return {
                hdrTop: hdr.top, hdrBottom: hdr.bottom, hdrH: hdr.height,
                storyTop: sr.top, storyBottom: sr.bottom, storyH: sr.height,
                dockTop: dock.top, dockBottom: dock.bottom, dockH: dock.height,
                compVisible: !document.getElementById('composer').hidden,
                scrollY: window.scrollY,
            };
        });
        assert.ok(g.hdrTop >= -1 && g.hdrH >= 34, `${label}: header visible (${JSON.stringify(g)})`);
        assert.ok(g.storyH >= 80, `${label}: story visible (${JSON.stringify(g)})`);
        assert.ok(Math.abs(g.dockBottom - expectedH) <= 2, `${label}: dock flush with viewport bottom (${g.dockBottom} vs ${expectedH})`);
        assert.equal(g.compVisible, expectComp, `${label}: composer visibility`);
        assert.equal(g.scrollY, 0, `${label}: window.scrollY stays 0`);
    };

    await checkGeom('resting 402x812', 812, false);
    await browser.eval(() => {
        document.getElementById('btnTakeTurn').click();
        const inp = document.getElementById('composerInput');
        inp.value = 'Draft preserved across keyboard transitions';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await browser.resize(402, 416);
    await checkGeom('Do + keyboard 402x416', 416, true);
    const cardW = await browser.eval(() => document.getElementById('composerInput').getBoundingClientRect().width);
    assert.ok(cardW >= 340, `full-width typing card expected >=340px, got ${cardW}px`);

    const iosComposerGuard = await browser.eval(() => {
        document.getElementById('btnModeTrigger').click();
        document.querySelector('#composerStripBody [data-mode="say"]').click();
        const inp = document.getElementById('composerInput');
        const mirror = document.getElementById('composerMirror');
        const footer = document.getElementById('composerFooter');
        const label = document.querySelector('label[for="composerInput"]');
        const footerRect = footer.getBoundingClientRect();
        const taRect = inp.getBoundingClientRect();
        // Tap off into a story paragraph, then refocus #composerInput (and restore unselected passage state)
        const art = document.querySelector('#storyList article.dep-passage');
        art?.click();
        inp.blur();
        inp.focus();
        const focusedAfterRefocus = document.activeElement === inp;
        const placeholderWhenFilled = inp.placeholder;
        art?.click();
        inp.focus();
        return {
            barAboveInput: footerRect.bottom <= taRect.top + 2,
            mirrorAfterInput: Boolean(inp.compareDocumentPosition(mirror) & Node.DOCUMENT_POSITION_FOLLOWING),
            labelText: label?.textContent?.trim() || '',
            name: inp.getAttribute('name'),
            ariaLabel: inp.getAttribute('aria-label'),
            formType: inp.getAttribute('data-form-type'),
            autocorrect: inp.getAttribute('autocorrect'),
            autocapitalize: inp.getAttribute('autocapitalize'),
            placeholderWhenFilled,
            focusedAfterRefocus,
        };
    });
    assert.equal(iosComposerGuard.barAboveInput, true, 'composer button bar must sit above #composerInput away from keyboard');
    assert.equal(iosComposerGuard.mirrorAfterInput, true, '#composerMirror must follow #composerInput in DOM order');
    assert.equal(iosComposerGuard.labelText, 'Story turn');
    assert.equal(iosComposerGuard.name, 'story_turn_prose');
    assert.equal(iosComposerGuard.ariaLabel, 'Story turn');
    assert.equal(iosComposerGuard.formType, 'other');
    assert.equal(iosComposerGuard.autocorrect, 'on');
    assert.equal(iosComposerGuard.autocapitalize, 'sentences');
    assert.equal(iosComposerGuard.placeholderWhenFilled, 'Write your story turn');
    assert.equal(iosComposerGuard.focusedAfterRefocus, true);

    await browser.eval(() => {
        document.getElementById('btnModeTrigger').click();
        document.querySelector('[data-mode="cue"]').click();
    });
    await checkGeom('Cue + keyboard 402x416', 416, true);
    assert.equal(await browser.eval(() => document.getElementById('composer').dataset.mode), 'cue');

    await browser.resize(812, 340);
    await checkGeom('landscape + keyboard 812x340', 340, true);

    await browser.eval(() => document.getElementById('btnCloseComposer').click());
    await browser.resize(402, 812);
    await checkGeom('restored 402x812', 812, false);
    const preservedDraft = await browser.eval(() => {
        document.getElementById('btnTakeTurn').click();
        const val = document.getElementById('composerInput').value;
        document.getElementById('btnCloseComposer').click();
        return val;
    });
    assert.equal(preservedDraft, 'Draft preserved across keyboard transitions');

    // 13b. Themes (Default Cantos AI / Dark / Grimoire / Chronicle / Light), Retry refinement popover, Grouped Fork Tree, Scene & Chapters + Bookmarks, Mac side-panel
    const uxCheck = await browser.eval(async () => {
        const initialTheme = document.documentElement.dataset.theme;
        const initialMeta = document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="ai"]').click();
        document.querySelector('[data-theme-choice="grimoire"]').click();
        const themeGrimoire = document.documentElement.dataset.theme;
        const metaGrimoire = document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
        const savedGrimoire = localStorage.getItem('depart_theme');
        document.querySelector('[data-theme-choice="chronicle"]').click();
        const themeChronicle = document.documentElement.dataset.theme;
        const metaChronicle = document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
        document.querySelector('[data-theme-choice="light"]').click();
        const themeLight = document.documentElement.dataset.theme;
        const metaLight = document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
        document.querySelector('[data-theme-choice="dark"]').click();
        const themeDark = document.documentElement.dataset.theme;
        document.querySelector('[data-theme-choice="default"]').click();
        const themeDefault = document.documentElement.dataset.theme;
        const metaDefault = document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
        const savedDefault = localStorage.getItem('depart_theme');
        const gateCoverBg = getComputedStyle(document.getElementById('gateCover')).backgroundColor;
        const lightboxBg = getComputedStyle(document.getElementById('lightbox')).backgroundColor;
        document.getElementById('btnCloseTools').click();

        // Thumb-zone Retry refinement popover & slimmer #moreMenu
        const moreHasOldRetry = Boolean(document.querySelector('#moreMenu [data-menu="extend"], #moreMenu [data-menu="retry-note"], #moreMenu [data-menu="versions"]'));
        document.getElementById('btnRetryMore').click();
        const retryPopoverOpen = !document.getElementById('retryPopover').hidden;
        const retryActCount = document.querySelectorAll('#retryPopover [data-retry-act]').length;
        document.getElementById('btnRetryMore').click();

        // Bookmark passage 0 & verify Scene & Chapters drawer
        document.querySelector('#storyList article[data-index="0"]').click();
        document.querySelector('.dep-passage-bar [data-act="bookmark"]').click();
        const hasBookmarkedClass = document.querySelector('#storyList article[data-index="0"]').classList.contains('is-bookmarked');
        document.querySelector('#moreMenu [data-menu="scene"]').click();
        const sceneOpen = !document.getElementById('sceneSheet').hidden;
        const sceneHasBookmark = document.getElementById('sceneBody').textContent.includes('Passage 1');
        document.querySelector('#sceneBody [data-rm-bookmark="0"]')?.click();
        document.getElementById('btnCloseScene').click();
        document.querySelector('#storyList article[data-index="0"]').click(); // deselect

        return {
            initialTheme, initialMeta, themeGrimoire, metaGrimoire, savedGrimoire, themeChronicle, metaChronicle,
            themeLight, metaLight, themeDark, themeDefault, metaDefault, savedDefault, gateCoverBg, lightboxBg,
            moreHasOldRetry, retryPopoverOpen, retryActCount,
            hasBookmarkedClass, sceneOpen, sceneHasBookmark,
        };
    });
    assert.equal(uxCheck.initialTheme, 'default');
    assert.equal(uxCheck.initialMeta, '#030914');
    assert.equal(uxCheck.themeGrimoire, 'grimoire');
    assert.equal(uxCheck.metaGrimoire, '#18110b');
    assert.equal(uxCheck.savedGrimoire, 'grimoire');
    assert.equal(uxCheck.themeChronicle, 'chronicle');
    assert.equal(uxCheck.metaChronicle, '#e8dbc0');
    assert.equal(uxCheck.themeLight, 'light');
    assert.equal(uxCheck.metaLight, '#eef2f5');
    assert.equal(uxCheck.themeDark, 'dark');
    assert.equal(uxCheck.themeDefault, 'default');
    assert.equal(uxCheck.metaDefault, '#030914');
    assert.equal(uxCheck.savedDefault, 'default');
    assert.equal(uxCheck.gateCoverBg, 'rgb(3, 9, 20)', 'Privacy veil matches Cantos AI Default midnight background');
    assert.equal(uxCheck.lightboxBg, 'rgba(3, 9, 20, 0.96)', 'Lightbox matches Cantos AI Default gallery chrome');
    assert.equal(uxCheck.moreHasOldRetry, false, 'Extend / Retry with note / Versions moved out of top More menu');
    assert.equal(uxCheck.retryPopoverOpen, true);
    assert.equal(uxCheck.retryActCount, 4);
    assert.equal(uxCheck.hasBookmarkedClass, true);
    assert.equal(uxCheck.sceneOpen, true);
    assert.equal(uxCheck.sceneHasBookmark, true);

    // Grouped fork tree in Library (kept fork from step 8 nested under parent story!)
    await browser.eval(() => document.getElementById('btnStories').click());
    await browser.waitFor(() => Boolean(document.querySelector('#libResults [data-toggle-tree]')), { label: 'grouped fork toggle in Library' });
    const treeCheck = await browser.eval(() => {
        const toggle = document.querySelector('#libResults [data-toggle-tree]');
        const hadTreeBefore = Boolean(document.querySelector('#libResults .dep-fork-tree'));
        toggle.click();
        const hasTreeAfter = Boolean(document.querySelector('#libResults .dep-fork-tree'));
        const forkChildCount = document.querySelectorAll('#libResults .dep-card-fork-child').length;
        document.getElementById('btnCloseLibrary').click();
        return { label: toggle.textContent, hadTreeBefore, hasTreeAfter, forkChildCount };
    });
    assert.ok(treeCheck.label.includes('1 fork'), `Expected "1 fork" toggle, got ${treeCheck.label}`);
    assert.equal(treeCheck.hadTreeBefore, false);
    assert.equal(treeCheck.hasTreeAfter, true);
    assert.equal(treeCheck.forkChildCount, 1);

    // Wide-screen Mac docked right side-panel (>= 1100px) + Mac keyboard shortcuts (⌘\, ⇧⌘\, ⌘K, [ / ])
    await browser.resize(1280, 800);
    const macSplit = await browser.eval(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', metaKey: true, bubbles: true }));
        const hasSide = document.getElementById('app').classList.contains('has-side-panel');
        const toolRect = document.getElementById('toolsSheet').getBoundingClientRect();
        const storyRect = document.getElementById('storyScroll').getBoundingClientRect();
        const sceneBtnVisible = getComputedStyle(document.getElementById('btnScene')).display !== 'none';
        // ⇧⌘\ switches directly to Scene & Chapters side panel
        document.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', metaKey: true, shiftKey: true, bubbles: true }));
        const sceneShortcutOpen = !document.getElementById('sceneSheet').hidden && document.getElementById('toolsSheet').hidden;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const escClosed = document.getElementById('sceneSheet').hidden;
        // ⌘K opens & closes Find in story
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
        const cmdKOpen = Boolean(document.getElementById('dep_finder'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
        const cmdKClosed = !document.getElementById('dep_finder');
        // [ / ] flips versions on latest narrator passage (which has 2 swipes from step 5)
        const verPillText = () => document.querySelector('.dep-ver-pill')?.textContent?.trim() || '';
        const pillBefore = verPillText();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true }));
        const pillAfterLeft = verPillText();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true }));
        const pillAfterRight = verPillText();
        return {
            hasSide, toolW: Math.round(toolRect.width), toolLeft: Math.round(toolRect.left),
            storyW: Math.round(storyRect.width), sceneBtnVisible,
            sceneShortcutOpen, escClosed, cmdKOpen, cmdKClosed,
            pillBefore, pillAfterLeft, pillAfterRight,
        };
    });
    assert.equal(macSplit.hasSide, true);
    assert.equal(macSplit.toolW, 420, `Mac side panel width should be 420px (got ${macSplit.toolW})`);
    assert.ok(macSplit.toolLeft >= 850, `Mac side panel should dock on the right (got left=${macSplit.toolLeft})`);
    assert.ok(macSplit.storyW >= 700, `Story column stays live beside side panel (got width=${macSplit.storyW})`);
    assert.equal(macSplit.sceneBtnVisible, true, 'Scene button visible in wide header');
    assert.equal(macSplit.sceneShortcutOpen, true, '⇧⌘\\ should open Scene & Chapters');
    assert.equal(macSplit.escClosed, true, 'Escape should close docked panel');
    assert.equal(macSplit.cmdKOpen && macSplit.cmdKClosed, true, '⌘K should toggle Find in story');
    assert.ok(macSplit.pillBefore.includes('Version 2 of 2'), `Expected Version 2 of 2 before [, got "${macSplit.pillBefore}"`);
    assert.ok(macSplit.pillAfterLeft.includes('Version 1 of 2'), `[ should flip to Version 1 of 2 (got "${macSplit.pillAfterLeft}")`);
    assert.ok(macSplit.pillAfterRight.includes('Version 2 of 2'), `] should flip back to Version 2 of 2 (got "${macSplit.pillAfterRight}")`);

    // Cross-device sizing checks: desktop vertical shrink (must NOT stick .kb-open), tablet (768x1024), narrow phone (360x640)
    await browser.resize(1280, 620);
    await checkGeom('desktop shrink 1280x620', 620, false);
    const deskKb = await browser.eval(() => ({
        kbOpen: document.getElementById('app').classList.contains('kb-open'),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    }));
    assert.equal(deskKb.kbOpen, false, 'desktop vertical window shrink must not falsely set .kb-open');
    assert.equal(deskKb.overflowX, false, 'zero horizontal overflow at 1280x620');

    await browser.resize(768, 1024);
    await checkGeom('tablet 768x1024', 1024, false);

    await browser.resize(360, 640);
    await checkGeom('narrow phone 360x640', 640, false);
    const narrowCheck = await browser.eval(() => {
        const hdr = document.getElementById('depHeader').getBoundingClientRect();
        const dock = document.getElementById('depDock').getBoundingClientRect();
        return {
            hdrRight: Math.round(hdr.right),
            dockRight: Math.round(dock.right),
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
    });
    assert.ok(narrowCheck.hdrRight <= 361 && narrowCheck.dockRight <= 361, `header/dock fit inside 360px width (${JSON.stringify(narrowCheck)})`);
    assert.equal(narrowCheck.overflowX, false, 'zero horizontal overflow at 360x640');

    await browser.resize(402, 812);

    // 14. Reload fast-boot (depart_last_story_v1): reopens saved story directly with edits intact!
    await browser.reload();
    await browser.waitFor(() => {
        const arts = document.querySelectorAll('#storyList article');
        return document.getElementById('app')?.dataset.ready === '1' && arts.length === 4 && arts[0].textContent.includes('[edited]');
    }, { label: 'fast-boot reload restored saved story' });

    // Verify passages have real painted geometry (catches WebKit content-visibility blank-paint regressions!)
    const visibleAfterReload = await browser.eval(() => {
        const sr = document.getElementById('storyScroll').getBoundingClientRect();
        const rects = [...document.querySelectorAll('#storyList article')].map(el => el.getBoundingClientRect());
        const visibleCount = rects.filter(r => r.height > 10 && r.bottom > sr.top && r.top < sr.bottom).length;
        return { visibleCount, total: rects.length };
    });
    assert.ok(visibleAfterReload.visibleCount >= 2, `Expected visible painted passages after reload, got ${JSON.stringify(visibleAfterReload)}`);

    if (process.env.DEPART_E2E_SCREENSHOT) {
        await browser.eval(() => new Promise(r => setTimeout(r, 50)));
        await browser.screenshot(process.env.DEPART_E2E_SCREENSHOT);
    }

    // 15. Zero console errors or uncaught exceptions across the entire run!
    const errors = await browser.errors();
    assert.deepEqual(errors, [], `Expected 0 browser errors, got: ${JSON.stringify(errors)}`);
});

test(`Real browser Cast & Portrait Studio E2E (${BROWSER_ENGINE || 'none'}): World Rules Mood words, Story Card Size/Contact Sheet/Portrait Studio, See Cast strip (mobile+desktop) & /guide anchors`, { skip: !BROWSER_ENGINE }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-e2e-cast-'));
    const pwFile = path.join(tmp, '.kcpp-admin-pw');
    fs.writeFileSync(pwFile, 'e2e-cast-secret\n', { mode: 0o600 });

    const tinyPng = createTinyPng();
    const modelsRoot = path.join(tmp, 'models');
    const zimageModel = path.join(modelsRoot, 'zimage', 'mflux-4bit');
    fs.mkdirSync(zimageModel, { recursive: true });
    const imgModelsDir = path.join(modelsRoot, 'image_models');
    const kleinDir = path.join(imgModelsDir, 'standard', 'Klein-4B');
    fs.mkdirSync(kleinDir, { recursive: true });
    fs.writeFileSync(path.join(kleinDir, 'model.json'), JSON.stringify({ name: 'Klein 4B', kind: 'flux2-klein-4b' }));

    const hfCache = path.join(tmp, 'hf-cache');
    fs.mkdirSync(path.join(hfCache, 'models--black-forest-labs--FLUX.2-klein-4B', 'snapshots', 'rev1', 'transformer'), { recursive: true });
    const prevHfHub = process.env.HF_HUB_CACHE;
    process.env.HF_HUB_CACHE = hfCache;

    const paintLogPath = path.join(tmp, 'paint-jobs.jsonl');
    const fakePainterScript = path.join(tmp, 'fake_painter.mjs');
    fs.writeFileSync(fakePainterScript, `
import fs from 'node:fs';
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
fs.appendFileSync(${JSON.stringify(paintLogPath)}, JSON.stringify(job) + '\\n');
const pngB64 = ${JSON.stringify(tinyPng.toString('base64'))};
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ event: 'loaded', seconds: 0.01 });
for (const it of job.items) {
    emit({ event: 'done', id: it.id, seconds: 0.01, jpeg: pngB64, engine: 'FLUX.2-klein-4B' });
}
emit({ event: 'finished', seconds: 0.02 });
`);

    // Fake KoboldCpp supporting admin unload/reload so real Relay exclusive paint jobs execute instantaneously
    let modelLoaded = true;
    const fakeKcpp = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                let body = null;
                try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { /* ignore */ }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (req.url === '/api/v1/model') return res.end(JSON.stringify({ result: modelLoaded ? 'koboldcpp/glistening-gem-31b-v2.2' : 'Inactive' }));
                if (req.url === '/props') return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }));
                if (req.url === '/api/extra/perf') return res.end(JSON.stringify({ idle: true, queue: 0, quiet: true, total_gens: 0 }));
                if (req.url === '/api/admin/reload_config') {
                    modelLoaded = body?.filename !== 'unload_model';
                    return res.end(JSON.stringify({ success: true }));
                }
                if (req.url === '/api/admin/check_state') return res.end(JSON.stringify({ success: true, old_states: [{ tokens: 0, size: 0 }], new_tokens: 0, new_state_size: 0 }));
                if (req.url === '/api/admin/clear_state' || req.url === '/api/extra/abort') return res.end(JSON.stringify({ success: true, ok: true }));
                if (req.url === '/api/extra/tokencount') return res.end(JSON.stringify({ value: 2, ids: [1, 2] }));
                if (req.url === '/api/extra/detokenize') return res.end(JSON.stringify({ result: 'Ja' }));
                if (req.url === '/v1/completions') {
                    return res.end(JSON.stringify({ choices: [{ text: 'Inside the lantern workshop, Mira glares beside Rook under warm amber lamplight.' }] }));
                }
                res.end(JSON.stringify({ ok: true }));
            });
        });
        s.listen(0, '127.0.0.1', () => resolve({
            port: s.address().port,
            close: () => new Promise(r => { s.close(r); s.closeAllConnections?.(); }),
        }));
    });

    const srv = await createDepartServer({
        port: 0,
        dataRoot: tmp,
        modelsDir: modelsRoot,
        imageModelsDir: imgModelsDir,
        kcpp: { port: fakeKcpp.port, adminPasswordFile: pwFile, minFreeGB: 0.001 },
        painter: {
            provider: 'mflux',
            python: process.execPath,
            script: fakePainterScript,
            model: zimageModel,
            minFreeGB: 0.001,
        },
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
    });
    const port = await srv.listen();
    const browser = await launchBrowser({ engine: BROWSER_ENGINE, width: 402, height: 812 });

    t.after(async () => {
        if (prevHfHub === undefined) delete process.env.HF_HUB_CACHE;
        else process.env.HF_HUB_CACHE = prevHfHub;
        await browser.close().catch(() => {});
        await srv.close().catch(() => {});
        await fakeKcpp.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const baseUrl = `http://127.0.0.1:${port}/`;
    const pingRes = await (await fetch(`${baseUrl}api/relay/paint/ping`)).json();
    assert.equal(pingRes.available, true, `Expected fake painter ping available=true, got ${JSON.stringify(pingRes)}`);
    assert.equal(pingRes.autoSupportsRefs, true, `Expected autoSupportsRefs=true, got ${JSON.stringify(pingRes)}`);
    await browser.goto(baseUrl);
    await browser.waitFor(() => document.getElementById('app')?.dataset.ready === '1' && !document.getElementById('emptyState').hidden, { label: 'cast E2E initial boot' });
    // Offscreen WKWebView reports document.hidden=true, which pauses painter.js status polling.
    // Simulate a foreground Safari window so real paint polling runs normally.
    await browser.eval(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
    });

    // 1. Create a story so we have an active story + primary Story Card book
    await browser.eval(() => document.getElementById('btnEmptyNew').click());
    await browser.waitFor(() => Boolean(document.getElementById('btnStartNew')), { label: 'New Story form' });
    await browser.eval(() => document.getElementById('btnStartNew').click());
    await browser.waitFor(() => document.querySelectorAll('#storyList article').length === 1, { label: 'opening passage rendered' });
    await browser.waitFor(() => Boolean(window.__departTest?.painter?.imageModels?.checked && window.__departTest?.painter?.imageModels?.available), { label: 'painter ping & image models ready' });

    // 2. World Rules -> Painter Rules: casual Mood words above Detail Triggers + Advanced disclosure
    await browser.eval(() => {
        document.getElementById('btnTools').click();
        document.querySelector('[data-tab="plot"]').click();
        document.getElementById('btnEditWorldRules').click();
    });
    await browser.waitFor(() => !document.getElementById('modalBackdrop').hidden && Boolean(document.getElementById('btnWrEditPainter')), { label: 'World Rules overview open' });
    await browser.eval(() => document.getElementById('btnWrEditPainter').click());
    await browser.waitFor(() => Boolean(document.getElementById('btnWrAddMood')), { label: 'Painter Rules subeditor open' });

    const wrCheck = await browser.eval(() => {
        const body = document.getElementById('modalBody');
        const htmlText = body.innerHTML;
        const moodIdx = htmlText.indexOf('Mood words');
        const trigIdx = htmlText.indexOf('Visual Detail Triggers');
        const learnLink = body.querySelector('a[href="/guide#mood-words"]');
        const smileRow = body.querySelector('[data-wr-mood-row][data-mood-key="ref_smiling"]');
        const smileLabelInput = smileRow?.querySelector('[data-f="label"]');
        const smileWordsInput = smileRow?.querySelector('[data-f="words"]');
        const poseDetails = body.querySelector('details[data-wr-details="poseStates"]');
        const poseSummary = poseDetails?.querySelector('summary')?.textContent?.trim() || '';
        const poseWasCollapsed = Boolean(poseDetails && !poseDetails.open);
        // Add extra word to Smiling preset
        if (smileWordsInput) smileWordsInput.value = 'chuffed, tickled pink';
        document.getElementById('btnWrAddMood').click();
        return {
            moodAboveTriggers: moodIdx > 0 && trigIdx > moodIdx,
            learnHref: learnLink?.getAttribute('href') || '',
            learnTarget: learnLink?.getAttribute('target') || '',
            learnRel: learnLink?.getAttribute('rel') || '',
            smileReadOnly: Boolean(smileLabelInput?.readOnly),
            smilePh: smileWordsInput?.placeholder || '',
            poseSummary,
            poseWasCollapsed,
        };
    });
    assert.equal(wrCheck.moodAboveTriggers, true, 'Mood words card must appear above Visual Detail Triggers');
    assert.equal(wrCheck.learnHref, '/guide#mood-words');
    assert.equal(wrCheck.learnTarget, '_blank');
    assert.equal(wrCheck.learnRel, 'noopener');
    assert.equal(wrCheck.smileReadOnly, true, 'built-in preset mood label must be read-only');
    assert.match(wrCheck.smilePh, /built-in:/i);
    assert.equal(wrCheck.poseSummary, 'Advanced: pose states & regex');
    assert.equal(wrCheck.poseWasCollapsed, true, 'Advanced pose states disclosure must start collapsed');

    // Fill new custom mood "Sulky" and save World Rules to story
    await browser.eval(() => {
        const customRow = [...document.querySelectorAll('[data-wr-mood-row][data-mood-preset="0"]')].at(-1);
        customRow.querySelector('[data-f="label"]').value = 'Sulky';
        customRow.querySelector('[data-f="words"]').value = 'pout, sulk';
        const saveBtn = [...document.querySelectorAll('#modalFooter button')].find(b => b.textContent.includes('Save to story'));
        saveBtn.click();
    });
    await browser.waitFor(() => document.getElementById('modalBackdrop').hidden, { label: 'World Rules saved to story' });

    // 3. Story Card: Mira with Size + Compared to, Paint base portrait, 6-tile Expression Contact Sheet, and Portrait Studio 3-to-compare A/B/C
    await browser.eval(() => {
        document.querySelector('[data-tab="cards"]').click();
        document.getElementById('btnAddCard').click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('cName')), { label: 'new card editor open' });
    const sizeCheck = await browser.eval(() => {
        document.getElementById('cName').value = 'Mira';
        document.getElementById('cKeys').value = 'Mira';
        document.getElementById('cContent').value = 'Mira is a clockwork mechanic.';
        document.getElementById('cLooks').value = 'copper goggles and dark wool coat';
        const sizeHelp = document.querySelector('#cSizeField a[href="/guide#character-size"]');
        document.querySelector('[data-card-scale="short"]').click();
        document.getElementById('btnAddScaleNote').click();
        document.getElementById('cScaleNote').value = 'shorter than Rook';
        document.getElementById('btnCardSave').click();
        return { sizeHelpHref: sizeHelp?.getAttribute('href') || '', sizeHelpTarget: sizeHelp?.getAttribute('target') || '' };
    });
    assert.equal(sizeCheck.sizeHelpHref, '/guide#character-size');
    assert.equal(sizeCheck.sizeHelpTarget, '_blank');
    await browser.waitFor(() => document.getElementById('toolsBody').textContent.includes('Mira') && Boolean(document.getElementById('btnAddCard')), { label: 'Mira card saved' });

    // Re-open Mira and verify Size persisted + Paint base portrait
    await browser.eval(() => {
        const cardBtn = [...document.querySelectorAll('#toolsBody [data-edit-card]')].find(b => b.closest('.dep-card')?.textContent?.includes('Mira'));
        cardBtn.click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('btnPaintPortrait')), { label: 'Mira editor reopened' });
    const miraCardCheck = await browser.eval(() => ({
        shortActive: document.querySelector('[data-card-scale="short"]')?.classList.contains('is-active') || false,
        scaleNoteVal: document.getElementById('cScaleNote')?.value || '',
        castHelpHref: document.querySelector('a[href="/guide#cast-portraits"]')?.getAttribute('href') || '',
        exprHelpHref: document.querySelector('#cardExpressionsBox a[href="/guide#expression-portraits"]')?.getAttribute('href') || '',
        tileCount: document.querySelectorAll('#cardExpressionsBox [data-expr-tile]').length,
        hasSulkySlot: Boolean(document.querySelector('#cardExpressionsBox [data-expr-tile="ref_sulky"]')),
        terrifiedCap: document.querySelector('#cardExpressionsBox [data-expr-tile="ref_terrified"] .dep-contact-cap')?.textContent?.trim() || '',
        hasExprCues: Boolean(document.getElementById('cExprCues')),
    }));
    assert.equal(miraCardCheck.shortActive, true, 'Size Short chip must persist active');
    assert.equal(miraCardCheck.scaleNoteVal, 'shorter than Rook');
    assert.equal(miraCardCheck.castHelpHref, '/guide#cast-portraits');
    assert.equal(miraCardCheck.exprHelpHref, '/guide#expression-portraits');
    assert.equal(miraCardCheck.tileCount, 6, '5 presets + 1 custom Sulky slot from World Rules');
    assert.equal(miraCardCheck.hasSulkySlot, true);
    assert.equal(miraCardCheck.terrifiedCap, 'Very Scared', 'tile caption must use short label before /');
    assert.equal(miraCardCheck.hasExprCues, true);

    // Paint base portrait for Mira
    await browser.eval(() => document.getElementById('btnPaintPortrait').click());
    await browser.waitFor(() => Boolean(document.getElementById('btnTweakPortrait')), { label: 'Mira base portrait painted & Tweak chip shown', timeoutMs: 15000 });

    // Open Portrait Studio (Tweak…) -> verify 480px modal, Framing only (no Change strength), 3 to compare, unsaved-close guard, Keep B
    await browser.eval(() => document.getElementById('btnTweakPortrait').click());
    await browser.waitFor(() => !document.getElementById('modalBackdrop').hidden && Boolean(document.getElementById('psRequest')), { label: 'Portrait Studio Step 1 open' });
    const studioStep1 = await browser.eval(() => {
        const modalW = Math.round(document.getElementById('modalDialog').getBoundingClientRect().width);
        const bodyText = document.getElementById('modalBody').textContent || '';
        const helpLink = document.querySelector('#modalBody a[href="/guide#portrait-tweak"]');
        document.getElementById('psRequest').value = 'add round brass glasses';
        document.getElementById('psRequest').dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-ps-count="3"]').click();
        return {
            modalW,
            hasFraming: Boolean(document.getElementById('psFraming')),
            hasChangeStrength: /change strength/i.test(bodyText),
            helpHref: helpLink?.getAttribute('href') || '',
        };
    });
    assert.ok(studioStep1.modalW <= 482, `Portrait Studio must fit existing 480px modal (got ${studioStep1.modalW}px)`);
    assert.equal(studioStep1.hasFraming, true);
    assert.equal(studioStep1.hasChangeStrength, false, 'placebo Change strength must be omitted');
    assert.equal(studioStep1.helpHref, '/guide#portrait-tweak');

    await browser.eval(() => [...document.querySelectorAll('#modalFooter button')].find(b => b.textContent.includes('Paint tweak')).click());
    await browser.waitFor(() => document.querySelectorAll('#modalBody [data-ps-pick]').length === 4, { label: 'Portrait Studio Step 3 A/B/C/Original rendered', timeoutMs: 15000 });

    const studioStep3 = await browser.eval(() => {
        // Pick B (index 1), test unsaved-close guard, cancel back to Keep looking, then Keep B
        document.querySelectorAll('#modalBody [data-ps-pick]')[1].click();
        const keepBeforeClose = [...document.querySelectorAll('#modalFooter button')].map(b => b.textContent.trim());
        document.getElementById('btnCloseModal').click();
        const confirmFooter = document.getElementById('modalFooter').textContent.trim();
        [...document.querySelectorAll('#modalFooter button')].find(b => b.textContent.includes('Keep looking')).click();
        const restoredFooter = [...document.querySelectorAll('#modalFooter button')].map(b => b.textContent.trim());
        [...document.querySelectorAll('#modalFooter button')].find(b => b.textContent.trim() === 'Keep B').click();
        return { keepBeforeClose, confirmFooter, restoredFooter };
    });
    assert.ok(studioStep3.keepBeforeClose.includes('Keep B'));
    assert.match(studioStep3.confirmFooter, /Discard 3 unsaved versions\?/);
    assert.ok(studioStep3.restoredFooter.includes('Keep B'));
    await browser.waitFor(() => document.getElementById('modalBackdrop').hidden, { label: 'Portrait Studio closed after Keep B' });

    // Create Pipkin (paint portrait; verify Match another character… chip is present before painting) and Rook (text-only, no portrait)
    await browser.eval(() => {
        document.getElementById('btnCardBack').click();
        document.getElementById('btnAddCard').click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('cName')), { label: 'Pipkin new card form' });
    await browser.eval(() => {
        document.getElementById('cName').value = 'Pipkin';
        document.getElementById('cKeys').value = 'Pipkin';
        document.getElementById('cContent').value = 'Pipkin is a nimble lantern apprentice.';
        document.getElementById('cLooks').value = 'green vest and bright eyes';
        document.getElementById('btnCardSave').click();
    });
    await browser.waitFor(() => document.getElementById('toolsBody').textContent.includes('Pipkin') && Boolean(document.getElementById('btnAddCard')), { label: 'Pipkin saved' });
    await browser.eval(() => {
        const cardBtn = [...document.querySelectorAll('#toolsBody [data-edit-card]')].find(b => b.closest('.dep-card')?.textContent?.includes('Pipkin'));
        cardBtn.click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('btnPaintPortrait')), { label: 'Pipkin editor open' });
    const hasMatchChip = await browser.eval(() => Boolean(document.getElementById('btnMatchPortrait')));
    assert.equal(hasMatchChip, true, 'Match another character… must show when card has no portrait and another card does');
    await browser.eval(() => document.getElementById('btnPaintPortrait').click());
    await browser.waitFor(() => Boolean(document.getElementById('btnTweakPortrait')), { label: 'Pipkin portrait painted', timeoutMs: 15000 });

    await browser.eval(() => {
        document.getElementById('btnCardBack').click();
        document.getElementById('btnAddCard').click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('cName')), { label: 'Rook new card form' });
    await browser.eval(() => {
        document.getElementById('cName').value = 'Rook';
        document.getElementById('cKeys').value = 'Rook';
        document.getElementById('cContent').value = 'Rook keeps the harbour bell.';
        document.getElementById('cLooks').value = 'tall harbour watchman in dark coat';
        document.getElementById('btnCardSave').click();
    });
    await browser.waitFor(() => document.getElementById('toolsBody').textContent.includes('Rook') && Boolean(document.getElementById('btnAddCard')), { label: 'Rook saved' });

    // Verify World Rules Capture story's cards preserves Mira's Size & Compared-to fields
    await browser.eval(() => {
        document.querySelector('[data-tab="plot"]').click();
        document.getElementById('btnEditWorldRules').click();
    });
    await browser.waitFor(() => !document.getElementById('modalBackdrop').hidden && Boolean(document.getElementById('btnWrCaptureCards')), { label: 'World Rules capture open' });
    await browser.eval(() => {
        document.getElementById('btnWrCaptureCards').click();
        const saveBtn = [...document.querySelectorAll('#modalFooter button')].find(b => b.textContent.includes('Save to story'));
        saveBtn.click();
    });
    await browser.waitFor(() => document.getElementById('modalBackdrop').hidden, { label: 'World Rules captured cards saved' });
    const capturedMira = await browser.eval(() => {
        const cards = window.__departTest.store.getMeta()?.worldRules?.starterCards || [];
        return cards.find(c => c.comment === 'Mira') || null;
    });
    assert.equal(capturedMira?.depart_scale, 'short', 'World Rules capture must preserve depart_scale');
    assert.equal(capturedMira?.depart_scale_note, 'shorter than Rook', 'World Rules capture must preserve depart_scale_note');
    await browser.eval(() => document.getElementById('btnCloseTools').click());

    // 4. Mobile See Composer: Live Cast & Moods strip, 0px height change, keyboard focus retention, overrides & NSFW refs-off status
    await browser.resize(402, 416);
    await browser.eval(() => {
        document.getElementById('btnTakeTurn').click();
        document.getElementById('btnModeTrigger').click();
        document.querySelector('[data-mode="see"]').click();
        const inp = document.getElementById('composerInput');
        inp.focus();
        inp.value = 'Mira feels chuffed while Pipkin and Rook wait nearby.';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await browser.waitFor(() => !document.getElementById('btnSeeCast').hidden && document.getElementById('btnSeeCast').textContent.includes('Cast 3'), { label: 'See Cast 3 token appeared after 250ms debounce' });

    const mobileCastCheck = await browser.eval(() => {
        const inp = document.getElementById('composerInput');
        inp.focus();
        const compRectBefore = document.getElementById('composer').getBoundingClientRect();
        const castBtn = document.getElementById('btnSeeCast');
        const avatarCount = castBtn.querySelectorAll('.dep-avatar-xs').length;
        const dimBefore = castBtn.classList.contains('is-dim');

        // Tap Cast token with mousedown + click (verifies keepFocusOnButtons)
        castBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        castBtn.click();
        const compRectAfter = document.getElementById('composer').getBoundingClientRect();
        const focusAfterOpenStrip = document.activeElement === inp;
        const stripText = document.getElementById('composerStripBody').textContent || '';
        const helpChip = document.querySelector('#composerStripBody a[href="/guide#see-cast-preview"]');
        helpChip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        const focusAfterHelpMousedown = document.activeElement === inp;
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;

        // Tap Mira chip -> Mood sub-strip -> Angry
        const miraChip = [...document.querySelectorAll('#composerStripBody [data-cast-key]')].find(b => b.textContent.includes('Mira'));
        miraChip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        miraChip.click();
        const moodSubText = document.getElementById('composerStripBody').textContent || '';
        const angryChip = document.querySelector('#composerStripBody [data-cast-mood="ref_angry"]');
        angryChip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        angryChip.click();
        const focusAfterMood = document.activeElement === inp;

        // Tap Pipkin chip -> Leave out
        const pipChip = [...document.querySelectorAll('#composerStripBody [data-cast-key]')].find(b => b.textContent.includes('Pipkin'));
        pipChip.click();
        document.querySelector('#composerStripBody [data-strip-act="cast-leave-out"]').click();
        const struckPipkin = Boolean(document.querySelector('#composerStripBody s')?.textContent?.includes('Pipkin'));
        const hasReset = Boolean(document.querySelector('#composerStripBody [data-strip-act="cast-reset"]'));

        // Return to footer and check accent state + Cast 2 count
        document.getElementById('btnStripBack').click();
        const tokenAfterOverride = document.getElementById('btnSeeCast').textContent.trim();
        const accentAfterOverride = !document.getElementById('btnSeeCast').classList.contains('is-dim');

        // Toggle NSFW: On -> verify refs-off status notice is unclipped at scrollLeft=0 even when Mira has an override, then toggle back Off
        document.getElementById('btnSeeNsfw').click();
        document.getElementById('btnSeeCast').click();
        const stripEl = document.getElementById('composerStripBody');
        const statusEl = stripEl.querySelector('.dep-strip-status');
        const nsfwStatus = statusEl?.textContent?.trim() || '';
        const nsfwScrollLeft = stripEl.scrollLeft;
        const nsfwStatusUnclipped = Boolean(statusEl && statusEl.getBoundingClientRect().left >= stripEl.getBoundingClientRect().left - 1);
        document.getElementById('btnStripBack').click();
        document.getElementById('btnSeeNsfw').click();

        return {
            heightDelta: Math.abs(compRectAfter.height - compRectBefore.height),
            avatarCount,
            dimBefore,
            focusAfterOpenStrip,
            focusAfterHelpMousedown,
            focusAfterMood,
            overflowX,
            stripText,
            helpHref: helpChip?.getAttribute('href') || '',
            helpTarget: helpChip?.getAttribute('target') || '',
            helpRel: helpChip?.getAttribute('rel') || '',
            moodSubText,
            struckPipkin,
            hasReset,
            tokenAfterOverride,
            accentAfterOverride,
            nsfwStatus,
            nsfwScrollLeft,
            nsfwStatusUnclipped,
        };
    });
    assert.ok(mobileCastCheck.heightDelta <= 1, `Opening Cast strip must add 0px height (delta=${mobileCastCheck.heightDelta}px)`);
    assert.equal(mobileCastCheck.avatarCount, 2, 'Cast token must show at most 2 overlapped avatars');
    assert.equal(mobileCastCheck.dimBefore, true);
    assert.equal(mobileCastCheck.focusAfterOpenStrip, true, 'tapping Cast token must keep #composerInput focused');
    assert.equal(mobileCastCheck.focusAfterHelpMousedown, true, 'tapping ? link must keep #composerInput focused');
    assert.equal(mobileCastCheck.focusAfterMood, true, 'tapping mood chip must keep #composerInput focused');
    assert.equal(mobileCastCheck.overflowX, false, 'Cast strip must not cause horizontal page overflow');
    assert.ok(mobileCastCheck.stripText.includes('Mira') && mobileCastCheck.stripText.includes('Smiling'), `Expected Mira · Smiling from World Rules word "chuffed", got "${mobileCastCheck.stripText}"`);
    assert.ok(mobileCastCheck.stripText.includes('Rook') && mobileCastCheck.stripText.includes('text only'));
    assert.equal(mobileCastCheck.helpHref, '/guide#see-cast-preview');
    assert.equal(mobileCastCheck.helpTarget, '_blank');
    assert.equal(mobileCastCheck.helpRel, 'noopener');
    assert.ok(mobileCastCheck.moodSubText.includes('Auto (Smiling)') && mobileCastCheck.moodSubText.includes('Sulky') && mobileCastCheck.moodSubText.includes('Leave out'));
    assert.equal(mobileCastCheck.struckPipkin, true, 'left-out character must render struck name');
    assert.equal(mobileCastCheck.hasReset, true);
    assert.ok(mobileCastCheck.tokenAfterOverride.includes('Cast 2'));
    assert.equal(mobileCastCheck.accentAfterOverride, true);
    assert.equal(mobileCastCheck.nsfwStatus, 'Portraits off with NSFW on');
    assert.equal(mobileCastCheck.nsfwScrollLeft, 0, 'opening Cast strip with an override must keep scrollLeft at 0');
    assert.equal(mobileCastCheck.nsfwStatusUnclipped, true, 'refs-off status notice must not be clipped on the left');

    // Submit See paint -> verify dispatched paint job carries exact pose_overrides + exclude_names and clears one-shot overrides
    const paintLinesBefore = fs.existsSync(paintLogPath) ? fs.readFileSync(paintLogPath, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    await browser.eval(() => document.getElementById('btnSend').click());
    await browser.waitFor(() => document.querySelectorAll('#storyList img.dep-media-img').length >= 1, { label: 'See scene picture painted', timeoutMs: 15000 });
    const paintJobs = fs.readFileSync(paintLogPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(paintJobs.length > paintLinesBefore, 'See Paint must dispatch a paint job');
    const lastSceneItem = paintJobs.at(-1).items[0];
    assert.equal(lastSceneItem.pose_overrides?.mira, 'ref_angry', 'dispatched pose_overrides must carry Mira -> ref_angry');
    assert.ok((lastSceneItem.exclude_names || []).includes('Pipkin'), 'dispatched exclude_names must carry left-out Pipkin');
    assert.ok(lastSceneItem.prompt.includes('[ref: Mira ='), 'dispatched prompt must include Mira ref');
    assert.equal(lastSceneItem.prompt.includes('[ref: Pipkin ='), false, 'dispatched prompt must omit left-out Pipkin ref');

    // 5. Desktop split (1280x860): See Cast strip stays live alongside docked Tools, one-shot overrides cleared, & live-refreshes on card save
    await browser.resize(1280, 860);
    await browser.eval(() => {
        document.getElementById('btnTakeTurn').click();
        document.getElementById('btnModeTrigger').click();
        document.querySelector('[data-mode="see"]').click();
        const inp = document.getElementById('composerInput');
        inp.value = 'Mira waves beside Pipkin and Clara.';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btnTools').click();
    });
    await browser.waitFor(() => !document.getElementById('btnSeeCast').hidden && document.getElementById('btnSeeCast').textContent.includes('Cast 2'), { label: 'Desktop split See Cast 2 ready' });
    const desktopSplit = await browser.eval(() => ({
        hasSidePanel: document.getElementById('app').classList.contains('has-side-panel'),
        castIsDim: document.getElementById('btnSeeCast').classList.contains('is-dim'),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    }));
    assert.equal(desktopSplit.hasSidePanel, true);
    assert.equal(desktopSplit.castIsDim, true, 'one-shot overrides must be cleared after Paint');
    assert.equal(desktopSplit.overflowX, false);

    // Adding Clara card in docked Tools must live-refresh See Cast token to Cast 3 without touching #composerInput
    await browser.eval(() => {
        document.querySelector('[data-tab="cards"]').click();
        document.getElementById('btnAddCard').click();
    });
    await browser.waitFor(() => Boolean(document.getElementById('cName')), { label: 'Clara new card form in desktop split' });
    await browser.eval(() => {
        document.getElementById('cName').value = 'Clara';
        document.getElementById('cKeys').value = 'Clara';
        document.getElementById('cContent').value = 'Clara builds brass compasses.';
        document.getElementById('cLooks').value = 'navy apron and braided hair';
        document.getElementById('btnCardSave').click();
    });
    await browser.waitFor(() => document.getElementById('btnSeeCast').textContent.includes('Cast 3'), { label: 'Desktop split See Cast live-refreshed to Cast 3 on card save' });

    // 6. /guide#... anchors & filter-reset check in real WebKit
    await browser.goto(`${baseUrl}guide`);
    await browser.waitFor(() => Boolean(document.getElementById('cast-portraits')), { label: '/guide page loaded' });
    const missingAnchors = await browser.eval(() => {
        const expectedAnchors = ['cast-portraits', 'portrait-tweak', 'expression-portraits', 'character-size', 'mood-words', 'see-cast-preview'];
        const missing = expectedAnchors.filter(id => !document.getElementById(id));
        const search = document.getElementById('guideSearch');
        if (search) {
            search.value = 'nonexistent-xyz-filter';
            search.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return missing;
    });
    assert.deepEqual(missingAnchors, [], `All 6 Cast & Portrait Studio /guide anchors must exist, missing: ${missingAnchors}`);
    await browser.waitFor(() => Boolean(document.getElementById('mood-words')?.closest('.dep-guide-chapter')?.hidden), { label: '/guide search filter hid mood-words chapter' });
    const guideFilterReset = await browser.eval(() => {
        const link = document.querySelector('.dep-guide-content a[href="#mood-words"]') || document.querySelector('a[href="#mood-words"]');
        if (link) link.click();
        return {
            hadLink: Boolean(link),
            visibleAfterClick: !document.getElementById('mood-words')?.closest('.dep-guide-chapter')?.hidden,
        };
    });
    assert.equal(guideFilterReset.hadLink, true, 'expected an in-guide link to #mood-words');
    assert.equal(guideFilterReset.visibleAfterClick, true, 'clicking in-guide #mood-words link must clear search filter & reveal chapter');

    const errors = await browser.errors();
    assert.deepEqual(errors, [], `Expected 0 browser errors in Cast & Portrait Studio E2E, got: ${JSON.stringify(errors)}`);
});

test(`Real browser Gate + simulated Tailscale latency + large-story boot E2E (${BROWSER_ENGINE || 'none'}): zero 429 burst, gzip JS/story, fast remembered-story reload during slow LLM`, { skip: !BROWSER_ENGINE }, async (t) => {
    const { createGateProxy } = await import('../server/gate/proxy.mjs');
    const { createStreamTracker } = await import('../server/gate/streams.mjs');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-e2e-gate-'));
    const pwFile = path.join(tmp, '.kcpp-admin-pw');
    fs.writeFileSync(pwFile, 'e2e-gate-secret\n', { mode: 0o600 });

    const fakeKcpp = await startFakeKobold({
        streamChunks: () => ['Quiet rain falls on the lanterns.'],
    });
    const srv = await createDepartServer({
        port: 0,
        host: '127.0.0.1',
        dataRoot: tmp,
        kcppPort: fakeKcpp.port,
        adminPasswordFile: pwFile,
        disableTidy: true,
        log: () => {},
        relayLog: () => {},
    });
    const upPort = await srv.listen();

    // Seed a valid V2 character card + a 1,200-passage (~2.4 MB uncompressed) story so boot loads real multi-MB history
    const charRes = await fetch(`http://127.0.0.1:${upPort}/api/characters/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${upPort}` },
        body: JSON.stringify({ name: 'Depart Narrator' }),
    });
    assert.equal(charRes.status, 200, 'seed character card must succeed');
    const chatDir = path.join(tmp, 'default-user', 'chats', 'Depart Narrator');
    fs.mkdirSync(chatDir, { recursive: true });
    const storyLines = [JSON.stringify({
        chat_metadata: {
            depart: { title: 'Long Tailscale Voyage' },
            integrity: '99999999-1111-4222-8333-444444444444',
        },
    })];
    const bodyChunk = 'Lantern light flickered across wet cobblestones while distant harbor bells echoed through the mist. '.repeat(18);
    for (let i = 0; i < 1200; i++) {
        storyLines.push(JSON.stringify({
            is_user: i % 2 === 1,
            is_system: false,
            name: i % 2 === 1 ? 'Traveler' : 'Depart Narrator',
            mes: `Passage ${i + 1}. ${bodyChunk}`,
        }));
    }
    const rawStoryText = `${storyLines.join('\n')}\n`;
    fs.writeFileSync(path.join(chatDir, 'Long Voyage.jsonl'), rawStoryText);

    // Latency shim (35ms simulated Tailscale RTT) + optional /api/relay/models stall for reload test
    let slowModelsMs = 0;
    const delayedUpstream = http.createServer((req, res) => {
        req.pause();
        const extra = (slowModelsMs > 0 && req.url?.startsWith('/api/relay/models')) ? slowModelsMs : 0;
        const timer = setTimeout(() => {
            const p = http.request({
                host: '127.0.0.1',
                port: upPort,
                method: req.method,
                path: req.url,
                headers: req.headers,
            }, (ans) => {
                res.writeHead(ans.statusCode || 502, ans.headers);
                ans.pipe(res);
            });
            p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
            req.pipe(p);
            req.resume();
        }, 35 + extra);
        timer.unref?.();
    });
    await new Promise(r => delayedUpstream.listen(0, '127.0.0.1', r));

    const session = { hash: 'e2e-gate-sess', accountId: 'acc-admin', expiresAt: Date.now() + 300_000 };
    const account = { id: 'acc-admin', handle: 'default-user', username: 'admin', role: 'admin', disabled: false };
    const streams = createStreamTracker({
        store: { sessions: [session], findAccountById: () => account },
    });
    const gateProxy = createGateProxy({
        upstreamPort: delayedUpstream.address().port,
        getProxySecret: () => srv.gateProxySecret,
        streams,
    });

    const gateStats = { count429: 0, gzipped: new Set(), chatWireBytes: 0 };
    const gateSrv = http.createServer((req, res) => {
        if (req.url?.startsWith('/__gate/status')) {
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ gate: false }));
            return;
        }
        const origWriteHead = res.writeHead.bind(res);
        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        const reqPath = String(req.url || '').split('?')[0];
        let wireBytes = 0;
        res.writeHead = (code, ...rest) => {
            if (code === 429) gateStats.count429++;
            const hdrs = typeof rest[0] === 'object' ? rest[0] : rest[1];
            const ce = hdrs?.['content-encoding'] || hdrs?.['Content-Encoding'] || res.getHeader('content-encoding');
            if (String(ce || '').toLowerCase() === 'gzip') gateStats.gzipped.add(reqPath);
            return origWriteHead(code, ...rest);
        };
        if (reqPath === '/api/chats/get') {
            res.write = (chunk, ...rest) => { if (chunk) wireBytes += Buffer.byteLength(chunk); return origWrite(chunk, ...rest); };
            res.end = (chunk, ...rest) => {
                if (chunk && typeof chunk !== 'function') wireBytes += Buffer.byteLength(chunk);
                if (wireBytes > 0) gateStats.chatWireBytes = wireBytes;
                return origEnd(chunk, ...rest);
            };
        }
        if (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('http://')) {
            // Simulate Tailscale Serve HTTPS termination in front of Gate
            req.headers.origin = req.headers.origin.replace(/^http:\/\//, 'https://');
        }
        gateProxy.proxy(req, res, { session, account });
    });
    await new Promise(r => gateSrv.listen(0, '127.0.0.1', r));
    const gatePort = gateSrv.address().port;
    const browser = await launchBrowser({ engine: BROWSER_ENGINE, width: 390, height: 844 });

    t.after(async () => {
        await browser.close().catch(() => {});
        gateSrv.close();
        delayedUpstream.close();
        streams.close();
        await srv.close().catch(() => {});
        await fakeKcpp.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    // 1. Simulate HTTP/2 multiplexed ES module burst (25 concurrent requests through Gate + 35ms RTT): must return zero 429s
    const burstModules = [
        '/js/app.js', '/js/api.js', '/js/viewport.js', '/js/store.js', '/js/persistence.js',
        '/js/session-flow.js', '/js/turn-runner.js', '/js/render.js', '/js/composer.js', '/js/library.js',
        '/js/tools.js', '/js/scene-drawer.js', '/js/voices.js', '/js/painter.js', '/js/continuity-ui.js',
        '/js/extras.js', '/js/sync.js', '/js/chrome.js', '/js/passage-actions.js', '/js/modals.js',
        '/js/gate-ui.js', '/js/shortcuts.js', '/js/theme.js', '/js/voice-studio-ui.js', '/js/html.js',
    ];
    const burstStatuses = await Promise.all(burstModules.map(u => fetch(`http://127.0.0.1:${gatePort}${u}`).then(r => r.status)));
    assert.equal(burstStatuses.filter(s => s === 429).length, 0, `HTTP/2 ES module burst through Gate must have 0 429s, got: ${burstStatuses}`);
    assert.ok(burstStatuses.every(s => s === 200), `All 25 ES modules must return 200 through Gate, got: ${burstStatuses}`);

    // 2. Real WebKit cold boot through Gate + 35ms RTT with 1,200-passage (~2.4 MB) story
    await browser.goto(`http://127.0.0.1:${gatePort}/`);
    await browser.waitFor(
        () => document.getElementById('app')?.dataset.ready === '1' && document.querySelectorAll('#storyList article').length === 1200,
        { timeoutMs: 12_000, label: 'Gate cold boot + 1200 passages rendered' },
    );
    const bootCheck = await browser.eval(() => {
        const fb = document.querySelector('.dep-reload-fallback');
        const bl = document.getElementById('bootLoading');
        return {
            booted: document.body.classList.contains('dep-booted'),
            fallbackDisplay: fb ? getComputedStyle(fb).display : 'missing',
            bootLoadingDisplay: bl ? getComputedStyle(bl).display : 'missing',
            title: document.getElementById('storyTitle')?.textContent?.trim() || '',
            articles: document.querySelectorAll('#storyList article').length,
        };
    });
    assert.equal(bootCheck.booted, true);
    assert.equal(bootCheck.fallbackDisplay, 'none', '.dep-reload-fallback must stay hidden after boot');
    assert.equal(bootCheck.bootLoadingDisplay, 'none', '#bootLoading must hide once story renders');
    assert.equal(bootCheck.title, 'Long Tailscale Voyage');
    assert.equal(bootCheck.articles, 1200);
    assert.equal(gateStats.count429, 0, 'Zero 429 responses allowed during Gate cold boot');
    assert.equal(gateStats.gzipped.has('/js/app.js'), true, 'app.js must be served gzipped through Gate');
    assert.equal(gateStats.gzipped.has('/api/chats/get'), true, '/api/chats/get must be served gzipped through Gate');
    assert.ok(gateStats.chatWireBytes > 0 && gateStats.chatWireBytes < rawStoryText.length * 0.25, `Expected gzipped 2.4MB story to compress >4x (wire=${gateStats.chatWireBytes}, raw=${rawStoryText.length})`);

    // 3. Reload remembered story while /api/relay/models is stalled (2.5s): story must paint without blocking on slow LLM check
    slowModelsMs = 2500;
    const tReload = Date.now();
    await browser.goto(`http://127.0.0.1:${gatePort}/`);
    await browser.waitFor(
        () => document.querySelectorAll('#storyList article').length === 1200,
        { timeoutMs: 8000, label: 'remembered story painted while models endpoint stalled' },
    );
    const reloadPaintMs = Date.now() - tReload;
    assert.ok(reloadPaintMs < 2000, `Remembered story must render before 2.5s slow /api/relay/models finishes (took ${reloadPaintMs}ms)`);
    assert.equal(gateStats.count429, 0, 'Zero 429 responses allowed during reload');

    const errors = await browser.errors();
    assert.deepEqual(errors, [], `Expected 0 browser errors in Gate + latency E2E, got: ${JSON.stringify(errors)}`);
});
