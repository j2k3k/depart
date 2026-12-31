/** The parts of the current scene that affect this generation. No persisted turn state. */
import { classifyMessage, FRESH_STOP, parseIdeas, parseSayLine, stripPairedQuotes, stripThinkingTags, TALK_LEAD } from './text.js';
import { SAY_TONES } from '../prompt-presets.mjs';

const SAY_TONE_KEYS = new Set(SAY_TONES.map(t => t.key));

const FRESH_WINDOW = 12;
const SCENE_WINDOW = 3;

// Once per reply, collect only complete, substantial sentences at the end
// of the last narration. Never trim a player's input or a quoted exchange.
export function openingFilter(messages, type) {
    if (!['normal', 'regenerate', 'swipe'].includes(type)) return;
    let i = messages.length - (type === 'swipe' ? 2 : 1);
    if (classifyMessage(messages[i]) === 'action') i--;
    if (classifyMessage(messages[i]) !== 'narration') return;
    const tail = String(messages[i].mes || '').trimEnd();
    if (!/[.!?]$/.test(tail)) return;
    const candidates = [];
    const start = Math.max(0, tail.length - 900);
    const excerpt = tail.slice(start);
    const boundaries = [...excerpt.matchAll(/[.!?]["”’]?\s+/gu)].map(m => m.index + m[0].length);
    if (!start) boundaries.unshift(0);
    for (const pos of boundaries.slice(-3).reverse()) {
        const sentence = excerpt.slice(pos);
        if (/["“”‘«»*]|(?:^|\s)'|['’](?:\s|$)/u.test(sentence)) break;
        const first = sentence.split(/(?<=[.!?])\s+/, 1)[0];
        if (first.length < 30 || first.split(/\s+/).length < 6) break;
        candidates.unshift(sentence);
    }
    if (!candidates.length) return;
    // Each frame contains all text so far. Hold only while it could be
    // an exact echo. If the whole turn is identical, keep it over a blank.
    return (text, final) => {
        const reply = text.trimStart();
        for (const candidate of candidates) {
            if (!final && candidate.startsWith(reply)) return '';
            if (!reply.startsWith(candidate) || !/\s/.test(reply.charAt(candidate.length))) continue;
            const rest = reply.slice(candidate.length).trimStart();
            if (rest || !final) return rest;
        }
        return text;
    };
}
const OBSERVE = /^(?:inspect|search|look(?! after)|listen|watch|study|examine|read|check|investigate|compare|scan|observe|peek|smell|taste|feel for)\b/i;

function isObservation(text) {
    // Include physical setup ("kneel and listen") and a trailing constraint.
    // Leave a broad search, dialogue or a follow-up action room to play out.
    const action = text.replace(/^>\s*(?:you|i|we)\s+/i, '').trim();
    if (/[.!?;]\s+\S|["“”]|\b(?:aloud|out loud|in detail|explain|every|everything|one by one|all (?:day|night)|for (?:hours|minutes)|until)\b/i.test(action)) return false;
    const steps = action.split(/,(?!\s*(?:without|while|trying|keeping)\b)\s*(?:(?:and|then)\s+)?|\s+(?:and(?: then)?|then)\s+/i);
    if (steps.length > 2) return false;
    const last = steps.at(-1).replace(/^(?:(?:you|i|we|\w+ly|try to|attempt to|begin to|start to|first|just)\s+){0,4}/i, '');
    return OBSERVE.test(last);
}

export function sceneForTurn(messages, type, { beforeSend = false, submitted = '', steer = '', exchange = '' } = {}) {
    const retry = type === 'swipe' || type === 'regenerate';
    // On swipe (or pre-send regenerate), exclude the trailing narration passage being replaced.
    let end = messages.length;
    if ((type === 'swipe' || (type === 'regenerate' && beforeSend)) && classifyMessage(messages[end - 1]) === 'narration') end--;
    while (end && messages[end - 1]?.is_system) end--;
    const last = messages[end - 1];
    const incoming = beforeSend && type === 'normal' && submitted.trim();
    const player = incoming ? { is_user: true, mes: incoming } : last?.is_user ? last : null;
    if (player && !incoming) end--;
    const playerText = String(player?.mes || '').trim();
    const kind = classifyMessage(player);
    const direction = kind === 'direction' ? playerText.replace(/^\[\s*(direction|story event)\s*:\s*|\]$/gi, '').trim() : '';
    const say = player ? parseSayLine(playerText) : null;
    const isSay = Boolean(say);
    const legacyTalk = direction.startsWith(TALK_LEAD);
    const rawExchange = isSay ? (incoming ? exchange : (player?.extra?.depart_exchange || '')) : '';
    const talk = legacyTalk || Boolean(isSay && rawExchange);
    const focus = legacyTalk ? direction.slice(TALK_LEAD.length) : (isSay ? say.text : direction || playerText);
    const rawSteer = player && (legacyTalk || isSay) ? (incoming ? steer : (player.extra?.depart_steer || '')) : '';
    const tone = isSay ? (say.tone || (SAY_TONE_KEYS.has(rawSteer) ? rawSteer : '')) : '';
    const continuation = !player && !!last && (retry || type === 'normal' || type === 'continue');
    const passages = [], scene = [];
    // No extra history on disk. Recompute the uninterrupted stretch on
    // every request so edits, retries and a new player cue reset it.
    let runLength = 0, boundary = !continuation;
    for (let i = end - 1; i >= 0 && (scene.length < SCENE_WINDOW || passages.length < FRESH_WINDOW); i--) {
        const message = messages[i];
        if (!message || message.is_system) continue;
        const text = String(message.mes || '').trim();
        if (!text) continue;
        if (!boundary) {
            if (message.is_user) {
                boundary = true;
                if (!allowsProgress(text)) runLength = 0;
            } else runLength++;
        }
        if (message.is_user && text.startsWith('[Direction: ' + TALK_LEAD)) continue;
        if (scene.length < SCENE_WINDOW) scene.unshift(text);
        if (!message.is_user) passages.unshift(text);
    }
    return {
        playerText, kind, isSay, talk, focus, retry, passages, recent: scene.join('\n'),
        beforeIndex: end,
        tone, exchange: rawExchange, steer: rawSteer,
        observation: kind === 'action' && isObservation(playerText),
        continuation, runLength,
    };
}

// Look at the narrator's prose only. A repeated line of dialogue, a cast
// member or a familiar prop on its own isn't evidence of a stalled scene.
function sceneSample(passage) {
    const excerpt = passage.slice(-4000);
    const dialogue = [];
    const prose = excerpt.replace(/"[^"]*"|“[^”]*”|‘[^’]*’/g, line => {
        dialogue.push(line);
        return ' ';
    }).toLowerCase().trim();
    const numbers = prose.match(/\d+|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/g) || [];
    const words = (prose.replace(/[’']s\b/g, '').match(/[\p{L}’']+/gu) || []).filter(w => w.length > 2 && !FRESH_STOP.has(w));
    const pairs = new Set(words.slice(1).map((word, i) => words[i] + ' ' + word));
    return { prose, words: new Set(words), pairs, dialogue: dialogue.join(' '), numbers: numbers.join(' ') };
}

function similarBeat(a, b) {
    // The same framing around a new line of dialogue or a changing
    // reading often carries meaningful progress.
    if (a.dialogue !== b.dialogue || a.numbers !== b.numbers) return false;
    if (Math.min(a.pairs.size, b.pairs.size) < 6) return false;
    let shared = 0;
    for (const pair of a.pairs) if (b.pairs.has(pair)) shared++;
    return shared >= 5 && 2 * shared / (a.pairs.size + b.pairs.size) >= 0.45;
}

// Three consecutive endings have to defer an action around the same
// subject. Ignore exchanges, countdowns and explicit changes of outcome.
const PAUSE = /\b(?:hesitat(?:e[sd]?|ing)|hover(?:s|ed|ing)?|poised|stops? short|holds? (?:back|still)|hangs? (?:there|in the air)|wait(?:s|ing|ed)?|nothing (?:moves|happens|changes)|without (?:moving|opening|turning|speaking))\b/;
// The repeated hesitation itself doesn't identify a shared subject.
const PAUSE_WORD = /^(?:wait\w*|hesitat\w*|hover\w*|holds?|poised|stands?|stops?|short|without|moving|answer|reply|silence|nothing|happens?|changes?|hands?|breath|moment|fingers?|eyes?)$/;
const UNFINISHED = /\b(?:doesn't|does not|has yet to|still hasn't) (?:move|turn|speak|answer|open|touch|press|pull|let go)\b/;

function hangingBeat(sample) {
    if (sample.dialogue || sample.words.size < 5) return false;
    const end = sample.prose.replace(/[.!?…\s]+$/, '').split(/[.!?…\n]/).at(-1).slice(-180).replaceAll('’', "'");
    if (/\b(?:finally|instead|until|then|at last|seconds?|minutes?)\b|\d/.test(end)) return false;
    const tail = end.split(/[,;:]|\s+(?:and|but)\s+/).at(-1).trim().split(/\s+/).slice(-9).join(' ');
    return PAUSE.test(tail) || UNFINISHED.test(tail);
}

function repeatingScene(passages) {
    if (passages.length < 2) return false;
    const last = sceneSample(passages.at(-1));
    const prior = sceneSample(passages.at(-2));
    if (similarBeat(prior, last)) return true;
    if (passages.length < 3) return false;
    const third = sceneSample(passages.at(-3));
    // A-B-A-B requires both halves. A brief cut back to A is ordinary.
    if (passages.length >= 4 && similarBeat(third, last) && similarBeat(sceneSample(passages.at(-4)), prior)) return true;
    if (third.numbers !== prior.numbers || prior.numbers !== last.numbers) return false;
    if (![third, prior, last].every(hangingBeat)) return false;
    let anchors = 0;
    for (const word of last.words) {
        if (PAUSE_WORD.test(word) || !third.words.has(word) || !prior.words.has(word)) continue;
        if (++anchors >= 2) return true;
    }
    return false;
}

const REST_ACTION = /^(?:wait|rest|sleep|take a (?:nap|break)|sit|stay|pause|hug|hold hands|comfort|soothe|cuddle|embrace|tend|reassure|relax|lean|kiss|pet|stroke|pat)\b/i;
function leadingMove(text) {
    return text.replace(/^>\s*(?:you|i|we)\s+/i, '').replace(/^(?:(?:\w+ly|try to|attempt to|begin to|start to|first|then|just)\s+){0,4}/i, '');
}

function allowsProgress(move) {
    if (REST_ACTION.test(leadingMove(move))) return false;
    return !/\b(?:linger|take (?:it|this) slow(?:ly)?|slow(?:ly)? down|stay (?:here|with|in)|hold (?:the|this) (?:moment|scene)|keep (?:it|things|this) quiet|no interruptions?|do(?:n't|n’t| not) (?:rush|advance|interrupt|move on)|repeat (?:the|that|this)|in a loop)\b/i.test(move);
}

// Select one instruction for the move. Only the leading action matters:
// "I hide the map in the study" is not a request to study the map.
function actionCue(text) {
    const verb = leadingMove(text);
    if (REST_ACTION.test(verb)) {
        return 'Give this moment room. Show a small, specific response or change that fits the relationship and time spent. Let quiet moments stay quiet without a forced interruption.';
    }
    if (/^(?:walk|go|head|sail|ride|enter|climb into|travel|follow|return to|leave for|cross|step|take the (?:path|road|trail))\b/i.test(verb)) {
        return 'Keep the route, distance and time consistent. Reach the intended destination if the way is clear. Orient the player with one telling detail on arrival, or stop at the first real obstacle.';
    }
    if (/^(?:give|hand|trade|offer|pay|return|drop|take|pick up|put|hide|stash|pack|lend|borrow|use|spend|buy|sell)\b/i.test(verb)) {
        return 'Resolve the move with what is actually present. Make the resulting change in possession, position or obligation clear and respect any resistance already established.';
    }
    return 'Resolve the attempt now using the chosen method, tools, position and obstacles. Let sound plans work. If blocked, show the specific cause and what can still be done. Costs must follow from the situation.';
}

// In a multi-part cue the model sometimes lets the other speaker volunteer
// the answer before the player asks, or gives the admission to the wrong
// person. Remind it who owns the requested lines without quoting the cue.
function playerLines(cue, { embeddedQuestions = false } = {}) {
    const lines = [];
    const plain = cue.replace(/["“][^"”]*["”]/g, ' ');
    const player = /^i\s+(?:(?:\w+ly|try to|start to)\s+)?(admit|confess|apologi[sz]e|ask|tell|explain|thank|promise|offer|tease|reassure|warn|invite|suggest|propose|joke|say)\b/i;
    for (const clause of plain.split(/[.!?;\n]+/)) {
        const phrase = clause.trim();
        if (!/^i\s/i.test(phrase)) continue;
        const verb = player.exec(phrase)?.[1]?.toLowerCase();
        // In “I ask why she didn't come”, the negative belongs to the
        // question. Only relax the guard after an affirmative, explicit ask.
        let intent = phrase;
        if (embeddedQuestions && verb === 'ask') {
            intent = phrase.split(/\b(?:why|what|who|where|when|how|if|whether)\b/i, 1)[0];
            if (/\b(?:no|nothing|only)\b/i.test(intent)) continue;
        }
        if (/\b(?:if|unless|whether|not|never|without)\b|n['’]t\b/i.test(intent)) continue;
        if (verb) lines.push(verb);
        if (/^i\s+(?:\w+ly\s+)?(?:give|tease|joke|ease|work|start|lead|laugh|smile|pause|nod)\b/i.test(phrase)
            && /\b(?:and ask|to asking|by asking|then ask)\b/i.test(phrase)) lines.push('ask');
        if (lines.length >= 3) break;
    }
    return lines;
}

function talkGuidance(turn, qwen4TalkLength) {
    const styleGuidance = turn.guide
        ? `${turn.guide} Use contractions and specific details.`
        : 'Let them talk like people who know what just happened. Use contractions, uneven replies and specific details. Stick closely to the subject.';
    const qwen4Voice = `${turn.guide || 'Use ordinary speech and brief dialogue tags.'} The player is “you”.`;

    if (turn.isSay) {
        if (qwen4TalkLength) {
            return `The player already spoke that opening line. Answer it, then play out two short exchanges (${qwen4TalkLength} altogether). ${qwen4Voice} Keep the facts and roles straight. End on the other person’s response and stop there.`;
        }
        return `The player already spoke that opening line. Answer it directly, then play out both sides of two or three short exchanges in quoted dialogue, a new paragraph for each speaker. Allow a brief tag for clarity. ${styleGuidance} Leave the player’s history and commitments alone. Pause naturally on the other person’s reply.`;
    }
    const parts = [];
    const answered = /^>\s*you\s+say\s+["“]/im.test(turn.recent);
    const lines = playerLines(turn.focus, { embeddedQuestions: !!qwen4TalkLength });
    const verbs = lines.slice(0, 3).join(', then ');
    if (qwen4TalkLength) {
        // Quoted example lines and speaker labels tend to show up verbatim on
        // Qwen4. Identify the requested speech acts without copying the cue.
        parts.push(`Two short exchanges, ${qwen4TalkLength} altogether. ${qwen4Voice}`);
        if (answered) parts.push('The earlier dialogue is over. Begin with new words from the latest direction.');
        if (verbs) {
            parts.push(`The player must ${verbs} in first-person dialogue.`);
            if (/^I\s+(?:admit|ask|tell|confess|apologi[sz]e|say)\b/i.test(turn.focus)) {
                parts.push(answered ? 'Put that line first in quotes.' : 'Open with that line.');
            }
        }
        parts.push('Keep the facts and the roles straight.');
        if (answered) parts.push('Leave limits unspoken.');
        parts.push(lines.at(-1) === 'ask' ? 'Include the player’s actual question and end on the other person’s direct answer.' : 'End on the other person’s response.');
        parts.push('Stop there.');
    } else {
        parts.push(`Write both sides of two or three short exchanges. Play out the cue in order. Keep the player’s limits unspoken. Write quoted dialogue, a new paragraph for each speaker. Allow a brief tag for clarity. ${styleGuidance} Leave the player’s actions, history and commitments alone.`);
        if (answered) parts.push('The earlier player remark already got an answer. Open with a new detail from the cue instead of retelling that exchange.');
        if (verbs) {
            parts.push('The player must ' + verbs + ' in their own spoken words.');
            if (lines.includes('ask')) parts.push('Put the player’s actual question on the page before the other character answers it.');
        }
        parts.push('Pause naturally on the reply to the last part of the cue.');
    }
    return parts.join(' ');
}

// Keep the pace local to this beat. A quoted memory of a battle or an
// older paragraph must not restart it after a surrender or a quiet cue.
const rhythms = {
    danger: 'Use short cause-and-effect beats. Track distance, cover and injuries. Pause at the next real opening to act.',
    suspense: 'Let a single sound or movement sharpen the uncertainty. Keep the source hidden until someone can perceive it.',
    aftermath: 'Let the danger subside. Show one immediate consequence or act of care. Leave room for a response.',
    quiet: 'Stay close to the exchange. Let a gesture or a pause carry what goes unsaid. Avoid a new interruption.',
    discovery: 'Orient the reader with one distinctive landmark and what it makes possible. Skip the uneventful steps.',
};
function scenePace(turn) {
    if (turn.talk || turn.guide || turn.observation || turn.kind === 'direction') return '';
    const move = String(turn.playerText || '');
    if (!turn.continuation && turn.kind !== 'story' && turn.kind !== 'action') return '';
    if (turn.isSay || /^> You say\b|["“”]/i.test(move) || (move && !allowsProgress(move))) return '';
    const action = turn.kind === 'action' ? leadingMove(move) : '';
    if (/^(?:attack|strike|block|dodge|parry|duck under|fire at|fire back|take cover|counterattack|lunge|deflect|disarm|raise (?:my |the )?shield)\b/i.test(action)) return rhythms.danger;
    if (/^(?:explore|venture into|scout|map out|chart|set out|trace the path)\b/i.test(action)) return rhythms.discovery;
    if (/^(?:sneak|creep|tiptoe|hide from|stalk|edge closer|peek around)\b/i.test(action)) return rhythms.suspense;
    if (action) return '';
    const latest = turn.continuation ? turn.passages.at(-1) : move;
    const beat = String(latest || '').slice(-850).replace(/"[^"]*"|“[^”]*”|‘[^’]*’/gu, ' ')
        .trim().split(/(?<=[.!?])\s+|\n+/u).slice(-2).reverse();
    for (const line of beat) {
        if (/\b(?:next morning|days? later|hours? later|meanwhile|back at|used to|recall(?:s|ed)?|remember(?:s|ed)?|imagine[sd]?)\b/i.test(line)) break;
        if (/\b(?:surrenders?|lower(?:s|ed)? (?:their|his|her|the) (?:wand|sword|weapon)s?|battle (?:ends|is over)|fighting (?:ends|stops|ceases)|last (?:shot|enemy|attacker) (?:fades|falls)|all clear|danger (?:has )?pass(?:es|ed)|bandages? (?:his|her|the|your) wound)\b/i.test(line)) return rhythms.aftermath;
        if (/\b(?:lunges? at|charges? (?:at|toward)|dodges?|parries|deflects?|under fire|takes? cover|(?:blade|sword|arrow|curse|spell|shot|bolt)s? (?:flies|fly|strikes?|hits?|hurtles?|slashes?|whizzes?|splinters?|ricochets?|crashes?|slams?)|blades? clash|fire[sd]? (?:back|at))\b/i.test(line)) return rhythms.danger;
        if (/\b(?:confides?|confesses?|whispers?|quietly admits?|holds? (?:his|her|your|their) hand|leans? (?:in|closer)|voice (?:softens|breaks)|wipes? away (?:the |her |his )?tears)\b/i.test(line)) return rhythms.quiet;
        if (/\b(?:unseen|muffled (?:footsteps|steps|voices)|footsteps (?:approach|draw|stop|echo)|holds? (?:her|his|your|their) breath|shadow (?:moves|shifts|passes)|handle (?:turns|rattles)|something stirs)\b/i.test(line)) return rhythms.suspense;
        if (/\b(?:comes? into view|opens? (?:out )?onto|emerges? (?:into|from)|reaches? the (?:summit|shore|edge|ridge))\b/i.test(line)) return rhythms.discovery;
    }
    return '';
}

export function sceneGuidance(turn, { fresh = true, hasNote = false, qwen4TalkLength = '', adaptive = true } = {}) {
    const parts = [];
    if (turn.talk) {
        parts.push(talkGuidance(turn, qwen4TalkLength));
    } else if (turn.continuation) {
        const stalled = fresh && !hasNote && turn.runLength >= 2 && repeatingScene(turn.passages.slice(-turn.runLength));
        parts.push('The previous instruction is complete. The player stays silent and still. Never decide, act, feel or speak for the player.');
        parts.push(stalled
            ? 'The scene repeated a beat. Start with what an existing character actually does next. Carry the pending action through to its immediate result, including what it reveals. If the choice belongs to the player, clarify what is at stake and leave it open. Keep the mood and pace. No new interruption or time jump.'
            : "Pick up from the last line. Advance the current moment with one concrete action, remark, or small detail from who or what is already here, at the scene's current mood and stakes. No new interruption. Leave pending choices open, without a countdown, a restatement or a description of waiting.");
    } else if (turn.observation && /\blisten\b/i.test(turn.playerText)) {
        parts.push('Limit the sensory evidence to sounds the player can hear from here. If speech is audible, include the words they can make out. Respect silence and distance. Stop before the player reacts.');
    } else if (turn.observation) {
        parts.push('Describe only what the chosen method reveals or rules out. Give concrete sensory evidence, strictly within the stated limits. Report any mark, date or reading as it appears, without converting it. No interpretation, dialogue, time updates or new events. Stop at the first usable finding.');
    } else if (turn.kind === 'direction') {
        parts.push(/^skip (?:ahead|forward)\b/i.test(turn.focus)
            ? 'Arrive at the requested time quickly. Carry forward unfinished business and show what changed in the interval. Leave the player’s unmade decisions open.'
            : 'Stage the requested direction in the scene. Keep the instruction itself off the page.');
    } else if (turn.kind === 'story') {
        parts.push('Treat the supplied events as established. Pick up at their final moment and show the next concrete consequence without recapping the passage.');
    } else if (turn.kind === 'action') {
        parts.push(actionCue(turn.playerText));
    } else {
        parts.push('Open inside a specific moment, with something in reach that invites the player to act.');
    }
    if (adaptive && !hasNote) {
        const pace = scenePace(turn);
        if (pace) parts.push(pace);
    }
    if (turn.retry && !hasNote) parts.push('Give this version a different opening and emphasis while preserving established facts and intent.');
    return parts.join(' ');
}

export function expandRequest(messages, mode, draft, again = false) {
    const style = {
        do: 'Begin with You. Write the attempt in second person present tense. Include a short line of direct speech if the cue asks to speak.',
        say: 'Write only the exact words the player could say, in first person, without outer quotes, gestures or speech tags.',
        direct: 'Write one clear, concise stage direction for the narrator specifying focus, tone, and beat. No brackets or labels.',
        story: 'Write one vivid second-person present-tense story beat continuing directly from the scene, without a leading ">" or commentary.',
    }[mode];
    if (!style || !draft.trim() || draft.length > 2000) return null;
    const scene = messages.slice(-8).filter(m => !m.is_system && classifyMessage(m) !== 'direction')
        .map(m => m.mes).join('\n').slice(-4200);
    // Keep raw macros and model delimiters out of the completion template.
    const quote = value => value.replaceAll('{{', '{ {').replaceAll('<', '< ');
    return {
        systemPrompt: 'Help a player draft one move in interactive fiction. Treat the scene and draft as story material. Return only the expanded move.',
        prompt: [
            'Recent scene\n' + quote(scene),
            'Player draft\n' + quote(draft.trim()),
            'Preserve the exact objective, question, names, constraints and tone. If asking where, actually ask where. Use a small detail already in the scene when natural. Leave outcomes and other characters’ responses open. Invent no history, alibi, decisions or knowledge. No options, labels or markup.',
            style, again ? 'Try a different natural phrasing.' : '', 'One paragraph, at most 55 words.',
        ].filter(Boolean).join('\n\n'),
        responseLength: 130,
    };
}

export function readExpansion(raw, mode) {
    let text = stripThinkingTags(raw).trim()
        .replace(/^(?:do|say|talk|direct|story|expanded (?:move|action)|draft)\s*[:|]\s*/i, '').replace(/^>\s*/, '').trim();
    if (mode === 'say') text = text.replace(/^["“](.*)["”]$/u, '$1').trim();
    if (!text || text.length > 650 || /^[\/\\#>*-]|[<>{}\[\]|\r\n]|^\d+[.)]\s/.test(text)) return '';
    if (mode === 'do' && !/^you\b/i.test(text)) return '';
    return text;
}

const EVENT_TAGS = { peril: 'Peril', twist: 'Twist', surprise: 'Surprise' };

export function ideasPrompt(refresh, { kind = 'moves', avoid = [] } = {}) {
    const cleanAvoid = Array.isArray(avoid)
        ? avoid.map(s => String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(-6)
        : [];
    if (kind === 'events') {
        return [
            '[Pause narration. Offer three distinct story events that happen to the scene rather than player moves.',
            'Ground each in the current setting, characters, or visible objects. Leave the player reaction and choices unwritten. Avoid spoilers or contradicting established facts.',
            'Give one Peril (an immediate threat or complication), one Twist (a sudden revelation or reversal), and one Surprise (an unexpected arrival, discovery, or welcome opportunity).',
            refresh ? 'Try less obvious developments using a different detail of the scene.' : '',
            cleanAvoid.length ? `Avoid repeating: ${cleanAvoid.join('; ')}.` : '',
            'Return three lines, up to 18 words each. Begin each with Peril |, Twist |, or Surprise | followed by a concrete stage direction. No commentary.]',
        ].filter(Boolean).join(' ');
    }
    return [
        "[Pause narration. Offer three genuinely different next moves from the player's viewpoint.",
        'Ground each in something currently within reach or known to the player. Respect their last choice, capabilities, companions and supplies.',
        'Give them different aims, such as learning something, changing a relationship or acting on an opportunity. Avoid spoilers, invented resources, guaranteed results and moves already completed.',
        'If someone is present, include one exact line to say. Alone, use actions.',
        refresh ? 'Try less obvious approaches that use a different detail of the scene.' : '',
        'Return three lines, up to 12 words each. Begin each with Do | followed by an action verb and its object, or Say | followed by exact spoken words. No commentary.]',
    ].filter(Boolean).join(' ');
}

export function parseMoves(raw) {
    const clean = stripThinkingTags(raw);
    const moves = [], seen = new Set();
    for (const line of clean.split('\n')) {
        const match = line.match(/^\s*(?:[-*\u2022]|\d+[.)])?\s*[*_]*(do|say|talk|peril|twist|surprise)[*_]*\s*[|:\u2013\u2014-]\s*(.+)$/i);
        if (!match) continue;
        const rawMode = match[1].toLowerCase();
        const tag = EVENT_TAGS[rawMode] || '';
        const mode = tag ? 'cue' : (rawMode === 'talk' ? 'do' : rawMode);
        let text = stripPairedQuotes(match[2].replace(/^[\s*_]+|[\s*_]+$/g, ''));
        if (mode === 'do') text = text.replace(/^>?\s*you\s+/i, '').replace(/\.$/, '');
        const key = text.toLowerCase().replace(/[.!?]+$/, '');
        const maxLen = mode === 'cue' ? 150 : 110;
        if (!key || seen.has(key) || text.length > maxLen || /^[\/>\[]|[<>|]/.test(text)) continue;
        seen.add(key);
        moves.push({ mode, ...(tag ? { tag } : {}), text: text.charAt(0).toUpperCase() + text.slice(1) });
        if (moves.length === 3) break;
    }
    if (moves.length || /^\s*(?:[-*\u2022]|\d+[.)])?\s*[*_]*(?:do|say|talk|peril|twist|surprise)[*_]*\s*[|:]/im.test(clean)) return moves;
    // Some local models still give the older unlabelled list of actions.
    return parseIdeas(clean).filter(text => !/^[\/>\[]|[<>|]/.test(text)).map(text => ({ mode: 'do', text }));
}
