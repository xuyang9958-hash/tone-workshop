"""ffmpeg-backed timbre shaping engine for 音色工坊.

Pitch and formant shifts use rubberband in time-preserving mode, and an
optional speed factor (0.1x–3.0x) changes tempo while keeping pitch and
timbre intact. Duration is preserved when speed is 1.0; loudness is matched
after shaping. Only the Python standard library and an ffmpeg/ffprobe build
with rubberband, loudnorm, asoftclip, sidechaingate and alimiter are required.
"""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Any

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
FFPROBE = shutil.which("ffprobe") or "ffprobe"
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

SUPPORTED_INPUTS = {
    ".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wma",
    ".aiff", ".aif", ".aifc", ".caf", ".mka", ".webm",
}


class EngineError(RuntimeError):
    """User-facing processing error."""


PARAM_SPECS: dict[str, tuple[float, float]] = {
    "pitch": (-12.0, 12.0),      # semitones
    "formant": (-25.0, 25.0),    # percent, negative = larger/darker vocal tract
    "body": (-12.0, 12.0),       # dB, low shelf @ 120 Hz
    "warmth": (-12.0, 12.0),     # dB, bell @ 400 Hz
    "presence": (-12.0, 12.0),   # dB, high shelf @ 3 kHz
    "air": (-12.0, 12.0),        # dB, high shelf @ 10 kHz
    "rasp": (0.0, 100.0),        # 0..100 grit / soft saturation amount
    "breath": (0.0, 100.0),      # 0..100 gated breath-noise amount
    "speed": (0.1, 3.0),         # playback speed multiplier; 1.0 = original
}
DEFAULT_PARAMS: dict[str, float] = {key: 0.0 for key in PARAM_SPECS}
DEFAULT_PARAMS["speed"] = 1.0
LOUDNESS_MODES = {"match", "norm16"}

FORMATS: dict[str, dict[str, Any]] = {
    "wav24": {
        "ext": ".wav", "mime": "audio/wav", "label": "WAV 24-bit",
        "codec": ["-c:a", "pcm_s24le"],
    },
    "wav16": {
        "ext": ".wav", "mime": "audio/wav", "label": "WAV 16-bit",
        "codec": ["-c:a", "pcm_s16le"],
    },
    "mp3": {
        "ext": ".mp3", "mime": "audio/mpeg", "label": "MP3 320 kbps",
        "codec": ["-c:a", "libmp3lame", "-b:a", "320k"],
    },
}
PREVIEW_FORMAT = "wav16"


