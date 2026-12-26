/**
 * VAIZ — Cloudflare Workers AI の画像モデル階梯
 *
 * ■ なぜ «階梯» が必要か
 *
 * これまでは flux-1-schnell 1 本だった。schnell の入力スキーマは
 * { prompt, steps } だけで、width も height も seed も negative_prompt も無い
 * （2026-12 時点の公開スキーマで確認済み）。つまり出力は正方形で、
 * 1080x1920 にするには render.mjs 側で «ぼかした背景に正方形を貼る»
 * 以外に手が無かった。あの letterbox は意匠ではなく、モデルの制約の影だった。
 *
 * 縦で直接生成できるモデルは無料枠にもある。問題は値段（ニューロン）で、
 * 1 日 10,000 ニューロンに 7 枚を収める必要がある。
 *
 *   モデル                     1080x1920 1 枚   7 枚
 *   flux-2-klein-4b            約 313          約 2,200   ← 収まる
 *   flux-2-klein-9b            約 1,558        約 10,900   ギリギリ超える
 *   leonardo/phoenix-1.0       約 6,610        論外
 *   leonardo/lucid-origin      約 7,680        論外（1 日 1 枚）
 *   flux-1-schnell (1024 正方) 約 96           約 672     ← 下限として常用
 *
 * ■ なぜ «試す» のか
 *
 * flux-2-klein の公開入力スキーマは { multipart: { body, contentType } } で、
 * body の中身のフィールド名が公開されていない（Cloudflare の docs にも
 * 用例が無く、docs 検索 API も空を返す）。推測したフィールド名で投げて
 * 400 が返る可能性がある。そこで:
 *
 *   - 階梯を上から試す
 *   - 400/404（リクエストが直らない失敗）ならそのモデルをこの実行中は捨てる
 *   - 最下段の flux-1-schnell は «今日動くことが確認済み» の床
 *
 * 400 はニューロンを消費しないので、試す代償は 1 リクエスト分の時間だけ。
 * Cloudflare がフィールド名を公開した日に、推測が当たっていれば自動で
 * 縦生成に上がる。外れていてもパイプラインは止まらない。
 *
 * ここには純粋関数とモデル表だけを置く（fetch は images.mjs 側）。
 */

/** 1 日あたりの無料ニューロン（00:00 UTC リセット） */
export const DAILY_NEURONS = 10_000;

/**
 * 画像生成に使っていい上限。plan.mjs が CF のテキストモデルに
 * 落ちてくる場合があるので、全部を画に使い切らない。
 */
export const IMAGE_NEURON_BUDGET = Number(process.env.VAIZ_IMAGE_NEURONS || 8_000);

/** 512x512 タイル数（Cloudflare の課金単位） */
export function tilesFor(width, height) {
  return Math.ceil(width / 512) * Math.ceil(height / 512);
}

/**
 * 画像モデル表。上が «良い», 下が «確実»。
 *
 * - `vertical`: 1080x1920 をモデル自身が出せるか。
 *   false のモデルは正方形を返すので render.mjs が縦に組む必要がある。
 * - `body`: リクエスト本体の作り方。`kind` が 'json' なら JSON、
 *   'multipart' なら multipart/form-data。
 * - `neurons`: 1 枚あたりの推定ニューロン（上の表の根拠は各 entry に書く）。
 * - `verified`: このリポジトリで実際に成功を確認したか。
 *   false のものは «当たれば上がる» 賭けで、外れても階梯が下がるだけ。
 *
 * @typedef {{
 *   id: string,
 *   label: string,
 *   vertical: boolean,
 *   width: number,
 *   height: number,
 *   kind: 'json' | 'multipart',
 *   neurons: number,
 *   verified: boolean,
 *   supportsSeed: boolean,
 *   supportsNegative: boolean,
 *   maxPromptChars: number,
 *   build: (args: { prompt: string, negative: string, seed: number }) => Record<string, unknown>,
 * }} ImageModel
 */

