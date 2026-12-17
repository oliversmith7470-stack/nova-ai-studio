#!/usr/bin/env python3
"""NOVA video-as-code local/CI render: FFmpeg motion-graphics proof.
Original code. Deterministic scenes, captions, synth audio. Not photoreal."""
import argparse, subprocess, math, wave, struct, os, tempfile

SCENES = [
    ("VIDEO AS CODE", "Remotion - Manim - HyperFrames - MoviePy"),
    ("EMOTION > BODY", "Reality Intelligence directs behaviour"),
    ("CAMERA > PHYSICS", "Motion graphics today, photoreal gated"),
    ("NOVA MOTION", "Free-first. Honest limits. MP4 out."),
]

def audio(path, dur=12.0, sr=44100):
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        frames = b""
        for i in range(int(sr * dur)):
            t = i / sr
            chord = [220, 261.63, 329.63][int(t // 3) % 3]
            v = 0.18 * math.sin(2 * math.pi * chord * t) + 0.08 * math.sin(2 * math.pi * chord * 2 * t)
            frames += struct.pack("<h", int(max(-1, min(1, v)) * 32767))
        w.writeframes(frames)

def esc(s):
    return s.replace("\\", "").replace(":", "\\:").replace("'", "").replace("%", "\\%")

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", default="rendered-video.mp4")
    a = ap.parse_args()
    with tempfile.TemporaryDirectory() as td:
        wav = os.path.join(td, "a.wav"); audio(wav)
        filters = []
        for i, (title, sub) in enumerate(SCENES):
            st, en = i * 3, (i + 1) * 3
            filters.append(
                f"drawtext=text='{esc(title)}':fontsize=64:fontcolor=white:x=(w-text_w)/2:"
                f"y=(h-text_h)/2-40:enable='between(t,{st},{en})':alpha='if(lt(t,{st}+0.5),(t-{st})/0.5,1)'")
            filters.append(
                f"drawtext=text='{esc(sub)}':fontsize=30:fontcolor=0xcfc6ff:x=(w-text_w)/2:"
                f"y=(h-text_h)/2+50:enable='between(t,{st},{en})'")
        vf = ",".join(filters)
        cmd = ["ffmpeg", "-y", "-f", "lavfi", "-i",
               "gradients=s=960x540:c0=0x120826:c1=0x3b1470:c2=0x0b0618:c3=0x6d28d9:d=12:r=24",
               "-i", wav, "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-shortest", a.out]
        subprocess.run(cmd, check=True)
    print(a.out)

if __name__ == "__main__":
    main()
