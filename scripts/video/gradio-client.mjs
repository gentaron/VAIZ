/**
 * VAIZ — Gradio Space を HTTP だけで呼ぶ最小クライアント
 *
 * @gradio/client を入れない理由: 依存を増やさないため（このリポジトリの
 * 依存は budoux と zod だけ）と、使うのが 4 本の HTTP 呼び出しだけだから。
 *
 *   GET  /gradio_api/info                     エンドポイントと引数の数を確かめる
 *   POST /gradio_api/upload                   画像を Space に置く → サーバ側のパス
 *   POST /gradio_api/call/{api}               {data:[...]} → {event_id}
 *   GET  /gradio_api/call/{api}/{event_id}    SSE。complete か error で終わる
 *
 * HF_TOKEN を Bearer で付けると、ZeroGPU の枠は «そのアカウントの» 無料枠から
 * 引かれる（付けないと匿名枠で、ずっと小さい）。
 */

import { classifyFailure, parseSse, videoFileFrom } from './lib/i2v.mjs';

export class SpaceError extends Error {
  /**
   * @param {string} message
   * @param {'quota' | 'transient' | 'broken' | 'scene'} kind
   */
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

/**
 * @param {{
 *   base: string,                  // https://owner-space.hf.space
 *   token?: string,
 *   fetch?: typeof fetch,
 *   timeoutMs?: number,
 * }} opts
 */
export function gradioClient({ base, token, fetch: f = fetch, timeoutMs = 600_000 }) {
  const root = base.replace(/\/+$/, '');
  /** @returns {Record<string, string>} */
  const auth = () => (token ? { Authorization: `Bearer ${token}` } : {});

  /**
   * @param {string} url
   * @param {RequestInit} [init]
   * @param {number} [ms]
   */
  async function req(url, init = {}, ms = 60_000) {
    let res;
    try {
      res = await f(url, {
        ...init,
        headers: { ...auth(), ...(init.headers || {}) },
        signal: AbortSignal.timeout(ms),
      });
    } catch (err) {
      const msg = `${url}: ${/** @type {Error} */ (err).message || err}`;
      throw new SpaceError(msg, classifyFailure(msg));
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      const msg = `${url}: HTTP ${res.status} ${text}`;
      throw new SpaceError(msg, classifyFailure(msg, res.status));
    }
    return res;
  }

  return {
    /** エンドポイント一覧。眠っている Space はここで起こされる（最大 5 分待つ）。 */
    async info() {
      const res = await req(`${root}/gradio_api/info`, {}, 300_000);
      return res.json();
    },

    /**
     * @param {Uint8Array} bytes
     * @param {string} name
     * @param {string} mime
     * @returns {Promise<{ path: string, meta: { _type: string }, orig_name: string }>}
     */
    async upload(bytes, name, mime) {
      const form = new FormData();
      form.append('files', new Blob([bytes], { type: mime }), name);
      const res = await req(`${root}/gradio_api/upload`, { method: 'POST', body: form }, 120_000);
      const paths = await res.json();
      if (!Array.isArray(paths) || typeof paths[0] !== 'string') {
        throw new SpaceError(`upload returned ${JSON.stringify(paths).slice(0, 200)}`, 'broken');
      }
      return { path: paths[0], meta: { _type: 'gradio.FileData' }, orig_name: name };
    },

    /**
     * 呼んで、終わるまで待つ。
     * @param {string} apiName "/run" のように先頭に / を付ける
     * @param {unknown[]} data
     * @returns {Promise<unknown[]>}
     */
    async call(apiName, data) {
      const start = await req(
        `${root}/gradio_api/call${apiName}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data }),
        },
        120_000,
      );
      const { event_id: eventId } = /** @type {{ event_id?: string }} */ (await start.json());
      if (!eventId) throw new SpaceError('call returned no event_id', 'broken');

      // SSE は complete / error の後にサーバ側から閉じられるので、本文を丸ごと読めばよい。
      // ZeroGPU の待ち行列 + 生成で数分かかることがある。
      const stream = await req(`${root}/gradio_api/call${apiName}/${eventId}`, {}, timeoutMs);
      const parsed = parseSse(await stream.text());
      if (!parsed.ok) throw new SpaceError(parsed.error, classifyFailure(parsed.error));
      return parsed.data || [];
    },

    /**
     * 出力の動画を落とす。
     * @param {unknown[]} data
     * @returns {Promise<Uint8Array>}
     */
    async downloadVideo(data) {
      const file = videoFileFrom(data);
      if (!file) throw new SpaceError(`no video in output: ${JSON.stringify(data).slice(0, 200)}`, 'scene');
      return this.downloadFile(file);
    },

    /**
     * 出力のファイル（FileData）を落とす。音声でも動画でも同じ。
     * @param {{ url?: string, path?: string }} file
     * @returns {Promise<Uint8Array>}
     */
    async downloadFile(file) {
      // 出力の url は Space の返答そのもの。別のホストを指していたら HF_TOKEN を
      // そこへ送ってしまうので、Space 自身のオリジンのときだけ従う（他は path で取り直す）。
      let url = null;
      if (file.url) {
        try {
          if (new URL(file.url).origin === new URL(root).origin) url = file.url;
        } catch {
          /* 壊れた URL は path にフォールバック */
        }
      }
      if (!url && file.path) url = `${root}/gradio_api/file=${encodeURI(file.path)}`;
      if (!url) throw new SpaceError(`output file has no usable url/path: ${JSON.stringify(file).slice(0, 200)}`, 'scene');
      const res = await req(url, {}, 300_000);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
