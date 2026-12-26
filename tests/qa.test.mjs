import { describe, expect, test } from 'bun:test';

import {
  checkAudioStream,
  checkCaptions,
  checkDuration,
  checkLoudness,
  checkSignal,
  checkVideoStream,
  evalRational,
  formatReport,
  MAX_BLACK_SECONDS,
  parseAssTime,
  parseBlackdetect,
  parseVolumedetect,
  SILENCE_DB,
  summarizeMotion,
} from '../scripts/video/lib/qa.mjs';

// 品質ゲートは «壊れた出力を公開前に止める» ための段。
// ここが甘いと、真っ黒や無音の動画が «成功» として Linear に届く。
// 逆に厳しすぎると、毎日ゲートで止まって 1 本も出なくなる。
// だから「通すべきものを通し、止めるべきものを止める」を両方固定する。

const want = { width: 1080, height: 1920, fps: 30 };
const goodVideo = {
  width: 1080,
  height: 1920,
  pix_fmt: 'yuv420p',
  r_frame_rate: '30/1',
  color_primaries: 'bt709',
  color_transfer: 'bt709',
  color_space: 'bt709',
};
const goodAudio = { codec_name: 'aac', sample_rate: '48000', channels: 2 };

const errors = (f) => f.filter((x) => x.level === 'error');
const warns = (f) => f.filter((x) => x.level === 'warn');

describe('checkVideoStream', () => {
  test('正しい出力は何も言わない', () => {
    expect(checkVideoStream(goodVideo, want)).toEqual([]);
  });

  test('映像が無ければ error', () => {
    expect(errors(checkVideoStream(undefined, want))).toHaveLength(1);
  });

  test('解像度が違えば error（横動画として扱われてしまう）', () => {
    const f = checkVideoStream({ ...goodVideo, width: 1920, height: 1080 }, want);
    expect(errors(f)[0].check).toBe('resolution');
  });

  test('yuv420p 以外は error（再生できない端末がある）', () => {
    const f = checkVideoStream({ ...goodVideo, pix_fmt: 'yuv444p' }, want);
    expect(errors(f).some((x) => x.check === 'pix_fmt')).toBe(true);
  });

  test('fps が違えば error', () => {
    const f = checkVideoStream({ ...goodVideo, r_frame_rate: '25/1' }, want);
    expect(errors(f).some((x) => x.check === 'fps')).toBe(true);
  });

  test('色の申告が無いのは warn（止めるほどではないが黙らない）', () => {
    const f = checkVideoStream({ ...goodVideo, color_primaries: undefined }, want);
    expect(errors(f)).toHaveLength(0);
    expect(warns(f).some((x) => x.check === 'color_primaries')).toBe(true);
  });
});

describe('checkAudioStream', () => {
  test('正しい音声は何も言わない', () => {
    expect(checkAudioStream(goodAudio)).toEqual([]);
  });

  test('音声が無ければ error', () => {
    expect(errors(checkAudioStream(undefined))).toHaveLength(1);
  });

  test('サンプリングレートとチャンネル数の違いは warn', () => {
    const f = checkAudioStream({ ...goodAudio, sample_rate: '44100', channels: 1 });
    expect(errors(f)).toHaveLength(0);
    expect(warns(f)).toHaveLength(2);
  });
});

describe('checkDuration', () => {
  test('許容内のずれは通す', () => {
    expect(checkDuration(35.4, 35.39)).toEqual([]);
    expect(checkDuration(36.0, 35.0)).toEqual([]);
  });

  test('大きくずれたら error（シーンが落ちた疑い）', () => {
    expect(errors(checkDuration(20, 35))).toHaveLength(1);
  });

  test('尺が読めなければ error', () => {
    expect(errors(checkDuration(Number.NaN, 35))).toHaveLength(1);
    expect(errors(checkDuration(0, 35))).toHaveLength(1);
  });
});

