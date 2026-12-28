"""Depart Relay painter: paints a batch of pictures via mflux while KoboldCpp's story model is unloaded.

Input (stdin, JSON):
  {"model": "<Z-Image Turbo folder>", "quality": 90,
   "painterRules": { ... per-story painter rules (empty {} for generic stories) ... },
   "items": [{"id": "...", "prompt": "...", "seed": 1, "width": 896, "height": 1152, "steps": 9,
              "slot": "standard", "refs": true, "ref_images": {"<url>": "<base64>"}}]}

Routing per item:
  - Explicit custom `image_model` runs that selected model directly.
  - `addon_first` LoRA characters use their Z-Image LoRA without reference or edit passes.
  - `refs=False` (mature/direct mode or a Try) omits references and edits, respecting the selected model.
  - Otherwise, if FLUX.2 klein is available and portrait/character refs apply:
    FLUX.2 klein 4B paints directly from up to 4 reference images, followed by pose-state edits if configured.
  - Otherwise: Z-Image Turbo (with matched LoRAs if enabled for this story, or Qwen-Image 2.1 Turbo
    for ordinary scenes), followed by pose-state edit passes if configured.

Output (stdout, NDJSON): loaded / done / error / fatal / finished events. Prompts are never logged.
"""
import base64
from contextlib import contextmanager
import gc
import glob
import importlib
import io
import json
import os
import re
import sys
import time

DEFAULT_HUMAN_PAT = r"\b(?:m[ae]n|wom[ae]n|boys?|girls?|child|kid|teen(?:ager)?|person|human|lady|gentleman|guard)\b"
DEFAULT_SAME_FEATURES = "the same face, colouring and build"
SCENE_SCALE = 0.7
QWEN_GROUP = ("qwen-image-2.1-turbo",)
VALID_EDIT_MODES = ("tweak", "derive", "pose", "scene_tweak")
_SAFE_ALT_REF_KEY_RE = re.compile(r"^ref_[a-z0-9][a-z0-9_-]{0,59}$", re.I)
_RESERVED_REF_KEYS = frozenset({"ref_only", "ref_always"})


def _is_safe_alt_ref_key(key):
    return bool(isinstance(key, str) and _SAFE_ALT_REF_KEY_RE.match(key) and key.lower() not in _RESERVED_REF_KEYS)
_STANDARD_MOOD_PRESETS = {
    "ref_terrified": ("terrified", r"\b(?:terrif|horrif|petrif|panic|cower|huddl|sobb|weep|wail|crying|bawl|devastat|heartbroken|hysteric|frantic|shriek|tearful|tears)\w*\b"),
    "ref_smiling": ("smiling", r"\b(?:smil|grin|beam|smirk|chuckl|giggl|laugh|delight|joy|cheerful|happy|happily|pleased|amused|fondly)\w*\b"),
    "ref_angry": ("angry", r"\b(?:angr|furious|enrag|glar|scowl|snarl|fuming|seeth|rage|livid|wrath|snapping|bared teeth|clenched jaw)\w*\b"),
    "ref_scared": ("worried", r"\b(?:worri|anxious|nervous|uneas|afraid|frighten|scared|fearful|asham|guilt|sad|sorrow|mourn|downcast|deject|shiver|trembl|flinch|winc|distress|upset|apologet|hesitant|timid)\w*\b"),
    "ref_up": ("alert", r"\b(?:excit|eager|alert|perked|attentive|curious|intrigued|amazed|astonish|surpris|wide-eyed|startled|proud|enthusias|bounc)\w*\b"),
}
REF_TAG = re.compile(r"\s*\[ref:\s*([^=\[\]]{1,40}?)\s*=\s*([^\[\]\s][^\[\]]*?\.(?:jpe?g|png|webp))\s*\]", re.I)

try:
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "image-model-specs.json"), "r", encoding="utf-8") as _sf:
        IMAGE_MODEL_SPECS = json.load(_sf)
except Exception:
    IMAGE_MODEL_SPECS = {}

KLEIN_Q = int((IMAGE_MODEL_SPECS.get("flux2-klein-4b") or {}).get("autoQuantize") or 8)


_MAX_USER_REGEX_LEN = 400
_MAX_OTHERS_REGEX_LEN = 2400
_MAX_STRIP_REGEX_LEN = 1000
_MAX_MATCH_REGEX_LEN = 800
_OBJECT_PREP_RE = re.compile(r"\b(?:at|to|toward|towards|near|beside|behind|by|from|with|for|against|around|past|of)\s+$", re.I)
_BRACE_QUANT_RE = re.compile(r"\{\s*(\d+)(?:\s*,\s*(\d*))?\s*\}")


def _parse_quantifier_at(pattern, index):
    if index >= len(pattern):
        return False, False, False, index
    ch = pattern[index]
    if ch in ("*", "+"):
        nxt = index + 2 if (index + 1 < len(pattern) and pattern[index + 1] in ("?", "+")) else index + 1
        return True, True, True, nxt
    if ch == "?":
        nxt = index + 2 if (index + 1 < len(pattern) and pattern[index + 1] in ("?", "+")) else index + 1
        return True, False, False, nxt
    if ch == "{":
        m = _BRACE_QUANT_RE.match(pattern, index)
        if m:
            min_n = int(m.group(1))
            has_comma = "," in m.group(0)
            max_n = (float("inf") if not m.group(2) else int(m.group(2))) if has_comma else min_n
            nxt = m.end()
            if nxt < len(pattern) and pattern[nxt] in ("?", "+"):
                nxt += 1
            return True, max_n > 1, max_n > 8, nxt
    return False, False, False, index


def _is_unsafe_regex_pattern(pattern):
    stack = [{"has_quant": False, "has_alt": False, "has_rep_group": False, "branch_opts": 0, "max_branch_opts": 0}]
    in_class = False
    rep_quants = 0
    prev_was_quant = False
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "\\":
            if i + 1 >= n:
                return True
            nxt = pattern[i + 1]
            if not in_class and (("1" <= nxt <= "9") or nxt == "k"):
                return True
            i += 2
            prev_was_quant = False
            continue
        if in_class:
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class = True
            prev_was_quant = False
            i += 1
            continue
        if ch == "(":
            if len(stack) >= 9:
                return True
            stack.append({"has_quant": False, "has_alt": False, "has_rep_group": False, "branch_opts": 0, "max_branch_opts": 0})
            prev_was_quant = False
            if i + 1 < n and pattern[i + 1] == "?":
                if i + 2 < n and pattern[i + 2] == "P":
                    if i + 3 < n and pattern[i + 3] == "=":
                        return True
                    if i + 3 < n and pattern[i + 3] == "<":
                        end = pattern.find(">", i + 4)
                        if end < 0:
                            return True
                        i = end + 1
                        continue
                elif i + 2 < n and pattern[i + 2] in (":", "=", "!"):
                    i += 3
                    continue
                elif i + 3 < n and pattern[i + 2] == "<" and pattern[i + 3] in ("=", "!"):
                    i += 4
                    continue
                elif i + 2 < n and pattern[i + 2] in "aiLmsux-":
                    j = i + 2
                    while j < n and pattern[j] in "aiLmsux-":
                        j += 1
                    if j < n and pattern[j] == ":":
                        i = j + 1
                        continue
            i += 1
            continue
        if ch == "|":
            top = stack[-1]
            top["has_alt"] = True
            if top["branch_opts"] > top["max_branch_opts"]:
                top["max_branch_opts"] = top["branch_opts"]
            top["branch_opts"] = 0
            prev_was_quant = False
            i += 1
            continue
        if ch == ")":
            if len(stack) <= 1:
                return True
            group = stack.pop()
            parent = stack[-1]
            group_opts = max(group["max_branch_opts"], group["branch_opts"])
            is_q, rep_multi, unbounded_or_large, nxt = _parse_quantifier_at(pattern, i + 1)
            if is_q:
                if rep_multi:
                    rep_quants += 1
                    if rep_quants > 16:
                        return True
                else:
                    parent["branch_opts"] += group_opts + 1
                    if parent["branch_opts"] > 12:
                        return True
                if unbounded_or_large and (group["has_quant"] or group["has_alt"]):
                    return True
                if rep_multi and group["has_rep_group"]:
                    return True
                i = nxt
                prev_was_quant = True
            else:
                parent["branch_opts"] += group_opts
                if parent["branch_opts"] > 12:
                    return True
                i += 1
                prev_was_quant = False
            if group["has_quant"] or is_q:
                parent["has_quant"] = True
            if group["has_alt"]:
                parent["has_alt"] = True
            if group["has_rep_group"] or rep_multi:
                parent["has_rep_group"] = True
            continue
        is_q, rep_multi, _unbounded, nxt = _parse_quantifier_at(pattern, i)
        if is_q:
            if prev_was_quant:
                return True
            top = stack[-1]
            if rep_multi:
                rep_quants += 1
                if rep_quants > 16:
                    return True
            else:
                top["branch_opts"] += 1
                if top["branch_opts"] > 12:
                    return True
            top["has_quant"] = True
            i = nxt
            prev_was_quant = True
            continue
        prev_was_quant = False
        i += 1
    return in_class or len(stack) != 1


