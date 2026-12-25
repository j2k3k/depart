// All state is scoped to this opening of the story. The last three turns
// contain only Continue / other and, for Continue, the wait before the tap.
// No reply comes back until the player sends a real /start request.
const LIFETIME_MS = 45000;
// A text preview needs enough time for a short reply. With Read Aloud
// the same GPU must then produce the opening, one job at a time.
const HEAD_START_MS = 6000;
const AUDIO_HEAD_START_MS = 9500;

export function createContinueBuffer({ send, device, sameStory, autoAudio = () => false, audioBusy = () => false, makeKey = () => crypto.randomUUID(), now = () => performance.now() }) {
    let slot = null;
    let intents = new WeakMap();
    let last = null;
    const recent = [];
    let used = 0, unused = 0, misses = 0, pause = 0;
    let audioLead = AUDIO_HEAD_START_MS, readyStreak = 0;

    // Only learn from a verified opening for the current adopted Continue.
    // Bring work forward on a miss, and back off slowly on repeated hits.
    function opening(after, ready) {
        if (!last?.adopted || last.after !== after || !sameStory(last.owner) || !autoAudio()) return;
        last.adopted = false;
        if (!ready) {
            readyStreak = 0;
            audioLead = Math.min(13500, audioLead + 1500);
        } else if (++readyStreak >= 3) {
            readyStreak = 0;
            audioLead = Math.max(7500, audioLead - 500);
        }
        if (slot?.after === after && !slot.started) slot.startAt = last.end + slot.typical - audioLead;
    }

    function depth() {
        // Leave room for a short dialogue tag even for frequent skippers.
        const taps = recent.slice(-2);
        return taps.length === 2 && taps.every(ms => ms > 0 && ms < 3500) ? 2 : 3;
    }

    // Count accepted previews only. Lost acknowledgments, refused jobs
    // and a cancelled timer before upload tell us nothing about usefulness.
    function outcome(hit) {
        if (hit) {
            used++;
            misses = pause = 0;
        } else {
            unused++;
            if (++misses >= 2) {
                pause = 2;
                misses = 0;
            }
        }
    }

    function clearTimers(item) {
        clearTimeout(item.timer);
        clearTimeout(item.delay);
    }

    function cancel() {
        const old = slot;
        slot = null;
        if (!old) return;
        clearTimers(old);
        if (!old.key) return;
        if (old.accepted && sameStory(old.owner)) outcome(false);
        old.upload.abort();
        void send('/predict/cancel', { key: old.key, after: old.after, device }).catch(() => {});
    }

    function reset() {
        cancel();
        last = null;
        recent.length = 0;
        used = unused = misses = pause = readyStreak = 0;
        audioLead = AUDIO_HEAD_START_MS;
        intents = new WeakMap();
    }

    function completed(after, owner, signal, prepared, type) {
        if (!device || !after || !sameStory(owner)) return;
        const intent = intents.get(signal);
        intents.delete(signal);
        if (last && !sameStory(last.owner)) reset();
        if (after === last?.after) return;
        cancel();
        const end = now();
        const continued = !!intent && sameStory(intent.owner);
        if (continued && intent.taken && (prepared === true || (intent.accepted && prepared === false))) outcome(prepared);
        const wait = continued && last ? Math.max(0, intent.at - last.end) : 0;
        // On enabling automatic speech, make one early attempt after the
        // first normal reply. Only a real Continue can start another one.
        const audio = autoAudio();
        const opening = audio && !last && type === 'normal';
        last = { after, owner, end, adopted: audio && !!intent?.taken && prepared === true };
        recent.push(continued ? wait : null);
        if (recent.length > 3) recent.shift();
        if (pause > 0) {
            pause--;
            return;
        }

        // Without automatic speech, wait for the usual two recent taps.
        const taps = recent.filter(value => value !== null);
        if (wait >= LIFETIME_MS || (!opening && !continued) || (!audio && taps.length < 2)) return;
        const intervals = taps.filter(ms => ms > 0 && ms < LIFETIME_MS);
        const mean = intervals.reduce((sum, ms) => sum + ms, 0) / (intervals.length || 1);
        // A single long listening pause should not hide a new run of quick taps.
        const typical = audio && intervals.length > 1
            ? Math.min(mean, intervals.at(-1), [...intervals].sort((a,b) => a-b)[Math.floor((intervals.length-1)/2)])
            : mean;
        const lead = audio ? audioLead : HEAD_START_MS;
        const item = { after, owner, audio, typical, startAt: end + typical - lead, expires: end + LIFETIME_MS };
        slot = item;
        item.timer = setTimeout(() => { if (slot === item) cancel(); }, LIFETIME_MS);
    }

    async function prepare(build, eligible, len) {
        const item = slot;
        if (!item || item.started) return;
        const { owner, after } = item;
        const current = () => slot === item && now() < item.expires && sameStory(owner) && item.audio === autoAudio() && eligible(owner);
        if (!current()) return cancel();
        item.started = true;
        // Memory work and pre-reading already used part of the wait. Don't
        // block the foreground turn or retain a prompt while waiting.
        const delay = item.startAt - now();
        if (delay > 0) {
            item.delay = setTimeout(start, delay);
            return;
        }
        return start();

        async function start() {
            try {
                if (!current()) {
                    if (slot === item) cancel();
                    return;
                }
                // A prediction must never cut off the line the player
                // actually requested. Recheck after each short wait.
                if (audioBusy()) {
                    item.delay = setTimeout(start, 120);
                    return;
                }
                const data = await build(current);
                if (!current() || audioBusy() || (!data?.prompt && !data?.depart_prompt_token) || data.depart_chat !== owner.file || data.depart_avatar !== owner.avatar
                    || (data.depart_try_id || '') !== owner.tryId || !['koboldcpp', 'openai-compat'].includes(data.api_type)) {
                    if (slot === item) cancel();
                    return;
                }
                item.key = makeKey();
                item.upload = new AbortController();
                const response = await send('/predict', {
                    key: item.key, after, device, len, type: 'normal', avatar: owner.avatar, chat: owner.file,
                    data: { ...data, stream: true },
                }, item.upload.signal);
                if (slot === item) {
                    if (response.status === 202) item.accepted = true;
                    else cancel();
                }
            } catch {
                if (slot === item) cancel();
            }
        }
    }

    // Only a Continue button stream gets an intent. Remember it even on
    // a cold start, but count it only if that exact stream completes.
    function bind(signal, owner) {
        if (!signal || !sameStory(owner)) return;
        const key = slot?.key && sameStory(slot.owner) ? slot.key : '';
        intents.set(signal, { owner, key, at: now() });
    }

    function take(signal) {
        const intent = intents.get(signal);
        if (intent?.key && slot?.key === intent.key && sameStory(slot.owner) && sameStory(intent.owner)) {
            intent.taken = true;
            intent.accepted = slot.accepted;
            clearTimers(slot);
            slot = null;
            return intent.key;
        }
        cancel();
        return '';
    }

    return { completed, prepare, cancel, reset, bind, take, opening, depth, stats: () => ({ used, unused, paused: pause > 0 }) };
}

// Only one completion owns the next memory pass, pre-read and prediction.
// Wait for requested audio to be buffered, not for the player to finish
// listening. A replacement turn invalidates callbacks at every await.
export function createTurnWork({ audioBusy, autoAudio = () => false, wait = ms => new Promise(done => setTimeout(done, ms)), now = () => performance.now() }) {
    let epoch = 0;
    function cancel() { epoch++; }
    async function schedule({ current, refresh, remember, preRead, settle, predict }) {
        const version = ++epoch;
        const live = () => version === epoch && current();
        const ready = async () => {
            const deadline = now() + 12000;
            while (live() && audioBusy() && now() < deadline) await wait(120);
            return live();
        };
        // Automatic mode already has an explicit buffer signal. Check
        // earlier for short lines, then wait until the first audio is safe.
        await wait(autoAudio() ? 500 : 1500);
        if (!live()) return;
        refresh();
        if (!await ready() || !live()) return;
        await remember();
        if (!live() || !await ready() || !live()) return;
        await preRead();
        if (!live()) return;
        await settle();
        if (live()) await predict(live);
    }
    return { schedule, cancel };
}
