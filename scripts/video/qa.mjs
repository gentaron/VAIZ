/**
 * VAIZ — Quality Gate
 *
 * out/final.mp4 を測り、公開してよい品質かを判定する。
 * error が 1 件でもあれば終了コード 1 を返し、ワークフローは publish に進まない。
 *
 * このパイプラインの失敗はほとんど例外の形を取らない（真っ黒・無音・豆腐字幕は
 * どれも ffmpeg にとっては «成功»）。だから出来上がりを測る段を挟む。
 * 判定基準は lib/qa.mjs、計測はここ。
 *
 * 使い方: bun run scripts/video/qa.mjs
 * 入力: out/final.mp4, out/timing.json, out/subtitles.ass
 * 出力: out/qa.json（判定の記録。publish.mjs が Linear のコメントに載せる）
 * 終了コード: 0 = 公開可 / 1 = 公開不可
 */

import fs from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loudnessAnalysisFilter, parseLoudnorm } from './lib/audio.mjs';
import { buildTimeline, FPS, H, W } from './lib/ffgraph.mjs';
import {
  checkAudioStream,
  checkCaptions,
  checkDuration,
  checkLoudness,
  checkSignal,
  checkVideoStream,
  formatReport,
  parseBlackdetect,
  parseVolumedetect,
  summarizeImageChecks,
  summarizeMotion,
} from './lib/qa.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, '..', '..', 'out');
const FINAL = path.join(OUT_DIR, 'final.mp4');

/** ffmpeg を走らせて stderr を返す（検出フィルタは結果を stderr に書く） */
function ffStderr(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', ...args], {
    encoding: 'utf-8',
    timeout: 300_000,
  });
  if (r.error || r.status !== 0) throw new Error(`ffmpeg measurement failed: ${r.error?.message || r.status}`);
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

async function readIfExists(file) {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * 検品シート: 完成動画から各シーンの中央のコマを抜いて 1 枚に並べる。
 * timing.json の尺から «シーンの真ん中» を出す（字幕・画・粒子まで焼いた後の姿を見る）。
 * @param {string} file
 * @param {number} duration
 * @returns {string | null}
 */
function writeContactSheet(file, duration) {
  try {
    const timingPath = path.join(OUT_DIR, 'timing.json');
    const timing = JSON.parse(readFileSync(timingPath, 'utf-8'));
    const tl = buildTimeline(timing);
    const times = tl.scenes.map((s) => Math.min(duration - 0.05, s.clipStart + s.clipDur / 2));
    const out = path.join(OUT_DIR, 'contact.png');
    const cols = Math.min(4, times.length);
    const rows = Math.ceil(times.length / cols);
    const select = times.map((t) => `lt(prev_pts*TB\\,${t.toFixed(3)})*gte(pts*TB\\,${t.toFixed(3)})`).join('+');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-i', file,
      '-vf', `select=${select},scale=270:-2,tile=${cols}x${rows}:padding=6:color=black`,
      '-frames:v', '1', '-fps_mode', 'passthrough', out,
    ]);
    return out;
  } catch (err) {
    console.warn(`  contact sheet skipped: ${err.message?.split('\n')[0]}`);
    return null;
  }
}

