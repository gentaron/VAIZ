/**
 * VAIZ — ffmpeg フィルタグラフの組み立て（純粋関数）
 *
 * ■ なぜ 1 パスにするのか
 *
 * 旧実装はシーンごとに clip_i.mp4 を H.264 で書き、それを 2 本ずつ
 * xfade で混ぜて merged_i.mp4 を書き、最後にもう一度 crf 23 で焼いていた。
 * 7 シーンなら 7 + 6 + 1 = 14 回エンコードする。
 *
 * 問題は 2 つ。
 *
 * 1. 世代劣化 — xfade は N-1 回、同じ画素を «復号して混ぜて再圧縮» する。
 *    最初のシーンは 8 回再圧縮される。グラデーションにバンドが出る。
 * 2. 時間 — 無料の GitHub Actions runner で 14 回のエンコードは素直に遅い。
 *
 * ffmpeg は 1 つの filter_complex で «全部» を記述できる。
 * 画像 N 枚 + 音声 N 本を入力に取り、zoompan と xfade と字幕焼きと
 * 音声処理を 1 本のグラフに書いて、エンコードは 1 回だけにする。
 * 中間ファイルも消える（掃除の必要もなくなる）。
 *
 * ■ なぜここが純粋関数なのか
 *
 * ffmpeg は «壊れたグラフ» でもしばしば成功し、真っ黒や無音の動画を
 * 終了コード 0 で返す。壊れたことがテストで分かるのは文字列の形だけなので、
 * グラフを組む部分を副作用から切り離してテストできるようにしている。
 */

import { alignCardsToWords, distributeCards, karaokeText, splitCaptionCards, textWidth } from './text.mjs';

export const W = 1080;
export const H = 1920;
export const FPS = 30;

/** シーン間の重なり（秒）。全シーン同じ値・同じ種類で統一する。 */
export const XFADE_DUR = 0.35;
/** 各シーンの音声前後に入れる無音余白（秒） */
export const PADDING = 0.3;
/** Ken Burns の最大倍率 */
export const ZOOM_MAX = 1.18;

/**
 * zoompan の拡大でぼやけないよう、合成を 2 倍解像度で行ってから縮小する。
 * 1.18 倍のクロップを等倍のまま拡大すると目に見えて甘くなる。
 */
export const SUPER = 2;

// ── 字幕 ──────────────────────────────────────────────────────
export const FONT = 'Noto Sans CJK JP';

/**
 * 字幕の見た目。
 *
 * 旧実装は 52px / 1 行 17 文字 / 下マージン 170 だった。問題は 2 つ。
 *
 * 1. 小さい — 縦型の視聴は «ほぼ全部スマホ» で、1080 幅の 52px は
 *    実機で 4mm 程度しかない。短尺動画の字幕は本文ではなく見出しの大きさで置く。
 * 2. 下マージン 170 がプラットフォームの UI に埋まる。
 *    TikTok は下 380px 前後（キャプション + ボタン列）、
 *    Reels も 320px 前後、Shorts は 200px 前後を自前の UI で覆う。
 *    170px に置いた字幕は «3 つのうち 3 つで» 隠れる。
 *
 * そこで下マージンを 400 にする。3 つのプラットフォームの最大値（380）より上。
 *
 * 文字の大きさは «1 枚に何を出すか» と一体で決まる。
 * シーン全文（6 秒で 40 文字前後）を 1 枚に出すなら小さくするしかない。
 * そこで文を字幕カードに割り、喋っているところだけを出す
 * （lib/text.mjs の splitCaptionCards / distributeCards）。
 * 1 枚が 2 行 x 11 文字までなら 80px に上げられる。
 * 使える横幅は 1080 - 72*2 = 936px、全角 1 文字 ≒ 80px なので 11 文字。
 */
export const FONT_SIZE = 80;
export const SUB_MARGIN_X = 72;
export const SUB_MARGIN_V = 400;
export const MAX_LINE_WIDTH = 11;
/** 1 枚の字幕カードに許す行数 */
export const MAX_CAPTION_LINES = 2;
/** これより短く表示されるカードは読む前に消える */
export const MIN_CARD_SECONDS = 0.9;

// ═══════════════════════════════════════════════════════════════
// タイムライン
//   clip[i] の尺       = PADDING + narration[i] + PADDING
//   clip[i] の開始位置 = 直前までの累積 - xfade の重なり分
//
// 字幕・音声・xfade のオフセットが全部この 1 つの計算を共有する。
// （xfade の offset は clipStart と同じ値になる: 証明は concatXfade に）
// ═══════════════════════════════════════════════════════════════
/**
 * @param {Array<{ index: number, duration: number }>} timing
 */