/** @type {ImageModel[]} */
export const IMAGE_MODELS = [
  {
    id: '@cf/black-forest-labs/flux-2-klein-4b',
    label: 'FLUX.2 klein 4B (native 1080x1920)',
    vertical: true,
    width: 1080,
    height: 1920,
    kind: 'multipart',
    // 26.05 ニューロン/出力 512x512 タイル x 12 タイル = 312.6
    neurons: Math.ceil(26.05 * tilesFor(1080, 1920)),
    verified: false, // multipart のフィールド名が未公開。400 なら階梯を下る
    supportsSeed: true,
    supportsNegative: false, // FLUX.2 は negative_prompt を持たない
    maxPromptChars: 4096,
    build: ({ prompt, seed }) => ({
      prompt,
      width: 1080,
      height: 1920,
      seed,
      output_format: 'jpeg',
    }),
  },
  {
    id: '@cf/black-forest-labs/flux-1-schnell',
    label: 'FLUX.1 schnell (1024 square, steps 8)',
    vertical: false,
    width: 1024,
    height: 1024,
    kind: 'json',
    // 4.80/タイル x 4 タイル + 9.60/step x 8 step = 19.2 + 76.8 = 96
    neurons: Math.ceil(4.8 * tilesFor(1024, 1024) + 9.6 * 8),
    verified: true, // 既存パイプラインが使っていた唯一のモデル
    supportsSeed: false,
    supportsNegative: false,
    maxPromptChars: 2048,
    // steps は上限 8。これまで 4 だった。1 枚 96 ニューロンなら
    // 7 枚で 672 と無料枠に対して十分軽いので、品質側に振る。
    build: ({ prompt }) => ({ prompt, steps: 8 }),
  },
];

/**
 * FLUX.2 klein 9B の課金（最初の 1MP が 1363.64、以降 1MP ごとに 181.82 ニューロン）。
 * @param {number} width
 * @param {number} height
 */
export function klein9bNeurons(width, height) {
  const mp = (width * height) / (1024 * 1024);
  return Math.ceil(1363.64 + 181.82 * Math.max(0, mp - 1));
}

/**
 * «主役の 1 枚» 用のモデル。フック（シーン 0）は視聴維持を決める画なので、
 * そこにだけ 4B の約 5 倍の予算を払って 9B を使う。
 * 解像度は 4B と同じ 1080x1920 にして、縦の全面敷きの判定を揃える。
 * @type {ImageModel}
 */
export const HERO_MODEL = {
  id: '@cf/black-forest-labs/flux-2-klein-9b',
  label: 'FLUX.2 klein 9B (hero shot, native 1080x1920)',
  vertical: true,
  width: 1080,
  height: 1920,
  kind: 'multipart',
  neurons: klein9bNeurons(1080, 1920),
  verified: false, // 4B と同じ multipart の形を仮定している。400 なら通常の階梯へ戻る
  supportsSeed: true,
  supportsNegative: false,
  maxPromptChars: 4096,
  build: ({ prompt, seed }) => ({
    prompt,
    width: 1080,
    height: 1920,
    seed,
    output_format: 'jpeg',
  }),
};

/**
 * フックに主役モデルを使うか。
 *
 * - 人間がモデルを固定（CF_IMAGE_MODEL）していれば使わない
 * - VAIZ_HERO_IMAGE=0 なら使わない
 * - 階梯の先頭が主役と同じ縦の解像度でなければ使わない（画の大きさが混ざる）
 * - 主役 1 枚 + 残りを階梯の先頭で作って予算に入るときだけ使う
 *
 * @param {{ scenes: number, ladder: ImageModel[], budget?: number, pin?: string, enabled?: boolean }} opts
 */
export function useHero({
  scenes,
  ladder,
  budget = IMAGE_NEURON_BUDGET,
  pin = process.env.CF_IMAGE_MODEL || '',
  enabled = process.env.VAIZ_HERO_IMAGE !== '0',
}) {
  if (!enabled || pin || scenes < 1 || ladder.length === 0) return false;
  const base = ladder[0];
  if (!base.vertical || base.width !== HERO_MODEL.width || base.height !== HERO_MODEL.height) return false;
  return HERO_MODEL.neurons + base.neurons * (scenes - 1) <= budget;
}

