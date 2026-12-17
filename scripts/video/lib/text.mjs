/**
 * VAIZ — 日本語テキスト層（字幕の折り返しと尺の見積り）
 *
 * ここが「トークナイザー」にあたる段。2 つの仕事がある。
 *
 * 1. 字幕の折り返し — BudouX で文節に切ってから行に詰める。
 *    文字数だけで折ると「集合的記 / 憶とは」のように語の途中で切れる。
 *    視聴者は 1 行を一目で読むので、語が割れた瞬間に読み直しが起きる。
 *    BudouX は Google の軽量な分割器で、辞書を持たず（学習済みモデルが
 *    JSON で同梱）、オフラインで動き、依存も小さい。形態素解析器
 *    (MeCab/unidic) は精度は上だが CI で数百 MB になるため採らない。
 *
 * 2. 尺の見積り — 日本語はモーラ（拍）でほぼ等速に読まれるので、
 *    文字種ごとの重みでモーラ数を推定すれば秒数が読める。
 *    plan.mjs がこれで「尺に収まるナレーション」を書かせ、
 *    tts.mjs が実測値と突き合わせて係数のずれを報告する。
 *
 * 純粋関数だけを置く（ネットワークも ffmpeg も触らない）。
 */

import { loadDefaultJapaneseParser } from 'budoux';

/** BudouX のパーサは生成コストがあるので 1 度だけ作る */
let _parser = null;
function parser() {
  if (!_parser) _parser = loadDefaultJapaneseParser();
  return _parser;
}

// ═══════════════════════════════════════════════════════════════
// 文字幅 — 全角 1.0 / 半角 0.5
// ═══════════════════════════════════════════════════════════════
/**
 * 半角は 0.5 文字、全角は 1 文字として数える。
 * @param {string} ch
 */
export function charWidth(ch) {
  return /[ -~｡-ﾟ]/.test(ch) ? 0.5 : 1;
}

/** 文字列の全角換算幅 */
export function textWidth(text) {
  let w = 0;
  for (const ch of text) w += charWidth(ch);
  return w;
}

// ═══════════════════════════════════════════════════════════════
// 禁則処理（BudouX が切れなかったときの文字単位フォールバック用）
// ═══════════════════════════════════════════════════════════════
const NO_LINE_START =
  '、。，．・：；？！ー〜）」』】〉》〕｝”’ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ々…';
const NO_LINE_END = '（「『【〈《〔｛“‘';

/**
 * 日本語テキストを maxWidth（全角換算）で文字単位に折り返す。
 * BudouX で切った 1 文節が 1 行に収まらないときだけ使う最後の手段。
 * @param {string} text
 * @param {number} maxWidth
 */
export function wrapByChar(text, maxWidth) {
  const lines = [];
  let line = '';
  let width = 0;

  for (const ch of text) {
    const w = charWidth(ch);
    if (line && width + w > maxWidth) {
      let carry = '';
      if (NO_LINE_START.includes(ch)) {
        // 行頭に置けない文字（句読点・小書き仮名・長音符など）。
        // はみ出させると字幕が画面外に出るので、直前の 1 文字を一緒に
        // 次の行へ送って «上限を超えない» ほうを守る。
        // 直前 1 文字しかない場合だけは、送ると空行になるのではみ出しを許す。
        if (line.length > 1) {
          carry = line[line.length - 1];
          line = line.slice(0, -1);
        } else {
          line += ch;
          width += w;
          continue;
        }
      } else if (NO_LINE_END.includes(line[line.length - 1])) {
        // 行末に来られない文字（開き括弧など）は次の行へ送る
        carry = line[line.length - 1];
        line = line.slice(0, -1);
      }
      lines.push(line);
      line = carry + ch;
      width = textWidth(line);
      continue;
    }
    line += ch;
    width += w;
  }
  if (line) lines.push(line);
  return lines;
}

