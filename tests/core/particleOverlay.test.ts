import { it, expect } from 'vitest';
import { createDefaultVisualPreset } from '@core/model/project';
import { evaluateDeterministicParticlesAt, getParticleMaxLifeSeconds } from '@core/model/visualState';

it('shares a hard particle budget across repeatable, independently seeded layers', () => {
  const config = createDefaultVisualPreset().particles;
  config.style = 'spark';
  config.overlayStyle = 'mist';
  config.maxParticles = 42;
  const triggers = Array.from({ length: 24 }, (_, i) => ({
    timeSec: 1, x: i, y: 30, triggerSeed: i, velocity: 90, colorIndex: 0,
  }));
  const at = (time: number) => evaluateDeterministicParticlesAt(triggers, time, 8, config);
  const frame = at(1.1);
  expect(frame.length).toBe(42);
  expect(new Set(frame.map(p => p.style))).toEqual(new Set([0, 3]));
  expect(getParticleMaxLifeSeconds(config)).toBeGreaterThan(getParticleMaxLifeSeconds({ ...config, overlayStyle: 'off' }));
  at(1.8);
  expect(at(1.1)).toEqual(frame);
  config.maxParticles = 0;
  expect(at(1.1)).toEqual([]);
});
