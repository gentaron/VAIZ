/**
 * VAIZ — 雰囲気指定 → assets/audio/*.wav
 *
 * 使い方: bun scripts/video/mood-loop.mjs "静かな雨の夜"
 * モデルは models/magenta-realtime-3.tflite にローカル配置されたものを
 * 使う（既定は無音スタブ）。外部通信・API キー・GPU は不要。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMoodLoop, encodeWav } from './lib/mood-loop.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = path.join(root, 'assets', 'audio');

async function main() {
  const mood = process.argv.slice(2).join(' ').trim();
  if (!mood) throw new Error('Usage: bun scripts/video/mood-loop.mjs "short mood sentence"');

  const pcm = await createMoodLoop(mood);
  await fs.mkdir(outDir, { recursive: true });
  const file = path.join(outDir, 'mood-loop.wav');
  await fs.writeFile(file, encodeWav(pcm));
  console.log(`Wrote ${path.relative(root, file)}`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
