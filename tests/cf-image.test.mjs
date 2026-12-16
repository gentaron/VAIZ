import { describe, expect, test } from 'bun:test';

import {
  decodeImageJson,
  extensionFor,
  HERO_MODEL,
  klein9bNeurons,
  useHero,
  IMAGE_MODELS,
  isRetryable,
  modelLadder,
  shouldFallBack,
  tilesFor,
} from '../scripts/video/lib/cf-image.mjs';

describe('extensionFor', () => {
  // 画像生成 API は Content-Type を当てにできない (flux は JPEG を返す)。
  // 拡張子を間違えると render.mjs の findImage が見つけられず、
  // そのシーンだけ画像なしで進む。
  const magic = (...bytes) => Buffer.from(bytes);

  test('JPEG のマジックバイト (FF D8)', () => {
    expect(extensionFor(magic(0xff, 0xd8, 0xff, 0xe0))).toBe('jpg');
  });

  test('PNG のマジックバイト (89 50)', () => {
    expect(extensionFor(magic(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('png');
  });

  test('WebP は 8〜12 バイト目の "WEBP" で判定する', () => {
    const webp = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8 ', 'ascii'),
    ]);
    expect(extensionFor(webp)).toBe('webp');
  });

  test('判別できないものは jpg に倒す', () => {
    // 未知の形式でも拡張子を返さないと保存先が決まらない。
    expect(extensionFor(magic(0x00, 0x01, 0x02, 0x03))).toBe('jpg');
  });

  test('短いバッファでも例外を投げない', () => {
    expect(extensionFor(Buffer.alloc(0))).toBe('jpg');
    expect(extensionFor(magic(0xff))).toBe('jpg');
    expect(extensionFor(magic(0x89))).toBe('jpg');
  });

  test('RIFF だが WEBP でないものは jpg 扱い', () => {
    const riffWave = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from('WAVE', 'ascii'),
    ]);
    expect(extensionFor(riffWave)).toBe('jpg');
  });
});

describe('isRetryable', () => {
  // 無料枠のレート制限に当たるのは日常なので、429 を再試行しないと
  // パイプラインが毎日途中で落ちる。逆に 400 を再試行すると、
  // 直らないリクエストで無料枠を溶かす。

  test('429 (レート制限) は再試行する', () => {
    expect(isRetryable({ status: 429 })).toBe(true);
  });

  test('5xx (サーバー側) は再試行する', () => {
    expect(isRetryable({ status: 500 })).toBe(true);
    expect(isRetryable({ status: 502 })).toBe(true);
    expect(isRetryable({ status: 503 })).toBe(true);
  });

  test('status を持たないネットワークエラーは再試行する', () => {
    expect(isRetryable(new Error('fetch failed'))).toBe(true);
    expect(isRetryable({})).toBe(true);
  });

  test('4xx (429 以外) は再試行しない', () => {
    expect(isRetryable({ status: 400 })).toBe(false);
    expect(isRetryable({ status: 401 })).toBe(false);
    expect(isRetryable({ status: 403 })).toBe(false);
    expect(isRetryable({ status: 404 })).toBe(false);
  });

  test('2xx / 3xx は再試行しない', () => {
    expect(isRetryable({ status: 200 })).toBe(false);
    expect(isRetryable({ status: 302 })).toBe(false);
  });
});

describe('tilesFor', () => {
  // Cloudflare のニューロン課金は 512x512 タイル単位。
  // ここを間違えると無料枠の見積りがずれ、1 日の途中で画が止まる。
  test('512 の倍数でないものは切り上げる', () => {
    expect(tilesFor(512, 512)).toBe(1);
    expect(tilesFor(1024, 1024)).toBe(4);
    expect(tilesFor(1080, 1920)).toBe(12); // ceil(1080/512)=3, ceil(1920/512)=4
  });
});

describe('IMAGE_MODELS', () => {
  test('階梯の最下段は検証済みで、縦生成モデルより安い', () => {
    const floor = IMAGE_MODELS[IMAGE_MODELS.length - 1];
    expect(floor.verified).toBe(true);
    for (const m of IMAGE_MODELS.slice(0, -1)) {
      expect(m.neurons).toBeGreaterThan(floor.neurons);
    }
  });

  test('7 シーン分がどれも 1 日の無料枠に収まる', () => {
    for (const m of IMAGE_MODELS) {
      expect(m.neurons * 7).toBeLessThan(10_000);
    }
  });

  test('build は prompt を必ず含む', () => {
    for (const m of IMAGE_MODELS) {
      const body = m.build({ prompt: 'a cat', negative: 'text', seed: 42 });
      expect(body.prompt).toBe('a cat');
    }
  });

  test('schnell は steps を上限の 8 で投げる（品質側に振る）', () => {
    const schnell = IMAGE_MODELS.find((m) => m.id.includes('flux-1-schnell'));
    expect(schnell.build({ prompt: 'x', negative: '', seed: 0 }).steps).toBe(8);
  });
});

