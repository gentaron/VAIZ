import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { gradioClient, SpaceError } from '../scripts/video/gradio-client.mjs';
import { sceneClipChain } from '../scripts/video/lib/ffgraph.mjs';
import {
  checkEndpoint,
  classifyFailure,
  MAX_STRETCH,
  motionPrompt,
  NEGATIVE_PROMPT,
  parseSse,
  providerOrder,
  requestSeconds,
  retimePlan,
  scenePriority,
  spaceProviders,
  spaceSubdomain,
  videoFileFrom,
} from '../scripts/video/lib/i2v.mjs';

// 画を動かす段は «失敗しても動画は出る» 作りなので、壊れても例外にならず
// 「静止画のまま」か「変な尺のクリップ」として出てくる。だから判断部分を固定する。

describe('scenePriority', () => {
  test('無料枠はフック → 着地 → 中盤の順に使う', () => {
    expect(scenePriority(7)).toEqual([0, 6, 1, 2, 3, 4, 5]);
  });
  test('上限で切る（枠の少ない日に冒頭と最後だけ動かす）', () => {
    expect(scenePriority(7, 2)).toEqual([0, 6]);
  });
  test('1 本・0 本でも壊れない', () => {
    expect(scenePriority(1)).toEqual([0]);
    expect(scenePriority(0)).toEqual([]);
  });
});

describe('retimePlan', () => {
  test('長いクリップは切るだけ（遅くしない）', () => {
    expect(retimePlan(5, 4)).toEqual({ stretch: 1, hold: 0 });
  });
  test('少し短いクリップは遅くして埋める', () => {
    const r = retimePlan(5, 7);
    expect(r.stretch).toBeCloseTo(1.4, 3);
    expect(r.hold).toBe(0);
  });
  test(`${MAX_STRETCH} 倍より遅くせず、足りない分は最後のコマで止める`, () => {
    const r = retimePlan(3, 7.4);
    expect(r.stretch).toBe(MAX_STRETCH);
    expect(r.hold).toBeCloseTo(7.4 - 3 * MAX_STRETCH, 3);
  });
  test('遅くした長さ + 止める長さ = シーンの尺', () => {
    for (const [c, n] of [[5, 6.1], [2, 9], [4.9, 5]]) {
      const r = retimePlan(c, n);
      expect(c * r.stretch + r.hold).toBeCloseTo(n, 2);
    }
  });
  test('0 秒・NaN は弾く（ゼロ除算の動画を作らない）', () => {
    expect(() => retimePlan(0, 5)).toThrow();
    expect(() => retimePlan(Number.NaN, 5)).toThrow();
  });
});

describe('requestSeconds', () => {
  test('モデルの上限で頭打ち、下限で底打ち', () => {
    expect(requestSeconds(7.3, { minSeconds: 0.5, maxSeconds: 5 })).toBe(5);
    expect(requestSeconds(0.2, { minSeconds: 1, maxSeconds: 5 })).toBe(1);
    expect(requestSeconds(4.26, { minSeconds: 1, maxSeconds: 5 })).toBe(4.3);
  });
});

describe('motionPrompt', () => {
  test('プランナーの motion_prompt を優先し、カメラと安定性の注文を足す', () => {
    const p = motionPrompt({ image_prompt: 'a cat', motion_prompt: 'the cat blinks slowly.' }, 0);
    expect(p.startsWith('the cat blinks slowly. Camera: slow cinematic dolly-in.')).toBe(true);
    expect(p).toContain('no text');
  });
  test('motion_prompt が無ければ image_prompt から作る', () => {
    expect(motionPrompt({ image_prompt: 'a lighthouse at dusk.' }, 1)).toContain(
      'a lighthouse at dusk, natural lifelike motion. Camera: gentle pull-back.',
    );
  });
  test('隣り合うシーンでカメラの動きが変わる', () => {
    const cams = [0, 1, 2, 3].map((i) => motionPrompt({ image_prompt: 'x' }, i).match(/Camera: ([^.]+)/)[1]);
    expect(new Set(cams).size).toBe(4);
  });
  test('ネガティブで文字と静止を禁じる', () => {
    expect(NEGATIVE_PROMPT).toContain('字幕');
    expect(NEGATIVE_PROMPT).toContain('静止');
    expect(NEGATIVE_PROMPT).toContain('text');
  });
});

