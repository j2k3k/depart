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
REF_TAG = re.compile(r"\s*\[ref:\s*([^=\[\]]{1,40}?)\s*=\s*([^\[\]\s][^\[\]]*?\.(?:jpe?g|png))\s*\]", re.I)

try:
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "image-model-specs.json"), "r", encoding="utf-8") as _sf:
        IMAGE_MODEL_SPECS = json.load(_sf)
except Exception:
    IMAGE_MODEL_SPECS = {}

KLEIN_Q = int((IMAGE_MODEL_SPECS.get("flux2-klein-4b") or {}).get("autoQuantize") or 8)


_MAX_USER_REGEX_LEN = 400
_MAX_OTHERS_REGEX_LEN = 2400
_MAX_STRIP_REGEX_LEN = 1000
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


def _compile_pose_states(raw):
    out = []
    for entry in (raw.get("poseStates") or []) if isinstance(raw.get("poseStates"), list) else []:
        if not isinstance(entry, dict):
            continue
        sid = str(entry.get("id") or "").strip()
        trigger = str(entry.get("trigger") or "").strip()
        if not sid or not trigger:
            continue
        out.append({
            "id": sid,
            "trigger": trigger,
            "strip": _safe_regex(entry.get("stripPattern"), max_len=_MAX_STRIP_REGEX_LEN) if entry.get("stripPattern") else None,
            "alt_ref_key": str(entry.get("altRefKey") or "").strip(),
            "ref_line_single": str(entry.get("refLineSingle") or "").strip(),
            "ref_line_plural": str(entry.get("refLinePlural") or "").strip(),
            "skip_all_field": entry.get("skipIfAllCharField") if isinstance(entry.get("skipIfAllCharField"), dict) else None,
            "edit_prompt": str(entry.get("editPrompt") or "").strip(),
            "edit_repeats": _safe_int(entry.get("editRepeats"), 1, 1, 4),
        })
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
        "generic_look_strip_comma": _safe_regex(r",?\s*" + gen_pat, max_len=_MAX_USER_REGEX_LEN + 8) if gen_pat else None,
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
        and ((r.get("path") and os.path.exists(r["path"])) or (r.get("ref_only") and has_ref(r)))
    ]


def named_in(prompt, rules):
    text = str(prompt).lower()
    return [r for r in rules if str(r["trigger"]).lower() in text]


def characters_in(prompt, rules):
    return [r for r in named_in(prompt, rules) if not r.get("ref_only")]


def loras_for(prompt, rules):
    return tuple(sorted((r["path"], float(r.get("scale", 1.0))) for r in characters_in(prompt, rules)))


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
            out = out.replace(", " + trig, "").replace(trig, "")
    return out


