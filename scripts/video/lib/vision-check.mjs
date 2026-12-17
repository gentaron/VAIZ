/**
 * 生成した画を «目で見て» 検品する（Cloudflare Workers AI の視覚モデル, 無料枠）。
 *
 * 発想は video-use / claude-video の «自己評価»: 作ったものを機械に見せて、
 * 人に渡す前に落とす。AI 画像の事故で一番多いのは
 *   - 崩れた文字・看板・ロゴ（スタイルで «文字を描くな» と言っても出る）
 *   - 透かし（ウォーターマーク）
 *   - 指・顔・建物の破綻
 * で、どれも縦動画では 1 秒目で «AI っぽい» と見抜かれる。
 *
 * 1 枚あたり 10〜20 ニューロン程度（画像トークン ~1600 + 出力 ~80）。
 * 検品の失敗（API が落ちた・JSON が読めない）は «合格» として扱う
 * （検品のせいで動画が止まるのが一番悪い）。
 */

/** 安い・画像を受ける・Workers AI の無料枠で動く視覚モデル */
export const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';

/** 1 回の検品の見積り（ニューロン）。予算の計算に使う */
export const VISION_NEURONS = 20;

export const VISION_PROMPT = [
  'You are a strict photo editor reviewing one AI-generated still for a vertical short video.',
  'Look carefully at the whole image and answer ONLY with compact JSON, no prose:',
  '{"text":bool,"watermark":bool,"deformed":bool,"score":1-10,"reason":"<=12 words"}',
  '- text: any letters, numbers, signs, captions, logos or pseudo-writing are visible',
  '- watermark: a stock-photo or signature watermark is visible',
  '- deformed: anatomy, hands, faces or objects are visibly malformed or melted',
  '- score: overall visual quality and composition as a professional cover image (10 = excellent)',
].join('\n');

/**
 * @typedef {{ text: boolean, watermark: boolean, deformed: boolean, score: number, reason: string }} Verdict
 */

/**
 * 視覚モデルの返答から判定を取り出す。前後に文章や ``` が付いていても読む。
 * 読めなければ null。
 * @param {unknown} response Workers AI の result.response（文字列）か、そのオブジェクト
 * @returns {Verdict | null}
 */
export function parseVerdict(response) {
  /** @type {any} */
  let obj = response;
  if (typeof response === 'string') {
    const s = response.indexOf('{');
    const e = response.lastIndexOf('}');
    if (s === -1 || e <= s) return null;
    try {
      obj = JSON.parse(response.slice(s, e + 1));
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const bool = (v) => v === true || v === 'true' || v === 'yes';
  const score = Number(obj.score);
  if (!Number.isFinite(score)) return null;
  return {
    text: bool(obj.text),
    watermark: bool(obj.watermark),
    deformed: bool(obj.deformed),
    score: Math.max(1, Math.min(10, score)),
    reason: String(obj.reason ?? '').slice(0, 120),
  };
}

/**
 * 判定から «描き直すべきか» を決める。
 * @param {Verdict | null} v
 * @param {{ minScore?: number }} [opts]
 * @returns {{ pass: boolean, issues: string[] }}
 */
export function judge(v, { minScore = 5 } = {}) {
  if (!v) return { pass: true, issues: [] }; // 検品できなかった画は止めない
  const issues = [];
  if (v.text) issues.push('text');
  if (v.watermark) issues.push('watermark');
  if (v.deformed) issues.push('deformed');
  if (v.score < minScore) issues.push(`score ${v.score} < ${minScore}`);
  return { pass: issues.length === 0, issues };
}

/**
 * 2 枚のうち «より良い方» を選ぶ。問題の数が少ない方、同数なら点の高い方。
 * 引き分けは元の画（a）を残す（描き直しの利得が無い）。
 * @param {Verdict | null} a
 * @param {Verdict | null} b
 * @returns {'a' | 'b'}
 */
export function better(a, b) {
  const ia = judge(a).issues.length;
  const ib = judge(b).issues.length;
  if (ib !== ia) return ib < ia ? 'b' : 'a';
  return (b?.score ?? 0) > (a?.score ?? 0) ? 'b' : 'a';
}

/**
 * 描き直し用のシード。動画全体のシードからずらす（同じシードでは同じ画が出る）。
 * Workers AI の seed は 32bit に収める。
 * @param {number} seed
 * @param {number} index シーン番号
 */
export function repairSeed(seed, index) {
  return (seed + 7919 * (index + 1)) % 2_147_483_647;
}

/**
 * 描き直しのプロンプト。検品で見つかった問題を «避けるもの» として明示する。
 * @param {string} prompt 元のプロンプト
 * @param {string[]} issues
 */
export function repairPrompt(prompt, issues) {
  const avoid = [];
  if (issues.includes('text')) avoid.push('absolutely no text, letters, signs or logos anywhere');
  if (issues.includes('watermark')) avoid.push('no watermark, no signature');
  if (issues.includes('deformed')) avoid.push('anatomically and structurally correct, clean geometry');
  if (avoid.length === 0) avoid.push('striking professional composition, crisp detail');
  return `${prompt}. ${avoid.join(', ')}`;
}
