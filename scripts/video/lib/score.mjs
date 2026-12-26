/**
 * 劇伴（BGM）と効果音を «その場で» 合成する。外部サービスも素材も使わない。
 *
 * 何のためか:
 *   assets/bgm に音楽が置かれていないと、動画はナレーションだけになる。
 *   声だけの縦動画は «間» が冷たく、切り替わりに手応えが無い。
 *   かといって無料の音楽生成サービスは枠・規約・ライセンスが毎月変わる。
 *   そこで、決定論的な小さなシンセをここに持つ:
 *
 *     - 画のスタイル（style.mjs）ごとに調・旋法・テンポ・明るさを決める
 *     - パッド（帯域制限ノコギリ波 2 本をデチューン）+ サブベース + 爪弾き
 *     - 簡易リバーブ（Freeverb の縮小版）で空間を作る
 *     - 効果音は別トラック: 冒頭の «ドン»、シーンの繋ぎ目ごとの «シュッ»
 *
 *   同じ動画（同じ seed）からは必ず同じ音が出る。著作権の心配も無い。
 *
 * 出力は 48kHz ステレオの Float32Array 2 本。WAV への書き出しは encodeWav。
 * BGM と効果音を分けて返すのは、BGM だけをナレーションで沈める
 * （サイドチェイン）ため。効果音まで沈めると繋ぎ目で «シュッ» が消える。
 */

export const SAMPLE_RATE = 48_000;

/** 旋法（半音の並び） */
const MODES = {
  ionian: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  aeolian: [0, 2, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  // 5 音音階は 7 音の枠に収めるため、上のオクターブを足して埋める
  minorPentatonic: [0, 3, 5, 7, 10, 12, 15],
};

/**
 * スタイルごとの音の性格。
 * root は MIDI ノート（オクターブ 3 付近）、progression は旋法の度数（0 始まり）。
 * brightness はパッドのフィルタの開き具合（0..1）、arp は爪弾きの密度（0 で無し）。
 *
 * @typedef {{
 *   root: number, mode: keyof typeof MODES, bpm: number,
 *   progression: number[], brightness: number, arp: number,
 * }} ScoreProfile
 *
 * @type {Record<string, ScoreProfile>}
 */
export const SCORE_PROFILES = {
  'editorial-cinematic': { root: 50, mode: 'aeolian', bpm: 84, progression: [0, 5, 2, 6], brightness: 0.5, arp: 0.5 },
  'architectural-minimal': { root: 48, mode: 'lydian', bpm: 72, progression: [0, 4, 5, 1], brightness: 0.6, arp: 0.25 },
  'ink-and-paper': { root: 45, mode: 'minorPentatonic', bpm: 66, progression: [0, 3, 1, 4], brightness: 0.35, arp: 0.35 },
  'long-exposure-night': { root: 42, mode: 'aeolian', bpm: 90, progression: [0, 6, 5, 4], brightness: 0.3, arp: 0.6 },
  'macro-material': { root: 52, mode: 'dorian', bpm: 76, progression: [0, 3, 0, 6], brightness: 0.45, arp: 0.4 },
  'diagrammatic-abstract': { root: 43, mode: 'ionian', bpm: 100, progression: [0, 4, 5, 3], brightness: 0.7, arp: 0.7 },
};

/**
 * スタイル名から音の性格を引く。知らない名前なら既定（editorial-cinematic）。
 * @param {string | undefined} styleName
 * @returns {ScoreProfile}
 */
export function scoreProfile(styleName) {
  return SCORE_PROFILES[styleName || ''] || SCORE_PROFILES['editorial-cinematic'];
}

/** 再現できる乱数（mulberry32） */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);

/**
 * 旋法の度数から和音（MIDI ノート列）を作る。度数 d に 3 度を 3 つ積む（7 の和音）。
 * @param {ScoreProfile} p
 * @param {number} degree
 */
export function chordNotes(p, degree) {
  const scale = MODES[p.mode];
  const note = (k) => {
    const oct = Math.floor(k / 7);
    return p.root + scale[((k % 7) + 7) % 7] + 12 * oct;
  };
  return [note(degree), note(degree + 2), note(degree + 4), note(degree + 6)];
}

