/**
 * VAIZ — Motion（静止画を AI 動画クリップにする）
 *
 * 画像と音声が出来たあと、render の手前で走る。各シーンの画を
 * image-to-video モデルに渡し、そのシーンの尺ぶん «本当に動く» クリップを作る。
 * 方針と無料枠の使い方は lib/i2v.mjs の冒頭に書いた。
 *
 * この段は «落ちない»。どのプロバイダも使えなければ、そのシーンは
 * manifest に fallback と書かれ、render.mjs がこれまでどおり Ken Burns で動かす。
 * 終了コードが 0 以外になるのは、入力（plan / timing / 画像）が無いときだけ。
 *
 * 使い方: bun run scripts/video/motion.mjs
 * 入力: out/plan.json, out/timing.json, out/img/{i}.*, out/img/manifest.json（任意）
 * 出力: out/clips/{i}.mp4, out/clips/manifest.json
 *
 * 環境変数:
 *   VAIZ_I2V_PROVIDERS   既定 "local,wan22,ltx25"。"off" で全シーン Ken Burns
 *   VAIZ_I2V_URL         自前 GPU サーバ（scripts/video/i2v_server.py）の URL
 *   HF_TOKEN             Hugging Face の無料アカウントのトークン（ZeroGPU 枠）
 *   VAIZ_I2V_WAN_SPACE / VAIZ_I2V_LTX_SPACE  Space の差し替え
 *   VAIZ_MOTION_MAX_SCENES  動かす最大シーン数（既定: 全部）
 *   VAIZ_MOTION_BUDGET_SEC  この段に使ってよい秒数（既定 1500）
 */

import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { gradioClient, SpaceError } from './gradio-client.mjs';
import { buildTimeline, H, W } from './lib/ffgraph.mjs';
import {
  motionPrompt,
  NEGATIVE_PROMPT,
  providerOrder,
  requestSeconds,
  scenePriority,
  spaceProviders,
  spaceSubdomain,
  checkEndpoint,
  MAX_STRETCH,
} from './lib/i2v.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, '..', '..', 'out');
const IMG_DIR = path.join(OUT_DIR, 'img');
const CLIP_DIR = path.join(OUT_DIR, 'clips');

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function findImage(i) {
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const p = path.join(IMG_DIR, `${i}.${ext}`);
    if (existsSync(p) && statSync(p).size > 0) return { file: p, ext };
  }
  throw new Error(`No image for scene ${i}`);
}

/**
 * 返ってきたクリップを測る。«動画として読めること» をここで確かめておかないと、
 * 壊れたファイルが render の 1 本きりのエンコードを道連れにする。
 * @param {string} file
 */
function probeClip(file) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file],
    { encoding: 'utf-8', timeout: 60_000 },
  );
  const info = JSON.parse(out);
  const v = info.streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('clip has no video stream');
  const duration = parseFloat(v.duration || info.format.duration);
  if (!(duration > 0.4)) throw new Error(`clip too short (${duration}s)`);
  const [num, den] = String(v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
  return { width: v.width, height: v.height, duration, fps: den ? num / den : 0 };
}

// ═══════════════════════════════════════════════════════════════
// プロバイダ
// ═══════════════════════════════════════════════════════════════
/**
 * @typedef {{ prompt: string, negative: string, seconds: number, seed: number,
 *             image: { bytes: Uint8Array, name: string, mime: string } }} Job
 * @typedef {{ id: string, model: string, generate: (job: Job) => Promise<Uint8Array> }} Runner
 */

/**
 * 自前 GPU サーバ。契約は i2v_server.py: POST /generate（JSON）→ video/mp4 の生バイト。
 * @param {string} url
 * @returns {Runner}
 */
