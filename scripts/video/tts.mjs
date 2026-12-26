/**
 * VAIZ — TTS (Text-to-Speech)
 *
 * plan.json の各 scene.narration を日本語音声に変換する。
 * エンジンは edge-tts (無料 / APIキー不要 / 日本語ネイティブ音声)。
 *
 * VAIZ_TTS_ENGINE=irodori で Irodori-TTS v5（演技タグ付き・声のデザイン）を
 * HF の公式デモ Space（ZeroGPU 無料枠, HF_TOKEN）で使う。1 シーンでも失敗したら
 * 全シーンを edge-tts で読み直す（声が途中で変わる動画は出さない）。
 *
 * 使い方: bun run scripts/video/tts.mjs
 * 環境変数: (任意) TTS_VOICE, TTS_RATE, VAIZ_TTS_ENGINE, HF_TOKEN, VAIZ_IRODORI_SPACE, VAIZ_IRODORI_SEED
 * 入力: out/plan.json
 * 出力: out/audio/{0..N}.wav (24kHz mono PCM), out/timing.json
 */

import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { gradioClient } from './gradio-client.mjs';
import {
  audioFileFrom,
  IRODORI_API,
  IRODORI_ARITY,
  IRODORI_SPACE,
  irodoriArgs,
  ttsEngine,
} from './lib/irodori.mjs';
import { checkEndpoint, spaceSubdomain } from './lib/i2v.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT_DIR, 'out');
const AUDIO_DIR = path.join(OUT_DIR, 'audio');
const TTS_HELPER = path.join(__dirname, 'tts_helper.py');
const PYTHON = process.env.PYTHON_BIN || 'python3';

// ═══════════════════════════════════════════════════════════════
// 依存確認 — 入っていないときだけ入れる
// ═══════════════════════════════════════════════════════════════
function ensureDeps() {
  try {
    execFileSync(PYTHON, ['-c', 'import edge_tts'], { stdio: 'pipe' });
    console.log('edge-tts is available.');
    return;
  } catch {
    console.log('edge-tts not found. Installing...');
  }

  // system Python 直下だと PEP 668 で弾かれるので、その場合だけ緩める
  for (const extra of [[], ['--break-system-packages']]) {
    try {
      execFileSync(PYTHON, ['-m', 'pip', 'install', '--quiet', ...extra, 'edge-tts'], {
        stdio: 'inherit',
      });
      return;
    } catch {
      /* 次の組み合わせを試す */
    }
  }
  throw new Error('Failed to install edge-tts');
}

