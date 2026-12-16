import { describe, expect, test } from 'bun:test';

import {
  assTime,
  buildASS,
  buildTimeline,
  concatXfade,
  escapeAssText,
  FONT_SIZE,
  kenBurnsExpr,
  MAX_CAPTION_LINES,
  MAX_LINE_WIDTH,
  MIN_CARD_SECONDS,
  sceneVideoChain,
  finalVideoFilter,
  finishFilter,
  SUB_MARGIN_V,
  XFADE_DUR,
} from '../scripts/video/lib/ffgraph.mjs';
import { splitCaptionCards, textWidth } from '../scripts/video/lib/text.mjs';

// ffgraph.mjs は ffmpeg の filter_complex と ASS 字幕を文字列で組み立てる。
// ここが壊れても ffmpeg はたいてい成功するので、エラーではなく
// 「見た目が微妙に違う動画」として出てくる。だから文字列の形を固定する。

describe('buildTimeline', () => {
  // PADDING=0.3 (前後の無音), XFADE_DUR (シーン間の重なり) は定数から引く
  const timing = [
    { index: 0, duration: 5 },
    { index: 1, duration: 4 },
    { index: 2, duration: 6 },
  ];

  test('クリップ長 = 実測音声長 + 前後 0.3s の無音', () => {
    const { scenes } = buildTimeline(timing);
    expect(scenes[0].clipDur).toBeCloseTo(5.6, 6);
    expect(scenes[1].clipDur).toBeCloseTo(4.6, 6);
    expect(scenes[2].clipDur).toBeCloseTo(6.6, 6);
  });

  test('次のクリップは xfade のぶんだけ前に食い込む', () => {
    const { scenes } = buildTimeline(timing);
    expect(scenes[0].clipStart).toBeCloseTo(0, 6);
    expect(scenes[1].clipStart).toBeCloseTo(5.6 - XFADE_DUR, 6);
    expect(scenes[2].clipStart).toBeCloseTo(5.6 - XFADE_DUR + 4.6 - XFADE_DUR, 6);
  });

  test('音声はクリップ内で 0.3s 遅れて始まり、実測長ぶん鳴る', () => {
    const { scenes } = buildTimeline(timing);
    for (const [i, s] of scenes.entries()) {
      expect(s.audioStart).toBeCloseTo(s.clipStart + 0.3, 6);
      expect(s.audioEnd - s.audioStart).toBeCloseTo(timing[i].duration, 6);
      // 音声がクリップの外にはみ出さないこと
      expect(s.audioEnd).toBeLessThanOrEqual(s.clipStart + s.clipDur + 1e-9);
    }
  });

  test('総尺は最後のクリップの終端', () => {
    const { total } = buildTimeline(timing);
    expect(total).toBeCloseTo(5.6 - XFADE_DUR + 4.6 - XFADE_DUR + 6.6, 6);
  });

  test('シーンが 1 本でも総尺が出る', () => {
    const { scenes, total } = buildTimeline([{ index: 0, duration: 7 }]);
    expect(scenes).toHaveLength(1);
    expect(total).toBeCloseTo(7.6, 6);
  });

  test('index は timing の値をそのまま引き継ぐ', () => {
    const { scenes } = buildTimeline(timing);
    expect(scenes.map((s) => s.index)).toEqual([0, 1, 2]);
  });

  test('音声の再生位置は単調増加する（順序が入れ替わらない）', () => {
    const { scenes } = buildTimeline(timing);
    for (let i = 1; i < scenes.length; i++) {
      expect(scenes[i].audioStart).toBeGreaterThan(scenes[i - 1].audioStart);
    }
  });
});

describe('assTime', () => {
  test('ASS の h:mm:ss.cc 形式', () => {
    expect(assTime(0)).toBe('0:00:00.00');
    expect(assTime(5.5)).toBe('0:00:05.50');
    expect(assTime(65.43)).toBe('0:01:05.43');
    expect(assTime(3661.5)).toBe('1:01:01.50');
  });

  test('分と秒はゼロ埋めされる（libass が読めない形にならない）', () => {
    expect(assTime(9)).toBe('0:00:09.00');
    expect(assTime(69)).toBe('0:01:09.00');
  });

  test('センチ秒は切り捨て', () => {
    expect(assTime(1.999)).toBe('0:00:01.99');
  });
});