function localRunner(url) {
  const root = url.replace(/\/+$/, '');
  return {
    id: 'local',
    model: 'local',
    async generate(job) {
      const res = await fetch(`${root}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_b64: Buffer.from(job.image.bytes).toString('base64'),
          prompt: job.prompt,
          negative_prompt: job.negative,
          seconds: job.seconds,
          seed: job.seed,
          width: 704,
          height: 1280,
        }),
        signal: AbortSignal.timeout(900_000),
      }).catch((err) => {
        throw new SpaceError(`local: ${err.message}`, 'broken');
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 300);
        throw new SpaceError(`local: HTTP ${res.status} ${text}`, res.status >= 500 ? 'scene' : 'broken');
      }
      const model = res.headers.get('x-vaiz-model');
      if (model) this.model = model;
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/**
 * ZeroGPU Space。呼ぶ前に /gradio_api/info で引数の数まで確かめる。
 * @param {import('./lib/i2v.mjs').SpaceProvider} p
 * @param {string | undefined} token
 * @returns {Promise<Runner>}
 */
async function spaceRunner(p, token) {
  const client = gradioClient({ base: `https://${spaceSubdomain(p.space)}.hf.space`, token });
  const check = checkEndpoint(await client.info(), p);
  if (!check.ok) throw new SpaceError(`${p.space}: ${check.reason}`, 'broken');
  return {
    id: p.id,
    model: p.space,
    async generate(job) {
      const seconds = requestSeconds(job.seconds, p);
      const imageFile = await client.upload(job.image.bytes, job.image.name, job.image.mime);
      const data = await client.call(
        p.apiName,
        p.buildArgs({ imageFile, prompt: job.prompt, negative: job.negative, seconds, seed: job.seed }),
      );
      return client.downloadVideo(data);
    },
  };
}

// ═══════════════════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════════════════
async function main() {
  console.log('=== VAIZ Motion (image-to-video) ===');
  const env = process.env;

  const plan = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'plan.json'), 'utf-8'));
  const timing = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'timing.json'), 'utf-8'));
  const timeline = buildTimeline(timing);
  const n = timeline.scenes.length;
  if (plan.scenes.length !== n) throw new Error(`Scene/timing mismatch: ${plan.scenes.length} vs ${n}`);

  let seed = 42;
  try {
    const m = JSON.parse(await fs.readFile(path.join(IMG_DIR, 'manifest.json'), 'utf-8'));
    if (Number.isInteger(m.seed) && m.seed > 0) seed = m.seed;
  } catch {
    /* 画の manifest が無くても動かせる */
  }

  await fs.mkdir(CLIP_DIR, { recursive: true });
  const manifestPath = path.join(CLIP_DIR, 'manifest.json');
  /** @type {Array<Record<string, unknown>>} */
  const scenes = Array.from({ length: n }, (_, index) => ({ index, fallback: 'kenburns', reason: 'not attempted' }));
  const writeManifest = (extra = {}) =>
    fs.writeFile(manifestPath, JSON.stringify({ target: `${W}x${H}`, scenes, ...extra }, null, 2));

  const order = providerOrder(env);
  if (order.length === 0) {
    console.log('VAIZ_I2V_PROVIDERS=off — 全シーン Ken Burns');
    scenes.forEach((s) => (s.reason = 'disabled'));
    await writeManifest({ providers: [] });
    return;
  }
  if (!env.HF_TOKEN && order.some((p) => p !== 'local')) {
    console.warn('HF_TOKEN が無い — ZeroGPU は匿名枠（ごく小さい）で試す');
  }

  const budgetMs = Number(env.VAIZ_MOTION_BUDGET_SEC || 1500) * 1000;
  const deadline = Date.now() + budgetMs;
  const maxScenes = Number(env.VAIZ_MOTION_MAX_SCENES || n);
  const spaces = spaceProviders(env);

  /** @type {Map<string, Runner | null>} null = 今日はもう使わない */
  const runners = new Map();
  let hfQuotaGone = false;
  const failures = new Map();

  /** @param {string} id */
  async function getRunner(id) {
    if (runners.has(id)) return runners.get(id);
    if (id !== 'local' && hfQuotaGone) return null;
    try {
      const r = id === 'local' ? localRunner(/** @type {string} */ (env.VAIZ_I2V_URL)) : await spaceRunner(spaces[/** @type {'wan22'|'ltx25'} */ (id)], env.HF_TOKEN);
      console.log(`  provider ${id}: ready (${r.model})`);
      runners.set(id, r);
      return r;
    } catch (err) {
      console.warn(`  provider ${id}: unavailable — ${err.message}`);
      runners.set(id, null);
      return null;
    }
  }

  /** @param {string} id @param {SpaceError | Error} err */
  function disable(id, err) {
    const kind = err instanceof SpaceError ? err.kind : 'scene';
    if (kind === 'quota') {
      console.warn(`  ${id}: ZeroGPU の無料枠が尽きた — 残りは Ken Burns / ローカル`);
      if (id !== 'local') hfQuotaGone = true;
      runners.set(id, null);
    } else if (kind === 'broken') {
      runners.set(id, null);
    } else {
      // 同じプロバイダで 2 回続けて失敗したら、その日は見切る
      const count = (failures.get(id) || 0) + 1;
      failures.set(id, count);
      if (count >= 2) runners.set(id, null);
    }
    return kind;
  }

  const targets = scenePriority(n, maxScenes);
  console.log(`Providers: ${order.join(' → ')} | scenes in priority order: ${targets.join(', ')}`);

  for (const i of targets) {
    if (Date.now() > deadline) {
      scenes[i].reason = 'time budget exhausted';
      continue;
    }
    const s = timeline.scenes[i];
    const img = findImage(i);
    // シーンの尺ぶんを頼む。モデルの上限（5 秒）で切られた分は render が
    // 最大 MAX_STRETCH 倍まで遅くして埋める（lib/i2v.mjs の retimePlan）。
    const need = s.clipDur;
    if (need > 5 * MAX_STRETCH) {
      console.log(`  scene ${i}: ${need.toFixed(1)}s は 1 本で埋まらない — 尾は最後のコマで止まる`);
    }
    const job = {
      prompt: motionPrompt(plan.scenes[i], i),
      negative: NEGATIVE_PROMPT,
      seconds: need,
      seed,
      image: { bytes: new Uint8Array(await fs.readFile(img.file)), name: `scene${i}.${img.ext}`, mime: MIME[img.ext] },
    };

    let done = false;
    const tried = [];
    for (const id of order) {
      const runner = await getRunner(id);
      if (!runner) continue;
      for (let attempt = 1; attempt <= 2 && !done; attempt++) {
        const t0 = Date.now();
        try {
          console.log(`  scene ${i}: ${id} (need ${need.toFixed(1)}s)${attempt > 1 ? ' retry' : ''}`);
          const bytes = await runner.generate(job);
          const file = path.join(CLIP_DIR, `${i}.mp4`);
          await fs.writeFile(file, bytes);
          const probe = probeClip(file);
          scenes[i] = {
            index: i,
            file: `clips/${i}.mp4`,
            provider: id,
            model: runner.model,
            ...probe,
            need: Number(need.toFixed(3)),
            seconds_taken: Math.round((Date.now() - t0) / 1000),
          };
          failures.set(id, 0);
          console.log(`    ✓ ${probe.width}x${probe.height} ${probe.duration.toFixed(2)}s @ ${probe.fps.toFixed(1)}fps in ${scenes[i].seconds_taken}s`);
          done = true;
        } catch (err) {
          const kind = disable(id, err);
          tried.push(`${id}: ${kind}: ${String(err.message).slice(0, 160)}`);
          console.warn(`    ✗ ${id} (${kind}) ${String(err.message).slice(0, 300)}`);
          if (kind === 'transient' && attempt === 1 && Date.now() + 30_000 < deadline) {
            await new Promise((r) => setTimeout(r, 20_000));
            continue;
          }
          break;
        }
      }
      if (done) break;
    }
    if (!done) {
      scenes[i] = { index: i, fallback: 'kenburns', reason: tried.join(' | ') || 'no provider available' };
    }
    await writeManifest({ providers: order }); // 途中で落ちても、そこまでの成果を render が使える
  }

  await writeManifest({ providers: order });
  const animated = scenes.filter((s) => s.file).length;
  console.log(`\n=== Motion Complete: ${animated}/${n} scenes animated, ${n - animated} Ken Burns ===`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err.message || err);
    process.exit(1);
  });
}
