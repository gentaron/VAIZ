/**
 * VAIZ — Video Renderer
 *
 * 1 本の ffmpeg filter_complex で全部を組み、エンコードは 1 回だけ行う。
 *
 *   画像 N 枚 ─ zoompan (Ken Burns) ─┐
 *   (あれば) AI クリップ ─ 補間+拡大 ─┤  ← シーンごとにどちらか一方
 *                                    ├─ xfade 連鎖 ─ ASS 焼き込み ─┐
 *   画像の向き (manifest) ───────────┘                             ├─ H.264
 *   ナレーション voice.wav ─ loudnorm (2 パス) ─ リミッタ ─────────┘
 *   (任意) BGM: assets/bgm/* か、VAIZ_SCORE=on なら合成した劇伴 ─ サイドチェインで沈める ─┘
 *   (任意) 効果音 VAIZ_SFX=on（冒頭の一撃・繋ぎ目のシュッ）─ 沈めずに薄く足す ─────────┘
 *
 * 使い方: bun run scripts/video/render.mjs
 * 入力:
 *   out/plan.json
 *   out/img/{0..N}.{jpg|png|webp}, out/img/manifest.json (任意)
 *   out/audio/{0..N}.wav, out/timing.json
 *   out/clips/manifest.json + out/clips/{i}.mp4 (任意。motion.mjs が作った AI 動画)
 *   assets/bgm/* (任意。置いてあれば BGM として敷く)
 * 出力: out/final.mp4, out/voice.wav, out/subtitles.ass, out/score.wav, out/sfx.wav
 *
 * 環境変数:
 *   VAIZ_BGM=off          BGM を使わない（素材も合成も）
 *   VAIZ_SCORE=on         assets/bgm が無いとき、劇伴を合成して敷く（既定は敷かない）
 *   VAIZ_SFX=on           効果音（冒頭の一撃・繋ぎ目のシュッ）を入れる（既定は入れない）
 *   VAIZ_KARAOKE=off      語ごとに塗る字幕をやめる（実測の時刻合わせは残る）
 *   VAIZ_FINISH=off       仕上げ（deband・ビネット・粒子）を掛けない
 *   VAIZ_GRAIN            粒子の強さ 0..10（既定 4）
 *   VAIZ_X264_PRESET      既定 slow（遅いほど同じビットレートで画が良い）
 *   VAIZ_CRF              既定 20
 *   VAIZ_MOTION_INTERP    mci（既定・動き補償補間）/ blend / none
 */

import fs from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  finalAudioGraph,
  loudnessAnalysisFilter,
  narrationMix,
  parseLoudnorm,
  speechChain,
} from './lib/audio.mjs';
import {
  buildASS,
  buildTimeline,
  concatXfade,
  FONT,
  FPS,
  H,
  sceneVideoChain,
  finalVideoFilter,
  W,
  sceneClipChain,
  XFADE_DUR,
} from './lib/ffgraph.mjs';
import { retimePlan } from './lib/i2v.mjs';
import { cutTimes, encodeWav, scoreProfile, synthesizeScore, synthesizeSfx } from './lib/score.mjs';
import { pickStyle } from './lib/style.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT_DIR, 'out');
const IMG_DIR = path.join(OUT_DIR, 'img');
const AUDIO_DIR = path.join(OUT_DIR, 'audio');
const BGM_DIR = path.join(ROOT_DIR, 'assets', 'bgm');

const CLIP_DIR = path.join(OUT_DIR, 'clips');

const CRF = process.env.VAIZ_CRF || '20';
const PRESET = process.env.VAIZ_X264_PRESET || 'slow';
const FINISH = process.env.VAIZ_FINISH !== 'off';
const GRAIN = Number.isFinite(Number(process.env.VAIZ_GRAIN)) && process.env.VAIZ_GRAIN !== ''
  ? Number(process.env.VAIZ_GRAIN)
  : 4;
const INTERP = /** @type {'mci' | 'blend' | 'none'} */ (
  ['mci', 'blend', 'none'].includes(process.env.VAIZ_MOTION_INTERP || '') ? process.env.VAIZ_MOTION_INTERP : 'mci'
);

// ═══════════════════════════════════════════════════════════════
// ffmpeg ヘルパー — execFileSync でシェルを経由しない
// (フィルタ文字列に ' や : や , が入るので、シェル経由だと必ず壊れる)
// ═══════════════════════════════════════════════════════════════
function ff(args, label = '') {
  if (label) console.log(`  [ffmpeg] ${label}`);
  try {
    return execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
      encoding: 'utf-8',
      timeout: 900_000,
      cwd: OUT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`ffmpeg failed (${label}):\n${detail.substring(0, 1500)}`);
  }
}

