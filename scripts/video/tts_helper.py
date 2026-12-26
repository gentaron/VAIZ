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


def voicevox(text: str, output: str) -> bool:
    """Opt-in local VOICEVOX, no internet fallback or automatic downloads."""
    from urllib.request import build_opener, ProxyHandler, HTTPRedirectHandler, Request
    from urllib.parse import urlencode

    if os.environ.get("VAIZ_VOICE_LICENSE_APPROVED") != "1":
        raise ValueError("Review engine, speaker and commercial output terms first")
    speaker = os.environ.get("VAIZ_VOICEVOX_SPEAKER", "")
    if not speaker.isascii() or not speaker.isdigit() or len(speaker) > 6:
        raise ValueError("Explicit numeric VAIZ_VOICEVOX_SPEAKER required")

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    opener = build_opener(ProxyHandler({}), NoRedirect())
    base = "http://127.0.0.1:50021"
    query = urlencode({"text": text, "speaker": speaker})
    with opener.open(Request(base + "/audio_query?" + query, data=b"", method="POST"), timeout=30) as response:
        raw = response.read(2_000_001)
    if len(raw) > 2_000_000:
        raise ValueError("audio query too large")
    params = json.loads(raw)
    params["outputSamplingRate"] = SAMPLE_RATE
    params["outputStereo"] = False
    with opener.open(Request(base + "/synthesis?" + urlencode({"speaker": speaker}),
                             data=json.dumps(params).encode(),
                             headers={"Content-Type": "application/json"}, method="POST"),
                     timeout=120) as response:
        wav = response.read(32_000_001)
    if not wav or len(wav) > 32_000_000:
        raise ValueError("invalid WAV length")
    with tempfile.TemporaryDirectory() as tmp:
        raw_path = os.path.join(tmp, "raw.wav")
        with open(raw_path, "wb") as stream:
            stream.write(wav)
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", raw_path,
                        "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", output],
                       check=True, timeout=120)
    return wav_duration(output) > 0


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

    backend = os.environ.get('VAIZ_TTS_BACKEND', 'edge-tts')
    if backend == 'voicevox':
        if not voicevox(text, args.output):
            raise RuntimeError('Local VOICEVOX failed; no external fallback')
        print(f'{wav_duration(args.output):.3f}')
        return
    if backend != 'edge-tts':
        raise ValueError('Unknown TTS backend')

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
