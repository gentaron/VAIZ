import { describe, expect, test } from 'bun:test';

import {
  finalAudioGraph,
  loudnessAnalysisFilter,
  loudnormFilter,
  narrationMix,
  parseLoudnorm,
  speechChain,
  TARGET_LUFS,
  TARGET_TP,
} from '../scripts/video/lib/audio.mjs';
import { buildTimeline } from '../scripts/video/lib/ffgraph.mjs';

// 音は «鳴っているかどうか» でしか自動で確かめられない。
// 「小さすぎる」「潰れている」「BGM が喋りを食っている」は
// ffmpeg にとっては全部成功なので、グラフの形で縛る。

const timeline = buildTimeline([
  { index: 0, duration: 5 },
  { index: 1, duration: 4 },
  { index: 2, duration: 6 },
]);

describe('narrationMix', () => {
  test('各シーンを timeline の位置まで遅らせる', () => {
    const { chains } = narrationMix(timeline.scenes, 0);
    timeline.scenes.forEach((s, i) => {
      expect(chains[i]).toContain(`adelay=${Math.round(s.audioStart * 1000)}:all=1`);
    });
  });

  test('入力 index をずらせる（最終パスでは画像入力が先に並ぶ）', () => {
    const { chains } = narrationMix(timeline.scenes, 7);
    expect(chains[0].startsWith('[7:a]')).toBe(true);
    expect(chains[2].startsWith('[9:a]')).toBe(true);
  });

  test('amix は normalize=0（シーンが増えても音が小さくならない）', () => {
    // normalize=1 だと入力数で割られる。7 シーンなら -17dB。
    const { chains } = narrationMix(timeline.scenes, 0);
    expect(chains.at(-1)).toContain('normalize=0');
    expect(chains.at(-1)).toContain('inputs=3');
  });

  test('全入力を 48kHz モノラルに揃えてから混ぜる', () => {
    const { chains, label } = narrationMix(timeline.scenes, 0);
    for (const c of chains.slice(0, -1)) {
      expect(c).toContain('sample_rates=48000');
      expect(c).toContain('channel_layouts=mono');
    }
    expect(label).toBe('[mix]');
  });

  test('シーンが 1 本でも成り立つ', () => {
    const one = buildTimeline([{ index: 0, duration: 5 }]);
    const { chains } = narrationMix(one.scenes, 0);
    expect(chains.at(-1)).toContain('inputs=1');
  });
});

describe('speechChain', () => {
  test('ハイパスと軽い圧縮を順に通す', () => {
    const c = speechChain('[mix]', '[out]');
    expect(c.indexOf('highpass')).toBeLessThan(c.indexOf('acompressor'));
    expect(c.startsWith('[mix]')).toBe(true);
    expect(c.endsWith('[out]')).toBe(true);
  });

  test('圧縮比は潰さない範囲（3:1 未満）', () => {
    const ratio = Number(/ratio=([\d.]+)/.exec(speechChain('[a]', '[b]'))[1]);
    expect(ratio).toBeGreaterThan(1);
    expect(ratio).toBeLessThan(3);
  });
});

describe('parseLoudnorm', () => {
  const json = `size=N/A time=00:00:45.00 bitrate=N/A speed=120x
[Parsed_loudnorm_0 @ 0x55]
{
	"input_i" : "-19.42",
	"input_tp" : "-3.21",
	"input_lra" : "6.80",
	"input_thresh" : "-29.87",
	"output_i" : "-14.03",
	"target_offset" : "0.03"
}`;

  test('進捗ログに混ざった JSON を取り出す', () => {
    const m = parseLoudnorm(json);
    expect(m.input_i).toBe('-19.42');
    expect(m.target_offset).toBe('0.03');
  });

  test('JSON が無ければ null（1 パスに落ちる）', () => {
    expect(parseLoudnorm('')).toBe(null);
    expect(parseLoudnorm('no json here')).toBe(null);
  });

  test('壊れた JSON でも例外を投げない', () => {
    expect(parseLoudnorm('{ "input_i": ')).toBe(null);
  });

  test('無音で -inf が返ったら使わない（ffmpeg が落ちるため）', () => {
    const silent = json.replace('"-19.42"', '"-inf"');
    expect(parseLoudnorm(silent)).toBe(null);
  });

  test('必須フィールドが欠けていたら使わない', () => {
    const partial = '{ "input_i": "-19.4", "input_tp": "-3.2" }';
    expect(parseLoudnorm(partial)).toBe(null);
  });
});

