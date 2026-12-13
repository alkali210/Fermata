import type { PerformanceTimeMicros } from '../time/clock';
import type { Rational } from '../time/rational';
import type { NoteGradientConfig } from './noteGradient';

export const TRACK_PALETTE = ['#9dcfee', '#c7b0e7', '#9ddac2', '#f2d39a', '#e8aeca', '#f0b29c'] as const;

type ScoreVoice = number | string;

export interface ScoreTime {
  measureIndex: number;
  beat: Rational;
  scoreElementId?: string;
}

export interface ScoreNote {
  id: string;
  midiPitch: number;
  staff: number;
  voice: ScoreVoice;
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
  voice: ScoreVoice;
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

/** Playback order includes repeated measures, tempo changes and pickups. */
export function* measureBoundariesInWindow(
  measures: readonly RepeatOccurrence[], from: number, to: number,
): Generator<number> {
  let lo = 0;
  let hi = measures.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (measures[mid]!.startMicros < from) lo = mid + 1;
    else hi = mid;
  }
  let previous = -Infinity;
  for (let i = lo; i < measures.length; i++) {
    const start = measures[i]!.startMicros;
    if (start > to) return;
    if (start > previous) yield start;
    previous = start;
  }
  const end = measures[measures.length - 1]?.endMicros;
  if (end !== undefined && end > previous && end >= from && end <= to) yield end;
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
  voice?: ScoreVoice;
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

const voiceLayouts = new WeakMap<TimelineIR, Pick<TimelineIR, 'tracks' | 'performanceNotes'>>();

/** Split each part's staff by written voice without changing playback timing or note links. */
export function getVoiceTrackLayout(timeline: TimelineIR): Pick<TimelineIR, 'tracks' | 'performanceNotes'> {
  const cached = voiceLayouts.get(timeline);
  if (cached) return cached;

  const staves = new Map(timeline.tracks.map((staff) => [
    staff.id,
    { staff, voices: new Map<ScoreVoice, TrackInfo>() },
  ]));
  const performanceNotes = timeline.performanceNotes.map((note) => {
    const { staff, voices } = staves.get(note.trackId)!;
    let track = voices.get(note.voice);
    if (!track) {
      track = {
        ...staff,
        id: `voice:${JSON.stringify([staff.id, note.voice])}`,
        name: `${staff.name} — Voice ${note.voice}`,
        voice: note.voice,
      };
      voices.set(note.voice, track);
    }
    return { ...note, trackId: track.id };
  });
  const tracks: TrackInfo[] = [];
  for (const { voices } of staves.values()) {
    const ordered = [...voices.entries()].sort(([a], [b]) => {
      if (typeof a === 'number') return typeof b === 'number' ? a - b : -1;
      return typeof b === 'number' ? 1 : a.localeCompare(b);
    });
    for (const [, track] of ordered) {
      track.colorHex = TRACK_PALETTE[tracks.length % TRACK_PALETTE.length]!;
      tracks.push(track);
    }
  }
  const layout = { tracks, performanceNotes };
  voiceLayouts.set(timeline, layout);
  return layout;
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
