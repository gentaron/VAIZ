import { describe, expect, test } from 'bun:test';

import {
  buildPrompt,
  fnv1a,
  pickStyle,
  STYLE_PRESETS,
} from '../scripts/video/lib/style.mjs';

// 7 枚の画が «1 本の映画» に見えるかは、この層が決める。
// 壊れてもエラーは出ず、ただ «ばらばらな絵の寄せ集め» が出てくるので、
// 性質をここで固定する。

describe('fnv1a', () => {
  test('同じ入力からは同じ値（再実行で絵が変わらない）', () => {
    expect(fnv1a('GEN-17')).toBe(fnv1a('GEN-17'));
  });

  test('違う入力はほぼ必ず違う値', () => {
    const ids = ['GEN-9', 'GEN-10', 'GEN-11', 'GEN-12', 'GEN-17', 'vaiz'];
    expect(new Set(ids.map(fnv1a)).size).toBe(ids.length);
  });

  test('32bit 符号なしの範囲に収まる', () => {
    for (const s of ['', 'a', 'GEN-17', '日本語のタイトル']) {
      const h = fnv1a(s);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(0xffffffff);
      expect(Number.isInteger(h)).toBe(true);
    }
  });
});

describe('STYLE_PRESETS', () => {
  test('どのプリセットも「文字を描かせない」指示を持つ', () => {
    // AI 画像の文字は必ず崩れる。字幕は ffmpeg が焼くので、
    // 絵の中の文字は害しかない。
    for (const s of STYLE_PRESETS) {
      expect(s.negative).toContain('text');
      expect(s.negative).toMatch(/watermark/);
    }
  });

  test('どのプリセットも縦構図と上下の余白を指定する', () => {
    // 字幕とプラットフォーム UI が乗る帯を絵の側で空けておく。
    for (const s of STYLE_PRESETS) {
      expect(s.positive).toContain('vertical composition');
      expect(s.positive).toMatch(/space|margin/);
    }
  });

  test('名前が重複していない（plan 側から名前で指定できる）', () => {
    expect(new Set(STYLE_PRESETS.map((s) => s.name)).size).toBe(STYLE_PRESETS.length);
  });
});

describe('pickStyle', () => {
  test('同じ issue からは同じスタイルとシード', () => {
    const a = pickStyle({ identifier: 'GEN-17' });
    const b = pickStyle({ identifier: 'GEN-17' });
    expect(a.name).toBe(b.name);
    expect(a.seed).toBe(b.seed);
  });

  test('issue が違えば散らばる（毎日同じ画にならない）', () => {
    const names = new Set();
    for (let i = 1; i <= 24; i++) names.add(pickStyle({ identifier: `GEN-${i}` }).name);
    expect(names.size).toBeGreaterThan(1);
  });

  test('plan が style を明示していればそれを使う', () => {
    const picked = pickStyle({ identifier: 'GEN-17', style: 'ink-and-paper' });
    expect(picked.name).toBe('ink-and-paper');
  });

  test('知らない style 名は無視して決定論的に選ぶ', () => {
    const picked = pickStyle({ identifier: 'GEN-17', style: 'no-such-style' });
    expect(picked.name).toBe(pickStyle({ identifier: 'GEN-17' }).name);
  });

  test('識別子が無くても落ちない', () => {
    const picked = pickStyle({});
    expect(STYLE_PRESETS.some((s) => s.name === picked.name)).toBe(true);
    expect(Number.isInteger(picked.seed)).toBe(true);
  });

  test('シードは 32bit 正整数（モデルが弾かない範囲）', () => {
    for (let i = 0; i < 50; i++) {
      const { seed } = pickStyle({ identifier: `GEN-${i}` });
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThan(2_147_483_647);
    }
  });
});

describe('buildPrompt', () => {
  const style = STYLE_PRESETS[0].positive;

  test('シーンの内容が先、スタイルが後', () => {
    const p = buildPrompt('a quiet library at dusk', style, 2048);
    expect(p.startsWith('a quiet library at dusk')).toBe(true);
    expect(p).toContain('cinematic editorial photography');
  });

  test('上限を超えたらスタイル側から削る（内容を守る）', () => {
    const scene = 'a quiet library at dusk';
    const p = buildPrompt(scene, style, scene.length + 10);
    expect(p.length).toBeLessThanOrEqual(scene.length + 10);
    expect(p.startsWith(scene)).toBe(true);
  });

  test('シーンだけで上限を超える場合はシーンを切る', () => {
    const scene = 'x'.repeat(100);
    const p = buildPrompt(scene, style, 40);
    expect(p.length).toBe(40);
  });

  test('スタイルが空でも動く', () => {
    expect(buildPrompt('a cat', '', 2048)).toBe('a cat');
  });

  test('空入力でも落ちない', () => {
    expect(buildPrompt('', style, 2048).length).toBeGreaterThan(0);
    expect(buildPrompt(null, null, 2048)).toBe('');
  });
});
