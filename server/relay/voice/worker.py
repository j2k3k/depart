"""Offline, single-model speech worker. The only input and output are private pipes."""
import os
import sys
import io
import json
import base64
import gc
import queue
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


class CancelledError(Exception):
    """Raised cooperatively between MLX synthesis frames when a job is cancelled."""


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
        # A literal zero is a real codec token. Encode pure silence instead.
        # This is the only cached addition and has no user or voice input.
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
        # MLX trims the reference by proportion of the decoded length.
        # Give it precisely the original duration or it cuts into word one.
        release = np.array(wav[0, -extra:])
        return wav[:, :-extra], lengths - extra

    # The dedicated worker processes one request at a time. Keep the hook
    # local to this one reading, even on cancellation or a failed generation.
    with _patch_attr(tokenizer, "decode", decode_to_rest):
        data = []
        for frame in model.generate(**options):
            _check_cancelled()
            data.append(frame)
    return data, release


def finish_line(audio, release, rate):
    # Preserve every original sample. At 12.5 Hz three extra frames give
    # the final consonant time to decay before the player changes speakers.
    if release is None:
        return np.pad(audio, (0, rate // 4))
    tail = release.copy()
    fade = min(len(tail), rate // 50)
    if fade:
        tail[-fade:] *= np.linspace(1, 0, fade)
    return np.concatenate((audio, tail, np.zeros(rate // 20, dtype=audio.dtype)))


def soften_cutoff(x, rate):
    # Some takes end a short unvoiced consonant inside the final codec
    # frame. Extend just its noise into silence, never a pitched syllable.
    # Inspect at most the last half second of the normalized 24 kHz signal.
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
    # Require broad, high-frequency noise in the last 20 ms and
    # exclude an already sustained hiss in the preceding 40 ms.
    window = np.hanning(size)
    power = np.abs(np.fft.rfft(clip * window)) ** 2
    if power[40:].sum() < .7 * power.sum() or power.max() > .1 * power.sum():
        return
    if end >= 3 * size:
        previous = np.abs(np.fft.rfft(x[end-3*size:end-size] * np.hanning(2*size))) ** 2
        if previous[80:].sum() > .65 * previous.sum():
            return
    # Crossfade short, offset grains of the same sound. No additional
    # text, pitch change or speech generation. Leave the original intact.
    extra = np.zeros(5 * size)
    for i in range(9):
        start = i * (size // 2)
        extra[start:start+size] += np.roll(clip, (i*i*137) % size) * window
    extra *= np.linspace(1, 0, len(extra)) ** 1.25
    x[end:end+len(extra)] += extra


class Opening:
    """Keep the last half second for the release and consonant repair."""
    def __init__(self):
        self.ready = []
        self.held = np.empty(0, dtype=np.float32)
        self.peak = 0.
        self.gain = None

    def push(self, frame):
        raw = np.array(frame.audio).reshape(-1)
        if frame.sample_rate != 24000 or not len(raw) or not np.isfinite(raw).all():
            raise ValueError()
        self.peak = max(self.peak, float(np.max(np.abs(raw))))
        joined = np.concatenate((self.held, raw))
        if len(joined) < 18000 or self.peak < .015:
            self.held = joined
            return
        self.held = joined[-12000:].copy()
        block = self.scale(joined[:-12000], self.peak)
        self.ready.append(block)
        # Use the replay WAV's converter. A separate NumPy quantizer can
        # round individual samples differently near a PCM16 boundary.
        pcm = io.BytesIO()
        sf.write(pcm, block, 24000, format="RAW", subtype="PCM_16", endian="LITTLE")
        print("pcm " + base64.b64encode(pcm.getvalue()).decode("ascii"), file=pipe)

    def scale(self, audio, peak):
        gain = .87 / peak
        block = audio * gain
        if self.gain is not None and self.gain != gain:
            n = min(1200, len(audio))
            block[:n] = np.clip(audio[:n] * np.linspace(self.gain, gain, n), -.99, .99)
        self.gain = gain
        return block

    def finish(self, audio, peak):
        sent = sum(map(len, self.ready))
        return np.concatenate([*self.ready, self.scale(audio[sent:], peak)])


def stream_audio(opening, **options):
    from functools import partial
    # MLX compiles the decoder. Intercept its final reset on this job
    # alone to flush the same three silence frames as ordinary playback.
    decoder = model.speech_tokenizer.decoder
    reset = decoder.reset_streaming_state
    release = None
    seen = False
    def flush():
        nonlocal release
        if seen and release is None and not _cancel_event.is_set():
            release = np.array(decoder.streaming_step(mx.transpose(silence(), (0,2,1)))[0,0])
        reset()
    class Proxy:
        def __getattr__(self, name):
            return getattr(decoder, name)
        reset_streaming_state = staticmethod(flush)
    # The installed generate() does not forward streaming_context_size.
    # Prime with the entire reference so the character stays consistent.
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
    finally:
        reset()


def recording(encoded):
    samples, sr = sf.read(io.BytesIO(base64.b64decode(encoded, validate=True)), dtype="float32")
    if sr != 24000 or samples.ndim != 1 or not 6000 <= len(samples) <= 504000:
        raise ValueError()
    return samples


def shift_vtl(x, rate, factor):
    """One-time vocal-tract length shift on a character seed WAV only.

    Tempo is preserved via Hanning WSOLA overlap-add before uniform resampling,
    so small-creature (>1.0) or large-creature (<1.0) vocal tracts are cloned
    organically by the Base model with zero runtime DSP on spoken lines.
    """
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


def design_seeded_voice(job, text):
    """Synthesize a character seed reference via VoiceDesign + optional VTL & anchor blend."""
    vtl = float(job.get("vtl_shift") or 1.0)
    if not (0.80 <= vtl <= 1.25):
        raise ValueError()
    data = []
    for frame in model.generate_voice_design(text=text, instruct=job["instruct"],
                                             language="english", temperature=.82,
                                             top_p=.96, max_tokens=235):
        _check_cancelled()
        data.append(frame)
    if not data:
        raise ValueError()
    fresh = np.concatenate([np.array(r.audio).flatten() for r in data]).astype(np.float32)
    sr = data[-1].sample_rate
    if sr != 24000 or not np.isfinite(fresh).all() or len(fresh) < 2400:
        raise ValueError()
    anchor_b64 = job.get("design_anchor")
    if not anchor_b64:
        return shift_vtl(fresh, sr, vtl) if abs(vtl - 1.0) >= 0.005 else fresh, sr, None
    _check_cancelled()
    # Anchor-blended seed: preserve the vetted dialect/cadence of the universe anchor
    # while blending in this character's unique VoiceDesign speaker embedding and VTL shift.
    anchor = recording(anchor_b64)
    anchor_text = str(job.get("design_anchor_text") or text)
    blend = float(job.get("anchor_blend") if job.get("anchor_blend") is not None else 0.55)
    if not (0.0 <= blend <= 1.0):
        raise ValueError()
    # Keep the pristine studio anchor untouched by WSOLA overlap-add for subtle
    # individual variations (<6%) so high-frequency crispness is never muffled;
    # still shift fresh_vtl so each character's speaker embedding varies naturally.
    anchor_vtl = shift_vtl(anchor, sr, vtl) if abs(vtl - 1.0) >= 0.06 else anchor
    fresh_vtl = shift_vtl(fresh, sr, vtl)
    _check_cancelled()
    prepare("base")
    _check_cancelled()
    mx.random.seed(job["seed"])
    ea = model.extract_speaker_embedding(mx.array(anchor_vtl))
    ef = model.extract_speaker_embedding(mx.array(fresh_vtl))
    mix = blend * ea + (1.0 - blend) * ef
    mix = mix * (mx.linalg.norm(ea) / mx.maximum(mx.linalg.norm(mix), 1e-6))
    mx.eval(mix)
    with _patch_attr(model, "extract_speaker_embedding", lambda _: mix):
        options = dict(
            text=text, ref_audio=mx.array(anchor_vtl), ref_text=anchor_text,
            lang_code="english", temperature=.75, top_p=.96, max_tokens=235)
        bdata, release = spoken_audio(**options)
    audio = np.concatenate([np.array(r.audio).flatten() for r in bdata]).astype(np.float32)
    return audio, bdata[-1].sample_rate, release


def perform(opening, identity, options):
    # Qwen normally derives both the speaker embedding and the performance
    # tokens from the same clip. Use the actor's regular voice for the former.
    # This replaces one encoder input, without a second generation or cache.
    if identity:
        actor = mx.array(recording(identity))
        extract = model.extract_speaker_embedding
        with _patch_attr(model, "extract_speaker_embedding", lambda _: extract(actor)):
            return stream_audio(opening, **options) if opening else spoken_audio(**options)
    return stream_audio(opening, **options) if opening else spoken_audio(**options)


def render(job):
    _check_cancelled()
    opening = None
    voice = job.get("audio")
    prepare("base" if voice else "model")
    _check_cancelled()
    mx.random.seed(job["seed"])
    text = job["text"]
    if voice:
        ref = recording(voice)
        performance = job.get("performance") or {}
        transcript = job["transcript"]
        # A long reference can trigger an immediate end token on a one-word reply.
        short = performance.get("short")
        if short and len(text.split()) <= 2:
            end = short["endSample"]
            if not 6000 <= end <= len(ref) or not transcript.startswith(short["transcript"]):
                raise ValueError()
            ref = ref[:end]
            transcript = short["transcript"]
        if job.get("progressive") and hasattr(model, "_generate_icl"):
            opening = Opening()
        options = dict(
            text=text, ref_audio=mx.array(ref), ref_text=transcript,
            lang_code="english", temperature=performance.get("temperature", .80),
            top_p=performance.get("top_p", .95), max_tokens=min(520, 110 + len(text) * 2))
        data, release = perform(opening, job.get("identity"), options)
        _check_cancelled()
        if not data:
            raise ValueError()
        audio = np.concatenate([np.array(r.audio).flatten() for r in data])
        sr = data[-1].sample_rate
    else:
        audio, sr, release = design_seeded_voice(job, text)
    _check_cancelled()
    peak = np.max(np.abs(audio))
    if sr != 24000 or not np.isfinite(peak) or peak < .001 or len(audio) < 2400:
        raise ValueError()
    if voice or release is not None:
        audio = finish_line(audio, release, sr)
        peak = np.max(np.abs(audio))
        if not np.isfinite(peak):
            raise ValueError()
    audio = opening.finish(audio, peak) if opening else audio * (.87 / peak)
    # A gasp or a breaking voice can look just like a truncated hiss.
    # Keep the complete decoder release for these takes without repeating
    # grains of the breath. The normal consonant repair stays as before.
    if (voice and performance.get("delivery") not in ("sob", "cry", "gasp")
            and text.rstrip(" .?!…—,’'”\")").lower().endswith(("f", "s", "sh", "th", "ce", "se", "ch", "gh"))):
        soften_cutoff(audio, 24000)
    _check_cancelled()
    buffer = io.BytesIO()
    sf.write(buffer, audio, 24000, format="WAV", subtype="PCM_16")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def run_job(job):
    if not isinstance(job, dict) or job.get("_bad_json"):
        raise ValueError()
    _check_cancelled()
    if job.get("prepare") == "base":
        prepare("base")
        if job.get("silence"):
            _check_cancelled()
            # Exercise the codec with zeros, without a voice or a text
            # generation. Release scratch buffers before the next job.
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
        try:
            if _cancel_event.is_set():
                raise CancelledError()
            print(run_job(job), file=pipe)
        except CancelledError:
            print(f"cancelled {jid}" if jid is not None else "cancelled", file=pipe)
        except Exception:
            print("error", file=pipe)
        finally:
            with _state_lock:
                _active_job_id = None
                if jid is not None:
                    _cancelled_ids.discard(jid)
                _cancel_event.clear()


if __name__ == "__main__":
    main()
