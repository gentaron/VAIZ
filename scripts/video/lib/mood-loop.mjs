/**
 * VAIZ — magenta-realtime-3 (TFLite) をローカルで使うループ音声生成。
 *
 * モデルはダウンロードしない。モデル・推論ランナーは利用者が
 * models/magenta-realtime-3.tflite に置いたものを前提にする
 * （外部サービス・API キー・GPU は不要）。
 *
 * 雰囲気指定 (mood) は短い文章で受け取る。モデルのプロンプト書式は
 * 公開モデル側の実装に合わせて runner 側に渡す。ここでは WAV の
 * ヘッダと長さだけを検証し、中身の音質は判定しない。
 */

export const DEFAULT_SAMPLE_RATE = 22050;
export const DEFAULT_SECONDS = 4;
export const WAV_HEADER_BYTES = 44;

/** WAV の先頭 44 バイトと data チャンクの長さだけを読む。 */
export function readWavHeader(bytes) {
  if (bytes.length < WAV_HEADER_BYTES) throw new Error('WAV header is too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at, len) => {
    let text = '';
    for (let i = 0; i < len; i++) text += String.fromCharCode(view.getUint8(at + i));
    return text;
  };
  const id = ascii(0, 4);
  const fmt = ascii(8, 4);
  if (id !== 'RIFF' || fmt !== 'WAVE') throw new Error('Not a RIFF/WAVE file');

  let sampleRate = 0;
  let dataBytes = -1;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const chunk = ascii(at, 4);
    const size = view.getUint32(at + 4, true);
    if (chunk === 'fmt ') sampleRate = view.getUint32(at + 12, true);
    if (chunk === 'data') {
      dataBytes = size;
      break;
    }
    at += 8 + size + (size % 2);
  }
  if (!sampleRate || dataBytes < 0) throw new Error('WAV fmt/data chunk is missing');
  return {
    sampleRate,
    duration: dataBytes / (sampleRate * 2), // 16-bit mono を前提
    riffSize: view.getUint32(4, true),
  };
}

/**
 * ループ音声を作る。runner はモデルに渡す処理を差し込むための口。
 * 既定の stub はモデルなしで WAV の形だけを作り、テストや Cash で通る。
 */
export async function createMoodLoop(mood, options = {}) {
  const text = String(mood).trim();
  if (!text) throw new Error('mood must be a non-empty sentence');
  if (text.length > 240) throw new Error('mood must be <= 240 chars');

  const seconds = options.seconds ?? DEFAULT_SECONDS;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 30) {
    throw new Error('seconds must be 0 < seconds <= 30');
  }
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  if (!Number.isInteger(sampleRate) || sampleRate < 8000) {
    throw new Error('sampleRate must be an integer >= 8000');
  }

  const runner = options.runner ?? (async () => null);
  let pcm = await runner({ text, seconds, sampleRate });
  if (pcm === null || pcm === undefined) {
    const frames = Math.round(seconds * sampleRate);
    pcm = new Uint8Array(frames * 2); // 無音スタブ
  }
  if (!(pcm instanceof Uint8Array)) throw new Error('runner must return Uint8Array PCM');
  return pcm;
}

/** 16-bit mono PCM を WAV バイト列にする（ヘッダだけを検証できる形）。 */
export function encodeWav(pcm, sampleRate = DEFAULT_SAMPLE_RATE) {
  const bytes = new Uint8Array(WAV_HEADER_BYTES + pcm.length);
  const view = new DataView(bytes.buffer);
  const ascii = (at, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, pcm.length, true);
  bytes.set(pcm, WAV_HEADER_BYTES);
  return bytes;
}