// ═══════════════════════════════════════════════════════════════
// BudouX による文節分割
// ═══════════════════════════════════════════════════════════════
/**
 * 文を文節（句）に切る。折り返しはこの境界でしか起こさない。
 * @param {string} text
 * @returns {string[]}
 */
export function segmentJa(text) {
  const t = (text || '').trim();
  if (!t) return [];
  const phrases = parser().parse(t);
  // BudouX は空要素を返さないが、将来の版で返っても落ちないようにしておく
  return phrases.filter((p) => p.length > 0);
}

/**
 * 1 行に収まらない文節を、収まる塊に割る。
 * 返り値の各要素は必ず maxWidth 以下（1 文字が maxWidth を超える場合を除く）。
 */
function splitLongPhrase(phrase, maxWidth) {
  return textWidth(phrase) <= maxWidth ? [phrase] : wrapByChar(phrase, maxWidth);
}

// ═══════════════════════════════════════════════════════════════
// 行組み — 行長のばらつきを最小化する
//
// 貪欲に詰めると最終行が 1 文節だけ残って «孤立行» になりやすい
// （「〜という / こと。」のような字幕）。行数は同じまま見栄えだけが悪い。
// 文節数は多くて 20 程度なので、総当たりに近い DP で
// 「各行の余白の二乗和」を最小化する割り方を選べる。
// Knuth–Plass の素朴版。
// ═══════════════════════════════════════════════════════════════
/**
 * @param {string[]} units 1 行に収まることが保証された塊の列
 * @param {number} maxWidth
 * @returns {string[]} 組んだ行
 */
export function packLines(units, maxWidth) {
  const n = units.length;
  if (n === 0) return [];

  const w = units.map(textWidth);
  const INF = Number.POSITIVE_INFINITY;
  // cost[i] = units[i..] を組んだときの最小コスト
  const cost = new Array(n + 1).fill(INF);
  const next = new Array(n + 1).fill(-1);
  cost[n] = 0;

  for (let i = n - 1; i >= 0; i--) {
    let lineW = 0;
    for (let j = i; j < n; j++) {
      lineW += w[j];
      // 1 文節でも超える場合は、その 1 文節だけで 1 行にする（詰む回避）
      if (lineW > maxWidth && j > i) break;
      const slack = maxWidth - lineW;
      // 最終行の余白も罰する。罰さないと «最後の行だけ 2 文字» という
      // 組み方がコスト 0 で最適になってしまい、避けたかった孤立行が
      // むしろ選ばれる（['ああああああいいいいいい','うう'] 問題）。
      // 全行を均すと ['ああああああ','いいいいいいうう'] が選ばれる。
      // 二乗和なので「行数を無駄に増やす」方向には働かない。
      const c = slack * slack + cost[j + 1];
      if (c < cost[i]) {
        cost[i] = c;
        next[i] = j + 1;
      }
    }
  }

  const lines = [];
  for (let i = 0; i !== n; ) {
    const j = next[i];
    lines.push(units.slice(i, j).join(''));
    i = j;
  }
  return lines;
}

/**
 * 字幕 1 枚の行を作る。文節境界で折り、行長を揃える。
 * @param {string} text
 * @param {number} maxWidth 1 行の全角換算上限
 * @returns {string[]}
 */
export function wrapCaption(text, maxWidth) {
  const phrases = segmentJa(text);
  if (phrases.length === 0) return [];
  const units = phrases.flatMap((p) => splitLongPhrase(p, maxWidth));
  return packLines(units, maxWidth);
}

// ═══════════════════════════════════════════════════════════════
// モーラ推定 — ナレーションの尺を読む
//
// 日本語はモーラがほぼ等間隔に発話されるので、モーラ数 ÷ 発話速度で
// 秒数が出る。問題は漢字の読みが文字から分からないこと。辞書を積めば
// 正確になるが CI が重くなるので、文字種ごとの平均で近似する。
// 係数は edge-tts ja-JP-NanamiNeural の実測から決めた（下記 MORA_PER_SEC）。
//
// 正確さの要求水準はそれほど高くない: 実尺は tts.mjs の実測値で決まり、
// この推定は «企画段階でナレーションを尺に収める» ためだけに使う。
// ═══════════════════════════════════════════════════════════════

