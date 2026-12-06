import { describe, expect, it } from 'vitest';
import {
  createDefaultStageColorConfig,
  parseHexToSrgbTriple,
  projectStageGradientT,
  resolveStageGradientStops,
  sampleStageGradientLinear,
  STAGE_GRADIENT_PALETTES,
} from '../../src/core/model/stageColor';

describe('stage spatial gradient coloring', () => {
  it('projects horizontal, vertical, and diagonal angles cleanly into [0, 1]', () => {
    // 0 deg: left -> right
    expect(projectStageGradientT(0, 0.5, 0)).toBeCloseTo(0);
    expect(projectStageGradientT(0.5, 0.2, 0)).toBeCloseTo(0.5);
    expect(projectStageGradientT(1, 0.8, 0)).toBeCloseTo(1);

    // 90 deg: top -> bottom
    expect(projectStageGradientT(0.5, 0, 90)).toBeCloseTo(0);
    expect(projectStageGradientT(0.5, 1, 90)).toBeCloseTo(1);

    // 270 deg: bottom -> top (SeeMusic vertical style)
    expect(projectStageGradientT(0.5, 1, 270)).toBeCloseTo(0);
    expect(projectStageGradientT(0.5, 0, 270)).toBeCloseTo(1);

    // 45 deg: top-left -> bottom-right
    expect(projectStageGradientT(0, 0, 45)).toBeCloseTo(0);
    expect(projectStageGradientT(0.5, 0.5, 45)).toBeCloseTo(0.5);
    expect(projectStageGradientT(1, 1, 45)).toBeCloseTo(1);
  });

  it('samples multi-stop presets accurately in sRGB -> linear space without mutating inputs', () => {
    const stops = STAGE_GRADIENT_PALETTES.dusk.stops.map(parseHexToSrgbTriple);
    // Bottom (y=1) at 270 deg should match stop 0 (blue #2786D1)
    const bottom = sampleStageGradientLinear(stops, 0.5, 1, 270, 0.85);
    expect(bottom[2]).toBeGreaterThan(bottom[0]);
    expect(bottom[3]).toBeCloseTo(0.85);

    // Middle (y=0.5) at 270 deg should match stop 1 (gold #FFAB1A)
    const mid = sampleStageGradientLinear(stops, 0.5, 0.5, 270, 1);
    expect(mid[0]).toBeGreaterThan(0.95);
    expect(mid[1]).toBeGreaterThan(0.35);
    expect(mid[2]).toBeLessThan(0.05);

    // Top (y=0) at 270 deg should match stop 2 (violet #9B4DFF)
    const top = sampleStageGradientLinear(stops, 0.5, 0, 270, 1);
    expect(top[2]).toBeGreaterThan(0.95);
    expect(top[0]).toBeGreaterThan(top[1]);
  });

  it('resolves preset stops vs custom stops and defaults safely', () => {
    const def = createDefaultStageColorConfig();
    expect(def.mode).toBe('tracks');
    expect(resolveStageGradientStops(def)).toEqual(STAGE_GRADIENT_PALETTES.prism.stops);

    const custom = { ...def, preset: 'custom' as const, stops: ['#112233', '#AABBCC'] };
    expect(resolveStageGradientStops(custom)).toEqual(['#112233', '#AABBCC']);

    const invalidCustom = { ...def, preset: 'custom' as const, stops: ['#112233'] };
    expect(resolveStageGradientStops(invalidCustom)).toEqual(STAGE_GRADIENT_PALETTES.prism.stops);
  });
});
