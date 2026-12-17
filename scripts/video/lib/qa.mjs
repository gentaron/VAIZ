/**
 * VAIZ — 品質ゲートの判定（純粋関数）
 *
 * ■ なぜ «出来上がりを検査する» 段が要るのか
 *
 * このパイプラインの失敗はほとんど «例外» の形を取らない。
 *
 *   - zoompan の式が NaN になれば、真っ黒な動画が終了コード 0 で出る
 *   - 音声の map を間違えれば、無音の動画が終了コード 0 で出る
 *   - フォントが無ければ、字幕が豆腐 (□□□) の動画が終了コード 0 で出る
 *   - ナレーションを詰め込みすぎれば、読めない速さの字幕が «正常に» 出る
 *
 * どれも ffmpeg にとっては成功で、publish.mjs は黙って Linear に添付する。
 * 人間が気づくのは «公開したあと» になる。
 *
 * そこで出力そのものを測り、基準から外れたら公開前に止める。
 * ここには判定だけを置き、計測（ffprobe / ffmpeg）は qa.mjs が行う。
 *
 * 判定は 2 段階にする。
 *   error — 公開してはいけない（終了コード 1）
 *   warn  — 公開はするが記録に残す（人が後で直す材料）
 */

import { MAX_CAPTION_LINES, MAX_LINE_WIDTH, MIN_CARD_SECONDS } from './ffgraph.mjs';
import { textWidth } from './text.mjs';
import { TARGET_LUFS, TARGET_TP } from './audio.mjs';

/** ラウドネスの許容幅（LUFS）。プラットフォーム側の正規化に委ねられる範囲。 */
export const LUFS_TOLERANCE = 2;
/** 尺の許容ずれ（秒）。timing.json の合計との差。 */
export const DURATION_TOLERANCE = 1.5;
/** 黒画面が連続して許される上限（秒）。xfade の fadeblack より長ければ異常。 */
export const MAX_BLACK_SECONDS = 0.6;
/** これより静かなら «無音» とみなす（dB、max_volume） */
export const SILENCE_DB = -50;

/**
 * @typedef {{ level: 'error' | 'warn', check: string, detail: string }} Finding
 */

/**
 * 映像ストリームの形。
 * ここが崩れるとプラットフォーム側で «横動画として» 扱われたり、
 * 色が転んだまま配信されたりする。
 *
 * @param {Record<string, any> | undefined} v ffprobe の video stream
 * @param {{ width: number, height: number, fps: number }} want
 * @returns {Finding[]}
 */
export function checkVideoStream(v, want) {
  if (!v) return [{ level: 'error', check: 'video', detail: '映像ストリームが無い' }];

  /** @type {Finding[]} */
  const out = [];
  if (v.width !== want.width || v.height !== want.height) {
    out.push({
      level: 'error',
      check: 'resolution',
      detail: `${v.width}x${v.height}（期待 ${want.width}x${want.height}）`,
    });
  }
  if (v.pix_fmt !== 'yuv420p') {
    out.push({
      level: 'error',
      check: 'pix_fmt',
      detail: `${v.pix_fmt}（yuv420p 以外は再生できない端末がある）`,
    });
  }

  const fps = evalRational(v.r_frame_rate);
  if (fps === null || Math.abs(fps - want.fps) > 0.5) {
    out.push({ level: 'error', check: 'fps', detail: `${v.r_frame_rate}（期待 ${want.fps}）` });
  }

  // 色の申告が無いと、再生側が BT.601 と BT.709 を取り違えることがある。
  // 公開を止めるほどではないが、黙って出すべきでもない。
  for (const key of ['color_primaries', 'color_transfer', 'color_space']) {
    if (v[key] !== 'bt709') {
      out.push({ level: 'warn', check: key, detail: `${v[key] || '未指定'}（期待 bt709）` });
    }
  }
  return out;
}

/**
 * 音声ストリームの形。
 * @param {Record<string, any> | undefined} a
 * @returns {Finding[]}
 */
export function checkAudioStream(a) {
  if (!a) return [{ level: 'error', check: 'audio', detail: '音声ストリームが無い' }];

  /** @type {Finding[]} */
  const out = [];
  if (Number(a.sample_rate) !== 48000) {
    out.push({ level: 'warn', check: 'sample_rate', detail: `${a.sample_rate}Hz（期待 48000）` });
  }
  if (a.channels !== 2) {
    out.push({ level: 'warn', check: 'channels', detail: `${a.channels}ch（期待 2）` });
  }
  if (a.codec_name !== 'aac') {
    out.push({ level: 'warn', check: 'audio codec', detail: `${a.codec_name}（期待 aac）` });
  }
  return out;
}

/**
 * 尺が企画どおりか。
 * ずれていれば «どこかのシーンが落ちた» か «音声が切れた» 可能性がある。
 *
 * @param {number} actual
 * @param {number} planned
 * @returns {Finding[]}
 */
