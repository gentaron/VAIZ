/**
 * VAIZ — Image Generator
 *
 * plan.json の各 scene.image_prompt を Cloudflare Workers AI に投げて
 * シーン画像を生成する。
 *
 * 使い方: bun run scripts/video/images.mjs
 * 環境変数:
 *   CF_ACCOUNT_ID, CF_API_TOKEN      (必須)
 *   CF_IMAGE_MODEL                   モデルを固定する（既定は階梯から自動選択）
 *   VAIZ_TRY_NATIVE_VERTICAL=0       未検証の縦生成モデルを試さない
 *   VAIZ_IMAGE_NEURONS               画像に使うニューロン上限（既定 8000）
 * 入力: out/plan.json
 * 出力: out/img/{0..N}.jpg, out/img/manifest.json
 *
 * ■ 以前との違い
 *
 * 1. 縦で直接生成できるモデルを先に試す（lib/cf-image.mjs の階梯）。
 *    成功すれば render.mjs は «ぼかし背景に正方形を貼る» 必要がなくなり、
 *    画面全部が絵になる。失敗しても flux-1-schnell に下がるだけ。
 * 2. 7 枚の画を 1 本の映画に見せる（lib/style.mjs）。
 *    全シーンに同じスタイルバイブルを足し、シードを揃える。
 * 3. steps を 4 から 8（schnell の上限）に上げた。
 *    1 枚 96 ニューロン、7 枚で 672。無料枠 10,000 に対して余裕がある。
 * 4. manifest.json を出す。render.mjs が «この画は縦か正方形か» を
 *    推測ではなく事実として読めるようにするため。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  decodeImageJson,
  extensionFor,
  IMAGE_MODELS,
  isRetryable,
  modelLadder,
  HERO_MODEL,
  IMAGE_NEURON_BUDGET,
  useHero,
  shouldFallBack,
} from './lib/cf-image.mjs';
import { buildPrompt, pickStyle } from './lib/style.mjs';
import {
  better,
  judge,
  parseVerdict,
  repairPrompt,
  repairSeed,
  VISION_MODEL,
  VISION_NEURONS,
  VISION_PROMPT,
} from './lib/vision-check.mjs';


/**
 * HTTP ステータスを載せて投げ直すためのエラー。
 * @typedef {Error & { status?: number }} HttpError
 */

/** @typedef {import('./lib/cf-image.mjs').ImageModel} ImageModel */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT_DIR, 'out');
const IMG_DIR = path.join(OUT_DIR, 'img');
const MANIFEST = path.join(IMG_DIR, 'manifest.json');

const MAX_ATTEMPTS = 4;
/** Workers AI の API の根。テストで手元の偽サーバへ向けるためだけに上書きできる */
const CF_API_BASE = process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4';
const MAX_BACKOFF_MS = 30_000;

// ═══════════════════════════════════════════════════════════════
// Cloudflare Workers AI
// ═══════════════════════════════════════════════════════════════
/**
 * 1 枚生成する。モデルの `kind` に応じて JSON か multipart で投げる。
 *
 * @param {ImageModel} model
 * @param {{ prompt: string, negative: string, seed: number }} args
 * @returns {Promise<Buffer>}
 */
async function generateImage(model, args) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_API_TOKEN;
  if (!accountId) throw new Error('CF_ACCOUNT_ID is not set');
  if (!token) throw new Error('CF_API_TOKEN is not set');

  const url = `${CF_API_BASE}/accounts/${accountId}/ai/run/${model.id}`;
  const fields = model.build(args);

  /** @type {RequestInit} */
  let init;
  if (model.kind === 'multipart') {
    // multipart のときは Content-Type を自分で付けない。
    // boundary を fetch に決めさせる必要がある。
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null) form.append(k, String(v));
    }
    init = { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form };
  } else {
    init = {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
    };
  }

  const res = await fetch(url, init);

  if (!res.ok) {
    const body = await res.text();
    /** @type {HttpError} */
    const err = new Error(`CF Workers AI ${res.status}: ${body.substring(0, 300)}`);
    err.status = res.status;
    throw err;
  }

  // 生のバイナリで返るモデルもある
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('image')) return Buffer.from(await res.arrayBuffer());

  return decodeImageJson(/** @type {{ image?: string }} */ (await res.json()));
}

