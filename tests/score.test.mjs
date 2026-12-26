import { describe, expect, test } from 'bun:test';

import {
  chordNotes,
  cutTimes,
  encodeWav,
  rng,
  SAMPLE_RATE,
  SCORE_PROFILES,
  scoreProfile,
  synthesizeScore,
  synthesizeSfx,
} from '../scripts/video/lib/score.mjs';
import { STYLE_PRESETS } from '../scripts/video/lib/style.mjs';

/** 区間 [a, b) 秒の RMS（左右平均） */
function rms({ left, right }, a, b) {
  const s = Math.floor(a * SAMPLE_RATE);
  const e = Math.min(left.length, Math.floor(b * SAMPLE_RATE));
  let acc = 0;
  for (let i = s; i < e; i++) acc += left[i] ** 2 + right[i] ** 2;
  return Math.sqrt(acc / (2 * Math.max(1, e - s)));
}

function peak({ left, right }) {
  let p = 0;
  for (let i = 0; i < left.length; i++) p = Math.max(p, Math.abs(left[i]), Math.abs(right[i]));
  return p;
}

describe('scoreProfile', () => {
  test('画のスタイルすべてに音の性格がある（新しいスタイルを足したら音も足す）', () => {
    for (const s of STYLE_PRESETS) expect(SCORE_PROFILES[s.name]).toBeDefined();
  });

  test('知らない名前は既定に落ちる', () => {
    expect(scoreProfile('nope')).toBe(SCORE_PROFILES['editorial-cinematic']);
    expect(scoreProfile(undefined)).toBe(SCORE_PROFILES['editorial-cinematic']);
  });
});

describe('chordNotes', () => {
  test('エオリアンの i は短三和音 + 短 7 度', () => {
    const p = { ...SCORE_PROFILES['editorial-cinematic'], root: 57 }; // A
    expect(chordNotes(p, 0)).toEqual([57, 60, 64, 67]);
  });

  test('度数が 7 を超えるとオクターブ上へ折り返す', () => {
    const p = { ...SCORE_PROFILES['diagrammatic-abstract'], root: 60 };
    const [r, , , seventh] = chordNotes(p, 4); // V7: G B D F
    expect(r).toBe(67);
    expect(seventh).toBe(77);
  });
});

describe('rng', () => {
  test('同じ seed なら同じ列、違えば違う列', () => {
    const a = rng(7);
    const b = rng(7);
    const c = rng(8);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(c()).not.toBe(xs[0]);
    for (const x of xs) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});

describe('synthesizeScore', () => {
  const profile = scoreProfile('long-exposure-night');
  const out = synthesizeScore({ duration: 12, profile, seed: 3 });

  test('長さは duration ちょうど、ステレオ 2 本', () => {
    expect(out.left.length).toBe(12 * SAMPLE_RATE);
    expect(out.right.length).toBe(out.left.length);
  });

  test('クリップしない（ピークは 0.89 に揃う）', () => {
    expect(peak(out)).toBeCloseTo(0.89, 2);
  });

  test('無音の区間が無い（フェードの外）', () => {
    for (let t = 1; t < 9; t += 1) expect(rms(out, t, t + 1)).toBeGreaterThan(0.02);
  });

  test('頭と尻はフェードしている（ブツッと始まらない・切れない）', () => {
    expect(Math.abs(out.left[0])).toBeLessThan(1e-3);
    expect(Math.abs(out.left[out.left.length - 1])).toBeLessThan(1e-3);
    expect(rms(out, 0, 0.1)).toBeLessThan(rms(out, 3, 4));
  });

  test('決定論的（同じ動画からは同じ音）', () => {
    const again = synthesizeScore({ duration: 12, profile, seed: 3 });
    expect(again.left).toEqual(out.left);
  });

  test('左右は同じではない（広がりがある）', () => {
    let diff = 0;
    for (let i = 48_000; i < 96_000; i++) diff += Math.abs(out.left[i] - out.right[i]);
    expect(diff / 48_000).toBeGreaterThan(1e-3);
  });

  test('長さ 0 は拒否する', () => {
    expect(() => synthesizeScore({ duration: 0, profile })).toThrow();
  });
});

describe('synthesizeSfx', () => {
  const cuts = [3, 6.5];
  const out = synthesizeSfx({ duration: 10, cuts, seed: 1 });

  test('冒頭に一撃がある', () => {
    expect(rms(out, 0, 0.3)).toBeGreaterThan(0.05);
  });

  test('繋ぎ目ごとにシュッがあり、間は静か', () => {
    for (const c of cuts) expect(rms(out, c - 0.15, c + 0.05)).toBeGreaterThan(0.02);
    expect(rms(out, 4.2, 5.4)).toBeLessThan(1e-4);
    expect(rms(out, 8, 10)).toBeLessThan(1e-4);
  });

  test('impact=false なら冒頭は静か', () => {
    const quiet = synthesizeSfx({ duration: 10, cuts, impact: false });
    expect(rms(quiet, 0, 1)).toBeLessThan(1e-4);
  });

  test('ピークは 0.7 以下', () => {
    expect(peak(out)).toBeLessThanOrEqual(0.7001);
  });
});

describe('cutTimes', () => {
  test('繋ぎ目の真ん中 = 次のシーンの clipStart + xfade/2', () => {
    const tl = { scenes: [{ clipStart: 0 }, { clipStart: 3.65 }, { clipStart: 7.1 }] };
    const got = cutTimes(tl, 0.35);
    expect(got).toHaveLength(2);
    expect(got[0]).toBeCloseTo(3.825, 9);
    expect(got[1]).toBeCloseTo(7.275, 9);
  });

  test('1 シーンなら繋ぎ目は無い', () => {
    expect(cutTimes({ scenes: [{ clipStart: 0 }] }, 0.35)).toEqual([]);
  });
});

describe('encodeWav', () => {
  test('48kHz ステレオ 16bit の RIFF ヘッダと、範囲外の値の丸め', () => {
    const wav = encodeWav(Float32Array.from([0, 2, -2]), Float32Array.from([0.5, 0, 0]));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(12);
    expect(wav.length).toBe(44 + 12);
    expect(wav.readInt16LE(46)).toBe(Math.round(0.5 * 32767));
    expect(wav.readInt16LE(48)).toBe(32767); // 2 → 1 に丸める
    expect(wav.readInt16LE(52)).toBe(-32767);
  });

  test('左右の長さが違えば拒否する', () => {
    expect(() => encodeWav(new Float32Array(2), new Float32Array(3))).toThrow();
  });
});