export function checkDuration(actual, planned) {
  if (!Number.isFinite(actual) || actual <= 0) {
    return [{ level: 'error', check: 'duration', detail: `尺が読めない（${actual}）` }];
  }
  const drift = Math.abs(actual - planned);
  if (drift > DURATION_TOLERANCE) {
    return [
      {
        level: 'error',
        check: 'duration',
        detail: `${actual.toFixed(2)}s（企画 ${planned.toFixed(2)}s, ずれ ${drift.toFixed(2)}s）`,
      },
    ];
  }
  return [];
}

/**
 * ffmpeg の blackdetect 出力から «連続した黒» の最大長を読む。
 * 画像の生成に失敗した、zoompan の式が壊れた、といった事故の多くは
 * 真っ黒な区間として現れる。
 *
 * @param {string} stderr
 * @returns {number} 最長の黒区間（秒）。黒が無ければ 0
 */
export function parseBlackdetect(stderr) {
  let max = 0;
  for (const m of (stderr || '').matchAll(/black_duration:\s*([\d.]+)/g)) {
    max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * ffmpeg の volumedetect 出力から max_volume を読む。
 * @param {string} stderr
 * @returns {number | null} dB。読めなければ null
 */
export function parseVolumedetect(stderr) {
  const m = /max_volume:\s*(-?[\d.]+) dB/.exec(stderr || '');
  return m ? Number(m[1]) : null;
}

/**
 * 黒画面と無音の判定。
 * @param {{ black: number, maxVolume: number | null }} measured
 * @returns {Finding[]}
 */
export function checkSignal({ black, maxVolume }) {
  /** @type {Finding[]} */
  const out = [];
  if (black > MAX_BLACK_SECONDS) {
    out.push({
      level: 'error',
      check: 'black frames',
      detail: `${black.toFixed(2)}s の黒画面（上限 ${MAX_BLACK_SECONDS}s）`,
    });
  }
  if (maxVolume === null) {
    out.push({ level: 'warn', check: 'volume', detail: '音量を測れなかった' });
  } else if (maxVolume < SILENCE_DB) {
    out.push({
      level: 'error',
      check: 'silence',
      detail: `最大音量 ${maxVolume} dB — 実質無音`,
    });
  } else if (maxVolume >= 0) {
    out.push({
      level: 'error',
      check: 'clipping',
      detail: `最大音量 ${maxVolume} dB — 0 dB に達している（歪む）`,
    });
  }
  return out;
}

/**
 * ラウドネスが配信基準の近くにあるか。
 * @param {{ input_i?: string, input_tp?: string } | null} measured
 * @returns {Finding[]}
 */
export function checkLoudness(measured) {
  if (!measured) return [{ level: 'warn', check: 'loudness', detail: '測定できなかった' }];

  /** @type {Finding[]} */
  const out = [];
  const lufs = Number(measured.input_i);
  const tp = Number(measured.input_tp);

  if (!Number.isFinite(lufs)) {
    out.push({ level: 'error', check: 'loudness', detail: `LUFS が ${measured.input_i}（無音？）` });
  } else if (Math.abs(lufs - TARGET_LUFS) > LUFS_TOLERANCE) {
    out.push({
      level: 'warn',
      check: 'loudness',
      detail: `${lufs.toFixed(1)} LUFS（目標 ${TARGET_LUFS} ± ${LUFS_TOLERANCE}）`,
    });
  }

  // True Peak が 0 を超えると、AAC に変換した時点で歪む。
  if (Number.isFinite(tp) && tp > TARGET_TP + 1) {
    out.push({
      level: 'warn',
      check: 'true peak',
      detail: `${tp.toFixed(1)} dBTP（上限 ${TARGET_TP}）`,
    });
  }
  return out;
}

/**
 * ASS 字幕そのものを読んで «読めるか» を確かめる。
 *
 * ffmpeg は字幕の中身を知らないので、ここだけは出力ファイルではなく
 * 焼く前のテキストを検査する。見ているのは 3 つ。
 *   - 1 枚あたりの表示時間（短すぎると読む前に消える）
 *   - 1 行の幅（はみ出すと画面外に切れる）
 *   - 1 枚の行数（多いと安全域を割って UI に隠れる）
 *
 * @param {string} ass subtitles.ass の中身
 * @returns {Finding[]}
 */
export function checkCaptions(ass) {
  const rows = (ass || '')
    .split('\n')
    .filter((l) => l.startsWith('Dialogue:'))
    .map((l) => {
      const parts = l.split(',');
      // {\kf33} などの演出タグは画面に出ない。幅・行数は «見える文字» だけで測る
      const text = parts.slice(9).join(',').replace(/\{[^}]*\}/g, '');
      return { start: parseAssTime(parts[1]), end: parseAssTime(parts[2]), text };
    });

  if (rows.length === 0) {
    return [{ level: 'error', check: 'captions', detail: '字幕が 1 枚も無い' }];
  }

  /** @type {Finding[]} */
  const out = [];
  for (const [i, row] of rows.entries()) {
    const dur = row.end - row.start;
    if (dur < MIN_CARD_SECONDS) {
      out.push({
        level: 'warn',
        check: 'caption timing',
        detail: `#${i} 「${row.text}」が ${dur.toFixed(2)}s（下限 ${MIN_CARD_SECONDS}s）`,
      });
    }
    const lines = row.text.split('\\N');
    if (lines.length > MAX_CAPTION_LINES) {
      out.push({
        level: 'error',
        check: 'caption lines',
        detail: `#${i} が ${lines.length} 行（上限 ${MAX_CAPTION_LINES}）`,
      });
    }
    for (const line of lines) {
      if (textWidth(line) > MAX_LINE_WIDTH) {
        out.push({
          level: 'error',
          check: 'caption width',
          detail: `#${i} 「${line}」が幅 ${textWidth(line)}（上限 ${MAX_LINE_WIDTH}）`,
        });
      }
    }
    // 豆腐 — フォントが無いときに出る置換文字。焼いたあとでは検出できない。
    if (/[�]/.test(row.text)) {
      out.push({ level: 'error', check: 'caption text', detail: `#${i} に置換文字が混ざっている` });
    }
  }
  return out;
}

/** "0:01:05.43" → 65.43 */
export function parseAssTime(s) {
  const m = /(\d+):(\d{2}):(\d{2})\.(\d{2})/.exec((s || '').trim());
  if (!m) return Number.NaN;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 100;
}

/** ffprobe の "30/1" のような有理数を数値にする */
export function evalRational(r) {
  if (typeof r !== 'string') return null;
  const [a, b] = r.split('/').map(Number);
  if (!Number.isFinite(a)) return null;
  if (b === undefined) return a;
  return b === 0 ? null : a / b;
}

/**
 * 画が «本当に動いた» シーンの数（out/clips/manifest.json）。
 *
 * ここは公開を止めない（warn だけ）。動画化は品質を上げる段で、
 * ZeroGPU の枠が尽きた日に Ken Burns だけの 1 本になるのは «想定内の劣化»。
 * ただ、それが続いているなら人が気づけるように、Linear のコメントに残す。
 *
 * @param {any} manifest motion.mjs の manifest（無ければ null）
 * @param {number} total シーン数
 * @returns {{ animated: number, total: number, providers: string[], findings: Finding[] }}
 */
export function summarizeMotion(manifest, total) {
  if (!manifest || !Array.isArray(manifest.scenes)) {
    return { animated: 0, total, providers: [], findings: [] };
  }
  const done = manifest.scenes.filter((s) => s && typeof s.file === 'string');
  const providers = [...new Set(done.map((s) => String(s.provider)))];
  /** @type {Finding[]} */
  const findings = [];
  const configured = Array.isArray(manifest.providers) && manifest.providers.length > 0;
  if (configured && done.length === 0) {
    const reasons = [...new Set(manifest.scenes.map((s) => s?.reason).filter(Boolean))].slice(0, 2);
    findings.push({
      level: 'warn',
      check: 'motion',
      detail: `AI 動画化できたシーンが 0 本（全シーン Ken Burns）${reasons.length ? ` — ${reasons.join(' / ').slice(0, 200)}` : ''}`,
    });
  } else if (configured && done.length < total) {
    findings.push({
      level: 'warn',
      check: 'motion',
      detail: `${done.length}/${total} シーンだけ AI 動画（残りは Ken Burns。無料枠か時間の上限）`,
    });
  }
  return { animated: done.length, total, providers, findings };
}

/**
 * 画の検品結果（images.mjs の reviewAndRepair が manifest に残す check）をまとめる。
 * 描き直しても問題が残った画は warn（公開は止めない。人が見て決める）。
 *
 * @param {{ images?: Array<{ index: number, check?: { score: number | null, issues: string[], repaired: boolean } }> } | null} manifest
 * @returns {{ checked: number, repaired: number, flagged: number, findings: Finding[] }}
 */
export function summarizeImageChecks(manifest) {
  const images = Array.isArray(manifest?.images) ? manifest.images : [];
  const checked = images.filter((i) => i?.check && i.check.score !== null);
  const repaired = images.filter((i) => i?.check?.repaired).length;
  const flagged = images.filter((i) => Array.isArray(i?.check?.issues) && i.check.issues.length > 0);
  /** @type {Finding[]} */
  const findings = flagged.map((i) => ({
    level: 'warn',
    check: 'image',
    detail: `scene ${i.index}: 検品で問題が残った画（${i.check.issues.join(', ')}）— contact.png で確認`,
  }));
  return { checked: checked.length, repaired, flagged: flagged.length, findings };
}

/**
 * 判定の一覧を人が読める形にする。
 * @param {Finding[]} findings
 */
export function formatReport(findings) {
  const errors = findings.filter((f) => f.level === 'error');
  const warns = findings.filter((f) => f.level === 'warn');
  const lines = [];

  for (const f of errors) lines.push(`  ✗ ${f.check}: ${f.detail}`);
  for (const f of warns) lines.push(`  ! ${f.check}: ${f.detail}`);
  if (lines.length === 0) lines.push('  ✓ すべての項目を満たしています');

  return { text: lines.join('\n'), errors: errors.length, warns: warns.length };
}