/**
 * stderr を読みたい呼び出し（loudnorm の解析パス）用。
 *
 * loudnorm は測定結果を stdout ではなく stderr に書き、しかも解析は
 * 終了コード 0 で «成功» する。execFileSync は成功時に stdout しか返さないので、
 * 成否にかかわらず stderr を取れる spawnSync を使う。
 */
function ffCapture(args, label = '') {
  if (label) console.log(`  [ffmpeg] ${label}`);
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', ...args], {
    encoding: 'utf-8',
    timeout: 300_000,
    cwd: OUT_DIR,
  });
  return (r.stderr || '').toString();
}

function ffprobeJson(file) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file],
    { encoding: 'utf-8', timeout: 60_000 },
  );
  return JSON.parse(out);
}

// ═══════════════════════════════════════════════════════════════
// 入力の解決
// ═══════════════════════════════════════════════════════════════
function findImage(i) {
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const p = path.join(IMG_DIR, `${i}.${ext}`);
    if (existsSync(p) && statSync(p).size > 0) return p;
  }
  throw new Error(`No image found for scene ${i} (looked for out/img/${i}.{jpg,png,webp})`);
}

/**
 * 画が縦（1080x1920 相当）で来ているかを決める。
 *
 * images.mjs が manifest.json を残すのでまずそれを読む。
 * 無い場合（手で画を置いた等）は ffprobe で実測する。
 * «推測しない» ことが大事で、ここを間違えると
 * 縦の画にさらにぼかし帯を足すか、正方形を全面に引き伸ばすことになる。
 */
async function resolveVertical(count) {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(IMG_DIR, 'manifest.json'), 'utf-8'));
    if (typeof manifest.vertical === 'boolean') {
      console.log(`Image manifest: ${manifest.model} (${manifest.width}x${manifest.height})`);
      return manifest.vertical;
    }
  } catch {
    /* manifest 無し。実測に落ちる */
  }

  const info = ffprobeJson(findImage(0));
  const v = info.streams.find((s) => s.codec_type === 'video');
  const ratio = v.width / v.height;
  const target = W / H;
  // 9:16 から 5% 以内なら «縦» とみなす
  const vertical = Math.abs(ratio - target) / target < 0.05;
  console.log(`Image probe: ${v.width}x${v.height} → ${vertical ? 'vertical' : 'needs framing'}`);
  return vertical;
}

/**
 * motion.mjs が作ったクリップ。シーン番号 → {file, width, height, duration}。
 * manifest が無い・壊れている・ファイルが無いシーンは、黙って静止画に戻す
 * （この段は «品質を上げる» ためのもので、«失敗させる» 理由にはしない）。
 *
 * @returns {Promise<Map<number, { file: string, width: number, height: number, duration: number, provider: string }>>}
 */
async function loadClips() {
  const clips = new Map();
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(CLIP_DIR, 'manifest.json'), 'utf-8'));
  } catch {
    return clips;
  }
  for (const s of manifest.scenes || []) {
    if (!s?.file) continue;
    const file = path.join(OUT_DIR, s.file);
    if (!file.startsWith(CLIP_DIR + path.sep) || !existsSync(file) || statSync(file).size === 0) continue;
    if (!(s.duration > 0 && s.width > 0 && s.height > 0)) continue;
    clips.set(s.index, { file, width: s.width, height: s.height, duration: s.duration, provider: s.provider });
  }
  return clips;
}

/**
 * tts.mjs が書いた «語ごとの実際の発話時刻» を読む。
 * 無い・壊れている・中身が無いシーンは null（字幕はモーラ推定に戻る）。
 * ファイル名は timing.json から来るので、AUDIO_DIR の外を指していたら読まない。
 *
 * @param {Array<{ words?: string }>} timing
 * @returns {Promise<Array<Array<{ text: string, start: number, end: number }> | null>>}
 */
async function loadWords(timing) {
  return Promise.all(
    timing.map(async (t) => {
      if (typeof t.words !== 'string' || !t.words) return null;
      const p = path.resolve(AUDIO_DIR, t.words);
      if (!p.startsWith(AUDIO_DIR + path.sep)) return null;
      try {
        const list = JSON.parse(await fs.readFile(p, 'utf-8'));
        return Array.isArray(list) && list.length > 0 ? list : null;
      } catch {
        return null;
      }
    }),
  );
}

