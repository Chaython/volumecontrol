#!/usr/bin/env python3
"""Synthesize rich stereo demo audio samples for the Volume Control live preview.

Generates 5 stereo 44.1 kHz MP3 clips in website/public/samples/:
  1. quiet-music.mp3      - warm lo-fi electric piano (~-30 dBFS RMS) for boost demo
  2. dynamic-music.mp3    - quiet verse -> energetic chorus -> quiet outro for normalizer demo
  3. stereo-pingpong.mp3  - hard-panned L/R marimba bounce for mono down-mix demo
  4. punchy-limiter.mp3   - tight funk/electronic drum & bass groove for boost + limiter demo
  5. quiet-fm-talk.mp3    - late-night radio cadence over warm chords (~-33 dBFS RMS) for quiet.fm

Pure Python stdlib synthesis -> temporary WAV -> ffmpeg MP3 encoding.
"""
from pathlib import Path
import math
import random
import shutil
import struct
import subprocess
import tempfile
import wave

SR = 44100
SAMPLES_DIR = Path(__file__).resolve().parent.parent / "public" / "samples"


def note_freq(midi: float) -> float:
    return 440.0 * (2.0 ** ((midi - 69.0) / 12.0))


def make_stereo(dur_s: float):
    n = int(SR * dur_s)
    return [0.0] * n, [0.0] * n


def add_stereo_delay(left, right, delay_s=0.31, feedback=0.36, mix=0.24):
    """Simple stereo ping-pong delay for depth and width."""
    d = int(SR * delay_s)
    n = len(left)
    out_l = left[:]
    out_r = right[:]
    buf_l = [0.0] * n
    buf_r = [0.0] * n
    for i in range(d, n):
        dl = buf_r[i - d] * feedback + left[i - d]
        dr = buf_l[i - d] * feedback + right[i - d]
        buf_l[i] = dl
        buf_r[i] = dr
        out_l[i] += dl * mix
        out_r[i] += dr * mix
    return out_l, out_r


def add_soft_reverb(left, right, mix=0.16):
    """Lightweight Schroeder-like multi-tap diffuse tail."""
    taps = [(0.029, 0.34), (0.047, 0.28), (0.071, 0.21), (0.107, 0.15), (0.151, 0.11)]
    n = len(left)
    rl = [0.0] * n
    rr = [0.0] * n
    for t_s, g in taps:
        d = int(SR * t_s)
        dr = d + int(SR * 0.007)
        for i in range(d, n):
            rl[i] += left[i - d] * g
        for i in range(dr, n):
            rr[i] += right[i - dr] * g
    return [l + mix * r for l, r in zip(left, rl)], [r + mix * l for r, l in zip(right, rr)]


def lowpass_inplace(buf, cutoff_hz):
    rc = 1.0 / (2.0 * math.pi * cutoff_hz)
    dt = 1.0 / SR
    alpha = dt / (rc + dt)
    y = 0.0
    for i, x in enumerate(buf):
        y += alpha * (x - y)
        buf[i] = y


def pan_gains(pan: float):
    """Equal-power pan from -1.0 (full L) to +1.0 (full R)."""
    angle = (max(-1.0, min(1.0, pan)) + 1.0) * (math.pi / 4.0)
    return math.cos(angle), math.sin(angle)


def add_epiano_chord(left, right, start_s, dur_s, midis, vel=0.55, pan=0.0):
    """Warm Rhodes-style electric piano chord with subtle bell tine and chorus."""
    s0 = int(start_s * SR)
    n = min(len(left) - s0, int((dur_s + 0.5) * SR))
    if n <= 0:
        return
    pl, pr = pan_gains(pan)
    for ni, midi in enumerate(midis):
        f = note_freq(midi)
        w0 = 2.0 * math.pi * f
        note_gain = vel / (len(midis) * 0.65)
        spread = (ni - (len(midis) - 1) / 2.0) * 0.16
        gl, gr = pan_gains(max(-1.0, min(1.0, pan + spread)))
        for i in range(n):
            t = i / SR
            attack = min(1.0, t / 0.008)
            body_env = math.exp(-t / (dur_s * 0.85))
            rel = 1.0
            if t > dur_s:
                rel = max(0.0, 1.0 - (t - dur_s) / 0.45)
            # FM-like tine sparkle + warm fundamental + gentle 2nd harmonic
            tine = 0.22 * math.exp(-t / 0.09) * math.sin(w0 * 4.0 * t)
            vibrato = 1.0 + 0.0018 * math.sin(2.0 * math.pi * 4.8 * t + ni)
            sig = (
                math.sin(w0 * vibrato * t)
                + 0.24 * math.sin(w0 * 2.0 * t + 0.2) * math.exp(-t / 0.6)
                + tine
            )
            val = note_gain * attack * body_env * rel * sig
            left[s0 + i] += val * (gl * 0.6 + pl * 0.4)
            right[s0 + i] += val * (gr * 0.6 + pr * 0.4)