describe('providerOrder', () => {
  test('既定は wan22 → ltx25（GPU サーバが無ければ local は飛ばす）', () => {
    expect(providerOrder({})).toEqual(['wan22', 'ltx25']);
  });
  test('VAIZ_I2V_URL があれば local を先頭に', () => {
    expect(providerOrder({ VAIZ_I2V_URL: 'http://gpu:8000' })).toEqual(['local', 'wan22', 'ltx25']);
  });
  test('off で止める・未知の名前と重複は落とす', () => {
    expect(providerOrder({ VAIZ_I2V_PROVIDERS: 'off' })).toEqual([]);
    expect(providerOrder({ VAIZ_I2V_PROVIDERS: 'ltx25, veo, ltx25,wan22' })).toEqual(['ltx25', 'wan22']);
  });
});

describe('spaceSubdomain', () => {
  test('Owner/Space.Name → owner-space-name', () => {
    expect(spaceSubdomain('Lightricks/LTX-2.5')).toBe('lightricks-ltx-2-5');
    expect(spaceSubdomain('zerogpu-aoti/wan2-2-fp8da-aoti-faster')).toBe('zerogpu-aoti-wan2-2-fp8da-aoti-faster');
  });
});

describe('spaceProviders の引数（各 Space の app.py が契約）', () => {
  const file = { path: '/tmp/x.jpg', meta: { _type: 'gradio.FileData' }, orig_name: 'x.jpg' };
  const input = { imageFile: file, prompt: 'p', negative: 'n', seconds: 4.3, seed: 7 };
  const { wan22, ltx25 } = spaceProviders();

  test('wan22: generate_video(image, prompt, steps, negative, duration, g1, g2, seed, randomize)', () => {
    const args = wan22.buildArgs(input);
    expect(args.length).toBe(wan22.arity);
    expect(args).toEqual([file, 'p', 6, 'n', 4.3, 1, 1, 7, false]);
    expect(wan22.apiName).toBe('/generate_video');
  });
  test('ltx25: run(prompt, image, h, w, duration, seed, decoder, auto, randomize, enhance) — 縦 832x1472', () => {
    const args = ltx25.buildArgs(input);
    expect(args.length).toBe(ltx25.arity);
    expect(args.slice(0, 4)).toEqual(['p', file, 1472, 832]);
    expect(args[4]).toBe(4.5); // 0.5 刻みに丸める
    expect(args[5]).toBe(7); // 固定シード（シーン間で揃える）
    expect(args[8]).toBe(false); // randomize しない
    expect(ltx25.apiName).toBe('/run');
  });
  test('Space は環境変数で差し替えられる', () => {
    expect(spaceProviders({ VAIZ_I2V_WAN_SPACE: 'me/wan' }).wan22.space).toBe('me/wan');
  });
});