async function main() {
  console.log('=== VAIZ Quality Gate ===');

  try {
    await fs.access(FINAL);
  } catch {
    console.error('✗ out/final.mp4 が無い');
    process.exit(1);
  }

  const info = ffprobeJson(FINAL);
  const v = info.streams.find((s) => s.codec_type === 'video');
  const a = info.streams.find((s) => s.codec_type === 'audio');
  const duration = parseFloat(info.format.duration);
  const sizeMb = parseInt(info.format.size, 10) / 1024 / 1024;

  /** @type {import('./lib/qa.mjs').Finding[]} */
  const findings = [];

  findings.push(...checkVideoStream(v, { width: W, height: H, fps: FPS }));
  findings.push(...checkAudioStream(a));

  // 企画上の尺（timing.json から組み直す）と突き合わせる
  const timingRaw = await readIfExists(path.join(OUT_DIR, 'timing.json'));
  if (timingRaw) {
    const planned = buildTimeline(JSON.parse(timingRaw)).total;
    findings.push(...checkDuration(duration, planned));
  } else {
    findings.push({ level: 'error', check: 'duration', detail: 'timing.json が無く照合できない' });
  }

  // 黒画面と音量は 1 回の走査でまとめて測る
  console.log('Scanning for black frames and measuring levels...');
  const scan = ffStderr([
    '-i', FINAL,
    '-vf', 'blackdetect=d=0.3:pix_th=0.10',
    '-af', 'volumedetect',
    '-f', 'null', '-',
  ]);
  const black = parseBlackdetect(scan);
  const maxVolume = parseVolumedetect(scan);
  findings.push(...checkSignal({ black, maxVolume }));

  console.log('Measuring loudness...');
  const loud = parseLoudnorm(
    ffStderr(['-i', FINAL, '-af', loudnessAnalysisFilter(), '-f', 'null', '-']),
  );
  findings.push(...checkLoudness(loud));

  const ass = await readIfExists(path.join(OUT_DIR, 'subtitles.ass'));
  if (ass) findings.push(...checkCaptions(ass));
  else findings.push({ level: 'error', check: 'captions', detail: 'subtitles.ass が無い' });

  // 画が本当に動いたか（公開は止めない。lib/qa.mjs の summarizeMotion）
  const clipManifest = await readIfExists(path.join(OUT_DIR, 'clips', 'manifest.json'));
  let motion = summarizeMotion(null, 0);
  try {
    const sceneCount = JSON.parse((await readIfExists(path.join(OUT_DIR, 'timing.json'))) || '[]').length;
    motion = summarizeMotion(clipManifest ? JSON.parse(clipManifest) : null, sceneCount);
  } catch {
    findings.push({ level: 'warn', check: 'motion', detail: 'clips/manifest.json が読めない' });
  }
  findings.push(...motion.findings);

  // 画の検品（images.mjs が視覚モデルで見た結果）
  let imageCheck = summarizeImageChecks(null);
  try {
    const m = await readIfExists(path.join(OUT_DIR, 'img', 'manifest.json'));
    imageCheck = summarizeImageChecks(m ? JSON.parse(m) : null);
  } catch {
    /* manifest が壊れていても動画の検査は続ける */
  }
  findings.push(...imageCheck.findings);

  // 人が 1 枚で見渡せる «検品シート»（各シーンの中央のコマ）。失敗しても QA は止めない
  const contact = writeContactSheet(FINAL, duration);

  // ファイルサイズ — Linear への添付と Release のアップロードが通る範囲か
  if (sizeMb > 95) {
    findings.push({
      level: 'warn',
      check: 'file size',
      detail: `${sizeMb.toFixed(1)}MB — 添付が重い。VAIZ_CRF を上げることを検討`,
    });
  }

  const report = formatReport(findings);

  console.log('\n--- Measurements ---');
  console.log(`  resolution : ${v?.width}x${v?.height} @ ${v?.r_frame_rate}`);
  console.log(`  duration   : ${duration.toFixed(2)}s`);
  console.log(`  size       : ${sizeMb.toFixed(1)}MB`);
  console.log(`  loudness   : ${loud ? `${Number(loud.input_i).toFixed(1)} LUFS` : 'n/a'}`);
  console.log(`  peak       : ${maxVolume === null ? 'n/a' : `${maxVolume} dB`}`);
  console.log(`  black      : ${black.toFixed(2)}s`);
  console.log(
    `  motion     : ${motion.animated}/${motion.total} scenes AI video` +
      (motion.providers.length ? ` (${motion.providers.join(', ')})` : ''),
  );
  console.log(
    `  images     : ${imageCheck.checked} checked, ${imageCheck.repaired} repainted, ${imageCheck.flagged} flagged`,
  );
  if (contact) console.log(`  contact    : ${path.relative(process.cwd(), contact)}`);
  console.log('\n--- Findings ---');
  console.log(report.text);

  await fs.writeFile(
    path.join(OUT_DIR, 'qa.json'),
    `${JSON.stringify(
      {
        pass: report.errors === 0,
        errors: report.errors,
        warnings: report.warns,
        findings,
        measurements: {
          width: v?.width,
          height: v?.height,
          fps: v?.r_frame_rate,
          duration,
          sizeMb: Number(sizeMb.toFixed(1)),
          lufs: loud ? Number(loud.input_i) : null,
          maxVolumeDb: maxVolume,
          blackSeconds: black,
          motion: { animated: motion.animated, total: motion.total, providers: motion.providers },
          images: { checked: imageCheck.checked, repaired: imageCheck.repaired, flagged: imageCheck.flagged },
        },
        checkedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );

  if (report.errors > 0) {
    console.error(`\n✗ Quality gate failed: ${report.errors} error(s), ${report.warns} warning(s)`);
    process.exit(1);
  }
  console.log(`\n✓ Quality gate passed (${report.warns} warning(s))`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err.message || err);
    process.exit(1);
  });
}
