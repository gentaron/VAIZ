import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const required = [
  'candidate', 'sourceKind', 'upstreamLicense', 'upstreamLicenseReviewed',
  'modelLicensesReviewed', 'voiceMaterialProvenanceReviewed',
  'cpuOnlyMeasured', 'gpuRequired', 'pinnedVersion', 'versionIsPinned',
  'comparedWith', 'comparisonCovers', 'qaPassedOnSamePlan',
  'noPaidApi', 'noExternalCalls', 'localOnly',
];
const comparisonNeeds = ['pronunciation', 'pacing', 'intelligibility', 'cpuTime', 'qaPass'];
const knownLocalPaths = ['edge-tts', 'voicevox'];

export function checkVoiceCandidate(e) {
  const errors = [];
  const missing = required.filter((k) => !(k in (e || {})));
  if (missing.length) errors.push('missing fields: ' + missing.join(', '));
  if (!e || typeof e !== 'object') return { ok: false, errors: ['evidence must be an object'] };

  if (e.candidate !== 'debpalash/VoiceStudio') errors.push('candidate must be debpalash/VoiceStudio');
  if (e.sourceKind !== 'OSS') errors.push('sourceKind must be OSS');
  if (e.upstreamLicense !== 'AGPL-3.0') errors.push('upstreamLicense must be AGPL-3.0');
  if (e.upstreamLicenseReviewed !== true) errors.push('AGPL-3.0 review/compatibility decision required');
  if (e.modelLicensesReviewed !== true) errors.push('each bundled model license must be reviewed');
  if (e.voiceMaterialProvenanceReviewed !== true) errors.push('voice/material provenance must be reviewed');
  if (e.cpuOnlyMeasured !== true) errors.push('CPU-only execution must be measured');
  if (e.gpuRequired !== false) errors.push('GPU must not be required');
  if (e.versionIsPinned !== true) errors.push('version must be pinned');
  if (typeof e.pinnedVersion !== 'string' || !e.pinnedVersion.trim() || e.pinnedVersion === 'latest')
    errors.push('pinnedVersion must be an exact tag/commit (not latest)');
  if (e.noPaidApi !== true) errors.push('paid API must not be used');
  if (e.noExternalCalls !== true) errors.push('external calls must not be added');
  if (e.localOnly !== true) errors.push('must be local-only');
  if (e.qaPassedOnSamePlan !== true) errors.push('same-plan QA pass evidence required');

  const compared = Array.isArray(e.comparedWith) ? e.comparedWith : [];
  for (const p of knownLocalPaths) if (!compared.includes(p)) errors.push(`comparison missing existing local path: ${p}`);
  const covers = Array.isArray(e.comparisonCovers) ? e.comparisonCovers : [];
  for (const c of comparisonNeeds) if (!covers.includes(c)) errors.push(`comparison missing: ${c}`);

  return { ok: errors.length === 0, errors, candidate: e.candidate ?? null };
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('usage: bun scripts/video/voice-candidate.mjs <evidence.json>');
  const evidence = JSON.parse(await fs.readFile(path.resolve(root, file), 'utf8'));
  const result = checkVoiceCandidate(evidence);
  if (!result.ok) throw new Error('Voice candidate gate failed: ' + result.errors.join('; '));
  console.log(`Voice candidate gate PASS: ${result.candidate} (evidence complete for free/local/rights checks)`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
