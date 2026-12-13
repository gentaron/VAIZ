import { describe, expect, test } from 'bun:test';

import {
  charWidth,
  distributeCards,
  estimateMora,
  estimatePauses,
  estimateSeconds,
  MORA_PER_SEC,
  moraBudget,
  normalizeForTts,
  packLines,
  segmentJa,
  splitCaptionCards,
  textWidth,
  wrapByChar,
  wrapCaption,
} from '../scripts/video/lib/text.mjs';

import measured from './fixtures/tts-durations.json';

// text.mjs は「読める字幕」と「尺に収まるナレーション」の 2 つを担う。
// どちらも壊れてもエラーにならず、ただ品質が落ちる形で出てくるので、
// 境界をここで固定する。

describe('charWidth / textWidth', () => {
  test('半角 0.5 / 全角 1.0 で数える', () => {
    expect(charWidth('a')).toBe(0.5);
    expect(charWidth('1')).toBe(0.5);
    expect(charWidth('ｱ')).toBe(0.5); // 半角カタカナ
    expect(charWidth('あ')).toBe(1);
    expect(charWidth('漢')).toBe(1);
    expect(charWidth('、')).toBe(1);
    expect(textWidth('AI時代')).toBe(3); // 0.5*2 + 1*2
  });
});

describe('segmentJa', () => {
  test('文節に切る（語の途中では切らない）', () => {
    const p = segmentJa('AI時代に失われる集合的記憶とは何か');
    expect(p.length).toBeGreaterThan(1);
    expect(p.join('')).toBe('AI時代に失われる集合的記憶とは何か');
    // 「失われる」が分断されていないこと（文字数折りだと割れる位置）
    expect(p.some((x) => x.includes('失われる'))).toBe(true);
  });

  test('空入力は空配列（呼び出し側が長さで分岐できる）', () => {
    expect(segmentJa('')).toEqual([]);
    expect(segmentJa('   ')).toEqual([]);
    expect(segmentJa(null)).toEqual([]);
  });
});

describe('wrapCaption', () => {
  const sample = 'AI時代に失われる「集合的記憶」とは何か、わたしたちは考えます。';

  test('どの行も上限幅を超えない', () => {
    for (const max of [10, 12, 14, 17, 20]) {
      for (const line of wrapCaption(sample, max)) {
        expect(textWidth(line)).toBeLessThanOrEqual(max);
      }
    }
  });

  test('折り返しても文字が増減しない', () => {
    expect(wrapCaption(sample, 14).join('')).toBe(sample);
  });

  test('1 行に収まる文節を途中で割らない', () => {
    // 文字数折りでは「集合的記 / 憶」のように割れていた。
    const lines = wrapCaption(sample, 14);
    const phrases = segmentJa(sample).filter((p) => textWidth(p) <= 14);
    for (const p of phrases) {
      // どこかの 1 行の中に、その文節がそのまま入っている
      expect(lines.some((l) => l.includes(p))).toBe(true);
    }
  });

  test('1 文節が上限より長ければ文字単位に落ちる（詰まない）', () => {
    const long = 'シュレーディンガー方程式的非可換幾何学的解釈';
    const lines = wrapCaption(long, 8);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join('')).toBe(long);
    for (const l of lines) expect(textWidth(l)).toBeLessThanOrEqual(8);
  });

  test('空文字は空配列', () => {
    expect(wrapCaption('', 14)).toEqual([]);
  });
});

describe('packLines', () => {
  test('最終行だけが極端に短くなる組み方を避ける', () => {
    // 貪欲に詰めると ['ああああああ','いいいいいい','うう'] になり孤立行が出る。
    const units = ['ああああああ', 'いいいいいい', 'うう'];
    const lines = packLines(units, 12);
    expect(lines.length).toBe(2);
    expect(lines).toEqual(['ああああああ', 'いいいいいいうう']);
  });

  test('1 要素が上限を超えてもその要素だけで 1 行にして進む', () => {
    const lines = packLines(['あああああああああ', 'い'], 4);
    expect(lines[0]).toBe('あああああああああ');
    expect(lines.join('')).toBe('あああああああああい');
  });

  test('空配列は空配列', () => {
    expect(packLines([], 14)).toEqual([]);
  });
});