// ── 帯域制限ノコギリ波のテーブル（倍音 8 本）。sin を毎サンプル呼ぶより一桁速い
const TABLE_SIZE = 4096;
const SAW = (() => {
  const t = new Float32Array(TABLE_SIZE + 1);
  for (let i = 0; i <= TABLE_SIZE; i++) {
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin((2 * Math.PI * h * i) / TABLE_SIZE) / h;
    t[i] = v * 0.55;
  }
  return t;
})();

function sawAt(phase) {
  const x = phase * TABLE_SIZE;
  const i = x | 0;
  return SAW[i] + (SAW[i + 1] - SAW[i]) * (x - i);
}

/**
 * 区間 [start, end) に、立ち上がり attack・余韻 release の台形エンベロープ。
 * @returns {number} 0..1
 */
function envelope(t, start, end, attack, release) {
  if (t < start || t > end + release) return 0;
  const up = Math.min(1, (t - start) / attack);
  const down = t <= end ? 1 : 1 - (t - end) / release;
  return Math.max(0, Math.min(up, down));
}

/**
 * Freeverb を小さくしたもの（コム 4 本 + オールパス 2 本 / ch）。
 * 右チャンネルは遅延を少しずらして広がりを出す。
 * @param {Float32Array} input
 * @param {number} spread サンプル数のずれ
 */
function reverb(input, spread) {
  const sr = SAMPLE_RATE / 44_100;
  const combs = [1116, 1188, 1277, 1356].map((d) => ({
    buf: new Float32Array(Math.round((d + spread) * sr)),
    i: 0,
    store: 0,
  }));
  const aps = [556, 441].map((d) => ({ buf: new Float32Array(Math.round((d + spread) * sr)), i: 0 }));
  const out = new Float32Array(input.length);
  const feedback = 0.84;
  const damp = 0.3;
  for (let n = 0; n < input.length; n++) {
    const x = input[n] * 0.015;
    let acc = 0;
    for (const c of combs) {
      const y = c.buf[c.i];
      c.store = y * (1 - damp) + c.store * damp;
      c.buf[c.i] = x + c.store * feedback;
      if (++c.i >= c.buf.length) c.i = 0;
      acc += y;
    }
    for (const a of aps) {
      const b = a.buf[a.i];
      a.buf[a.i] = acc + b * 0.5;
      if (++a.i >= a.buf.length) a.i = 0;
      acc = b - acc;
    }
    out[n] = acc;
  }
  return out;
}

