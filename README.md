# VAIZ 動画制作手順

## 対象

企画票を入力し、画像、音声、動画を生成・検証する処理を収録します。個別の実行条件は以下の手順に従います。

Linear から企画を自動で取得し、テキスト→画像→音声→動画を経て GitHub Release に公開するパイプライン。追加課金 API は一切使わない。

## アーキテクチャ

```
Genesis Vault 
  │  記事を生成 → VE-009 Runa が動画ブリーフに変換
  │  → Linear に Todo + agent-ready で起票
  ▼
Linear Issue (agent-ready, Todo)
  │
  ▼ plan.mjs — Issue を claim して OpenRouter 無料モデルで動画プラン JSON 生成
  │  out/claim.json, out/plan.json
  ▼ images.mjs — Cloudflare Workers AI でシーン画像を生成（モデル階梯・スタイル統一）
  │  out/img/{0..N}.jpg + out/img/manifest.json
  ▼ tts.mjs — edge-tts で日本語音声生成
  │  out/audio/{0..N}.wav + out/timing.json
  ▼ motion.mjs — 画を AI 動画クリップにする（自前 GPU → HF ZeroGPU の Wan 2.2 / LTX-2.5）
  │  out/clips/{i}.mp4 + out/clips/manifest.json（動かせなかったシーンは Ken Burns へ）
  ▼ render.mjs — ffmpeg 1 パスで合成（AI クリップ or Ken Burns, xfade, 字幕カード, ラウドネス正規化）
  │  out/final.mp4, out/voice.wav, out/subtitles.ass
  ▼ qa.mjs — 出来上がりを測って公開可否を判定（不合格なら ここで止まる）
  │  out/qa.json
  ▼ publish.mjs — GitHub Release (draft) + Linear に動画本体を添付 → In Review
```

共通の処理は `scripts/video/lib/` に純粋関数として置いてある。
ffmpeg も API も触らないので、テストが実物を必要としない。

| lib | 役割 |
|-----|------|
| `text.mjs` | 日本語の分割（BudouX）・字幕カード・モーラによる尺推定 |
| `style.mjs` | スタイルバイブルと決定論的なシード（7 枚の画を 1 本に揃える） |
| `cf-image.mjs` | 画像モデルの階梯とニューロン見積り |
| `i2v.mjs` | 画を動かすプロバイダの階梯・無料枠の使い順・尺合わせ・失敗の分類 |
| `ffgraph.mjs` | 映像のフィルタグラフと ASS 字幕 |
| `audio.mjs` | ナレーションの整音・ラウドネス正規化・BGM のダッキング |
| `qa.mjs` | 品質ゲートの判定基準 |

Issue の供給元は 2 つあり、VAIZ から見ると区別がない。

| 供給元 | 起票 | 頻度 |
|--------|------|------|
| Genesis Vault の日次パイプライン | VE-009 Runa が公開記事から自動生成 | 毎日 11:30 UTC 前後 |
| 人間 | Linear で直接書く（GEN-6 / GEN-7 がその例） | 随時 |

どちらも「Todo + `agent-ready` + GEN-6/GEN-7 と同じ見出し構成」という
1 つの契約を満たしていればよく、`plan.mjs` は本文をそのまま企画素材として読む。
上流を増やしても VAIZ 側の変更は要らない。

手で書く場合は、本文に **「VAIZ の video-loop がこの本文をそのまま企画素材として読む」**
の 1 行を残しておくこと。Todo から拾うだけならこの行は無くても動くが、
Todo より先へ動かされた Issue の救済（後述）はこの印を目印にしている。

## 生成物の受け取り先

| 場所 | 中身 | 備考 |
|------|------|------|
| Linear Issue の添付 + コメント | final.mp4 本体 | その場で再生できる。通常はここ |
| GitHub Releases (draft) | final.mp4 | 書き込み権限のある人にのみ表示。Tags には出ない |
| Actions の Artifacts | `out/` 丸ごと | publish が失敗したときの回収用 |

draft release は権限のある人しか見られず Tags にも出ないため、`publish.mjs` は
動画ファイルの実体を Linear にもアップロードする。手順は 3 段階。

1. `fileUpload` ミューテーションで署名付き URL を発行
2. その URL へ PUT で生バイトを送る（Google Cloud Storage 直送）
3. `attachmentCreate` で `assetUrl` を Issue に紐付ける

署名付き URL の**有効期限は 60 秒**なので、発行したら即 PUT すること。返って
きたヘッダは 1 つでも欠けると 403 になるので全部そのまま送る。ヘッダの組み立てに
素のオブジェクトを使うと `Content-Type` と `content-type` が別キーになり
content-type が二重に飛ぶため、`Headers` で正規化している。
アップロード上限は 2GB。Linear 側が失敗しても Release は既にあるので中断しない。

## 入出力の契約 (疎結合設計)

各スクリプトは `out/` 配下のファイルだけで受け渡しする。これにより、将来 `render.mjs` を Veo / Runway 等に差し替える場合でも、`plan.json` + `img/` + `audio/` という入力契約を満たす任意のプロセスに置き換え可能。

| ファイル | 形式 | 生成元 | 消費先 |
|----------|------|--------|--------|
| `out/claim.json` | JSON `{id, identifier, title}` | plan.mjs (claim 直後) | notify-failure.mjs |
| `out/plan.json` | JSON | plan.mjs | images.mjs, tts.mjs, render.mjs, publish.mjs |
| `out/img/{i}.jpg` | JPEG / PNG / WebP (任意サイズ) | images.mjs | render.mjs |
| `out/img/manifest.json` | JSON `{model, style, seed, vertical, width, height, neurons}` | images.mjs | render.mjs, publish.mjs |
| `out/audio/{i}.wav` | WAV PCM 24kHz mono | tts.mjs | render.mjs |
| `out/timing.json` | JSON `[{index, file, duration}]` | tts.mjs | motion.mjs, render.mjs, qa.mjs |
| `out/clips/{i}.mp4` | 任意の動画（縦でも正方形でも、fps 不問） | motion.mjs | render.mjs |
| `out/clips/manifest.json` | JSON `{providers, scenes:[{index, file, provider, model, width, height, duration, fps} \| {index, fallback, reason}]}` | motion.mjs | render.mjs, qa.mjs |
| `out/voice.wav` | WAV PCM 48kHz mono（整音済みナレーション） | render.mjs | qa.mjs |
| `out/subtitles.ass` | ASS 字幕 | render.mjs | qa.mjs |
| `out/final.mp4` | H.264 High / yuv420p / 1080x1920 / 30fps / bt709 | render.mjs | qa.mjs, publish.mjs |
| `out/qa.json` | JSON `{pass, errors, warnings, findings, measurements}` | qa.mjs | publish.mjs |

