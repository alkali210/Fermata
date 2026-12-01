import { describe, expect, it } from 'vitest';
import {
  asCompositionMicros,
  asPerformanceMicros,
  clampTrimRange,
  compositionToPerformanceMicros,
  frameIndexToMicros,
  microsToSeconds,
  secondsToMicros,
} from '../../src/core/time/clock';
import {
  addRational,
  approximateRational,
  compareRational,
  createRational,
  divRational,
  equalsRational,
  FPS_30,
  FPS_59_94,
  FPS_60,
  mulRational,
  rationalToNumber,
  subRational,
} from '../../src/core/time/rational';

describe('rational time', () => {
  it('reduces fractions and normalizes the sign and zero', () => {
    expect(createRational(12, -18)).toEqual({ numerator: -2, denominator: 3 });
    expect(createRational(-12, -18)).toEqual({ numerator: 2, denominator: 3 });
    expect(createRational(0, -20)).toEqual({ numerator: 0, denominator: 1 });
    expect(createRational(7)).toEqual({ numerator: 7, denominator: 1 });
    expect(() => createRational(1, 0)).toThrow(RangeError);
  });

  it('calculates and compares reduced fractions exactly', () => {
    const half = createRational(1, 2);
    const third = createRational(1, 3);
    expect(addRational(half, third)).toEqual(createRational(5, 6));
    expect(subRational(third, half)).toEqual(createRational(-1, 6));
    expect(mulRational(half, third)).toEqual(createRational(1, 6));
    expect(divRational(half, third)).toEqual(createRational(3, 2));
    expect(() => divRational(half, createRational(0))).toThrow(RangeError);
    expect(compareRational(third, half)).toBe(-1);
    expect(compareRational(half, third)).toBe(1);
    expect(equalsRational(createRational(12, 24), half)).toBe(true);
    expect(equalsRational(half, third)).toBe(false);
    expect(rationalToNumber(half)).toBe(0.5);

    const large = Number.MAX_SAFE_INTEGER;
    expect(mulRational(createRational(large, 2), createRational(2, large))).toEqual(createRational(1));
    expect(compareRational(createRational(large - 1, large), createRational(large - 2, large - 1))).toBe(1);
  });

  it('approximates with a bounded denominator, including intermediate fractions', () => {
    expect(approximateRational(-0.125)).toEqual(createRational(-1, 8));
    expect(approximateRational(60000 / 1001)).toEqual(FPS_59_94);
    expect(approximateRational(Math.PI, 100)).toEqual(createRational(311, 99));
    expect(approximateRational(0.49, 1)).toEqual(createRational(0));
    expect(() => approximateRational(Infinity)).toThrow(RangeError);
    expect(() => approximateRational(0.5, 0)).toThrow(RangeError);
  });
});

describe('composition clock', () => {
  it('has zero cumulative drift across more than 18,000 frames at 60 fps', () => {
    const offsetsWithinThreeFrames = [0, 16_667, 33_333];
    for (let group = 0; group <= 6_001; group += 1) {
      for (const [index, offset] of offsetsWithinThreeFrames.entries()) {
        expect(frameIndexToMicros(group * 3 + index, FPS_60)).toBe(group * 50_000 + offset);
      }
    }
    expect(frameIndexToMicros(18_000, FPS_60)).toBe(300_000_000);
  });

  it('samples 30 fps and fractional fps directly from the frame index', () => {
    expect(frameIndexToMicros(30, FPS_30)).toBe(1_000_000);
    expect(frameIndexToMicros(1, FPS_59_94)).toBe(16_683);
    expect(frameIndexToMicros(60_000, FPS_59_94)).toBe(1_001_000_000);
  });

  it('rounds clocks, applies signed offsets, and bounds trim ranges', () => {
    expect(asPerformanceMicros(12.6)).toBe(13);
    expect(asCompositionMicros(-0.2)).toBe(0);
    expect(() => asCompositionMicros(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(secondsToMicros(0.1234567)).toBe(123_457);
    expect(microsToSeconds(123_457)).toBe(0.123457);
    expect(compositionToPerformanceMicros(asCompositionMicros(10_000), 12.5)).toBe(-2_500);
    expect(compositionToPerformanceMicros(asCompositionMicros(10_000), -12.5)).toBe(22_500);
    expect(clampTrimRange(-100, 1_100, 1_000)).toEqual({ startMicros: 0, endMicros: 1_000 });
    expect(clampTrimRange(800, 200, 1_000)).toEqual({ startMicros: 800, endMicros: 800 });
  });
});
