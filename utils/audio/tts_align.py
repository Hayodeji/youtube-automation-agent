#!/usr/bin/env python3
"""
Free Neural TTS & Word/Sentence Timestamp Alignment (adapted from doorlessai/explainer-video, MIT).
Primary: edge-tts (zero API key, neural voices + exact WordBoundary cues -> captions.json + .srt).
"""

import argparse
import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile

DEFAULT_VOICES = {
    "en": "en-US-ChristopherNeural",
    "en-female": "en-US-AriaNeural",
    "zh": "zh-CN-YunxiNeural",
    "zh-female": "zh-CN-XiaoxiaoNeural",
}


def resolve_ffmpeg(explicit: str = None) -> str:
    return explicit or os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"


def probe_duration(media_path: str, ffmpeg_bin: str) -> float:
    proc = subprocess.run([ffmpeg_bin, "-i", media_path], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", proc.stderr or "")
    if m:
        return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    return 0.0


def format_srt_time(sec: float) -> str:
    ms_total = max(0, int(round(sec * 1000)))
    hrs = ms_total // 3600000
    rem = ms_total % 3600000
    mins = rem // 60000
    rem %= 60000
    secs = rem // 1000
    ms = rem % 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"


def write_srt(cues: list, srt_path: str):
    lines = []
    for idx, c in enumerate(cues, 1):
        lines.append(str(idx))
        lines.append(f"{format_srt_time(c['start'])} --> {format_srt_time(c['end'])}")
        lines.append(c["text"])
        lines.append("")
    with open(srt_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))


async def synthesize_edge_tts(text: str, voice: str, rate: str, out_mp3: str):
    import edge_tts

    communicate = edge_tts.Communicate(text, voice=voice, rate=rate, boundary="WordBoundary")
    words = []
    sentences = []
    with open(out_mp3, "wb") as audio_f:
        async for chunk in communicate.stream():
            ctype = chunk.get("type")
            if ctype == "audio":
                audio_f.write(chunk["data"])
            elif ctype == "WordBoundary":
                offset_s = chunk["offset"] / 10_000_000.0
                dur_s = chunk["duration"] / 10_000_000.0
                words.append({"text": chunk["text"], "start": round(offset_s, 3), "end": round(offset_s + dur_s, 3)})
            elif ctype == "SentenceBoundary":
                offset_s = chunk["offset"] / 10_000_000.0
                dur_s = chunk["duration"] / 10_000_000.0
                sentences.append({"text": chunk["text"], "start": round(offset_s, 3), "end": round(offset_s + dur_s, 3)})
    return words, sentences


def group_words_to_cues(words: list, max_words: int = 7) -> list:
    if not words:
        return []
    cues = []
    buf = []
    for w in words:
        buf.append(w)
        punct = w["text"].endswith((".", "!", "?", ",", ";", ":", "。", "！", "？"))
        if len(buf) >= max_words or (punct and len(buf) >= 3):
            cues.append({
                "start": buf[0]["start"],
                "end": max(buf[-1]["end"], round(buf[0]["start"] + 0.45, 3)),
                "text": " ".join(x["text"] for x in buf),
                "words": buf[:],
            })
            buf.clear()
    if buf:
        cues.append({
            "start": buf[0]["start"],
            "end": max(buf[-1]["end"], round(buf[0]["start"] + 0.45, 3)),
            "text": " ".join(x["text"] for x in buf),
            "words": buf[:],
        })
    return cues


def generate_voiceover(text: str, out_audio: str, out_json: str = None, out_srt: str = None, lang: str = "en", voice: str = None, rate: str = "+0%", ffmpeg_bin: str = None) -> dict:
    ff = resolve_ffmpeg(ffmpeg_bin)
    chosen_voice = voice or DEFAULT_VOICES.get(lang, DEFAULT_VOICES["en"])
    os.makedirs(os.path.dirname(os.path.abspath(out_audio)), exist_ok=True)

    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tf:
        tmp_mp3 = tf.name
    try:
        words, sentences = asyncio.run(synthesize_edge_tts(text, chosen_voice, rate, tmp_mp3))
        if not os.path.exists(tmp_mp3) or os.path.getsize(tmp_mp3) <= 512:
            raise RuntimeError("Empty edge-tts stream")
        ext = os.path.splitext(out_audio)[1].lower()
        if ext == ".mp3":
            shutil.copyfile(tmp_mp3, out_audio)
        else:
            subprocess.run([ff, "-y", "-i", tmp_mp3, "-ar", "48000", "-ac", "2", out_audio], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        dur = probe_duration(out_audio, ff)
        cues = group_words_to_cues(words) if words else sentences
    finally:
        if os.path.exists(tmp_mp3):
            os.unlink(tmp_mp3)

    payload = {
        "engine": "edge-tts",
        "voice": chosen_voice,
        "duration": round(dur, 3),
        "cues": cues,
        "words": words,
    }
    if out_json:
        with open(out_json, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)
    if out_srt and cues:
        write_srt(cues, out_srt)
    return payload


def main():
    p = argparse.ArgumentParser(description="Generate neural edge-tts voiceover + word-aligned cues")
    p.add_argument("--text")
    p.add_argument("--script-file")
    p.add_argument("--lang", default="en")
    p.add_argument("--voice", default=None)
    p.add_argument("--rate", default="+0%")
    p.add_argument("--ffmpeg-bin", default=None)
    p.add_argument("--out-audio", required=True)
    p.add_argument("--out-json", default=None)
    p.add_argument("--out-srt", default=None)
    args = p.parse_args()

    text = args.text
    if args.script_file:
        with open(args.script_file, "r", encoding="utf-8") as f:
            text = f.read().strip()
    if not text:
        raise SystemExit("Provide --text or --script-file")

    res = generate_voiceover(
        text=text,
        out_audio=args.out_audio,
        out_json=args.out_json,
        out_srt=args.out_srt,
        lang=args.lang,
        voice=args.voice,
        rate=args.rate,
        ffmpeg_bin=args.ffmpeg_bin,
    )
    print(json.dumps({"ok": True, "engine": res["engine"], "duration": res["duration"], "cues": len(res["cues"]), "words": len(res["words"])}))


if __name__ == "__main__":
    main()

