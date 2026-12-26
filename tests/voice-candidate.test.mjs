import { describe, expect, test } from 'bun:test';
import { checkVoiceCandidate } from '../scripts/video/voice-candidate.mjs';

const valid = {
  candidate: 'debpalash/VoiceStudio',
  sourceKind: 'OSS',
  upstreamLicense: 'AGPL-3.0',
  upstreamLicenseReviewed: true,
  modelLicensesReviewed: true,
  voiceMaterialProvenanceReviewed: true,
  cpuOnlyMeasured: true,
  gpuRequired: false,
  pinnedVersion: 'v0.0.0-deadbeef',
  versionIsPinned: true,
  comparedWith: ['edge-tts', 'voicevox'],
  comparisonCovers: ['pronunciation', 'pacing', 'intelligibility', 'cpuTime', 'qaPass'],
  qaPassedOnSamePlan: true,
  noPaidApi: true,
  noExternalCalls: true,
  localOnly: true,
};

describe('VoiceStudio evidence gate', () => {
  test('passes when all free/local/rights evidence is present', () => {
    expect(checkVoiceCandidate(valid).ok).toBe(true);
  });

  test('rejects missing or unsafe conditions', () => {
    const bad = [
      { ...valid, upstreamLicenseReviewed: false },
      { ...valid, modelLicensesReviewed: false },
      { ...valid, voiceMaterialProvenanceReviewed: false },
      { ...valid, cpuOnlyMeasured: false },
      { ...valid, gpuRequired: true },
      { ...valid, versionIsPinned: false },
      { ...valid, pinnedVersion: 'latest' },
      { ...valid, comparedWith: ['edge-tts'] },
      { ...valid, comparisonCovers: ['pronunciation', 'pacing'] },
      { ...valid, qaPassedOnSamePlan: false },
      { ...valid, noPaidApi: false },
      { ...valid, noExternalCalls: false },
      { ...valid, localOnly: false },
    ];
    for (const e of bad) expect(checkVoiceCandidate(e).ok).toBe(false);
  });

  test('reports missing required fields', () => {
    const r = checkVoiceCandidate({ candidate: 'debpalash/VoiceStudio' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((m) => m.includes('missing fields'))).toBe(true);
  });
});
