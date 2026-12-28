"""Offline, single-model speech worker. The only input and output are private pipes."""
import os
import sys
import io
import json
import base64
import gc
import inspect
import queue
import struct
import threading
from contextlib import contextmanager
from pathlib import Path

# Keep native progress messages off the protocol, including MLX logs.
pipe = os.fdopen(os.dup(1), "w", buffering=1)
os.dup2(2, 1)
root = Path.cwd()
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1",
                  HF_HOME=str(root / "hf"), TOKENIZERS_PARALLELISM="false",
                  MPLCONFIGDIR=str(root / "mpl"), NUMBA_CACHE_DIR=str(root / "numba"))
import mlx.core as mx
import soundfile as sf
import numpy as np
from mlx_audio.tts.utils import load_model

# Import the speech backend and tokenizer with the runtime. Otherwise
# load_model imports both lazily after the turn has already finished.
# No weights, reference audio or MLX generation until a job arrives.
from mlx_audio.tts.models import qwen3_tts as _qwen3_tts
from transformers import AutoTokenizer as _AutoTokenizer

model = kind = silent_codes = None

ALLOWED_LANGUAGES = frozenset({
    "english", "chinese", "japanese", "korean", "french",
    "german", "spanish", "portuguese", "italian", "russian",
})
MAX_WAV_BYTES = 1024 * 1024
DRAMATIC_DELIVERIES = frozenset({"yell", "beg", "cry", "scream", "pain", "gasp", "whine", "sob"})
EVERYDAY_DELIVERIES = frozenset({"flirty", "playful", "tender", "warm", "angry", "scowl", "shy", "excited", "amused", "tearful"})
SOFTEN_EXCLUDE = frozenset({"sob", "cry", "gasp", "whisper"})


class CancelledError(Exception):
    """Raised cooperatively between MLX synthesis frames when a job is cancelled."""


class _SpeakerDrift(Exception):
    """Raised before any streamed PCM is sent when the opening chunk drifts off voice."""


def _to_vec(arr):
    # Cast MLX bfloat16 tensors to float32 before NumPy conversion (PEP 3118 lacks bfloat16).
    if hasattr(arr, "astype") and hasattr(mx, "float32"):
        try:
            arr = arr.astype(mx.float32)
        except Exception:
            pass
    return np.asarray(arr, dtype=np.float32).reshape(-1)


def _cosine_sim(a, b):
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if not np.isfinite(denom) or denom <= 1e-12:
        return 1.0
    sim = float(np.dot(a, b) / denom)
    return sim if np.isfinite(sim) else 1.0


def _clean_language(raw):
    lang = str(raw or "english").strip().lower()
    return lang if lang in ALLOWED_LANGUAGES else "english"


def _clamp_float(val, lo, hi, default):
    try:
        v = float(val)
    except (TypeError, ValueError):
        return default
    if not np.isfinite(v):
        return default
    return max(lo, min(hi, v))


def _clamp_int(val, lo, hi, default):
    try:
        v = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))


def _icl_prompt(transcript, text, mode="quote"):
    """Preserve continuous BPE spacing and speaker continuity across the ICL boundary."""
    ref_text = transcript.rstrip()
    target = text.lstrip()
    if not ref_text:
        return transcript, text
    if mode == "quote":
        inner_ref = ref_text.strip('"\u201c\u201d').replace('"', "'")
        inner_target = target.strip('"\u201c\u201d').replace('"', "'")
        return f'"{inner_ref}', f' {inner_target}"'
    if mode == "continue" and not (ref_text.endswith("..") or ref_text.endswith("\u2026")):
        if ref_text[-1] in ".!?":
            ref_text = ref_text[:-1] + ","
    return ref_text, " " + target


def _similarity_tier(delivery, x_vector_only=False):
    if delivery == "whisper":
        return "whisper"
    if delivery in DRAMATIC_DELIVERIES:
        return "dramatic"
    if delivery in EVERYDAY_DELIVERIES or x_vector_only:
        return "everyday"
    if delivery:
        return "everyday"
    return "calm"


