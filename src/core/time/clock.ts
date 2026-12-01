import type { RationalFps } from './rational';

declare const performanceTimeBrand: unique symbol;
declare const compositionTimeBrand: unique symbol;

export type PerformanceTimeMicros = number & { readonly [performanceTimeBrand]: true };
export type CompositionTimeMicros = number & { readonly [compositionTimeBrand]: true };

const MICROS_PER_SECOND = 1_000_000;

function roundMicros(value: number): number {
  const rounded = Math.round(value);
  if (!Number.isSafeInteger(rounded)) {
    throw new RangeError('Microsecond timestamps must round to safe integers');
  }
  return rounded === 0 ? 0 : rounded;
}

export function asPerformanceMicros(value: number): PerformanceTimeMicros {
  return roundMicros(value) as PerformanceTimeMicros;
}

export function asCompositionMicros(value: number): CompositionTimeMicros {
  return roundMicros(value) as CompositionTimeMicros;
}

export function frameIndexToMicros(frameIndex: number, fps: RationalFps): CompositionTimeMicros {
  return asCompositionMicros((frameIndex * MICROS_PER_SECOND * fps.denominator) / fps.numerator);
}

export function microsToSeconds(micros: number): number {
  return micros / MICROS_PER_SECOND;
}

export function secondsToMicros(seconds: number): number {
  return roundMicros(seconds * MICROS_PER_SECOND);
}

export function clampTrimRange(
  startMicros: number,
  endMicros: number,
  durationMicros: number,
): { startMicros: number; endMicros: number } {
  const duration = Math.max(0, durationMicros);
  const start = Math.min(duration, Math.max(0, startMicros));
  const end = Math.min(duration, Math.max(start, endMicros));
  return { startMicros: start, endMicros: end };
}

/** A positive offset places the performance origin later on the composition timeline. */
export function compositionToPerformanceMicros(
  compMicros: CompositionTimeMicros,
  audioOffsetMs: number,
): PerformanceTimeMicros {
  return asPerformanceMicros(compMicros - audioOffsetMs * 1_000);
}