def _run(cmd: list[str], timeout: int = 180) -> subprocess.CompletedProcess[str]:
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=_NO_WINDOW,
        )
    except FileNotFoundError as exc:
        raise EngineError(
            "未找到 ffmpeg，请先安装 ffmpeg 并把它加入系统 PATH（详见 README）。"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise EngineError("音频处理超时，文件可能过大或已损坏。") from exc
    if proc.returncode != 0:
        lines = [line for line in proc.stderr.strip().splitlines() if line.strip()]
        tail = " / ".join(lines[-4:]) if lines else "未知错误"
        raise EngineError(f"ffmpeg 处理失败：{tail}")
    return proc


def ffmpeg_info() -> dict[str, Any]:
    """Return availability info for the health endpoint."""
    info: dict[str, Any] = {"ok": False, "ffmpeg": FFMPEG, "ffprobe": FFPROBE}
    try:
        proc = _run([FFMPEG, "-hide_banner", "-version"], timeout=15)
        info["version"] = proc.stdout.splitlines()[0].strip() if proc.stdout else ""
        filters = _run([FFMPEG, "-hide_banner", "-filters"], timeout=15).stdout
        required = ["rubberband", "loudnorm", "asoftclip", "sidechaingate", "alimiter"]
        info["missing_filters"] = [name for name in required if not re.search(rf"\b{name}\b", filters)]
        info["ok"] = not info["missing_filters"]
    except EngineError as exc:
        info["error"] = str(exc)
    return info


def normalize_params(raw: dict[str, Any] | None) -> dict[str, Any]:
    """Validate and clamp incoming UI parameters. Never trusts the browser."""
    raw = raw or {}
    params: dict[str, Any] = {}
    for key, (low, high) in PARAM_SPECS.items():
        try:
            value = float(raw.get(key, DEFAULT_PARAMS[key]))
        except (TypeError, ValueError) as exc:
            raise EngineError(f"参数 {key} 无效。") from exc
        if not math.isfinite(value):
            raise EngineError(f"参数 {key} 无效。")
        params[key] = round(min(max(value, low), high), 3)
    loudness = str(raw.get("loudness", "match")).lower()
    params["loudness"] = loudness if loudness in LOUDNESS_MODES else "match"
    return params


def normalize_format(fmt: str | None, *, preview: bool = False) -> str:
    if preview:
        return PREVIEW_FORMAT
    fmt = (fmt or "wav24").lower()
    if fmt not in FORMATS:
        raise EngineError("不支持的输出格式。")
    return fmt


def probe(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Probe an audio file and return metadata needed by the UI and engine."""
    cmd = [
        FFPROBE, "-v", "error", "-select_streams", "a:0",
        "-show_entries",
        "stream=codec_name,sample_rate,channels,channel_layout,bit_rate:format=duration,size,format_name",
        "-of", "json", str(path),
    ]
    proc = _run(cmd, timeout=60)
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise EngineError("无法读取音频信息，文件可能已损坏。") from exc
    streams = data.get("streams") or []
    if not streams:
        raise EngineError("文件中没有可识别的音频轨道。")
    stream = streams[0]
    fmt = data.get("format") or {}
    try:
        sample_rate = int(stream.get("sample_rate") or 48000)
        channels = int(stream.get("channels") or 1)
        duration = float(fmt.get("duration") or 0.0)
        size = int(fmt.get("size") or os.path.getsize(path))
    except (TypeError, ValueError) as exc:
        raise EngineError("音频信息格式异常。") from exc
    return {
        "duration": max(duration, 0.0),
        "sample_rate": sample_rate,
        "channels": channels,
        "channel_layout": "mono" if channels == 1 else "stereo",
        "codec": stream.get("codec_name") or "",
        "container": fmt.get("format_name") or "",
        "size": size,
        "bit_rate": stream.get("bit_rate") or "",
    }


def _json_block(stderr: str) -> dict[str, Any]:
    matches = list(re.finditer(r"\{\s*\"input_i\".*?\}", stderr, re.S))
    if not matches:
        raise EngineError("无法读取音频响度信息。")
    try:
        return json.loads(matches[-1].group(0))
    except json.JSONDecodeError as exc:
        raise EngineError("无法读取音频响度信息。") from exc


def measure_loudness(path: str | os.PathLike[str]) -> dict[str, float]:
    """Measure EBU R128 integrated loudness / true peak using ffmpeg loudnorm."""
    proc = _run([
        FFMPEG, "-hide_banner", "-nostats", "-i", str(path),
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
        "-f", "null", "-",
    ], timeout=120)
    data = _json_block(proc.stderr)

    def _num(key: str) -> float:
        try:
            return float(data.get(key, "nan"))
        except (TypeError, ValueError):
            return float("nan")

    return {"integrated": _num("input_i"), "true_peak": _num("input_tp"), "lra": _num("input_lra")}


def _f(value: float, digits: int = 5) -> str:
    text = f"{value:.{digits}f}".rstrip("0").rstrip(".")
    return text if text not in {"", "-0"} else "0"


def _rubberband_chain(pitch: float, formant: float, speed: float = 1.0) -> list[str]:
    """Pitch / formant shift with an optional tempo change.

    Two rubberband passes decouple formants from pitch: first shift both by
    (pitch * formant), then shift pitch back by 1/formant while preserving
    formants. The result keeps pitch at the requested value, formants at the
    requested ratio, and duration at source_duration / speed.

    rubberband can trail off before flushing the final fraction of a very
    slow stretch. The caller therefore pads the input with a little silence
    and trims the shaped stream to the exact target duration.
    """
    p = 2.0 ** (pitch / 12.0)
    r = 1.0 + formant / 100.0
    tempo = _f(speed, 8)
    filters: list[str] = []
    if abs(formant) >= 0.05:
        filters.append(
            f"rubberband=pitch={_f(p * r, 8)}:formant=shifted:tempo=1:"
            "channels=together:transients=crisp"
        )
        filters.append(
            f"rubberband=pitch={_f(1.0 / r, 8)}:formant=preserved:tempo={tempo}:"
            "channels=together:transients=crisp"
        )
    elif abs(pitch) >= 0.01 or abs(speed - 1.0) >= 0.001:
        filters.append(
            f"rubberband=pitch={_f(p, 8)}:formant=preserved:tempo={tempo}:"
            "channels=together:transients=crisp"
        )
    return filters


def _eq_chain(params: dict[str, Any]) -> list[str]:
    filters: list[str] = []
    if abs(params["body"]) >= 0.05:
        filters.append(f"lowshelf=f=120:width_type=q:w=0.7:g={_f(params['body'])}")
    if abs(params["warmth"]) >= 0.05:
        filters.append(f"equalizer=f=400:width_type=q:w=0.85:g={_f(params['warmth'])}")
    if abs(params["presence"]) >= 0.05:
        filters.append(f"highshelf=f=3000:width_type=q:w=0.7:g={_f(params['presence'])}")
    if abs(params["air"]) >= 0.05:
        filters.append(f"highshelf=f=10000:width_type=q:w=0.65:g={_f(params['air'])}")
    return filters


def build_filter_graph(
    params: dict[str, Any],
    *,
    sample_rate: int,
    layout: str,
    pre_gain_db: float,
    duration: float,
) -> str:
    """Build the filter_complex graph for the shaping pass.

    The graph starts at [0:a] and ends at [out].
    """
    rasp = params["rasp"]
    breath = params["breath"]
    speed = params["speed"]
    rubberband = _rubberband_chain(params["pitch"], params["formant"], speed)
    processed = rubberband + _eq_chain(params)
    base_chain = [f"aformat=sample_rates={sample_rate}:channel_layouts={layout}"]
    if abs(pre_gain_db) >= 0.01:
        base_chain.append(f"volume={_f(pre_gain_db)}dB")
    if rubberband:
        # One second of output silence is enough for rubberband to finish
        # flushing; the trailing trim below cuts it away again.
        pad_seconds = max(0.25, speed)
        base_chain.append(f"apad=pad_dur={_f(pad_seconds, 3)}")
    base_chain.extend(processed)
    if rubberband and duration > 0:
        target_duration = duration / max(speed, 0.1)
        base_chain.append(
            f"atrim=end={_f(target_duration, 6)},asetpts=PTS-STARTPTS"
        )
    if not processed:
        base_chain.append("anull")

    parts = [f"[0:a]{','.join(base_chain)}[base]"]
    current = "base"
    label_id = 0

    if rasp >= 0.5:
        x = rasp / 100.0
        drive = 6.0 + x * 12.0
        wet_weight = 0.06 + x * 0.44
        nxt = f"s{label_id}"
        parts.append(f"[{current}]asplit=2[rdry{label_id}][rsrc{label_id}]")
        parts.append(
            f"[rsrc{label_id}]highpass=f=280,lowpass=f=6500,volume={_f(drive)}dB,"
            "asoftclip=type=tanh:threshold=0.45:output=0.8:oversample=4["
            f"rwet{label_id}]"
        )
        parts.append(
            f"[rdry{label_id}][rwet{label_id}]amix=inputs=2:weights='1 {_f(wet_weight, 4)}':"
            f"normalize=0:duration=first[{nxt}]"
        )
        current = nxt
        label_id += 1

    if breath >= 0.5:
        # The pre-gain puts speech near -18 LUFS; base filtered pink noise
        # (HP 1200 + LP 7000, amplitude=1) measures about -21.5 dBFS RMS.
        target_noise_rms = -22.0 - (100.0 - breath) * 0.16
        noise_gain = target_noise_rms + 21.5
        nxt = f"s{label_id}"
        parts.append(
            f"anoisesrc=color=pink:amplitude=1:sample_rate={sample_rate}:"
            f"duration={_f(duration / max(speed, 0.1) + 1.0, 3)}[raw_noise]"
        )
        pan = ",pan=stereo|c0=c0|c1=c0" if layout == "stereo" else ""
        parts.append(
            f"[raw_noise]highpass=f=1200,lowpass=f=7000,volume={_f(noise_gain)}dB{pan}[noise]"
        )
        if layout == "stereo":
            parts.append(
                f"[{current}]asplit=2[voice{label_id}][scraw{label_id}]"
            )
            parts.append(
                f"[scraw{label_id}]pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1[sc{label_id}]"
            )
        else:
            parts.append(f"[{current}]asplit=2[voice{label_id}][sc{label_id}]")
        parts.append(
            f"[noise][sc{label_id}]sidechaingate=level_in=1:mode=downward:range=0.03:"
            "threshold=0.018:ratio=4:attack=5:release=120:knee=2.8:detection=rms:"
            f"link=average:level_sc=1[breath{label_id}]"
        )
        parts.append(
            f"[voice{label_id}][breath{label_id}]amix=inputs=2:weights='1 1':"
            f"normalize=0:duration=first[{nxt}]"
        )
        current = nxt
        label_id += 1

    parts.append(f"[{current}]anull[out]" if current != "out" else "[out]anull[out]")
    return ";".join(parts)


def render(
    source: str | os.PathLike[str],
    destination: str | os.PathLike[str],
    params: dict[str, Any],
    *,
    fmt: str = "wav24",
    meta: dict[str, Any] | None = None,
    workdir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Shape `source` and encode it to `destination`.

    Returns a small summary (duration, loudness, format, path).
    """
    source = Path(source)
    destination = Path(destination)
    params = normalize_params(params)
    fmt = normalize_format(fmt)
    meta = meta or probe(source)
    sample_rate = int(meta["sample_rate"])
    out_channels = 1 if int(meta["channels"]) == 1 else 2
    layout = "mono" if out_channels == 1 else "stereo"
    duration = float(meta.get("duration") or 0.0)

    loud = measure_loudness(source)
    src_loudness = loud["integrated"]
    if not math.isfinite(src_loudness):
        src_loudness = -23.0
    pre_gain = min(max(-18.0 - src_loudness, -18.0), 24.0)

    temp_root = (
        Path(workdir)
        if workdir
        else Path(__file__).resolve().parent / ".work" / "render"
    )
    temp_root.mkdir(parents=True, exist_ok=True)
    # Note: tempfile.mkdtemp() applies a restrictive DACL on Windows that
    # child processes (ffmpeg) may not be able to write into. Use a plain
    # uniquely named directory so ffmpeg inherits the workspace ACL.
    temp_dir = temp_root / f"r_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    try:
        wet_path = Path(temp_dir) / "wet.wav"
        graph = build_filter_graph(
            params,
            sample_rate=sample_rate,
            layout=layout,
            pre_gain_db=pre_gain,
            duration=duration,
        )
        _run([
            FFMPEG, "-hide_banner", "-y", "-i", str(source),
            "-filter_complex", graph, "-map", "[out]",
            "-c:a", "pcm_f32le", "-ar", str(sample_rate), "-ac", str(out_channels),
            "-vn", "-map_metadata", "-1", str(wet_path),
        ], timeout=300)

        wet_loud = measure_loudness(wet_path)
        target = src_loudness if params["loudness"] == "match" else -16.0
        wet_i = wet_loud["integrated"]
        if math.isfinite(wet_i):
            final_gain = min(max(target - wet_i, -24.0), 24.0)
        else:
            final_gain = 0.0

        limit = 0.891 if params["loudness"] == "match" else 0.841  # -1.0 / -1.5 dBFS
        spec = FORMATS[fmt]
        destination.parent.mkdir(parents=True, exist_ok=True)
        out_codec = list(spec["codec"])
        out_sr = sample_rate
        if fmt == "mp3":
            out_sr = min(sample_rate, 48000)
            out_codec += ["-id3v2_version", "3"]

        def encode(gain_db: float) -> None:
            final_chain = (
                (f"volume={_f(gain_db)}dB," if abs(gain_db) >= 0.01 else "")
                + f"alimiter=limit={limit}:attack=5:release=50:level=disabled:latency=true"
            )
            _run([
                FFMPEG, "-hide_banner", "-y", "-i", str(wet_path),
                "-af", final_chain, *out_codec,
                "-ar", str(out_sr), "-ac", str(out_channels),
                "-vn", "-map_metadata", "-1", str(destination),
            ], timeout=300)

        encode(final_gain)
        measured = measure_loudness(destination)["integrated"]
        # The limiter can shave a little loudness off high-crest material, so
        # refine once or twice against the encoded result instead of only the
        # pre-limiter estimate.
        for _ in range(2):
            if not math.isfinite(measured):
                break
            delta = target - measured
            if abs(delta) < 0.1:
                break
            candidate = min(max(final_gain + delta, -24.0), 24.0)
            if abs(candidate - final_gain) < 0.01:
                break
            final_gain = candidate
            encode(final_gain)
            measured = measure_loudness(destination)["integrated"]

        final_meta = probe(destination)
        return {
            "duration": final_meta["duration"],
            "source_duration": duration,
            "loudness_in": src_loudness,
            "loudness_out": (measured if math.isfinite(measured) else None),
            "target_out": target,
            "format": fmt,
            "sample_rate": final_meta["sample_rate"],
            "channels": final_meta["channels"],
            "pre_gain_db": round(pre_gain, 2),
            "final_gain_db": round(final_gain, 2),
        }
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def output_filename(original_name: str, fmt: str, *, preview: bool = False) -> str:
    """Return a safe download name, keeping CJK filenames intact."""
    name = Path(str(original_name or "audio")).name
    stem = Path(name).stem or "audio"
    # Remove characters that browsers / Windows reject in filenames.
    stem = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", stem).strip(" .") or "audio"
    suffix = "试听" if preview else "重塑"
    ext = FORMATS[normalize_format(fmt, preview=preview)]["ext"]
    return f"{stem}_{suffix}{ext}"