`manifest.json` があるのは、render.mjs が «画が縦で来たか» を推測しないため。
モデルによって 1080x1920 が返るときと正方形が返るときがあり、
推測を外すと縦の画にさらにぼかし帯を足すか、正方形を全面に引き伸ばすことになる。

`claim.json` を `plan.json` より先に書くのは、プラン生成でコケたときにも「どの Issue を掴んでいたか」を失敗通知に伝えるため。

### plan.json スキーマ

```json
{
  "title": "動画のタイトル",
  "hook": "フック文",
  "scenes": [
    {
      "narration": "日本語のナレーションテキスト",
      "image_prompt": "English prompt for image generation",
      "motion_prompt": "What moves in that image (任意)",
      "seconds": 7
    }
  ],
  "hashtags": ["#tag1", "#tag2"],
  "_issue": { "id": "Linear Issue ID", "identifier": "GEN-123" }
}
```
- シーン数: 6〜8
- 合計秒数: 45〜60 が目標（35〜80 までは通す。実尺は TTS の実測値で決まるので `seconds` は目安）
- 各シーン秒数: 3〜15

## 尺の決まり方

`seconds` は使わず、`timing.json` の実測値だけでタイムラインを組む。字幕・音声・映像はすべてこの 1 つの計算結果を共有するので、ずれない。

```
clip[i] の尺       = 0.3s + narration[i] の実測尺 + 0.3s
clip[i] の開始位置 = clip[i-1] の開始位置 + clip[i-1] の尺 - 0.35s (xfade の重なり)
音声[i] の開始位置 = clip[i] の開始位置 + 0.3s
xfade の offset    = clip[i] の開始位置（同じ数列をそのまま使う）
字幕              = 音声[i] の区間を、カードごとにモーラ比で分配
```

字幕はシーンごとに 1 枚ではなく «読める単位» のカードに割る。
シーン全文（6 秒で 40 文字前後）を 1 枚に出すには文字を小さくするしかなく、
スマホ・片手・音声オフでは読み切れない。文節で割って 1 枚 2 行 x 11 文字に収めれば
80px まで上げられる。各カードの表示時間は、そのカードの推定モーラ数の比で
シーンの実測尺を割って決める（モーラ推定は edge-tts 実測に対して誤差 8% 程度）。

## 必要 Secrets

| Secret | 用途 | 取得先 |
|--------|------|--------|
| `LINEAR_API_KEY` | Linear から Issue を取得・更新 | Linear > Settings > API > Personal API keys |
| `OPENROUTER_API_KEY` | 無料モデルで動画プラン生成 | https://openrouter.ai/keys |
| `CF_ACCOUNT_ID` | Cloudflare Workers AI で画像生成 | Cloudflare Dashboard > Workers & Pages |
| `CF_API_TOKEN` | 同上 | Cloudflare Dashboard > My Profile > API Tokens |
| `HF_TOKEN` | 画を動かす（ZeroGPU の無料枠）。任意だが無いと匿名枠でほぼ動かない | https://huggingface.co/settings/tokens （Read 権限で足りる。無料アカウント可） |

`GITHUB_TOKEN` は Actions が自動で渡すので設定不要。

### 任意の環境変数 / Repository variables