describe('escapeAssText', () => {
  test('制御文字になる \\ と {} を無害化する', () => {
    // これを外すと、ナレーションに { が入った瞬間に
    // 以降の字幕が override ブロックとして食われて消える。
    expect(escapeAssText('a\\b')).toBe('a＼b');
    expect(escapeAssText('{fade}')).toBe('(fade)');
  });

  test('連続する空白を 1 つに畳んで前後を落とす', () => {
    expect(escapeAssText('  a   b\n\nc  ')).toBe('a b c');
  });

  test('日本語はそのまま通す', () => {
    expect(escapeAssText('量子幾何学で市場を見る')).toBe('量子幾何学で市場を見る');
  });

  test('エスケープ後に制御文字が残らない', () => {
    const out = escapeAssText('{\\pos(0,0)}危険な\\N入力{');
    expect(out).not.toContain('\\');
    expect(out).not.toContain('{');
    expect(out).not.toContain('}');
  });
});

describe('kenBurnsExpr', () => {
  test('偶数シーンはズームイン、奇数シーンはズームアウト', () => {
    expect(kenBurnsExpr(0, 30)).toBe('1+0.1800*on/29');
    expect(kenBurnsExpr(1, 30)).toBe('1.18-0.1800*on/29');
    expect(kenBurnsExpr(2, 30)).toBe('1+0.1800*on/29');
  });

  test('フレーム数が 1 以下でもゼロ除算にならない', () => {
    // span = max(frames-1, 1)。ここが 0 になると ffmpeg のフィルタが
    // NaN を吐いて、映像が真っ黒のまま成功扱いで通る。
    expect(kenBurnsExpr(0, 1)).toBe('1+0.1800*on/1');
    expect(kenBurnsExpr(0, 0)).toBe('1+0.1800*on/1');
  });

  test('ズーム倍率が最初のフレームで 1.0、最後で 1.18 になる', () => {
    // ffmpeg の zoompan は on (出力フレーム番号) の式として評価する。
    // 式を Function で実際に評価して、両端の倍率を確認する。
    const frames = 61;
    const span = frames - 1;
    const zoomAt = (i, on) =>
      // biome-ignore lint: テスト内でのみ、ffmpeg と同じ式を評価する
      new Function('on', `return ${kenBurnsExpr(i, frames)}`)(on);

    expect(zoomAt(0, 0)).toBeCloseTo(1, 6); // ズームイン開始
    expect(zoomAt(0, span)).toBeCloseTo(1.18, 6); // ズームイン終了
    expect(zoomAt(1, 0)).toBeCloseTo(1.18, 6); // ズームアウト開始
    expect(zoomAt(1, span)).toBeCloseTo(1, 6); // ズームアウト終了
  });
});

describe('buildASS', () => {
  const plan = {
    scenes: [
      { narration: '一つ目のナレーションです。', image_prompt: 'x', seconds: 5 },
      { narration: '二つ目のナレーションです。', image_prompt: 'y', seconds: 4 },
    ],
  };
  const timeline = buildTimeline([
    { index: 0, duration: 5 },
    { index: 1, duration: 4 },
  ]);

  test('カードごとに Dialogue 行を出す（シーンごとではない）', () => {
    const { text: ass } = buildASS(plan, timeline);
    const dialogues = ass.split('\n').filter((l) => l.startsWith('Dialogue:'));
    const cards = plan.scenes.reduce(
      (n, sc) => n + splitCaptionCards(sc.narration, MAX_LINE_WIDTH, MAX_CAPTION_LINES).length,
      0,
    );
    expect(dialogues).toHaveLength(cards);
    expect(dialogues.length).toBeGreaterThanOrEqual(plan.scenes.length);
  });

  test('縦型 1080x1920 の解像度を宣言する', () => {
    const { text: ass } = buildASS(plan, timeline);
    expect(ass).toContain('PlayResX: 1080');
    expect(ass).toContain('PlayResY: 1920');
  });

  test('カードはシーンの音声区間を過不足なく埋める', () => {
    // 先頭カードは音声開始と同時に出て、末尾カードは音声終了で消える。
    // 間に穴や重なりがあると «字幕が消えている時間» が生まれる。
    const { text: ass } = buildASS(plan, timeline);
    const rows = ass
      .split('\n')
      .filter((l) => l.startsWith('Dialogue:'))
      .map((l) => l.split(',').slice(1, 3));
    expect(rows[0][0]).toBe(assTime(timeline.scenes[0].audioStart));
    expect(rows.at(-1)[1]).toBe(assTime(timeline.scenes.at(-1).audioEnd));
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i][0] >= rows[i - 1][1]).toBe(true);
    }
  });

  test('長いナレーションは \\N で改行される', () => {
    const long = {
      scenes: [
        {
          narration: 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめも',
          image_prompt: 'x',
          seconds: 5,
        },
      ],
    };
    const { text: ass } = buildASS(long, buildTimeline([{ index: 0, duration: 5 }]));
    const dialogues = ass.split('\n').filter((l) => l.startsWith('Dialogue:'));
    expect(dialogues.length).toBeGreaterThan(1);
  });

  test('ナレーションの制御文字は Dialogue 行に漏れない', () => {
    const risky = {
      scenes: [{ narration: '{\\pos(500,500)}偽装した字幕', image_prompt: 'x', seconds: 5 }],
    };
    const { text: ass } = buildASS(risky, buildTimeline([{ index: 0, duration: 5 }]));
    const dialogue = ass.split('\n').find((l) => l.startsWith('Dialogue:'));
    // \N (自前の改行) 以外の制御シーケンスが残っていないこと
    expect(dialogue.replace(/\\N/g, '')).not.toContain('\\');
    expect(dialogue).not.toContain('{');
  });
});