/** assets/bgm に置かれた音楽ファイル（最初の 1 つ）を探す */
function findBgm() {
  if (process.env.VAIZ_BGM === 'off') return null;
  if (!existsSync(BGM_DIR)) return null;
  const files = readdirSync(BGM_DIR)
    .filter((f) => /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(f))
    .sort();
  return files.length > 0 ? path.join(BGM_DIR, files[0]) : null;
}

/**
 * 音の床（BGM と効果音）を用意する。
 *
 * BGM は assets/bgm の素材を最優先。無く、VAIZ_SCORE=on なら画のスタイルに合わせた
 * 劇伴をその場で合成する（lib/score.mjs、外部サービス無し・決定論的）。
 * 効果音は VAIZ_SFX=on のとき、素材の有無に関係なく繋ぎ目の位置から合成する。
 *
 * どちらも既定では入れない。«聞かずに毎日届く音» に賭けない、という
 * assets/bgm/README.md の判断を守るため。人が一度聞いて良ければ変数で入れる。
 *
 * @param {{ plan: any, timeline: ReturnType<typeof buildTimeline> }} input
 */
async function prepareBeds({ plan, timeline }) {
  const style = pickStyle(plan);
  const duration = timeline.total + 0.5;
  /** @type {{ bgmPath: string | null, bgmLabel: string, bgmGainDb: number, sfxPath: string | null }} */
  const bed = { bgmPath: findBgm(), bgmLabel: '', bgmGainDb: -22, sfxPath: null };

  if (bed.bgmPath) {
    bed.bgmLabel = path.basename(bed.bgmPath);
  } else if (process.env.VAIZ_BGM !== 'off' && process.env.VAIZ_SCORE === 'on') {
    const profile = scoreProfile(style.name);
    const { left, right } = synthesizeScore({ duration, profile, seed: style.seed });
    bed.bgmPath = path.join(OUT_DIR, 'score.wav');
    await fs.writeFile(bed.bgmPath, encodeWav(left, right));
    // 合成した劇伴はピークを揃えてあり密度が高いので、素材より 2dB 浅く敷く
    bed.bgmGainDb = -20;
    bed.bgmLabel = `synthesized score (${style.name}: ${profile.mode} @ ${profile.bpm}bpm)`;
  } else {
    bed.bgmLabel = 'none (narration only)';
  }

  if (process.env.VAIZ_SFX === 'on') {
    const { left, right } = synthesizeSfx({
      duration,
      cuts: cutTimes(timeline, XFADE_DUR),
      seed: style.seed,
    });
    bed.sfxPath = path.join(OUT_DIR, 'sfx.wav');
    await fs.writeFile(bed.sfxPath, encodeWav(left, right));
  }
  return bed;
}

// ═══════════════════════════════════════════════════════════════
// パス 1 — ナレーションを 1 本の WAV にする
//
// 動画と一緒にやらない理由は 2 つ。
//  1. ラウドネスを測るには «完成したナレーション» が要る（2 パス正規化）。
//  2. 失敗したときに «音は出来ていた» のか切り分けられる。
//     out/voice.wav は品質ゲート (qa.mjs) の入力にもなる。
// ═══════════════════════════════════════════════════════════════
function renderVoice(timeline) {
  const voicePath = path.join(OUT_DIR, 'voice.wav');
  const inputs = [];
  timeline.scenes.forEach((_, i) => inputs.push('-i', path.join(AUDIO_DIR, `${i}.wav`)));

  const mix = narrationMix(timeline.scenes, 0);
  const chains = [...mix.chains, speechChain(mix.label, '[out]')];

  ff(
    [
      ...inputs,
      '-filter_complex', chains.join(';'),
      '-map', '[out]',
      '-t', timeline.total.toFixed(3),
      '-c:a', 'pcm_s16le',
      '-ar', '48000',
      '-ac', '1',
      voicePath,
    ],
    `voice track (${timeline.scenes.length} clips, ${timeline.total.toFixed(1)}s)`,
  );

  return voicePath;
}

/** パス 2 — ラウドネス解析（数秒）。失敗しても null を返して先へ進む。 */
function measureLoudness(voicePath) {
  const stderr = ffCapture(
    ['-i', voicePath, '-af', loudnessAnalysisFilter(), '-f', 'null', '-'],
    'loudness analysis',
  );
  const measured = parseLoudnorm(stderr);
  if (measured) {
    console.log(
      `  measured: ${Number(measured.input_i).toFixed(1)} LUFS, ` +
        `TP ${Number(measured.input_tp).toFixed(1)} dBTP, LRA ${Number(measured.input_lra).toFixed(1)}`,
    );
  } else {
    console.warn('  loudness analysis unavailable — falling back to dynamic normalisation');
  }
  return measured;
}

