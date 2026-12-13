import { describe, expect, it } from 'vitest';
import { createDefaultProjectDocument } from '@core/model/project';
import { clampKeyboardOffsets, resolveStageLayout, squareCoverPlacement } from '@core/model/stageLayout';
import { createTimelineIR, measureBoundariesInWindow } from '@core/model/timeline';
import {
  compositionToTimelineMicros,
  computeWaterfallFallSeconds,
  resolveCompositionTiming,
} from '@core/model/timing';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';

describe('Composition timing, auto lead-in, and outro tail', () => {
  it('fits a square next to the score and above the moved keyboard at both resolutions', () => {
    const { layout } = createDefaultProjectDocument().visual;
    layout.paddingPx = 20;
    layout.keyboard.offsetYPx = 80;
    const placement = squareCoverPlacement(layout, 1920, 1080)!;
    Object.assign(layout.score, placement.score);
    const { media } = placement;
    for (const [w, h] of [[1920, 1080], [3840, 2160]] as const) {
      const stage = resolveStageLayout(layout, w, h);
      expect(stage.scoreLeft + stage.scoreWidth).toBeCloseTo(media.offsetXRatio * w);
      expect(stage.scoreHeight).toBeCloseTo(media.heightRatio * h);
      expect(stage.scoreTop + stage.scoreHeight).toBeCloseTo(stage.keyboardTop);
      expect(media.widthRatio * w).toBeCloseTo(media.heightRatio * h);
      expect((media.offsetXRatio + media.widthRatio) * w).toBeCloseTo(w - stage.pad);
      expect(stage.waterfallTop).toBe(stage.pad);
    }
    layout.keyboard.offsetYPx = 1080;
    expect(squareCoverPlacement(layout, 1920, 1080)).toBeNull();
  });

  it('scrolls measure boundaries in playback order including repeats and the final bar', () => {
    const times = [0, 300000, 1800000, 2100000];
    const measures = times.slice(1).map((end, i) => ({
      occurrenceIndex: i, measureStart: i % 2, measureEnd: i % 2,
      startMicros: asPerformanceMicros(times[i]!), endMicros: asPerformanceMicros(end),
    }));
    expect([...measureBoundariesInWindow(measures, -500000, 0)]).toEqual([0]);
    expect([...measureBoundariesInWindow(measures, 1, 1800000)]).toEqual([300000, 1800000]);
    expect([...measureBoundariesInWindow(measures, 1900000, 2200000)]).toEqual([2100000]);
    expect([...measureBoundariesInWindow([], 0, 2100000)]).toEqual([]);
  });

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

  it.each([[1920, 1080], [1080, 1920], [3840, 2160]])(
    'keeps shifted keys and waterfall timing within a %i×%i stage',
    (width, height) => {
      const { visual } = createDefaultProjectDocument();
      const { keyboard } = visual.layout;
      const scale = Math.min(width, height) / 1080;
      visual.layout.paddingPx = 32;
      keyboard.widthRatio = 0.75;
      keyboard.offsetXPx = 120;
      keyboard.offsetYPx = 160;
      const moved = resolveStageLayout(visual.layout, width, height);
      expect(moved.keyboardLeft).toBeCloseTo(152 * scale);
      expect(computeWaterfallFallSeconds(visual, width, height)).toBeCloseTo(
        ((height / scale - 64) * 0.85 - 160) / 320,
      );

      keyboard.offsetXPx = keyboard.offsetYPx = -10_000;
      const low = resolveStageLayout(visual.layout, width, height);
      expect(low.offsetXPx).toBe(-32);
      expect(low.offsetYPx).toBe(-32);
      expect(low.keyboardLeft).toBe(0);
      expect(low.keyboardTop + low.keyboardHeight).toBeCloseTo(height);

      keyboard.offsetXPx = keyboard.offsetYPx = 10_000;
      const high = resolveStageLayout(visual.layout, width, height);
      expect(high.keyboardLeft + high.keyboardWidth).toBeCloseTo(width);
      expect(high.keyboardTop).toBeCloseTo(0);
      expect(computeWaterfallFallSeconds(visual, width, height)).toBe(0);
    },
  );

  it.each([[1920, 1080], [3840, 2160], [1080, 1920], [2160, 3840]])(
    'uses the same scaled gap for the waterfall and auto lead-in at %ix%i',
    (width, height) => {
      const doc = createDefaultProjectDocument();
      const { layout } = doc.visual;
      Object.assign(doc.export, { width, height });
      layout.paddingPx = 20;
      layout.gapPx = 12;
      layout.score.heightRatio = 0.3;
      layout.score.offsetYRatio = 0.1;
      const scale = Math.min(width, height) / 1080;
      const innerHeight = height - 40 * scale;
      const stage = resolveStageLayout(layout, width, height);
      expect(stage.waterfallTop).toBeCloseTo(32 * scale + 0.4 * innerHeight);
      expect(stage.keyboardTop).toBeCloseTo(20 * scale + 0.85 * innerHeight);
      const seconds = (stage.keyboardTop - stage.waterfallTop) / (320 * scale);
      expect(resolveCompositionTiming(doc, null).leadInMicros).toBe(Math.round(seconds * 1e6));
      doc.timing.autoLeadIn = false;
      expect(resolveCompositionTiming(doc, null).leadInMicros).toBe(2_000_000);
    },
  );

  it('keeps overlays, hidden zones and custom starts intact and clamps to the hit line', () => {
    const { visual } = createDefaultProjectDocument();
    const { layout } = visual;
    const stage = () => resolveStageLayout(layout, 1920, 1080);
    expect(stage().waterfallTop).toBe(0);
    layout.gapPx = 16;
    layout.score.visible = false;
    expect(stage().waterfallTop).toBe(0);
    layout.score.visible = true;
    layout.waterfall.visible = false;
    expect(stage().waterfallTop).toBe(0);
    layout.waterfall.visible = true;
    layout.waterfall.offsetYRatio = 0.5;
    expect(stage().waterfallTop).toBe(540);
    layout.score.heightRatio = 1;
    expect(stage().waterfallTop).toBe(stage().keyboardTop);
    expect(computeWaterfallFallSeconds(visual, 1920, 1080)).toBe(0);
  });

  it('does not let an unpadded full-width keyboard shift sideways or down', () => {
    const { visual } = createDefaultProjectDocument();
    visual.layout.keyboard.offsetXPx = 18;
    visual.layout.keyboard.offsetYPx = -18;
    const stage = resolveStageLayout(visual.layout, 1920, 1080);
    expect(stage.keyboardLeft).toBe(0);
    expect(stage.keyboardWidth).toBe(1920);
    expect(stage.keyboardTop).toBe(918);
  });

  it('clamps stored keyboard offsets when width/padding tighten and ignores hidden keyboard height', () => {
    const { visual } = createDefaultProjectDocument();
    const { keyboard } = visual.layout;
    keyboard.widthRatio = 0.7;
    keyboard.offsetXPx = 576;
    keyboard.widthRatio = 1;
    clampKeyboardOffsets(visual.layout, 1920, 1080);
    expect(keyboard.offsetXPx).toBe(0);

    visual.layout.paddingPx = 48;
    keyboard.offsetXPx = -48;
    visual.layout.paddingPx = 0;
    clampKeyboardOffsets(visual.layout, 1920, 1080);
    expect(keyboard.offsetXPx).toBe(0);

    keyboard.visible = false;
    keyboard.offsetYPx = 1000;
    keyboard.heightRatio = 0.25;
    const hiddenHigh = resolveStageLayout(visual.layout, 1920, 1080);
    keyboard.heightRatio = 0.08;
    const hiddenLow = resolveStageLayout(visual.layout, 1920, 1080);
    expect(hiddenHigh.maxOffsetYPx).toBe(1080);
    expect(hiddenHigh.keyboardTop).toBe(hiddenLow.keyboardTop);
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