def add_bass_note(left, right, start_s, dur_s, midi, vel=0.55):
    s0 = int(start_s * SR)
    n = min(len(left) - s0, int((dur_s + 0.12) * SR))
    if n <= 0:
        return
    f = note_freq(midi)
    w = 2.0 * math.pi * f
    for i in range(n):
        t = i / SR
        attack = min(1.0, t / 0.012)
        env = math.exp(-t / (dur_s * 1.15))
        rel = 1.0 if t <= dur_s else max(0.0, 1.0 - (t - dur_s) / 0.12)
        sig = math.sin(w * t) + 0.32 * math.sin(w * 2.0 * t) + 0.10 * math.sin(w * 3.0 * t)
        val = vel * attack * env * rel * sig
        left[s0 + i] += val * 0.72
        right[s0 + i] += val * 0.72


def add_pluck(left, right, start_s, midi, vel=0.5, pan=0.0, decay_s=0.22):
    """Woody marimba/kalimba pluck for arps and stereo ping-pong."""
    s0 = int(start_s * SR)
    n = min(len(left) - s0, int((decay_s * 4.5) * SR))
    if n <= 0:
        return
    f = note_freq(midi)
    w = 2.0 * math.pi * f
    gl, gr = pan_gains(pan)
    for i in range(n):
        t = i / SR
        attack = min(1.0, t / 0.0025)
        env = math.exp(-t / decay_s)
        click = 0.25 * math.exp(-t / 0.015) * math.sin(w * 3.98 * t)
        sig = math.sin(w * t) + 0.18 * math.sin(w * 2.0 * t) + click
        val = vel * attack * env * sig
        left[s0 + i] += val * gl
        right[s0 + i] += val * gr


def add_kick(left, right, start_s, vel=0.82, pitch_start=155.0, pitch_end=46.0):
    s0 = int(start_s * SR)
    n = min(len(left) - s0, int(0.32 * SR))
    phase = 0.0
    for i in range(n):
        t = i / SR
        freq = pitch_end + (pitch_start - pitch_end) * math.exp(-t / 0.032)
        phase += 2.0 * math.pi * freq / SR
        env = math.exp(-t / 0.13)
        click = 0.18 * math.exp(-t / 0.006) * math.sin(2.0 * math.pi * 1200.0 * t)
        val = vel * (math.sin(phase) * env + click)
        left[s0 + i] += val * 0.72
        right[s0 + i] += val * 0.72


def add_snare(left, right, start_s, rng, vel=0.45):
    s0 = int(start_s * SR)
    n = min(len(left) - s0, int(0.18 * SR))
    for i in range(n):
        t = i / SR
        tone = 0.42 * math.exp(-t / 0.045) * math.sin(2.0 * math.pi * 195.0 * t)
        noise = (rng.random() * 2.0 - 1.0) * math.exp(-t / 0.065)
        val = vel * (tone + 0.75 * noise)
        left[s0 + i] += val * 0.72
        right[s0 + i] += val * 0.70


def add_hat(left, right, start_s, rng, vel=0.14, open_hat=False, pan=0.15):
    s0 = int(start_s * SR)
    decay = 0.14 if open_hat else 0.032
    n = min(len(left) - s0, int(decay * 5.0 * SR))
    gl, gr = pan_gains(pan)
    prev = 0.0
    for i in range(n):
        t = i / SR
        white = rng.random() * 2.0 - 1.0
        hp = white - prev  # quick high-pass
        prev = white * 0.9
        val = vel * math.exp(-t / decay) * hp
        left[s0 + i] += val * gl
        right[s0 + i] += val * gr


def scale_to_target(left, right, target_rms_db=None, max_peak_db=-1.0):
    """Normalize stereo buffer to target RMS while enforcing peak ceiling."""
    n = len(left)
    rms = math.sqrt(sum((l * l + r * r) * 0.5 for l, r in zip(left, right)) / max(1, n))
    peak = max(max(abs(s) for s in left), max(abs(s) for s in right), 1e-9)
    max_peak = 10.0 ** (max_peak_db / 20.0)
    if target_rms_db is not None:
        gain = (10.0 ** (target_rms_db / 20.0)) / max(rms, 1e-9)
        if peak * gain > max_peak:
            gain = max_peak / peak
    else:
        gain = max_peak / peak
    return [l * gain for l in left], [r * gain for r in right]