describe('wrapByChar の禁則処理', () => {
  test('行頭に句読点や閉じ括弧を置かない', () => {
    const lines = wrapByChar('これはテストです。そして、次の文。', 8);
    for (const l of lines) expect('、。）」'.includes(l[0])).toBe(false);
  });

  test('行末に開き括弧を置かない', () => {
    const lines = wrapByChar('あいうえおかき「重要」です', 8);
    for (const l of lines) expect('「（'.includes(l[l.length - 1])).toBe(false);
  });
});

describe('estimateMora', () => {
  test('拗音は直前と合わせて 1 モーラ（自身は 0）', () => {
    expect(estimateMora('きゃ')).toBe(1);
    expect(estimateMora('きゃく')).toBe(2);
  });

  test('促音・撥音・長音はそれぞれ 1 モーラ', () => {
    expect(estimateMora('あっ')).toBe(2);
    expect(estimateMora('あん')).toBe(2);
    expect(estimateMora('あー')).toBe(2);
  });

  test('頭字語は 1 文字ずつ読まれる分だけ重い', () => {
    // AI → エーアイ（4 モーラ）に近い重み。単語 linear は軽い。
    expect(estimateMora('AI')).toBeGreaterThan(estimateMora('ai'));
    expect(estimateMora('linear')).toBeLessThan(estimateMora('LINEAR'));
  });

  test('記号と空白はモーラを持たない', () => {
    expect(estimateMora('、。 ・')).toBe(0);
  });

  test('空入力でも落ちない', () => {
    expect(estimateMora('')).toBe(0);
    expect(estimateMora(null)).toBe(0);
  });
});

describe('estimatePauses', () => {
  test('句読点ごとの無音を足す', () => {
    expect(estimatePauses('あ、い。')).toBeCloseTo(0.18 + 0.35, 5);
    expect(estimatePauses('ああ')).toBe(0);
  });
});

describe('estimateSeconds — edge-tts の実測に対する精度', () => {
  // tests/fixtures/tts-durations.json は edge-tts ja-JP-NanamiNeural (+0%) に
  // 実際に 10 文を通して測った WAV の実尺。MORA_PER_SEC と漢字重みは
  // このデータから当てた。係数や重み付けを触ってここが外れたら、
  // 「尺に収まるナレーション」の前提が崩れている。
  test('10 文すべてで相対誤差 15% 以内', () => {
    for (const row of measured) {
      const est = estimateSeconds(row.text);
      const rel = Math.abs(est - row.dur) / row.dur;
      expect(rel).toBeLessThan(0.15);
    }
  });

  test('全体では 10% 以内に収まる', () => {
    const totalEst = measured.reduce((s, r) => s + estimateSeconds(r.text), 0);
    const totalAct = measured.reduce((s, r) => s + r.dur, 0);
    expect(Math.abs(totalEst - totalAct) / totalAct).toBeLessThan(0.1);
  });

  test('長い文のほうが長く見積もられる（単調性）', () => {
    expect(estimateSeconds('あいうえお')).toBeLessThan(estimateSeconds('あいうえおかきくけこ'));
  });
});

describe('moraBudget', () => {
  test('秒数からモーラ上限を出す', () => {
    expect(moraBudget(7)).toBe(Math.round(7 * MORA_PER_SEC));
    expect(moraBudget(0)).toBe(0);
  });
});

