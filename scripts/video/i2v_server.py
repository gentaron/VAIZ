#!/usr/bin/env python3
"""
VAIZ — 自前 GPU の image-to-video サーバ（motion.mjs の provider "local"）

ZeroGPU の無料枠は 1 日数分しかない。box に GPU があるなら、ここを立てれば
全シーンを毎日・無制限・最高画質で動かせる（電気代以外は無料）。

モデル: Wan-AI/Wan2.2-TI2V-5B-Diffusers（Apache-2.0）
  - 704x1280（縦）/ 24fps / 1 本最大 121 フレーム（約 5 秒）
  - VRAM 24GB（RTX 4090 / 3090）でそのまま、16GB なら --offload で動く

使い方（box 側）:
  pip install torch --index-url https://download.pytorch.org/whl/cu124
  pip install "diffusers>=0.35" transformers accelerate ftfy imageio imageio-ffmpeg pillow
  python scripts/video/i2v_server.py --port 8188 [--offload]

  ワークフロー側はリポジトリ変数 VAIZ_I2V_URL=http://127.0.0.1:8188 を入れるだけ。
  （セルフホストランナーと同じ box なら 127.0.0.1 のままでよい）

契約（motion.mjs の localRunner と対）:
  GET  /health   → {"ok": true, "model": "..."}
  POST /generate  JSON {image_b64, prompt, negative_prompt, seconds, seed, width, height}
                 → 200 video/mp4 の生バイト（ヘッダ X-VAIZ-Model にモデル名）
                 → 4xx 入力の誤り / 5xx 生成の失敗（本文に理由）

外に開かない: 既定で 127.0.0.1 にだけ bind する。GPU を他人に使わせる口になるため。
"""

import argparse
import base64
import io
import json
import os
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

MODEL_ID = os.environ.get("VAIZ_I2V_MODEL", "Wan-AI/Wan2.2-TI2V-5B-Diffusers")
FPS = 24
MAX_FRAMES = 121  # 4k+1。約 5 秒
MAX_BODY = 32 * 1024 * 1024

_pipe = None
_lock = threading.Lock()  # GPU は 1 枚。同時に来たら順番に捌く


def load_pipeline(offload: bool):
    import torch
    from diffusers import AutoencoderKLWan, WanImageToVideoPipeline

    # VAE は fp32 のまま（bf16 にすると色が転ぶ。公式の用例どおり）
    vae = AutoencoderKLWan.from_pretrained(MODEL_ID, subfolder="vae", torch_dtype=torch.float32)
    pipe = WanImageToVideoPipeline.from_pretrained(MODEL_ID, vae=vae, torch_dtype=torch.bfloat16)
    if offload:
        pipe.enable_model_cpu_offload()
    else:
        pipe.to("cuda")
    return pipe


def frames_for(seconds: float) -> int:
    """秒 → 4k+1 のフレーム数（Wan の VAE は時間方向に 4 倍圧縮する）"""
    n = int(round(max(1.0, float(seconds)) * FPS))
    n = min(n, MAX_FRAMES)
    return max(17, (n - 1) // 4 * 4 + 1)


def fit_image(img, width: int, height: int):
    """縦横比を保ったまま覆うように拡大して中央を切る（歪ませない）"""
    from PIL import Image

    img = img.convert("RGB")
    scale = max(width / img.width, height / img.height)
    img = img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)
    left, top = (img.width - width) // 2, (img.height - height) // 2
    return img.crop((left, top, left + width, top + height))


def generate(req: dict) -> bytes:
    import torch
    from diffusers.utils import export_to_video
    from PIL import Image

    width = int(req.get("width") or 704)
    height = int(req.get("height") or 1280)
    if width % 32 or height % 32 or width * height > 1280 * 720:
        raise ValueError(f"unsupported size {width}x{height}（32 の倍数、720p 以内）")
    image = fit_image(Image.open(io.BytesIO(base64.b64decode(req["image_b64"]))), width, height)
    steps = int(os.environ.get("VAIZ_I2V_STEPS", "40"))

    with _lock:
        frames = _pipe(
            image=image,
            prompt=str(req.get("prompt") or ""),
            negative_prompt=str(req.get("negative_prompt") or ""),
            height=height,
            width=width,
            num_frames=frames_for(req.get("seconds") or 5),
            num_inference_steps=steps,
            guidance_scale=5.0,
            generator=torch.Generator(device="cuda").manual_seed(int(req.get("seed") or 42)),
        ).frames[0]

    with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as fh:
        path = fh.name
    try:
        export_to_video(frames, path, fps=FPS)
        with open(path, "rb") as fh:
            return fh.read()
    finally:
        os.unlink(path)


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: bytes, ctype: str, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, json.dumps({"ok": True, "model": MODEL_ID}).encode(), "application/json")
        else:
            self._send(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path != "/generate":
            return self._send(404, b"not found", "text/plain")
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._send(413, b"body too large or empty", "text/plain")
        try:
            req = json.loads(self.rfile.read(length))
            if not req.get("image_b64"):
                raise ValueError("image_b64 is required")
        except Exception as exc:  # noqa: BLE001
            return self._send(400, f"bad request: {exc}".encode(), "text/plain")
        try:
            video = generate(req)
        except ValueError as exc:
            return self._send(400, str(exc).encode(), "text/plain")
        except Exception as exc:  # noqa: BLE001
            print(f"[i2v] generation failed: {exc!r}", file=sys.stderr, flush=True)
            return self._send(500, f"generation failed: {exc}".encode(), "text/plain")
        self._send(200, video, "video/mp4", {"X-VAIZ-Model": MODEL_ID})

    def log_message(self, fmt, *args):
        print(f"[i2v] {self.address_string()} {fmt % args}", flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8188)
    ap.add_argument("--offload", action="store_true", help="VRAM 16GB 級のとき。遅くなるが載る")
    args = ap.parse_args()

    global _pipe
    print(f"[i2v] loading {MODEL_ID} ...", flush=True)
    _pipe = load_pipeline(args.offload)
    print(f"[i2v] ready on http://{args.host}:{args.port}", flush=True)
    HTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