/** ピークを target に揃える（無音ならそのまま） */
function normalizePeak(l, r, target) {
  let peak = 0;
  for (let i = 0; i < l.length; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
  if (peak < 1e-9) return;
  const g = target / peak;
  for (let i = 0; i < l.length; i++) {
    l[i] *= g;
    r[i] *= g;
  }
}

/**
 * 劇伴を合成する。
 *
 * 構成: 最初の和音はパッドだけ（フックの言葉を邪魔しない）→ 2 つ目から爪弾きが入る
 * → 最後の和音で爪弾きが抜けて、パッドがフェードアウトして終わる。
 *
 * @param {{ duration: number, profile: ScoreProfile, seed?: number }} opts
 * @returns {{ left: Float32Array, right: Float32Array }}
 */
export function synthesizeScore({ duration, profile, seed = 1 }) {
  if (!(duration > 0)) throw new Error(`synthesizeScore: bad duration ${duration}`);
  const sr = SAMPLE_RATE;
  const len = Math.ceil(duration * sr);
  const random = rng(seed);
  const beat = 60 / profile.bpm;
  const chordDur = beat * 8; // 2 小節で 1 和音
  const chords = Math.ceil(duration / chordDur);

  const padL = new Float32Array(len);
  const padR = new Float32Array(len);
  // 爪弾きは 1 音ずつ定位するので、左右の «別のバス» に直接書く
  // （1 本のバス + 定位の配列だと、重なった前の音の余韻まで定位が飛んでクリックになる）
  const pluckL = new Float32Array(len);
  const pluckR = new Float32Array(len);

  for (let c = 0; c < chords; c++) {
    const degree = profile.progression[c % profile.progression.length];
    const notes = chordNotes(profile, degree);
    const start = c * chordDur;
    const end = Math.min(duration, start + chordDur);
    const s0 = Math.max(0, Math.floor((start - 0.01) * sr));
    const s1 = Math.min(len, Math.ceil((end + 1.6) * sr));

    // パッド: 各音にデチューンした 2 本（左右に振る）。サブは根音の 2 オクターブ下
    const voices = notes.map((m, k) => ({
      fa: midiHz(m + 12) * 2 ** (-7 / 1200),
      fb: midiHz(m + 12) * 2 ** (7 / 1200),
      pa: random(),
      pb: random(),
      amp: k === 0 ? 0.22 : 0.16,
    }));
    const sub = midiHz(notes[0] - 12);
    for (let n = s0; n < s1; n++) {
      const t = n / sr;
      const env = envelope(t, start, end, 1.4, 1.6);
      if (env === 0) continue;
      let l = 0;
      let r = 0;
      for (const v of voices) {
        const a = sawAt((v.pa + v.fa * t) % 1) * v.amp;
        const b = sawAt((v.pb + v.fb * t) % 1) * v.amp;
        l += a * 0.75 + b * 0.25;
        r += b * 0.75 + a * 0.25;
      }
      const s = Math.sin(2 * Math.PI * sub * t) * 0.28;
      padL[n] += (l + s) * env;
      padR[n] += (r + s) * env;
    }

    // 爪弾き: 最初と最後の和音では鳴らさない。8 分音符ごとに確率 arp で 1 音
    const last = c === chords - 1;
    if (profile.arp > 0 && c > 0 && !last) {
      for (let k = 0; k < 16; k++) {
        const t0 = start + k * (beat / 2);
        if (t0 >= duration - 2) break;
        if (random() > profile.arp) continue;
        const m = notes[Math.floor(random() * notes.length)] + 24;
        const f = midiHz(m);
        const vel = 0.35 + random() * 0.35;
        const pan = random() * 2 - 1;
        const a = Math.floor(t0 * sr);
        const b = Math.min(len, a + Math.floor(1.2 * sr));
        for (let n = a; n < b; n++) {
          const t = (n - a) / sr;
          const e = Math.exp(-t / 0.22) * Math.min(1, t / 0.004);
          const v = (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t)) * e * vel * 0.3;
          pluckL[n] += v * (1 - pan) * 0.5;
          pluckR[n] += v * (1 + pan) * 0.5;
        }
      }
    }
  }

  // パッドの明るさ: 1 次の低域通過。brightness 0..1 → 600..4600Hz。ゆっくり揺らす
  let yl = 0;
  let yr = 0;
  for (let n = 0; n < len; n++) {
    const t = n / sr;
    const cutoff = 600 + 4000 * profile.brightness * (0.8 + 0.2 * Math.sin(2 * Math.PI * t / 11));
    const a = 1 - Math.exp((-2 * Math.PI * cutoff) / sr);
    yl += a * (padL[n] - yl);
    yr += a * (padR[n] - yr);
    padL[n] = yl;
    padR[n] = yr;
  }

  const left = new Float32Array(len);
  const right = new Float32Array(len);
  const sendL = new Float32Array(len);
  const sendR = new Float32Array(len);
  for (let n = 0; n < len; n++) {
    const pl = pluckL[n];
    const pr = pluckR[n];
    left[n] = padL[n] + pl;
    right[n] = padR[n] + pr;
    sendL[n] = padL[n] * 0.5 + pl;
    sendR[n] = padR[n] * 0.5 + pr;
  }
  const wetL = reverb(sendL, 0);
  const wetR = reverb(sendR, 23);

  const fadeIn = 0.8 * sr;
  const fadeOut = Math.min(2.5, duration / 3) * sr;
  for (let n = 0; n < len; n++) {
    let g = 1;
    if (n < fadeIn) g = n / fadeIn;
    if (n > len - fadeOut) g = Math.min(g, (len - n) / fadeOut);
    left[n] = Math.tanh((left[n] + wetL[n] * 0.9) * 0.4) * g;
    right[n] = Math.tanh((right[n] + wetR[n] * 0.9) * 0.4) * g;
  }
  normalizePeak(left, right, 0.89);
  return { left, right };
}