describe('checkEndpoint', () => {
  const p = { apiName: '/run', arity: 3 };
  test('名前と引数の数が合えば通す', () => {
    expect(checkEndpoint({ named_endpoints: { '/run': { parameters: [1, 2, 3] } } }, p)).toEqual({ ok: true });
  });
  test('引数が増えた Space は呼ばない（無料枠を無駄にしない）', () => {
    const r = checkEndpoint({ named_endpoints: { '/run': { parameters: [1, 2, 3, 4] } } }, p);
    expect(r.ok).toBe(false);
  });
  test('エンドポイントが消えたら呼ばない', () => {
    const r = checkEndpoint({ named_endpoints: { '/other': { parameters: [] } } }, p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('/other');
  });
});

describe('parseSse', () => {
  test('heartbeat を読み飛ばして complete を取る', () => {
    const body = 'event: heartbeat\ndata: null\n\nevent: generating\ndata: null\n\nevent: complete\ndata: [{"video":{"url":"u"}},7]\n\n';
    expect(parseSse(body)).toEqual({ ok: true, data: [{ video: { url: 'u' } }, 7] });
  });
  test('error の中身を拾う（null でも失敗として返す）', () => {
    expect(parseSse('event: error\ndata: "You have exceeded your GPU quota"\n\n')).toEqual({
      ok: false,
      error: 'You have exceeded your GPU quota',
    });
    expect(parseSse('event: error\ndata: null\n\n').ok).toBe(false);
  });
  test('complete が来ずに終わったら失敗', () => {
    expect(parseSse('event: heartbeat\ndata: null\n\n').ok).toBe(false);
  });
  test('CRLF でも読める', () => {
    expect(parseSse('event: complete\r\ndata: [1]\r\n\r\n')).toEqual({ ok: true, data: [1] });
  });
});

describe('videoFileFrom', () => {
  test('Gradio 4+ の {video, subtitles}・素の FileData・文字列の 3 形', () => {
    expect(videoFileFrom([{ video: { url: 'u', path: 'p' }, subtitles: null }])).toEqual({ url: 'u', path: 'p' });
    expect(videoFileFrom([{ path: 'p' }])).toEqual({ url: undefined, path: 'p' });
    expect(videoFileFrom(['p'])).toEqual({ path: 'p' });
    expect(videoFileFrom([null])).toBeNull();
  });
});

describe('classifyFailure', () => {
  test('枠切れは quota（HF の Space は全部止める）', () => {
    expect(classifyFailure('You have exceeded your GPU quota (60s requested vs. 12s left)')).toBe('quota');
  });
  test('起動中・混雑・5xx は transient（1 回だけ待つ）', () => {
    expect(classifyFailure('Space is sleeping')).toBe('transient');
    expect(classifyFailure('x', 503)).toBe('transient');
    expect(classifyFailure('x', 429)).toBe('transient');
  });
  test('404 / 401 / 契約違反は broken（今日はもう呼ばない）', () => {
    expect(classifyFailure('x', 404)).toBe('broken');
    expect(classifyFailure('endpoint /run takes 11 parameters, expected 10')).toBe('broken');
  });
  test('それ以外はそのシーンだけの失敗', () => {
    expect(classifyFailure('Input image rejected')).toBe('scene');
  });
});

describe('sceneClipChain', () => {
  const base = { index: 2, input: 2, need: 7.25, stretch: 1.45, hold: 0, vertical: true };

  test('出口は画像のシーンと同じ形（xfade が繋げる条件）', () => {
    const [c] = sceneClipChain(base);
    expect(c.startsWith('[2:v]setpts=PTS-STARTPTS')).toBe(true);
    expect(c.endsWith('format=yuv420p,setsar=1,settb=AVTB,setrange=unknown[v2]')).toBe(true);
    expect(c).toContain('crop=1080:1920');
  });
  test('リミテッド → フルレンジに広げ、旗は落とす（二重圧縮の防止）', () => {
    const [c] = sceneClipChain(base);
    expect(c).toContain('in_range=tv:out_range=pc');
    expect(c).toContain('setrange=unknown[v2]');
  });
  test('遅くしてから補間し、尺ちょうどで切る', () => {
    const [c] = sceneClipChain(base);
    const iStretch = c.indexOf('setpts=1.4500*PTS');
    const iInterp = c.indexOf('minterpolate=fps=30');
    const iTrim = c.indexOf('trim=duration=7.250');
    expect(iStretch).toBeGreaterThan(-1);
    expect(iInterp).toBeGreaterThan(iStretch);
    expect(iTrim).toBeGreaterThan(iInterp);
    // 補間は拡大の前（1080x1920 で補間すると 9 倍遅い）
    expect(iInterp).toBeLessThan(c.indexOf('scale=1080:1920'));
  });
  test('止める尺があれば tpad で最後のコマを伸ばす', () => {
    const [c] = sceneClipChain({ ...base, stretch: 1.6, hold: 2.2 });
    expect(c).toContain('tpad=stop_mode=clone:stop_duration=2.200');
  });
  test('等速なら setpts の倍率を入れない', () => {
    const [c] = sceneClipChain({ ...base, stretch: 1 });
    expect(c).not.toMatch(/setpts=[\d.]+\*PTS/);
  });
  test('補間の方式を選べる', () => {
    expect(sceneClipChain({ ...base, interp: 'blend' })[0]).toContain('framerate=fps=30');
    expect(sceneClipChain({ ...base, interp: 'none' })[0]).toContain(',fps=30,');
  });
  test('縦でないクリップはぼかし帯に置く', () => {
    const chains = sceneClipChain({ ...base, vertical: false });
    expect(chains.length).toBe(4);
    expect(chains.join(';')).toContain('gblur');
    expect(chains[3].endsWith('setrange=unknown[v2]')).toBe(true);
  });
});

// ── gradioClient を本物の HTTP で通す（外へは出ない。ローカルの偽 Space） ──
describe('gradioClient（偽の Space に対して）', () => {
  /** @type {ReturnType<typeof Bun.serve>} */
  let server;
  /** @type {any[]} */
  const seen = [];
  let mode = 'ok';

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({ path: url.pathname, auth: req.headers.get('authorization') });
        if (url.pathname === '/gradio_api/info') {
          return Response.json({ named_endpoints: { '/run': { parameters: [{}, {}] } } });
        }
        if (url.pathname === '/gradio_api/upload') {
          const form = await req.formData();
          const f = /** @type {File} */ (form.get('files'));
          return Response.json([`/tmp/gradio/abc/${f.name}`]);
        }
        if (url.pathname === '/gradio_api/call/run' && req.method === 'POST') {
          const body = /** @type {{ data: unknown[] }} */ (await req.json());
          seen.push({ data: body.data });
          return Response.json({ event_id: 'ev1' });
        }
        if (url.pathname === '/gradio_api/call/run/ev1') {
          const sse =
            mode === 'quota'
              ? 'event: error\ndata: "ZeroGPU: You have exceeded your GPU quota"\n\n'
              : 'event: heartbeat\ndata: null\n\nevent: complete\ndata: [{"video":{"path":"/tmp/out.mp4","url":null},"subtitles":null},42]\n\n';
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname === '/gradio_api/file=/tmp/out.mp4') return new Response(new Uint8Array([1, 2, 3]));
        return new Response('nope', { status: 404 });
      },
    });
  });
  afterAll(() => server.stop(true));

  test('info → upload → call → SSE → download を通しで行い、トークンを毎回付ける', async () => {
    const c = gradioClient({ base: `http://localhost:${server.port}`, token: 'hf_x' });
    const info = await c.info();
    expect(checkEndpoint(info, { apiName: '/run', arity: 2 }).ok).toBe(true);
    const file = await c.upload(new Uint8Array([9]), 'scene0.jpg', 'image/jpeg');
    expect(file).toEqual({ path: '/tmp/gradio/abc/scene0.jpg', meta: { _type: 'gradio.FileData' }, orig_name: 'scene0.jpg' });
    const data = await c.call('/run', [file, 'prompt']);
    expect(data[1]).toBe(42);
    expect(seen.find((s) => s.data)?.data).toEqual([file, 'prompt']);
    expect(Array.from(await c.downloadVideo(data))).toEqual([1, 2, 3]);
    expect(seen.filter((s) => s.path).every((s) => s.auth === 'Bearer hf_x')).toBe(true);
  });

  test('枠切れは SpaceError(kind=quota) になる', async () => {
    mode = 'quota';
    const c = gradioClient({ base: `http://localhost:${server.port}` });
    const err = await c.call('/run', []).catch((e) => e);
    expect(err).toBeInstanceOf(SpaceError);
    expect(err.kind).toBe('quota');
    mode = 'ok';
  });

  test('出力の url が別ホストなら従わず、Space の path で取る（トークンを外へ送らない）', async () => {
    /** @type {string[]} */
    const asked = [];
    const spy = /** @type {typeof fetch} */ ((input, init) => {
      asked.push(String(input));
      return fetch(input, init);
    });
    const c = gradioClient({ base: `http://localhost:${server.port}`, token: 'hf_x', fetch: spy });
    const bytes = await c.downloadFile({ url: 'https://evil.example/steal', path: '/tmp/out.mp4' });
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(asked.every((u) => u.startsWith(`http://localhost:${server.port}/`))).toBe(true);

    const same = await c.downloadFile({ url: `http://localhost:${server.port}/gradio_api/file=/tmp/out.mp4` });
    expect(Array.from(same)).toEqual([1, 2, 3]);

    const err = await c.downloadFile({ url: 'https://evil.example/x' }).catch((e) => e);
    expect(err).toBeInstanceOf(SpaceError);
    expect(asked.some((u) => u.includes('evil.example'))).toBe(false);
  });

  test('404 は broken', async () => {
    const c = gradioClient({ base: `http://localhost:${server.port}` });
    const err = await c.call('/missing', []).catch((e) => e);
    expect(err.kind).toBe('broken');
  });
});