/** 拗音（直前の子音と合わせて 1 モーラになるので自身は 0） */
const YOUON = 'ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ';
/** 促音・撥音・長音はそれぞれ 1 モーラ */
const MORA_ONE_SPECIAL = 'っッんンーｰ';

/** 文字種ごとのモーラ重み。コメントの根拠は上記のとおり。 */
export const MORA_WEIGHTS = {
  kana: 1, // あ〜ん、ア〜ン
  kanji: 1.9, // 音読み 2 モーラ前後が多い。下記の実測フィットで 1.92 が出たので 1.9
  digit: 2.0, // 「300」→ サンビャク（3 文字 5 モーラ）程度
  upperLetter: 2.0, // 頭字語は 1 文字ずつ読まれる。「AI」→ エーアイ（2 文字 4 モーラ）
  lowerLetter: 0.6, // 単語として読まれる。「linear」→ リニア（6 文字 3 モーラ）
};

/** 句読点が生む間（秒）。モーラではなく純粋な無音なので別で足す。 */
export const PAUSE_SECONDS = { '、': 0.18, '。': 0.35, '！': 0.35, '？': 0.4, '…': 0.3 };

/**
 * テキストのモーラ数を推定する。
 * @param {string} text
 * @returns {number}
 */
export function estimateMora(text) {
  let mora = 0;
  const chars = [...(text || '')];

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (YOUON.includes(ch)) continue; // 直前と合わせて 1 モーラ
    if (MORA_ONE_SPECIAL.includes(ch)) {
      mora += 1;
      continue;
    }
    if (/[ぁ-ゖァ-ヺ]/.test(ch)) {
      mora += MORA_WEIGHTS.kana;
      continue;
    }
    if (/[一-鿿々]/.test(ch)) {
      mora += MORA_WEIGHTS.kanji;
      continue;
    }
    if (/[0-9０-９]/.test(ch)) {
      mora += MORA_WEIGHTS.digit;
      continue;
    }
    if (/[A-Z]/.test(ch)) {
      // 連続する大文字は頭字語として 1 文字ずつ読まれる。
      // 単独の大文字で始まる単語（Linear 等）は小文字側の重みで数える。
      const isAcronym = /[A-Z]/.test(chars[i + 1] || '') || /[A-Z]/.test(chars[i - 1] || '');
      mora += isAcronym ? MORA_WEIGHTS.upperLetter : MORA_WEIGHTS.lowerLetter;
      continue;
    }
    if (/[a-z]/.test(ch)) {
      mora += MORA_WEIGHTS.lowerLetter;
      continue;
    }
    // 記号・空白・句読点はモーラを持たない（間は estimateSeconds で足す）
  }

  return mora;
}

/** 句読点が生む無音の合計（秒） */
export function estimatePauses(text) {
  let s = 0;
  for (const ch of text || '') s += PAUSE_SECONDS[ch] || 0;
  return s;
}

/**
 * 発話速度（モーラ/秒）。edge-tts ja-JP-NanamiNeural --rate +0% の実測。
 *
 * 決め方: 実際のブリーフから起こした日本語 10 文を edge-tts に通し、
 * WAV の実尺から句読点の無音を引いた «発話時間» に対して
 * モーラ数を最小二乗で当てた。結果は 6.85 モーラ/秒、
 * 残差は最大 ±9%（漢字重み 1.92 と同時推定）。
 * 10 文しかないので過剰に追い込まず、丸めた値を使う。
 *
 * tts.mjs が毎回実測比を出し、ここから 15% 以上ずれたら警告する。
 * 声や --rate を変えたらこの値も変わるので、環境変数で上書きできる。
 */
export const MORA_PER_SEC = Number(process.env.VAIZ_MORA_PER_SEC || 6.85);

/**
 * ナレーションの発話秒数を推定する。
 * @param {string} text
 * @param {number} [moraPerSec]
 */
