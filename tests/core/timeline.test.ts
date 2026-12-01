import { describe, expect, it } from 'vitest';
import {
  createTimelineIR,
  getActiveNotesAt,
  getNotesInWindow,
  getPedalStateAt,
  type PerformanceNoteEvent,
  type RepeatOccurrence,
  type TimelineIR,
} from '../../src/core/model/timeline';
import { asPerformanceMicros } from '../../src/core/time/clock';

function note(
  id: string,
  midiPitch: number,
  startMicros: number,
  endMicros: number,
  overrides: Partial<PerformanceNoteEvent> = {},
): PerformanceNoteEvent {
  return {
    id,
    midiPitch,
    velocity: 90,
    startMicros: asPerformanceMicros(startMicros),
    endMicros: asPerformanceMicros(endMicros),
    trackId: 'left',
    staff: 2,
    voice: 1,
    scoreNoteIds: [id],
    repeatOccurrence: 0,
    ...overrides,
  };
}

function occurrence(occurrenceIndex: number, startMicros: number, endMicros: number): RepeatOccurrence {
  return {
    occurrenceIndex,
    measureStart: 0,
    measureEnd: 2,
    startMicros: asPerformanceMicros(startMicros),
    endMicros: asPerformanceMicros(endMicros),
  };
}

function timelineWith(notes: PerformanceNoteEvent[] = []): TimelineIR {
  return {
    title: 'Timeline test',
    durationMicros: asPerformanceMicros(18_000_000),
    tracks: [],
    scoreNotes: [],
    performanceNotes: notes,
    repeatOccurrences: [],
    tempoMap: [],
    pedalEvents: [],
  };
}

describe('performance timeline', () => {
  it('includes a long tie that started before the window and preserves repeated occurrences', () => {
    const scoreNoteIds = ['tie-start', 'tie-stop'];
    const firstPass = note('first-pass', 48, 0, 8_000_000, { scoreNoteIds });
    const secondPass = note('second-pass', 48, 9_000_000, 17_000_000, { scoreNoteIds, repeatOccurrence: 1 });
    const high = note('high', 72, 6_000_000, 6_250_000);
    const low = note('low', 55, 6_000_000, 6_250_000);
    const expired = note('expired', 90, 4_000_000, 5_000_000);
    const source = timelineWith([secondPass, high, firstPass, low, expired]);
    source.repeatOccurrences = [occurrence(0, 0, 9_000_000), occurrence(1, 9_000_000, 18_000_000)];
    const timeline = createTimelineIR(source);

    expect(timeline.performanceNotes).toEqual([firstPass, expired, low, high, secondPass]);
    expect(source.performanceNotes).toEqual([secondPass, high, firstPass, low, expired]);
    expect(getNotesInWindow(timeline, 5_500_000, 6_000_000)).toEqual([firstPass, low, high]);
    expect(getNotesInWindow(timeline, 12_000_000, 13_000_000)).toEqual([secondPass]);
    expect(timeline.repeatOccurrences.map((repeat) => repeat.occurrenceIndex)).toEqual([0, 1]);
    expect(secondPass.scoreNoteIds).toEqual(firstPass.scoreNoteIds);
  });

  it('includes window endpoints and stops counting active notes at release', () => {
    const held = note('held', 48, 0, 100);
    const next = note('next', 60, 100, 200);
    const timeline = createTimelineIR(timelineWith([next, held]));

    expect(getNotesInWindow(timeline, 100, 100)).toEqual([held, next]);
    expect(getNotesInWindow(timeline, 101, 100)).toEqual([]);
    expect(getActiveNotesAt(timeline, 99)).toEqual([held]);
    expect(getActiveNotesAt(timeline, 100)).toEqual([next]);
    expect(getActiveNotesAt(timeline, 200)).toEqual([]);
  });

  it('keeps track visibility and muting independent of each other and of note queries', () => {
    const left = note('left-note', 48, 0, 100);
    const right = note('right-note', 72, 0, 100, { trackId: 'right', staff: 1 });
    const timeline = timelineWith([left, right]);
    const hiddenAudible = { id: 'left', name: 'Left', staff: 2, visible: false, muted: false, colorHex: '#8844CC' };
    const visibleMuted = { id: 'right', name: 'Right', staff: 1, visible: true, muted: true, colorHex: '#4488CC' };
    timeline.tracks = [hiddenAudible, visibleMuted];

    expect(getNotesInWindow(timeline, 0, 100)).toEqual([left, right]);
    expect(getActiveNotesAt(timeline, 50)).toEqual([left, right]);
    hiddenAudible.visible = true;
    visibleMuted.muted = false;
    expect(timeline.tracks.map(({ visible, muted }) => [visible, muted])).toEqual([[true, false], [true, false]]);
  });

  it('reads sustain state at press and release times and clamps the value to MIDI range', () => {
    const timeline = timelineWith();
    timeline.pedalEvents = [
      { startMicros: asPerformanceMicros(30), endMicros: asPerformanceMicros(40), kind: 'sustain', value: 200 },
      { startMicros: asPerformanceMicros(20), endMicros: asPerformanceMicros(30), kind: 'sustain', value: 80 },
    ];
    expect([19, 20, 30, 40].map((time) => getPedalStateAt(timeline, time))).toEqual([0, 80, 127, 0]);
  });
});