// ═══════════════════════════════════════════════════════════════
// パス 3 — 唯一のエンコード
// ═══════════════════════════════════════════════════════════════
async function renderFinal({ plan, timeline, vertical, voicePath, measured, bgmPath, bgmGainDb, sfxPath, clips, words }) {
  const finalPath = path.join(OUT_DIR, 'final.mp4');
  const assName = 'subtitles.ass'; // cwd が OUT_DIR なのでパスのエスケープが要らない

  const { text, warnings, aligned } = buildASS(plan, timeline, {
    words,
    karaoke: process.env.VAIZ_KARAOKE !== 'off',
  });
  console.log(
    `  Captions timed to measured speech in ${aligned}/${plan.scenes.length} scenes` +
      (aligned < plan.scenes.length ? ' (others use the mora estimate)' : ''),
  );
  for (const w of warnings) console.warn(`  WARNING: ${w}`);
  await fs.writeFile(path.join(OUT_DIR, assName), text, 'utf-8');
  const cards = text.split('\n').filter((l) => l.startsWith('Dialogue:')).length;
  console.log(`  ASS subtitles written (${cards} cards across ${plan.scenes.length} scenes)`);

  const n = timeline.scenes.length;
  const inputs = [];
  for (let i = 0; i < n; i++) inputs.push('-i', clips.has(i) ? clips.get(i).file : findImage(i));
  inputs.push('-i', voicePath);
  const voiceInput = n;
  let bgmInput = null;
  if (bgmPath) {
    inputs.push('-i', bgmPath);
    bgmInput = n + 1;
  }
  let sfxInput = null;
  if (sfxPath) {
    inputs.push('-i', sfxPath);
    sfxInput = bgmInput === null ? n + 1 : n + 2;
  }

  const chains = [];
  timeline.scenes.forEach((s, i) => {
    const clip = clips.get(i);
    if (clip) {
      const { stretch, hold } = retimePlan(clip.duration, s.clipDur);
      const ratio = clip.width / clip.height;
      chains.push(
        ...sceneClipChain({
          index: i,
          input: i,
          need: s.clipDur,
          stretch,
          hold,
          // 9:16 から 5% 以内なら全面に敷く（480x832 は 0.577 で 2.6% ずれ）
          vertical: Math.abs(ratio - W / H) / (W / H) < 0.05,
          interp: INTERP,
        }),
      );
      return;
    }
    chains.push(
      ...sceneVideoChain({
        index: i,
        frames: Math.round(s.clipDur * FPS),
        vertical,
      }),
    );
  });

  const cat = concatXfade(timeline);
  chains.push(...cat.chains);
  // 字幕は xfade のあとに焼く。前に焼くと、繋ぎ目で字幕まで溶ける。
  // 色の範囲と空間もここで確定させる（理由は finalVideoFilter に書いた）。
  chains.push(`${cat.label}${finalVideoFilter(assName, { finish: FINISH, grain: GRAIN })}[vout]`);

  const audio = finalAudioGraph({ voiceInput, bgmInput, sfxInput, measured, bgmGainDb });
  chains.push(...audio.chains);

  // フィルタグラフの不具合は «ffmpeg が成功して、見た目だけ違う» 形で出る。
  // 目で確かめたいときのための出口。
  if (process.env.VAIZ_DUMP_GRAPH === '1') {
    console.error('--- filter_complex ---');
    for (const c of chains) console.error(c);
    console.error('--- /filter_complex ---');
  }

  ff(
    [
      ...inputs,
      '-filter_complex', chains.join(';'),
      '-map', '[vout]',
      '-map', audio.label,
      '-t', timeline.total.toFixed(3),
      '-c:v', 'libx264',
      '-preset', PRESET,
      '-crf', CRF,
      // aq-mode=3 は暗部に多めにビットを回す。AI 画像の夜空・影のグラデーションで
      // ブロックと階段が出にくくなる（x264 の既定は 1）。
      '-x264-params', 'aq-mode=3',
      '-profile:v', 'high',
      '-level', '4.1',
      '-pix_fmt', 'yuv420p',
      // ビットレートの上限。crf だけだと «ノイズの多い画» で 30Mbps 近くまで
      // 伸び、35 秒で 130MB になることがある。GitHub Release と Linear の
      // 添付に通し、プラットフォーム側の再エンコードにも十分な 12Mbps で止める。
      '-maxrate', '12M',
      '-bufsize', '24M',
      // 色の扱いを明示する。無印のままだと再生側が BT.601 と BT.709 を
      // 取り違えて、微妙に転んだ色で表示されることがある。
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-color_range', 'tv',
      // 固定 GOP。プラットフォーム側の再エンコードが素直に通る。
      '-g', String(FPS * 2),
      '-keyint_min', String(FPS),
      '-sc_threshold', '0',
      '-r', String(FPS),
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
      '-movflags', '+faststart',
      finalPath,
    ],
    `single-pass encode (${n} scenes, ${timeline.total.toFixed(1)}s, crf ${CRF})`,
  );

  return finalPath;
}