export function estimateSeconds(text, moraPerSec = MORA_PER_SEC) {
  if (!text) return 0;
  return estimateMora(text) / moraPerSec + estimatePauses(text);
}

/**
 * 目標秒数に収まるモーラ数の上限。plan.mjs がプロンプトに入れる。
 * @param {number} seconds
 */
export function moraBudget(seconds, moraPerSec = MORA_PER_SEC) {
  return Math.round(seconds * moraPerSec);
}

// ═══════════════════════════════════════════════════════════════
// TTS 前の正規化
//
// 無料モデルはナレーションに Markdown やリンクを混ぜてくることがある。
// edge-tts は「#」や URL をそのまま読み上げてしまうので、
// 音声に入れてはいけないものだけを落とす。
// 読みの改善（記号 → 日本語）は誤爆が怖いので最小限に留める。
// ═══════════════════════════════════════════════════════════════
/**
 * 記号 → 読み。誤読が確実なものだけを入れる。
 * @type {Array<[RegExp, string]>}
 */
export const READING_FIXES = [
  [/([0-9０-９])\s*%/g, '$1パーセント'],
  [/([0-9０-９])\s*℃/g, '$1度'],
  [/\s*&\s*/g, 'と'],
  [/～/g, 'から'],
];

/**
 * ナレーションを音声合成にかける前に整える。
 * @param {string} text
 */