def _min_speaker_similarity(samples, tier="calm", streaming=False):
    if tier == "whisper":
        if samples < 21600:
            return None
        return 0.82 if streaming else 0.84
    if tier == "dramatic":
        if samples < 21600:
            return None
        if streaming:
            return 0.915
        return 0.915 if samples < 43200 else 0.925
    if tier == "everyday":
        if samples < 21600:
            return None
        return 0.935 if streaming else 0.945
    if streaming:
        if samples < 24000:
            return None
        return 0.973
    dur = samples / 24000.0
    if dur < 0.50:
        return None
    knots = ((0.50, 0.942), (0.90, 0.955), (1.40, 0.968), (2.20, 0.981))
    if dur >= knots[-1][0]:
        return knots[-1][1]
    for (d0, v0), (d1, v1) in zip(knots, knots[1:]):
        if dur <= d1:
            return v0 + (v1 - v0) * ((dur - d0) / (d1 - d0))
    return knots[-1][1]


def _speaker_similarity(audio, ref_vec, extract=None):
    if ref_vec is None or getattr(model, "speaker_encoder", None) is None:
        return 1.0
    fn = extract if callable(extract) else getattr(model, "extract_speaker_embedding", None)
    if not callable(fn):
        return 1.0
    cand = fn(mx.array(np.asarray(audio, dtype=np.float32)))
    return _cosine_sim(_to_vec(cand), ref_vec)


_state_lock = threading.Lock()
_cancel_event = threading.Event()
_active_job_id = None
_last_started_id = 0
_cancelled_ids = set()
_job_queue = queue.Queue()


def _check_cancelled():
    if _cancel_event.is_set():
        raise CancelledError()


@contextmanager
def _patch_attr(obj, name, value):
    # mlx.nn.Module subclasses dict and stores submodules as dict entries rather than in __dict__.
    inst_dict = getattr(obj, "__dict__", None)
    in_dict = isinstance(obj, dict) and dict.__contains__(obj, name)
    in_inst = inst_dict is not None and name in inst_dict
    if in_dict:
        had_own, prev = True, dict.__getitem__(obj, name)
    elif in_inst:
        had_own, prev = True, inst_dict[name]
    elif inst_dict is None and hasattr(obj, name):
        had_own, prev = True, getattr(obj, name)
    else:
        had_own, prev = False, None
    setattr(obj, name, value)
    try:
        yield
    finally:
        if had_own:
            setattr(obj, name, prev)
        else:
            try:
                delattr(obj, name)
            except AttributeError:
                pass


def _handle_control(msg):
    cid = msg.get("job_id")
    with _state_lock:
        if cid is None:
            _cancel_event.set()
        elif isinstance(cid, int):
            if cid == _active_job_id:
                _cancel_event.set()
            elif cid > _last_started_id:
                _cancelled_ids.add(cid)


def _stdin_reader():
    while True:
        raw = sys.stdin.buffer.readline()
        if not raw:
            _job_queue.put(None)
            return
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            _job_queue.put({"_bad_json": True})
            continue
        if isinstance(msg, dict) and msg.get("cmd") == "cancel":
            _handle_control(msg)
        else:
            _job_queue.put(msg)


def prepare(wanted):
    global model, kind, silent_codes
    if kind != wanted:
        model = kind = silent_codes = None
        gc.collect()
        mx.clear_cache()
        directory = (root / wanted).resolve(strict=True)
        model = load_model(str(directory))
        kind = wanted


def silence():
    """The same codec frames serve both idle warm-up and the natural release."""
    global silent_codes
    tokenizer = model.speech_tokenizer
    if silent_codes is None:
        codes = tokenizer.encode(mx.zeros((1, 1, 24000)))
        silent_codes = mx.transpose(codes[:, :, -3:], (0, 2, 1))
        mx.eval(silent_codes)
    return silent_codes


def spoken_audio(**options):
    """Flush the causal decoder without changing the sampled words or the reference cut."""
    tokenizer = model.speech_tokenizer
    silence()
    decode = tokenizer.decode
    release = None

    def decode_to_rest(codes):
        nonlocal release
        _check_cancelled()
        wav, lengths = decode(mx.concatenate([codes, silent_codes], axis=1))
        extra = silent_codes.shape[1] * tokenizer.decode_upsample_rate
        release = np.array(wav[0, -extra:])
        return wav[:, :-extra], lengths - extra

    with _patch_attr(tokenizer, "decode", decode_to_rest):
        data = []
        for frame in model.generate(**options):
            _check_cancelled()
            data.append(frame)
    return data, release


