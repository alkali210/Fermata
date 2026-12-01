import { describe, expect, it } from 'vitest';
import { computeExportFrameCount } from '@core/time/clock';
import { FPS_30, FPS_60, createRational } from '@core/time/rational';

describe('Export trim frame calculation (MUS-05)', () => {
  it('computes exact sub-second and full-second frame counts from trimmed intervals', () => {
    expect(computeExportFrameCount(0, 500_000, FPS_60)).toBe(30);
    expect(computeExportFrameCount(0, 500_000, FPS_30)).toBe(15);
    expect(computeExportFrameCount(250_000, 1_250_000, FPS_60)).toBe(60);
    expect(computeExportFrameCount(0, 16_666, createRational(60, 1))).toBe(1);
  });

  it('rejects empty or inverted trim ranges instead of padding to 1 second', () => {
    expect(() => computeExportFrameCount(500_000, 500_000, FPS_60)).toThrow(/empty or inverted/i);
    expect(() => computeExportFrameCount(800_000, 400_000, FPS_60)).toThrow(/empty or inverted/i);
  });
});