describe('modelLadder', () => {
  test('既定では縦生成を先に試し、最後に検証済みモデルへ落ちる', () => {
    const ladder = modelLadder({ scenes: 7, pin: '', tryNative: true });
    expect(ladder.length).toBeGreaterThan(1);
    expect(ladder[0].vertical).toBe(true);
    expect(ladder[ladder.length - 1].verified).toBe(true);
  });

  test('tryNative=false なら未検証モデルを試さない', () => {
    const ladder = modelLadder({ scenes: 7, pin: '', tryNative: false });
    expect(ladder.every((m) => m.verified)).toBe(true);
  });

  test('予算に入らないモデルは落とす', () => {
    const ladder = modelLadder({ scenes: 7, budget: 1000, pin: '', tryNative: true });
    expect(ladder.every((m) => m.neurons * 7 <= 1000)).toBe(true);
  });

  test('予算が足りなくても空を返さない（画が 0 枚では動画にならない）', () => {
    const ladder = modelLadder({ scenes: 7, budget: 1, pin: '', tryNative: true });
    expect(ladder.length).toBe(1);
  });

  test('ID を固定すればそれだけを使う', () => {
    const ladder = modelLadder({ scenes: 7, pin: 'flux-1-schnell', tryNative: true });
    expect(ladder.length).toBe(1);
    expect(ladder[0].id).toContain('flux-1-schnell');
  });

  test('表に無い ID でも尊重する（新モデルを試せるように）', () => {
    const ladder = modelLadder({ scenes: 7, pin: '@cf/vendor/brand-new', tryNative: true });
    expect(ladder[0].id).toBe('@cf/vendor/brand-new');
    expect(ladder[0].build({ prompt: 'p', negative: '', seed: 1 })).toEqual({ prompt: 'p' });
  });
});

describe('shouldFallBack', () => {
  // スキーマ不一致 (400) とモデル廃止 (404) は投げ直しても直らないので
  // 階梯を下る。資格情報の問題 (401/403) は下っても直らないので下らない。
  test('スキーマ・モデル側の失敗では階梯を下る', () => {
    expect(shouldFallBack(400)).toBe(true);
    expect(shouldFallBack(404)).toBe(true);
    expect(shouldFallBack(415)).toBe(true);
    expect(shouldFallBack(422)).toBe(true);
  });

  test('資格情報・レート制限・サーバー障害では下らない', () => {
    expect(shouldFallBack(401)).toBe(false);
    expect(shouldFallBack(403)).toBe(false);
    expect(shouldFallBack(429)).toBe(false);
    expect(shouldFallBack(500)).toBe(false);
    expect(shouldFallBack(undefined)).toBe(false);
  });
});

describe('decodeImageJson', () => {
  const b64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');

  test('flux-1-schnell の { result: { image } }', () => {
    expect(decodeImageJson({ result: { image: b64 } })[0]).toBe(0xff);
  });

  test('FLUX.2 系の { image }', () => {
    expect(decodeImageJson({ image: b64 })[0]).toBe(0xff);
  });

  test('画像が無ければ落ちる（空ファイルを書かない）', () => {
    expect(() => decodeImageJson({ result: {} })).toThrow(/Unexpected response/);
    expect(() => decodeImageJson({ image: '' })).toThrow(/Unexpected response/);
  });
});

describe('主役の 1 枚（フックだけ FLUX.2 klein 9B）', () => {
  const ladder = modelLadder({ scenes: 7, budget: 8000, pin: '', tryNative: true });

  test('9B の課金式: 1MP 以下は 1363.64、1080x1920 は約 1542', () => {
    expect(klein9bNeurons(1024, 1024)).toBe(1364);
    expect(klein9bNeurons(512, 512)).toBe(1364);
    expect(klein9bNeurons(1080, 1920)).toBe(Math.ceil(1363.64 + 181.82 * ((1080 * 1920) / 1048576 - 1)));
    expect(HERO_MODEL.neurons).toBe(klein9bNeurons(1080, 1920));
  });

  test('主役は 4B と同じ縦解像度（全面敷きの判定が揃う）', () => {
    expect(HERO_MODEL.vertical).toBe(true);
    expect(HERO_MODEL.width).toBe(ladder[0].width);
    expect(HERO_MODEL.height).toBe(ladder[0].height);
  });

  test('予算に入れば使う', () => {
    expect(useHero({ scenes: 7, ladder, budget: 8000, pin: '', enabled: true })).toBe(true);
  });

  test('予算に入らなければ使わない', () => {
    const need = HERO_MODEL.neurons + ladder[0].neurons * 6;
    expect(useHero({ scenes: 7, ladder, budget: need - 1, pin: '', enabled: true })).toBe(false);
    expect(useHero({ scenes: 7, ladder, budget: need, pin: '', enabled: true })).toBe(true);
  });

  test('人間がモデルを固定していれば使わない / VAIZ_HERO_IMAGE=0 で止まる', () => {
    expect(useHero({ scenes: 7, ladder, budget: 8000, pin: 'flux-1-schnell', enabled: true })).toBe(false);
    expect(useHero({ scenes: 7, ladder, budget: 8000, pin: '', enabled: false })).toBe(false);
  });

  test('階梯の先頭が正方形（schnell）なら使わない（画の大きさが混ざる）', () => {
    const square = IMAGE_MODELS.filter((m) => !m.vertical);
    expect(useHero({ scenes: 7, ladder: square, budget: 8000, pin: '', enabled: true })).toBe(false);
  });
});