def _safe_regex(pattern, flags=re.I, max_len=_MAX_USER_REGEX_LEN):
    if not pattern or not isinstance(pattern, str) or len(pattern) > max_len:
        return None
    if _is_unsafe_regex_pattern(pattern):
        return None
    try:
        return re.compile(pattern, flags)
    except re.error:
        return None


def _safe_int(value, default, lo, hi):
    if isinstance(value, bool) or value is None:
        return default
    try:
        n = int(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return max(lo, min(hi, n))


def _combine_match_regex(base_pat, base_re, extra_pat, extra_re):
    """OR-joins two safe match patterns when bounded <= 800 chars, else keeps extra_re in extra_matches."""
    if base_re is None:
        return extra_pat, extra_re, []
    if extra_re is None:
        return base_pat, base_re, []
    if base_pat and extra_pat:
        combined = f"(?:{base_pat}|{extra_pat})"
        combined_re = _safe_regex(combined, max_len=_MAX_MATCH_REGEX_LEN)
        if combined_re is not None:
            return combined, combined_re, []
    return base_pat, base_re, [extra_re]


def _compile_pose_states(raw):
    out = []
    by_alt_key = {}
    for entry in (raw.get("poseStates") or []) if isinstance(raw.get("poseStates"), list) else []:
        if not isinstance(entry, dict):
            continue
        sid = str(entry.get("id") or "").strip()
        trigger = str(entry.get("trigger") or "").strip()
        raw_match = str(entry.get("matchPattern") or "").strip()
        match_re = _safe_regex(raw_match, max_len=_MAX_MATCH_REGEX_LEN) if raw_match else None
        if not sid or (not trigger and match_re is None):
            continue
        raw_alt_key = str(entry.get("altRefKey") or "").strip()
        alt_key = raw_alt_key if _is_safe_alt_ref_key(raw_alt_key) else ""
        compiled = {
            "id": sid,
            "trigger": trigger,
            "match": match_re,
            "_match_pat": raw_match if match_re is not None else "",
            "extra_matches": [],
            "strip": _safe_regex(entry.get("stripPattern"), max_len=_MAX_STRIP_REGEX_LEN) if entry.get("stripPattern") else None,
            "alt_ref_key": alt_key,
            "ref_line_single": str(entry.get("refLineSingle") or "").strip(),
            "ref_line_plural": str(entry.get("refLinePlural") or "").strip(),
            "skip_all_field": entry.get("skipIfAllCharField") if isinstance(entry.get("skipIfAllCharField"), dict) else None,
            "edit_prompt": str(entry.get("editPrompt") or "").strip(),
            "edit_repeats": _safe_int(entry.get("editRepeats"), 1, 1, 4),
        }
        out.append(compiled)
        if alt_key and alt_key not in by_alt_key:
            by_alt_key[alt_key] = compiled

    raw_moods = raw.get("moodWords")
    if isinstance(raw_moods, list):
        for entry in raw_moods[:16]:
            if not isinstance(entry, dict):
                continue
            key = str(entry.get("key") or "").strip()
            if not _is_safe_alt_ref_key(key):
                continue
            extra_pat = str(entry.get("matchPattern") or "").strip()
            extra_re = _safe_regex(extra_pat, max_len=_MAX_MATCH_REGEX_LEN) if extra_pat else None
            if extra_re is None:
                continue
            existing = by_alt_key.get(key)
            if existing is not None:
                next_pat, next_re, extra_list = _combine_match_regex(existing["_match_pat"], existing["match"], extra_pat, extra_re)
                existing["_match_pat"] = next_pat
                existing["match"] = next_re
                if extra_list:
                    existing["extra_matches"].extend(extra_list)
                continue
            preset = _STANDARD_MOOD_PRESETS.get(key)
            if preset is not None:
                sid, base_pat = preset
                base_re = _safe_regex(base_pat, max_len=_MAX_MATCH_REGEX_LEN)
                next_pat, next_re, extra_list = _combine_match_regex(base_pat, base_re, extra_pat, extra_re)
            else:
                sid = re.sub(r"^ref[_-]?", "", key, flags=re.I) or key
                next_pat, next_re, extra_list = extra_pat, extra_re, []
            compiled = {
                "id": sid,
                "trigger": "",
                "match": next_re,
                "_match_pat": next_pat,
                "extra_matches": extra_list,
                "strip": None,
                "alt_ref_key": key,
                "ref_line_single": "",
                "ref_line_plural": "",
                "skip_all_field": None,
                "edit_prompt": "",
                "edit_repeats": 1,
            }
            out.append(compiled)
            by_alt_key[key] = compiled
    return out


def compile_painter_profile(cfg=None):
    """Compiles per-story visual rules into regexes & templates. An empty dict yields clean generic defaults."""
    raw = cfg if isinstance(cfg, dict) else {}
    human_pat = raw.get("humanPattern") if isinstance(raw.get("humanPattern"), str) and raw.get("humanPattern") else DEFAULT_HUMAN_PAT
    others_pat = raw.get("othersPattern") if isinstance(raw.get("othersPattern"), str) and raw.get("othersPattern") else human_pat
    gen_pat = raw.get("genericLookStripPattern") if isinstance(raw.get("genericLookStripPattern"), str) else ""
    poses = _compile_pose_states(raw)
    loras_file = str(raw.get("lorasFile") or "").strip()
    if not re.match(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.json$", loras_file):
        loras_file = ""
    return {
        "loras_file": loras_file,
        "subject_noun": str(raw.get("subjectNoun") or "character"),
        "same_features": str(raw.get("defaultSameFeatures") or DEFAULT_SAME_FEATURES),
        "poses": poses,
        "others": _safe_regex(others_pat, max_len=_MAX_OTHERS_REGEX_LEN) or re.compile(DEFAULT_HUMAN_PAT, re.I),
        "generic_look_strip": _safe_regex(gen_pat) if gen_pat else None,
    }


_DEFAULT_PROFILE = compile_painter_profile({})


def emit(**fields):
    print(json.dumps(fields), flush=True)


def _fmt_err(error):
    return f"{type(error).__name__}: {error}"[:300]


def has_ref(rule):
    return bool(rule.get("ref")) and os.path.exists(str(rule["ref"]))


def lora_rules(model_dir, profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    loras_file = prof.get("loras_file") or ""
    if not loras_file:
        return []
    try:
        base_dir = os.path.dirname(str(model_dir).rstrip("/\\"))
        full_path = os.path.join(base_dir, os.path.basename(loras_file))
        with open(full_path, encoding="utf-8") as f:
            rules = json.load(f)
    except Exception:
        return []
    return [
        r for r in rules
        if isinstance(r, dict) and r.get("trigger")
        and ((r.get("path") and os.path.exists(r["path"])) or (has_ref(r) and (r.get("ref_only") or r.get("ref_always"))))
    ]


def named_in(prompt, rules):
    text = str(prompt).lower()
    return [r for r in rules if str(r["trigger"]).lower() in text]


def characters_in(prompt, rules):
    return [r for r in named_in(prompt, rules) if not r.get("ref_only")]


def loras_for(prompt, rules):
    return tuple(sorted((r["path"], float(r.get("scale", 1.0))) for r in characters_in(prompt, rules) if r.get("path")))


def tagged_people(item):
    sent = item.get("ref_images") if isinstance(item.get("ref_images"), dict) else {}
    people = []
    for name, url in REF_TAG.findall(str(item.get("prompt", ""))):
        name = name.strip()
        if url not in sent or any(p["name"].lower() == name.lower() for p in people):
            continue
        try:
            from PIL import Image
            ref = Image.open(io.BytesIO(base64.b64decode(sent[url])))
            ref.load()
            people.append({"name": name, "ref": ref, "person": True})
        except Exception:
            pass
    return people


def as_input(ref):
    return str(ref) if isinstance(ref, (str, os.PathLike)) else ref


def keep(item, image, quality):
    from PIL import Image
    buf = io.BytesIO()
    image.convert("RGB").save(buf, "JPEG", quality=quality, optimize=True)
    item["_jpeg"] = buf.getvalue()
    item["_pic"] = Image.open(io.BytesIO(item["_jpeg"]))
    item["_pic"].load()


def deliver(item, began, note=None):
    if item.get("_delivered"):
        return
    item["_delivered"] = True
    fields = {
        "event": "done",
        "id": item["id"],
        "seconds": round(time.time() - began, 2),
        "jpeg": base64.b64encode(item["_jpeg"]).decode("ascii"),
    }
    if item.get("_engine"):
        fields["engine"] = item["_engine"]
    if note:
        fields["note"] = note
    emit(**fields)


def _deliver_undelivered(items, error):
    note = f"not edited: {type(error).__name__}"[:120]
    for item in items:
        if not item.get("_delivered") and item.get("_jpeg"):
            deliver(item, item.get("_began", time.time()), note)


def without_tags(prompt):
    return re.sub(r"\s{2,}", " ", re.sub(r"\s*\[ref:[^\]]{0,300}\]", "", str(prompt), flags=re.I)).strip()


def others_in(prompt, profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    return bool(prof["others"].search(re.sub(r"\bnot humans?\b", "", str(prompt), flags=re.I)))


def _hf_hub_cache():
    explicit = os.environ.get("HF_HUB_CACHE", "").strip()
    if explicit:
        return os.path.expanduser(explicit)
    hf_home = os.environ.get("HF_HOME", "").strip()
    if hf_home:
        return os.path.join(os.path.expanduser(hf_home), "hub")
    xdg_cache = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg_cache:
        return os.path.join(os.path.expanduser(xdg_cache), "huggingface", "hub")
    return os.path.expanduser("~/.cache/huggingface/hub")


def qwen21_available():
    return bool(glob.glob(os.path.join(_hf_hub_cache(), "models--Qwen--Qwen-Image-2.1-Turbo", "snapshots", "*", "transformer")))


def editor_available():
    return bool(glob.glob(os.path.join(_hf_hub_cache(), "models--black-forest-labs--FLUX.2-klein-4B", "snapshots", "*", "transformer")))


def ordinary_painter(prompt, rules, can_qwen):
    if not can_qwen:
        return ()
    return () if any(r.get("zimage") for r in named_in(prompt, rules)) else QWEN_GROUP


def _find_pose(prompt, profile):
    text = str(prompt)
    for pose in profile["poses"]:
        if pose["trigger"] and pose["trigger"] in text:
            return pose
    return None


def _strip_pose_triggers(text, profile):
    out = str(text)
    for pose in profile["poses"]:
        trig = pose["trigger"]
        if trig:
            out = re.sub(r"(?:,\s*|\.\s*|\s+)" + re.escape(trig) + r"\.?", "", out)
            out = out.replace(trig, "")
    return out


def _person_species_matches(text, trigger, refs):
    word = re.escape(str(trigger).lower())
    other_names = {str(y.get("name") or "").strip().lower() for y in refs if y.get("name")}
    matches = []
    for idx, x in enumerate(refs, 1):
        if not (x.get("person") and x.get("name")):
            continue
        xname = str(x["name"]).strip()
        m_named = re.search(r"\b" + word + r"s?\s+named\s+" + re.escape(xname) + r"\b", text, re.I)
        if m_named:
            matches.append((idx, x))
            continue
        m_app = re.search(
            r"\b" + re.escape(xname) + r"\b(?:\s*,\s*|\s+(?:is|the)\s+|\s*\(\s*)([^.;]{0,60}?)\b" + word + r"s?\b",
            text,
            re.I,
        )
        if m_app:
            span = m_app.group(1).lower()
            if not any(o != xname.lower() and re.search(r"\b" + re.escape(o) + r"\b", span) for o in other_names):
                matches.append((idx, x))
    return matches


def _character_contexts(prompt, names, rules=(), profile=None):
    """Extracts each named character's own clauses from the scene body so poseStates match per character."""
    clean_names = sorted({str(n).strip() for n in names if str(n or "").strip()}, key=len, reverse=True)
    if not clean_names:
        return {}
    # Strip generic look boilerplate and trailing static hint sentences (LoRA captions / ref_only species notes)
    # so static Picture Card text never trips per-character mood/pose regexes.
    cleaned = _strip_generic_look(str(prompt), profile.get("generic_look_strip")) if isinstance(profile, dict) and profile.get("generic_look_strip") else str(prompt)
    raw_parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+", cleaned) if p.strip()]
    static_hint_res = [
        re.compile(r"^" + re.escape(str(r["trigger"]).strip()) + r"\b", re.I)
        for r in rules
        if r.get("trigger") and not r.get("ref_only")
        and str(r["trigger"]).strip().lower() != str(r.get("name") or "").strip().lower()
    ] + [
        re.compile(
            r"^(?:(?:the|every|each|an?)\s+)?"
            + re.escape(str(r["trigger"]).strip())
            + r"s?\s+(?:is\s+an?\b|are\s+(?:tiny|small|little|large|short|tall|slender|round|plump|fluffy|furry|winged|magical|creatures?|beings?|animals?|pets?|sprites?|companions?)\b|looks?\s+like\b)",
            re.I,
        )
        for r in rules
        if r.get("trigger") and r.get("ref_only")
    ]
    body_parts = [p for i, p in enumerate(raw_parts) if i == 0 or not any(rx.search(p) for rx in static_hint_res)]
    name_re = re.compile(r"\b(" + "|".join(re.escape(n) for n in clean_names) + r")\b(?!['’]s\b)", re.I)
    buckets = {n.lower(): [] for n in clean_names}
    last_owner = ""
    for sent in body_parts:
        subjects = []
        for m in name_re.finditer(sent):
            prefix = sent[:m.start()]
            if subjects and _OBJECT_PREP_RE.search(prefix):
                continue
            subjects.append((m.start(), m.group(1).lower()))
        if not subjects:
            if last_owner and last_owner in buckets:
                buckets[last_owner].append(sent)
            continue
        for idx, (pos, who) in enumerate(subjects):
            start = 0 if idx == 0 else pos
            end = subjects[idx + 1][0] if idx + 1 < len(subjects) else len(sent)
            buckets[who].append(sent[start:end].strip())
        last_owner = subjects[-1][1]
    return {k: " ".join(v) for k, v in buckets.items()}


def _edit_mode_of(item):
    mode = item.get("edit_mode") if isinstance(item, dict) else ""
    return mode if mode in VALID_EDIT_MODES else ""


def _exclude_name_set(item):
    if not isinstance(item, dict) or item.get("refs") is False:
        return set()
    vals = item.get("exclude_names")
    if not isinstance(vals, list):
        return set()
    return {str(n).strip().lower() for n in vals if isinstance(n, str) and str(n).strip()}


def _is_excluded_rule(rule, excluded):
    if not excluded:
        return False
    rname = str(rule.get("name") or "").strip().lower()
    rtrig = str(rule.get("trigger") or "").strip().lower()
    return (bool(rname) and rname in excluded) or (not rule.get("ref_only") and bool(rtrig) and rtrig in excluded)


def _pose_override_map(item):
    if not isinstance(item, dict) or item.get("refs") is False:
        return {}
    raw_po = item.get("pose_overrides")
    if not isinstance(raw_po, dict):
        return {}
    return {
        str(k).strip().lower(): str(v).strip()
        for k, v in raw_po.items()
        if isinstance(k, str) and isinstance(v, str) and str(k).strip() and str(v).strip()
    }


def _pose_matches_text(pose, text):
    if not text:
        return False
    if pose.get("match") is not None and pose["match"].search(text):
        return True
    return any(rx.search(text) for rx in (pose.get("extra_matches") or ()))


def _resolve_char_pose(char_rule, prompt, contexts, prof, pose_overrides=None):
    """Picks the highest-priority poseState matching this character (explicit pose_overrides, then matchPattern/trigger)."""
    cname = str(char_rule.get("name") or char_rule.get("trigger") or "").strip().lower()
    if cname and isinstance(pose_overrides, dict) and cname in pose_overrides:
        override = str(pose_overrides[cname] or "").strip()
        if not override or override.lower() == "neutral":
            return None
        if _is_safe_alt_ref_key(override) and char_rule.get(override) and os.path.exists(str(char_rule[override])):
            for pose in prof["poses"]:
                if pose["alt_ref_key"] == override:
                    return pose
            return {
                "id": re.sub(r"^ref[_-]?", "", override, flags=re.I) or override,
                "alt_ref_key": override,
            }
        return None
    char_text = contexts.get(cname, "") if cname else ""
    for pose in prof["poses"]:
        alt_key = pose["alt_ref_key"]
        if not _is_safe_alt_ref_key(alt_key) or not char_rule.get(alt_key) or not os.path.exists(str(char_rule[alt_key])):
            continue
        if pose["match"] is not None or pose.get("extra_matches"):
            if _pose_matches_text(pose, char_text):
                return pose
        elif pose["trigger"] and pose["trigger"] in prompt:
            return pose
    return None


def klein_refs(item, rules, can_edit, profile=None, max_refs=4):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    if not can_edit or item.get("refs") is False:
        return []
    if _edit_mode_of(item):
        # Explicit portrait studio edits (tweak / derive / pose) always bind the supplied [ref: ...] as <image1>,
        # bypassing any loras.json character shadowing.
        return list(item.get("_people") or [])[:1]
    prompt = str(item.get("prompt", ""))
    excluded = _exclude_name_set(item)
    pose_overrides = _pose_override_map(item)
    named = [r for r in named_in(prompt, rules) if has_ref(r) and not _is_excluded_rule(r, excluded)]
    chars = sorted([r for r in named if not r.get("ref_only")], key=rules.index)
    char_names = {str(r.get("name") or r.get("trigger") or "").strip().lower() for r in chars if (r.get("name") or r.get("trigger"))}
    people = [
        p for p in (item.get("_people") or [])
        if str(p.get("name") or "").strip().lower() not in char_names
        and str(p.get("name") or "").strip().lower() not in excluded
    ]
    all_names = [str(r.get("name") or r.get("trigger")).strip() for r in chars if (r.get("name") or r.get("trigger"))] + [str(p.get("name")).strip() for p in people if p.get("name")]
    has_match_poses = any(p["match"] is not None or p.get("extra_matches") for p in prof["poses"])
    contexts = _character_contexts(prompt, all_names, rules, prof) if has_match_poses else {}
    resolved_chars = []
    for r in chars:
        matched_pose = _resolve_char_pose(r, prompt, contexts, prof, pose_overrides=pose_overrides)
        if matched_pose:
            alt_key = matched_pose["alt_ref_key"]
            resolved_chars.append(dict(r, ref=r[alt_key], _alt_pose=matched_pose["id"]))
        else:
            resolved_chars.append(r)
    chars = resolved_chars
    raw_ref_only = sorted([r for r in named if r.get("ref_only")], key=rules.index)
    # Skip generic species ref images when a named member portrait already visually represents that species.
    ref_only = [r for r in raw_ref_only if not _person_species_matches(prompt, r["trigger"], people)]
    if not chars and not people:
        return []
    matched_chars = [r for r in characters_in(prompt, rules) if not _is_excluded_rule(r, excluded)]
    addon_chars = [r for r in matched_chars if r.get("addon_first")]
    if addon_chars:
        needs_refs = bool(people or raw_ref_only or any(r.get("ref_always") for r in matched_chars))
        if not (needs_refs and all(has_ref(r) for r in addon_chars)):
            return []
    limit = max(1, int(max_refs or 4))
    chosen = (chars + people + ref_only)[:limit]

    def _first_pos(r):
        terms = [t for t in (r.get("name"), r.get("trigger")) if t]
        best = len(prompt) + 1
        for t in terms:
            m = re.search(r"\b" + re.escape(str(t)) + r"s?\b", prompt, re.I)
            if m and m.start() < best:
                best = m.start()
        return best

    # Order reference images to match reading order in the prompt so multi-ref models bind image 1..N cleanly.
    return sorted(chosen, key=_first_pos)


def _strip_generic_look(text, pat):
    if not pat:
        return str(text)
    out = str(text)
    while True:
        m = pat.search(out)
        if not m:
            break
        start, end = m.span()
        while start > 0 and out[start - 1] in " \t":
            start -= 1
        if start > 0 and out[start - 1] == ",":
            start -= 1
        elif end < len(out) and out[end] == ".":
            end += 1
        out = out[:start] + out[end:]
    return out


def klein_prompt(prompt, refs, rules=(), profile=None, ref_tag_style="image", edit_mode=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE

    def _img_tag(n):
        return f"<image{n}>" if ref_tag_style == "angle" else f"image {n}"

    mode = edit_mode if edit_mode in VALID_EDIT_MODES else ""
    if mode and refs:
        text = re.sub(r"\s{2,}", " ", without_tags(prompt)).replace(" ,", ",").replace(" .", ".").strip(" ,.")
        tag = _img_tag(1)
        if mode == "scene_tweak":
            extra_refs = [
                f"{_img_tag(idx)} shows {str(r.get('name') or 'the reference character').strip()}"
                for idx, r in enumerate(refs[1:], 2)
            ]
            if extra_refs:
                ref_note = "; ".join(extra_refs)
                return (
                    f"Edit the scene in {tag}: {text}. "
                    f"For character likeness reference, {ref_note}. "
                    f"Apply every requested change clearly and visibly while keeping the rest of the composition, "
                    f"characters, setting, lighting, and rendering style consistent with {tag}."
                )
            return (
                f"Edit the scene in {tag}: {text}. "
                f"Apply every requested change clearly and visibly while keeping the rest of the composition, "
                f"characters, setting, lighting, and rendering style consistent with {tag}."
            )
        if mode == "derive":
            m_target = re.search(r"\bportrait\s+of\s+([^,.;()\[\]]{1,60})", text, re.I)
            target_name = m_target.group(1).strip() if m_target else f"the {prof['subject_noun']}"
        else:
            target_name = str(refs[0].get("name") or "").strip() or f"the {prof['subject_noun']}"
        if mode == "tweak":
            extra_refs = [
                f"{_img_tag(idx)} shows {str(r.get('name') or 'the reference character').strip()}"
                for idx, r in enumerate(refs[1:], 2)
            ]
            if extra_refs:
                ref_note = "; ".join(extra_refs)
                return (
                    f"Edit and transform the character portrait in {tag}: {text}. "
                    f"For visual reference, {ref_note} — borrow only the traits requested from them and apply every requested change strongly and noticeably to the character in {tag}, "
                    f"reshaping age, face, skin texture, hair, expression, or clothing wherever requested while keeping the rest consistent with {tag}."
                )
            return (
                f"Edit and transform the character portrait in {tag}: {text}. "
                f"Apply every requested change strongly and noticeably — visibly reshaping age, face, skin texture, hair, expression, or clothing wherever the request calls for it — "
                f"while keeping the unaffected parts and rendering style consistent with {tag}."
            )
        if mode == "derive":
            return (
                f"Using {tag} only as a reference for rendering style and species anatomy, paint a brand-new distinct character: {text}. "
                f"Match the rendering style and species anatomy of {tag}, while giving {target_name} their own distinct individual face, colouring, hair, and clothing, "
                f"with a fresh pose, expression, lighting, and simple neutral background matching the requested framing."
            )
        return (
            f"{text}. {target_name} has the exact same face, colouring, hair, species features, outfit, and art style as the character in {tag}, "
            f"changing only their facial expression and upper-body mood posture to match this description."
        )

    text = _strip_pose_triggers(prompt, prof)
    chars_for_strip = [r for r in refs if not r.get("ref_only") and not r.get("person")]
    if len(chars_for_strip) > 1 and prof["generic_look_strip"]:
        text = _strip_generic_look(text, prof["generic_look_strip"])

    def _strip_hint_sentence(src, needle_re):
        # Removes a standalone appended hint sentence without touching sentence 0 or narrative action sentences.
        parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+", src) if p.strip()]
        if len(parts) <= 1:
            return src
        kept = [parts[0]]
        for p in parts[1:]:
            if needle_re.search(p):
                continue
            kept.append(p)
        return " ".join(kept)

    def pictured_members(r):
        if any(x.get("trigger") == r.get("trigger") for x in refs):
            return (True, [])
        matches = _person_species_matches(text, r["trigger"], refs)
        return (bool(matches), matches)

    species_ref_lines = {}
    for r in rules:
        if not r.get("trigger"):
            continue
        is_pic, members = pictured_members(r)
        if r.get("ref_only") and is_pic:
            # Visual reference already shows this species: drop redundant definitional species note sentences
            # (e.g. "the <species> is a tiny, kitten-sized ... tail ...") without touching narrative action sentences.
            trig_re = re.compile(
                r"^(?:(?:the|every|each|an?)\s+)?"
                + re.escape(str(r["trigger"]))
                + r"s?\s+(?:is\s+an?\b|are\s+(?:tiny|small|little|large|short|tall|slender|round|plump|fluffy|furry|winged|magical|creatures?|beings?|animals?|pets?|sprites?|companions?)\b|looks?\s+like\b)",
                re.I,
            )
            text = _strip_hint_sentence(text, trig_re)
            if members:
                trig_word = str(r["trigger"]).strip()
                who_raw = str(r.get("who") or "").strip()
                plural = re.sub(r"^the\s+", "", who_raw, flags=re.I) if who_raw else f"{trig_word}s"
                kind_desc = str(r.get("plain") or f"{trig_word} creature").strip()
                mention_count = len(re.findall(r"\b" + re.escape(trig_word) + r"s?\b", text, re.I))
                # Fold the species reference into the member's single ref line so that reference image
                # is NEVER double-weighted over other characters, and unpictured members inherit `plain` traits too.
                if len(members) == 1 and mention_count >= 2:
                    m_idx, m_ref = members[0]
                    species_ref_lines[m_idx] = (
                        f"{m_ref['name']} and the other {plural} look like the {kind_desc} in {_img_tag(m_idx)}, "
                        f"with each one's colouring from this description."
                    )
                else:
                    for m_idx, m_ref in members:
                        species_ref_lines[m_idx] = (
                            f"{m_ref['name']} looks exactly like the {kind_desc} in {_img_tag(m_idx)}: {DEFAULT_SAME_FEATURES}."
                        )
        elif r.get("plain") and not is_pic:
            word = re.escape(str(r["trigger"]))
            text = re.sub(r"\b" + word + r"s\b", str(r.get("plain_plural") or r["plain"] + "s"), text, flags=re.I)
            text = re.sub(r"\b" + word + r"\b", str(r["plain"]), text, flags=re.I)
    for r in refs:
        trig_raw = str(r.get("trigger") or "").strip()
        name_raw = str(r.get("name") or "").strip()
        if not r.get("ref_only") and not r.get("person") and trig_raw and trig_raw.lower() != name_raw.lower():
            trig = re.escape(trig_raw)
            # Strip standalone Z-Image LoRA trigger hint sentences (e.g. "miratrig, ...") since ref models use the photo.
            text = _strip_hint_sentence(text, re.compile(r"^" + trig + r"\b", re.I))
            text = re.sub(r"\b" + trig + r"\b,?\s*", "", text, flags=re.I)
    text = re.sub(r"\s{2,}", " ", text).replace(" ,", ",").replace(" .", ".").strip(" ,.")

    noun = prof["subject_noun"]
    same_default = prof["same_features"]
    noun_token = re.escape(noun.split("-")[-1])
    for r in refs:
        name, what = str(r.get("name") or ""), str(r.get("is") or "")
        first = re.search(r"\b" + re.escape(name) + r"\b(?!['’]s\b)", text) if name and what else None
        if first and not re.search(r"\b" + noun_token + r"\b", text[first.end():first.end() + 80].split(".")[0], re.I):
            rest = text[first.end():]
            text = text[:first.end()] + (f", {what}" if rest.startswith(",") else f", {what},") + rest

    lines = [text + "."]
    chars = [r for r in refs if not r.get("ref_only") and not r.get("person")]
    lowered = text.lower()
    for n, r in enumerate(refs, 1):
        tag = _img_tag(n)
        if n in species_ref_lines:
            lines.append(species_ref_lines[n])
        elif r.get("person"):
            lines.append(f"{r['name']} looks exactly like the one in {tag}: {DEFAULT_SAME_FEATURES}.")
        elif r.get("name") and re.search(r"\b" + re.escape(str(r["name"]).lower()) + r"\b", lowered):
            lines.append(f"{r['name']} looks exactly like the {noun} in {tag}: {r.get('same') or same_default}.")
        elif r.get("ref_only"):
            tpl = str(r.get("line") or "{Who} look exactly like the creature in image {n}.")
            line = tpl.replace("image {n}", tag).replace("{n}", str(n)).replace("{Who}", str(r.get("who") or "It").capitalize())
            lines.append(line)
        else:
            who = str(r.get("who") or f"the {noun}") if len(chars) > 1 else f"the {noun}"
            lines.append(f"{who[0].upper() + who[1:]} looks exactly like the {noun} in {tag}: {r.get('same') or same_default}.")
    emitted_pose_lines = []
    pose_by_id = {p["id"]: p for p in prof["poses"]}
    per_char_poses = [r for r in chars if r.get("_alt_pose") and r.get("_alt_pose") in pose_by_id]
    if per_char_poses:
        grouped = {}
        for r in per_char_poses:
            grouped.setdefault(r["_alt_pose"], []).append(r)
        for pid, members in grouped.items():
            p = pose_by_id[pid]
            if len(members) > 1 and p["ref_line_plural"]:
                emitted_pose_lines.append(p["ref_line_plural"])
            elif p["ref_line_single"]:
                for m in members:
                    nm = str(m.get("name") or "").strip()
                    line = p["ref_line_single"].replace("{name}", nm) if ("{name}" in p["ref_line_single"] and nm) else p["ref_line_single"]
                    if line not in emitted_pose_lines:
                        emitted_pose_lines.append(line)
    else:
        active_pose = _find_pose(prompt, prof)
        if active_pose:
            extra_line = active_pose["ref_line_plural"] if (len(chars) > 1 and active_pose["ref_line_plural"]) else active_pose["ref_line_single"]
            if extra_line:
                emitted_pose_lines.append(extra_line)
    lines.extend(emitted_pose_lines)
    lines.append("The reference pictures show only how they look; their poses, expressions, clothes and the place come from this description.")
    return " ".join(lines)


def plan_loras(item, rules, profile=None):
    prompt = item.get("prompt", "")
    named = characters_in(prompt, rules)
    if not named:
        return ()
    if str(item.get("id", "")).startswith("card-"):
        return loras_for(prompt, rules)
    gentle = others_in(prompt, profile) or bool(item.get("_other_people"))
    return tuple(sorted(
        (r["path"], float(r.get("scene_scale", SCENE_SCALE)) if gentle else float(r.get("scale", 1.0)))
        for r in named if r.get("path")
    ))


def detect_pose_state(prompt, named, profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    text = str(prompt)
    pose = _find_pose(text, prof)
    if not pose or not named:
        return None, text
    plain = _strip_pose_triggers(text, prof)
    if pose["strip"]:
        plain = pose["strip"].sub(r"\1" if pose["strip"].groups >= 1 else "", plain)
    return pose["id"], re.sub(r"\s{2,}", " ", plain).replace(" ,", ",").strip()


def edit_passes(item, profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    pose_id = item.get("_pose_id")
    if item.get("refs") is False or not pose_id or _edit_mode_of(item):
        return []
    pose = next((p for p in prof["poses"] if p["id"] == pose_id), None)
    if not pose or not pose["edit_prompt"]:
        return []
    chars = [r for r in (item.get("_refs") or []) if not r.get("ref_only") and not r.get("person")]
    if pose["alt_ref_key"] and chars and all(r.get("_alt_pose") == pose_id for r in chars):
        return []
    if others_in(item.get("prompt", ""), prof):
        return []
    if item.get("_skip_pose_edit"):
        return []
    noun = prof["subject_noun"]
    who = f"every {noun}'s" if item.get("_chars", 0) > 1 else f"the {noun}'s"
    return [(pose["edit_prompt"].replace("{who}", who), [])] * pose["edit_repeats"]


def prepare_item(raw, rules, can_edit, profile=None, max_refs=4):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    prompt = without_tags(raw.get("prompt", ""))
    edit_mode = _edit_mode_of(raw)
    if edit_mode and raw.get("refs") is not False:
        raw_people = tagged_people(raw)
        item = dict(raw, prompt=prompt, refs=True, _people=raw_people, _other_people=False)
        ref_cap = min(max(1, int(max_refs or 4)), 3) if edit_mode in ("tweak", "scene_tweak") else 1
        refs = [p for p in raw_people if p.get("ref") is not None][:ref_cap] if can_edit else []
        return dict(
            item,
            _pose_id=None,
            _paint=prompt,
            _chars=0,
            _refs=refs,
            _loras=(),
            _skip_pose_edit=True,
        )
    excluded = _exclude_name_set(raw)
    active_rules = [r for r in rules if not _is_excluded_rule(r, excluded)] if excluded else rules
    # Direct See can name a character without including its learned trigger.
    gen_strip = prof["generic_look_strip"]
    subject = gen_strip.sub("", prompt) if gen_strip else prompt
    for rule in active_rules:
        if rule.get("addon_first") and rule.get("name") and rule.get("trigger") and not rule.get("ref_only"):
            if re.search(r"\b" + re.escape(rule["name"]) + r"\b", subject, re.I) and not named_in(prompt, [rule]):
                prompt = rule["trigger"] + ", " + prompt
    matched_chars = characters_in(prompt, active_rules)
    char_names = {str(r.get("name") or "").strip().lower() for r in matched_chars if r.get("name")}
    raw_ref_names = [
        n.strip().lower() for n, _ in REF_TAG.findall(str(raw.get("prompt", "")))
        if n.strip() and n.strip().lower() not in excluded
    ]
    other_people = any(n not in char_names for n in raw_ref_names)
    raw_people = [] if raw.get("refs") is False else [
        p for p in tagged_people(raw) if str(p.get("name") or "").strip().lower() not in excluded
    ]
    other_ref_people = [p for p in raw_people if str(p.get("name") or "").strip().lower() not in char_names]
    has_ref_only = any(r.get("ref_only") and has_ref(r) for r in named_in(prompt, active_rules))
    addon_chars = [r for r in matched_chars if r.get("addon_first")]
    needs_refs = bool(can_edit and raw.get("refs") is not False and (
        other_ref_people or has_ref_only or any(r.get("ref_always") for r in matched_chars)
    ))
    protected = bool(addon_chars) and not (needs_refs and all(has_ref(r) for r in addon_chars))
    no_refs = (raw.get("refs") is False) or protected
    allow_edit = can_edit and not no_refs
    item = dict(raw, prompt=prompt, refs=not no_refs, _people=[] if no_refs else raw_people, _other_people=other_people)
    spec_kind = str((item.get("image_model") or {}).get("kind") or "")
    if protected and not (IMAGE_MODEL_SPECS.get(spec_kind) or {}).get("supportsLoras"):
        item.pop("image_model", None)
    named = characters_in(item["prompt"], active_rules)
    pose_id, plain = detect_pose_state(item["prompt"], named, prof) if allow_edit else (None, item["prompt"])
    refs = klein_refs(item, active_rules, allow_edit, prof, max_refs=max_refs)
    loras = () if refs else plan_loras(item, active_rules, prof)
    active_paths = {p for p, _ in loras}
    paint_prompt = plain if pose_id else item["prompt"]
    # When painting without reference images (Z-Image / direct / Try), translate custom species triggers via `plain`.
    if not refs:
        for r in active_rules:
            if r.get("ref_only") and r.get("plain") and r.get("trigger"):
                word = re.escape(str(r["trigger"]))
                paint_prompt = re.sub(r"\b" + word + r"s\b", str(r.get("plain_plural") or r["plain"] + "s"), paint_prompt, flags=re.I)
                paint_prompt = re.sub(r"\b" + word + r"\b", str(r["plain"]), paint_prompt, flags=re.I)
    # Place each active LoRA trigger inline right before its character's name so Z-Image binds it locally.
    for r in named:
        if r.get("path") in active_paths and r.get("trigger") and r.get("name"):
            trig = str(r["trigger"])
            cname = str(r["name"])
            if re.search(r"\b" + re.escape(cname) + r"\b", paint_prompt, re.I):
                paint_prompt = re.sub(r",?\s*\b" + re.escape(trig) + r"\b", "", paint_prompt, flags=re.I)
                paint_prompt = re.sub(r"\b(" + re.escape(cname) + r")\b", trig + r", \1", paint_prompt, count=1, flags=re.I)
    if len(named) > 1 and prof["generic_look_strip"]:
        # Remove the generic lookalike Picture Card note so it doesn't clone one character onto another.
        paint_prompt = _strip_generic_look(paint_prompt, prof["generic_look_strip"])
    paint_prompt = re.sub(r"\s{2,}", " ", paint_prompt).replace(" ,", ",").strip(" ,")
    pose_obj = next((p for p in prof["poses"] if p["id"] == pose_id), None) if pose_id else None
    skip_field = pose_obj["skip_all_field"] if pose_obj else None
    skip_pose_edit = bool(
        skip_field and named
        and all(all(str(r.get(k, "")) == str(v) for k, v in skip_field.items()) for r in named)
    )
    return dict(
        item,
        _pose_id=pose_id,
        _paint=paint_prompt,
        _chars=len(named),
        _refs=refs,
        _loras=loras,
        _skip_pose_edit=skip_pose_edit,
    )


def release_metal_cache():
    """Clears Python GC and MLX Metal cache AFTER caller drops all strong model references."""
    import mlx.core as mx
    gc.collect()
    mx.clear_cache()


class _ModelHandle:
    """Indirection holder so `loaded_model()` drops the sole strong model ref before Metal cache release."""
    __slots__ = ("_model", "spec")

    def __init__(self, model, spec):
        self._model = model
        self.spec = spec

    def generate_image(self, **kwargs):
        if self._model is None:
            raise RuntimeError("Model already unloaded")
        return self._model.generate_image(**kwargs)

    def _release(self):
        self._model = None


_MODEL_LOADERS = {
    "z-image-turbo": ("mflux.models.z_image", "ZImageTurbo", None, None, True),
    "z-image": ("mflux.models.z_image", "ZImage", "z_image", None, True),
    "qwen-image-2.1-turbo": ("mflux.models.qwen21.variants.edit.qwen_image_21_edit", "QwenImage21Edit", "qwen_image_21_turbo", 8, False),
    "qwen-image-2.1": ("mflux.models.qwen21.variants.edit.qwen_image_21_edit", "QwenImage21Edit", "qwen_image_21", 8, False),
    "flux2-klein-4b": ("mflux.models.flux2.variants", "Flux2KleinEdit", "flux2_klein_4b", KLEIN_Q, False),
    "flux2-klein-9b": ("mflux.models.flux2.variants", "Flux2KleinEdit", "flux2_klein_9b", KLEIN_Q, False),
    "flux-schnell": ("mflux.models.flux.variants.txt2img.flux", "Flux1", "schnell", 4, False),
    "flux-dev": ("mflux.models.flux.variants.txt2img.flux", "Flux1", "dev", 4, False),
    "anima-turbo": ("mflux.models.anima.variants.txt2img.anima", "Anima", "anima_turbo", 4, False),
    "anima-base": ("mflux.models.anima.variants.txt2img.anima", "Anima", "anima_base", 4, False),
    "anima-aesthetic": ("mflux.models.anima.variants.txt2img.anima", "Anima", "anima_aesthetic", 4, False),
    "krea-2": ("mflux.models.krea2.variants.txt2img.krea2", "Krea2", "krea2", None, False),
    "krea-2-raw": ("mflux.models.krea2.variants.txt2img.krea2", "Krea2", "krea2_raw", None, False),
}


def load_custom_model(spec, loras=()):
    """Loads any supported mflux model described by `spec` ({path, kind, quantize, steps})."""
    kind = str(spec.get("kind") or "z-image-turbo")
    loader = _MODEL_LOADERS.get(kind)
    if not loader:
        raise ValueError(f"Unsupported image model kind: {kind}")
    mod_name, cls_name, cfg_method, fallback_q, supports_loras = loader
    kind_def = IMAGE_MODEL_SPECS.get(kind) or {}
    q = spec.get("quantize")
    if q is None and "quantize" in kind_def:
        q = kind_def["quantize"]
    if q is None and fallback_q is not None:
        q = fallback_q
    cls = getattr(importlib.import_module(mod_name), cls_name)
    kwargs = {"model_path": spec.get("path") or None, "quantize": q}
    if cfg_method:
        from mflux.models.common.config import ModelConfig
        kwargs["model_config"] = getattr(ModelConfig, cfg_method)()
    if supports_loras:
        kwargs["lora_paths"] = [p for p, _ in loras] or None
        kwargs["lora_scales"] = [s for _, s in loras] or None
    return cls(**kwargs)


class _WarmModelCache:
    """Persistent single-slot model cache for `--daemon` mode: reuses loaded weights across jobs."""

    def __init__(self):
        self._key = None
        self._handle = None

    @staticmethod
    def _make_key(spec, loras=()):
        kind = str(spec.get("kind") or "z-image-turbo")
        loader = _MODEL_LOADERS.get(kind)
        fallback_q = loader[3] if loader else None
        supports_loras = bool(loader[4]) if loader else False
        kind_def = IMAGE_MODEL_SPECS.get(kind) or {}
        q = spec.get("quantize")
        if q is None and "quantize" in kind_def:
            q = kind_def["quantize"]
        if q is None and fallback_q is not None:
            q = fallback_q
        norm_loras = tuple((str(p), float(s)) for p, s in (loras or ())) if supports_loras else ()
        return (kind, str(spec.get("path") or ""), q, norm_loras)

    def release(self):
        if self._handle is not None:
            self._handle._release()
            self._handle = None
        self._key = None
        release_metal_cache()

    def acquire(self, spec, loras=(), fallback_spec=None):
        key = self._make_key(spec, loras)
        if self._handle is not None and self._key == key:
            self._handle.spec = spec
            return self._handle, True
        if self._handle is not None:
            self.release()
        active_spec = spec
        active_loras = loras
        try:
            model = load_custom_model(spec, loras)
        except Exception:
            if fallback_spec is None:
                raise
            gc.collect()
            active_spec = fallback_spec
            active_loras = ()
            model = load_custom_model(fallback_spec, ())
        handle = _ModelHandle(model, active_spec)
        model = None
        self._handle = handle
        self._key = self._make_key(active_spec, active_loras)
        return handle, False


@contextmanager
def loaded_model(spec, loras=(), fallback_spec=None):
    """Loads an mflux model for the `with` block and guarantees Metal VRAM release on exit."""
    active_spec = spec
    try:
        model = load_custom_model(spec, loras)
    except Exception:
        if fallback_spec is None:
            raise
        gc.collect()
        active_spec = fallback_spec
        model = load_custom_model(fallback_spec, ())
    handle = _ModelHandle(model, active_spec)
    model = None
    try:
        yield handle
    finally:
        handle._release()
        release_metal_cache()


def generate_with_custom(model, spec, item, prompt, image_paths=None, seed_offset=0):
    kind = str(spec.get("kind") or "z-image-turbo")
    kind_def = IMAGE_MODEL_SPECS.get(kind) or {}
    seed = int(item["seed"]) + int(seed_offset)
    w, h = int(item["width"]), int(item["height"])
    steps = (
        int(spec["fixed_steps"])
        if spec.get("fixed_steps")
        else int(item.get("steps") or spec.get("steps") or kind_def.get("steps") or 9)
    )
    dim_mult = int(kind_def.get("dimMultiple") or 16)
    min_side = int(kind_def.get("minSide") or 0)
    if dim_mult > 16:
        w = w // dim_mult * dim_mult
        h = h // dim_mult * dim_mult
    if min_side > 0:
        w = max(min_side, w)
        h = max(min_side, h)
        if dim_mult > 1:
            w = (w + dim_mult - 1) // dim_mult * dim_mult
            h = (h + dim_mult - 1) // dim_mult * dim_mult
    kw = {"seed": seed, "prompt": prompt, "num_inference_steps": steps, "width": w, "height": h}
    if image_paths is not None:
        if image_paths:
            kw["image_paths"] = image_paths
    elif kind_def.get("supportsRefs"):
        refs = [as_input(r["ref"]) for r in (item.get("_refs") or [])]
        if refs:
            kw["image_paths"] = refs
    return model.generate_image(**kw)


def _auto_specs(model_path, fallback_model=None):
    qwen_def = IMAGE_MODEL_SPECS.get("qwen-image-2.1-turbo") or {}
    klein_def = IMAGE_MODEL_SPECS.get("flux2-klein-4b") or {}
    has_default = bool(model_path and os.path.exists(str(model_path)))
    if not has_default and isinstance(fallback_model, dict) and fallback_model.get("path"):
        fb_kind = str(fallback_model.get("kind") or "z-image-turbo")
        fb_def = IMAGE_MODEL_SPECS.get(fb_kind) or {}
        zimage_spec = {
            "kind": fb_kind,
            "path": fallback_model.get("path"),
            "name": str(fallback_model.get("name") or fb_def.get("label") or fb_kind),
            "quantize": fallback_model.get("quantize"),
            **({"steps": fallback_model["steps"]} if fallback_model.get("steps") is not None else {}),
        }
    else:
        zimage_spec = {"kind": "z-image-turbo", "path": model_path, "name": "Z-Image Turbo", "quantize": None}
    return {
        "zimage": zimage_spec,
        "qwen": {
            "kind": "qwen-image-2.1-turbo",
            "path": None,
            "name": "Qwen-Image 2.1 Turbo",
            "quantize": qwen_def.get("quantize", 8),
            "fixed_steps": int(qwen_def.get("steps") or 8),
        },
        "klein": {
            "kind": "flux2-klein-4b",
            "path": None,
            "name": str(klein_def.get("label") or "FLUX.2 klein 4B"),
            "quantize": KLEIN_Q,
            "fixed_steps": int(klein_def.get("steps") or 4),
        },
    }


def plan_batches(job, rules, can_edit, can_qwen, profile):
    """Groups job items into spec-driven primary batches plus deferred auto reference-editor items."""
    fallback_raw = job.get("fallback_model") if isinstance(job.get("fallback_model"), dict) and job["fallback_model"].get("path") else None
    auto = _auto_specs(job.get("model"), fallback_raw)
    fb_kind = str(fallback_raw.get("kind") or "") if fallback_raw else ""
    fb_supports_refs = bool((IMAGE_MODEL_SPECS.get(fb_kind) or {}).get("supportsRefs")) if fallback_raw else False
    # Prefer Qwen-Image 2.1 Turbo (Qwen3-VL, up to 6 refs, cleaner multi-subject separation) over FLUX.2 klein 4B,
    # falling back to a local ref-capable fallback_model when neither HF snapshot is installed.
    if can_qwen:
        ref_spec = auto["qwen"]
    elif can_edit:
        ref_spec = auto["klein"]
    elif fb_supports_refs:
        ref_spec = auto["zimage"]
    else:
        ref_spec = auto["klein"]
    auto_can_edit = bool(can_qwen or can_edit or fb_supports_refs)
    ref_spec_def = IMAGE_MODEL_SPECS.get(ref_spec["kind"]) or {}
    auto_max_refs = int(ref_spec_def.get("maxRefs") or 4)
    zimage_supports_loras = bool((IMAGE_MODEL_SPECS.get(str(auto["zimage"].get("kind") or "")) or {}).get("supportsLoras"))
    custom_groups = {}
    auto_groups = {}
    klein_items = []
    for raw in job.get("items", []):
        try:
            spec_raw = raw.get("image_model") if isinstance(raw.get("image_model"), dict) and raw["image_model"].get("path") else None
            spec_kind = str(spec_raw.get("kind") or "z-image-turbo") if spec_raw else ""
            spec_def = IMAGE_MODEL_SPECS.get(spec_kind) or {}
            item_can_edit = bool(spec_def.get("supportsRefs")) if spec_raw else auto_can_edit
            item_max_refs = int(spec_def.get("maxRefs") or 4) if spec_raw else auto_max_refs
            item = prepare_item(raw, rules, item_can_edit, profile, max_refs=item_max_refs)
        except Exception as error:
            emit(event="error", id=raw.get("id"), message=_fmt_err(error))
            continue
        spec = item.get("image_model") if isinstance(item.get("image_model"), dict) and item["image_model"].get("path") else None
        if spec:
            kind = str(spec.get("kind") or "z-image-turbo")
            loras = item["_loras"] if (IMAGE_MODEL_SPECS.get(kind) or {}).get("supportsLoras") else ()
            ckey = (kind, str(spec["path"]), spec.get("quantize"), spec.get("steps"), loras)
            custom_groups.setdefault(ckey, {
                "spec": spec, "loras": loras, "fallback_spec": None, "allow_pose_edit": False, "items": [],
            })["items"].append(item)
        elif item["_refs"]:
            klein_items.append(item)
        else:
            key = item["_loras"] or ordinary_painter(item["prompt"], rules, can_qwen and item.get("refs") is not False)
            is_qwen = key == QWEN_GROUP
            group_loras = () if (is_qwen or not zimage_supports_loras) else key
            auto_groups.setdefault(key if is_qwen else group_loras, {
                "spec": auto["qwen"] if is_qwen else auto["zimage"],
                "loras": group_loras,
                "fallback_spec": auto["zimage"] if is_qwen else None,
                "allow_pose_edit": True,
                "items": [],
            })["items"].append(item)
    return [*custom_groups.values(), *auto_groups.values()], klein_items, ref_spec


def _paint_group(handle, items, rules, profile, quality, to_edit):
    spec = handle.spec
    kind = str(spec.get("kind") or "z-image-turbo")
    kind_def = IMAGE_MODEL_SPECS.get(kind) or {}
    supports_refs = bool(kind_def.get("supportsRefs"))
    max_refs = int(kind_def.get("maxRefs") or 4)
    ref_tag_style = str(kind_def.get("refTagStyle") or "image")
    label = str(spec.get("name") or kind_def.get("label") or kind or "Custom")
    for item in items:
        began = time.time()
        picture = None
        try:
            edit_mode = _edit_mode_of(item)
            ref_cap = min(max_refs, 3) if edit_mode in ("tweak", "scene_tweak") else (1 if edit_mode else max_refs)
            active_refs = (item.get("_refs") or [])[:ref_cap] if supports_refs else []
            prompt = (
                klein_prompt(item["prompt"], active_refs, rules, profile, ref_tag_style=ref_tag_style, edit_mode=edit_mode or None)
                if active_refs
                else str(item.get("_paint") or item["prompt"])
            )
            image_paths = [as_input(r["ref"]) for r in active_refs] if active_refs else None
            picture = generate_with_custom(handle, spec, item, prompt, image_paths=image_paths)
            item["_engine"] = label
            keep(item, picture.image, quality)
            picture = None
            if to_edit is not None and edit_passes(item, profile):
                to_edit.append(dict(item, _began=began))
            else:
                deliver(item, began)
        except Exception as error:
            emit(event="error", id=item.get("id"), message=_fmt_err(error))


def _run_pose_edits(editor, to_edit, profile, quality):
    for item in to_edit:
        failed = None
        for n, (prompt, refs) in enumerate(edit_passes(item, profile)):
            edited = None
            try:
                edited = generate_with_custom(
                    editor, editor.spec, item, prompt,
                    image_paths=[item["_pic"], *refs], seed_offset=101 * (n + 1),
                )
                keep(item, edited.image, quality)
                edited = None
            except Exception as error:
                failed = f"not edited: {type(error).__name__}"[:120]
                break
        deliver(item, item["_began"], failed)


def _run_model_batch(
    spec, items, work_fn, *,
    loras=(), fallback_spec=None, to_edit=None,
    started=0.0, told_loaded=False, has_more=False,
    deliver_on_load_fail=False, emit_errors_before_fatal=False,
    model_cache=None,
):
    entered = False
    try:
        if model_cache is not None:
            handle, reused = model_cache.acquire(spec, loras, fallback_spec)
            entered = True
            if items and not told_loaded:
                emit(event="loaded", seconds=round(time.time() - started, 2), reused=bool(reused))
                told_loaded = True
            work_fn(handle)
        else:
            with loaded_model(spec, loras, fallback_spec) as handle:
                entered = True
                if items and not told_loaded:
                    emit(event="loaded", seconds=round(time.time() - started, 2))
                    told_loaded = True
                work_fn(handle)
    except Exception as error:
        if to_edit is not None and (entered or deliver_on_load_fail):
            _deliver_undelivered(to_edit, error)
        if entered:
            raise
        msg = _fmt_err(error)
        is_fatal = not told_loaded and not has_more
        if not is_fatal or emit_errors_before_fatal:
            for item in items:
                if not item.get("_delivered"):
                    emit(event="error", id=item.get("id"), message=msg)
        if is_fatal:
            emit(event="fatal", message=msg)
            if model_cache is None:
                sys.exit(2)
    return told_loaded


def run_job(job, model_cache=None):
    started = time.time()
    quality = _safe_int(job.get("quality"), 90, 1, 100)
    profile = compile_painter_profile(job.get("painterRules") or {})
    rules = lora_rules(job["model"], profile)
    batches, klein_items, klein_spec = plan_batches(job, rules, editor_available(), qwen21_available(), profile)

    told_loaded = False
    to_edit = []
    for idx, batch in enumerate(batches):
        has_more = (idx + 1 < len(batches)) or bool(klein_items) or bool(to_edit)
        told_loaded = _run_model_batch(
            batch["spec"],
            batch["items"],
            lambda handle, b=batch: _paint_group(
                handle, b["items"], rules, profile, quality, to_edit if b["allow_pose_edit"] else None
            ),
            loras=batch["loras"],
            fallback_spec=batch["fallback_spec"],
            to_edit=to_edit,
            started=started,
            told_loaded=told_loaded,
            has_more=has_more,
            model_cache=model_cache,
        )

    if klein_items or to_edit:
        def _run_klein(editor):
            _paint_group(editor, klein_items, rules, profile, quality, to_edit)
            _run_pose_edits(editor, to_edit, profile, quality)

        ref_fallback = (
            _auto_specs(job.get("model"), job.get("fallback_model"))["klein"]
            if (klein_spec.get("kind") == "qwen-image-2.1-turbo" and editor_available())
            else None
        )
        told_loaded = _run_model_batch(
            klein_spec,
            klein_items,
            _run_klein,
            fallback_spec=ref_fallback,
            to_edit=to_edit,
            started=started,
            told_loaded=told_loaded,
            has_more=False,
            deliver_on_load_fail=True,
            emit_errors_before_fatal=True,
            model_cache=model_cache,
        )

    emit(event="finished", seconds=round(time.time() - started, 2))


def run_daemon():
    cache = _WarmModelCache()
    emit(event="ready")
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception as error:
                emit(event="fatal", message=_fmt_err(error))
                emit(event="finished", seconds=0)
                continue
            cmd = msg.get("cmd") if isinstance(msg, dict) else None
            if cmd == "unload":
                cache.release()
                emit(event="unloaded")
                continue
            if cmd == "shutdown":
                cache.release()
                emit(event="bye")
                break
            try:
                run_job(msg, model_cache=cache)
            except Exception as error:
                emit(event="fatal", message=_fmt_err(error))
                emit(event="finished", seconds=0)
            finally:
                msg = None
                gc.collect()
    finally:
        cache.release()


def main():
    if "--daemon" in sys.argv[1:]:
        run_daemon()
    else:
        run_job(json.load(sys.stdin), model_cache=None)


if __name__ == "__main__":
    main()
