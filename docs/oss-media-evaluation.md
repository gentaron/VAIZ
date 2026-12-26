## Optional local Japanese speech

Start a separately approved and pinned VOICEVOX engine on the same worker at 127.0.0.1:50021. Review the engine and chosen speaker/voice output terms. Set VAIZ_TTS_BACKEND=voicevox, VAIZ_VOICEVOX_SPEAKER=<id>, VAIZ_VOICE_LICENSE_APPROVED=1 only after review. No automatic installation, remote fallback or publication. Default edge-tts unchanged. Compare pronunciation, pacing, intelligibility and CPU time on the same plan; generated clips must pass existing QA. The image and motion pipeline is unchanged. Evaluate MIT givemotion and FFmpeg for procedural motion on CPU, with actual timed renders before adoption; do not claim Remotion is OSI OSS. No paid providers or extra GPU assumed.

## VoiceStudio (debpalash/VoiceStudio) evaluation record

Status: not adopted. Evidence-only gate; no code integration, no model download, no external calls.

| Item | Required evidence |
|---|---|
| Upstream license | AGPL-3.0 confirmed; VAIZ compatibility/obligation reviewed before any code import |
| Bundled model licenses | Each bundled model license reviewed separately (repo license is not enough) |
| Voice/material provenance | Source and rights for demo/stock/training voices confirmed |
| CPU-only feasibility | Measured on target CPU-only runner; no GPU/CUDA required |
| Pinned version | Exact tag/commit recorded; "latest" rejected |
| Existing local path comparison | Same plan compared against edge-tts (default) and optional approved VOICEVOX: pronunciation, pacing, intelligibility, CPU time, QA pass |

Adoption gate: `bun scripts/video/voice-candidate.mjs <evidence.json>` must pass. Pass means evidence claims are complete for free/local/rights checks; it does not prove quality or legal safety by itself.
