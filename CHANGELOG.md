# Changelog

このファイルの書式は [Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) に、
バージョン番号は [Semantic Versioning](https://semver.org/lang/ja/) に従います。

日付は該当コミットの author date (JST 換算前の UTC 日付) です。
このファイルは v1.0.0 以前の履歴を git ログから再構成して起こしたため、
初期のエントリは粒度が粗くなっています。以降の変更はここに追記してください。

## [Unreleased]

### Added — 実測で合わせる・機械に見せる（動画系 OSS の研究から）

note の連載（ゆいまる）で紹介された ffmpeg-skill / video-use / claude-video / Pixelle-Video を読み、
無料・無人で効くところを移した（README «研究ノートから取り込んだもの»）。

- **カラオケ字幕を実測の発話時刻で** — `tts_helper.py` が edge-tts の WordBoundary を
  `out/audio/{i}.words.json` に書き、`timing.json` に `words` を足す（任意項目, 既存の読み手は壊れない）。
  `alignCardsToWords` が字幕カードの切り替えと語ごとの `\kf` を合わせる。合わないシーンは従来の推定。
  `VAIZ_KARAOKE=off` で塗りだけ止まる。
- **ナレーションの継ぎ目に 30ms のフェード**（`CLIP_FADE`）。
- **生成画の視覚検品と描き直し**（`lib/vision-check.mjs`）— Workers AI の `llama-3.2-11b-vision-instruct`
  で文字・透かし・破綻・点数を見て、落ちた画だけ別シード・回避語付きで 1 回描き直し、良い方を残す。
  `VAIZ_IMAGE_CHECK=0` で止まる。結果は `manifest.json` の `images[].check`。
- **Irodori-TTS v5（opt-in）** — `VAIZ_TTS_ENGINE=irodori` で、演技タグ付きの日本語音声を
  公式デモ Space（HF ZeroGPU 無料枠）から。シーン 0 の声を以降のシーンの参照にして声を揃える。
  1 シーンでも失敗したら全シーン edge-tts で読み直す。`gradio-client.mjs` に `downloadFile`。
- **QA** — 検品で問題が残った画を warn に、`out/contact.png`（シーンごとの中央コマ）を出力。
  字幕幅の検査は ASS のタグ（`{\kf..}` など）を数えない。

下流リポジトリ: なし（`timing.json` / `manifest.json` は項目を足しただけ）。

### Added — 仕上げの層（画・音・エンコード）

- **主役の 1 枚** — フック（シーン 0）だけを `flux-2-klein-9b` で描く（約 1,542 neurons）。
  残りは従来どおり `flux-2-klein-4b`。7 シーンで約 3,420 neurons、無料枠の 1/3。
  9B が断ればその 1 枚は 4B に戻る。`VAIZ_HERO_IMAGE=0` で止まる。
- **仕上げ** — 字幕を焼く前に deband・ビネット・輝度だけのフィルム粒子（既定 on, `VAIZ_FINISH`,
  `VAIZ_GRAIN`）。x264 を `medium` → `slow` + `aq-mode=3` に（`VAIZ_X264_PRESET`）。
- **合成の劇伴と効果音**（`lib/score.mjs`, 既定 off）— `VAIZ_SCORE=on` で画のスタイルに合わせた
  劇伴を、`VAIZ_SFX=on` で冒頭の一撃と繋ぎ目の «シュッ» を、外部サービス無しで合成する。
  効果音はサイドチェインを通さない別の床として混ぜる（`finalAudioGraph` の `sfxInput`）。
  既定 off は `assets/bgm/README.md` の «聞かずに賭けない» 判断を守るため。

### Added — 画を «本当に» 動かす（image-to-video, 無料のみ）

静止画 + Ken Burns の «スライドショー» から、画そのものが動く動画へ。
有料 API は使わず、上から順に試して、ダメなシーンは従来どおり Ken Burns に落ちる。

- **`scripts/video/motion.mjs`**（tts と render の間）— 各シーンの画を動画モデルに渡す。
  プロバイダの階梯は `local`（自前 GPU の `i2v_server.py`, Wan2.2 TI2V-5B, 704x1280/24fps）
  → `wan22`（HF ZeroGPU, Wan 2.2 14B I2V + Lightning）→ `ltx25`（HF ZeroGPU, Lightricks 公式 LTX-2.5）。
  ZeroGPU は HF の無料アカウントの GPU 枠で動く（`HF_TOKEN`）。
- **無料枠の使い順** — フック → 着地 → 中盤。枠切れを受けたら HF の Space はその日は止め、
  残りは Ken Burns。2 回続けて失敗したプロバイダも見切る。時間の上限は `VAIZ_MOTION_BUDGET_SEC`。
- **呼ぶ前に契約を確かめる** — `/gradio_api/info` で引数の数まで照合し、Space 側の変更で
  «枠だけ使って失敗» しないようにした。
- **`scripts/video/gradio-client.mjs`** — `@gradio/client` を入れず、HTTP 4 本（info / upload /
  call / SSE）で呼ぶ最小クライアント。依存は増えていない。
- **render.mjs** — シーンごとに AI クリップか静止画かを選ぶ。クリップは最大 1.6 倍まで遅くし、
  `minterpolate` で 30fps に補間し、足りない尾は最後のコマで止める（`lib/i2v.mjs` の `retimePlan`）。
  エンコードは従来どおり 1 回だけ。
- **plan.mjs** — シーンに `motion_prompt`（その画の中で何が動くか）を足した。Zod では任意なので、
  古い plan.json も守れなかったモデルの出力もそのまま通る。
- **qa.mjs** — 何シーン動いたかを計測に入れ、一部 / 0 本のときは warn（公開は止めない）。
- **`scripts/video/i2v_server.py`** — box に GPU があるときの自前推論サーバ。既定で 127.0.0.1 にだけ bind。
- ワークフローの `timeout-minutes` を 30 → 60。

- **色の範囲を xfade の前で揃える** — クリップのチェーンを «フルレンジの旗» 付きのまま
  xfade に入れると、旗の無い画像シーンと揃えるための自動変換が挟まり、クリップだけ
  二度圧縮される（開発中に実測 YLOW/YHIGH 41/210 → 51/196）。チェーンの出口で
  `setrange=unknown` にして画像シーンと同じ状態にしている（41/210 のまま）。

### Changed — セルフホストランナーへ移した

- **`runs-on` を `${{ vars.VAIZ_RUNNER || 'self-hosted' }}` にした。** private
  リポジトリの GitHub-hosted 無料枠は月 2,000 分で、使い切るとジョブが
  起動すらしなくなる。ログは空のまま数秒で failure になり、原因は注記にしか
  出ない（"The job was not started because recent account payments have failed
  or your spending limit needs to be increased"）。2026-12-10 13:39 UTC 以降、
  video-loop だけでなく CI も CodeQL も Dependency audit もこの状態だった。
  セルフホストランナーの分数は課金対象外なので、枠切れの影響を受けない。
  GitHub-hosted へ戻すときはリポジトリ変数 `VAIZ_RUNNER` に `ubuntu-latest`。

- **ffmpeg / フォントのインストールを冪等にした。** box は実行ごとに
  作り直されないので、揃っていれば何もしない。root でも sudo でもない構成を
  考慮し、入れられないときは「box に一度流してください」と出して落ちる。
  揃っていることの確認（`fc-list | grep Noto Sans CJK JP`）は毎回やる —
  フォントが無いと ffmpeg は成功したまま豆腐だらけの動画を吐くので、
  qa.mjs より 5 分早くここで止める。

- **artifact のアップロードを `continue-on-error: true` にした。** ストレージは
  課金対象なので、支払いが止まっている間はここだけが失敗しうる。動画は既に
  Linear と Release に届いた後なので、保存の失敗でジョブ全体を失敗扱いに
  しない（失敗扱いにすると Linear に誤った «生成失敗» の通知が飛ぶ）。

- `actions/checkout` の `clean: true`（既定）が前回の `out/` を消している、
  という依存をコメントに明記した。hosted では自明だったが、セルフホストでは
  これが唯一の掃除機構で、外すと前回の `final.mp4` が QA を通ってしまう。

### Added — セルフホストランナー

- `scripts/setup-self-hosted-runner.sh` — box 側のセットアップ。依存パッケージ、
  非 root ユーザー、`apt-get` 限定の NOPASSWD sudo、systemd 常駐まで。
  ffmpeg から日本語フォントが見えるところまで確認して落ちる。
- `VAIZ_RUNNER` リポジトリ変数。

### Changed — 動画生成の作り直し（企画・画・音・字幕・検査）

「無料枠だけで現行の最高水準に並べる」という要求に対する一通りの作り直し。
5 段のパイプラインの形は変えず、各段の中身と、段をまたぐ契約を入れ替えた。
共通処理は `scripts/video/lib/` に純粋関数として切り出してある。

#### 字幕 — シーン全文の焼き付けから、尺に合わせた字幕カードへ

これまでは 1 シーン分のナレーション全文を 1 枚の字幕として出していた。
6 秒で 40 文字を読ませることになり、画面に収めるには小さくするしかない。
52px / 1 行 17 文字 / 下マージン 170px という値になっていたが、これは

- 実機（スマホ・片手・音声オフ）では小さすぎて読み切れない
- 下マージン 170px は TikTok（約 380px）/ Reels（約 320px）/ Shorts（約 200px）の
  UI に埋まる。**3 つのうち 3 つで隠れていた**

さらに折り返しが文字数ベースだったので「集合的記 / 憶とは」のように語の途中で
切れていた。日本語には空白が無いので libass は自動では折ってくれない。

作り直したもの:

- **BudouX で文節に切る**（`lib/text.mjs`）。折り返しは文節境界でしか起こさない。
  Google の軽量な分割器で、辞書を持たず（モデルが JSON で同梱）オフラインで動く。
  形態素解析器（MeCab / unidic）は精度が上だが CI で数百 MB になるので採らない。
- **行長を均す**（Knuth–Plass の素朴版の DP）。貪欲に詰めると最終行が 1 文節だけ
  残って孤立行になる。全行の余白の二乗和を最小化する割り方を選ぶ。
- **字幕カードに割り、尺をモーラ比で配る**。1 枚 2 行 x 11 文字に収まるので
  **フォントを 80px に上げられた**。各カードの表示時間は、そのカードの推定モーラ数の
  比でシーンの実測尺を割って決める。文末（。！？）ではカードを切る。
- **下マージンを 400px に**。3 プラットフォームの最大値より上に出る。

#### 尺の推定 — 実測から当てたモーラモデル

日本語はモーラ（拍）がほぼ等間隔に発話されるので、モーラ数 ÷ 発話速度で秒数が出る。
問題は漢字の読みが文字から分からないこと。辞書を積めば正確になるが CI が重くなる。

実際のブリーフから起こした日本語 10 文を edge-tts に通し、WAV の実尺から句読点の
無音を引いた «発話時間» に対してモーラ数を最小二乗で当てた。結果は **6.85 モーラ/秒、
漢字の重み 1.9、残差は最大 8.1%**。測定値は `tests/fixtures/tts-durations.json` に
置いてあり、係数を触ってここが外れたらテストが落ちる。

このモデルが 2 か所で効く。plan.mjs が «尺に収まるナレーション» を書かせるとき
（プロンプトに «1 シーン N モーラまで» と入る）と、字幕カードに尺を配るとき。

#### 画 — 正方形の letterbox から、縦で直接生成する試みへ

`flux-1-schnell` の入力スキーマは `{prompt, steps}` **だけ**で、width も height も
seed も negative_prompt も無い（公開スキーマで確認）。出力は正方形なので、
render.mjs の «ぼかした背景に正方形を貼る» は意匠ではなくモデルの制約の影だった。

- **モデルの階梯を入れた**（`lib/cf-image.mjs`）。1080x1920 を直接出せて無料枠
  （1 日 10,000 neurons）に収まるのは `flux-2-klein-4b`（1 枚 約 313 neurons、
  7 枚で約 2,200）。ただし公開入力スキーマが `{multipart: {body, contentType}}` までで
  `body` のフィールド名が公開されていない（docs にも用例が無く、docs 検索 API も
  空を返す）。そこで推測した名前で投げ、400 が返ったらその場で階梯を下る。
  400 はニューロンを消費しないので、試す代償は 1 リクエスト分の時間だけ。
- **`flux-1-schnell` の steps を 4 から上限の 8 に**。1 枚 96 neurons、7 枚で 672 と
  無料枠に対して十分軽いので品質側に振った。
- **7 枚を 1 本に見せる**（`lib/style.mjs`）。全シーンに同じスタイルバイブルを足し、
  シードを揃える。プリセットは issue 識別子から決定論的に選ぶので、再実行で画が
  変わらず、日が変われば変わる。どのプリセットも「画の中に文字を描かせない」
  「縦構図で上下に余白」を指定している。
- **`out/img/manifest.json` を出す**。render.mjs が «画が縦で来たか» を推測せず
  事実として読めるようにするため。

#### 合成 — 14 回のエンコードから 1 回へ

旧実装はシーンごとに clip_i.mp4 を書き、2 本ずつ xfade して merged_i.mp4 を書き、
最後にもう一度焼いていた。7 シーンで **7 + 6 + 1 = 14 回**エンコードする。
最初のシーンは 8 回再圧縮され、グラデーションにバンドが出る。

ひとつの `filter_complex` に全部を記述し、エンコードを 1 回にした。
中間ファイルも消えたので、後片付けの処理も要らなくなった。
35 秒 7 シーンの実測で 31 秒（ローカル、preset medium）。

あわせて:

- **bt709 を明示**（primaries / transfer / space / range）。無印だと再生側が
  BT.601 と取り違えて色が転ぶことがある。
- **ビットレート上限 12Mbps**。crf だけだとノイズの多い画で 30Mbps 近くまで伸び、
  35 秒で 130MB になった（実測）。
- **xfade を全シーン同じ短いディゾルブに統一**。7 種類のトランジションを順に
  使い回していたが、寄せ集めに見える。
- xfade の offset がタイムラインの `clipStart` と一致することを証明して、
  音声・字幕・トランジションが同じ 1 つの数列を共有するようにした。

#### 音 — 鳴っているだけの状態から、配信基準へ

旧実装は WAV を adelay でずらして amix するだけだった。音としては鳴るが、
TikTok / Reels / Shorts がいずれも -14 LUFS 前後に正規化して再生するので、
素のままでは狙った音で届かない。

放送の順序どおりに組み直した（`lib/audio.mjs`）。

```
ハイパス 85Hz → 軽い圧縮 (2.5:1) → ラウドネス正規化 (EBU R128, 2 パス) → リミッタ
```

正規化は 2 パス。先に解析だけ走らせて測定値を渡すと線形ゲインで効き、原音の抑揚が
残る。実測で -15.6 LUFS のナレーションが -14.1 LUFS に収まることを確認した。

BGM は **既定では入れていない**。無料でライセンスの安全な «それらしい» 音楽を
ffmpeg で合成することはできるが、ほぼ確実に安っぽいドローンになり無音より悪い。
毎日自動で Linear に届くものを、聞かずに賭けるべきではないと判断した。
`assets/bgm/` に音楽ファイルを 1 つ置けば、ナレーションを鍵にしたサイドチェインで
沈めながら自動で敷く。

#### 企画 — 候補モデルの選び方

- **音楽生成モデルが第一候補になっていた不具合を修正。** OpenRouter の無料枠には
  `google/lyria-3-pro-preview` / `lyria-3-clip-preview` が含まれる。これらは
  `output_modalities` に `text` と `audio` の両方を持ち `context_length` が
  カタログ最大（1,048,576）なので、「text を出せる」フィルタと「文脈長の降順」の
  並びの両方をすり抜けて**毎回いちばん最初に呼ばれていた**。JSON を書けない相手に
  無料枠の呼び出しを使っていたことになる。テキストだけを出力するモデルに絞った。
- **構造化出力を使う。** `structured_outputs` に対応したモデルには JSON Schema を
  strict で渡し、`response_format` だけのモデルには JSON モードを渡す。
  並び順もこの能力を第一にした（文脈長は同点のときの目安）。実カタログで確認した
  ところ、上位 4 件はすべて JSON Schema を強制できるモデルになる。
- **存在しないフォールバックモデルを修正。** `CF_TEXT_MODEL` の既定が
  `@cf/meta/llama-3.1-8b-instruct-fast` になっていた。これは**存在しない ID** で
  （本物は `-fp8-fast` / `-fp8`）、最後の砦は常に 404 を返していた。さらに
  `isModelDead` が OpenRouter のエラーしか見ていなかったので、404 と分かった後も
  2 回投げ直してから落ちていた。カタログで確認した ID の階梯に置き換え、
  死活判定を Workers AI にも効かせた。
- プロンプトにモーラ上限と «短い文を 1-2 文» という制約を入れた。
  `max_tokens` を 2000 から 1600 に。トークン使用量をログに残すようにした。

#### 検査 — 品質ゲート `qa.mjs` を追加

このパイプラインの失敗はほとんど例外の形を取らない。真っ黒（zoompan の式が NaN）、
無音（map の間違い）、豆腐字幕（フォント不在）、読めない速さの字幕（詰め込みすぎ）は
どれも ffmpeg にとっては成功で、publish.mjs が黙って Linear に添付する。
人間が気づくのは公開したあとになる。

`out/final.mp4` を測り、error が 1 件でもあれば終了コード 1 を返す。
解像度・画素形式・fps・色の申告・音声ストリーム・尺のずれ・黒画面の長さ・
無音とクリップ・ラウドネス・字幕（表示時間 / 行数 / 幅 / 豆腐）・ファイルサイズ。
警告は公開を止めないが `out/qa.json` に残り、Linear のコメントに載る。

### Added — 動画生成の作り直し

- `scripts/video/qa.mjs` と `scripts/video/lib/qa.mjs` — 品質ゲート。
- `scripts/video/lib/{text,style,cf-image,ffgraph,audio}.mjs` — 純粋関数として
  切り出した共通処理。ffmpeg も API も触らないのでテストが実物を必要としない。
- `assets/bgm/` — 音楽ファイルの置き場（置けば効く）。
- `budoux` 依存（Apache 2.0、オフライン、モデル同梱）。
- `tests/{text,style,cf-image,ffgraph,audio,qa}.test.mjs` — 新規 164 件。
  テスト全体で 240 件。
- `tests/fixtures/tts-durations.json` — edge-tts の実測 10 文。モーラ推定の
  係数はここから当てた。
- `TTS_PROXY` — edge-tts は aiohttp が自前で DNS を引くので `HTTPS_PROXY` を見ない。
  プロキシ越しの環境でだけ `--proxy` を渡す。CI は直結なので未設定のまま。
- 環境変数 `VAIZ_CRF` / `VAIZ_BGM` / `VAIZ_IMAGE_NEURONS` /
  `VAIZ_TRY_NATIVE_VERTICAL` / `VAIZ_MORA_PER_SEC` / `CF_IMAGE_MODEL`。

### Fixed — 取り残されたブリーフが救済窓の外にいた件

- **救済クエリが「最も新しい 50 件」しか見ていなかった。** Linear の `orderBy` は
  `createdAt` / `updatedAt` のどちらかで、方向は常に降順。`first: 50` で 1 ページ
  引いて、その中で古い順に並べ替えていた。ところが動画が届いた Issue は
  In Review に残り続ける（完了の印は state ではなくコメントの marker なので）ため、
  この state は毎日 1 件ずつ積み上がる。実測で In Review 109 件 + In Progress 13 件 =
  候補 122 件。窓は 50 件なので、**GEN-9 〜 GEN-17 / GEN-53 / GEN-56 は何度実行しても
  視界に入らなかった**。2026-08-04 から動画を待ち続けていた GEN-9 がその筆頭。

  識別子と本文だけで全ページ走査して（最大 2,000 件）候補を集め、古い順に並べ、
  25 件ずつコメントを引いて marker の無い最初の 1 件を返すようにした。
  コメントは見つかった時点で引くのをやめるので、普段の実行では 1 バッチで済む。

- **空応答をモデルの見切り対象に加えた。** 無料モデルは上限に達するとエラーでは
  なく中身の無い `choices` を返す。同じモデルを 2 度叩いても結果は変わらないのに
  再試行していたため、2026-12-10 の実行では 12 回の呼び出し予算のうち 5 回が
  それに消え、試せたモデルは 6 本で尽きた（そのうち 2 本は音楽生成モデル、
  1 本は tools 必須のモデルという、そもそも使えない候補）。1 回で見切る。
  Workers AI 側の空応答も同じ文面にして、同じ判定に乗せた。

### Added

- `LICENSE` (MIT)。README がライセンスを宣言しているのに実体がなく、GitHub の
  ライセンス検出も効いていなかった状態を解消。
- `CONTRIBUTING.md` — パイプライン 5 段の入出力契約表と、踏みやすい地雷を明文化。
- `SECURITY.md` — 脆弱性の非公開報告手順と、CI Secret / LLM 出力 / ffmpeg 引数という
  攻撃面の整理。
- `CHANGELOG.md` (このファイル)。
- `bun test` による最初のユニットテスト群 (`tests/`)。純粋関数のみを対象とし、
  ネットワーク・ffmpeg・edge-tts には触れない。
- CI ワークフロー `ci.yml` — push / PR で構文チェックとテストを実行。
- `dependabot.yml` — npm と github-actions を週次で更新。
- CodeQL ワークフロー — push / PR / 週次で JavaScript を静的解析。

### Added (追補)

- **型チェックを導入した (`jsconfig.json` + `checkJs`)。** VAIZ にはこれまで型検査が
  一切なく、型の間違いは実行するまで分からなかった。TypeScript へは移していない —
  スクリプトは Bun から直接実行されるので、ビルド段を増やすとパイプラインの
  壊れどころが増えるだけ。JSDoc ベースの検査だけを掛けており、
  **実行されるコードは 1 バイトも変わらない**。`bun run typecheck` / CI に追加。

- **外部 API の応答形を JSDoc の typedef として明文化した。** これまで
  `await res.json()` の戻りは全て型なし (`unknown`) のまま各所へ流れていた。
  Linear GraphQL の封筒、OpenRouter のモデル一覧とチャット応答
  （モデル側エラーが HTTP 200 + `error` で返る件を含む）、
  Cloudflare Workers AI の画像/テキスト応答、GitHub の Release とアセット。
  パイプラインが外部サービスの何に依存しているかが型として残る。

### Fixed (追補)

- `images.mjs` の `err.status` — 素の `Error` に無いプロパティを生やしていた。
  `HttpError` (`Error & { status?: number }`) として明示。
  `isRetryable` の引数も、status を持つ HTTP 失敗と持たない fetch レベルの
  ネットワーク断の union として正確に型付けした。
- `plan.mjs` の `new Date(a) - new Date(b)` を `.getTime()` 差分に変更。
  実行時の挙動は同じ（`Date` は算術で `valueOf()` に落ちる）だが、
  型としては不正な演算だった。

### Fixed — 動画ループが 8 日間 1 本も作っていなかった件

- **cron を 22:00 UTC から 13:00 UTC に前倒しした。** Linear の Todo は VAIZ 専用の
  待ち行列ではなく、上流 Genesis Vault の `linear-write.yml` が 21:00 UTC に
  「最も古い Todo」をラベル無関係に 1 件持っていく。2026-08-04 にそのワークフローの
  YAML が修復されて実際に動き出して以降、22:00 UTC に来る VAIZ は毎晩
  「Todo に agent-ready の Issue が無い」で 30 秒で終了していた（GEN-9 〜 GEN-17 の
  9 件が動画を作られないまま In Progress に取り残された）。ブリーフが積まれるのは
  `daily-post` (11:30 UTC) の 30 分ほど後なので、13:00 UTC なら積まれた後・
  取られる前に入れる。
- **`plan.mjs` に救済 claim を足した。** 時刻をずらすだけでは「先に取ったほうが勝ち」の
  競争でしかないので、Todo が空のときは In Progress / In Review から
  「動画がまだ届いていない動画ブリーフ」を拾い直す。完了条件を state ではなく
  `publish.mjs` が残すコメントに置いた — state を書き換えるのは VAIZ 以外にもいる
  （上流のワークフロー、Linear の GitHub 連携が PR を検知して In Review → In Progress
  に戻す）が、あのコメントを書くのは VAIZ だけだから。Backlog は対象外
  （人間が「今はやらない」と置いた棚のため）。
- **失敗時の戻し先を claim 元の state に変えた。** 従来は一律 Todo に戻していたが、
  救済した Issue を Todo に落とすと上流の writer にまた食われる。

### Added

- `publish.mjs` の完了コメントに `<!-- vaiz:video -->` を埋めた。上の救済判定が
  「もう動画がある Issue」を候補から外すための唯一の根拠。印を入れる前に届けた
  Issue も拾えるよう、旧い文面 (`動画を生成しました。` で始まるコメント) も
  完了として認める。
- `plan.mjs` の claim 判定 (`isVideoBrief` / `hasVideoDelivered` / `oldestFirst` /
  `pickRescueTarget`) のテスト。`DELIVERED_MARKER` は `publish.mjs` から import して
  突き合わせているので、片方だけ書き換えると落ちる。

### Changed

- `images.mjs` / `render.mjs` / `tts.mjs` / `publish.mjs` / `notify-failure.mjs` の
  `main()` 呼び出しを `if (import.meta.main)` で囲い、純粋関数を named export した。
  エントリポイントとして実行したときの挙動は従来どおり (`plan.mjs` が既に採っていた
  形に揃えただけ)。テストから import できるようにするための変更。

## [1.0.0] — 2026-08-04

Genesis Vault からの動画ブリーフ供給を受け口として確立し、パイプラインが
無人で一周するようになった時点。

### Added

- Genesis Vault が記事から起こした動画ブリーフを Linear 経由で受け取る導線
  (`repository_dispatch: video-brief-ready`)。上流にトークンがなくても
  cron が同じ Issue を拾うため、これは高速化であって前提ではない。
- 生成した動画ファイル本体を GitHub Release に加えて Linear の Issue にも添付。

### Fixed

- ffmpeg を自前で導入 (ubuntu-24.04 ランナーからプリインストールが外れたため)。
- OpenRouter の無料モデルを実行時に探索するよう変更。ハードコードした slug は
  予告なく有料化・削除されるため必ず腐る。
- 動画生成ループが実際に最後まで通るよう一連の修正。

## [0.1.0] — 2026-08-02

### Added

- 無料枠のみで構成した動画生成ループ一式:
  Linear Issue の claim → プラン生成 (OpenRouter / Cloudflare Workers AI フォールバック)
  → 画像生成 → edge-tts による音声合成 → ffmpeg レンダリング → GitHub Release への公開。