/**
 * 使うモデルを選ぶ。
 *
 * - CF_IMAGE_MODEL が指定されていればそれだけを使う（人間の上書き）
 * - VAIZ_TRY_NATIVE_VERTICAL=0 なら未検証モデルを試さない
 * - 予算に入らないモデルは落とす
 *
 * @param {{ scenes: number, budget?: number, pin?: string, tryNative?: boolean }} opts
 * @returns {ImageModel[]} 試す順のモデル列（空になることはない限り最下段を残す）
 */
export function modelLadder({
  scenes,
  budget = IMAGE_NEURON_BUDGET,
  pin = process.env.CF_IMAGE_MODEL || '',
  tryNative = process.env.VAIZ_TRY_NATIVE_VERTICAL !== '0',
}) {
  if (pin) {
    const found = IMAGE_MODELS.filter((m) => m.id === pin || m.id.endsWith(`/${pin}`));
    if (found.length > 0) return found;
    // 表に無い ID を指定された場合も尊重する（新モデルを試せるように）。
    // スキーマは JSON の { prompt } 形で投げる。
    return [
      {
        id: pin.startsWith('@cf/') ? pin : `@cf/${pin}`,
        label: `${pin} (pinned, unverified)`,
        vertical: false,
        width: 1024,
        height: 1024,
        kind: 'json',
        neurons: 0,
        verified: false,
        supportsSeed: false,
        supportsNegative: false,
        maxPromptChars: 2048,
        build: ({ prompt }) => ({ prompt }),
      },
    ];
  }

  const ladder = IMAGE_MODELS.filter((m) => {
    if (!tryNative && !m.verified) return false;
    return m.neurons * scenes <= budget;
  });

  // 予算が極端に小さい設定でも «何かで作る» 方を選ぶ。
  // 画が 1 枚も無ければ動画にならないので、ここで空を返してはいけない。
  if (ladder.length === 0) return [IMAGE_MODELS[IMAGE_MODELS.length - 1]];
  return ladder;
}

/**
 * リクエストが直らない失敗か（階梯を下るべきか）。
 * 400 はスキーマ不一致、404 はモデルの廃止・ID 違い。
 * 401/403 は資格情報の問題なので、下っても直らない → 下らない。
 * @param {number | undefined} status
 */
export function shouldFallBack(status) {
  return status === 400 || status === 404 || status === 415 || status === 422;
}

/**
 * 再試行してよい失敗か。429（レート制限）と 5xx（サーバー側）、
 * それに status を持たない fetch レベルのネットワーク断は再試行する。
 * それ以外の 4xx は投げ直しても同じなので再試行しない（無料枠を溶かさない）。
 *
 * throw されうる値は 2 種類ある: status を載せた HTTP 失敗と、
 * status を持たない素の Error（fetch レベルのネットワーク断）。
 *
 * @param {(Error & { status?: number }) | { status?: number }} err
 */
export function isRetryable(err) {
  if (err.status === 429) return true;
  if (err.status !== undefined && err.status >= 500) return true;
  return err.status === undefined;
}

/**
 * マジックバイトから拡張子を決める。
 * @param {Uint8Array} buf
 */
export function extensionFor(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (Buffer.from(buf.subarray(8, 12)).toString('ascii') === 'WEBP') return 'webp';
  return 'jpg';
}

/**
 * Workers AI の応答から画像バイト列を取り出す。
 *
 * 返り方が 3 通りある（モデルと世代で違う）:
 *   1. { result: { image: "<base64>" } }  — flux-1-schnell
 *   2. { image: "<base64>" }              — FLUX.2 系の出力スキーマ表記
 *   3. 生のバイナリ (content-type: image/*)
 *
 * どれが来ても同じ Buffer を返す。
 *
 * @param {{ result?: { image?: string }, image?: string }} json
 * @returns {Buffer}
 */
export function decodeImageJson(json) {
  const b64 = json?.result?.image ?? json?.image;
  if (typeof b64 === 'string' && b64.length > 0) return Buffer.from(b64, 'base64');
  throw new Error(
    `Unexpected response from CF Workers AI: ${JSON.stringify(json).substring(0, 300)}`,
  );
}
