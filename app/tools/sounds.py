"""Write the app's warning sounds into res/audio/ as 16 kHz mono 16-bit WAV.

Each sound is a few short sine beeps with soft edges (no clicks). Run from app/:
    python3 tools/sounds.py
"""
import math
import os
import struct
import wave

RATE = 16000

# name: [(frequency Hz or 0 for silence, milliseconds), ...]
SOUNDS = {
    "camera": [(880, 140), (0, 60), (1320, 180)],                  # camera ahead
    "near": [(1320, 90), (0, 50), (1320, 90), (0, 50), (1320, 90)],  # camera close
    "over": [(1000, 120), (700, 120), (1000, 120), (700, 120)],      # over the limit
    "police": [(600, 160), (900, 160), (600, 160), (900, 160)],
    "ok": [(1500, 90)],
    "listen": [(1000, 70)],
    "error": [(400, 220)],
}


def render(parts, volume=0.6):
    frames = []
    for freq, ms in parts:
        n = int(RATE * ms / 1000)
        fade = min(n // 4, int(RATE * 0.008))
        for i in range(n):
            if not freq:
                frames.append(0)
                continue
            env = min(1.0, i / fade if fade else 1, (n - i) / fade if fade else 1)
            frames.append(int(32767 * volume * env * math.sin(2 * math.pi * freq * i / RATE)))
    return struct.pack(f"<{len(frames)}h", *frames)


def main():
    out = os.path.join(os.path.dirname(__file__), "..", "res", "audio")
    os.makedirs(out, exist_ok=True)
    for name, parts in SOUNDS.items():
        with wave.open(os.path.join(out, f"{name}.wav"), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(render(parts))
    print("wrote", ", ".join(SOUNDS))


if __name__ == "__main__":
    main()
