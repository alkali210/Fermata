import { resolveCompositionTiming } from '@core/model/timing';
import { asCompositionMicros, frameIndexToMicros } from '@core/time/clock';
import { useProjectStore } from '../store/useProjectStore';

export function markTrim(edge: 'in' | 'out', micros?: number) {
  const { project, timeline, currentMicros, updateProject } = useProjectStore.getState();
  if (!timeline) return;
  const duration = resolveCompositionTiming(project, timeline).totalDurationMicros;
  const time = micros ?? currentMicros;
  updateProject(({ trim }) => {
    if (edge === 'in') {
      trim.startMicros = asCompositionMicros(Math.max(0, Math.min(time, (trim.endMicros ?? duration) - 100_000)));
    } else {
      const end = Math.max(trim.startMicros + 100_000, Math.round(time));
      trim.endMicros = end >= duration ? null : asCompositionMicros(end);
    }
  });
}

export function stepFrame(direction: -1 | 1) {
  const state = useProjectStore.getState();
  if (!state.timeline) return;
  state.pausePlayback();
  const { project, currentMicros } = useProjectStore.getState();
  const fps = project.export.fps;
  const nearest = Math.round(currentMicros * fps.numerator / (fps.denominator * 1_000_000));
  const delta = frameIndexToMicros(nearest, fps) - currentMicros;
  const index = delta * direction > 0 ? nearest : nearest + direction;
  state.seekToMicros(frameIndexToMicros(index, fps));
}
