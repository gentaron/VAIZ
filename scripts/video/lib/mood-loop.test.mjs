import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_SECONDS,
  encodeWav,
  createMoodLoop,
  readWavHeader,
} from './mood-loop.mjs';

// TFLite モデルはローカル配置を前提にする。ここではモデルを一切読まず、
// WAV のヘッダと長さだけを検証する（スタブでも通る）。

describe('mood loop', () => {
  test('短い雰囲気指定から数秒のループを無音スタブで作る', async () => {
    const pcm = await createMoodLoop('静かな雨の夜の電子音', { seconds: 3 });
    const wav = encodeWav(pcm);
    const info = readWavHeader(wav);
    expect(info.sampleRate).toBe(22050);
    expect(info.duration).toBeCloseTo(3, 2);
    expect(info.riffSize).toBe(wav.length - 8);
  });

  test('runner を差し込むとモデルの PCM がそのまま使われる', async () => {
    const pcm = new Uint8Array(22050 * 2 * 2);
    const got = await createMoodLoop('明るい朝', {
      seconds: 2,
      runner: async ({ text, seconds }) => {
        expect(text).toBe('明るい朝');
        expect(seconds).toBe(2);
        return pcm;
      },
    });
    expect(got).toBe(pcm);
    expect(readWavHeader(encodeWav(got)).duration).toBeCloseTo(2, 2);
  });

  test('既定は 4 秒', async () => {
    expect(DEFAULT_SECONDS).toBe(4);
    const pcm = await createMoodLoop('少し懐かしい');
    expect(readWavHeader(encodeWav(pcm)).duration).toBeCloseTo(4, 2);
  });

  test('空の指定や長すぎる指定を弾く', async () => {
    await expect(createMoodLoop('')).rejects.toThrow(/mood/);
    await expect(createMoodLoop('あ'.repeat(241))).rejects.toThrow(/240/);
  });

  test('壊れた WAV ヘッダを検出する', () => {
    expect(() => readWavHeader(new Uint8Array(10))).toThrow(/too short/);
    const bad = encodeWav(new Uint8Array(100));
    bad[0] = 0x58; // 'R' を壊す
    expect(() => readWavHeader(bad)).toThrow(/RIFF/);
    expect(() => readWavHeader(new Uint8Array(44))).toThrow(/RIFF/);
  });
});
