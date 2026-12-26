import { describe, expect, test } from 'bun:test';

import { better, judge, parseVerdict, repairPrompt, repairSeed } from '../scripts/video/lib/vision-check.mjs';
import { checkCaptions, summarizeImageChecks } from '../scripts/video/lib/qa.mjs';

// 視覚モデルの返答は «だいたい JSON»。読めないときは止めずに通す（fail-open）。

describe('parseVerdict', () => {
  test('前後の文章や ``` があっても読む', () => {
    const v = parseVerdict('Sure!\n```json\n{"text":true,"watermark":false,"deformed":"no","score":7,"reason":"sign"}\n```');
    expect(v).toEqual({ text: true, watermark: false, deformed: false, score: 7, reason: 'sign' });
  });

  test('点は 1〜10 に丸める', () => {
    expect(parseVerdict({ score: 42 }).score).toBe(10);
    expect(parseVerdict({ score: -3 }).score).toBe(1);
  });

  test('読めなければ null', () => {
    expect(parseVerdict('no json here')).toBeNull();
    expect(parseVerdict('{broken')).toBeNull();
    expect(parseVerdict({ text: true })).toBeNull(); // score が無い
    expect(parseVerdict(null)).toBeNull();
  });
});

describe('judge / better', () => {
  const ok = { text: false, watermark: false, deformed: false, score: 8, reason: '' };

  test('問題を列挙する', () => {
    expect(judge(ok)).toEqual({ pass: true, issues: [] });
    expect(judge({ ...ok, text: true, score: 3 }).issues).toEqual(['text', 'score 3 < 5']);
  });

  test('検品できなかった画は止めない', () => {
    expect(judge(null).pass).toBe(true);
  });

  test('問題が少ない方、同数なら点の高い方。引き分けは元の画', () => {
    expect(better({ ...ok, text: true }, ok)).toBe('b');
    expect(better(ok, { ...ok, text: true, score: 10 })).toBe('a');
    expect(better({ ...ok, score: 6 }, { ...ok, score: 9 })).toBe('b');
    expect(better(ok, ok)).toBe('a');
  });
});

describe('repairSeed / repairPrompt', () => {
  test('シードはずれて、32bit に収まる', () => {
    expect(repairSeed(1, 0)).not.toBe(1);
    expect(repairSeed(2_147_483_646, 5)).toBeLessThan(2_147_483_647);
    expect(repairSeed(1, 0)).not.toBe(repairSeed(1, 1));
  });

  test('見つかった問題を «避けるもの» として足す', () => {
    expect(repairPrompt('a cat', ['text'])).toContain('no text');
    expect(repairPrompt('a cat', ['watermark', 'deformed'])).toMatch(/watermark.*anatomically/);
    expect(repairPrompt('a cat', ['score 3 < 5'])).toContain('composition');
    expect(repairPrompt('a cat', []).startsWith('a cat. ')).toBe(true);
  });
});

describe('summarizeImageChecks', () => {
  test('検品・描き直し・残った問題を数え、残りは warn にする', () => {
    const s = summarizeImageChecks({
      images: [
        { index: 0, check: { score: 8, issues: [], repaired: true } },
        { index: 1, check: { score: 4, issues: ['score 4 < 5'], repaired: false } },
        { index: 2, check: { score: null, issues: [], repaired: false } },
        { index: 3 },
      ],
    });
    expect(s.checked).toBe(2);
    expect(s.repaired).toBe(1);
    expect(s.flagged).toBe(1);
    expect(s.findings).toHaveLength(1);
    expect(s.findings[0].level).toBe('warn');
    expect(s.findings[0].detail).toContain('scene 1');
  });

  test('manifest が無くても落ちない', () => {
    expect(summarizeImageChecks(null)).toEqual({ checked: 0, repaired: 0, flagged: 0, findings: [] });
  });
});

describe('checkCaptions とカラオケのタグ', () => {
  test('{\\kf..} などのタグは幅に数えない', () => {
    const tags = Array.from({ length: 8 }, () => '{\\kf30}あ').join('');
    const ass = [
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      `Dialogue: 0,0:00:00.00,0:00:03.00,Karaoke,,0,0,0,,{\\fad(60,0)}${tags}`,
    ].join('\n');
    expect(checkCaptions(ass).filter((f) => f.level === 'error')).toHaveLength(0);
  });
});
