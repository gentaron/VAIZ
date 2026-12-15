/**
 * VAIZ — 画を動かす（image-to-video）の判断部分（純粋関数）
 *
 * ■ なぜ要るか
 *
 * これまでの 1 本は «静止画 7 枚 + Ken Burns» だった。2026 年の短尺動画で
 * 最高水準と呼ばれるものは、画そのものが動く（人が瞬き、湯気が立ち、
 * 波が寄せる）。ズームとパンだけでは、どれだけ整えても «スライドショー» に見える。
 *
 * ■ 無料でどう動かすか
 *
 * 有料 API（Veo / Runway / Kling …）は使わない。使うのは 3 つで、上から順に試す。
 *
 *   1. local  — 自前の GPU で動く推論サーバ（scripts/video/i2v_server.py）。
 *               box に GPU があれば無制限・最高画質（Wan2.2 TI2V-5B, 704x1280 / 24fps）。
 *               VAIZ_I2V_URL が無ければ飛ばす。
 *   2. wan22  — Hugging Face の ZeroGPU Space（Wan 2.2 14B I2V + Lightning LoRA）。
 *               HF の無料アカウントの GPU 枠で動く。1 本 5 秒で枠を ~50 秒使う。
 *   3. ltx25  — Hugging Face の ZeroGPU Space（Lightricks 公式 LTX-2.5 distilled）。
 *               832x1472 と画は一番細かいが、枠の消費が wan22 の約 3 倍なので後ろに置く。
 *
 * 全部ダメなシーンは、これまでどおり Ken Burns で静止画を動かす（render.mjs）。
 * つまりこの段は «品質を上げる» ためのもので、«失敗させる» 理由にはならない。
 *
 * ■ 無料枠をどこに使うか
 *
 * ZeroGPU の無料枠は 1 日数分しかない。7 シーン全部は動かせない日がある。
 * そこで «離脱を決める場所» から先に使う: 冒頭（フック）、最後（着地）、
 * それから中盤を頭から。枠が尽きたら残りは Ken Burns に落ちる。
 */

/** ZeroGPU 系プロバイダの既定 Space。API が変わったら環境変数で差し替える。 */
export const DEFAULT_SPACES = {
  wan22: 'zerogpu-aoti/wan2-2-fp8da-aoti-faster',
  ltx25: 'Lightricks/LTX-2.5',
};

/** これより遅く再生すると «スローモーション» に見える。 */
export const MAX_STRETCH = 1.6;

/**
 * 画面に字幕と UI が乗るので、動画モデルにも文字を描かせない。
 * Wan の既定ネガティブ（中国語）は «静止»「字幕」も含めて良く効くので、そのまま足す。
 */
export const NEGATIVE_PROMPT =
  '色调艳丽, 过曝, 静态, 细节模糊不清, 字幕, 风格, 作品, 画作, 画面, 静止, 整体发灰, 最差质量, 低质量, ' +
  'JPEG压缩残留, 丑陋的, 残缺的, 多余的手指, 画得不好的手部, 画得不好的脸部, 畸形的, 毁容的, ' +
  '形态畸形的肢体, 手指融合, 静止不动的画面, 杂乱的背景, 三条腿, 背景人很多, 倒着走, ' +
  'text, letters, watermark, logo, subtitles, morphing, flicker';

/**
 * カメラの動き。Ken Burns と同じく «寄り・引き» を交互にし、
 * 7 本続けても同じ動きの繰り返しに見えないようにする。
 */
const CAMERA_MOVES = [
  'slow cinematic dolly-in',
  'gentle pull-back',
  'slow lateral tracking shot',
  'subtle handheld drift',
];

/**
 * シーンの «動き» の指示文。
 *
 * プランナーが motion_prompt を書いていればそれを主に使う（何が動くかは
 * 内容を読んだ側が一番分かっている）。無ければ image_prompt から作る。
 * どちらの場合も末尾に «カメラ・安定性» の注文を足す: 動画モデルは
 * 放っておくと被写体を変形させるか、逆にほとんど動かさない。
 *
 * @param {{ image_prompt: string, motion_prompt?: string }} scene
 * @param {number} index
 */
export function motionPrompt(scene, index) {
  const camera = CAMERA_MOVES[index % CAMERA_MOVES.length];
  const what = (scene.motion_prompt || '').trim() || `${scene.image_prompt.trim().replace(/\.$/, '')}, natural lifelike motion`;
  return (
    `${what.replace(/\.$/, '')}. Camera: ${camera}. ` +
    'Smooth, physically plausible movement, stable subject identity, consistent lighting, ' +
    'no text, cinematic, high detail.'
  );
}

/**
 * 無料枠を使う順番。フック → 着地 → 中盤を頭から。
 *
 * @param {number} n シーン数
 * @param {number} [max] 動かす最大本数
 * @returns {number[]}
 */
export function scenePriority(n, max = n) {
  if (n <= 0) return [];
  const order = [0];
  if (n > 1) order.push(n - 1);
  for (let i = 1; i < n - 1; i++) order.push(i);
  return order.slice(0, Math.max(0, max));
}