| 変数 | 既定値 | 用途 |
|------|--------|------|
| `LINEAR_TEAM_KEY` | `GEN` | 対象の Linear チーム |
| `OPENROUTER_MODELS` | (なし) | カンマ区切り。指定すると最優先で試す |
| `TTS_VOICE` | `ja-JP-NanamiNeural` | edge-tts の音声（男性なら `ja-JP-KeitaNeural`） |
| `TTS_RATE` | `+0%` | 読み上げ速度（例 `+10%`） |
| `TTS_PROXY` | (なし) | edge-tts に渡すプロキシ。CI は直結なので不要 |
| `VAIZ_TTS_ENGINE` | `edge` | `irodori` で Irodori-TTS v5（演技タグ付きの日本語音声, HF ZeroGPU 無料枠, `HF_TOKEN`）。失敗したら全シーン edge-tts |
| `VAIZ_IRODORI_SEED` | `20260816` | Irodori で声を «作る» シード。変えると語り手の声が変わる |
| `VAIZ_IRODORI_SPACE` / `VAIZ_IRODORI_URL` | 公式デモ Space | 複製した Space、またはテスト用の偽サーバーに向ける |
| `CF_TEXT_MODEL` | (階梯) | カンマ区切り。OpenRouter 全滅時のフォールバックを上書きする |
| `CF_IMAGE_MODEL` | (階梯) | 画像モデルを 1 本に固定する |
| `VAIZ_TRY_NATIVE_VERTICAL` | `1` | `0` で未検証の縦生成モデルを試さない |
| `VAIZ_IMAGE_NEURONS` | `8000` | 画像に使ってよい 1 日のニューロン上限 |
| `VAIZ_CRF` | `20` | H.264 の品質。上げるとファイルが小さく・粗くなる |
| `VAIZ_BGM` | (なし) | `off` で `assets/bgm/` を無視する（合成の劇伴も入れない） |
| `VAIZ_SCORE` | `off` | `on` で、`assets/bgm/` が空のとき劇伴をその場で合成して敷く |
| `VAIZ_SFX` | `off` | `on` で、冒頭の一撃と繋ぎ目ごとの «シュッ» を薄く足す（沈めない） |
| `VAIZ_HERO_IMAGE` | `1` | `0` でフックの 1 枚を FLUX.2 klein 9B にしない |
| `VAIZ_IMAGE_CHECK` | `1` | `0` で生成画の視覚検品と描き直しをしない |
| `VAIZ_KARAOKE` | `on` | `off` で語ごとの塗り（カラオケ）を止める。時刻は実測のまま |
| `CF_API_BASE` | Cloudflare 本番 | テスト用に Workers AI の URL を差し替える（偽サーバー向け） |
| `VAIZ_FINISH` | `on` | `off` で仕上げ（deband・ビネット・フィルム粒子）を掛けない |
| `VAIZ_GRAIN` | `4` | フィルム粒子の強さ（0..10, 0 で無し） |
| `VAIZ_X264_PRESET` | `slow` | x264 の速さ。遅いほど同じビットレートで画が良い（`medium` で約 2 倍速） |
| `VAIZ_MORA_PER_SEC` | `6.85` | 発話速度。声や `TTS_RATE` を変えたら測り直す |
| `VAIZ_RUNNER` | `self-hosted` | `runs-on` のラベル。GitHub-hosted に戻すなら `ubuntu-latest` |
| `VAIZ_I2V_PROVIDERS` | `local,wan22,ltx25` | 画を動かすプロバイダの順。`off` で全シーン Ken Burns（以前の動画） |
| `VAIZ_I2V_URL` | (なし) | 自前 GPU の `i2v_server.py`。入れると `local` が最優先になる |
| `VAIZ_I2V_WAN_SPACE` / `VAIZ_I2V_LTX_SPACE` | 公式 Space | ZeroGPU Space の差し替え（同じ引数の複製 Space に向けるとき） |
| `VAIZ_MOTION_MAX_SCENES` | 全部 | 動かす最大シーン数（フック → 着地 → 中盤の順） |
| `VAIZ_MOTION_BUDGET_SEC` | `1500` | 画を動かす段に使ってよい秒数 |
| `VAIZ_MOTION_INTERP` | `mci` | AI クリップを 30fps に上げる方法（`mci` 動き補償 / `blend` / `none`） |

### モデルの選び方

無料モデルのスラッグは予告なく有料化されるので、一覧をハードコードしていない。
実行時に OpenRouter の `/api/v1/models`（認証不要）から拾う。

絞り方は 2 段階。

1. **使えるものだけ残す** — 入出力の単価がゼロで、テキスト «だけ» を出力するもの。
   無料枠には音楽生成モデル（`google/lyria-3-*`）も混ざっている。あれは
   `output_modalities` に `text` と `audio` の両方を持ち `context_length` が
   カタログ最大なので、「text を出せる」条件と「文脈長の降順」の両方を
   すり抜けて **毎回いちばん最初に呼ばれていた**。JSON を書けない相手に
   無料枠の呼び出しを使っていたことになる。
2. **JSON を守らせやすい順に並べる** — `structured_outputs` に対応していれば
   JSON Schema を強制できるので 1 回で通る。次が `response_format`（JSON モード）。
   どちらも無ければプロンプトで «JSON だけ出せ» と頼むしかない。
   並び順はこの能力が第一で、文脈長は同点のときの目安にしか使わない。

```
OPENROUTER_MODELS の指定  →  openrouter/free (オートルーター)
  →  実行時に見つけた無料モデル 上位6件（構造化出力に対応したものから）
  →  Cloudflare Workers AI の階梯
```

400 / 401 / 402 / 403 / 404 / 429 が返ったモデルは再試行せず次の候補へ送る
（そのキーでは何度叩いても同じなので）。これは OpenRouter と Workers AI の
両方に効く。以前は OpenRouter のエラーしか見ていなかったので、CF 側の 404 を
«一時的な失敗» と誤認して投げ直していた。

全滅した場合のみ Cloudflare Workers AI に落ちる。こちらも 1 本ではなく階梯で、
安い順に `granite-4.0-h-micro` → `llama-3.1-8b-instruct-fp8` → `qwen3-30b-a3b-fp8`。

**このフォールバックは既定で無効**（`VAIZ_ALLOW_CF_FALLBACK=1` で有効）。
テキスト生成も画像と同じ 1 日 10,000 neurons を食うので、黙って有効にすると
「企画は出たが画が作れない」に化けうるため。以前は有効にしても存在しない
モデル ID 1 本を指していて 404 で終わっていたが、そこは直してある。
CF は画像生成と同じ 1 日 10,000 neurons を食うので、あくまで最後の砦。

### 画像モデルの階梯

縦型動画なので 1080x1920 を直接出せるモデルが望ましい。無料枠（1 日 10,000
neurons）に収まるかで決まる。

| モデル | 1080x1920 1 枚 | 7 枚 | 判定 |
|--------|---------------|------|------|
| `flux-2-klein-4b` | 約 313 | 約 2,200 | 収まる（第一候補） |
| `flux-2-klein-9b` | 約 1,542 | 約 10,800 | 全枚は超える → **フックの 1 枚だけ**に使う |
| `leonardo/phoenix-1.0` | 約 6,610 | — | 論外 |
| `leonardo/lucid-origin` | 約 7,680 | — | 論外（1 日 1 枚） |
| `flux-1-schnell` (1024 正方) | 約 96 | 約 672 | 下限として常用 |

**主役の 1 枚。** 視聴維持を決めるのは最初の 1〜2 秒なので、フック（シーン 0）だけを
`flux-2-klein-9b` で描く。7 シーンなら 1,542 + 313 x 6 = 約 3,420 neurons で、
全部 4B の約 1.6 倍だが無料枠の 1/3 に収まる。9B が 400 などで断れば、その 1 枚は
黙って 4B に戻る（動画は止まらない）。`CF_IMAGE_MODEL` で固定したとき、
階梯の先頭が正方形の schnell に落ちたとき、`VAIZ_HERO_IMAGE=0` のときは使わない。