describe('sceneVideoChain', () => {
  // ffmpeg は壊れたグラフでもしばしば «成功» し、真っ黒な動画を返す。
  // だから形で縛る。

  // #33 の回帰防止。画像モデルが返す JPEG はフルレンジ (pc) で来る。
  // 変換はグラフの «最後» でやる。各シーンの先頭でやっても、途中の
  // zoompan が内部の拡大縮小でフルレンジへ戻してしまう（実測: 0-247）。
  test('色の範囲の変換は zoompan のあと、最終段で掛かる', () => {
    const f = finalVideoFilter('subtitles.ass');
    // 3 つが揃ってはじめて効く:
    //   format=yuv420p が先 / setrange=pc で入力を明示 / setrange=tv で旗を立て直す
    expect(f).toContain(
      'format=yuv420p,setrange=pc,scale=in_range=pc:out_range=tv,setrange=tv',
    );
    // 字幕より «あと»。先に掛けると焼いた白まで二重に圧縮される。
    expect(f.indexOf('ass=')).toBeLessThan(f.indexOf('out_range=tv'));
    expect(f).toContain('setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709');
  });

  test('シーンのチェーンは範囲の変換を持たない（最終段に一本化した）', () => {
    for (const vertical of [true, false]) {
      for (const chain of sceneVideoChain({ index: 0, frames: 150, vertical })) {
        expect(chain).not.toContain('out_range=tv');
        expect(chain).not.toContain('setrange=');
      }
    }
  });

  test('縦の画は全面に使う（ぼかし帯を足さない）', () => {
    const chains = sceneVideoChain({ index: 0, frames: 150, vertical: true });
    expect(chains).toHaveLength(1);
    expect(chains[0]).toContain('crop=2160:3840');
    expect(chains[0]).not.toContain('gblur');
    expect(chains[0]).not.toContain('overlay');
  });

  test('正方形の画はぼかした自分を背景に敷いて中央に置く', () => {
    const chains = sceneVideoChain({ index: 0, frames: 150, vertical: false });
    const joined = chains.join(';');
    expect(joined).toContain('gblur');
    expect(joined).toContain('overlay=(W-w)/2:(H-h)/2');
    // 引き伸ばして歪めないこと
    expect(joined).toContain('force_original_aspect_ratio=decrease');
  });

  test('どちらも 1080x1920 / yuv420p / 共通タイムベースで出す（xfade の前提）', () => {
    for (const vertical of [true, false]) {
      const last = sceneVideoChain({ index: 3, frames: 90, vertical }).at(-1);
      expect(last).toContain('s=1080x1920');
      expect(last).toContain('format=yuv420p');
      expect(last).toContain('setsar=1');
      expect(last).toContain('settb=AVTB');
      expect(last.endsWith('[v3]')).toBe(true);
    }
  });

  test('ラベルがシーン番号ごとに独立している（名前が衝突しない）', () => {
    const a = sceneVideoChain({ index: 0, frames: 60, vertical: false }).join(';');
    const b = sceneVideoChain({ index: 1, frames: 60, vertical: false }).join(';');
    for (const label of ['bg', 'fg', 'bgv', 'fgv', 'v']) {
      expect(a).toContain(`[${label}0]`);
      expect(b).toContain(`[${label}1]`);
      expect(a).not.toContain(`[${label}1]`);
    }
  });
});

describe('concatXfade', () => {
  const timeline = buildTimeline([
    { index: 0, duration: 5 },
    { index: 1, duration: 4 },
    { index: 2, duration: 6 },
  ]);

  test('シーンが 1 本なら繋がず、そのラベルを返す', () => {
    const one = buildTimeline([{ index: 0, duration: 5 }]);
    expect(concatXfade(one)).toEqual({ chains: [], label: '[v0]' });
  });

  test('N シーンを N-1 回の xfade で繋ぐ', () => {
    const { chains, label } = concatXfade(timeline);
    expect(chains).toHaveLength(2);
    expect(label).toBe('[vcat]');
    expect(chains.at(-1).endsWith('[vcat]')).toBe(true);
  });

  test('xfade の offset は timeline の clipStart と一致する', () => {
    // ここがずれると «音声と映像の切り替わりが合わない» 動画になる。
    // エラーにはならないので、数式で縛っておく。
    const { chains } = concatXfade(timeline);
    expect(chains[0]).toContain(`offset=${timeline.scenes[1].clipStart.toFixed(3)}`);
    expect(chains[1]).toContain(`offset=${timeline.scenes[2].clipStart.toFixed(3)}`);
  });

  test('全シーンで同じトランジションを使う（寄せ集めに見せない）', () => {
    const { chains } = concatXfade(timeline);
    for (const c of chains) expect(c).toContain('transition=fade');
  });

  test('前段の出力が次段の入力になっている', () => {
    const { chains } = concatXfade(timeline);
    expect(chains[0].startsWith('[v0][v1]')).toBe(true);
    expect(chains[1].startsWith('[x1][v2]')).toBe(true);
  });
});

