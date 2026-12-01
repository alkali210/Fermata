import { describe, expect, it } from 'vitest';
import { createDefaultProjectDocument } from '@core/model/project';
import { createTimelineIR } from '@core/model/timeline';
import {
  compositionToTimelineMicros,
  computeWaterfallFallSeconds,
  resolveCompositionTiming,
} from '@core/model/timing';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';

describe('Composition timing, auto lead-in, and outro tail', () => {
  it('computes resolution-independent fall duration from top edge to hit line', () => {
    const doc = createDefaultProjectDocument('Timing Test');
    const sec1080 = computeWaterfallFallSeconds(doc.visual, 1920, 1080);
    const sec4k = computeWaterfallFallSeconds(doc.visual, 3840, 2160);
    // 1080 * (1 - 0.15) = 918 px at 320 px/s => 2.86875 s regardless of DPI scale
    expect(sec1080).toBeCloseTo(918 / 320, 5);
    expect(sec4k).toBeCloseTo(sec1080, 5);

    const portrait = computeWaterfallFallSeconds(doc.visual, 1080, 1920);
    // 1920 * (1 - 0.15) = 1632 px at 320 px/s => 5.1 s
    expect(portrait).toBeCloseTo(1632 / 320, 5);
  });

  it('calculates autoLeadIn minus pickup time, supports manual lead-in, and adds tailSeconds', () => {
    const doc = createDefaultProjectDocument('Lead-in Test');
    const timeline = createTimelineIR({
      title: 'Lead-in Test',
      durationMicros: asPerformanceMicros(5_000_000),
      tracks: [{ id: 't1', name: 'Piano', staff: 1, visible: true, muted: false, colorHex: '#7ADAF5' }],
      scoreNotes: [],
      performanceNotes: [
        {
          id: 'n1',
          midiPitch: 60,
          velocity: 90,
          startMicros: asPerformanceMicros(500_000),
          endMicros: asPerformanceMicros(1_000_000),
          trackId: 't1',
          staff: 1,
          voice: 1,
          scoreNoteIds: [],
          repeatOccurrence: 0,
        },
      ],
      tempoMap: [{ startMicros: asPerformanceMicros(0), bpm: 120, beatUnit: createRational(1, 4) }],
      pedalEvents: [],
      repeatOccurrences: [],
    });

    const autoTiming = resolveCompositionTiming(doc, timeline);
    // Default fall is 2.86875 s; first note starts at 0.5 s => auto lead-in = 2.36875 s
    expect(autoTiming.leadInMicros).toBe(2_368_750);
    // Default tail is 2.0 s (> max default particle life 1.85 s)
    expect(autoTiming.tailMicros).toBe(2_000_000);
    expect(autoTiming.totalDurationMicros).toBe(2_368_750 + 5_000_000 + 2_000_000);
    expect(compositionToTimelineMicros(0, autoTiming.leadInMicros)).toBe(-2_368_750);

    doc.timing.autoLeadIn = false;
    doc.timing.leadInSeconds = 1.2;
    doc.timing.tailSeconds = 1.5;
    const manualTiming = resolveCompositionTiming(doc, timeline);
    expect(manualTiming.leadInMicros).toBe(1_200_000);
    expect(manualTiming.tailMicros).toBe(1_500_000);
    expect(manualTiming.totalDurationMicros).toBe(7_700_000);
  });
});