/**
 * 画を視覚モデルに見せて判定を受け取る。失敗したら null（= 検品できず、止めない）。
 *
 * 送る前に 448 幅へ縮める（判定には十分で、リクエストが 1/5 になる）。
 * Llama 3.2 Vision は初回に «agree»（Meta のライセンス同意）を求めるので、
 * そう返されたら一度だけ同意してから投げ直す。
 *
 * @param {string} file
 * @returns {Promise<import('./lib/vision-check.mjs').Verdict | null>}
 */
async function inspectImage(file) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_API_TOKEN;
  if (!accountId || !token) return null;
  const url = `${CF_API_BASE}/accounts/${accountId}/ai/run/${VISION_MODEL}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  let small;
  try {
    small = execFileSync('ffmpeg', [
      '-v', 'error', '-i', file, '-vf', 'scale=448:-2', '-frames:v', '1', '-q:v', '4',
      '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1',
    ]);
  } catch {
    return null;
  }
  const body = JSON.stringify({
    prompt: VISION_PROMPT,
    image: [...small],
    max_tokens: 120,
    temperature: 0,
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers, body });
      const text = await res.text();
      if (!res.ok) {
        if (attempt === 0 && /agree/i.test(text)) {
          await fetch(url, { method: 'POST', headers, body: JSON.stringify({ prompt: 'agree' }) });
          continue;
        }
        console.warn(`        vision check unavailable (HTTP ${res.status}) — keeping the image`);
        return null;
      }
      const json = JSON.parse(text);
      return parseVerdict(json?.result?.response ?? json?.response);
    } catch (err) {
      console.warn(`        vision check failed (${err.message}) — keeping the image`);
      return null;
    }
  }
  return null;
}

/**
 * 全シーンを検品し、落ちた画は 1 回だけ «シードを変え、問題を避けるよう明示して» 描き直す。
 * 描き直した方が良ければ差し替え、そうでなければ元の画を残す。予算を超えるなら描き直さない。
 *
 * @param {{ produced: Array<{ index: number, file: string, model: string, check?: unknown }>, scenes: Array<{ image_prompt: string }>, style: ReturnType<typeof pickStyle>, models: ImageModel[], neurons: number }} input
 * @returns {Promise<number>} 使ったニューロン（検品 + 描き直し）
 */
async function reviewAndRepair({ produced, scenes, style, models, neurons }) {
  let spent = 0;
  let repaired = 0;
  console.log(`\nReviewing images with ${VISION_MODEL.split('/').pop()}...`);
  for (const p of produced) {
    const file = path.join(IMG_DIR, p.file);
    const verdict = await inspectImage(file);
    spent += VISION_NEURONS;
    const first = judge(verdict);
    p.check = { score: verdict?.score ?? null, issues: first.issues, repaired: false };
    if (!verdict) continue;
    console.log(
      `  [${p.index}] score ${verdict.score}/10` +
        (first.pass ? ' — ok' : ` — ${first.issues.join(', ')} (${verdict.reason})`),
    );
    if (first.pass) continue;

    const model = models.find((m) => m.id === p.model);
    if (!model) continue;
    if (neurons + spent + model.neurons + VISION_NEURONS > IMAGE_NEURON_BUDGET) {
      console.log(`  [${p.index}] not repainting: the neuron budget would be exceeded`);
      continue;
    }
    const args = {
      prompt: buildPrompt(
        repairPrompt(scenes[p.index].image_prompt, first.issues),
        style.positive,
        model.maxPromptChars,
      ),
      negative: model.supportsNegative ? style.negative : '',
      seed: model.supportsSeed ? repairSeed(style.seed, p.index) : 0,
    };
    let buf;
    try {
      buf = await generateImage(model, args);
    } catch (err) {
      console.warn(`  [${p.index}] repaint failed (${err.message}) — keeping the original`);
      continue;
    }
    spent += model.neurons;
    const candidate = path.join(IMG_DIR, `${p.index}.retry.${extensionFor(buf)}`);
    await fs.writeFile(candidate, buf);
    const second = await inspectImage(candidate);
    spent += VISION_NEURONS;
    if (better(verdict, second) === 'b') {
      const finalPath = path.join(IMG_DIR, `${p.index}.${extensionFor(buf)}`);
      await fs.rm(file, { force: true });
      await fs.rename(candidate, finalPath);
      p.file = path.basename(finalPath);
      p.check = { score: second?.score ?? null, issues: judge(second).issues, repaired: true };
      repaired++;
      console.log(`  [${p.index}] repainted → score ${second?.score ?? '?'}/10 (kept)`);
    } else {
      await fs.rm(candidate, { force: true });
      console.log(`  [${p.index}] repaint was not better — keeping the original`);
    }
  }
  console.log(`Review done: ${repaired} image(s) repainted, ~${spent} neurons`);
  return spent;
}

/** すでに生成済みのシーンがあれば読み飛ばす（途中失敗からの再開用） */
async function existingImage(i) {
  for (const ext of ['jpg', 'png', 'webp']) {
    const p = path.join(IMG_DIR, `${i}.${ext}`);
    try {
      const st = await fs.stat(p);
      if (st.size > 0) return p;
    } catch {
      /* not found */
    }
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════
// 階梯を下りながら全シーンを生成する
// ═══════════════════════════════════════════════════════════════
/**
 * 主役（フック）の 1 枚を HERO_MODEL で作る。成功すればパス、だめなら null。
 * 再試行は 429/5xx だけ。400/404 などはモデル側の形の問題なので即あきらめる。
 * @param {number} i
 * @param {string} scenePrompt
 * @param {ReturnType<typeof pickStyle>} style
 * @returns {Promise<string | null>}
 */
async function tryHero(i, scenePrompt, style) {
  const args = {
    prompt: buildPrompt(scenePrompt, style.positive, HERO_MODEL.maxPromptChars),
    negative: '',
    seed: style.seed,
  };
  let delay = 2000;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      console.log(`  [${i}] ${HERO_MODEL.label} (attempt ${attempt}/${MAX_ATTEMPTS})...`);
      const buf = await generateImage(HERO_MODEL, args);
      if (buf.length === 0) throw new Error('empty image payload');
      const outPath = path.join(IMG_DIR, `${i}.${extensionFor(buf)}`);
      await fs.writeFile(outPath, buf);
      console.log(
        `  [${i}] hero saved ${path.basename(outPath)} ` +
          `(${(buf.length / 1024).toFixed(0)} KB, ~${HERO_MODEL.neurons} neurons)`,
      );
      return outPath;
    } catch (err) {
      if (!isRetryable(err) || attempt === MAX_ATTEMPTS) {
        console.warn(`  [${i}] hero model unavailable (${err.message}) — using the normal ladder.`);
        return null;
      }
      console.warn(`  [${i}] ${err.message} — retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, MAX_BACKOFF_MS);
    }
  }
  return null;
}