describe('字幕の安全域', () => {
  test('下マージンがプラットフォーム UI（最大 380px）より上にある', () => {
    // TikTok のキャプション + ボタン列が約 380px、Reels が約 320px、
    // Shorts が約 200px を覆う。ここが小さいと字幕が隠れる。
    expect(SUB_MARGIN_V).toBeGreaterThan(380);
  });

  test('1 行の上限文字数が実際の描画幅に収まる', () => {
    // 使える幅 = 1080 - 72*2 = 936px、全角 1 文字 ≒ FONT_SIZE px。
    expect(MAX_LINE_WIDTH * FONT_SIZE).toBeLessThanOrEqual(1080 - 72 * 2);
  });

  test('字幕スタイルが縦型の解像度と 709 を宣言する', () => {
    const { text } = buildASS(
      { scenes: [{ narration: 'テスト' }] },
      buildTimeline([{ index: 0, duration: 3 }]),
    );
    expect(text).toContain('PlayResY: 1920');
    expect(text).toContain('YCbCr Matrix: TV.709');
    expect(text).toContain(`,${SUB_MARGIN_V},1`);
  });

  test('尺に対して詰め込みすぎたら警告する（読む前に消える字幕）', () => {
    const long = 'あ'.repeat(120);
    const { warnings } = buildASS(
      { scenes: [{ narration: long }] },
      buildTimeline([{ index: 0, duration: 4 }]),
    );
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain('scene 0');
  });

  test('どのカードも最低表示時間を満たせば警告は出ない', () => {
    const { warnings } = buildASS(
      { scenes: [{ narration: 'AI時代に失われる記憶とは。' }] },
      buildTimeline([{ index: 0, duration: 6 }]),
    );
    expect(warnings).toEqual([]);
  });

  test('MIN_CARD_SECONDS は «一目で読める» 下限として 0.8s 以上', () => {
    expect(MIN_CARD_SECONDS).toBeGreaterThanOrEqual(0.8);
  });

  test('収まるナレーションでは警告が出ない', () => {
    const { warnings, text } = buildASS(
      { scenes: [{ narration: 'AI時代に失われる集合的記憶とは何か。' }] },
      buildTimeline([{ index: 0, duration: 8 }]),
    );
    expect(warnings).toEqual([]);
    for (const dialogue of text.split('\n').filter((l) => l.startsWith('Dialogue:'))) {
      const lines = dialogue.split(',,').at(-1).split('\\N');
      expect(lines.length).toBeLessThanOrEqual(MAX_CAPTION_LINES);
      for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(MAX_LINE_WIDTH);
    }
  });
});

describe('finishFilter / finalVideoFilter の仕上げ', () => {
  test('既定では仕上げを入れない（従来のチェーンのまま）', () => {
    expect(finalVideoFilter('subtitles.ass').startsWith('ass=')).toBe(true);
  });

  test('仕上げは字幕の «前» に掛かる（文字に粒子やビネットが乗らない）', () => {
    const f = finalVideoFilter('subtitles.ass', { finish: true });
    const ass = f.indexOf('ass=');
    for (const name of ['deband=', 'vignette=', 'noise=']) {
      expect(f.indexOf(name)).toBeGreaterThanOrEqual(0);
      expect(f.indexOf(name)).toBeLessThan(ass);
    }
  });

  test('粒子は輝度だけ・時間方向（色ノイズにしない）', () => {
    expect(finishFilter(4)).toContain('noise=c0s=4:c0f=t+u');
    expect(finishFilter(4)).not.toContain('allf');
  });

  test('粒子 0 なら noise を入れない。強すぎる値は 10 に丸める', () => {
    expect(finishFilter(0)).not.toContain('noise');
    expect(finishFilter(99)).toContain('c0s=10');
    expect(finishFilter(-3)).not.toContain('noise');
  });

  test('仕上げのあとも範囲と色空間の確定は最後に来る', () => {
    const f = finalVideoFilter('subtitles.ass', { finish: true });
    expect(f.endsWith('colorspace=bt709')).toBe(true);
  });
});