describe('loudnormFilter', () => {
  test('測定値があれば線形モード（抑揚を保つ）', () => {
    const f = loudnormFilter(parseLoudnorm('{"input_i":"-19.4","input_tp":"-3.2","input_lra":"6.8","input_thresh":"-29.8","target_offset":"0.03"}'));
    expect(f).toContain('linear=true');
    expect(f).toContain('measured_I=-19.4');
  });

  test('測定値が無ければ動的モードに落ちる', () => {
    const f = loudnormFilter(null);
    expect(f).not.toContain('measured_I');
    expect(f).not.toContain('linear=true');
  });

  test('解析パスと本番パスで目標値が一致する', () => {
    // ここがずれると «測った基準と違う基準に合わせる» ことになる。
    const a = loudnessAnalysisFilter();
    const b = loudnormFilter(null);
    expect(a).toContain(`I=${TARGET_LUFS}`);
    expect(b).toContain(`I=${TARGET_LUFS}`);
    expect(a).toContain(`TP=${TARGET_TP}`);
    expect(b).toContain(`TP=${TARGET_TP}`);
  });

  test('配信プラットフォームの基準 -14 LUFS を狙う', () => {
    expect(TARGET_LUFS).toBe(-14);
    expect(TARGET_TP).toBeLessThanOrEqual(-1);
  });
});

describe('finalAudioGraph', () => {
  test('BGM なしでも正規化とリミッタとステレオ化を通る', () => {
    const { chains, label } = finalAudioGraph({ voiceInput: 7, bgmInput: null, measured: null });
    expect(chains).toHaveLength(1);
    expect(chains[0]).toContain('loudnorm');
    expect(chains[0]).toContain('alimiter');
    expect(chains[0]).toContain('channel_layouts=stereo');
    expect(label).toBe('[aout]');
  });

  test('BGM はサイドチェインでナレーションに沈む', () => {
    const { chains } = finalAudioGraph({ voiceInput: 7, bgmInput: 8, measured: null });
    const joined = chains.join(';');
    expect(joined).toContain('sidechaincompress');
    // 鍵はナレーション側（BGM 側ではない）
    expect(joined).toContain('[bgmraw][vkey]sidechaincompress');
  });

  test('BGM はナレーションより十分小さい', () => {
    const { chains } = finalAudioGraph({ voiceInput: 7, bgmInput: 8, measured: null });
    const gain = Number(/volume=(-?[\d.]+)dB/.exec(chains.join(';'))[1]);
    expect(gain).toBeLessThanOrEqual(-18);
  });

  test('BGM が短ければ繰り返す（途中で無音にならない）', () => {
    const { chains } = finalAudioGraph({ voiceInput: 7, bgmInput: 8, measured: null });
    expect(chains.join(';')).toContain('aloop=loop=-1');
  });

  test('BGM が長くてもナレーションの長さで切れる', () => {
    const { chains } = finalAudioGraph({ voiceInput: 7, bgmInput: 8, measured: null });
    expect(chains.join(';')).toContain('duration=first');
  });

  test('ラベルは BGM の有無にかかわらず [aout]', () => {
    // render.mjs が -map する先。ここが分岐すると映像だけの mp4 が出る。
    expect(finalAudioGraph({ voiceInput: 1, bgmInput: null, measured: null }).label).toBe('[aout]');
    expect(finalAudioGraph({ voiceInput: 1, bgmInput: 2, measured: null }).label).toBe('[aout]');
  });
});

describe('finalAudioGraph — 効果音', () => {
  test('効果音は沈めない（サイドチェインを通らない）で足される', () => {
    const { chains, label } = finalAudioGraph({ voiceInput: 7, bgmInput: 8, sfxInput: 9, measured: null });
    const joined = chains.join(';');
    expect(joined).toContain('[9:a]');
    expect(joined).toContain('[vmain][bgmduck][sfx]amix=inputs=3');
    expect(joined).not.toContain('[sfx][vkey]');
    expect(label).toBe('[aout]');
  });

  test('BGM なし・効果音ありでも 2 系統で混ぜる', () => {
    const { chains } = finalAudioGraph({ voiceInput: 3, bgmInput: null, sfxInput: 4, measured: null });
    const joined = chains.join(';');
    expect(joined).not.toContain('sidechaincompress');
    expect(joined).toContain('[vmain][sfx]amix=inputs=2');
    expect(joined).toContain('alimiter');
  });

  test('効果音もナレーションより十分小さい', () => {
    const { chains } = finalAudioGraph({ voiceInput: 3, bgmInput: null, sfxInput: 4, measured: null });
    const gain = Number(/\[4:a\][^;]*volume=(-?[\d.]+)dB/.exec(chains.join(';'))[1]);
    expect(gain).toBeLessThanOrEqual(-12);
  });
});

describe('narrationMix の継ぎ目', () => {
  test('クリップの頭と尻に 30ms のフェード（プチノイズ除け）', async () => {
    const { CLIP_FADE } = await import('../scripts/video/lib/audio.mjs');
    expect(CLIP_FADE).toBe(0.03);
    const { chains } = narrationMix(timeline.scenes, 0);
    timeline.scenes.forEach((s, i) => {
      const dur = s.audioEnd - s.audioStart;
      expect(chains[i]).toContain('afade=t=in:st=0:d=0.03');
      expect(chains[i]).toContain(`afade=t=out:st=${(dur - 0.03).toFixed(3)}:d=0.03`);
      expect(chains[i].indexOf('afade')).toBeLessThan(chains[i].indexOf('adelay'));
    });
  });

  test('ごく短いクリップにはフェードを掛けない', () => {
    const { chains } = narrationMix([{ audioStart: 1, audioEnd: 1.05 }], 0);
    expect(chains[0]).not.toContain('afade');
  });
});
