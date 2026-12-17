import { describe, expect, test } from 'bun:test';

import {
  audioFileFrom,
  deliveryTag,
  IRODORI_ARITY,
  IRODORI_FIELDS,
  irodoriArgs,
  NARRATOR_VOICE,
  sanitizeNarration,
  ttsEngine,
} from '../scripts/video/lib/irodori.mjs';
import { spaceSubdomain } from '../scripts/video/lib/i2v.mjs';

// Space の /generate は位置引数 20 個。1 つずれると «別の欄に別の値» が入って
// 黙って変な声になるので、並びと中身を固定する。

const at = (args, name) => args[IRODORI_FIELDS.indexOf(name)];
const ref = { path: '/tmp/gradio/ref.wav', meta: { _type: 'gradio.FileData' }, orig_name: 'narrator.wav' };

describe('irodoriArgs', () => {
  test('引数は 20 個、app.py の並び', () => {
    expect(IRODORI_ARITY).toBe(20);
    expect(IRODORI_FIELDS[0]).toBe('text');
    expect(IRODORI_FIELDS.at(-1)).toBe('cfg_guidance_mode');
    expect(irodoriArgs({ text: 'あ', index: 0, count: 3, seed: 1 })).toHaveLength(20);
  });

  test('シーン 0 は voice caption で声を作る', () => {
    const a = irodoriArgs({ text: '毎朝、書く。', index: 0, count: 3, seed: 42 });
    expect(at(a, 'speaker_source')).toBe('voice_caption');
    expect(at(a, 'voice_caption')).toBe(NARRATOR_VOICE);
    expect(at(a, 'ref_wavs')).toBeNull();
    expect(at(a, 'seed')).toBe('42');
    expect(at(a, 'text')).toBe('[confident, intriguing hook]毎朝、書く。');
  });

  test('以降は参照音声でクローンし、voice caption は送らない（同時指定は拒まれる）', () => {
    const a = irodoriArgs({ text: '続ける。', index: 1, count: 3, seed: 43, reference: ref });
    expect(at(a, 'speaker_source')).toBe('reference');
    expect(at(a, 'voice_caption')).toBe('');
    expect(at(a, 'ref_wavs')).toEqual([ref]);
  });

  test('長さは自動、続きの生成は使わない、既定の誘導', () => {
    const a = irodoriArgs({ text: 'あ', index: 0, count: 1, seed: 1 });
    expect(at(a, 'duration_mode')).toBe('auto');
    expect(at(a, 'continuation_enabled')).toBe(false);
    expect(at(a, 'num_candidates')).toBe(1);
    expect(at(a, 'cfg_scale_tag')).toBe(5);
    expect(at(a, 'cfg_guidance_mode')).toBe('independent');
  });
});

describe('deliveryTag / sanitizeNarration', () => {
  test('冒頭は掴み、最後は背中を押す、中は説明', () => {
    expect(deliveryTag(0, 5)).toContain('hook');
    expect(deliveryTag(4, 5)).toContain('encouraging');
    expect(deliveryTag(2, 5)).toContain('narration');
  });

  test('ナレーション中の [ ] < > はタグにならないよう全角に', () => {
    expect(sanitizeNarration(' [注] <b>強調</b> ')).toBe('［注］ ＜b＞強調＜/b＞');
  });
});

describe('audioFileFrom / ttsEngine', () => {
  test('FileData・文字列パスを読み、無ければ null', () => {
    expect(audioFileFrom([{ url: 'https://x/a.wav', path: '/a.wav' }])).toEqual({ url: 'https://x/a.wav', path: '/a.wav' });
    expect(audioFileFrom(['/a.wav'])).toEqual({ path: '/a.wav' });
    expect(audioFileFrom([null])).toBeNull();
    expect(audioFileFrom([])).toBeNull();
  });

  test('既定は edge-tts。irodori は明示したときだけ', () => {
    expect(ttsEngine({})).toBe('edge');
    expect(ttsEngine({ VAIZ_TTS_ENGINE: 'Irodori' })).toBe('irodori');
    expect(ttsEngine({ VAIZ_TTS_ENGINE: 'kokoro' })).toBe('edge');
  });

  test('公式 Space の URL', () => {
    expect(spaceSubdomain('Aratako/Irodori-TTS-v5-Small-Demo')).toBe('aratako-irodori-tts-v5-small-demo');
  });
});