`flux-1-schnell` の入力スキーマは `{prompt, steps}` **だけ**で、width も height も
seed も negative_prompt も無い（2026-12 時点の公開スキーマで確認）。
つまり出力は正方形で、縦にするには render.mjs 側でぼかし帯を足すしかない。
あの letterbox は意匠ではなくモデルの制約の影。

`flux-2-klein` の公開入力スキーマは `{multipart: {body, contentType}}` までしか
書かれておらず、`body` のフィールド名が公開されていない（docs にも用例が無く、
docs 検索 API も空を返す）。そこで **推測したフィールド名で投げてみて、
400 が返ったらその場で階梯を下る**。400 はニューロンを消費しないので、
試す代償は 1 リクエスト分の時間だけ。Cloudflare が公開した日に推測が当たっていれば
自動で縦生成に上がり、外れていてもパイプラインは止まらない。
試させたくなければ `VAIZ_TRY_NATIVE_VERTICAL=0`。

### 7 枚の画を 1 本に見せる

シーンのプロンプトだけを投げると、7 枚が «別の映画の断片» になる。対策は 2 つ。

- **スタイルバイブル** — 全シーンに同じ «撮り方»（照明・レンズ・粒子・配色）を足す。
  `lib/style.mjs` に 6 種類あり、Linear の issue 識別子から決定論的に選ぶ。
  同じ issue を再実行すれば同じ画になり、日が変われば変わる。
- **同一シード** — シードを受け付けるモデルでは全シーンで同じ値を使う。
  拡散モデルは同じシードだと構図と配色の癖が揃う。

どのプリセットも「画の中に文字を描かせない」「縦構図で上下に余白を空ける」を
negative / positive の両方で指定している。AI 画像の文字は必ず崩れるし、
字幕と UI が乗る帯は絵の側で空けておく必要がある。

### 画を動かす（image-to-video, 無料のみ）

静止画 + Ken Burns は、どこまで整えても «スライドショー» に見える。
`motion.mjs` は各シーンの画を動画モデルに渡し、湯気が立つ・波が寄せる・
人が振り向く、といった «画そのものの動き» を作る。有料 API は使わない。