describe('normalizeForTts', () => {
  test('Markdown の装飾を落とす（読み上げられないように）', () => {
    expect(normalizeForTts('**重要**な`コード`です')).toBe('重要なコードです');
    expect(normalizeForTts('## 見出し')).toBe('見出し');
    expect(normalizeForTts('- 箇条書き')).toBe('箇条書き');
  });

  test('リンクは文字だけ残し、裸の URL は落とす', () => {
    expect(normalizeForTts('[記事](https://example.com/a)を読む')).toBe('記事を読む');
    expect(normalizeForTts('詳細は https://example.com/x まで')).toBe('詳細は まで');
  });

  test('誤読が確実な記号を読みに置き換える', () => {
    expect(normalizeForTts('30%増')).toBe('30パーセント増');
    expect(normalizeForTts('AとB')).toBe('AとB');
    expect(normalizeForTts('A&B')).toBe('AとB');
    expect(normalizeForTts('1～3年')).toBe('1から3年');
  });

  test('空白を 1 つに潰して前後を落とす', () => {
    expect(normalizeForTts('  あ   い  ')).toBe('あ い');
  });

  test('空入力でも落ちない', () => {
    expect(normalizeForTts('')).toBe('');
    expect(normalizeForTts(null)).toBe('');
  });
});

describe('splitCaptionCards', () => {
  // 1 シーン全文を 1 枚で出すと、読ませる速度が «6 秒で 40 文字» になる。
  // 実機（スマホ・片手・音声オフ）では読み切れないので、カードに割る。

  test('文末でカードを切る（文をまたがない）', () => {
    const cards = splitCaptionCards('読者は気づきません。気づくのは引用の不在です。', 11, 2);
    expect(cards.length).toBe(2);
    expect(cards[0].join('')).toBe('読者は気づきません。');
  });

  test('どのカードも行数と行幅の上限を守る', () => {
    const text = 'AI時代に失われる「集合的記憶」とは何か、わたしたちは静かに考えます。';
    for (const card of splitCaptionCards(text, 11, 2)) {
      expect(card.length).toBeLessThanOrEqual(2);
      for (const line of card) expect(textWidth(line)).toBeLessThanOrEqual(11);
    }
  });

  test('割っても文字は 1 つも失われない', () => {
    const text = 'AI時代に失われる「集合的記憶」とは何か、わたしたちは静かに考えます。';
    expect(splitCaptionCards(text, 11, 2).flat().join('')).toBe(text);
  });

  test('短い文は 1 枚のまま', () => {
    expect(splitCaptionCards('短い文です。', 11, 2)).toHaveLength(1);
  });

  test('空入力は空配列', () => {
    expect(splitCaptionCards('', 11, 2)).toEqual([]);
    expect(splitCaptionCards(null, 11, 2)).toEqual([]);
  });
});

describe('distributeCards', () => {
  const cards = splitCaptionCards('読者は気づきません。気づくのは引用の不在です。', 11, 2);

  test('シーンの区間をちょうど埋める（穴も重なりも作らない）', () => {
    const timed = distributeCards(cards, 10, 6);
    expect(timed[0].start).toBe(10);
    expect(timed.at(-1).end).toBeCloseTo(16, 9);
    for (let i = 1; i < timed.length; i++) {
      expect(timed[i].start).toBeCloseTo(timed[i - 1].end, 9);
    }
  });

  test('長いカードほど長く出る（モーラ比で配る）', () => {
    const timed = distributeCards(cards, 0, 6);
    const dur = timed.map((c) => c.end - c.start);
    // 「気づくのは引用の不在です。」のほうが長い
    expect(dur[1]).toBeGreaterThan(dur[0]);
  });

  test('カードが 1 枚ならシーン全体を占める', () => {
    const one = distributeCards([['短い文です。']], 3, 5);
    expect(one).toHaveLength(1);
    expect(one[0].start).toBe(3);
    expect(one[0].end).toBe(8);
  });

  test('空なら空', () => {
    expect(distributeCards([], 0, 5)).toEqual([]);
  });
});
