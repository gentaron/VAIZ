/**
 * VAIZ — 音声チェーン（純粋関数）
 *
 * ■ なぜ «ただ繋ぐ» だけでは足りないのか
 *
 * 旧実装は edge-tts が吐いた WAV を adelay でずらして amix するだけだった。
 * 音としては鳴る。ただし:
 *
 * 1. 音量がプラットフォームの基準から外れる。
 *    TikTok / Reels / Shorts はいずれも -14 LUFS 前後に正規化して再生する。
 *    素のまま出すと、基準より小さければ «音が遠い» 動画になり、
 *    大きければプラットフォーム側で潰される。狙った音で届かない。
 * 2. 文ごとに音量が揺れる。合成音声でも文頭と文末で 3-4 dB 動く。
 *    スマホのスピーカーは小さいので、この揺れがそのまま «聞き取りにくさ» になる。
 * 3. 低域のゴミが残る。80Hz 以下は日本語の明瞭度に寄与しないが、
 *    AAC のビットを食い、スマホのスピーカーでは歪みとしてだけ聞こえる。
 *
 * そこで放送で使う順序どおりに組む:
 *   ハイパス → 軽い圧縮 → ラウドネス正規化 (EBU R128) → リミッタ
 *
 * ■ ラウドネス正規化を 2 パスでやる理由
 *
 * loudnorm は 1 パス（動的）でも動くが、素材全体を見ていないので
 * 前半と後半で効き方が変わる。先に解析だけ走らせて測定値を渡すと
 * 線形（単純なゲイン）で効くようになり、原音の抑揚が保たれる。
 * ナレーションは音声だけ先に書き出しているので、解析パスは数秒で終わる。
 */

/** 配信プラットフォームの再生基準（LUFS）。3 社とも概ねこの付近。 */
/** ナレーションの各クリップの頭尾フェード（秒） */
export const CLIP_FADE = 0.03;

export const TARGET_LUFS = -14;
/** True Peak の上限（dBTP）。AAC 変換後のオーバーシュートに余裕を残す。 */
export const TARGET_TP = -1.5;
/** ラウドネスレンジ。ナレーションなので広げない。 */
export const TARGET_LRA = 11;

/**
 * ナレーション WAV を 1 本に並べるチェーン。
 *
 * 入力 index は «0 番目の音声が何番目の入力か» を offset で受ける
 * （最終パスでは画像入力が先に並ぶため）。
 *
 * @param {Array<{ audioStart: number, audioEnd?: number }>} scenes
 * @param {number} inputOffset
 * @returns {{ chains: string[], label: string }}
 */
export function narrationMix(scenes, inputOffset = 0) {
  const chains = [];
  const labels = [];

  scenes.forEach((s, i) => {
    const delayMs = Math.round(s.audioStart * 1000);
    // 30ms の頭尾フェード。クリップの端で波形がゼロを跨がずに切れていると、
    // 繋ぎ目で «プツッ» と鳴る（video-use がカットごとに入れているのと同じ処置）。
    const dur = Math.max(0, (s.audioEnd ?? s.audioStart) - s.audioStart);
    const fades =
      dur > 0.1
        ? `afade=t=in:st=0:d=${CLIP_FADE},afade=t=out:st=${(dur - CLIP_FADE).toFixed(3)}:d=${CLIP_FADE},`
        : '';
    chains.push(
      `[${i + inputOffset}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=mono,` +
        `${fades}adelay=${delayMs}:all=1[a${i}]`,
    );
    labels.push(`[a${i}]`);
  });

  // シーンは重ならないので normalize=0 で原音量のまま足す。
  // normalize=1 だと入力数で割られ、シーンが増えるほど音が小さくなる。
  chains.push(
    `${labels.join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0,` +
      `aresample=48000[mix]`,
  );

  return { chains, label: '[mix]' };
}

/**
 * 話し声の下ごしらえ。ラウドネス正規化の «前» に置く。
 *
 * - highpass 85Hz: 日本語の基本周波数は男声でも 100Hz 台。85 以下は要らない。
 * - acompressor: 比 2.5:1 の軽い圧縮。潰すためではなく、文頭と文末の
 *   3-4 dB の揺れを均して «どの文も同じ近さで» 聞こえるようにする。
 *   attack 8ms は子音の立ち上がりを殺さない程度、release 180ms は
 *   文節の切れ目でポンピングしない程度。
 *
 * @param {string} inLabel
 * @param {string} outLabel
 */