describe('parseBlackdetect', () => {
  test('最長の黒区間を取る', () => {
    const log = `[blackdetect @ 0x1] black_start:0 black_end:0.4 black_duration:0.4
[blackdetect @ 0x1] black_start:10 black_end:12.5 black_duration:2.5`;
    expect(parseBlackdetect(log)).toBe(2.5);
  });

  test('黒が無ければ 0', () => {
    expect(parseBlackdetect('nothing here')).toBe(0);
    expect(parseBlackdetect('')).toBe(0);
  });
});

describe('parseVolumedetect', () => {
  test('max_volume を読む', () => {
    expect(parseVolumedetect('[Parsed_volumedetect_0 @ 0x1] max_volume: -4.5 dB')).toBe(-4.5);
  });

  test('読めなければ null', () => {
    expect(parseVolumedetect('')).toBe(null);
  });
});

describe('checkSignal', () => {
  test('まともな信号は通す', () => {
    expect(checkSignal({ black: 0, maxVolume: -4.5 })).toEqual([]);
  });

  test('長い黒画面は error', () => {
    const f = checkSignal({ black: MAX_BLACK_SECONDS + 1, maxVolume: -4.5 });
    expect(errors(f)[0].check).toBe('black frames');
  });

  test('xfade 程度の短い黒は通す', () => {
    expect(checkSignal({ black: 0.35, maxVolume: -4.5 })).toEqual([]);
  });

  test('無音は error', () => {
    const f = checkSignal({ black: 0, maxVolume: SILENCE_DB - 10 });
    expect(errors(f)[0].check).toBe('silence');
  });

  test('0 dB に達していたら error（歪む）', () => {
    const f = checkSignal({ black: 0, maxVolume: 0 });
    expect(errors(f)[0].check).toBe('clipping');
  });
});

describe('checkLoudness', () => {
  const m = (i, tp) => ({ input_i: String(i), input_tp: String(tp) });

  test('目標付近は通す', () => {
    expect(checkLoudness(m(-14.1, -4.2))).toEqual([]);
    expect(checkLoudness(m(-15.5, -2.0))).toEqual([]);
  });

  test('目標から大きく外れたら warn', () => {
    expect(warns(checkLoudness(m(-24, -8)))).toHaveLength(1);
  });

  test('True Peak が高すぎたら warn', () => {
    expect(warns(checkLoudness(m(-14, 0.5))).some((x) => x.check === 'true peak')).toBe(true);
  });

  test('無音 (-inf) は error', () => {
    expect(errors(checkLoudness(m('-inf', '-inf')))).toHaveLength(1);
  });

  test('測定できなかった場合は warn（止めはしない）', () => {
    expect(warns(checkLoudness(null))).toHaveLength(1);
  });
});

describe('checkCaptions', () => {
  const ass = (...dialogues) =>
    ['[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', ...dialogues].join('\n');
  const line = (start, end, text) => `Dialogue: 0,${start},${end},Default,,0,0,0,,${text}`;

  test('まともな字幕は通す', () => {
    const f = checkCaptions(ass(line('0:00:00.30', '0:00:03.20', 'AI時代に\\N失われる記憶')));
    expect(f).toEqual([]);
  });

  test('字幕が 1 枚も無ければ error', () => {
    expect(errors(checkCaptions(ass()))[0].check).toBe('captions');
    expect(errors(checkCaptions(''))).toHaveLength(1);
  });

  test('一瞬しか出ない字幕は warn（読む前に消える）', () => {
    const f = checkCaptions(ass(line('0:00:00.00', '0:00:00.30', '短い')));
    expect(warns(f)[0].check).toBe('caption timing');
  });

  test('行数が多すぎたら error（安全域を割って UI に隠れる）', () => {
    const f = checkCaptions(ass(line('0:00:00.00', '0:00:04.00', 'あ\\Nい\\Nう')));
    expect(errors(f)[0].check).toBe('caption lines');
  });

  test('1 行がはみ出したら error（画面外に切れる）', () => {
    const f = checkCaptions(ass(line('0:00:00.00', '0:00:05.00', 'あ'.repeat(20))));
    expect(errors(f)[0].check).toBe('caption width');
  });

  test('豆腐（置換文字）を検出する — フォント不在の典型', () => {
    const f = checkCaptions(ass(line('0:00:00.00', '0:00:04.00', '���')));
    expect(errors(f).some((x) => x.check === 'caption text')).toBe(true);
  });
});