export function buildTimeline(timing) {
  let cursor = 0;
  const scenes = timing.map((t) => {
    const clipDur = t.duration + PADDING * 2;
    const start = cursor;
    cursor += clipDur - XFADE_DUR;
    return {
      index: t.index,
      clipDur,
      clipStart: start,
      audioStart: start + PADDING,
      audioEnd: start + PADDING + t.duration,
    };
  });
  const last = scenes[scenes.length - 1];
  return { scenes, total: last.clipStart + last.clipDur };
}

// ═══════════════════════════════════════════════════════════════
// Ken Burns
// ═══════════════════════════════════════════════════════════════
/**
 * zoompan の z 式。
 *
 * zoom の累積変数を使うと ffmpeg のバージョン差で挙動が揺れるので、
 * 出力フレーム番号 on の一次関数として書く（完全に決定的）。
 * 偶数シーンは寄り、奇数シーンは引き。交互にすることで
 * «同じ動きの繰り返し» に見えないようにしている。
 *
 * @param {number} i シーン番号
 * @param {number} frames そのシーンの出力フレーム数
 */
export function kenBurnsExpr(i, frames) {
  const span = Math.max(frames - 1, 1);
  const delta = (ZOOM_MAX - 1).toFixed(4);
  return i % 2 === 0 ? `1+${delta}*on/${span}` : `${ZOOM_MAX}-${delta}*on/${span}`;
}

/**
 * 1 シーンの映像チェーン。
 *
 * ■ vertical（モデルが 1080x1920 を直接出した場合）
 *   画面全部が絵になる。はみ出す端だけを切る。
 *
 * ■ それ以外（正方形。flux-1-schnell など）
 *   縦に伸ばすと人も物も歪むので伸ばさない。切り抜きで縦にすると
 *   正方形の横 56% しか残らず、主題が切れる上に 1.9 倍に拡大されて甘くなる。
 *   そこで «ぼかした自分自身を背景に敷いて中央に置く»。
 *   これは意匠ではなくモデルの制約への対処だが、背景を暗く・彩度を落として
 *   «奥に引く» ことで、帯ではなく被写界深度として読めるようにしている。
 *
 * @param {{ index: number, frames: number, vertical: boolean }} scene
 * @returns {string[]} filter_complex のチェーン（';' で連結される単位）
 */
export function sceneVideoChain({ index: i, frames, vertical }) {
  const bigW = W * SUPER;
  const bigH = H * SUPER;
  const motion =
    `zoompan=z='${kenBurnsExpr(i, frames)}':` +
    `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':` +
    `d=${frames}:s=${W}x${H}:fps=${FPS}`;
  // xfade は入力の解像度・画素形式・タイムベースが揃っていないと繋げない。
  // 揃えるのを各シーンの末尾でやっておく。
  const normalize = `format=yuv420p,setsar=1,settb=AVTB`;

  if (vertical) {
    return [
      `[${i}:v]${normalize},scale=${bigW}:${bigH}:force_original_aspect_ratio=increase,` +
        `crop=${bigW}:${bigH},setsar=1,${motion},${normalize}[v${i}]`,
    ];
  }

  return [
    `[${i}:v]${normalize},split=2[bg${i}][fg${i}]`,
    // 小さく縮めてから強くぼかすと、大きい画のまま gblur するより桁違いに速い
    `[bg${i}]scale=216:384:force_original_aspect_ratio=increase,crop=216:384,` +
      `gblur=sigma=10,eq=brightness=-0.06:saturation=0.82,` +
      `scale=${bigW}:${bigH},setsar=1[bgv${i}]`,
    `[fg${i}]scale=${bigW}:${bigH}:force_original_aspect_ratio=decrease,setsar=1[fgv${i}]`,
    `[bgv${i}][fgv${i}]overlay=(W-w)/2:(H-h)/2,${motion},${normalize}[v${i}]`,
  ];
}

