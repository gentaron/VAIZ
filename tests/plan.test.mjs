import { describe, expect, test } from 'bun:test';

import {
  CF_TEXT_MODELS,
  PLAN_JSON_SCHEMA,
  PlanSchema,
  buildUserPrompt,
  extractJson,
  hasVideoDelivered,
  isModelDead,
  isUsableFreeTextModel,
  isVideoBrief,
  oldestFirst,
  pickRescueTarget,
  responseFormatFor,
  structuredOutputRank,
} from '../scripts/video/plan.mjs';
import { DELIVERED_MARKER } from '../scripts/video/publish.mjs';

// plan.mjs は「信用できない出力 (LLM) を、下流 4 段が前提にできる形に変える」段。
// ここを通ったものは images / tts / render / publish が無検査で使うので、
// PlanSchema と extractJson が契約そのものになる。

describe('extractJson', () => {
  test('素の JSON をそのまま読む', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  });

  test('```json フェンスを剥がす', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  test('言語指定なしのフェンスも剥がす', () => {
    expect(extractJson('```\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  test('前後に地の文があっても本体を取り出す', () => {
    // 無料モデルは「はい、こちらが JSON です」と前置きを付けてくることが多い。
    const content = 'Sure! Here is the plan:\n{"a":1}\nLet me know if you need changes.';
    expect(extractJson(content)).toEqual({ a: 1 });
  });

  test('入れ子のオブジェクトを最後の } まで取る', () => {
    const content = 'prefix {"a":{"b":[1,2]},"c":"}"} suffix';
    expect(extractJson(content)).toEqual({ a: { b: [1, 2] }, c: '}' });
  });

  test('JSON が無ければ投げる（黙って undefined を返さない）', () => {
    expect(() => extractJson('no json here')).toThrow(/No JSON object found/);
    expect(() => extractJson('')).toThrow(/No JSON object found/);
    expect(() => extractJson('} {')).toThrow(/No JSON object found/);
  });

  test('壊れた JSON は SyntaxError として投げる', () => {
    expect(() => extractJson('{"a":}')).toThrow();
  });
});

describe('PlanSchema', () => {
  const scene = (seconds) => ({
    narration: 'これはナレーションです',
    image_prompt: 'a cinematic wide shot of a city at dusk',
    seconds,
  });
  const validPlan = {
    title: 'テスト動画',
    hook: '掴みの一文',
    scenes: Array.from({ length: 6 }, () => scene(8)), // 合計 48s
    hashtags: ['#ai', '#tech', '#news'],
  };

  test('妥当なプランを通す', () => {
    expect(PlanSchema.safeParse(validPlan).success).toBe(true);
  });

  test('シーン数は 6〜8', () => {
    const withScenes = (n) => ({
      ...validPlan,
      scenes: Array.from({ length: n }, () => scene(48 / n)),
    });
    expect(PlanSchema.safeParse(withScenes(5)).success).toBe(false);
    expect(PlanSchema.safeParse(withScenes(6)).success).toBe(true);
    expect(PlanSchema.safeParse(withScenes(8)).success).toBe(true);
    expect(PlanSchema.safeParse(withScenes(9)).success).toBe(false);
  });

  test('総尺は 35〜80 秒（目標 45〜60 より緩いハード制約）', () => {
    // 実尺は tts.mjs の実測値で決まるので、ここは緩く取ってある。
    const withTotal = (total) => ({
      ...validPlan,
      scenes: Array.from({ length: 6 }, () => scene(total / 6)),
    });
    expect(PlanSchema.safeParse(withTotal(30)).success).toBe(false);
    expect(PlanSchema.safeParse(withTotal(36)).success).toBe(true);
    expect(PlanSchema.safeParse(withTotal(60)).success).toBe(true);
    expect(PlanSchema.safeParse(withTotal(78)).success).toBe(true);
    expect(PlanSchema.safeParse(withTotal(90)).success).toBe(false);
  });

  test('1 シーンは 3〜15 秒', () => {
    const withFirst = (s) => ({
      ...validPlan,
      scenes: [scene(s), ...Array.from({ length: 5 }, () => scene(8))],
    });
    expect(PlanSchema.safeParse(withFirst(2)).success).toBe(false);
    expect(PlanSchema.safeParse(withFirst(3)).success).toBe(true);
    expect(PlanSchema.safeParse(withFirst(15)).success).toBe(true);
    expect(PlanSchema.safeParse(withFirst(16)).success).toBe(false);
  });

  test('ハッシュタグは 3〜10 個で、空文字を含まない', () => {
    expect(PlanSchema.safeParse({ ...validPlan, hashtags: ['#a', '#b'] }).success).toBe(false);
    expect(
      PlanSchema.safeParse({ ...validPlan, hashtags: Array(11).fill('#a') }).success
    ).toBe(false);
    expect(PlanSchema.safeParse({ ...validPlan, hashtags: ['#a', '#b', ''] }).success).toBe(
      false
    );
  });

  test('title は 100 文字以内で空にできない', () => {
    expect(PlanSchema.safeParse({ ...validPlan, title: '' }).success).toBe(false);
    expect(PlanSchema.safeParse({ ...validPlan, title: 'あ'.repeat(101) }).success).toBe(false);
  });

  test('短すぎる narration / image_prompt を弾く', () => {
    // 空のナレーションが通ると、tts が無音の音声を作って
    // 「成功したが何も喋らない動画」が公開される。
    const bad = (over) => ({
      ...validPlan,
      scenes: [{ ...scene(8), ...over }, ...Array.from({ length: 5 }, () => scene(8))],
    });
    expect(PlanSchema.safeParse(bad({ narration: 'あ' })).success).toBe(false);
    expect(PlanSchema.safeParse(bad({ image_prompt: 'short' })).success).toBe(false);
  });

  test('必須フィールドが欠けたら通さない', () => {
    for (const key of ['title', 'hook', 'scenes', 'hashtags']) {
      const partial = { ...validPlan };
      delete partial[key];
      expect(PlanSchema.safeParse(partial).success).toBe(false);
    }
  });
});

describe('isModelDead', () => {
  test('モデルが使えないことを示すステータスを死判定にする', () => {
    // 400/401/402/403/404 = 廃止・権限なし・不正なスラッグ、429 = 枠切れ。
    // 無料モデルの slug は予告なく消えるので、この判定が次のモデルへの
    // 切り替えを駆動する。
    for (const code of [400, 401, 402, 403, 404, 429]) {
      expect(isModelDead(`OpenRouter ${code}: model not found`)).toBe(true);
    }
  });

  test('一時的なサーバー側の失敗は死判定にしない（同一モデルで再試行）', () => {
    for (const code of [500, 502, 503]) {
      expect(isModelDead(`OpenRouter ${code}: upstream error`)).toBe(false);
    }
  });

  test('OpenRouter 由来でないエラーは死判定にしない', () => {
    expect(isModelDead('fetch failed')).toBe(false);
    expect(isModelDead('Linear API 404: not found')).toBe(false);
    expect(isModelDead('')).toBe(false);
  });
});

describe('buildUserPrompt', () => {
  test('ブリーフ本文を含み、JSON 構造を指示する', () => {
    const p = buildUserPrompt('量子幾何学と市場の話', null);
    expect(p).toContain('量子幾何学と市場の話');
    expect(p).toContain('"scenes"');
    expect(p).toContain('no other text');
  });

  test('フィードバックがなければ再試行文を足さない', () => {
    expect(buildUserPrompt('brief', null)).not.toContain('previous attempt was rejected');
  });

  test('フィードバックがあれば却下理由を添えて再指示する', () => {
    const p = buildUserPrompt('brief', 'scenes must be 6-8');
    expect(p).toContain('previous attempt was rejected');
    expect(p).toContain('scenes must be 6-8');
  });
});

// ── 救済 claim ────────────────────────────────────────────────
// Todo は VAIZ 専用の待ち行列ではない。上流 (Genesis Vault の linear-write) が
// ラベル無関係に最古の Todo を持っていくので、ブリーフは In Progress /
// In Review に取り残されうる。完了条件を「Todo に居ないこと」ではなく
// 「動画が届いていること」に置いているのがここ。

describe('isVideoBrief', () => {
  test('VE-009 が起こしたブリーフを見分ける', () => {
    expect(isVideoBrief('本文\n<!-- gv:source=2026-08-12-post-7hrf6p -->')).toBe(true);
    expect(isVideoBrief('VAIZ の video-loop がこの本文をそのまま企画素材として読む。')).toBe(true);
  });

  test('人間が書いた普通の企画は動画ブリーフ扱いしない', () => {
    // ここを緩めると、記事用の企画から勝手に動画を作り始める。
    expect(isVideoBrief('新しい記事の企画。まだ動画にはしない。')).toBe(false);
    expect(isVideoBrief('')).toBe(false);
    expect(isVideoBrief(null)).toBe(false);
    expect(isVideoBrief(undefined)).toBe(false);
  });
});

describe('hasVideoDelivered', () => {
  const withComments = (...bodies) => ({ comments: { nodes: bodies.map((body) => ({ body })) } });

  test('publish.mjs の印があれば届いている', () => {
    // publish.mjs 側の定数をそのまま import している。片方だけ書き換えると
    // ここが落ちる（= 同じ Issue を毎晩作り直す事故を検知する）。
    expect(hasVideoDelivered(withComments(`${DELIVERED_MARKER}\n動画を生成しました。`))).toBe(true);
  });

  test('印を入れる前に届けた旧いコメントも完了として扱う', () => {
    expect(hasVideoDelivered(withComments('動画を生成しました。内容を確認してから…'))).toBe(true);
  });

  test('失敗通知や上流のコメントは完了にしない', () => {
    expect(hasVideoDelivered(withComments('動画生成ワークフローが失敗しました。'))).toBe(false);
    expect(hasVideoDelivered(withComments('Draft is ready for review.\n\nhttps://…/pull/233'))).toBe(
      false,
    );
    expect(hasVideoDelivered(withComments())).toBe(false);
    expect(hasVideoDelivered({})).toBe(false);
  });
});

describe('oldestFirst', () => {
  test('作成が古い順に並べ、元の配列を壊さない', () => {
    // Linear の orderBy は降順固定なので、古い順はこちらで作る。
    const nodes = [{ createdAt: '2026-08-12T00:00:00Z' }, { createdAt: '2026-08-04T00:00:00Z' }];
    expect(oldestFirst(nodes).map((n) => n.createdAt)).toEqual([
      '2026-08-04T00:00:00Z',
      '2026-08-12T00:00:00Z',
    ]);
    expect(nodes[0].createdAt).toBe('2026-08-12T00:00:00Z');
  });
});

describe('pickRescueTarget', () => {
  const brief = (id, createdAt, comments = []) => ({
    id,
    identifier: id,
    createdAt,
    description: `ブリーフ本文\n<!-- gv:source=${id} -->`,
    comments: { nodes: comments.map((body) => ({ body })) },
  });

  test('動画がまだ無いブリーフのうち最も古いものを選ぶ', () => {
    const target = pickRescueTarget([
      brief('GEN-17', '2026-08-12T12:06:00Z'),
      brief('GEN-9', '2026-08-04T13:14:00Z'),
    ]);
    expect(target.id).toBe('GEN-9');
  });

  test('既に動画が付いたブリーフは飛ばす', () => {
    const target = pickRescueTarget([
      brief('GEN-8', '2026-08-03T11:03:00Z', [`${DELIVERED_MARKER}\n動画を生成しました。`]),
      brief('GEN-9', '2026-08-04T13:14:00Z'),
    ]);
    expect(target.id).toBe('GEN-9');
  });

  test('ブリーフでない Issue は救済しない', () => {
    const article = {
      id: 'GEN-20',
      createdAt: '2026-01-01T00:00:00Z',
      description: '記事の企画',
      comments: { nodes: [] },
    };
    expect(pickRescueTarget([article])).toBeNull();
  });

  test('候補が無ければ null（呼び出し側が「何もしない」を選べるように）', () => {
    expect(pickRescueTarget([])).toBeNull();
  });
});

describe('isUsableFreeTextModel', () => {
  const model = (over = {}) => ({
    id: 'x/y:free',
    pricing: { prompt: '0', completion: '0' },
    architecture: { modality: 'text->text', output_modalities: ['text'] },
    ...over,
  });

  test('無料のテキスト生成モデルは通る', () => {
    expect(isUsableFreeTextModel(model())).toBe(true);
  });

  test('有料は落とす（無料枠のみという制約）', () => {
    expect(isUsableFreeTextModel(model({ pricing: { prompt: '0.0000012', completion: '0' } }))).toBe(false);
    expect(isUsableFreeTextModel(model({ pricing: { prompt: '0', completion: '0.000005' } }))).toBe(false);
  });

  test('価格が欠けていたら無料とみなさない', () => {
    expect(isUsableFreeTextModel(model({ pricing: {} }))).toBe(false);
    expect(isUsableFreeTextModel(model({ pricing: undefined }))).toBe(false);
  });

  test('音楽生成モデルを落とす（lyria が第一候補になっていた不具合）', () => {
    // google/lyria-3-pro-preview は output_modalities が ['text','audio'] で
    // context_length が最大。旧フィルタと旧ソートの両方をすり抜けて、
    // «JSON を書けない相手» が毎回最初に呼ばれていた。
    const lyria = model({
      id: 'google/lyria-3-pro-preview',
      architecture: { modality: 'text->text+audio', output_modalities: ['text', 'audio'] },
      context_length: 1048576,
    });
    expect(isUsableFreeTextModel(lyria)).toBe(false);
  });

  test('画像生成モデルも落とす', () => {
    const img = model({
      architecture: { modality: 'text->image', output_modalities: ['image'] },
    });
    expect(isUsableFreeTextModel(img)).toBe(false);
  });

  test('テキストを入力に取れないものは落とす', () => {
    expect(
      isUsableFreeTextModel(model({ architecture: { modality: 'image->image' } })),
    ).toBe(false);
  });

  test('output_modalities が無いモデルは modality で判断する', () => {
    expect(
      isUsableFreeTextModel(model({ architecture: { modality: 'text->text' } })),
    ).toBe(true);
  });
});

describe('structuredOutputRank', () => {
  test('JSON Schema を強制できるモデルが最優先', () => {
    expect(structuredOutputRank({ id: 'a', supported_parameters: ['structured_outputs'] })).toBe(2);
  });

  test('JSON モードだけなら次点', () => {
    expect(structuredOutputRank({ id: 'a', supported_parameters: ['response_format'] })).toBe(1);
  });

  test('どちらも無ければ最後', () => {
    expect(structuredOutputRank({ id: 'a', supported_parameters: ['temperature'] })).toBe(0);
    expect(structuredOutputRank({ id: 'a' })).toBe(0);
  });
});

describe('responseFormatFor', () => {
  test('rank 2 は strict な JSON Schema を渡す', () => {
    const rf = responseFormatFor(2);
    expect(rf.type).toBe('json_schema');
    expect(rf.json_schema.strict).toBe(true);
    expect(rf.json_schema.schema).toBe(PLAN_JSON_SCHEMA);
  });

  test('rank 1 は JSON モード', () => {
    expect(responseFormatFor(1)).toEqual({ type: 'json_object' });
  });

  test('rank 0 は何も渡さない（未対応モデルに渡すと 400 になる）', () => {
    expect(responseFormatFor(0)).toBeUndefined();
  });
});

describe('PLAN_JSON_SCHEMA', () => {
  test('Zod スキーマと同じ形を要求する（二重管理のずれ検出）', () => {
    expect(PLAN_JSON_SCHEMA.required).toEqual(['title', 'hook', 'scenes', 'hashtags']);
    expect(PLAN_JSON_SCHEMA.properties.scenes.minItems).toBe(6);
    expect(PLAN_JSON_SCHEMA.properties.scenes.maxItems).toBe(8);
    expect(PLAN_JSON_SCHEMA.properties.hashtags.minItems).toBe(3);
    expect(PLAN_JSON_SCHEMA.properties.hashtags.maxItems).toBe(10);
  });

  test('strict モードの必須条件を満たす', () => {
    // additionalProperties: false と required が無いと OpenRouter が弾く
    expect(PLAN_JSON_SCHEMA.additionalProperties).toBe(false);
    const scene = PLAN_JSON_SCHEMA.properties.scenes.items;
    expect(scene.additionalProperties).toBe(false);
    // strict では全プロパティを required に並べる必要がある（motion_prompt も）
    expect(scene.required).toEqual(['narration', 'image_prompt', 'motion_prompt', 'seconds']);
    expect(Object.keys(scene.properties).sort()).toEqual([...scene.required].sort());
  });

  test('motion_prompt は Zod では任意（古い plan.json と守れなかったモデルを落とさない）', () => {
    const scene = (extra) => ({ narration: 'これはナレーションです。', image_prompt: 'a quiet room with one chair', seconds: 8, ...extra });
    const plan = (extra) => ({ title: 't', hook: 'h', scenes: Array.from({ length: 6 }, () => scene(extra)), hashtags: ['a', 'b', 'c'] });
    expect(() => PlanSchema.parse(plan({}))).not.toThrow();
    expect(PlanSchema.parse(plan({ motion_prompt: 'dust drifts in the light' })).scenes[0].motion_prompt).toBe(
      'dust drifts in the light',
    );
    expect(() => PlanSchema.parse(plan({ motion_prompt: 'x'.repeat(401) }))).toThrow();
  });

  test('この形の JSON が Zod 検証を通る', () => {
    const plan = {
      title: 'テスト',
      hook: 'ひとこと',
      scenes: Array.from({ length: 6 }, () => ({
        narration: 'これはナレーションです。',
        image_prompt: 'a quiet room with one chair',
        seconds: 8,
      })),
      hashtags: ['a', 'b', 'c'],
    };
    expect(() => PlanSchema.parse(plan)).not.toThrow();
  });
});

describe('isModelDead', () => {
  test('OpenRouter の恒久的な失敗を見切る', () => {
    expect(isModelDead('OpenRouter 404: no endpoints')).toBe(true);
    expect(isModelDead('OpenRouter 429: rate limited')).toBe(true);
  });

  test('Workers AI の恒久的な失敗も見切る', () => {
    // 存在しないモデル ID を «一時的な失敗» と誤認して投げ直していた。
    expect(isModelDead('Workers AI 404: model not found')).toBe(true);
    expect(isModelDead('Workers AI 400: bad request')).toBe(true);
  });

  test('空応答も見切る（同じモデルを叩き直しても空のまま）', () => {
    // 無料モデルは上限に達するとエラーではなく中身の無い choices を返す。
    // 2026-12-10 の実行では 12 回の呼び出し予算のうち 5 回がこの投げ直しで
    // 消えて、試せたモデルが 6 本で尽きた。
    expect(isModelDead('Empty response from OpenRouter')).toBe(true);
    expect(isModelDead('Empty response from Workers AI: {"result":{}}')).toBe(true);
  });

  test('一時的な失敗は見切らない（再試行する）', () => {
    expect(isModelDead('OpenRouter 500: internal error')).toBe(false);
    expect(isModelDead('Workers AI 503: unavailable')).toBe(false);
    expect(isModelDead('fetch failed')).toBe(false);
    // 中身はあるが JSON として壊れている場合は、温度を変えた再試行に意味がある。
    expect(isModelDead('JSON Parse error: Expected \']\'')).toBe(false);
  });
});

describe('CF_TEXT_MODELS', () => {
  test('すべて @cf/ 名前空間の完全な ID', () => {
    // '@cf/meta/llama-3.1-8b-instruct-fast' のような «存在しない ID» を
    // 1 本だけ持っていたせいで、最後の砦が常に 404 だった。
    for (const id of CF_TEXT_MODELS) {
      expect(id.startsWith('@cf/')).toBe(true);
      expect(id.split('/')).toHaveLength(3);
    }
  });

  test('1 本ではなく階梯になっている', () => {
    expect(CF_TEXT_MODELS.length).toBeGreaterThan(1);
  });
});

describe('buildUserPrompt', () => {
  test('ブリーフをそのまま渡す', () => {
    expect(buildUserPrompt('これはブリーフです', null)).toContain('これはブリーフです');
  });

  test('失敗理由があれば «直して出し直せ» を足す', () => {
    const p = buildUserPrompt('brief', 'scenes: Array must contain at least 6 element(s)');
    expect(p).toContain('at least 6 element(s)');
    expect(p).toContain('Fix it');
  });
});