describe('parseAssTime', () => {
  test('ASS の時刻を秒に戻す', () => {
    expect(parseAssTime('0:00:05.50')).toBeCloseTo(5.5, 6);
    expect(parseAssTime('1:01:01.50')).toBeCloseTo(3661.5, 6);
  });

  test('読めなければ NaN', () => {
    expect(Number.isNaN(parseAssTime('nope'))).toBe(true);
  });
});

describe('evalRational', () => {
  test('ffprobe の有理数を数値にする', () => {
    expect(evalRational('30/1')).toBe(30);
    expect(evalRational('30000/1001')).toBeCloseTo(29.97, 2);
    expect(evalRational('25')).toBe(25);
  });

  test('ゼロ除算と非文字列は null', () => {
    expect(evalRational('30/0')).toBe(null);
    expect(evalRational(undefined)).toBe(null);
  });
});

describe('formatReport', () => {
  test('error と warn を数える', () => {
    const r = formatReport([
      { level: 'error', check: 'a', detail: 'x' },
      { level: 'warn', check: 'b', detail: 'y' },
    ]);
    expect(r.errors).toBe(1);
    expect(r.warns).toBe(1);
    expect(r.text).toContain('✗ a');
    expect(r.text).toContain('! b');
  });

  test('error を先に並べる（目に入る順）', () => {
    const r = formatReport([
      { level: 'warn', check: 'b', detail: 'y' },
      { level: 'error', check: 'a', detail: 'x' },
    ]);
    expect(r.text.indexOf('✗ a')).toBeLessThan(r.text.indexOf('! b'));
  });

  test('問題なしのときは «満たしている» と言う', () => {
    expect(formatReport([]).text).toContain('✓');
  });
});

describe('summarizeMotion', () => {
  const clip = (i) => ({ index: i, file: `clips/${i}.mp4`, provider: 'wan22' });
  const kb = (i, reason = 'quota') => ({ index: i, fallback: 'kenburns', reason });

  test('manifest が無ければ何も言わない（動画化を入れる前の実行と同じ）', () => {
    expect(summarizeMotion(null, 7)).toEqual({ animated: 0, total: 7, providers: [], findings: [] });
  });
  test('全シーン動けば何も言わない', () => {
    const r = summarizeMotion({ providers: ['wan22'], scenes: [0, 1, 2].map(clip) }, 3);
    expect(r.animated).toBe(3);
    expect(r.providers).toEqual(['wan22']);
    expect(r.findings).toEqual([]);
  });
  test('一部だけなら warn（公開は止めない）', () => {
    const r = summarizeMotion({ providers: ['wan22'], scenes: [clip(0), kb(1), kb(2)] }, 3);
    expect(r.findings.map((f) => f.level)).toEqual(['warn']);
    expect(r.findings[0].detail).toContain('1/3');
  });
  test('0 本なら理由付きで warn', () => {
    const r = summarizeMotion({ providers: ['wan22'], scenes: [kb(0, 'exceeded your GPU quota'), kb(1)] }, 2);
    expect(r.findings[0].level).toBe('warn');
    expect(r.findings[0].detail).toContain('exceeded your GPU quota');
  });
  test('意図して止めた（providers 空）なら何も言わない', () => {
    expect(summarizeMotion({ providers: [], scenes: [kb(0, 'disabled')] }, 1).findings).toEqual([]);
  });
});
