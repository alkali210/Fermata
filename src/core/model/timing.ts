import { secondsToMicros } from '../time/clock';
import type { ProjectDocument, VisualPreset } from './project';
import type { TimelineIR } from './timeline';

export interface ResolvedCompositionTiming {
  leadInMicros: number;
  tailMicros: number;
  fallDurationSeconds: number;
  totalDurationMicros: number;
}

/**
 * Computes how many seconds a note takes to travel from the top of the waterfall
 * viewport to the keyboard hit line, matching `WebGpuOffscreenRenderer.renderFrame`.
 */
export function computeWaterfallFallSeconds(
  visual: VisualPreset,
  canvasWidth: number,
  canvasHeight: number,
): number {
  const W = Math.max(1, canvasWidth);
  const H = Math.max(1, canvasHeight);
  const uiScale = Math.min(W, H) / 1080;
  const pad = visual.layout.paddingPx * uiScale;
  const innerH = Math.max(1, H - pad * 2);
  const kbdH = visual.layout.keyboard.visible ? innerH * visual.layout.keyboard.heightRatio : 0;
  const waterfallTop = pad + visual.layout.waterfall.offsetYRatio * innerH;
  const kbdTop = H - pad - kbdH + visual.layout.keyboard.offsetYRatio * innerH;
  const waterfallBottom = Math.max(waterfallTop + 10 * uiScale, kbdTop);
  const waterfallH = waterfallBottom - waterfallTop;
  const pxPerSec = Math.max(10 * uiScale, visual.waterfall.speedPxPerSecond * uiScale);
  return waterfallH / pxPerSec;
}

/**
 * Resolves the composition-level lead-in, outro tail, and total playable/exportable duration.
 * Composition time t = 0 corresponds to performance time = -leadInMicros.
 */
export function resolveCompositionTiming(
  project: ProjectDocument,
  timeline: TimelineIR | null,
): ResolvedCompositionTiming {
  const fallDurationSeconds = computeWaterfallFallSeconds(
    project.visual,
    project.export.width,
    project.export.height,
  );
  const firstNoteStartMicros =
    timeline && timeline.performanceNotes.length > 0
      ? Math.max(0, timeline.performanceNotes[0]!.startMicros)
      : 0;
  const leadInSeconds = project.timing.autoLeadIn
    ? Math.max(0, fallDurationSeconds - firstNoteStartMicros / 1_000_000)
    : Math.max(0, project.timing.leadInSeconds);
  const leadInMicros = secondsToMicros(leadInSeconds);
  const tailMicros = secondsToMicros(Math.max(0, project.timing.tailSeconds));
  const totalDurationMicros = timeline
    ? leadInMicros + timeline.durationMicros + tailMicros
    : 0;

  return {
    leadInMicros,
    tailMicros,
    fallDurationSeconds,
    totalDurationMicros,
  };
}

export function compositionToTimelineMicros(
  compositionMicros: number,
  leadInMicros: number,
): number {
  return compositionMicros - leadInMicros;
}
