import type { PerformanceTimeMicros } from '../time/clock';
import type { Rational } from '../time/rational';
import type { NoteGradientConfig } from './noteGradient';

export interface ScoreTime {
  measureIndex: number;
  beat: Rational;
  scoreElementId?: string;
}

export interface ScoreNote {
  id: string;
  midiPitch: number;
  staff: number;
  voice: number;
  scoreTime: ScoreTime;
  durationBeats: Rational;
  tiedFromId?: string;
  tiedToId?: string;
}

export interface PerformanceNoteEvent {
  id: string;
  midiPitch: number;
  velocity: number;
  startMicros: PerformanceTimeMicros;
  endMicros: PerformanceTimeMicros;
  trackId: string;
  staff: number;
  voice: number;
  scoreNoteIds: string[];
  repeatOccurrence: number;
}

export interface RepeatOccurrence {
  occurrenceIndex: number;
  measureStart: number;
  measureEnd: number;
  startMicros: PerformanceTimeMicros;
  endMicros: PerformanceTimeMicros;
}

export interface TempoEvent {
  startMicros: PerformanceTimeMicros;
  bpm: number;
  beatUnit: Rational;
}

export interface PedalEvent {
  startMicros: PerformanceTimeMicros;
  endMicros: PerformanceTimeMicros;
  kind: 'sustain';
  value: number;
}

export interface TrackInfo {
  id: string;
  name: string;
  staff: number;
  visible: boolean;
  muted: boolean;
  colorHex: string;
  noteGradient?: NoteGradientConfig;
}

export interface TimelineIR {
  title: string;
  durationMicros: PerformanceTimeMicros;
  tracks: TrackInfo[];
  scoreNotes: ScoreNote[];
  /** Ordered by start time, then by MIDI pitch. */
  performanceNotes: PerformanceNoteEvent[];
  tempoMap: TempoEvent[];
  pedalEvents: PedalEvent[];
  repeatOccurrences: RepeatOccurrence[];
  timemap?: Array<{ tstampMs: number; onIds: string[]; offIds: string[] }>;
}

function comparePerformanceNotes(a: PerformanceNoteEvent, b: PerformanceNoteEvent): number {
  return a.startMicros - b.startMicros || a.midiPitch - b.midiPitch;
}

/** Sort the performance notes at the import boundary without changing the source array. */
export function createTimelineIR(timeline: TimelineIR): TimelineIR {
  return { ...timeline, performanceNotes: [...timeline.performanceNotes].sort(comparePerformanceNotes) };
}

/** Return notes that touch or overlap the closed window. */
export function getNotesInWindow(
  timeline: TimelineIR,
  windowStartMicros: number,
  windowEndMicros: number,
): PerformanceNoteEvent[] {
  if (windowStartMicros > windowEndMicros) return [];
  return timeline.performanceNotes
    .filter((note) => note.startMicros <= windowEndMicros && note.endMicros >= windowStartMicros)
    .sort(comparePerformanceNotes);
}

/** A note becomes inactive at its release timestamp. */
export function getActiveNotesAt(timeline: TimelineIR, timeMicros: number): PerformanceNoteEvent[] {
  return timeline.performanceNotes
    .filter((note) => note.startMicros <= timeMicros && timeMicros < note.endMicros)
    .sort(comparePerformanceNotes);
}

export function getPedalStateAt(timeline: TimelineIR, timeMicros: number): number {
  let activePedal: PedalEvent | undefined;
  for (const pedal of timeline.pedalEvents) {
    if (
      pedal.startMicros <= timeMicros &&
      timeMicros < pedal.endMicros &&
      (!activePedal || pedal.startMicros >= activePedal.startMicros)
    ) {
      activePedal = pedal;
    }
  }
  return Math.min(127, Math.max(0, activePedal?.value ?? 0));
}