/**
 * 効果音トラック: 冒頭の «ドン»（フックの一撃）と、繋ぎ目ごとの «シュッ»。
 *
 * シュッは、帯域通過したノイズの中心周波数を 300→3200Hz へ上げて戻す。
 * 頂点を繋ぎ目の «真ん中» に合わせ、左右に流す（向きは交互）。
 *
 * @param {{ duration: number, cuts: number[], seed?: number, impact?: boolean }} opts
 * @returns {{ left: Float32Array, right: Float32Array }}
 */
export function synthesizeSfx({ duration, cuts, seed = 1, impact = true }) {
  if (!(duration > 0)) throw new Error(`synthesizeSfx: bad duration ${duration}`);
  const sr = SAMPLE_RATE;
  const len = Math.ceil(duration * sr);
  const random = rng(seed ^ 0x5f3759df);
  const left = new Float32Array(len);
  const right = new Float32Array(len);

  if (impact) {
    // 110Hz → 38Hz へ落ちるサイン + ごく短いノイズの頭
    const b = Math.min(len, Math.floor(1.4 * sr));
    let phase = 0;
    for (let n = 0; n < b; n++) {
      const t = n / sr;
      const f = 38 + 72 * Math.exp(-t / 0.08);
      phase += (2 * Math.PI * f) / sr;
      const body = Math.sin(phase) * Math.exp(-t / 0.45);
      const click = (random() * 2 - 1) * Math.exp(-t / 0.012) * 0.25;
      const v = (body + click) * Math.min(1, t / 0.002);
      left[n] += v;
      right[n] += v;
    }
  }

  cuts.forEach((cut, k) => {
    const rise = 0.55;
    const fall = 0.4;
    const a = Math.max(0, Math.floor((cut - rise) * sr));
    const b = Math.min(len, Math.ceil((cut + fall) * sr));
    // Chamberlin の状態変数フィルタ（帯域通過）
    let low = 0;
    let band = 0;
    const dir = k % 2 === 0 ? 1 : -1;
    for (let n = a; n < b; n++) {
      const t = n / sr - cut; // 頂点で 0
      const shape = t < 0 ? (1 + t / rise) ** 2 : Math.exp(-t / (fall / 4));
      const fc = 300 + 2900 * Math.max(0, shape);
      const f = 2 * Math.sin((Math.PI * Math.min(fc, sr / 6)) / sr);
      const x = random() * 2 - 1;
      low += f * band;
      const high = x - low - 0.6 * band;
      band += f * high;
      const v = band * shape * 0.9;
      const pos = Math.max(-1, Math.min(1, (t / (rise + fall)) * 2 * dir));
      left[n] += v * (1 - pos) * 0.5;
      right[n] += v * (1 + pos) * 0.5;
    }
  });

  normalizePeak(left, right, 0.7);
  return { left, right };
}

/**
 * 16bit PCM ステレオの WAV にする。
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {number} [sampleRate]
 * @returns {Buffer}
 */
export function encodeWav(left, right, sampleRate = SAMPLE_RATE) {
  if (left.length !== right.length) throw new Error('encodeWav: channel length mismatch');
  const frames = left.length;
  const data = frames * 4;
  const buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + data, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(data, 40);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left[i])) * 32767), o);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, right[i])) * 32767), o + 2);
    o += 4;
  }
  return buf;
}

/**
 * timeline から «繋ぎ目の真ん中» の時刻列を作る（xfade の重なりの中央）。
 * @param {{ scenes: Array<{ clipStart: number }> }} timeline
 * @param {number} xfade
 */
export function cutTimes(timeline, xfade) {
  return timeline.scenes.slice(1).map((s) => s.clipStart + xfade / 2);
}