/**
 * AI 動画クリップ（motion.mjs が作った out/clips/{i}.mp4）の 1 シーン分。
 *
 * 画像のチェーン（sceneVideoChain）と同じ «出口» に揃えるのが仕事:
 *   1080x1920 / 30fps / yuv420p / SAR 1 / AVTB、そして «値はフルレンジ»。
 *
 * ■ 尺
 *   モデルは 1 本 5 秒前後しか作れず、シーンは 6〜8 秒ある。
 *   retimePlan（lib/i2v.mjs）の stretch だけ遅くし、足りない分は最後のコマで止める。
 *   16fps の素材を遅くして 30fps に上げるとカクつくので、
 *   minterpolate（動き補償の補間）で中間フレームを作る。
 *   CPU で 480x832 / 8 秒 ≒ 25 秒（実測）。拡大の «前» に置くのは、
 *   1080x1920 で補間すると 9 倍遅くなるから。
 *
 * ■ 色の範囲
 *   finalVideoFilter は «シーンを出た値はフルレンジ» の前提で一度だけ圧縮する
 *   （画像の経路では zoompan がフルレンジへ戻すため）。H.264 のクリップは
 *   リミテッドなので、拡大と同時に in_range=tv:out_range=pc で広げて前提に合わせる。
 *   実測: 素材 YLOW=41 YHIGH=210 → このチェーン + xfade + finalVideoFilter → 41 / 210（一致）。
 *
 * ■ 縦でないクリップ（正方形の画から作った場合）
 *   画像と同じく、ぼかした自分を背景に敷いて中央に置く。
 *
 * @param {{
 *   index: number,       // シーン番号（出力ラベル [v{index}]）
 *   input: number,       // ffmpeg の入力番号
 *   need: number,        // シーンの尺（秒）
 *   stretch: number,     // retimePlan の結果
 *   hold: number,
 *   vertical: boolean,
 *   interp?: 'mci' | 'blend' | 'none',
 * }} o
 * @returns {string[]}
 */
export function sceneClipChain({ index: i, input, need, stretch, hold, vertical, interp = 'mci' }) {
  const rate =
    interp === 'mci'
      ? `minterpolate=fps=${FPS}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`
      : interp === 'blend'
        ? `framerate=fps=${FPS}`
        : `fps=${FPS}`;
  const time =
    `setpts=PTS-STARTPTS` +
    (stretch !== 1 ? `,setpts=${stretch.toFixed(4)}*PTS` : '') +
    `,${rate}` +
    (hold > 0 ? `,tpad=stop_mode=clone:stop_duration=${hold.toFixed(3)}` : '') +
    // 少しでも短いと xfade の相手がいなくなるので、念のため 1 秒伸ばしてから切る
    `,tpad=stop_mode=clone:stop_duration=1,trim=duration=${need.toFixed(3)},setpts=PTS-STARTPTS`;
  const widen = `flags=lanczos:in_range=tv:out_range=pc`;
  // 拡大で甘くなった輪郭を少しだけ締める（ハローが出ない強さ）
  const sharpen = `unsharp=5:5:0.5:5:5:0`;
  // setrange=unknown が肝。値はフルレンジにしたまま «旗» だけ落とし、
  // zoompan を出た画像のシーンと同じ状態にする。旗が pc のままだと、xfade が
  // 隣の画像シーン（旗なし）と揃えようとして自前で変換を挟み、クリップ側だけ
  // 二重に圧縮される（実測 41/210 → 51/196。旗を落とすと 41/210 のまま）。
  const normalize = `format=yuv420p,setsar=1,settb=AVTB,setrange=unknown`;

  if (vertical) {
    return [
      `[${input}:v]${time},scale=${W}:${H}:force_original_aspect_ratio=increase:${widen},` +
        `crop=${W}:${H},${sharpen},${normalize}[v${i}]`,
    ];
  }
  return [
    `[${input}:v]${time},scale=iw:ih:${widen},split=2[cbg${i}][cfg${i}]`,
    `[cbg${i}]scale=216:384:force_original_aspect_ratio=increase,crop=216:384,` +
      `gblur=sigma=10,eq=brightness=-0.06:saturation=0.82,scale=${W}:${H},setsar=1[cbgv${i}]`,
    `[cfg${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,${sharpen},setsar=1[cfgv${i}]`,
    `[cbgv${i}][cfgv${i}]overlay=(W-w)/2:(H-h)/2,${normalize}[v${i}]`,
  ];
}