export function normalizeForTts(text) {
  let t = text || '';

  // Markdown の装飾とリンク（読み上げてはいけないもの）
  t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1'); // [文字](url) → 文字
  t = t.replace(/https?:\/\/\S+/g, ''); // 裸の URL
  t = t.replace(/[*_`]{1,3}/g, ''); // **強調** / `code`
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, ''); // 見出し記号
  t = t.replace(/^\s*[-–—•]\s+/gm, ''); // 箇条書きの先頭

  for (const [re, to] of READING_FIXES) t = t.replace(re, to);

  return t.replace(/\s+/g, ' ').trim();
}

// ═══════════════════════════════════════════════════════════════
// 字幕カード — 1 シーンを «読める単位» に割って、尺を配分する
//
// 1 シーンのナレーション全文を 1 枚の字幕として出すと、6 秒で 40 文字を
// 読ませることになる。それを画面に収めるには文字を小さくするしかなく、
// 実機（スマホ、片手持ち、音声オフ）では読み切れない。
//
// 短尺動画で実際に使われているのは «今喋っているところだけを大きく出す»
// 形式。語単位まで刻むには音素アライメントが要るが、それは無料枠では重い。
// ここでは文節単位でカードに割り、各カードの尺を «モーラ数 + 無音»
// の比で配る。モーラ推定は edge-tts の実測に対して誤差 8% 程度なので、
// 1 枚 1.5〜3 秒のカードでは体感できるずれにならない。
// ═══════════════════════════════════════════════════════════════

/** カードの切れ目として自然な文末 */
const SENTENCE_END = '。！？!?';

/**
 * ナレーションを «1 枚に収まる» 字幕カードへ割る。
 *
 * @param {string} text
 * @param {number} maxWidth 1 行の全角換算上限
 * @param {number} maxLines 1 枚の行数上限
 * @returns {string[][]} カードごとの行の配列
 */
export function splitCaptionCards(text, maxWidth, maxLines) {
  const phrases = segmentJa(text);
  if (phrases.length === 0) return [];
  const units = phrases.flatMap((p) => splitLongPhrase(p, maxWidth));

  const cards = [];
  let current = [];

  const flush = () => {
    if (current.length > 0) {
      cards.push(packLines(current, maxWidth));
      current = [];
    }
  };

  for (const unit of units) {
    const candidate = [...current, unit];
    // 1 枚に収まらなくなったら、直前までで 1 枚にする
    if (current.length > 0 && packLines(candidate, maxWidth).length > maxLines) {
      flush();
      current = [unit];
    } else {
      current = candidate;
    }
    // 文が終わったらそこで切る。文をまたぐカードは読みのリズムを壊す
    if (SENTENCE_END.includes(unit[unit.length - 1])) flush();
  }
  flush();

  return cards;
}

/**
 * カードに尺を配る。
 *
 * 重みは «そのカードを読むのにかかる推定秒数»（モーラ + 句読点の無音）。
 * 実測の総尺に合わせて正規化するので、推定の絶対値がずれていても
 * カード間の相対的な配分だけが効く。推定が全体として 8% ずれていても、
 * 比で使う限り影響しない。
 *
 * @param {string[][]} cards
 * @param {number} startSec シーンの音声開始
 * @param {number} totalSec シーンの音声実測長
 * @returns {Array<{ lines: string[], start: number, end: number }>}
 */
export function distributeCards(cards, startSec, totalSec) {
  if (cards.length === 0) return [];

  const weights = cards.map((lines) => Math.max(estimateSeconds(lines.join('')), 0.01));
  const sum = weights.reduce((a, b) => a + b, 0);

  let cursor = startSec;
  return cards.map((lines, i) => {
    // 最後のカードは丸め誤差を吸収してシーン末にぴったり合わせる
    const end = i === cards.length - 1 ? startSec + totalSec : cursor + (weights[i] / sum) * totalSec;
    const card = { lines, start: cursor, end };
    cursor = end;
    return card;
  });
}

// ═══════════════════════════════════════════════════════════════
// 字幕カードを «実際の発話» に合わせる（edge-tts の WordBoundary）
//
// distributeCards はモーラ数からの推定で、1 枚あたり数百 ms はずれうる。
// edge-tts は語ごとに «どこで発音したか» を返すので、それがあれば推定をやめ、
// カードの切り替えと語ごとのハイライト（カラオケ）を実測に合わせる。
//
// 照合は «文字と数字だけ» を NFKC で揃えて比べる（句読点・空白・記号は無視）。
// 一致しなければ null を返し、呼び出し側は従来の推定配分に戻る。
// ═══════════════════════════════════════════════════════════════

const KEY_CHAR = /[\p{L}\p{N}]/u;

/** 照合用のキー列: 1 文字ずつ NFKC にして、文字・数字だけを小文字で残す */
function keyChars(ch) {
  return [...ch.normalize('NFKC').toLowerCase()].filter((c) => KEY_CHAR.test(c));
}

/**
 * @typedef {{ text: string, start: number, end: number }} SpokenWord
 * @typedef {{ text: string, start: number, end: number }} KaraokeSegment
 */

/**
 * カードを語の実測時刻に合わせる。
 *
 * @param {string[][]} cards splitCaptionCards の結果
 * @param {SpokenWord[]} words クリップ先頭からの秒（edge-tts の WordBoundary）
 * @param {number} startSec シーンの音声開始（タイムライン上）
 * @param {number} totalSec シーンの音声実測長
 * @param {{ lead?: number }} [opts] lead: カードを発話より少し先に出す秒数
 * @returns {Array<{ lines: string[], start: number, end: number, segments: KaraokeSegment[] }> | null}
 */
export function alignCardsToWords(cards, words, startSec, totalSec, { lead = 0.08 } = {}) {
  if (!Array.isArray(words) || words.length === 0 || cards.length === 0) return null;

  // 語側: キー文字ごとの «発音された時刻»（語の中は文字数で按分）
  const wordKeys = [];
  words.forEach((w, wi) => {
    const keys = keyChars(String(w.text ?? ''));
    const s = Number(w.start);
    const e = Math.max(s, Number(w.end) || s);
    if (!Number.isFinite(s)) return;
    keys.forEach((k, j) => wordKeys.push({ k, wi, t: s + ((e - s) * j) / keys.length, e }));
  });

  // カード側: 元の文字ごとに、どのキー文字に当たるか
  /** @type {Array<{ card: number, line: number, ch: string, key: number }>} */
  const chars = [];
  let keyCount = 0;
  cards.forEach((lines, ci) =>
    lines.forEach((line, li) => {
      for (const ch of line) {
        const n = keyChars(ch).length;
        chars.push({ card: ci, line: li, ch, key: n > 0 ? keyCount : -1 });
        keyCount += n;
      }
    }),
  );

  if (keyCount !== wordKeys.length || keyCount === 0) return null;
  const cardKeys = chars.flatMap((c) => keyChars(c.ch));
  for (let i = 0; i < keyCount; i++) if (cardKeys[i] !== wordKeys[i].k) return null;

  const sceneEnd = startSec + totalSec;
  const at = (key) => startSec + Math.min(totalSec, Math.max(0, wordKeys[key].t));

  // カードの開始 = 最初のキー文字の発音時刻 - lead。単調に、シーンの中に収める
  const starts = cards.map((_, ci) => {
    const first = chars.find((c) => c.card === ci && c.key >= 0);
    return first ? at(first.key) - lead : null;
  });
  let prev = startSec;
  const fixed = starts.map((s, ci) => {
    const v = ci === 0 ? startSec : Math.min(sceneEnd, Math.max(prev, s ?? prev));
    prev = v;
    return v;
  });

  return cards.map((lines, ci) => {
    const start = fixed[ci];
    const end = ci === cards.length - 1 ? sceneEnd : fixed[ci + 1];

    // 語ごとにまとめる（記号は直前の語に付ける）。行の境目は \N で残す
    /** @type {Array<{ text: string, t: number | null, wi: number, e: number | null }>} */
    const groups = [];
    let lastLine = 0;
    for (const c of chars.filter((x) => x.card === ci)) {
      const br = c.line !== lastLine ? '\\N' : '';
      lastLine = c.line;
      const wi = c.key >= 0 ? wordKeys[c.key].wi : -1;
      const g = groups[groups.length - 1];
      const e = c.key >= 0 ? startSec + Math.min(totalSec, wordKeys[c.key].e) : null;
      if (g && (wi === -1 || wi === g.wi)) {
        g.text += br + c.ch;
        if (e !== null) g.e = Math.max(g.e ?? e, e);
      } else if (!g && wi === -1) {
        groups.push({ text: br + c.ch, t: null, wi: -1, e: null });
      } else {
        groups.push({ text: br + c.ch, t: Math.max(start, at(c.key)), wi, e });
      }
    }
    // 先頭が記号だけのまとまりなら次の語に吸収させる
    if (groups.length > 1 && groups[0].t === null) {
      groups[1].text = groups[0].text + groups[1].text;
      // 記号だけの頭は時刻を持たないので、次の語の時刻をそのまま使う
      groups.shift();
    }
    // 塗りは «その語を発音している間» だけ。句読点の息継ぎの間は塗り終えたまま待つ
    const segments = groups.map((g, gi) => {
      const s = g.t ?? start;
      const next = gi + 1 < groups.length ? groups[gi + 1].t ?? end : end;
      const spokenEnd = g.e ?? next;
      return { text: g.text, start: s, end: Math.min(end, next, Math.max(s, spokenEnd)) };
    });
    return { lines, start, end, segments };
  });
}

/**
 * カードを ASS のカラオケ（\kf: 左から塗る）の本文にする。
 * 先頭の «まだ誰も喋っていない» 時間は空の \k で待つ。
 * 端数の累積でずれないよう、境目の時刻を centisecond に丸めてから差を取る。
 *
 * @param {{ start: number, segments: KaraokeSegment[] }} card
 * @returns {string}
 */
export function karaokeText(card) {
  const cs = (t) => Math.round(t * 100);
  let cursor = cs(card.start);
  let out = '';
  for (const seg of card.segments) {
    const s = cs(seg.start);
    if (s > cursor) {
      out += `{\\k${s - cursor}}`;
      cursor = s;
    }
    const e = Math.max(cursor, cs(seg.end));
    out += `{\\kf${e - cursor}}${seg.text}`;
    cursor = e;
  }
  return out;
}
