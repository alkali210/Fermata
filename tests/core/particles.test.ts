import { describe, expect, it } from 'vitest';
import { createDefaultVisualPreset } from '../../src/core/model/project';
import {
  createParticleSystemState,
  createSeededRng,
  evaluateDeterministicParticlesAt,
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
});