/**
 * @param {{ scenes: Array<{ image_prompt: string }>, style: ReturnType<typeof pickStyle>, ladder: ImageModel[], hero?: boolean }} input
 */
async function generateAll({ scenes, style, ladder, hero = false }) {
  await fs.mkdir(IMG_DIR, { recursive: true });

  /** 階梯の現在位置。400/404 を食らったら進める（この実行中は戻らない） */
  let tier = 0;
  let neurons = 0;
  /** @type {Array<{ index: number, file: string, model: string, vertical: boolean, width: number, height: number }>} */
  const produced = [];

  for (let i = 0; i < scenes.length; i++) {
    const cached = await existingImage(i);
    if (cached) {
      console.log(`  [${i}] already exists — skipping (${path.basename(cached)})`);
      produced.push({
        index: i,
        file: path.basename(cached),
        model: ladder[tier].id,
        vertical: ladder[tier].vertical,
        width: ladder[tier].width,
        height: ladder[tier].height,
      });
      continue;
    }

    let delay = 2000;
    let saved = null;
    /** @type {ImageModel | null} この 1 枚を作ったモデル（主役なら HERO_MODEL） */
    let madeBy = null;

    // フックだけは主役モデルで 1 度だけ狙う。外れたら黙って通常の階梯へ戻る
    // （«主役が撮れなかった» で動画を落とすことは無い）。
    if (i === 0 && hero) {
      saved = await tryHero(i, scenes[i].image_prompt, style);
      if (saved) {
        neurons += HERO_MODEL.neurons;
        madeBy = HERO_MODEL;
      }
    }

    while (!saved) {
      const model = ladder[tier];
      const prompt = buildPrompt(scenes[i].image_prompt, style.positive, model.maxPromptChars);
      const args = {
        prompt,
        negative: model.supportsNegative ? style.negative : '',
        // シードを «全シーン同じ» にするのが継続性の要。
        // 1 枚ごとに変えると画の癖が揃わない。
        seed: model.supportsSeed ? style.seed : 0,
      };

      let attempt = 0;
      for (attempt = 1; attempt <= MAX_ATTEMPTS && !saved; attempt++) {
        try {
          console.log(`  [${i}] ${model.label} (attempt ${attempt}/${MAX_ATTEMPTS})...`);
          const buf = await generateImage(model, args);
          if (buf.length === 0) throw new Error('empty image payload');

          const outPath = path.join(IMG_DIR, `${i}.${extensionFor(buf)}`);
          await fs.writeFile(outPath, buf);
          saved = outPath;
          neurons += model.neurons;
          console.log(
            `  [${i}] saved ${path.basename(outPath)} ` +
              `(${(buf.length / 1024).toFixed(0)} KB, ~${model.neurons} neurons)`,
          );
        } catch (err) {
          // リクエストが直らない失敗 → 階梯を下る（再試行しない）
          if (shouldFallBack(err.status) && tier < ladder.length - 1) {
            console.warn(
              `  [${i}] ${model.id} rejected the request (HTTP ${err.status}) — ` +
                `falling back to ${ladder[tier + 1].id}.`,
            );
            if (!model.verified) {
              console.warn(
                '        (expected while Cloudflare has not documented this model\'s ' +
                  'multipart fields; the pipeline is not broken)',
              );
            }
            tier += 1;
            break;
          }
          if (!isRetryable(err) || attempt === MAX_ATTEMPTS) {
            console.error(`  [${i}] failed: ${err.message}`);
            throw err;
          }
          console.warn(`  [${i}] ${err.message} — retrying in ${delay}ms`);
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, MAX_BACKOFF_MS);
        }
      }
    }

    const m = madeBy || ladder[tier];
    produced.push({
      index: i,
      file: path.basename(saved),
      model: m.id,
      vertical: m.vertical,
      width: m.width,
      height: m.height,
    });
  }

  return { produced, neurons, model: ladder[tier] };
}