// ═══════════════════════════════════════════════════════════════
// 1 クリップの TTS を実行 → 秒数を返す
// ═══════════════════════════════════════════════════════════════
function synthesizeOne(index, text, outPath, wordsPath) {
  console.log(`  [${index}] ${text.substring(0, 40)}...`);

  // execFileSync なのでシェルを経由しない = 日本語やクォートのエスケープ不要
  // --words: 語ごとの実際の発話時刻（字幕を喋りにぴったり合わせるため）
  const stdout = execFileSync(PYTHON, [TTS_HELPER, '--text', text, '--output', outPath, '--words', wordsPath], {
    encoding: 'utf-8',
    timeout: 180_000,
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  const duration = parseFloat(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid duration for scene ${index}: "${stdout.trim()}"`);
  }

  console.log(`  [${index}] → ${duration.toFixed(2)}s`);
  return duration;
}

// ═══════════════════════════════════════════════════════════════
// Irodori-TTS v5（HF ZeroGPU の公式デモ Space）
// ═══════════════════════════════════════════════════════════════
/** 受け取った音声を edge-tts と同じ形（24kHz mono PCM）に揃え、秒数を返す */
function normalizeWav(src, dst) {
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', dst], {
    stdio: 'inherit',
  });
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', dst],
    { encoding: 'utf-8' },
  );
  const duration = parseFloat(out.trim());
  if (!Number.isFinite(duration) || duration <= 0.3) throw new Error(`bad audio from Irodori: ${out.trim()}`);
  return duration;
}

/**
 * 全シーンを Irodori で読む。どこかで失敗したら throw（呼び出し側が edge-tts に戻す）。
 * @param {Array<{ narration: string }>} scenes
 */
async function synthesizeIrodori(scenes) {
  const space = process.env.VAIZ_IRODORI_SPACE || IRODORI_SPACE;
  const seed = Number(process.env.VAIZ_IRODORI_SEED) || 20260816;
  const client = gradioClient({
    // VAIZ_IRODORI_URL: 複製した Space や、テスト用の偽サーバーに向けるとき
    base: process.env.VAIZ_IRODORI_URL || `https://${spaceSubdomain(space)}.hf.space`,
    token: process.env.HF_TOKEN,
    timeoutMs: 300_000,
  });
  console.log(`Irodori-TTS v5 via ${space} (seed ${seed})`);
  const check = checkEndpoint(await client.info(), { apiName: IRODORI_API, arity: IRODORI_ARITY });
  if (!check.ok) throw new Error(`Irodori Space contract changed: ${check.reason}`);

  const timing = [];
  /** @type {any} */
  let reference = null;
  for (let i = 0; i < scenes.length; i++) {
    const text = scenes[i].narration;
    console.log(`  [${i}] ${text.substring(0, 40)}...`);
    const data = await client.call(
      IRODORI_API,
      irodoriArgs({ text, index: i, count: scenes.length, seed: seed + i, reference }),
    );
    const file = audioFileFrom(data);
    if (!file) throw new Error(`no audio in output: ${JSON.stringify(data).slice(0, 200)}`);
    const raw = path.join(AUDIO_DIR, `${i}.irodori.wav`);
    await fs.writeFile(raw, await client.downloadFile(file));
    const out = `${i}.wav`;
    const duration = normalizeWav(raw, path.join(AUDIO_DIR, out));
    await fs.rm(raw, { force: true });
    console.log(`  [${i}] → ${duration.toFixed(2)}s`);
    // シーン 0 の声を以降の参照にする（同じ声で読ませる）
    if (i === 0) {
      const bytes = await fs.readFile(path.join(AUDIO_DIR, out));
      reference = await client.upload(new Uint8Array(bytes), 'narrator.wav', 'audio/wav');
    }
    // 語ごとの時刻は無い → render はモーラ推定で字幕を配る
    timing.push({ index: i, file: out, duration });
  }
  return timing;
}

/** @param {Array<{ narration: string }>} scenes */
function synthesizeEdge(scenes) {
  const timing = [];
  for (let i = 0; i < scenes.length; i++) {
    const file = `${i}.wav`;
    const words = `${i}.words.json`;
    const duration = synthesizeOne(i, scenes[i].narration, path.join(AUDIO_DIR, file), path.join(AUDIO_DIR, words));
    // words は任意のフィールド。無い・空でも render は従来の推定配分で字幕を出す
    timing.push({ index: i, file, duration, words });
  }
  return timing;
}

// ═══════════════════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════════════════
async function main() {
  console.log('=== VAIZ TTS Generator ===');

  // VAIZ_TTS_BACKEND: tts_helper.py の中の読み手（edge-tts / voicevox）。
  // VAIZ_TTS_ENGINE=irodori はその手前で試し、失敗したらこの読み手に戻る。
  const backend = process.env.VAIZ_TTS_BACKEND || 'edge-tts';
  if (backend !== 'edge-tts' && backend !== 'voicevox') throw new Error('Unknown TTS backend');

  const plan = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'plan.json'), 'utf-8'));
  if (!plan.scenes || plan.scenes.length === 0) {
    throw new Error('plan.json has no scenes');
  }

  await fs.mkdir(AUDIO_DIR, { recursive: true });

  let timing = null;
  if (ttsEngine(process.env) === 'irodori') {
    try {
      timing = await synthesizeIrodori(plan.scenes);
    } catch (err) {
      console.warn(`Irodori failed (${/** @type {Error} */ (err).message}); reading every scene with ${backend} instead.`);
      timing = null;
    }
  }
  if (!timing) {
    if (backend === 'edge-tts') ensureDeps();
    timing = synthesizeEdge(plan.scenes);
  }

  await fs.writeFile(
    path.join(OUT_DIR, 'timing.json'),
    JSON.stringify(timing, null, 2),
    'utf-8',
  );

  const total = timing.reduce((s, t) => s + t.duration, 0);
  console.log(`\nDone. ${timing.length} clips, ${total.toFixed(2)}s of narration.`);
  console.log('Timing saved to out/timing.json');
}

// エントリポイントとして実行されたときだけ音声合成を走らせる。
if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err);
    process.exit(1);
  });
}
