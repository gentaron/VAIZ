#!/usr/bin/env python3
"""
VAIZ TTS Helper — edge-tts で日本語ナレーションを WAV 化する。

Usage:
  python3 scripts/video/tts_helper.py --text "..." --output out/audio/0.wav
  # WAV を書き出し、実測秒数を stdout に 1 行だけ出力する

なぜ Kokoro ではなく edge-tts か:
  Kokoro v0.19 は英語専用モデルで、日本語の音素化ができない。
  日本語対応の Kokoro v1.0 は misaki[ja] (fugashi / unidic / pyopenjtalk) を
  必要とし、CI で毎回 300MB 超を入れることになる。
  edge-tts は追加モデル不要・APIキー不要・日本語ネイティブ音声なので、
  「完全無料 + CI で軽い」という制約にはこちらが合う。
"""

import argparse
import json
import os
import asyncio
import subprocess
import sys
import tempfile
import wave

DEFAULT_VOICE = os.environ.get("TTS_VOICE", "ja-JP-NanamiNeural")
DEFAULT_RATE = os.environ.get("TTS_RATE", "+0%")
# edge-tts (aiohttp) は自前で DNS を引くので HTTPS_PROXY を見ない。
# プロキシ越しの環境でだけ --proxy を渡したいので、専用の変数で受ける。
# CI (GitHub Actions) では未設定 = 直結なので何も変わらない。
TTS_PROXY = os.environ.get("TTS_PROXY", "")
SAMPLE_RATE = 24000
MAX_ATTEMPTS = 3


def log(msg: str) -> None:
    """stdout は秒数専用なので、ログは必ず stderr に出す。"""
    print(msg, file=sys.stderr)


def tail(text: str, lines: int = 3, limit: int = 400) -> str:
    """例外の原因は traceback の末尾にあるので、先頭ではなく末尾を残す。"""
    kept = [ln for ln in (text or "").strip().splitlines() if ln.strip()][-lines:]
    return " | ".join(ln.strip() for ln in kept)[-limit:]


def wav_duration(filepath: str) -> float:
    """WAV ヘッダから実尺を読む。読めなければ ffprobe にフォールバック。"""
    try:
        with wave.open(filepath, "rb") as wf:
            return wf.getnframes() / float(wf.getframerate())
    except Exception:
        try:
            r = subprocess.run(
                ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", filepath],
                capture_output=True,
                text=True,
                timeout=30,
            )
            return float(json.loads(r.stdout)["format"]["duration"])
        except Exception:
            return 0.0


async def _stream(text: str, voice: str, rate: str, mp3_path: str) -> list:
    """edge-tts の Python API で MP3 を書き、語ごとの境界（WordBoundary）を集める。

    境界は «その語が音声のどこで発音されたか» の実測値（100ns 単位）。
    字幕を推定（モーラ数）ではなく実際の発話に合わせるために使う。
    """
    import edge_tts  # 遅延 import: ensureDeps が入れる前に読み込まない

    kwargs = {"rate": rate, "boundary": "WordBoundary"}
    if TTS_PROXY:
        kwargs["proxy"] = TTS_PROXY
    words = []
    comm = edge_tts.Communicate(text, voice, **kwargs)
    with open(mp3_path, "wb") as f:
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                f.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                start = chunk["offset"] / 1e7
                words.append(
                    {
                        "text": chunk["text"],
                        "start": round(start, 4),
                        "end": round(start + chunk["duration"] / 1e7, 4),
                    }
                )
    return words


def synthesize(text: str, voice: str, rate: str, output: str, words_path: str = "") -> bool:
    """edge-tts で MP3 を作り、ffmpeg で 24kHz mono PCM WAV に変換する。

    edge-tts の出力は MP3 なので、ここで必ず本物の WAV に変換しておく
    (render.mjs が WAV を前提にしている)。MP3→WAV は先頭を削らないので、
    語の境界の時刻は WAV の時刻としてそのまま使える。
    """
    with tempfile.TemporaryDirectory() as tmp:
        mp3_path = os.path.join(tmp, "speech.mp3")

        try:
            words = asyncio.run(_stream(text, voice, rate, mp3_path))
        except Exception as e:  # noqa: BLE001 — ネットワーク断も含めて再試行に回す
            log(f"  [edge-tts] {type(e).__name__}: {tail(str(e))}")
            return False
        if not os.path.exists(mp3_path) or os.path.getsize(mp3_path) == 0:
            log("  [edge-tts] produced an empty file")
            return False

        conv = subprocess.run(
            [
                "ffmpeg", "-y", "-loglevel", "error",
                "-i", mp3_path,
                "-ac", "1",
                "-ar", str(SAMPLE_RATE),
                "-c:a", "pcm_s16le",
                output,
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if conv.returncode != 0:
            log(f"  [ffmpeg] mp3->wav failed: {tail(conv.stderr)}")
            return False

    ok = os.path.exists(output) and os.path.getsize(output) > 0
    if ok and words_path:
        # 境界が取れなかったら空の配列を書く（字幕は推定の配分に戻る）
        with open(words_path, "w", encoding="utf-8") as f:
            json.dump(words, f, ensure_ascii=False)
    return ok


def main():
    parser = argparse.ArgumentParser(description="VAIZ TTS Helper")
    parser.add_argument("--text", required=True, help="Japanese narration text")
    parser.add_argument("--output", required=True, help="Output WAV path")
    parser.add_argument("--voice", default=DEFAULT_VOICE)
    parser.add_argument("--rate", default=DEFAULT_RATE)
    parser.add_argument("--words", default="", help="語ごとの発話時刻を書き出す JSON のパス（任意）")
    args = parser.parse_args()

    text = " ".join(args.text.split())
    if not text:
        log("ERROR: empty narration text")
        sys.exit(1)

    os.makedirs(os.path.dirname(args.output) or ".", exist_ok=True)

    for attempt in range(1, MAX_ATTEMPTS + 1):
        if synthesize(text, args.voice, args.rate, args.output, args.words):
            break
        if attempt < MAX_ATTEMPTS:
            wait = 2 ** attempt
            log(f"  [tts] attempt {attempt} failed, retrying in {wait}s...")
            import time

            time.sleep(wait)
    else:
        log("ERROR: edge-tts failed after all attempts")
        sys.exit(1)

    duration = wav_duration(args.output)
    if duration <= 0:
        log(f"ERROR: could not determine duration of {args.output}")
        sys.exit(1)

    # stdout に出すのは秒数だけ (呼び出し側がパースする)
    print(f"{duration:.3f}")


if __name__ == "__main__":
    main()