def finish_line(audio, release, rate):
    if release is None:
        return np.pad(audio, (0, rate // 4))
    tail = release.copy()
    fade = min(len(tail), rate // 50)
    if fade:
        tail[-fade:] *= np.linspace(1, 0, fade)
    return np.concatenate((audio, tail, np.zeros(rate // 20, dtype=audio.dtype)))


def soften_cutoff(x, rate):
    x = x[-rate // 2:]
    edge = np.flatnonzero(np.abs(x) > .004)
    if not len(edge):
        return
    end = edge[-1] + 1
    size = rate // 50
    if end < size or len(x) - end < 5 * size:
        return
    clip = x[end-size:end]
    if np.mean(clip[-size//2:]**2) < .00012:
        return
    window = np.hanning(size)
    power = np.abs(np.fft.rfft(clip * window)) ** 2
    if power[40:].sum() < .7 * power.sum() or power.max() > .1 * power.sum():
        return
    if end >= 3 * size:
        previous = np.abs(np.fft.rfft(x[end-3*size:end-size] * np.hanning(2*size))) ** 2
        if previous[80:].sum() > .65 * previous.sum():
            return
    extra = np.zeros(5 * size)
    for i in range(9):
        start = i * (size // 2)
        extra[start:start+size] += np.roll(clip, (i*i*137) % size) * window
    extra *= np.linspace(1, 0, len(extra)) ** 1.25
    x[end:end+len(extra)] += extra


def _zero_arr(arr):
    if arr is not None and hasattr(arr, "fill"):
        flags = getattr(arr, "flags", None)
        if flags is None or getattr(flags, "writeable", False):
            try:
                arr.fill(0)
            except Exception:
                pass


class Opening:
    """Keep the last half second for the release and consonant repair."""
    def __init__(self, check=None, target_peak=0.87, min_check=18000):
        self.ready = []
        self.held = np.empty(0, dtype=np.float32)
        self.peak = 0.
        self.gain = None
        self.check = check
        self.target_peak = float(target_peak)
        self.min_check = max(18000, int(min_check))
        self._checked = False

    def push(self, frame):
        raw = np.array(frame.audio).reshape(-1)
        if frame.sample_rate != 24000 or not len(raw) or not np.isfinite(raw).all():
            raise ValueError()
        self.peak = max(self.peak, float(np.max(np.abs(raw))))
        joined = np.concatenate((self.held, raw))
        threshold = self.min_check if (self.check is not None and not self._checked) else 18000
        if len(joined) < threshold or self.peak < .015:
            self.held = joined
            return
        if self.check is not None and not self._checked:
            self._checked = True
            self.check(joined)
        self.held = joined[-12000:].copy()
        block = self.scale(joined[:-12000], self.peak)
        self.ready.append(block)
        pcm = io.BytesIO()
        try:
            sf.write(pcm, block, 24000, format="RAW", subtype="PCM_16", endian="LITTLE")
            print("pcm " + base64.b64encode(pcm.getvalue()).decode("ascii"), file=pipe)
        finally:
            pcm.close()

    def scale(self, audio, peak):
        gain = self.target_peak / peak
        block = audio * gain
        if self.gain is not None and self.gain != gain:
            n = min(1200, len(audio))
            block[:n] = np.clip(audio[:n] * np.linspace(self.gain, gain, n), -.99, .99)
        self.gain = gain
        return block

    def finish(self, audio, peak):
        sent = sum(map(len, self.ready))
        return np.concatenate([*self.ready, self.scale(audio[sent:], peak)])

    def clear(self):
        _zero_arr(self.held)
        self.held = np.empty(0, dtype=np.float32)
        for blk in self.ready:
            _zero_arr(blk)
        self.ready.clear()


def stream_audio(opening, **options):
    from functools import partial
    decoder = model.speech_tokenizer.decoder
    reset = decoder.reset_streaming_state
    release = None
    seen = False
    aborted = False
    def flush():
        nonlocal release
        if seen and release is None and not aborted and not _cancel_event.is_set():
            release = np.array(decoder.streaming_step(mx.transpose(silence(), (0,2,1)))[0,0])
        reset()
    class Proxy:
        def __getattr__(self, name):
            return getattr(decoder, name)
        reset_streaming_state = staticmethod(flush)
    try:
        with _patch_attr(model.speech_tokenizer, "decoder", Proxy()), \
             _patch_attr(model, "_generate_icl", partial(model._generate_icl, streaming_context_size=4096)):
            data = []
            for frame in model.generate(stream=True, streaming_interval=1.6, **options):
                _check_cancelled()
                seen = True
                opening.push(frame)
                data.append(frame)
            return data, release
    except _SpeakerDrift:
        aborted = True
        raise
    finally:
        reset()


def recording(encoded):
    """Pure-Python canonical 44-byte 24 kHz mono PCM16 WAV parser (bypasses libsndfile on untrusted input)."""
    if not isinstance(encoded, str) or len(encoded) > 1400000:
        raise ValueError()
    raw = base64.b64decode(encoded, validate=True)
    n = len(raw)
    if n < 4844 or n > MAX_WAV_BYTES:
        raise ValueError()
    (
        riff, riff_size, wave, fmt, fmt_size, audio_fmt,
        channels, sr, byte_rate, block_align, bits, data_id, data_size,
    ) = struct.unpack("<4sI4s4sIHHIIHH4sI", raw[:44])
    if (
        riff != b"RIFF"
        or riff_size != n - 8
        or wave != b"WAVE"
        or fmt != b"fmt "
        or fmt_size != 16
        or audio_fmt != 1
        or channels != 1
        or sr != 24000
        or byte_rate != 48000
        or block_align != 2
        or bits != 16
        or data_id != b"data"
        or data_size != n - 44
        or data_size % 2 != 0
    ):
        raise ValueError()
    samples = np.frombuffer(raw, dtype="<i2", offset=44).astype(np.float32) / 32768.0
    if not (2400 <= len(samples) <= (MAX_WAV_BYTES - 44) // 2) or not np.isfinite(samples).all():
        _zero_arr(samples)
        raise ValueError()
    return samples


def shift_vtl(x, rate, factor):
    """One-time vocal-tract length shift on a character seed WAV only."""
    if not (0.80 <= factor <= 1.25):
        raise ValueError()
    if abs(factor - 1.0) < 0.005 or len(x) < 2400:
        return x.astype(np.float32)
    from scipy.signal import resample_poly
    x = np.pad(np.asarray(x, dtype=np.float32), (0, 2048))
    win = 1024
    hop_out = 256
    hop_in = max(64, int(round(hop_out / factor)))
    hann = np.hanning(win).astype(np.float32)
    n_frames = max(1, (len(x) - win) // hop_in)
    y = np.zeros(n_frames * hop_out + win, dtype=np.float32)
    norm = np.zeros_like(y)
    pos = 0
    for i in range(n_frames):
        if i > 0:
            s0 = max(0, pos - 64)
            s1 = min(len(x) - win, pos + 64)
            if s1 > s0:
                ref = y[i * hop_out : i * hop_out + hop_out]
                best_p, best_c = pos, -1e9
                for c in range(s0, s1, 4):
                    v = float(np.dot(ref, x[c : c + hop_out]))
                    if v > best_c:
                        best_c, best_p = v, c
                pos = best_p
        fr = x[pos : pos + win]
        if len(fr) < win:
            break
        y[i * hop_out : i * hop_out + win] += fr * hann
        norm[i * hop_out : i * hop_out + win] += hann
        pos += hop_in
    y /= np.maximum(norm, 1e-4)
    z = resample_poly(y, 100, int(round(100 * factor))).astype(np.float32)
    nz = np.flatnonzero(np.abs(z) > 0.003)
    if len(nz):
        z = z[: min(len(z), int(nz[-1]) + 3000)]
    return z


def _revoice_in_base(anchor, fresh, text, ref_text, seed, blend, vtl, lang, prosody_source, max_tokens, temp):
    """Run Base-model speaker embedding blend + prosody transfer (either anchor or fresh prosody)."""
    sr = 24000
    anchor_vtl = None
    fresh_vtl = None
    try:
        anchor_vtl = shift_vtl(anchor, sr, vtl) if abs(vtl - 1.0) >= 0.06 else anchor
        fresh_vtl = shift_vtl(fresh, sr, vtl) if abs(vtl - 1.0) >= 0.005 else fresh
        _check_cancelled()
        prepare("base")
        _check_cancelled()
        if getattr(model, "speaker_encoder", None) is None or not callable(getattr(model, "extract_speaker_embedding", None)):
            raise ValueError()
        mx.random.seed(seed)
        ea = model.extract_speaker_embedding(mx.array(anchor_vtl))
        ef = model.extract_speaker_embedding(mx.array(fresh_vtl))
        mix = blend * ea + (1.0 - blend) * ef
        mix = mix * (mx.linalg.norm(ea) / mx.maximum(mx.linalg.norm(mix), 1e-6))
        mx.eval(mix)
        ref_audio = fresh_vtl if prosody_source == "fresh" else anchor_vtl
        clean_ref_text = str(ref_text or "").strip()
        x_vector_only = prosody_source == "anchor" and not clean_ref_text
        options = dict(
            text=text, ref_audio=mx.array(ref_audio),
            ref_text=None if x_vector_only else clean_ref_text,
            lang_code=lang, temperature=temp, top_p=0.96, max_tokens=max_tokens)
        if x_vector_only and _supports_x_vector_kwarg():
            options["x_vector_only_mode"] = True
        with _patch_attr(model, "extract_speaker_embedding", lambda *_, **__: mix):
            try:
                bdata, release = spoken_audio(**options)
            except TypeError:
                if "x_vector_only_mode" not in options:
                    raise
                options.pop("x_vector_only_mode", None)
                bdata, release = spoken_audio(**options)
        if not bdata:
            raise ValueError()
        audio = np.concatenate([np.array(r.audio).flatten() for r in bdata]).astype(np.float32)
        return audio, bdata[-1].sample_rate, release
    finally:
        if anchor_vtl is not None and anchor_vtl is not anchor:
            _zero_arr(anchor_vtl)
        if fresh_vtl is not None and fresh_vtl is not fresh:
            _zero_arr(fresh_vtl)


def design_seeded_voice(job, text, design_only=False):
    """Synthesize a character seed reference via VoiceDesign + optional VTL & anchor blend."""
    vtl = _clamp_float(job.get("vtl_shift", 1.0), 0.80, 1.25, 1.0)
    lang = _clean_language(job.get("language"))
    temp = _clamp_float(job.get("temperature", 0.82), 0.10, 1.50, 0.82)
    top_p = _clamp_float(job.get("top_p", 0.96), 0.10, 1.00, 0.96)
    max_tokens = _clamp_int(job.get("max_tokens", 235), 60, 520, 235)
    instruct = str(job.get("instruct") or "")[:1200]
    if not instruct:
        raise ValueError()
    data = []
    for frame in model.generate_voice_design(text=text, instruct=instruct,
                                             language=lang, temperature=temp,
                                             top_p=top_p, max_tokens=max_tokens):
        _check_cancelled()
        data.append(frame)
    if not data:
        raise ValueError()
    fresh = np.concatenate([np.array(r.audio).flatten() for r in data]).astype(np.float32)
    sr = data[-1].sample_rate
    if sr != 24000 or not np.isfinite(fresh).all() or len(fresh) < 2400:
        _zero_arr(fresh)
        raise ValueError()
    if design_only:
        return fresh, sr, None
    anchor_b64 = job.get("design_anchor")
    if not anchor_b64:
        if abs(vtl - 1.0) >= 0.005:
            try:
                return shift_vtl(fresh, sr, vtl), sr, None
            finally:
                _zero_arr(fresh)
        return fresh, sr, None
    _check_cancelled()
    anchor = None
    try:
        anchor = recording(anchor_b64)
        prosody_source = "fresh" if job.get("prosody_source") == "fresh" else "anchor"
        anchor_text = str(job.get("design_anchor_text") or "")[:400]
        ref_text = text if prosody_source == "fresh" else anchor_text
        default_blend = 0.85 if prosody_source == "fresh" else 0.55
        blend = _clamp_float(job.get("anchor_blend", default_blend), 0.0, 1.0, default_blend)
        seed = _clamp_int(job.get("seed"), 0, 0xFFFFFFFF, 0)
        return _revoice_in_base(
            anchor, fresh, text, ref_text, seed,
            blend, vtl, lang, prosody_source, max_tokens, 0.75,
        )
    finally:
        _zero_arr(anchor)
        _zero_arr(fresh)


def _run_perform_call(opening, options):
    try:
        return stream_audio(opening, **options) if opening else spoken_audio(**options)
    except TypeError:
        if "x_vector_only_mode" not in options:
            raise
        opts = dict(options)
        opts.pop("x_vector_only_mode", None)
        return stream_audio(opening, **opts) if opening else spoken_audio(**opts)


def perform(opening, identity, options, ref_embed=None):
    if ref_embed is not None:
        with _patch_attr(model, "extract_speaker_embedding", lambda *_, **__: ref_embed):
            return _run_perform_call(opening, options)
    if identity:
        rec = recording(identity)
        try:
            actor = mx.array(rec)
        finally:
            _zero_arr(rec)
        extract = model.extract_speaker_embedding
        with _patch_attr(model, "extract_speaker_embedding", lambda *_, **__: extract(actor)):
            return _run_perform_call(opening, options)
    return _run_perform_call(opening, options)


def _extract_audio_result(data):
    if not data:
        raise ValueError()
    audio = np.concatenate([np.array(r.audio).flatten() for r in data])
    sr = data[-1].sample_rate
    peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
    if sr != 24000 or not np.isfinite(peak) or peak < .001 or len(audio) < 2400:
        raise ValueError()
    return audio, sr


def _supports_x_vector_kwarg():
    try:
        sig = inspect.signature(model.generate)
        return "x_vector_only_mode" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )
    except Exception:
        return False


def render(job):
    _check_cancelled()
    opening = None
    audio = None
    release = None
    ref = None
    full_ref = None
    fresh = None
    anchor = None
    mode = str(job.get("mode") or "").strip().lower()
    voice = job.get("audio")
    text = str(job.get("text") or "")[:600]
    if not text:
        raise ValueError()
    base_seed = _clamp_int(job.get("seed"), 0, 0xFFFFFFFF, 0)
    lang = _clean_language(job.get("language"))
    perf_in = job.get("performance") if isinstance(job.get("performance"), dict) else {}
    raw_peak = job.get("target_peak")
    if raw_peak is None:
        raw_peak = perf_in.get("target_peak", 0.87)
    target_peak = _clamp_float(raw_peak, 0.40, 0.92, 0.87)

    try:
        if mode == "revoice":
            fresh = recording(job.get("design_audio"))
            anchor = recording(job.get("identity") or job.get("design_anchor"))
            prosody_source = "fresh" if job.get("prosody_source") == "fresh" else "anchor"
            raw_anchor_text = str(job.get("ref_text") or job.get("design_anchor_text") or "")[:400]
            ref_text = text if prosody_source == "fresh" else raw_anchor_text
            default_blend = 0.85 if prosody_source == "fresh" else 0.55
            blend = _clamp_float(job.get("anchor_blend", default_blend), 0.0, 1.0, default_blend)
            vtl = _clamp_float(job.get("vtl_shift", 1.0), 0.80, 1.25, 1.0)
            default_mt = 160 if prosody_source == "fresh" else 235
            max_tokens = _clamp_int(job.get("max_tokens", default_mt), 60, 520, default_mt)
            temp = _clamp_float(job.get("temperature", 0.75), 0.10, 1.50, 0.75)
            audio, sr, release = _revoice_in_base(
                anchor, fresh, text, ref_text, base_seed, blend, vtl, lang, prosody_source, max_tokens, temp,
            )
        elif mode == "design_only":
            prepare("model")
            _check_cancelled()
            mx.random.seed(base_seed)
            audio, sr, release = design_seeded_voice(job, text, design_only=True)
        elif voice:
            prepare("base")
            _check_cancelled()
            mx.random.seed(base_seed)
            full_ref = recording(voice)
            ref = full_ref
            performance = perf_in
            transcript = str(job.get("transcript") or "")[:400]
            x_vector_only = not bool(transcript.strip())
            short = performance.get("short")
            if not x_vector_only and isinstance(short, dict) and len(text.split()) <= 2:
                end = short.get("endSample")
                short_tr = short.get("transcript")
                if (not isinstance(end, int) or isinstance(end, bool) or not isinstance(short_tr, str)
                        or not 6000 <= end <= len(ref) or not transcript.startswith(short_tr)):
                    raise ValueError()
                ref = ref[:end]
                transcript = short_tr
            delivery = str(performance.get("delivery") or "").strip().lower()
            tier = _similarity_tier(delivery, x_vector_only=x_vector_only)
            dramatic = tier in ("dramatic", "whisper")
            identity = job.get("identity")
            ref_embed = ref_vec = raw_extract = None
            if getattr(model, "speaker_encoder", None) is not None and callable(getattr(model, "extract_speaker_embedding", None)):
                raw_extract = model.extract_speaker_embedding
                actor_samples = recording(identity) if identity else ref
                try:
                    ref_embed = raw_extract(mx.array(actor_samples))
                    ref_vec = _to_vec(ref_embed)
                finally:
                    if actor_samples is not ref:
                        _zero_arr(actor_samples)
                    del actor_samples
            base_temp = _clamp_float(performance.get("temperature", .80), 0.10, 1.50, 0.80)
            base_top_p = _clamp_float(performance.get("top_p", .95), 0.10, 1.00, 0.95)
            max_tokens = min(520, 110 + len(text) * 2)
            ref_arr = mx.array(ref)
            use_xv_kwarg = x_vector_only and _supports_x_vector_kwarg()

            def make_options(prompt_mode, temp):
                if x_vector_only:
                    opts = dict(
                        text=text, ref_audio=ref_arr, ref_text=None,
                        lang_code=lang, temperature=temp,
                        top_p=base_top_p, max_tokens=max_tokens,
                    )
                    if use_xv_kwarg:
                        opts["x_vector_only_mode"] = True
                    return opts
                r_txt, t_txt = _icl_prompt(transcript, text, prompt_mode)
                return dict(
                    text=t_txt, ref_audio=ref_arr, ref_text=r_txt,
                    lang_code=lang, temperature=temp,
                    top_p=base_top_p, max_tokens=max_tokens)

            def check_opening(chunk):
                floor = _min_speaker_similarity(len(chunk), tier=tier, streaming=True)
                if floor is not None and _speaker_similarity(chunk, ref_vec, raw_extract) < floor:
                    raise _SpeakerDrift()

            # Disable progressive streaming for x-vector-only uploads (stream_audio patches _generate_icl).
            if job.get("progressive") and not x_vector_only and hasattr(model, "_generate_icl"):
                min_check = (24000 if tier == "calm" else 21600) if ref_vec is not None else 18000
                opening = Opening(check=check_opening if ref_vec is not None else None, target_peak=target_peak, min_check=min_check)
            options = make_options("space" if dramatic else "quote", base_temp)
            sr = None
            drifted = False
            try:
                data, release = perform(opening, identity, options, ref_embed=ref_embed)
                _check_cancelled()
                audio, sr = _extract_audio_result(data)
            except _SpeakerDrift:
                if opening is not None:
                    opening.clear()
                opening = None
                drifted = True

            if ref_vec is not None and not (opening and opening.ready):
                best = None
                if not drifted:
                    sim = _speaker_similarity(audio, ref_vec, raw_extract)
                    floor = _min_speaker_similarity(len(audio), tier=tier)
                    if floor is not None and sim < floor:
                        drifted = True
                        best = (sim, audio, sr, release)
                if drifted:
                    if opening is not None:
                        opening.clear()
                    opening = None
                    for attempt in (1, 2):
                        _check_cancelled()
                        mx.random.seed((base_seed + attempt) & 0xFFFFFFFF)
                        if dramatic:
                            retry_mode = "space"
                            retry_temp = min(base_temp, 0.72)
                        else:
                            retry_mode = "continue" if attempt == 1 else "quote"
                            retry_temp = min(base_temp, 0.58 if attempt == 1 else 0.52)
                        try:
                            cdata, crelease = perform(None, identity, make_options(retry_mode, retry_temp), ref_embed=ref_embed)
                            _check_cancelled()
                            caudio, csr = _extract_audio_result(cdata)
                        except CancelledError:
                            raise
                        except Exception:
                            continue
                        csim = _speaker_similarity(caudio, ref_vec, raw_extract)
                        if best is None or csim > best[0]:
                            if best is not None:
                                _zero_arr(best[1])
                                _zero_arr(best[3])
                            best = (csim, caudio, csr, crelease)
                        else:
                            _zero_arr(caudio)
                            _zero_arr(crelease)
                        cfloor = _min_speaker_similarity(len(caudio), tier=tier)
                        if cfloor is None or csim >= cfloor:
                            break
                    if best is None:
                        raise ValueError()
                    _, audio, sr, release = best
        else:
            prepare("model")
            _check_cancelled()
            mx.random.seed(base_seed)
            audio, sr, release = design_seeded_voice(job, text, design_only=False)

        _check_cancelled()
        if audio is None or not len(audio):
            raise ValueError()
        peak = np.max(np.abs(audio))
        if sr != 24000 or not np.isfinite(peak) or peak < .001 or len(audio) < 2400:
            raise ValueError()
        if voice or release is not None:
            finished = finish_line(audio, release, sr)
            _zero_arr(audio)
            audio = finished
            peak = np.max(np.abs(audio))
            if not np.isfinite(peak):
                raise ValueError()
        scaled = opening.finish(audio, peak) if opening else audio * (target_peak / peak)
        if scaled is not audio:
            _zero_arr(audio)
            audio = scaled
        delivery_name = str(perf_in.get("delivery") or "").strip().lower()
        if (voice and delivery_name not in SOFTEN_EXCLUDE
                and text.rstrip(" .?!…—,’'”\")").lower().endswith(("f", "s", "sh", "th", "ce", "se", "ch", "gh"))):
            soften_cutoff(audio, 24000)
        _check_cancelled()
        buffer = io.BytesIO()
        try:
            sf.write(buffer, audio, 24000, format="WAV", subtype="PCM_16")
            return base64.b64encode(buffer.getvalue()).decode("ascii")
        finally:
            buffer.close()
    finally:
        if opening is not None:
            opening.clear()
        _zero_arr(audio)
        _zero_arr(release)
        _zero_arr(full_ref)
        if ref is not full_ref:
            _zero_arr(ref)
        _zero_arr(fresh)
        _zero_arr(anchor)


def run_job(job):
    if not isinstance(job, dict) or job.get("_bad_json"):
        raise ValueError()
    _check_cancelled()
    if job.get("prepare") == "base":
        prepare("base")
        if job.get("silence"):
            _check_cancelled()
            try:
                wav, _ = model.speech_tokenizer.decode(mx.tile(silence(), (1, 32, 1)))
                mx.eval(wav)
                del wav
            finally:
                mx.clear_cache()
        return "ready"
    try:
        return render(job)
    finally:
        cache = getattr(model, "_icl_cache", None)
        if cache is not None:
            cache.clear()
        gc.collect()
        mx.clear_cache()


def main():
    global _active_job_id, _last_started_id
    if "--notify-ready" in sys.argv:
        print("imported", file=pipe)

    reader = threading.Thread(target=_stdin_reader, name="voice-stdin", daemon=True)
    reader.start()

    while True:
        job = _job_queue.get()
        if job is None:
            break
        jid = job.get("job_id") if isinstance(job, dict) and isinstance(job.get("job_id"), int) else None
        with _state_lock:
            _active_job_id = jid
            if jid is not None:
                if jid > _last_started_id:
                    _last_started_id = jid
                if jid in _cancelled_ids:
                    _cancelled_ids.discard(jid)
                    _cancel_event.set()
                else:
                    _cancel_event.clear()
            else:
                _cancel_event.clear()
        out = None
        try:
            if _cancel_event.is_set():
                raise CancelledError()
            out = run_job(job)
            print(out, file=pipe)
        except CancelledError:
            print(f"cancelled {jid}" if jid is not None else "cancelled", file=pipe)
        except Exception:
            print("error", file=pipe)
        finally:
            if isinstance(job, dict):
                job.clear()
            job = None
            out = None
            with _state_lock:
                _active_job_id = None
                if jid is not None:
                    _cancelled_ids.discard(jid)
                _cancel_event.clear()
            gc.collect()


if __name__ == "__main__":
    main()
