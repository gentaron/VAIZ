/**
 * Irodori-TTS v5（日本語, MIT, 演技タグ・声のデザイン・声のクローン）を
 * Hugging Face の公式デモ Space（ZeroGPU, 無料枠）で呼ぶための «純粋な» 部品。
 *
 * edge-tts は «きれいに読む» が «演じない»。Irodori v5 は本文の中に
 * `[calm, measured narration]` のようなタグを書くと語り口が変わり、
 * 声そのものを文章（voice caption）で設計できる。
 *
 * 声が揺れない工夫: シーン 0 だけ voice caption + 固定シードで声を «作り»、
 * シーン 1 以降はシーン 0 の音声を参照（クローン）にして同じ声で読ませる。
 *
 * 契約（2026-12 時点の Space の app.py を読んで合わせた）:
 *   api_name="/generate", 引数 20 個（下の IRODORI_FIELDS の順）
 *   出力 = [音声 x4, seed, messages, timings]（候補 1 なので先頭だけ使う）
 *
 * 参考: https://huggingface.co/spaces/Aratako/Irodori-TTS-v5-Small-Demo
 *       https://github.com/Aratako/Irodori-TTS
 *       note: https://note.com/humble_bobcat51/n/n76c66fd4504f
 */

export const IRODORI_SPACE = 'Aratako/Irodori-TTS-v5-Small-Demo';
export const IRODORI_API = '/generate';

/** /generate の引数の並び（app.py の `names = list(c)` と同じ順） */
export const IRODORI_FIELDS = [
  'text',
  'speaker_source',
  'voice_caption',
  'ref_wavs',
  'style_caption',
  'continuation_enabled',
  'original_text',
  'continuation_wav',
  'duration_mode',
  'seconds',
  'duration_scale',
  'num_steps',
  'num_candidates',
  'seed',
  'cfg_scale_text',
  'cfg_scale_tag',
  'cfg_scale_speaker',
  'cfg_scale_voice',
  'cfg_scale_style',
  'cfg_guidance_mode',
];
export const IRODORI_ARITY = IRODORI_FIELDS.length;

/** ショート動画の語り手。落ち着いて明瞭、でも眠くならない声 */
export const NARRATOR_VOICE =
  '澄んだ明るさのある、落ち着いた30代の女性ナレーターの声。発音が明瞭で、温かみがある。';

export const NARRATOR_STYLE = '聞き取りやすいナレーション。自然な抑揚で、テンポはやや速め、はきはきと語る。';

/**
 * シーンの役割ごとの語り口のタグ（英語の自由記述タグ。タグ無しの本文は平板に読まれる）。
 * 冒頭は掴み、中盤は説明、最後は背中を押す。
 * @param {number} index
 * @param {number} count
 */
export function deliveryTag(index, count) {
  if (index === 0) return '[confident, intriguing hook]';
  if (index === count - 1) return '[warm, encouraging]';
  return '[clear, engaging narration]';
}

/**
 * 本文の «[» «<» は Irodori ではタグの開始になる。ナレーションに紛れたものは全角にして無害化する。
 * @param {string} text
 */
export function sanitizeNarration(text) {
  return String(text ?? '')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .trim();
}

/**
 * /generate の引数を組む。
 *
 * @param {{
 *   text: string,
 *   index: number,
 *   count: number,
 *   seed: number,
 *   reference?: { path: string, meta: { _type: string }, orig_name: string } | null,
 *   voiceCaption?: string,
 *   styleCaption?: string,
 * }} o
 * @returns {unknown[]}
 */
export function irodoriArgs({
  text,
  index,
  count,
  seed,
  reference = null,
  voiceCaption = NARRATOR_VOICE,
  styleCaption = NARRATOR_STYLE,
}) {
  /** @type {Record<string, unknown>} */
  const v = {
    text: `${deliveryTag(index, count)}${sanitizeNarration(text)}`,
    // 参照があるときは voice caption を送らない（Irodori は 2 つの声の指定を拒む）
    speaker_source: reference ? 'reference' : 'voice_caption',
    voice_caption: reference ? '' : voiceCaption,
    ref_wavs: reference ? [reference] : null,
    style_caption: styleCaption,
    continuation_enabled: false,
    original_text: '',
    continuation_wav: null,
    duration_mode: 'auto', // 長さは Duration Predictor に任せる
    seconds: 10, // auto では使われない（UI の初期値）
    duration_scale: 1.0,
    num_steps: 40, // RF モデルの既定
    num_candidates: 1,
    seed: String(seed), // 63bit なので文字列で渡す
    cfg_scale_text: 3.0,
    cfg_scale_tag: 5.0,
    cfg_scale_speaker: 5.0,
    cfg_scale_voice: 3.0,
    cfg_scale_style: 5.0,
    cfg_guidance_mode: 'independent',
  };
  return IRODORI_FIELDS.map((k) => v[k]);
}

/**
 * 出力の先頭（1 つ目の音声）を取り出す。gr.Audio(type="numpy") の出力は FileData。
 * @param {unknown[]} data
 * @returns {{ url?: string, path?: string } | null}
 */
export function audioFileFrom(data) {
  const first = /** @type {any} */ (data?.[0]);
  if (!first) return null;
  if (typeof first === 'string') return { path: first };
  if (typeof first.url === 'string' || typeof first.path === 'string') {
    return { url: first.url || undefined, path: first.path || undefined };
  }
  return null;
}

/**
 * どのエンジンで読むか。既定は edge-tts（語ごとの時刻が取れる・無料・確実）。
 * @param {Record<string, string | undefined>} env
 * @returns {'edge' | 'irodori'}
 */
export function ttsEngine(env = {}) {
  return String(env.VAIZ_TTS_ENGINE || '').trim().toLowerCase() === 'irodori' ? 'irodori' : 'edge';
}