/**
 * 生成した長さ clipSeconds を、そのシーンの尺 needSeconds に合わせる方法。
 *
 *  - 長ければ切る（stretch 1, hold 0）
 *  - 短ければまず少しだけ遅くする（最大 MAX_STRETCH 倍）。
 *    16〜24fps の素材を遅くするので、フレーム補間（minterpolate）と組にする。
 *  - それでも足りない分は最後のフレームで止める（hold）。
 *    止めすぎると死んだ画になるので、motion.mjs は生成時点で
 *    «need / MAX_STRETCH» 以上の長さを頼む。
 *
 * @param {number} clipSeconds
 * @param {number} needSeconds
 */
export function retimePlan(clipSeconds, needSeconds) {
  if (!(clipSeconds > 0) || !(needSeconds > 0)) {
    throw new Error(`retimePlan: bad durations (${clipSeconds}, ${needSeconds})`);
  }
  if (clipSeconds >= needSeconds) return { stretch: 1, hold: 0 };
  const stretch = Math.min(needSeconds / clipSeconds, MAX_STRETCH);
  const hold = Math.max(0, needSeconds - clipSeconds * stretch);
  return { stretch: Number(stretch.toFixed(4)), hold: Number(hold.toFixed(3)) };
}

/**
 * 頼む長さ。モデルの上限を超えず、遅くすれば尺に届く長さ。
 *
 * @param {number} needSeconds そのシーンの尺（clipDur）
 * @param {{ minSeconds: number, maxSeconds: number }} limits
 */
export function requestSeconds(needSeconds, { minSeconds, maxSeconds }) {
  const want = Math.min(needSeconds, maxSeconds);
  return Math.max(minSeconds, Number(want.toFixed(1)));
}

// ═══════════════════════════════════════════════════════════════
// Gradio Space の呼び出し方
// ═══════════════════════════════════════════════════════════════
/**
 * "Owner/Space.Name" → "owner-space-name"（*.hf.space のサブドメイン）
 * @param {string} spaceId
 */