def klein_refs(item, rules, can_edit, profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    if not can_edit or item.get("refs") is False:
        return []
    prompt = str(item.get("prompt", ""))
    named = [r for r in named_in(prompt, rules) if has_ref(r)]
    chars = sorted([r for r in named if not r.get("ref_only")], key=rules.index)
    pose = _find_pose(prompt, prof)
    alt_key = pose["alt_ref_key"] if pose else ""
    if alt_key:
        chars = [
            dict(r, ref=r[alt_key], _alt_pose=pose["id"]) if r.get(alt_key) and os.path.exists(str(r[alt_key])) else r
            for r in chars
        ]
    char_names = {str(r.get("name") or "").strip().lower() for r in chars if r.get("name")}
    people = [p for p in (item.get("_people") or []) if str(p.get("name") or "").strip().lower() not in char_names]
    if not chars and not people:
        return []
    if any(r.get("addon_first") for r in characters_in(prompt, rules)):
        return []
    return (chars + people + sorted([r for r in named if r.get("ref_only")], key=rules.index))[:4]


def klein_prompt(prompt, refs, rules=(), profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    text = _strip_pose_triggers(prompt, prof)

    def pictured(r):
        if any(x.get("trigger") == r.get("trigger") for x in refs):
            return True
        word = re.escape(str(r["trigger"]).lower())
        for x in refs:
            found = re.search(r"\b" + re.escape(str(x.get("name") or "")) + r"\b", text) if x.get("person") and x.get("name") else None
            if found and re.search(r"\b" + word + r"s?\b", text[found.end():found.end() + 80].split(".")[0].lower()):
                return True
        return False

    for r in rules:
        if r.get("plain") and not pictured(r):
            word = re.escape(str(r["trigger"]))
            text = re.sub(r"\b" + word + r"s\b", str(r.get("plain_plural") or r["plain"] + "s"), text, flags=re.I)
            text = re.sub(r"\b" + word + r"\b", str(r["plain"]), text, flags=re.I)
    for r in refs:
        if not r.get("ref_only") and not r.get("person"):
            text = re.sub(r"\b" + re.escape(str(r["trigger"])) + r"\b,?\s*", "", text, flags=re.I)
    text = re.sub(r"\s{2,}", " ", text).replace(" ,", ",").strip(" ,.")

    noun = prof["subject_noun"]
    same_default = prof["same_features"]
    noun_token = re.escape(noun.split("-")[-1])
    for r in refs:
        name, what = str(r.get("name") or ""), str(r.get("is") or "")
        first = re.search(r"\b" + re.escape(name) + r"\b", text) if name and what else None
        if first and not re.search(r"\b" + noun_token + r"\b", text[first.end():first.end() + 80].split(".")[0], re.I):
            rest = text[first.end():]
            text = text[:first.end()] + (f", {what}" if rest.startswith(",") else f", {what},") + rest

    lines = [text + "."]
    chars = [r for r in refs if not r.get("ref_only") and not r.get("person")]
    lowered = text.lower()
    for n, r in enumerate(refs, 1):
        if r.get("person"):
            lines.append(f"{r['name']} looks exactly like the one in image {n}: {DEFAULT_SAME_FEATURES}.")
        elif r.get("name") and re.search(r"\b" + re.escape(str(r["name"]).lower()) + r"\b", lowered):
            lines.append(f"{r['name']} looks exactly like the {noun} in image {n}: {r.get('same') or r.get('looks') or same_default}.")
        elif r.get("ref_only"):
            tpl = str(r.get("line") or "{Who} look exactly like the creature in image {n}.")
            lines.append(tpl.replace("{n}", str(n)).replace("{Who}", str(r.get("who") or "It").capitalize()))
        else:
            who = str(r.get("who") or f"the {noun}") if len(chars) > 1 else f"the {noun}"
            lines.append(f"{who[0].upper() + who[1:]} looks exactly like the {noun} in image {n}: {r.get('same') or r.get('looks') or same_default}.")
    active_pose = _find_pose(prompt, prof)
    if active_pose:
        extra_line = active_pose["ref_line_plural"] if (len(chars) > 1 and active_pose["ref_line_plural"]) else active_pose["ref_line_single"]
        if extra_line:
            lines.append(extra_line)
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
        for r in named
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
    if item.get("refs") is False or not pose_id:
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


def prepare_item(raw, rules, can_edit, profile=None):
    prof = profile if profile is not None else _DEFAULT_PROFILE
    prompt = without_tags(raw.get("prompt", ""))
    # Direct See can name a character without including its learned trigger.
    gen_strip = prof["generic_look_strip"]
    subject = gen_strip.sub("", prompt) if gen_strip else prompt
    for rule in rules:
        if rule.get("addon_first") and rule.get("name") and rule.get("trigger") and not rule.get("ref_only"):
            if re.search(r"\b" + re.escape(rule["name"]) + r"\b", subject, re.I) and not named_in(prompt, [rule]):
                prompt = rule["trigger"] + ", " + prompt
    protected = any(r.get("addon_first") for r in characters_in(prompt, rules))
    no_refs = (raw.get("refs") is False) or protected
    allow_edit = can_edit and not no_refs
    matched_chars = characters_in(prompt, rules)
    char_names = {str(r.get("name") or "").strip().lower() for r in matched_chars if r.get("name")}
    raw_ref_names = [n.strip().lower() for n, _ in REF_TAG.findall(str(raw.get("prompt", ""))) if n.strip()]
    other_people = any(n not in char_names for n in raw_ref_names)
    item = dict(raw, prompt=prompt, refs=not no_refs, _people=[] if no_refs else tagged_people(raw), _other_people=other_people)
    spec_kind = str((item.get("image_model") or {}).get("kind") or "")
    if protected and not (IMAGE_MODEL_SPECS.get(spec_kind) or {}).get("supportsLoras"):
        item.pop("image_model", None)
    named = characters_in(item["prompt"], rules)
    pose_id, plain = detect_pose_state(item["prompt"], named, prof) if allow_edit else (None, item["prompt"])
    refs = klein_refs(item, rules, allow_edit, prof)
    loras = () if refs else plan_loras(item, rules, prof)
    active_paths = {p for p, _ in loras}
    paint_prompt = plain if pose_id else item["prompt"]
    # Place each active LoRA trigger inline right before its character's name so Z-Image binds it locally.
    for r in named:
        if r.get("path") in active_paths and r.get("trigger") and r.get("name"):
            trig = str(r["trigger"])
            cname = str(r["name"])
            if re.search(r"\b" + re.escape(cname) + r"\b", paint_prompt, re.I):
                paint_prompt = re.sub(r",?\s*\b" + re.escape(trig) + r"\b", "", paint_prompt, flags=re.I)
                paint_prompt = re.sub(r"\b(" + re.escape(cname) + r")\b", trig + r", \1", paint_prompt, count=1, flags=re.I)
    if len(named) > 1 and prof["generic_look_strip_comma"]:
        # Remove the generic lookalike Picture Card note so it doesn't clone one character onto another.
        paint_prompt = prof["generic_look_strip_comma"].sub("", paint_prompt)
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


def _auto_specs(model_path):
    qwen_def = IMAGE_MODEL_SPECS.get("qwen-image-2.1-turbo") or {}
    klein_def = IMAGE_MODEL_SPECS.get("flux2-klein-4b") or {}
    return {
        "zimage": {"kind": "z-image-turbo", "path": model_path, "name": "Z-Image Turbo", "quantize": None},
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
    """Groups job items into spec-driven primary batches plus deferred auto-Klein items."""
    auto = _auto_specs(job.get("model"))
    custom_groups = {}
    auto_groups = {}
    klein_items = []
    for raw in job.get("items", []):
        try:
            spec_raw = raw.get("image_model") if isinstance(raw.get("image_model"), dict) and raw["image_model"].get("path") else None
            spec_kind = str(spec_raw.get("kind") or "z-image-turbo") if spec_raw else ""
            item_can_edit = can_edit or bool(spec_raw and (IMAGE_MODEL_SPECS.get(spec_kind) or {}).get("supportsRefs"))
            item = prepare_item(raw, rules, item_can_edit, profile)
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
            auto_groups.setdefault(key, {
                "spec": auto["qwen"] if is_qwen else auto["zimage"],
                "loras": () if is_qwen else key,
                "fallback_spec": auto["zimage"] if is_qwen else None,
                "allow_pose_edit": True,
                "items": [],
            })["items"].append(item)
    return [*custom_groups.values(), *auto_groups.values()], klein_items, auto["klein"]


def _paint_group(handle, items, rules, profile, quality, to_edit):
    spec = handle.spec
    kind = str(spec.get("kind") or "z-image-turbo")
    kind_def = IMAGE_MODEL_SPECS.get(kind) or {}
    supports_refs = bool(kind_def.get("supportsRefs"))
    label = str(spec.get("name") or kind_def.get("label") or kind or "Custom")
    for item in items:
        began = time.time()
        picture = None
        try:
            prompt = (
                klein_prompt(item["prompt"], item["_refs"], rules, profile)
                if (supports_refs and item.get("_refs"))
                else str(item.get("_paint") or item["prompt"])
            )
            picture = generate_with_custom(handle, spec, item, prompt)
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
):
    entered = False
    try:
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
            sys.exit(2)
    return told_loaded


def main():
    job = json.load(sys.stdin)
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
        )

    if klein_items or to_edit:
        def _run_klein(editor):
            _paint_group(editor, klein_items, rules, profile, quality, to_edit)
            _run_pose_edits(editor, to_edit, profile, quality)

        told_loaded = _run_model_batch(
            klein_spec,
            klein_items,
            _run_klein,
            to_edit=to_edit,
            started=started,
            told_loaded=told_loaded,
            has_more=False,
            deliver_on_load_fail=True,
            emit_errors_before_fatal=True,
        )

    emit(event="finished", seconds=round(time.time() - started, 2))


if __name__ == "__main__":
    main()
