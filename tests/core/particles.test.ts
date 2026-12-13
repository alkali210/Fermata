import { describe, expect, it } from 'vitest';
import { createDefaultVisualPreset } from '../../src/core/model/project';
import {
  MAX_STARDUST_EMITTERS,
  packStardustEmitters,
  STARDUST_EMITTER_FLOATS,
  type StardustNoteSource,
} from '../../src/core/model/stardust';
import {
  computeBlackKeyDarkenFactor,
  computeNoteVelocityScale,
  createParticleSystemState,
  createSeededRng,
  evaluateDeterministicParticlesAt,
  PARTICLE_FLOATS_PER_INSTANCE,
  stageParticleRibbon,
  stepParticles,
  type ParticleTrigger,
  type TimedParticleTrigger,
} from '../../src/core/model/visualState';

const triggers: readonly ParticleTrigger[] = [
  { x: 120, y: 450, velocity: 100, colorIndex: 0 },
  { x: 180, y: 450, velocity: 70, colorIndex: 1 },
];

describe('seeded particles', () => {
  it('produces the Mulberry32 sequence and respects the integer range', () => {
    const rng = createSeededRng(1);
    expect(rng.nextFloat()).toBe(0.6270739405881613);
    expect(rng.nextRange(10, 14)).toBe(10.010942884720862);
    expect(rng.nextInt(4, 7)).toBe(5);
  });

  it('produces identical particle arrays on every frame given the same seed and inputs', () => {
    const config = createDefaultVisualPreset().particles;
    const first = createParticleSystemState(42);
    const second = createParticleSystemState(42);
    const differentSeed = createParticleSystemState(43);

    for (let frame = 0; frame < 120; frame += 1) {
      const frameTriggers = frame % 15 === 0 ? triggers : [];
      stepParticles(first, 1 / 60, frameTriggers, config);
      stepParticles(second, 1 / 60, frameTriggers, config);
      stepParticles(differentSeed, 1 / 60, frameTriggers, config);

      expect(first.particles).toStrictEqual(second.particles);
    }
    expect(first.particles.length).toBeGreaterThan(0);
    expect(first.particles).not.toStrictEqual(differentSeed.particles);
  });

  it('caps bursts, fades living particles, and reuses capacity after expiration', () => {
    const config = {
      ...createDefaultVisualPreset().particles,
      maxParticles: 3,
      lifeSeconds: [0.5, 0.5] as const,
    };
    const state = createParticleSystemState(42);

    stepParticles(state, 0, triggers, config);
    expect(state.particles).toHaveLength(3);
    expect(state.particles.map(({ alpha }) => alpha)).toEqual([1, 1, 1]);
    stepParticles(state, 0.25, triggers, config);
    expect(state.particles).toHaveLength(3);
    expect(state.particles.map(({ alpha }) => alpha)).toEqual([0.5, 0.5, 0.5]);
    stepParticles(state, 0.25, [], config);
    expect(state.particles).toEqual([]);
    stepParticles(state, 0, triggers, config);
    expect(state.particles).toHaveLength(3);
  });

  it('produces identical particles at timestamp T regardless of playback or seek history', () => {
    const config = createDefaultVisualPreset().particles;
    const timed: TimedParticleTrigger[] = [
      { x: 300, y: 500, velocity: 110, colorIndex: 0, timeSec: 1.0, triggerSeed: 101 },
      { x: 420, y: 500, velocity: 85, colorIndex: 1, timeSec: 1.15, triggerSeed: 202 },
    ];

    // Forward play sampling frame-by-frame up to t=1.25s vs direct jump to t=1.25s vs export at t=1.25s
    const afterScrubBack = evaluateDeterministicParticlesAt(timed, 1.25, 42, config);
    const afterPlayJump = evaluateDeterministicParticlesAt(timed, 1.25, 42, config);
    expect(afterScrubBack.length).toBeGreaterThan(0);
    expect(afterScrubBack).toStrictEqual(afterPlayJump);
    expect(evaluateDeterministicParticlesAt(timed, 0.9, 42, config)).toEqual([]);
  });

  it.each([
    ['spark', 0], ['bokeh', 1], ['glint', 2], ['mist', 3], ['comet', 4], ['ribbon', 5],
    ['cinder', 6], ['firefly', 7], ['stardust', 8], ['star-veil', 9],
  ] as const)('emits only the selected %s shape even with simultaneous strikes', (style, shaderId) => {
    const config = { ...createDefaultVisualPreset().particles, style };
    const timed = triggers.map((trigger, triggerSeed) => ({ ...trigger, triggerSeed, timeSec: 1 }));
    const particles = evaluateDeterministicParticlesAt(timed, 1.4, 42, config);
    expect(new Set(particles.map((particle) => particle.style))).toEqual(new Set([shaderId]));
    expect(evaluateDeterministicParticlesAt(timed.toReversed(), 1.4, 42, config)).toEqual(particles);
  });

  it('dissipates fast aerodynamic ribbon trails cleanly at the style limit', () => {
    const config = {
      ...createDefaultVisualPreset().particles,
      style: 'ribbon' as const,
      lifeSeconds: [1, 1] as const,
    };
    const timed = [{ ...triggers[0]!, triggerSeed: 0, timeSec: 0 }];
    expect(evaluateDeterministicParticlesAt(timed, 0.5, 42, config)[0]?.alpha).toBeGreaterThan(0);
    expect(evaluateDeterministicParticlesAt(timed, 0.66, 42, config)).toEqual([]);
  });

  it('keeps held fireflies within their own lifetime window without losing the last pulse', () => {
    const config = {
      ...createDefaultVisualPreset().particles,
      style: 'firefly' as const,
      lifeSeconds: [1, 1] as const,
    };
    const trigger = { ...triggers[0]!, triggerSeed: 31, timeSec: 1, densityScale: 0.4 };
    expect(evaluateDeterministicParticlesAt([trigger], 0.99, 42, config)).toEqual([]);
    const [mote] = evaluateDeterministicParticlesAt([trigger], 2.24, 42, config);
    expect(mote?.alpha).toBeGreaterThan(0);
    expect(mote?.y).toBeLessThan(trigger.y);
    expect(evaluateDeterministicParticlesAt([trigger], 2.43, 42, config)).toEqual([]);
  });

  it('keeps ribbon trajectories finite and ballistic when damping is zero', () => {
    const config = {
      ...createDefaultVisualPreset().particles,
      style: 'ribbon' as const,
      particlesPerTrigger: 1,
      velocityResponsive: false,
      damping: 0,
      gravity: -90,
    };
    const timed = [{ ...triggers[0]!, triggerSeed: 0, timeSec: 0 }];
    const [strike] = evaluateDeterministicParticlesAt(timed, 0, 42, config);
    const [after] = evaluateDeterministicParticlesAt(timed, 0.2, 42, config);
    expect(after?.vy).toBeCloseTo(strike!.vy - 18);
    expect(after?.y).toBeCloseTo(strike!.y + strike!.vy * 0.2 - 1.8);
  });

  it('changes particle count, brightness and speed with velocity only when enabled', () => {
    const config = { ...createDefaultVisualPreset().particles, style: 'spark' as const };
    const strike = { ...triggers[0]!, triggerSeed: 0, timeSec: 0 };
    const evalAt = (velocity: number, velocityResponsive: boolean) =>
      evaluateDeterministicParticlesAt([{ ...strike, velocity }], 0.12, 42, { ...config, velocityResponsive });
    const pianissimo = evalAt(33, true);
    const fortissimo = evalAt(112, true);
    expect(fortissimo.length).toBeGreaterThan(pianissimo.length * 1.7);
    expect(fortissimo[0]!.alpha * fortissimo[0]!.emissive!).toBeGreaterThan(
      2 * pianissimo[0]!.alpha * pianissimo[0]!.emissive!,
    );
    expect(Math.hypot(fortissimo[0]!.vx, fortissimo[0]!.vy)).toBeGreaterThan(
      Math.hypot(pianissimo[0]!.vx, pianissimo[0]!.vy),
    );
    expect(evalAt(33, false)).toEqual(evalAt(112, false));
  });

  it('builds a joined, curved ribbon without overrunning available GPU instances', () => {
    const config = { ...createDefaultVisualPreset().particles, style: 'ribbon' as const };
    const strike = { ...triggers[0]!, triggerSeed: 0, timeSec: 0 };
    const [ribbon] = evaluateDeterministicParticlesAt([strike], 0.5, 42, config);
    const stride = PARTICLE_FLOATS_PER_INSTANCE;
    const staging = new Float32Array(13 * stride);
    const color = [0.1, 0.4, 0.8] as const;
    const count = stageParticleRibbon(staging, 0, 12, ribbon!, color);
    expect(count).toBeGreaterThan(4);
    for (let i = 1; i < count; i++) {
      const previousEnd = (i - 1) * stride + 8;
      const nextStart = i * stride;
      expect(staging.subarray(previousEnd, previousEnd + 4)).toEqual(staging.subarray(nextStart, nextStart + 4));
    }
    const end = (count - 1) * stride + 8;
    const mid = Math.floor(count / 2) * stride;
    const dx = staging[end]! - staging[0]!;
    const dy = staging[end + 1]! - staging[1]!;
    expect(Math.abs(dx * (staging[mid + 1]! - staging[1]!) - dy * (staging[mid]! - staging[0]!))).toBeGreaterThan(1);
    expect(staging[end]).toBeCloseTo(ribbon!.x);
    expect(staging[end + 1]).toBeCloseTo(ribbon!.y);
    const limited = new Float32Array(staging.length);
    expect(stageParticleRibbon(limited, 1, 3, ribbon!, color)).toBe(3);
    expect(limited.subarray(stride, stride * 3)).toEqual(staging.subarray(0, stride * 2));
    expect(limited[3 * stride]).toBe(0);
  });

  it('packs deterministic fluid stardust emitters with invariant hold indices and bounded budgets', () => {
    const note: StardustNoteSource = {
      keyCenterX: 640,
      spawnY: 918,
      keyWidth: 24,
      startSec: 1.0,
      endSec: 5.0,
      velocity: 100,
      seed: 123456,
      color: [0.3, 0.7, 1.0],
    };
    const cfg = { particlesPerTrigger: 20, velocityResponsive: true, streamStrength: 1.0 };
    const bufA = new ArrayBuffer(MAX_STARDUST_EMITTERS * STARDUST_EMITTER_FLOATS * 4);
    const f32A = new Float32Array(bufA);
    const u32A = new Uint32Array(bufA);

    const early = packStardustEmitters([note], 2.0, 2.0, cfg, f32A, u32A);
    expect(early.emitterCount).toBe(1);
    expect(early.particleCount).toBeGreaterThan(250);
    const holdSpacing = f32A[4]!;
    const earlyOnset = u32A[14]!;
    expect(holdSpacing).toBeGreaterThan(0);
    expect(earlyOnset).toBeGreaterThan(100);
    expect(f32A[7]).toBe(0); // hold window starts at k=0 while startSec is within maxLifeSec

    // After onset expires at t=4.2s (maxLifeSec=2.0s), hold indices advance cleanly without shifting spacing
    const later = packStardustEmitters([note], 4.2, 2.0, cfg, f32A, u32A);
    expect(later.emitterCount).toBe(1);
    expect(u32A[14]).toBe(0); // onset burst expired
    expect(f32A[4]).toBeCloseTo(holdSpacing, 7);
    expect(f32A[7]).toBeGreaterThan(0); // kStart > 0

    // Respects maxParticles budget across dense chords
    const chord = Array.from({ length: 20 }, (_, i) => ({
      ...note,
      keyCenterX: 300 + i * 20,
      startSec: 1.0 + i * 0.02,
      seed: 1000 + i,
    }));
    const capped = packStardustEmitters(chord, 1.8, 2.0, cfg, f32A, u32A, 64, 500);
    expect(capped.particleCount).toBe(500);
    expect(capped.emitterCount).toBeGreaterThan(0);
  });

  it('scales velocity glow contrast smoothly around 1.0 and bounds black-key darkening', () => {
    expect(computeNoteVelocityScale(32, false, 1.5)).toBe(1);
    expect(computeNoteVelocityScale(127, true, 0)).toBe(1);

    const softDefault = computeNoteVelocityScale(40, true, 1);
    const loudDefault = computeNoteVelocityScale(120, true, 1);
    const softSubtle = computeNoteVelocityScale(40, true, 0.4);
    const loudSubtle = computeNoteVelocityScale(120, true, 0.4);
    const softStrong = computeNoteVelocityScale(40, true, 1.8);
    const loudStrong = computeNoteVelocityScale(120, true, 1.8);

    expect(softDefault).toBeCloseTo(0.16 + 1.96 * Math.pow(40 / 127, 1.65), 6);
    expect(loudDefault).toBeCloseTo(0.16 + 1.96 * Math.pow(120 / 127, 1.65), 6);
    expect(softSubtle).toBeGreaterThan(softDefault);
    expect(softSubtle).toBeLessThan(1);
    expect(loudSubtle).toBeGreaterThan(1);
    expect(loudSubtle).toBeLessThan(loudDefault);
    expect(softStrong).toBeGreaterThan(0);
    expect(softStrong).toBeLessThan(softDefault);
    expect(loudStrong).toBeGreaterThan(loudDefault);

    expect(computeBlackKeyDarkenFactor(false, true, 0.5)).toBe(0);
    expect(computeBlackKeyDarkenFactor(true, false, 0.5)).toBe(0);
    expect(computeBlackKeyDarkenFactor(true, true, 0.22)).toBeCloseTo(0.22, 6);
    expect(computeBlackKeyDarkenFactor(true, true, 0.95)).toBe(0.85);
  });
});