def add_vinyl_hiss(left, right, rng, level=0.00045):
    for i in range(len(left)):
        n1 = (rng.random() * 2.0 - 1.0) * level
        n2 = (rng.random() * 2.0 - 1.0) * level
        # occasional subtle soft crackle
        if rng.random() < 0.00009:
            pop = (rng.random() * 2.0 - 1.0) * level * 9.0
            n1 += pop
            n2 += pop * 0.8
        left[i] += n1
        right[i] += n2


def write_mp3(out_path: Path, left, right, bitrate="128k"):
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        wav_path = Path(tmp.name)
    try:
        data = bytearray()
        for l, r in zip(left, right):
            cl = max(-1.0, min(1.0, l))
            cr = max(-1.0, min(1.0, r))
            data += struct.pack("<hh", int(cl * 32767), int(cr * 32767))
        with wave.open(str(wav_path), "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes(bytes(data))
        subprocess.run(
            [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(wav_path),
                "-codec:a", "libmp3lame",
                "-b:a", bitrate,
                "-ar", str(SR),
                "-ac", "2",
                str(out_path),
            ],
            check=True,
        )
    finally:
        wav_path.unlink(missing_ok=True)
    rms = math.sqrt(sum((l * l + r * r) * 0.5 for l, r in zip(left, right)) / max(1, len(left)))
    peak = max(max(abs(s) for s in left), max(abs(s) for s in right), 1e-9)
    print(f"{out_path.name}: {len(left)/SR:.1f}s rms={20*math.log10(rms):.1f} dBFS peak={20*math.log10(peak):.1f} dBFS size={out_path.stat().st_size//1024}KB")


def build_quiet_music():
    """Warm lo-fi electric piano + upright bass + soft brush hat (-30 dBFS RMS)."""
    rng = random.Random(101)
    bpm = 82.0
    beat = 60.0 / bpm
    bar = beat * 4.0
    chords = [
        ([53, 57, 60, 64, 67], 41),  # Fmaj9
        ([52, 55, 59, 62, 67], 40),  # Em7
        ([50, 53, 57, 60, 64], 38),  # Dm9
        ([48, 52, 55, 59, 62], 36),  # Cmaj9
    ]
    total_bars = 8
    left, right = make_stereo(total_bars * bar + 0.8)
    for b in range(total_bars):
        voicing, bass_m = chords[b % len(chords)]
        t0 = b * bar
        add_epiano_chord(left, right, t0, bar * 0.92, voicing, vel=0.58, pan=-0.12 if b % 2 == 0 else 0.12)
        add_bass_note(left, right, t0, beat * 2.4, bass_m, vel=0.45)
        add_bass_note(left, right, t0 + beat * 2.5, beat * 1.4, bass_m + 7, vel=0.30)
        # gentle top shimmer notes
        add_pluck(left, right, t0 + beat * 1.5, voicing[-1] + 12, vel=0.14, pan=0.38, decay_s=0.38)
        add_pluck(left, right, t0 + beat * 3.0, voicing[-2] + 12, vel=0.11, pan=-0.32, decay_s=0.34)
        for step in range(8):
            swing = 0.025 if step % 2 == 1 else 0.0
            add_hat(left, right, t0 + step * (beat * 0.5) + swing, rng, vel=0.065 if step % 2 == 0 else 0.04, pan=0.22 if step % 2 == 0 else -0.22)
        add_kick(left, right, t0, vel=0.38, pitch_start=120.0, pitch_end=48.0)
        add_kick(left, right, t0 + beat * 2.5, vel=0.26, pitch_start=110.0, pitch_end=46.0)
    left, right = add_soft_reverb(left, right, mix=0.20)
    lowpass_inplace(left, 6800.0)
    lowpass_inplace(right, 6800.0)
    add_vinyl_hiss(left, right, rng, level=0.0004)
    return scale_to_target(left, right, target_rms_db=-30.0, max_peak_db=-12.0)


def build_dynamic_music():
    """Soft verse (-32 dBFS) -> energetic chorus (-11 dBFS) -> soft outro (-32 dBFS)."""
    rng = random.Random(202)
    bpm = 112.0
    beat = 60.0 / bpm
    bar = beat * 4.0
    chords = [
        ([57, 60, 64, 67], 45),  # Am7
        ([53, 57, 60, 64], 41),  # Fmaj7
        ([48, 52, 55, 60], 36),  # C
        ([55, 59, 62, 67], 43),  # G
    ]
    # 4 bars quiet verse + 6 bars full chorus + 4 bars quiet outro = 14 bars (~30s)
    total_bars = 14
    left, right = make_stereo(total_bars * bar + 0.8)

    for b in range(total_bars):
        voicing, bass_m = chords[b % len(chords)]
        t0 = b * bar
        is_chorus = 4 <= b < 10
        if not is_chorus:
            add_epiano_chord(left, right, t0, bar * 0.94, voicing, vel=0.14, pan=0.0)
            add_pluck(left, right, t0 + beat * 1.0, voicing[2] + 12, vel=0.05, pan=-0.35, decay_s=0.35)
            add_pluck(left, right, t0 + beat * 3.0, voicing[3] + 12, vel=0.045, pan=0.35, decay_s=0.35)
            add_bass_note(left, right, t0, bar * 0.85, bass_m, vel=0.09)
        else:
            # Big loud chorus (roughly +20 dB louder than the verse!)
            add_epiano_chord(left, right, t0, beat * 1.85, voicing, vel=0.95, pan=-0.2)
            add_epiano_chord(left, right, t0 + beat * 2.0, beat * 1.85, voicing, vel=0.88, pan=0.2)
            for q in range(4):
                add_kick(left, right, t0 + q * beat, vel=1.05, pitch_start=168.0, pitch_end=46.0)
                if q in (1, 3):
                    add_snare(left, right, t0 + q * beat, rng, vel=0.72)
                add_bass_note(left, right, t0 + q * beat, beat * 0.72, bass_m + (12 if q == 3 else 0), vel=0.78)
            for e in range(8):
                add_hat(left, right, t0 + e * beat * 0.5, rng, vel=0.22 if e % 2 == 1 else 0.13, open_hat=(e == 7), pan=0.3 if e % 2 else -0.3)
                arp_midi = voicing[e % len(voicing)] + (12 if e >= 4 else 24)
                add_pluck(left, right, t0 + e * beat * 0.5, arp_midi, vel=0.38, pan=-0.55 if e % 2 == 0 else 0.55, decay_s=0.18)

    left, right = add_stereo_delay(left, right, delay_s=beat * 0.75, feedback=0.28, mix=0.16)
    left, right = add_soft_reverb(left, right, mix=0.14)
    return scale_to_target(left, right, target_rms_db=None, max_peak_db=-1.0)


def build_stereo_pingpong():
    """Hard-panned L/R marimba call-and-response for unmistakable Mono testing."""
    rng = random.Random(303)
    bpm = 108.0
    beat = 60.0 / bpm
    bar = beat * 4.0
    total_bars = 8
    left, right = make_stereo(total_bars * bar + 0.6)
    left_phrase = [64, 67, 71, 74]
    right_phrase = [76, 74, 71, 67]
    for b in range(total_bars):
        t0 = b * bar
        add_kick(left, right, t0, vel=0.45, pitch_start=135.0, pitch_end=48.0)
        add_kick(left, right, t0 + beat * 2.0, vel=0.38, pitch_start=135.0, pitch_end=48.0)
        add_bass_note(left, right, t0, bar * 0.9, 45 if b % 2 == 0 else 40, vel=0.28)
        for i in range(8):
            is_left = (i % 2 == 0)
            pan = -1.0 if is_left else 1.0
            midi = left_phrase[(i // 2) % len(left_phrase)] if is_left else right_phrase[(i // 2) % len(right_phrase)]
            if b % 4 >= 2:
                midi += 2
            add_pluck(left, right, t0 + i * beat * 0.5, midi, vel=0.68, pan=pan, decay_s=0.19)
            add_hat(left, right, t0 + i * beat * 0.5, rng, vel=0.10, pan=-pan)
    return scale_to_target(left, right, target_rms_db=-17.0, max_peak_db=-1.5)


def build_punchy_limiter():
    """Punchy electronic/funk groove with sharp transients for Boost + Limiter testing."""
    rng = random.Random(404)
    bpm = 120.0
    beat = 60.0 / bpm
    bar = beat * 4.0
    total_bars = 8
    left, right = make_stereo(total_bars * bar + 0.4)
    stabs = [
        ([57, 60, 64, 69], 45),
        ([57, 60, 64, 69], 45),
        ([53, 57, 60, 65], 41),
        ([55, 59, 62, 67], 43),
    ]
    for b in range(total_bars):
        voicing, bass_m = stabs[b % len(stabs)]
        t0 = b * bar
        for q in range(4):
            add_kick(left, right, t0 + q * beat, vel=1.15, pitch_start=185.0, pitch_end=44.0)
            if q in (1, 3):
                add_snare(left, right, t0 + q * beat, rng, vel=0.85)
            add_hat(left, right, t0 + (q + 0.5) * beat, rng, vel=0.25, open_hat=(q == 3), pan=0.28 if q % 2 else -0.28)
        # Syncopated bass + chord stabs
        for off_b, shift in [(0.0, 0), (0.75, 0), (1.5, 3), (2.25, 7), (3.0, 0), (3.5, 12)]:
            add_bass_note(left, right, t0 + off_b * beat, beat * 0.45, bass_m + shift, vel=0.62)
        for off_b in [0.5, 1.75, 3.0]:
            add_epiano_chord(left, right, t0 + off_b * beat, 0.22, voicing, vel=0.68, pan=0.35 if off_b < 2 else -0.35)
    left, right = add_soft_reverb(left, right, mix=0.10)
    return scale_to_target(left, right, target_rms_db=-13.5, max_peak_db=-1.0)


def build_quiet_fm_talk():
    """Late-night radio voice cadence over cozy warm chords (-33 dBFS RMS)."""
    rng = random.Random(505)
    dur_s = 20.0
    left, right = make_stereo(dur_s)
    # Cozy quiet background bed
    chords = [
        ([50, 53, 57, 60], 38),
        ([55, 59, 62, 65], 43),
        ([48, 52, 55, 59], 36),
        ([57, 60, 64, 67], 45),
    ]
    for ci in range(4):
        voicing, bass_m = chords[ci]
        add_epiano_chord(left, right, ci * 5.0, 4.8, voicing, vel=0.16, pan=0.0)
        add_bass_note(left, right, ci * 5.0, 4.2, bass_m, vel=0.12)

    # Synthesized conversational voice-like cadence (formant-filtered glottal pulse)
    # alternating spoken phrases and natural pauses.
    phrases = [
        (0.4, 3.0),
        (4.1, 2.6),
        (7.5, 3.4),
        (11.6, 2.9),
        (15.2, 3.8),
    ]
    formants = [(520.0, 0.55), (1050.0, 0.30), (2450.0, 0.14)]
    for start_s, p_dur in phrases:
        t_cur = start_s
        while t_cur < start_s + p_dur - 0.1:
            syl_dur = rng.uniform(0.11, 0.23)
            gap_dur = rng.uniform(0.02, 0.09)
            if t_cur + syl_dur > start_s + p_dur:
                break
            f0_start = rng.uniform(118.0, 156.0)
            f0_end = f0_start * rng.uniform(0.84, 1.12)
            s0 = int(t_cur * SR)
            n = min(len(left) - s0, int(syl_dur * SR))
            phase = 0.0
            f_shift = rng.uniform(0.82, 1.18)
            for i in range(n):
                u = i / max(1, n)
                env = math.sin(math.pi * u) ** 0.75
                f0 = f0_start + (f0_end - f0_start) * u
                phase += 2.0 * math.pi * f0 / SR
                # warm chesty glottal tone + simple vowel formant resonances
                sig = 0.45 * math.sin(phase)
                for ff, amp in formants:
                    sig += amp * math.sin(phase * max(1, round((ff * f_shift) / f0)))
                breath = (rng.random() * 2.0 - 1.0) * 0.06
                val = 0.52 * env * (sig * 0.45 + breath)
                left[s0 + i] += val * 0.71
                right[s0 + i] += val * 0.71
            t_cur += syl_dur + gap_dur

    lowpass_inplace(left, 4800.0)
    lowpass_inplace(right, 4800.0)
    add_vinyl_hiss(left, right, rng, level=0.00055)
    return scale_to_target(left, right, target_rms_db=-33.0, max_peak_db=-16.0)


def main():
    if not shutil.which("ffmpeg"):
        raise SystemExit("ffmpeg is required to encode MP3 samples.")
    SAMPLES_DIR.mkdir(parents=True, exist_ok=True)
    # quiet-fm-talk.mp3 is intentionally kept as the original quiet spoken
    # dialogue (-33.1 dBFS mean) so users can test boosting to max volume.
    jobs = [
        ("quiet-music.mp3", build_quiet_music, "128k"),
        ("dynamic-music.mp3", build_dynamic_music, "128k"),
        ("stereo-pingpong.mp3", build_stereo_pingpong, "128k"),
        ("punchy-limiter.mp3", build_punchy_limiter, "128k"),
    ]
    for name, fn, bitrate in jobs:
        left, right = fn()
        write_mp3(SAMPLES_DIR / name, left, right, bitrate=bitrate)


if __name__ == "__main__":
    main()