// ═══════════════════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════════════════
async function main() {
  console.log('=== VAIZ Image Generator ===');

  const plan = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'plan.json'), 'utf-8'));
  if (!plan.scenes || plan.scenes.length === 0) throw new Error('plan.json has no scenes');

  const style = pickStyle(plan);
  const ladder = modelLadder({ scenes: plan.scenes.length });

  console.log(`Scenes      : ${plan.scenes.length}`);
  console.log(`Style       : ${style.name} (seed ${style.seed})`);
  console.log(`Model ladder: ${ladder.map((m) => m.id.split('/').pop()).join(' → ')}`);

  const hero = useHero({ scenes: plan.scenes.length, ladder });
  if (hero) console.log(`Hero    : scene 0 with ${HERO_MODEL.id} (~${HERO_MODEL.neurons} neurons)`);
  const gen = await generateAll({ scenes: plan.scenes, style, ladder, hero });
  const { produced, model } = gen;
  let neurons = gen.neurons;

  // 検品と描き直し（VAIZ_IMAGE_CHECK=0 で止める）
  if (process.env.VAIZ_IMAGE_CHECK !== '0') {
    neurons += await reviewAndRepair({
      produced,
      scenes: plan.scenes,
      style,
      models: [HERO_MODEL, ...ladder],
      neurons,
    });
  }

  // render.mjs への契約。«縦で来たか» を推測させないために残す。
  const allVertical = produced.every((p) => p.vertical);
  await fs.writeFile(
    MANIFEST,
    `${JSON.stringify(
      {
        model: model.id,
        style: style.name,
        seed: style.seed,
        vertical: allVertical,
        width: model.width,
        height: model.height,
        neurons,
        images: produced,
        generatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );

  console.log(
    `Done. ${produced.length} images in out/img/ ` +
      `(${allVertical ? 'native vertical' : `${model.width}x${model.height}`}, ` +
      `~${neurons} neurons used)`,
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err);
    process.exit(1);
  });
}

export { existingImage, generateAll, IMAGE_MODELS };