// ═══════════════════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════════════════
async function main() {
  console.log('=== VAIZ Video Renderer ===');

  const plan = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'plan.json'), 'utf-8'));
  const timing = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'timing.json'), 'utf-8'));

  if (plan.scenes.length !== timing.length) {
    throw new Error(`Scene/timing mismatch: ${plan.scenes.length} vs ${timing.length}`);
  }

  // フォント確認（無いと日本語字幕が豆腐になる）
  try {
    execFileSync('bash', ['-c', `fc-list | grep -qi "${FONT}"`]);
    console.log(`Font '${FONT}' found.`);
  } catch {
    console.warn(`WARNING: font '${FONT}' not found — 日本語字幕が □ になります。`);
    console.warn('  Ubuntu: sudo apt-get install -y fonts-noto-cjk');
  }

  const timeline = buildTimeline(timing);
  const words = await loadWords(timing);
  const vertical = await resolveVertical(timeline.scenes.length);
  const clips = await loadClips();
  const bed = await prepareBeds({ plan, timeline });
  const bgmPath = bed.bgmPath;

  console.log(`Timeline: ${timeline.scenes.length} scenes, ${timeline.total.toFixed(2)}s total`);
  console.log(`Framing : ${vertical ? 'full-bleed (native vertical)' : 'blurred pad'}`);
  console.log(`BGM     : ${bed.bgmLabel}`);
  console.log(`SFX     : ${bed.sfxPath ? `${timeline.scenes.length - 1} transitions + hook impact` : 'off'}`);
  console.log(`Finish  : ${FINISH ? `deband + vignette + grain ${GRAIN}` : 'off'} | x264 ${PRESET}`);
  console.log(
    `Motion  : ${clips.size}/${timeline.scenes.length} scenes are AI video` +
      (clips.size ? ` (${[...new Set([...clips.values()].map((c) => c.provider))].join(', ')}; interp ${INTERP})` : ' (all Ken Burns)'),
  );

  console.log('\nRendering narration track...');
  const voicePath = renderVoice(timeline);
  const measured = measureLoudness(voicePath);

  console.log('\nEncoding final video (single pass)...');
  const finalPath = await renderFinal({
    plan,
    timeline,
    vertical,
    voicePath,
    measured,
    bgmPath,
    bgmGainDb: bed.bgmGainDb,
    sfxPath: bed.sfxPath,
    clips,
    words,
  });

  const info = ffprobeJson(finalPath);
  const duration = parseFloat(info.format.duration);
  const size = (parseInt(info.format.size, 10) / 1024 / 1024).toFixed(1);
  const v = info.streams.find((s) => s.codec_type === 'video');
  const a = info.streams.find((s) => s.codec_type === 'audio');

  console.log('\n=== Render Complete ===');
  console.log(`Output  : ${finalPath}`);
  console.log(`Duration: ${duration.toFixed(1)}s | Size: ${size}MB`);
  console.log(`Video   : ${v?.codec_name} ${v?.width}x${v?.height} ${v?.r_frame_rate} ${v?.color_primaries || 'untagged'}`);
  console.log(`Audio   : ${a?.codec_name} ${a?.sample_rate}Hz ${a?.channels}ch`);

  if (!a) throw new Error('final.mp4 has no audio stream');
  if (v?.width !== W || v?.height !== H) {
    throw new Error(`final.mp4 is ${v?.width}x${v?.height}, expected ${W}x${H}`);
  }
  if (Math.abs(duration - timeline.total) > 1.5) {
    console.warn(
      `WARNING: duration ${duration.toFixed(2)}s differs from planned ${timeline.total.toFixed(2)}s`,
    );
  }
}

// エントリポイントとして実行されたときだけレンダリングを走らせる。
// import しただけで ffmpeg を起動しないようにするため。
if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err.message || err);
    process.exit(1);
  });
}

export { findBgm, findImage, loadClips, loadWords, prepareBeds, renderVoice, resolveVertical };