export function spaceSubdomain(spaceId) {
  return spaceId
    .trim()
    .toLowerCase()
    .replace(/[/._]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * @typedef {{
 *   imageFile: object,      // gradio.FileData（アップロード済み）
 *   prompt: string,
 *   negative: string,
 *   seconds: number,
 *   seed: number,
 * }} CallInput
 *
 * @typedef {{
 *   id: 'wan22' | 'ltx25',
 *   space: string,
 *   apiName: string,
 *   arity: number,
 *   minSeconds: number,
 *   maxSeconds: number,
 *   fps: number,
 *   buildArgs: (input: CallInput) => unknown[],
 * }} SpaceProvider
 */

/**
 * ZeroGPU Space の定義。引数の順番は各 Space の app.py が «契約»。
 *
 * 2026-12 時点の app.py を読んで書いている。Space 側が引数を足したり
 * 並べ替えたりしたら、motion.mjs は /gradio_api/info で数の不一致を見つけて
 * そのプロバイダを «呼ばずに» 飛ばす（無料枠を 1 秒も使わない）。
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<'wan22' | 'ltx25', SpaceProvider>}
 */
export function spaceProviders(env = {}) {
  return {
    // zerogpu-aoti/wan2-2-fp8da-aoti-faster: generate_video(
    //   input_image, prompt, steps, negative_prompt, duration_seconds,
    //   guidance_scale, guidance_scale_2, seed, randomize_seed)
    // 縦の画は 480x832 にクロップされる。16fps、8〜80 フレーム（0.5〜5.0 秒）。
    wan22: {
      id: 'wan22',
      space: env.VAIZ_I2V_WAN_SPACE || DEFAULT_SPACES.wan22,
      apiName: '/generate_video',
      arity: 9,
      minSeconds: 0.5,
      maxSeconds: 5,
      fps: 16,
      // steps 6 は Space の UI 既定値。4 より細部が締まり、枠の差は 1.5 倍程度。
      buildArgs: ({ imageFile, prompt, negative, seconds, seed }) => [
        imageFile,
        prompt,
        6,
        negative,
        seconds,
        1,
        1,
        seed,
        false,
      ],
    },
    // Lightricks/LTX-2.5: run(prompt, image_path, height, width, duration_s,
    //   seed, decoder, auto_len, randomize_seed, do_enhance)
    // 縦は 832x1472（/64 の格子）、24fps、1〜5 秒。音声付きで返るが使わない。
    ltx25: {
      id: 'ltx25',
      space: env.VAIZ_I2V_LTX_SPACE || DEFAULT_SPACES.ltx25,
      apiName: '/run',
      arity: 10,
      minSeconds: 1,
      maxSeconds: 5,
      fps: 24,
      buildArgs: ({ imageFile, prompt, seconds, seed }) => [
        prompt,
        imageFile,
        1472,
        832,
        // スライダは 0.5 刻み
        Math.max(1, Math.min(5, Math.round(seconds * 2) / 2)),
        seed,
        'conv',
        false,
        false,
        // 公式のプロンプト拡張（別 Space の Gemma）。落ちても素のプロンプトで続く。
        true,
      ],
    },
  };
}

/**
 * プロバイダの並び。既定は local → wan22 → ltx25。
 * VAIZ_I2V_PROVIDERS=off で動画化そのものを止める（全シーン Ken Burns）。
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function providerOrder(env = {}) {
  const raw = (env.VAIZ_I2V_PROVIDERS ?? 'local,wan22,ltx25').trim().toLowerCase();
  if (raw === '' || raw === 'off' || raw === 'none' || raw === '0') return [];
  const known = new Set(['local', 'wan22', 'ltx25']);
  const out = [];
  for (const p of raw.split(',').map((s) => s.trim())) {
    if (!known.has(p)) continue;
    if (p === 'local' && !env.VAIZ_I2V_URL) continue; // GPU サーバが無ければ飛ばす
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * /gradio_api/info の応答から、呼ぶ前に «契約が生きているか» を確かめる。
 *
 * @param {any} info
 * @param {{ apiName: string, arity: number }} provider
 * @returns {{ ok: boolean, reason?: string }}
 */
export function checkEndpoint(info, { apiName, arity }) {
  const ep = info?.named_endpoints?.[apiName];
  if (!ep) {
    const names = Object.keys(info?.named_endpoints || {}).join(', ') || '(none)';
    return { ok: false, reason: `endpoint ${apiName} not found (has: ${names})` };
  }
  const n = Array.isArray(ep.parameters) ? ep.parameters.length : -1;
  if (n !== arity) {
    return { ok: false, reason: `endpoint ${apiName} takes ${n} parameters, expected ${arity}` };
  }
  return { ok: true };
}

/**
 * Gradio の SSE（/gradio_api/call/... の 2 本目）を読む。
 *
 *   event: generating / heartbeat → 読み飛ばす
 *   event: complete  data: [...]  → 出力
 *   event: error     data: ...    → 失敗（data は null のこともある）
 *
 * @param {string} body
 * @returns {{ ok: boolean, data?: unknown[], error?: string }}
 */
export function parseSse(body) {
  const blocks = body.replace(/\r\n/g, '\n').split(/\n\n+/);
  let lastError = null;
  for (const block of blocks) {
    let event = '';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const raw = dataLines.join('\n');
    if (event === 'complete') {
      try {
        const data = JSON.parse(raw);
        if (Array.isArray(data)) return { ok: true, data };
        return { ok: false, error: `complete event without array data: ${raw.slice(0, 200)}` };
      } catch {
        return { ok: false, error: `complete event with unparsable data: ${raw.slice(0, 200)}` };
      }
    }
    if (event === 'error') {
      let msg = raw;
      try {
        const parsed = JSON.parse(raw);
        msg = typeof parsed === 'string' ? parsed : parsed?.message || parsed?.error || raw;
      } catch {
        /* 素の文字列 */
      }
      lastError = msg && msg !== 'null' ? String(msg) : 'Space returned an error event without details';
    }
  }
  return { ok: false, error: lastError || 'stream ended without a complete event' };
}

/**
 * 出力の先頭から動画ファイルを取り出す。
 * gr.Video の出力は Gradio 4 以降 {video: FileData, subtitles} だが、
 * FileData をそのまま返す版や、文字列パスを返す版もある。
 *
 * @param {unknown[]} data
 * @returns {{ url?: string, path?: string } | null}
 */
export function videoFileFrom(data) {
  const first = /** @type {any} */ (data?.[0]);
  if (!first) return null;
  if (typeof first === 'string') return { path: first };
  const file = first.video ?? first;
  if (file && (typeof file.url === 'string' || typeof file.path === 'string')) {
    return { url: file.url || undefined, path: file.path || undefined };
  }
  return null;
}

/**
 * 失敗の種類。どれかで «次の一手» が変わる。
 *
 *  - quota     ZeroGPU の枠切れ。アカウント単位なので、HF の Space はもう全部ダメ。
 *  - transient 起動中・混雑・一時的な 5xx。1 回だけ待って投げ直す価値がある。
 *  - broken    契約違反・404・認証など。そのプロバイダは今日はもう呼ばない。
 *  - scene     そのシーンだけの失敗（入力の拒否など）。次のシーンは試す。
 *
 * @param {string} message
 * @param {number} [status] HTTP ステータス（分かれば）
 * @returns {'quota' | 'transient' | 'broken' | 'scene'}
 */
export function classifyFailure(message, status) {
  const m = String(message || '');
  if (/quota|exceeded your|gpu (time|duration)|daily limit|zerogpu.*(limit|left)/i.test(m)) {
    return 'quota';
  }
  if (status === 401 || status === 403 || status === 404) return 'broken';
  if (/not found|endpoint .* (not found|takes)|invalid api|unauthori[sz]ed|forbidden/i.test(m)) {
    return 'broken';
  }
  if (
    status === 429 ||
    (status !== undefined && status >= 500) ||
    /sleeping|building|starting|queue is full|too many|timed? ?out|timeout|ECONNRESET|fetch failed|503|502|504/i.test(m)
  ) {
    return 'transient';
  }
  return 'scene';
}
