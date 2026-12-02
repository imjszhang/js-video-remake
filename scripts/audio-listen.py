#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "demucs>=4.0.1",
#   "librosa>=1.0.0",
#   "numpy>=1.26.0",
#   "scipy>=1.12.0",
#   "soundfile>=0.12.1",
# ]
# ///
"""Optional high-precision local audio analyzer (Demucs stems + librosa/scipy MIR).

Inspired by pdoom-video's offline analysis pipeline, extended with automatic
tempo search, chroma_cqt key/chord estimation, and energy/drum sectioning.
Outputs JSON matching video-remake.reference-listen@1's analysis payload.
"""
import argparse
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path

import librosa
import numpy as np
from scipy.ndimage import median_filter, uniform_filter1d
from scipy.signal import butter, find_peaks, sosfiltfilt

NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
FPS = 100


def band_sos(lo, hi, sr):
    if lo and hi:
        return butter(4, [lo, hi], btype="band", fs=sr, output="sos")
    if hi:
        return butter(4, hi, btype="low", fs=sr, output="sos")
    return butter(4, lo, btype="high", fs=sr, output="sos")


def frame_rms(x, sr, fps=FPS, win=2048):
    hop = sr / fps
    n = max(1, int(math.ceil(len(x) / sr * fps)))
    pad = np.pad(x, (win // 2, win // 2 + int(hop) + 2))
    idx = (np.arange(n) * hop).astype(int)
    c = np.concatenate([[0.0], np.cumsum(pad.astype(np.float64) ** 2)])
    e = (c[idx + win] - c[idx]) / win
    return np.sqrt(np.maximum(e, 0.0))


def smooth_env(x, fps=FPS, attack=0.010, release=0.090):
    aa = math.exp(-1.0 / (attack * fps))
    ar = math.exp(-1.0 / (release * fps))
    y = np.empty_like(x)
    s = 0.0
    for i, v in enumerate(x):
        a = aa if v > s else ar
        s = a * s + (1.0 - a) * float(v)
        y[i] = s
    return y


def norm01(x, pct=99.0):
    ref = float(np.percentile(x, pct)) if len(x) else 1.0
    if ref <= 1e-12:
        return [0.0] * len(x)
    return [round(float(v), 4) for v in np.clip(x / ref, 0.0, 1.0)]


def band_onsets(x, sr, lo, hi, win=0.012, hop_s=0.004, min_gap=0.14, rel_db=10.0):
    xb = sosfiltfilt(band_sos(lo, hi, sr), x)
    h = max(1, int(hop_s * sr))
    w = max(8, int(win * sr))
    e = np.convolve(xb.astype(np.float64) ** 2, np.ones(w) / w, mode="same")[::h]
    db = 10.0 * np.log10(e + 1e-10)
    fps = sr / h
    d = uniform_filter1d(np.diff(db, prepend=db[0]), 3)
    lag = max(1, int(0.02 * fps))
    rise = db - np.concatenate([np.full(lag, db[0]), db[:-lag]])
    floor = median_filter(db, max(1, int(0.9 * fps)) | 1)
    pk, _ = find_peaks(rise, height=rel_db, distance=max(1, int(min_gap * fps)))
    times, vals = [], []
    for p in pk:
        a = max(0, p - lag)
        q = a + int(np.argmax(d[a : p + 1]))
        peak_db = float(db[p : p + max(1, int(0.03 * fps))].max())
        if peak_db < floor[p] + 3.0:
            continue
        times.append(round(q / fps, 3))
        vals.append(peak_db)
    if not vals:
        return []
    lo_v, hi_v = float(np.percentile(vals, 5)), float(np.percentile(vals, 95))
    span = max(1e-6, hi_v - lo_v)
    return [[t, round(float(np.clip((v - lo_v) / span * 0.8 + 0.2, 0.05, 1.0)), 3)] for t, v in zip(times, vals)]


def separate_stems(wav_path: Path, work_dir: Path):
    cmd = [sys.executable, "-m", "demucs", "-n", "htdemucs_ft", "-o", str(work_dir), str(wav_path)]
    run = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if run.returncode != 0:
        return None
    stem_dir = work_dir / "htdemucs_ft" / wav_path.stem
    if not stem_dir.is_dir():
        return None
    stems = {}
    for name in ("vocals", "drums", "bass", "other"):
        path = stem_dir / f"{name}.wav"
        if path.is_file():
            y, _ = librosa.load(str(path), sr=44100, mono=True)
            stems[name] = y
    return stems if len(stems) == 4 else None


def detect_key_and_chords(harmonic_y, sr, downbeats, duration):
    chroma = librosa.feature.chroma_cqt(y=harmonic_y, sr=sr, hop_length=512)
    global_c = chroma.mean(axis=1)
    best = (-1e9, 9, "minor")
    for root in range(12):
        rot = np.roll(global_c, -root)
        s_maj = float(np.corrcoef(rot, MAJOR_PROFILE)[0, 1]) if np.std(rot) > 0 else 0.0
        s_min = float(np.corrcoef(rot, MINOR_PROFILE)[0, 1]) if np.std(rot) > 0 else 0.0
        if s_maj > best[0]:
            best = (s_maj, root, "major")
        if s_min > best[0]:
            best = (s_min, root, "minor")
    score, root_idx, scale = best
    palette = (
        [(0, "maj", "I"), (2, "min", "ii"), (4, "min", "iii"), (5, "maj", "IV"), (7, "maj", "V"), (9, "min", "vi")]
        if scale == "major"
        else [(0, "min", "i"), (3, "maj", "III"), (5, "min", "iv"), (7, "min", "v"), (7, "maj", "V"), (8, "maj", "VI"), (10, "maj", "VII")]
    )
    hop_fps = sr / 512.0
    edges = list(downbeats) + [duration] if len(downbeats) >= 2 else [0.0, duration]
    chords = []
    for idx in range(len(edges) - 1):
        t0, t1 = edges[idx], edges[idx + 1]
        if t1 - t0 < 0.2:
            continue
        f0, f1 = max(0, int(t0 * hop_fps)), min(chroma.shape[1], max(1, int(t1 * hop_fps)))
        vec = chroma[:, f0:f1].mean(axis=1) if f1 > f0 else global_c
        best_c = palette[0]
        best_s = -1e9
        for off, qual, rom in palette:
            r = (root_idx + off) % 12
            third = (r + (4 if qual == "maj" else 3)) % 12
            fifth = (r + 7) % 12
            s = float(vec[r] * 1.35 + vec[third] + vec[fifth] * 0.9)
            if s > best_s:
                best_s = s
                best_c = (off, qual, rom)
        name = NOTE_NAMES[(root_idx + best_c[0]) % 12] + ("m" if best_c[1] == "min" else "")
        chords.append({"bar": idx, "start": round(t0, 3), "end": round(t1, 3), "chord": name, "degree": best_c[2]})
    degrees = [c["degree"] for c in chords[:4]] or (["I", "V", "vi", "IV"] if scale == "major" else ["i", "VI", "III", "VII"])
    return NOTE_NAMES[root_idx], scale, round((score + 1.0) / 2.0, 3), chords, degrees


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--start", type=float, default=0.0)
    parser.add_argument("--end", type=float, default=None)
    parser.add_argument("--no-stems", action="store_true")
    args = parser.parse_args()

    sr = 44100
    with tempfile.TemporaryDirectory(prefix="remake-listen-py-") as tmp:
        tmp_dir = Path(tmp)
        wav = tmp_dir / "source.wav"
        ff = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", args.input]
        if args.start > 0:
            ff += ["-ss", str(args.start)]
        if args.end is not None and args.end > args.start:
            ff += ["-t", str(args.end - args.start)]
        ff += ["-vn", "-ac", "2", "-ar", str(sr), "-c:a", "pcm_s16le", str(wav)]
        subprocess.run(ff, check=True)

        stereo, _ = librosa.load(str(wav), sr=sr, mono=False)
        if stereo.ndim == 1:
            mono = stereo
            stereo_width = 0.0
        else:
            mono = 0.5 * (stereo[0] + stereo[1])
            side = 0.5 * (stereo[0] - stereo[1])
            stereo_width = float(np.clip(np.sqrt(np.mean(side ** 2) / (np.mean(mono ** 2) + 1e-12)), 0.0, 1.0))
        duration = len(mono) / sr

        stems = None if args.no_stems else separate_stems(wav, tmp_dir)
        drums_sig = stems["drums"] if stems else librosa.effects.percussive(mono)
        harm_sig = (stems["bass"] + stems["other"]) if stems else librosa.effects.harmonic(mono)

        tempo, beat_frames = librosa.beat.beat_track(y=drums_sig, sr=sr, trim=False)
        bpm = float(np.atleast_1d(tempo)[0]) if len(np.atleast_1d(tempo)) else 120.0
        if bpm <= 0:
            bpm = 120.0
        beats = [round(float(t), 3) for t in librosa.frames_to_time(beat_frames, sr=sr)]
        downbeats = beats[::4] if beats else [0.0]

        kicks = band_onsets(drums_sig, sr, None, 125, min_gap=0.16, rel_db=10.5)
        snares = band_onsets(drums_sig, sr, 1400, 4800, min_gap=0.16, rel_db=9.5)
        hats = band_onsets(drums_sig, sr, 6800, None, min_gap=0.07, rel_db=9.0)

        low_sig = sosfiltfilt(band_sos(None, 150, sr), mono)
        mid_sig = sosfiltfilt(band_sos(150, 2000, sr), mono)
        high_sig = sosfiltfilt(band_sos(4000, None, sr), mono)
        vocal_sig = stems["vocals"] if stems else sosfiltfilt(band_sos(300, 3400, sr), mono)

        features = {
            "rms": norm01(smooth_env(frame_rms(mono, sr))),
            "low": norm01(smooth_env(frame_rms(low_sig, sr))),
            "mid": norm01(smooth_env(frame_rms(mid_sig, sr))),
            "high": norm01(smooth_env(frame_rms(high_sig, sr))),
            "vocal": norm01(smooth_env(frame_rms(vocal_sig, sr))),
        }
        if stems:
            for k in ("drums", "bass", "other"):
                features[k] = norm01(smooth_env(frame_rms(stems[k], sr)))

        key, scale, key_conf, chords, chord_degrees = detect_key_and_chords(harm_sig, sr, downbeats, duration)
        centroid = float(np.mean(librosa.feature.spectral_centroid(y=mono, sr=sr)))
        brightness = round(float(np.clip((centroid - 300.0) / 3500.0, 0.0, 1.0)), 3)
        rms_db = round(float(20.0 * math.log10(np.sqrt(np.mean(mono ** 2)) + 1e-10)), 2)
        peak_db = round(float(20.0 * math.log10(np.max(np.abs(mono)) + 1e-10)), 2)

        payload = {
            "duration": round(duration, 3),
            "fps": FPS,
            "bpm": round(bpm, 2),
            "beatPeriod": round(60.0 / bpm, 5),
            "timeSignature": 4,
            "beatConfidence": 0.9 if stems else 0.78,
            "key": key,
            "scale": scale,
            "keyConfidence": key_conf,
            "chordDegrees": chord_degrees,
            "chords": chords,
            "stemsUsed": bool(stems),
            "loudness": {"rmsDb": rms_db, "peakDb": peak_db},
            "timbre": {
                "brightness": brightness,
                "centroidHz": round(centroid, 1),
                "bassRatio": round(float(np.mean(features["low"]) / max(1e-6, np.mean(features["rms"]))), 3),
                "stereoWidth": round(stereo_width, 3),
                "drumDensity": round((len(kicks) + len(snares)) / max(0.5, duration), 2),
                "avgEnergy": round(float(np.mean(features["rms"])), 3),
            },
            "beats": beats,
            "downbeats": downbeats,
            "onsets": {"kick": kicks, "snare": snares, "hat": hats},
            "features": features,
        }
        sys.stdout.write(json.dumps(payload))


if __name__ == "__main__":
    main()