export function speechChain(inLabel, outLabel) {
  return (
    `${inLabel}highpass=f=85,` +
    `acompressor=threshold=-18dB:ratio=2.5:attack=8:release=180:makeup=2${outLabel}`
  );
}

/**
 * loudnorm の解析パス用フィルタ。結果は stderr に JSON で出る。
 * @param {string} inLabel
 */
export function loudnessAnalysisFilter(inLabel = '') {
  return (
    `${inLabel}loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:` +
    `print_format=json`
  );
}

/**
 * ffmpeg の stderr から loudnorm の測定 JSON を取り出す。
 *
 * loudnorm は進捗ログに混ざって JSON を吐くので、最後の {...} を取る。
 * 測定に失敗した場合（無音など）は null を返し、呼び出し側が
 * 1 パス動的モードに落ちられるようにする。
 *
 * @param {string} stderr
 * @returns {{ input_i: string, input_tp: string, input_lra: string, input_thresh: string, target_offset: string } | null}
 */
export function parseLoudnorm(stderr) {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;

  try {
    const m = JSON.parse(stderr.slice(start, end + 1));
    const required = ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'];
    if (!required.every((k) => typeof m[k] === 'string')) return null;
    // 完全な無音だと -inf が返る。その値を測定値として渡すと ffmpeg が落ちる。
    if (required.some((k) => !Number.isFinite(Number(m[k])))) return null;
    return m;
  } catch {
    return null;
  }
}

/**
 * 本番パスのラウドネス正規化フィルタ。
 * 測定値があれば線形（抑揚を保つ）、無ければ動的に落とす。
 *
 * @param {ReturnType<typeof parseLoudnorm>} measured
 */
export function loudnormFilter(measured) {
  const base = `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}`;
  if (!measured) return base;
  return (
    `${base}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:` +
    `measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:` +
    `offset=${measured.target_offset}:linear=true`
  );
}

/**
 * 最終パスの音声グラフ。
 *
 * BGM が無ければ「正規化 → リミッタ → ステレオ」。
 * BGM があれば、ナレーションを鍵にしたサイドチェインで BGM を沈める。
 * ナレーションが鳴っている間は BGM が下がり、間では戻る。
 * これをやらないと «音楽の上で喋っている» ではなく «音楽と喋りが喧嘩している» になる。
 *
 * 効果音（sfxInput）は «沈めない» 別の床として足す。繋ぎ目の «シュッ» は
 * ナレーションが続いていても聞こえてほしいので、サイドチェインを通さない。
 *
 * @param {{ voiceInput: number, bgmInput?: number | null, sfxInput?: number | null, measured: ReturnType<typeof parseLoudnorm>, bgmGainDb?: number, sfxGainDb?: number }} opts
 * @returns {{ chains: string[], label: string }}
 */
export function finalAudioGraph({
  voiceInput,
  bgmInput = null,
  sfxInput = null,
  measured,
  bgmGainDb = -22,
  sfxGainDb = -16,
}) {
  const chains = [];
  const norm = loudnormFilter(measured);
  const tail =
    `alimiter=limit=0.94:level=disabled,aresample=48000,` +
    `aformat=sample_fmts=fltp:channel_layouts=stereo[aout]`;

  if (bgmInput === null && sfxInput === null) {
    chains.push(
      `[${voiceInput}:a]${norm},alimiter=limit=0.94:level=disabled,` +
        `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[aout]`,
    );
    return { chains, label: '[aout]' };
  }

  const beds = ['[vmain]'];
  if (bgmInput !== null) {
    // ナレーションは 2 系統に分ける。片方は本線、片方はサイドチェインの鍵。
    chains.push(`[${voiceInput}:a]${norm},asplit=2[vmain][vkey]`);
    chains.push(
      `[${bgmInput}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
        // 動画より音楽が短ければ繰り返し、長ければ後で切る
        `aloop=loop=-1:size=2147483647,volume=${bgmGainDb}dB[bgmraw]`,
    );
    chains.push(
      `[bgmraw][vkey]sidechaincompress=threshold=0.03:ratio=8:attack=25:release=350:` +
        `makeup=1[bgmduck]`,
    );
    beds.push('[bgmduck]');
  } else {
    chains.push(`[${voiceInput}:a]${norm},aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[vmain]`);
  }
  if (sfxInput !== null) {
    chains.push(
      `[${sfxInput}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
        `volume=${sfxGainDb}dB[sfx]`,
    );
    beds.push('[sfx]');
  }
  chains.push(
    `${beds.join('')}amix=inputs=${beds.length}:normalize=0:duration=first:dropout_transition=0,` +
      tail,
  );

  return { chains, label: '[aout]' };
}
