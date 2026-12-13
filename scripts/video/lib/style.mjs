/**
 * VAIZ — 画の統一（スタイルバイブルと決定論的な種）
 *
 * 1 本の動画は 7 枚前後の静止画からできている。各シーンのプロンプトだけを
 * 投げると、7 枚が «別の映画の断片» になる。色温度もレンズも質感も揃わず、
 * 切り替わるたびに視聴者の注意が «絵» に戻ってしまう。
 *
 * 対策は 2 つしかない（無料枠でできることとして）。
 *
 * 1. スタイルバイブル — 全シーンに同じ «撮り方» の記述を足す。
 *    照明・レンズ・粒子・配色をプロンプト側で固定する。
 * 2. 同一シード — シードを受け付けるモデルなら、全シーンで同じ値を使う。
 *    拡散モデルは同じシードだと構図と配色の «癖» が揃う。
 *
 * どちらも «その日の動画の中では一定、日によって変わる» のが望ましい。
 * 毎日同じ絵では飽きるし、1 本の中でばらけては困る。
 * そこで Linear の issue 識別子から決定論的に選ぶ。
 * 同じ issue を再実行すれば同じ画になる（再開・再試行で絵が変わらない）。
 *
 * 純粋関数だけを置く。
 */

/**
 * FNV-1a 32bit。短い文字列を安定した整数に落とすだけなので、
 * 暗号強度は不要（crypto を持ち込まない）。
 * @param {string} str
 * @returns {number} 0 以上の 32bit 整数
 */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    // 16777619 を掛ける。32bit に収めるため Math.imul を使う
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * スタイルバイブル。
 *
 * positive は全シーンのプロンプト末尾に足す «撮り方» の指定。
 * negative は negative_prompt を受け付けるモデルにだけ渡す。
 *
 * 選定方針:
 * - 文字を描かせない（AI 画像の文字は必ず崩れる。字幕は ffmpeg が焼く）
 * - 人の顔を主題にしない（崩れやすく、肖像の問題も避けたい）
 * - 縦構図で «上下に余白» がある絵（字幕と UI が乗る領域を空ける）
 * - 1 枚で意味が立つ抽象度（報道写真ではなく «概念の絵»）
 *
 * @type {Array<{ name: string, positive: string, negative: string }>}
 */
export const STYLE_PRESETS = [
  {
    name: 'editorial-cinematic',
    positive:
      'cinematic editorial photography, single subject, shallow depth of field, ' +
      'soft directional window light, muted desaturated palette with one deep accent color, ' +
      'fine film grain, 35mm lens, vertical composition with generous empty space at top and bottom',
    negative:
      'text, letters, words, watermark, logo, signature, caption, ui, interface, ' +
      'collage, split screen, busy background, cluttered, deformed hands, extra fingers, face closeup',
  },
  {
    name: 'architectural-minimal',
    positive:
      'minimal architectural photography, large flat planes of concrete and glass, ' +
      'one small human-scale element for scale, overcast diffuse light, ' +
      'cool neutral palette, high dynamic range but low contrast, ' +
      'vertical composition, strong negative space in the upper and lower thirds',
    negative:
      'text, letters, words, watermark, logo, signature, people closeup, crowd, ' +
      'collage, split screen, oversaturated, hdr halo, cluttered detail, deformed geometry',
  },
  {
    name: 'ink-and-paper',
    positive:
      'monochrome ink illustration on heavy textured paper, confident sparse brush strokes, ' +
      'one single vermilion accent, wide margins, generous white space, ' +
      'quiet contemplative mood, vertical composition with empty space at top and bottom',
    negative:
      'text, letters, words, kanji, calligraphy, watermark, logo, signature, ' +
      'photorealistic, 3d render, busy pattern, frame, border, collage, split screen',
  },
  {
    name: 'long-exposure-night',
    positive:
      'long exposure night photography, light trails against deep blue-black, ' +
      'wet reflective surfaces, single warm sodium light source, ' +
      'heavy atmospheric haze, anamorphic flare, fine grain, ' +
      'vertical composition with dark empty space at top and bottom',
    negative:
      'text, letters, words, watermark, logo, signature, daylight, people closeup, ' +
      'collage, split screen, neon clutter, oversaturated, noisy artifacts, deformed geometry',
  },
  {
    name: 'macro-material',
    positive:
      'macro photograph of a single material surface, paper fibre, oxidised metal or woven fabric, ' +
      'raking light revealing texture, extremely shallow depth of field, ' +
      'earth-toned palette with one cold highlight, ' +
      'vertical composition, the subject occupying the middle band of the frame ' +
      'with soft out-of-focus space at top and bottom',
    negative:
      'text, letters, words, watermark, logo, signature, people, faces, hands, ' +
      'collage, split screen, plastic look, cgi, oversharpened, chromatic aberration',
  },
  {
    name: 'diagrammatic-abstract',
    positive:
      'abstract geometric composition, overlapping translucent planes and thin precise lines, ' +
      'risograph print texture, two-colour palette plus paper white, ' +
      'flat even lighting, no perspective, ' +
      'vertical composition balanced around the centre with wide empty margins',
    negative:
      'text, letters, numbers, labels, annotation, watermark, logo, signature, ' +
      'photorealistic, people, faces, gradient mesh, drop shadow, 3d render, collage',
  },
];

/**
 * 1 本の動画のスタイルを決める。
 *
 * plan 側が style を明示していればそれを尊重し（将来 plan.mjs が
 * 企画に合わせて選べるようにする余地）、無ければ識別子から決定論的に選ぶ。
 *
 * @param {{ identifier?: string, title?: string, style?: string }} plan
 * @returns {{ name: string, positive: string, negative: string, seed: number }}
 */
export function pickStyle(plan) {
  const key = plan?.identifier || plan?.title || 'vaiz';
  const h = fnv1a(key);

  const named = plan?.style && STYLE_PRESETS.find((s) => s.name === plan.style);
  const preset = named || STYLE_PRESETS[h % STYLE_PRESETS.length];

  // シードは «その動画で一定» であればよい。32bit に収める
  // （Workers AI の seed は整数。巨大値を弾くモデルがあるため上位を削る）。
  return { ...preset, seed: h % 2_147_483_647 };
}

/**
 * シーンのプロンプトにスタイルバイブルを足す。
 *
 * モデル側の上限（flux-1-schnell は 2048 文字）を超えないよう、
 * «シーンの内容» を優先して残し、スタイルを削る。内容が落ちると
 * 絵が企画と無関係になるため、順序はこれで固定する。
 *
 * @param {string} scenePrompt
 * @param {string} stylePositive
 * @param {number} maxChars
 * @returns {string}
 */
export function buildPrompt(scenePrompt, stylePositive, maxChars = 2048) {
  const scene = (scenePrompt || '').trim();
  const style = (stylePositive || '').trim();
  if (!style) return scene.slice(0, maxChars);

  const joined = `${scene}. ${style}`;
  if (joined.length <= maxChars) return joined;

  // シーンだけで上限を超えるならシーンを切る。そうでなければスタイルを切る。
  if (scene.length >= maxChars) return scene.slice(0, maxChars);
  return joined.slice(0, maxChars);
}
