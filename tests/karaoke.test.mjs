import { describe, expect, test } from 'bun:test';

import { assTime, buildASS, buildTimeline, KARAOKE_SUNG } from '../scripts/video/lib/ffgraph.mjs';
import { alignCardsToWords, karaokeText } from '../scripts/video/lib/text.mjs';

// edge-tts の WordBoundary（実測の発話時刻）で字幕とカラオケを合わせる。
// 推定配分は数百 ms ずれうるので、実測があれば必ずそちらに乗る。

const words = [
  { text: '毎朝', start: 0.1, end: 0.5 },
  { text: '五分', start: 0.6, end: 1.0 },
  { text: 'だけ', start: 1.0, end: 1.3 },
  { text: '書く', start: 1.6, end: 2.0 },
];

describe('alignCardsToWords', () => {
  test('文字が一致すれば語ごとの区間を返す', () => {
    const cards = alignCardsToWords([['毎朝、五分だけ書く。']], words, 10, 3);
    expect(cards).not.toBeNull();
    const [c] = cards;
    expect(c.start).toBe(10);
    expect(c.end).toBe(13);
    expect(c.segments.map((s) => s.text)).toEqual(['毎朝、', '五分', 'だけ', '書く。']);
    expect(c.segments[0].start).toBeCloseTo(10.1, 6);
    expect(c.segments[3].start).toBeCloseTo(11.6, 6);
  });

  test('塗りは発音している間だけ（息継ぎでは止まる）', () => {
    const [c] = alignCardsToWords([['毎朝、五分だけ書く。']], words, 0, 3);
    // 「だけ」は 1.3 で発音終了。次の語は 1.6 から → 1.3 で塗り終わる
    expect(c.segments[2].end).toBeCloseTo(1.3, 6);
    for (const s of c.segments) expect(s.end).toBeGreaterThanOrEqual(s.start);
  });

  test('2 枚目以降は «最初の文字を言う少し前» に出る（単調）', () => {
    const cards = alignCardsToWords([['毎朝、五分'], ['だけ書く。']], words, 0, 3, { lead: 0.08 });
    expect(cards[0].start).toBe(0);
    expect(cards[1].start).toBeCloseTo(1.0 - 0.08, 6);
    expect(cards[0].end).toBe(cards[1].start);
    expect(cards[1].end).toBe(3);
  });

  test('行の境目は \\N で残る', () => {
    const [c] = alignCardsToWords([['毎朝、五分', 'だけ書く。']], words, 0, 3);
    expect(c.segments.map((s) => s.text).join('')).toBe('毎朝、五分\\Nだけ書く。');
  });

  test('文字が合わなければ null（推定配分に戻す合図）', () => {
    expect(alignCardsToWords([['毎朝、十分だけ書く。']], words, 0, 3)).toBeNull();
    expect(alignCardsToWords([['毎朝']], words, 0, 3)).toBeNull();
    expect(alignCardsToWords([['毎朝']], [], 0, 3)).toBeNull();
  });

  test('全角・半角や大文字小文字の差は無視する（NFKC）', () => {
    const w = [
      { text: 'ai', start: 0, end: 0.3 },
      { text: '1', start: 0.3, end: 0.5 },
    ];
    expect(alignCardsToWords([['ＡＩ１']], w, 0, 1)).not.toBeNull();
  });
});

describe('karaokeText', () => {
  test('発話前は空の \\k で待ち、語は \\kf で塗る（centisecond）', () => {
    const card = {
      start: 1,
      segments: [
        { text: '毎朝', start: 1.2, end: 1.5 },
        { text: '書く', start: 1.8, end: 2.0 },
      ],
    };
    expect(karaokeText(card)).toBe('{\\k20}{\\kf30}毎朝{\\k30}{\\kf20}書く');
  });

  test('合計は最後の語の終わりまでの長さと一致（端数が積もらない）', () => {
    const segs = Array.from({ length: 7 }, (_, i) => ({ text: 'あ', start: i * 0.333, end: i * 0.333 + 0.333 }));
    const out = karaokeText({ start: 0, segments: segs });
    const total = [...out.matchAll(/\\kf?(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0);
    expect(total).toBe(Math.round(6 * 0.333 * 100 + 0.333 * 100));
  });
});

describe('buildASS + 実測', () => {
  const plan = { scenes: [{ narration: '毎朝、五分だけ書く。', image_prompt: 'x', seconds: 3 }] };
  const timeline = buildTimeline([{ index: 0, duration: 3 }]);

  test('実測があればカラオケの Dialogue を出す', () => {
    const { text, aligned } = buildASS(plan, timeline, { words: [words] });
    expect(aligned).toBe(1);
    expect(text).toContain(`Style: Karaoke`);
    expect(text).toContain(KARAOKE_SUNG);
    const d = text.split('\n').filter((l) => l.startsWith('Dialogue:'));
    expect(d.every((l) => l.includes(',Karaoke,'))).toBe(true);
    expect(d[0]).toContain('{\\kf');
    expect(d[0].split(',')[1]).toBe(assTime(timeline.scenes[0].audioStart));
  });

  test('karaoke: false なら時刻は実測、見た目は従来の字幕', () => {
    const { text, aligned } = buildASS(plan, timeline, { words: [words], karaoke: false });
    expect(aligned).toBe(1);
    const d = text.split('\n').filter((l) => l.startsWith('Dialogue:'));
    expect(d.every((l) => l.includes(',Default,'))).toBe(true);
    expect(d.join('')).not.toContain('\\kf');
  });

  test('実測が無い・合わないシーンは推定配分に戻る', () => {
    const none = buildASS(plan, timeline);
    expect(none.aligned).toBe(0);
    const wrong = buildASS(plan, timeline, { words: [[{ text: '別の文', start: 0, end: 1 }]] });
    expect(wrong.aligned).toBe(0);
    expect(wrong.text).not.toContain('\\kf');
  });
});