| 順 | プロバイダ | 中身 | 画 | 無料の上限 |
|----|-----------|------|----|-----------|
| 1 | `local` | 自前 GPU の `scripts/video/i2v_server.py`（Wan2.2 TI2V-5B） | 704x1280 / 24fps | 無制限（VRAM 24GB、`--offload` で 16GB） |
| 2 | `wan22` | HF ZeroGPU [`zerogpu-aoti/wan2-2-fp8da-aoti-faster`](https://huggingface.co/spaces/zerogpu-aoti/wan2-2-fp8da-aoti-faster)（Wan 2.2 14B I2V + Lightning） | 480x832 / 16fps | HF 無料アカウントの GPU 枠。5 秒 1 本で ~50 秒 |
| 3 | `ltx25` | HF ZeroGPU [`Lightricks/LTX-2.5`](https://huggingface.co/spaces/Lightricks/LTX-2.5)（公式, distilled 22B） | 832x1472 / 24fps | 同じ枠を wan22 の約 3 倍食う |

- **無料枠の使い順** — ZeroGPU の枠は 1 日数分しかなく、7 シーン全部を動かせない日がある。
  離脱を決める場所から使う: 冒頭（フック）→ 最後（着地）→ 中盤を頭から。
  枠切れ（`quota`）を受けたら HF の Space は全部その日は諦め、残りは Ken Burns。
- **呼ぶ前に契約を確かめる** — Space の `app.py` が引数を変えたら、`/gradio_api/info` の
  引数の数で気づいて «呼ばずに» 次へ（枠を 1 秒も使わない）。Space は環境変数で差し替えられる。
- **尺合わせ** — モデルは 1 本 5 秒前後、シーンは 6〜8 秒。最大 1.6 倍まで遅くし、
  `minterpolate`（動き補償）で 30fps の中間フレームを作り、それでも足りなければ最後のコマで止める。
- **色の範囲** — クリップはリミテッド、画像の経路はフルレンジの値で xfade に入る。
  クリップ側で値をフルレンジに広げ、範囲の «旗» だけ落として揃える（旗を残すと xfade が
  自前で変換を挟み、クリップだけ二重に圧縮される。実測 41/210 → 51/196）。
- **落ちない** — どのプロバイダも使えないシーンは `manifest.json` に理由付きで `fallback` と書かれ、
  render.mjs が Ken Burns で動かす。品質ゲートは «何本動いたか» を warn として Linear に残す。

`motion_prompt` はプランナーが書く «その画の中で何が動くか»（任意）。無ければ `image_prompt` から作る。
カメラの動き（寄り・引き・横移動・手持ち）はシーンごとに交互に足す。

### 音

ナレーションは放送の順序どおりに処理する。

```
ハイパス 85Hz → 軽い圧縮 (2.5:1) → ラウドネス正規化 (EBU R128, 2 パス) → リミッタ
```

TikTok / Reels / Shorts はいずれも -14 LUFS 前後に正規化して再生するので、
そこに合わせる。正規化は 2 パス（先に解析だけ走らせて測定値を渡す）にしてあり、
線形ゲインで効くので原音の抑揚が残る。

BGM は既定で入れていない。`assets/bgm/` に音楽ファイルを 1 つ置けば、
ナレーションを鍵にしたサイドチェインで沈めながら自動で敷く（理由は
`assets/bgm/README.md`）。

素材を置かずに音を足す手段も 2 つ持っている（どちらも既定は off、外部サービス無し・決定論的）:

- **`VAIZ_SCORE=on` — 合成の劇伴**（`lib/score.mjs`）。画のスタイルごとに調・旋法・テンポ・
  明るさを決め（夜景はエオリアンで暗く、図形は長調で速く、水墨は 5 音音階で疎に）、
  帯域制限ノコギリ波 2 本のデチューンのパッド + サブベース + 爪弾き + 簡易リバーブで組む。
  最初の和音はパッドだけ（フックの言葉を邪魔しない）、最後の和音で爪弾きが抜けて終わる。
  ナレーションの 20dB 下に敷き、喋っている間はさらに沈む。
- **`VAIZ_SFX=on` — 効果音**。冒頭に 110→38Hz へ落ちる «ドン»、繋ぎ目ごとに帯域通過ノイズを
  300→3200Hz へ掃く «シュッ»（頂点を xfade の真ん中に合わせ、左右に流す）。
  BGM と違ってサイドチェインを通さないので、喋りの途中の繋ぎ目でも聞こえる。

既定で off なのは、«聞かずに毎日届く音» に賭けない という判断を守るため。
`VAIZ_SCORE=on VAIZ_SFX=on bun run video:render` で 1 本作って耳で確かめ、
良ければ Repository variables に入れる。

### 仕上げ

字幕を焼く «前» に 3 つだけ掛ける（`VAIZ_FINISH=off` で外せる）:
`deband`（AI 画像の空やボケに出る階段を均す）、`vignette`（周辺をわずかに落として
目線を中央へ）、輝度だけの時間方向のフィルム粒子（静止画の Ken Burns と AI クリップの
質感の差を揃え、配信側の再圧縮でのバンディングも防ぐ）。エンコードは x264 `slow` +
`aq-mode=3`（暗部にビットを回す）。

### 研究ノートから取り込んだもの（2026-12）

動画づくりの道具を紹介している note の連載（ゆいまる / humble_bobcat51）で取り上げられた
OSS を読み、VAIZ の無料・無人という前提で効くところだけを移した。道具そのものは入れていない。

| 元の道具 | 何を借りたか | VAIZ での形 |
|---|---|---|
| [ffmpeg-skill](https://github.com/kajisho5/ffmpeg-skill)（[note](https://note.com/humble_bobcat51/n/n8212e4764592)） | 語ごとに光るカラオケ字幕、検証してから渡す、確認用の一覧 | edge-tts の WordBoundary（**実測の発話時刻**）で字幕カードの切り替えと `\kf` の塗りを合わせる。QA で `out/contact.png`（シーンごとの中央コマ） |
| [video-use](https://github.com/browser-use/video-use)（[note](https://note.com/humble_bobcat51/n/n7d2fdcce4c1a)） | カットごとに 30ms の音声フェード、カットを自分で見て評価する | ナレーションの各クリップの頭と尻に 30ms のフェード（プチノイズ除け） |
| [claude-video](https://github.com/bradautomates/claude-video)（[note](https://note.com/humble_bobcat51/n/n7734d67c9cd8)） | 機械に動画を «見せて» 判断させる | 生成画を Workers AI の視覚モデル（`llama-3.2-11b-vision`, 1 枚 ~20 neurons）で検品し、文字・透かし・破綻・低品質なら別シードで 1 回だけ描き直して良い方を残す |
| [Pixelle-Video](https://github.com/AIDC-AI/Pixelle-Video)（[note](https://note.com/humble_bobcat51/n/n152732824ecf)） | 企画→画→声→BGM→合成の全自動 | 既に同じ形。Edge-TTS を使う点も同じなので、語の時刻を取り出す方へ伸ばした |

| [Irodori-TTS v5](https://github.com/Aratako/Irodori-TTS)（[note](https://note.com/humble_bobcat51/n/n76c66fd4504f)） | 声を文章で設計し、本文中のタグで «演じさせる» 日本語 TTS（MIT） | `VAIZ_TTS_ENGINE=irodori`。公式デモ Space（ZeroGPU 無料枠）を呼ぶ。シーン 0 を voice caption + 固定シードで作り、以降はその音声を参照にクローンして声を揃える。冒頭は掴み・最後は背中を押す語り口のタグを付ける。1 シーンでも失敗したら全シーン edge-tts に戻す |

同じ連載から調べて **入れなかった** もの（理由つき）:

| 道具 | 理由 |
|---|---|
| Underdog Woof Japanese（CPU だけで動く 40MB の日本語 TTS） | 非商用ライセンス。収益化する発信には使えない |
| Haas-ja-v1.0（高速な日本語 ASR, Apache-2.0） | NVIDIA GPU + NeMo 前提。無料の CPU ランナーで動かない |
| ACE Music V1 Flash（ローカル作曲） | VRAM 8GB 以上、重みは独自ライセンス。自前 GPU がある人向け（今は合成劇伴で代替） |
| HyperFrames / raea / Remocn（コードで組むモーショングラフィックス） | 依存とレンダ時間が大きい。VAIZ の «画 + 字幕» の形では効きが小さい |
| ElevenLabs Scribe、Seedance、DomoAI など | 有料・従量課金 |

Irodori を既定にしていないのは、(1) 語ごとの発話時刻が返らないのでカラオケ字幕が推定配分に戻ること、
(2) 本物の Space をこの開発環境から呼べず（`*.hf.space` がネットワーク許可外）偽サーバーでしか通していないこと。
`VAIZ_TTS_ENGINE=irodori` で 1 本作って耳で比べ、良ければ Repository variables に入れる。

**カラオケ字幕**: 実測と字幕の文字が 1 文字でも合わないシーンは、従来のモーラ推定の配分に戻る
（`Captions timed to measured speech in X/N scenes` と出る）。塗りは «その語を発音している間» だけで、
句読点の息継ぎでは塗り終えた状態で待つ。

**視覚検品**: 失敗（API が落ちた・返答が読めない）は合格として扱う。検品のせいで動画が止まるのが一番悪い。
描き直しは予算（`VAIZ_IMAGE_NEURONS`）の範囲でだけ行い、それでも問題が残った画は QA の warn と
`out/qa.json` の `images` に残る。

## ローカル実行

```bash
bun install
bun run video:plan      # → out/claim.json, out/plan.json
bun run video:images    # → out/img/
bun run video:tts       # → out/audio/ + out/timing.json
bun run video:motion    # → out/clips/（任意。HF_TOKEN か VAIZ_I2V_URL があると画が動く）
bun run video:render    # → out/final.mp4, out/voice.wav, out/subtitles.ass
bun run video:qa        # → out/qa.json (不合格なら終了コード 1)
bun run video:publish   # → GitHub Release (draft)
```
各スクリプトは単体で実行可能。前段の `out/` ファイルが必要。ffmpeg / ffprobe と日本語フォント (`fonts-noto-cjk`) が要る。

> ffmpeg は ubuntu-24.04 のランナーイメージから外されているので、ワークフローで `apt-get install ffmpeg` している。ubuntu-22.04 時代のプリインストール前提ではもう動かない。

`images.mjs` は生成済みの `out/img/{i}.*` を読み飛ばすので、途中で落ちても再実行で続きから走る。

## 品質ゲート

`qa.mjs` は `out/final.mp4` を測り、公開してよい品質かを判定する。
error が 1 件でもあれば終了コード 1 を返し、ワークフローは publish に進まない。

これが要るのは、**このパイプラインの失敗がほとんど例外の形を取らない**から。

- zoompan の式が NaN になれば、真っ黒な動画が終了コード 0 で出る
- 音声の map を間違えれば、無音の動画が終了コード 0 で出る
- フォントが無ければ、字幕が豆腐 (□□□) の動画が終了コード 0 で出る
- ナレーションを詰め込みすぎれば、読めない速さの字幕が «正常に» 出る

どれも ffmpeg にとっては成功で、検査が無ければ publish.mjs が黙って Linear に添付する。
人間が気づくのは公開したあとになる。

| 判定 | 内容 | 水準 |
|------|------|------|
| 解像度 / 画素形式 / fps | 1080x1920 / yuv420p / 30 | error |
| 色の申告 | bt709（primaries / transfer / space） | warn |
| 音声ストリーム | 存在すること / 48kHz / 2ch / aac | error（存在）, warn（形式） |
| 尺 | `timing.json` の合計との差が 1.5s 以内 | error |
| 黒画面 | 連続 0.6s 以内（xfade より長ければ異常） | error |
| 無音 / クリップ | 最大音量が -50dB 超かつ 0dB 未満 | error |
| ラウドネス | -14 LUFS ± 2、True Peak | warn |
| 字幕 | 1 枚 0.9s 以上 / 2 行以内 / 幅 11 以内 / 豆腐が無い | error（幅・行数・豆腐）, warn（表示時間） |
| ファイルサイズ | 95MB 以下 | warn |
| 画の検品 | 描き直しても問題が残った画 | warn |

QA は判定と一緒に `out/contact.png`（シーンごとの中央コマを並べた一覧）を書く。人が 1 枚で全体を見るため。

警告は公開を止めないが `out/qa.json` に残り、publish.mjs が Linear のコメントに載せる。

### seed 多様性の評価（オフライン）

蒸留モデルで起きる seed 崩壊を、生成済みフレームから確認する。seed ごとにディレクトリを分けて置き、32x32 の色ヒストグラムから seed 間の平均類似度と共分散の固有値集中度を出す。

```bash
bun run video:diversity out/diversity
# out/diversity/<seed>/<frame>.{jpg,jpeg,png,webp}
```
ネットワーク・GPU・外部APIは使わない（画像の縮小にローカルの ffmpeg だけ使う）。崩壊の疑いがあるときは `warn` と終了コード 1 を返す。しきい値は初期値なので、実際の生成物に合わせて調整する。

## 企画ファイルから下書き動画を作る（Linear不要）

`infocollect`の`creative-brief` JSONを手元に保存し、`brief.goal`と`brief.audience`を埋めてから実行する。出典URLはHTTPSで指定する。**この経路は非公開です**。`out/`は実行前に空にしておく（既存ファイルがあればコマンドが停止する）。

```bash
bun run video:plan:brief brief.json  # out/plan.json。OpenRouterまたはCloudflareのテキストモデルを使う
bun run video:images                 # 画像生成にはCloudflareの認証情報が必要
bun run video:tts
bun run video:render                 # out/final.mp4
```
### PCに負荷をかけずGitHub Actionsで作る

レビューした`creative-brief` JSONをこの公開リポジトリの`briefs/名前.json`としてコミットし、Actionsの**VAIZ Brief Draft → Run workflow**で`brief_path`にそのパスを入れる。画像生成・音声合成・ffmpegはGitHubのランナーで動き、結果は実行ページの`brief-draft-*` Artifactから取得する。このワークフローはReleaseの作成、Linearへの送信、SNS公開を行わない。

初回の動作確認には同梱の`briefs/example.json`を`brief_path`に指定できる。実際の企画では別名のファイルを追加する。

`briefs/`のファイルは公開されるため、個人情報や秘密値は入れない。OpenRouterとCloudflareのキーはリポジトリのActions Secretsから読む。書き出した直後のInfoCollect JSONは`goal`と`audience`が空なので、編集してから実行する。

`video:publish`はLinear Issueがない下書きには使えない。完成した`out/final.mp4`を確認してから、別途公開方法を決める。モデル生成前にJSON形式・目的・対象視聴者を検証し、出典URLを`plan.json`に残す。既存の定時実行・Linear経路はそのまま使える。

## テスト

```bash
bun test
```
Bun 内蔵のテストランナーを使うので **追加依存はゼロ**。対象は純粋関数だけで、
Linear / OpenRouter / Cloudflare にも ffmpeg / edge-tts にも触らない。
そのため CI は Secret なしで数秒で完走する。

固定しているのは、壊れてもエラーにならず「微妙に違う動画」として出てくる箇所:

| 対象 | 何を固定しているか |
|---|---|
| `lib/text.mjs` | 文節分割、行長の均し、禁則処理、字幕カードの割り方と尺の配分、モーラ推定の精度（edge-tts 実測 10 文に対して誤差 15% 以内） |
| `lib/style.mjs` | 決定論的なスタイル選択とシード、「文字を描かせない」「上下に余白」の指定 |
| `lib/cf-image.mjs` | タイル数とニューロン見積り、階梯の順序、どの HTTP ステータスで «下る / 再試行する / 諦める» か |
| `lib/ffgraph.mjs` | タイムライン計算 (0.3s の無音余白 / 0.35s の xfade)、xfade の offset が clipStart と一致すること、縦画と正方画でフィルタが分岐すること、ASS の時刻書式と `{}` `\` の無害化、字幕の安全域、Ken Burns のズーム式 |
| `lib/audio.mjs` | 遅延量と `normalize=0`、loudnorm の測定値パース（無音の `-inf` を渡さない）、BGM のダッキングと音量差 |
| `lib/qa.mjs` | «通すべきものを通し、止めるべきものを止める» 両方向 |
| `lib/text.mjs`（実測） | edge-tts の語の時刻と字幕の照合（NFKC・記号無視、1 文字でも違えば推定に戻る）、カードの単調な切り替え、息継ぎで塗りが止まること、`\kf` の端数が積もらないこと |
| `lib/irodori.mjs` | Irodori Space の 20 個の位置引数の並び、シーン 0 は声を «作る»・以降はクローン（同時指定しない）、タグの無害化、既定エンジンが edge-tts のままであること |
| `lib/vision-check.mjs` | 視覚モデルの返答の読み取り（読めなければ合格）、描き直しの判断と «良い方» の選び方、シードとプロンプトのずらし方 |
| `lib/score.mjs` | 全スタイルに音の性格があること、和音の積み方、ピークが揃いクリップしないこと、フェード、決定論性、繋ぎ目ごとに «シュッ» があり間は静かなこと、WAV ヘッダ |
| `lib/i2v.mjs` / `gradio-client.mjs` | 無料枠の使い順、尺合わせ（遅くする・止める）、各 Space の引数の並び、SSE の読み方、失敗の分類（quota / transient / broken / scene）。Gradio は偽の Space をローカルに立てて通しで叩く（外には出ない） |
| `plan.mjs` | `PlanSchema` の境界 (シーン 6〜8、総尺 35〜80s、1 シーン 3〜15s)、JSON 抽出、モデル死活判定、無料モデルの選別（音楽モデルを落とすこと）と並び順 |
| `publish.mjs` | GitHub API ヘッダの固定 (API バージョンの暗黙アップグレード防止) |

各スクリプトの `main()` は `if (import.meta.main)` で囲ってある。テストから import しても
パイプラインが走り出さないようにするためで、**この囲いを外すとテストが Linear の Issue を claim する**。

## GitHub Actions

- **cron**: 毎日 13:00 UTC 自動起動 (マレーシア時間 21:00 / 日本時間 22:00)
- **手動**: Actions タブ > VAIZ Video Loop > Run workflow
- **repository_dispatch (`video-brief-ready`)**: Genesis Vault がブリーフを
  Linear に積んだ直後に叩いてくる。上流に `VAIZ_DISPATCH_TOKEN`（このリポジトリへの
  `contents: write` を持つ PAT）が設定されていなければ飛んでこないだけで、
  同じ Issue を cron が拾う。**待ち時間を縮めるためのものであって、経路の前提ではない。**
- concurrency グループで多重起動を防止（`cancel-in-progress: false` — レンダリング中の実行は殺さない）
- どのステップで失敗しても `out/` を artifact に保存

### どこで走るか（セルフホストランナー）

`runs-on` は `${{ vars.VAIZ_RUNNER || 'self-hosted' }}`。既定でセルフホスト、
リポジトリ変数 `VAIZ_RUNNER` に `ubuntu-latest` を入れれば GitHub-hosted に戻る。

**GitHub-hosted をやめた理由。** private リポジトリの無料枠は月 2,000 分で、
使い切ると **ジョブが起動すらしなくなる**。ログは空のまま数秒で failure になり、
原因は注記にしか出ない:

> The job was not started because recent account payments have failed or your
> spending limit needs to be increased.

2026-12-10 13:39 UTC 以降、このリポジトリは video-loop だけでなく CI も CodeQL も
この状態だった。**セルフホストランナーの分数は課金対象外**なので、枠切れの
影響を受けない。

box へのセットアップ:

```bash
# 1. 登録トークン（1 時間で失効）
gh api -X POST repos/gentaron/VAIZ/actions/runners/registration-token --jq .token

# 2. box 側で
sudo bash scripts/setup-self-hosted-runner.sh --token <TOKEN>
```

スクリプトがやること:

| | |
|---|---|
| 依存 | `ffmpeg` / `fonts-noto-cjk` / `fontconfig` / `python3` ほか |
| ユーザー | 非 root の `github-runner`（`config.sh` は root を拒否する） |
| sudo | `apt-get` だけ NOPASSWD。ワークフローの「無ければ入れる」分岐用 |
| 常駐 | `svc.sh install` で systemd サービス化 |
| 検証 | ffmpeg から Noto Sans CJK JP が見えるところまで確認して落ちる |

セルフホストで気をつける点:

- **`out/` は `actions/checkout` の `clean: true`（既定）が消している。**
  ファイルシステムが実行ごとに作り直されないので、ここは既定値に頼っている
  だけに見えて落とせない。前回の `final.mp4` が残ると QA を通ってしまう。
- ディスクは `_work` と toolcache で増える。月 1 回ほど見て、必要なら消す。
- artifact のアップロードはストレージが課金対象なので `continue-on-error: true`。
  動画は既に Linear と Release に届いた後なので、保存失敗でジョブを殺さない。

### なぜ 13:00 UTC なのか（Todo は VAIZ 専用の待ち行列ではない）

Linear の Todo を漁るのは VAIZ だけではない。上流 Genesis Vault の
`linear-write.yml` が **21:00 UTC** に「最も古い Todo」を 1 件持っていく。
そちらはラベルで絞らないので、動画ブリーフも一緒に持っていってしまう。

以前 VAIZ は 22:00 UTC に走っていた。つまり毎晩、ブリーフが取られた後に
到着して「Todo に何も無い」で終わっていた。ブリーフが積まれるのは
`daily-post` (11:30 UTC) の 30 分ほど後なので、**13:00 UTC なら積まれた後・
取られる前**に入れる。

ただし時刻をずらしただけでは「先に取ったほうが勝ち」の競争でしかない。
そこで `plan.mjs` は Todo が空のとき、**動画がまだ届いていない動画ブリーフ**を
In Progress / In Review から拾い直す（下記）。

### 何を「まだやっていない仕事」とみなすか

| 判定 | 根拠 |
|---|---|
| 動画ブリーフか | 本文に `<!-- gv:source=… >` または「VAIZ の video-loop」がある |
| 動画が届いたか | `publish.mjs` が残す `<!-- vaiz:video -->` 入りのコメントがあるか |

state ではなくコメントで見るのは、state を書き換えるのが VAIZ 以外にも
いる（上流のワークフロー、Linear の GitHub 連携）ため。このコメントを
書くのは VAIZ だけなので、完了条件をここに置いてある。Backlog は救済対象に
入れない — あそこは「今はやらない」と人間が置いた棚だから。

### 失敗したときの扱い

| 失敗箇所 | Issue の行き先 |
|----------|----------------|
| プラン生成 (plan.mjs) | 自動で **claim 前の state** に戻す + 理由をコメント。次回の cron で再挑戦 |
| 画像 / 音声 / 描画 / 公開 | **In Progress** のまま + 実行ログをコメント |

Todo から拾ったものは Todo へ、In Progress / In Review から救済したものは
そこへ戻す。救済分を一律 Todo に落とすと、上流の writer にまた食われるため。

後段の失敗で戻さないのは、原因が直っていないのに毎晩リトライして無料枠を食い潰すのを避けるため。直したら手動で Run workflow する。

## 使用する無料サービス

| サービス | 用途 | ライセンス | コスト |
|----------|------|------------|--------|
| OpenRouter (無料モデル) | プラン生成 | — | 無料 |
| Cloudflare Workers AI (FLUX) | 画像生成 | Apache 2.0 | 無料枠内 (10,000 neurons/日) |
| edge-tts | 日本語 TTS | GPL-3.0 (CLI) | 無料 / APIキー不要 |
| Cloudflare Workers AI (Granite / Llama / Qwen) | プラン生成のフォールバック | — | 無料枠内（画像と共用） |
| BudouX | 日本語の文節分割 | Apache 2.0 | 無料 / オフライン |
| ffmpeg | 動画合成 | LGPL/GPL | 無料（apt で導入） |

BudouX は Google の軽量な分割器で、辞書を持たず（学習済みモデルが JSON で同梱）
オフラインで動く。形態素解析器（MeCab / unidic）は精度が上だが CI で数百 MB に
なるので採っていない。

### なぜ Kokoro を使っていないか

Kokoro v0.19 は英語専用モデルで、日本語の音素化ができない。voice に `ja-JP-*` を渡しても必ず失敗するため、実質 edge-tts フォールバックしか動いていなかった。日本語対応の Kokoro v1.0 は misaki[ja] (fugashi / unidic / pyopenjtalk) が必要で、CI で毎回 300MB 超を入れることになる。「無償枠を前提 + CI で軽い」という前提では edge-tts が正解なので、Kokoro とそのモデルキャッシュは外した。

戻したくなった場合は `scripts/video/tts_helper.py` の `synthesize()` だけ差し替えればよい（`--text` / `--output` を受けて WAV を書き、秒数を stdout に出す、という契約は変わらない）。

### 既知のリスク

OpenRouter の無料枠は縮小傾向にある。2026-08 時点で deepseek / llama-3.3-70b / qwen-2.5-72b /
gemma-3-27b / mistral-small の `:free` はいずれも 404（有料版へ誘導）になっていた。
動的探索と Cloudflare フォールバックを入れてあるのはこのため。

edge-tts は Microsoft の公開エンドポイントを叩いているので、データセンター IP からのアクセスが 403 で弾かれることが稀にある。その場合 TTS ステップが明示的に失敗し、Linear に通知が飛ぶ（無音のまま先に進むことはない）。

Release は `draft: true` で作るため、コメントに載る Download URL はリポジトリへのアクセス権がないと開けない。

## ライセンス

[MIT](LICENSE) — 全文はリポジトリ直下の `LICENSE` を参照。

<!-- ecosystem:begin -->

## つながり

gentaron のリポジトリ群のうち **発信パイプライン** の一つ。無償枠を利用する動画生成ループ。企画 → 画像 → 音声 → 動画。

- **受け取る**: [infocollect](https://github.com/gentaron/technical-source-index)（記事・ナレッジベース）、[genesisvault](https://github.com/gentaron/genesisvault)（記事）、[Gentarog](https://github.com/gentaron/astro-personal-blog)（記事）、[Mathematical-Physics-Lab-](https://github.com/gentaron/mathematical-physics-records)（研究ノート）、[QAIZ](https://github.com/gentaron/QAIZ)（相場の地形）
- **同じ島**: [IDEAZ](https://github.com/gentaron/IDEAZ)、[SAIZ](https://github.com/gentaron/SAIZ)、[genimage](https://github.com/gentaron/headline-image-composer)、[seo](https://github.com/gentaron/seo)

全体の地図 → [ecosystem](https://github.com/gentaron/technical-source-index/blob/HEAD/ecosystem/README.md)

<!-- ecosystem:end -->
