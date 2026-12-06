import type { ParticleSimConfig } from './visualState';

export const MAX_STARDUST_EMITTERS = 512;
export const MAX_STARDUST_PARTICLES = 48_000;
export const STARDUST_EMITTER_FLOATS = 16; // 64 bytes (4 x vec4)
export const STARDUST_ONSET_BURST_SECONDS = 0.045;

export interface StardustNoteSource {
  keyCenterX: number;
  spawnY: number;
  keyWidth: number;
  startSec: number;
  endSec: number;
  velocity: number;
  seed: number;
  color: readonly [number, number, number];
}

export interface PackedStardustResult {
  emitterCount: number;
  particleCount: number;
}

/**
 * Packs active notes into compact GPU emitter spans for curl-noise fluid stardust.
 * Each onset and held-stream grain has a time-invariant index `k` and seed, so
 * scrubbing, playback, and offline export produce bit-identical trajectories.
 */
export function packStardustEmitters(
  notes: readonly StardustNoteSource[],
  nowSec: number,
  maxLifeSec: number,
  config: Pick<ParticleSimConfig, 'particlesPerTrigger' | 'velocityResponsive'> & { streamStrength: number },
  f32Out: Float32Array,
  u32Out: Uint32Array,
  maxEmitters = MAX_STARDUST_EMITTERS,
  maxParticles = MAX_STARDUST_PARTICLES,
): PackedStardustResult {
  if (notes.length === 0 || maxLifeSec <= 0 || maxEmitters <= 0 || maxParticles <= 0) {
    return { emitterCount: 0, particleCount: 0 };
  }

  // Prioritize newest notes when a dense passage saturates the GPU particle budget.
  const ordered = [...notes].sort(
    (a, b) => b.startSec - a.startSec || b.endSec - a.endSec || a.seed - b.seed,
  );

  const densityBase = Math.max(0, config.particlesPerTrigger);
  const streamStrength = Math.max(0, config.streamStrength);
  let emitterCount = 0;
  let particleCount = 0;

  for (let i = 0; i < ordered.length; i++) {
    if (emitterCount >= maxEmitters || particleCount >= maxParticles) break;
    const note = ordered[i]!;
    if (note.startSec > nowSec || note.endSec + maxLifeSec < nowSec) continue;

    const velocityNorm = config.velocityResponsive
      ? Math.min(127, Math.max(0, note.velocity)) / 127
      : 1;
    const velocityGain = 0.32 + 0.68 * Math.pow(velocityNorm, 1.25);

    const onsetAlive = nowSec - note.startSec < maxLifeSec + STARDUST_ONSET_BURST_SECONDS;
    const rawOnsetCount = onsetAlive ? Math.round(densityBase * 30 * velocityGain) : 0;

    const noteDuration = Math.max(0, note.endSec - note.startSec);
    const holdRate = streamStrength > 0 ? densityBase * 48 * streamStrength * velocityGain : 0;
    const holdSpacingSec = holdRate > 1e-4 ? 1 / holdRate : 0;

    let kStart = 0;
    let rawHoldCount = 0;
    if (holdSpacingSec > 0 && noteDuration > 0.01) {
      const totalHoldSlots = Math.floor(noteDuration * holdRate);
      if (totalHoldSlots > 0) {
        const aliveFrom = Math.max(0, nowSec - maxLifeSec - note.startSec);
        const aliveTo = Math.min(noteDuration, nowSec - note.startSec);
        kStart = Math.max(0, Math.floor(aliveFrom * holdRate));
        const kEnd = Math.min(totalHoldSlots, Math.ceil(aliveTo * holdRate));
        rawHoldCount = Math.max(0, kEnd - kStart);
      }
    }

    const totalWanted = rawOnsetCount + rawHoldCount;
    if (totalWanted <= 0) continue;

    const remaining = maxParticles - particleCount;
    let onsetCount = rawOnsetCount;
    let holdCount = rawHoldCount;
    if (totalWanted > remaining) {
      onsetCount = Math.min(rawOnsetCount, remaining);
      holdCount = Math.min(rawHoldCount, remaining - onsetCount);
    }
    const instanceCount = onsetCount + holdCount;
    if (instanceCount <= 0) continue;

    const base = emitterCount * STARDUST_EMITTER_FLOATS;
    f32Out[base] = note.keyCenterX;
    f32Out[base + 1] = note.spawnY;
    f32Out[base + 2] = note.keyWidth;
    f32Out[base + 3] = note.startSec;

    f32Out[base + 4] = holdSpacingSec;
    f32Out[base + 5] = velocityGain;
    f32Out[base + 6] = note.endSec;
    f32Out[base + 7] = kStart;

    f32Out[base + 8] = note.color[0];
    f32Out[base + 9] = note.color[1];
    f32Out[base + 10] = note.color[2];
    f32Out[base + 11] = STARDUST_ONSET_BURST_SECONDS;

    u32Out[base + 12] = particleCount;
    u32Out[base + 13] = instanceCount;
    u32Out[base + 14] = onsetCount;
    u32Out[base + 15] = note.seed >>> 0;

    emitterCount += 1;
    particleCount += instanceCount;
  }

  return { emitterCount, particleCount };
}