/**
 * グラフの最後の一区切り。字幕を焼き、色の«範囲»と«座標»を確定させる。
 *
 * 範囲の変換をここ一箇所でやる理由（out/img/0.jpg で実測した）:
 *
 *  - 画像モデルが返す JPEG は yuvj420p / color_range=pc（フルレンジ）。
 *    format=yuv420p はこれを «解釈し直す» だけでなく値も圧縮する:
 *      素のまま          → YMIN=0  YMAX=255
 *      format=yuv420p    → YMIN=16 YMAX=235
 *
 *  - ところが zoompan は内部の拡大縮小でフルレンジへ戻してしまう。
 *    ズーム量が動いている間ずっとそうなる（固定ズームなら素通し）:
 *      format→zoompan            → YMIN=0  YMAX=247
 *      format→zoompan→ここで変換  → YMIN=16 YMAX=235
 *
 *    だから各シーンの先頭で変換しても意味がない。動きのあとに置く。
 *
 *  - setrange=pc は «入力はフルレンジ» と明示するため。zoompan を出た時点で
 *    範囲の旗が落ちており、in_range=auto だと «既に tv» と誤判断する。
 *    変換後の setrange=tv は、後続が «未指定» と見てまた戻すのを防ぐ。
 *
 *  - 注意: ここは «zoompan がフルレンジへ戻している» 前提で一度だけ圧縮する。
 *    シーンのチェーンから zoompan を外すなら、ここの setrange=pc も外すこと。
 *    外さないと、既にリミテッドの値をもう一段圧縮する（実測 YMIN=30 YMAX=218）。
 *
 *  - 符号化後に YMIN/YMAX だけを測ると 0 と 250 前後が出るが、これは H.264 の
 *    リンギングで、範囲の誤りではない。確かめるなら YLOW / YHIGH を見る:
 *      元の JPEG   YLOW=15 YHIGH=222   （フルレンジ）
 *      可逆の真値  YLOW=61 YHIGH=166   （リミテッド）
 *      final.mp4   YLOW=64 YHIGH=164   （真値と一致）
 *
 *  - setparams は色«空間»の方。無印のままだと再生側が BT.601 と BT.709 を
 *    取り違える。範囲とは別の話なので、まとめてここで宣言する。
 *
 * 仕上げ（finish, 既定で入る）は字幕の «前» に掛ける。字幕の縁にまで
 * 粒子やビネットが乗ると、文字が汚れて見えるため。中身は 3 つ:
 *   - deband: AI 画像の空やボケのグラデーションに出る階段（バンディング）を均す
 *   - vignette: 周辺をわずかに落とし、目線を中央の被写体と字幕へ寄せる
 *   - noise (輝度のみ・時間方向): ごく薄いフィルム粒子。静止画の Ken Burns と
 *     AI 動画クリップの «質感の差» を揃え、配信側の再圧縮でのバンディングも防ぐ
 *
 * @param {string} assName 字幕ファイル名（ffmpeg の cwd からの相対）
 * @param {{ finish?: boolean, grain?: number }} [opts]
 * @returns {string} チェーン本体（前後のラベルは呼び出し側が付ける）
 */
export function finalVideoFilter(assName, { finish = false, grain = 4 } = {}) {
  return (
    (finish ? finishFilter(grain) + ',' : '') +
    `ass=${assName},` +
    `format=yuv420p,setrange=pc,scale=in_range=pc:out_range=tv,setrange=tv,` +
    `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709`
  );
}

/**
 * 仕上げのフィルタ列（finalVideoFilter の説明を参照）。
 * grain は 0 で粒子を入れない。強すぎると 12Mbps の上限でブロックが出るので 0..10 に丸める。
 * @param {number} grain
 */
export function finishFilter(grain = 4) {
  const g = Math.max(0, Math.min(10, Math.round(grain)));
  const parts = [
    'deband=1thr=0.015:2thr=0.015:3thr=0.015:range=16:blur=1',
    'vignette=angle=0.42',
  ];
  if (g > 0) parts.push(`noise=c0s=${g}:c0f=t+u`);
  return parts.join(',');
}

/**
 * xfade で全シーンを 1 本に繋ぐチェーン。
 *
 * offset は «繋いだ結果の中で、重なりが始まる時刻»。
 * k 本目を繋ぐ時点の累積長を A_k とすると offset = A_k - XFADE_DUR。
 * A_k = Σ_{j<k} clipDur_j - (k-1)*XFADE なので
 * offset = Σ_{j<k} clipDur_j - k*XFADE = clipStart_k。
 * つまり timeline がそのまま使える（音声・字幕と同じ 1 つの数列になる）。
 *
 * @param {{ scenes: Array<{ clipStart: number }> }} timeline
 * @returns {{ chains: string[], label: string }}
 */
export function concatXfade(timeline) {
  const n = timeline.scenes.length;
  if (n === 1) return { chains: [], label: '[v0]' };

  const chains = [];
  let prev = '[v0]';
  for (let k = 1; k < n; k++) {
    const out = k === n - 1 ? '[vcat]' : `[x${k}]`;
    chains.push(
      `${prev}[v${k}]xfade=transition=fade:duration=${XFADE_DUR}:` +
        `offset=${timeline.scenes[k].clipStart.toFixed(3)}${out}`,
    );
    prev = out;
  }
  return { chains, label: '[vcat]' };
}

