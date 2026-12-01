import { rationalToNumber, type RationalFps } from './rational';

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

export function computeExportFrameCount(
  trimStartMicros: number,
  trimEndMicros: number,
  fps: RationalFps,
): number {
  if (!Number.isFinite(trimStartMicros) || !Number.isFinite(trimEndMicros)) {
    throw new RangeError('Trim bounds must be finite numbers');
  }
  const activeDurationMicros = trimEndMicros - trimStartMicros;
  if (activeDurationMicros <= 0) {
    throw new RangeError(
      `Export trim range is empty or inverted (${trimStartMicros}..${trimEndMicros})`,
    );
  }
  const fpsNumber = rationalToNumber(fps);
  if (!Number.isFinite(fpsNumber) || fpsNumber <= 0) {
    throw new RangeError(`Invalid export frame rate: ${fpsNumber}`);
  }
  return Math.max(1, Math.ceil((activeDurationMicros / MICROS_PER_SECOND) * fpsNumber));
}

/** A positive offset places the performance origin later on the composition timeline. */
export function compositionToPerformanceMicros(
  compMicros: CompositionTimeMicros,
  audioOffsetMs: number,
): PerformanceTimeMicros {
  return asPerformanceMicros(compMicros - audioOffsetMs * 1_000);
}