// ═══════════════════════════════════════════════════════════════
// ASS 字幕
// ═══════════════════════════════════════════════════════════════
/** ASS の h:mm:ss.cc */
export function assTime(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return (
    `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` +
    `.${String(cs).padStart(2, '0')}`
  );
}

/**
 * ASS では \ が制御シーケンス、{} が override ブロックの開始になる。
 * ここを外すと、ナレーションに { が入った瞬間に以降の字幕が丸ごと消える。
 */
export function escapeAssText(text) {
  return text
    .replace(/\\/g, '＼')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 字幕ファイルを組む。
 *
 * シーンごとに 1 枚ではなく、«読める単位» のカードに割って並べる。
 * 折り返しは BudouX の文節境界（lib/text.mjs）。文字数だけで折ると
 * 「集合的記 / 憶とは」のように語の途中で切れ、読み直しが起きる。
 *
 * 語ごとの実測時刻（words, edge-tts の WordBoundary）があるシーンは、カードの切り替えを
 * 実際の発話に合わせ、karaoke が真なら語ごとに金色へ塗っていく（\kf）。
 * ゆっくり読む人も速く読む人も «今どこを喋っているか» を見失わない。
 * 実測が無い・本文と照合できないシーンは従来のモーラ推定の配分のまま。
 *
 * @param {{ scenes: Array<{ narration: string }> }} plan
 * @param {{ scenes: Array<{ audioStart: number, audioEnd: number }> }} timeline
 * @param {{ words?: Array<Array<{ text: string, start: number, end: number }> | null>, karaoke?: boolean }} [opts]
 */
export function buildASS(plan, timeline, { words = [], karaoke = true } = {}) {
  const warnings = [];
  const events = [];
  let aligned = 0;

  timeline.scenes.forEach((s, i) => {
    const narration = escapeAssText(plan.scenes[i].narration);
    const cards = splitCaptionCards(narration, MAX_LINE_WIDTH, MAX_CAPTION_LINES);
    if (cards.length === 0) return;

    const total = s.audioEnd - s.audioStart;
    const spoken = alignCardsToWords(cards, words[i] || [], s.audioStart, total);
    if (spoken) aligned++;
    const timed = spoken || distributeCards(cards, s.audioStart, total);
    for (const card of timed) {
      if (card.end - card.start < MIN_CARD_SECONDS) {
        warnings.push(
          `scene ${i}: 字幕「${card.lines.join('')}」が ` +
            `${(card.end - card.start).toFixed(2)}s しか出ない（下限 ${MIN_CARD_SECONDS}s）— ` +
            'ナレーションが詰まりすぎ',
        );
      }
      for (const line of card.lines) {
        if (textWidth(line) > MAX_LINE_WIDTH) {
          warnings.push(`scene ${i}: 「${line}」が 1 行の幅を超える`);
        }
      }
      /** @type {Array<{ text: string, start: number, end: number }> | null} */
      const segs = 'segments' in card ? /** @type {any} */ (card).segments : null;
      if (karaoke && segs && segs.length > 0) {
        // 出だしだけ 92% → 100% に «ふっと» 立ち上げる（120ms）。読み始めの合図
        events.push(
          `Dialogue: 0,${assTime(card.start)},${assTime(card.end)},` +
            `Karaoke,,0,0,0,,{\\fad(60,0)\\fscx92\\fscy92\\t(0,120,\\fscx100\\fscy100)}` +
            karaokeText({ start: card.start, segments: segs }),
        );
      } else {
        events.push(
          `Dialogue: 0,${assTime(card.start)},${assTime(card.end)},` +
            `Default,,0,0,0,,${card.lines.join('\\N')}`,
        );
      }
    }
  });

  const text = `; VAIZ Generated ASS
[Script Info]
Title: VAIZ Subtitles
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${FONT},${FONT_SIZE},&H00FFFFFF,&H000000FF,&H00141414,&H64000000,-1,0,0,0,100,100,1,0,1,5,1,2,${SUB_MARGIN_X},${SUB_MARGIN_X},${SUB_MARGIN_V},1
Style: Karaoke,${FONT},${FONT_SIZE},${KARAOKE_SUNG},&H00FFFFFF,&H00141414,&H64000000,-1,0,0,0,100,100,1,0,1,5,1,2,${SUB_MARGIN_X},${SUB_MARGIN_X},${SUB_MARGIN_V},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;

  return { text, warnings, aligned };
}

/** カラオケで «喋り終えた» 語の色（ASS は &HAABBGGRR）。暖かい金色 RGB(255,216,64) */
export const KARAOKE_SUNG = '&H0040D8FF';
