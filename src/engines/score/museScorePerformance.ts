import type { PerformanceNoteEvent, RepeatOccurrence, TimelineIR } from '@core/model/timeline';
import { asPerformanceMicros } from '@core/time/clock';
import { rationalToNumber } from '@core/time/rational';
import type { VerovioRenderResult } from './verovioEngine';

const MICROS_PER_MINUTE = 60_000_000;
const QUARTER = { numerator: 1, denominator: 4 } as const;
// Allow a swung eighth note (1/6 of a quarter late), but require mostly written-position anchors.
const MAX_ONSET_SHIFT_BEATS = 0.2;

interface BeatSegment {
  beat: number;
  micros: number;
  microsPerBeat: number;
}

function upperBound<T>(items: readonly T[], value: number, key: (item: T) => number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(items[mid]!) <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function beatClock(segments: readonly BeatSegment[]) {
  return {
    toMicros(beat: number): number {
      const segment = segments[Math.max(0, upperBound(segments, beat, (s) => s.beat) - 1)]!;
      return segment.micros + (beat - segment.beat) * segment.microsPerBeat;
    },
    toBeat(micros: number): number {
      const segment = segments[Math.max(0, upperBound(segments, micros, (s) => s.micros) - 1)]!;
      return segment.beat + (micros - segment.micros) / segment.microsPerBeat;
    },
  };
}

function clockFromTimeline(timeline: TimelineIR) {
  const segments: BeatSegment[] = [{ beat: 0, micros: 0, microsPerBeat: 500_000 }];
  for (const tempo of timeline.tempoMap) {
    const previous = segments[segments.length - 1]!;
    const micros = tempo.startMicros;
    const microsPerBeat = MICROS_PER_MINUTE / (tempo.bpm * 4 * rationalToNumber(tempo.beatUnit));
    const next = {
      beat: previous.beat + (micros - previous.micros) / previous.microsPerBeat,
      micros,
      microsPerBeat,
    };
    if (micros === previous.micros) segments[segments.length - 1] = next;
    else segments.push(next);
  }
  return beatClock(segments);
}

interface MidiNote {
  pitch: number;
  velocity: number;
  startTick: number;
  endTick: number;
  lane: number;
}

/** Read only the SMF events needed for the overlay, without allocating from chunk/event lengths. */
function readPerformanceMidi(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invalid = () => new Error('Invalid MuseScore Standard MIDI file');
  if (bytes.length < 14 || view.getUint32(0) !== 0x4d546864 || view.getUint32(4) !== 6) throw invalid();
  const format = view.getUint16(8);
  const trackCount = view.getUint16(10);
  const ppq = view.getUint16(12);
  if (format > 1 || !trackCount || (format === 0 && trackCount !== 1) || !ppq || ppq >= 0x8000) {
    throw invalid();
  }

  const notes: MidiNote[] = [];
  const tempos = new Map([[0, 500_000]]);
  let cursor = 14;
  for (let track = 0; track < trackCount; track++) {
    if (cursor + 8 > bytes.length || view.getUint32(cursor) !== 0x4d54726b) throw invalid();
    const end = cursor + 8 + view.getUint32(cursor + 4);
    cursor += 8;
    if (end > bytes.length) throw invalid();
    let tick = 0;
    let status = 0;
    let ended = false;
    const held = new Map<number, { notes: MidiNote[]; head: number }>();

    const byte = () => {
      if (cursor >= end) throw invalid();
      return bytes[cursor++]!;
    };
    const vlq = () => {
      let value = 0;
      for (let i = 0; i < 4; i++) {
        const b = byte();
        value = value * 128 + (b & 0x7f);
        if (b < 0x80) return value;
      }
      throw invalid();
    };

    while (cursor < end) {
      tick += vlq();
      const next = bytes[cursor];
      if (next === undefined || cursor >= end) throw invalid();
      const event = next >= 0x80 ? byte() : status;
      if (event === 0xff || event === 0xf0 || event === 0xf7) {
        status = 0;
        const meta = event === 0xff ? byte() : -1;
        const length = vlq();
        if (cursor + length > end) throw invalid();
        if (meta === 0x51) {
          if (length !== 3) throw invalid();
          const tempo = (bytes[cursor]! << 16) | (bytes[cursor + 1]! << 8) | bytes[cursor + 2]!;
          if (!tempo) throw invalid();
          tempos.set(tick, tempo);
        } else if (meta === 0x2f) {
          if (length !== 0 || cursor !== end) throw invalid();
          ended = true;
        }
        cursor += length;
        continue;
      }
      if (event < 0x80 || event >= 0xf0) throw invalid();
      status = event;
      const kind = event & 0xf0;
      const channel = event & 0x0f;
      const data1 = byte();
      const data2 = kind === 0xc0 || kind === 0xd0 ? 0 : byte();
      if (data1 >= 128 || data2 >= 128) throw invalid();
      if (kind !== 0x80 && kind !== 0x90) continue;
      const key = channel * 128 + data1;
      let queue = held.get(key);
      if (kind === 0x90 && data2 > 0) {
        if (!queue) held.set(key, (queue = { notes: [], head: 0 }));
        queue.notes.push({ pitch: data1, velocity: data2, startTick: tick, endTick: tick, lane: track * 16 + channel });
      } else if (queue) {
        const note = queue.notes[queue.head++]!;
        if (queue.head === queue.notes.length) held.delete(key);
        if (tick > note.startTick) {
          note.endTick = tick;
          notes.push(note);
        }
      }
    }
    if (!ended || held.size > 0) throw invalid();
  }
  if (cursor !== bytes.length) throw invalid();

  let micros = 0;
  let lastTick = 0;
  let lastTempo = 500_000;
  const segments: BeatSegment[] = [];
  for (const [tick, microsPerBeat] of [...tempos].sort(([a], [b]) => a - b)) {
    micros += ((tick - lastTick) * lastTempo) / ppq;
    segments.push({ beat: tick / ppq, micros, microsPerBeat });
    lastTick = tick;
    lastTempo = microsPerBeat;
  }
  return { notes, ppq, segments, clock: beatClock(segments) };
}

interface OnsetGroup {
  beat: number;
  written: PerformanceNoteEvent[];
  played: MidiNote[];
}

function samePerformance(a: MidiNote, b: MidiNote): boolean {
  return a.startTick === b.startTick && a.endTick === b.endTick && a.velocity === b.velocity;
}

function nearestUnique(
  group: OnsetGroup,
  ppq: number,
  played: Iterable<MidiNote> = group.played,
): MidiNote | undefined {
  let best: MidiNote | undefined;
  let distance = Infinity;
  let ambiguous = false;
  for (const note of played) {
    const error = Math.abs(note.startTick - group.beat * ppq);
    if (error < distance - 0.001) {
      best = note;
      distance = error;
      ambiguous = false;
    } else if (Math.abs(error - distance) <= 0.001 && best && !samePerformance(best, note)) {
      ambiguous = true;
    }
  }
  return ambiguous ? undefined : best;
}

function linkPerformance(groups: readonly OnsetGroup[], ppq: number) {
  const matches = new Map<PerformanceNoteEvent, MidiNote>();
  const affinities = new Map<string, Map<number, number>>();
  for (const group of groups) {
    if (group.written.length !== 1) continue;
    const note = nearestUnique(group, ppq);
    if (!note) continue;
    const written = group.written[0]!;
    matches.set(written, note);
    // Learn lanes only from clear, tightly aligned anchors; never assume MIDI track ordering.
    if (group.played.length === 1 && Math.abs(note.startTick - group.beat * ppq) <= 1) {
      let counts = affinities.get(written.trackId);
      if (!counts) affinities.set(written.trackId, (counts = new Map()));
      counts.set(note.lane, (counts.get(note.lane) ?? 0) + 1);
    }
  }

  type Proposal = { written: PerformanceNoteEvent; played: MidiNote; votes: number };
  for (const group of groups) {
    if (group.written.length < 2 || group.played.length === 0) continue;
    const written = new Set(group.written);
    const played = new Set(group.played);
    while (written.size > 0 && played.size > 0) {
      if (written.size === 1) {
        const note = nearestUnique(group, ppq, played);
        if (note) matches.set(written.values().next().value!, note);
        break;
      }
      if (written.size === played.size && group.played.every((note) => samePerformance(note, group.played[0]!))) {
        const candidates = played.values();
        for (const note of written) matches.set(note, candidates.next().value!);
        break;
      }
      const proposals: Proposal[] = [];
      for (const note of written) {
        const affinity = affinities.get(note.trackId);
        let best: MidiNote | undefined;
        let votes = 0;
        for (const candidate of played) {
          const count = affinity?.get(candidate.lane) ?? 0;
          if (count > votes) {
            best = candidate;
            votes = count;
          } else if (count === votes) {
            best = undefined;
          }
        }
        if (best) proposals.push({ written: note, played: best, votes });
      }
      if (proposals.length === 0) break;
      let linked = false;
      for (const proposal of proposals) {
        let contested = false;
        for (const note of written) {
          if (note !== proposal.written &&
            (affinities.get(note.trackId)?.get(proposal.played.lane) ?? 0) >= proposal.votes) {
            contested = true;
            break;
          }
        }
        if (contested) continue;
        matches.set(proposal.written, proposal.played);
        written.delete(proposal.written);
        played.delete(proposal.played);
        linked = true;
      }
      if (!linked) break;
    }
  }
  return matches;
}

/** Keep existing IDs and give MuseScore's anonymous notes IDs shared by the parser and Verovio. */
export function prepareMuseScoreMusicXml(xml: string): string {
  let prefix = 'fermata-mscz-note-';
  while (xml.includes(prefix)) prefix += 'x';
  let nextId = 0;
  return xml.replace(
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^"'[\]>]|"[^"]*"|'[^']*'|\[[\s\S]*?\]\s*)*>|<note(?=[\s/>])(?:[^>'"]|"[^"]*"|'[^']*')*>/g,
    (tag) => {
      if (!tag.startsWith('<note')) return tag;
      for (const attribute of tag.matchAll(/\s+([^\s=]+)\s*=\s*(?:"[^"]*"|'[^']*')/g)) {
        if (attribute[1] === 'id') return tag;
      }
      return `<note id="${prefix}${++nextId}"${tag.slice(5)}`;
    },
  );
}

/** Overlay the exported MIDI performance without replacing any written notes or track ownership. */
export function applyMuseScorePerformance(timeline: TimelineIR, midi: Uint8Array): string[] {
  let parsed: ReturnType<typeof readPerformanceMidi>;
  try {
    parsed = readPerformanceMidi(midi);
  } catch {
    return ['MuseScore MIDI could not be read; using MusicXML timing and dynamics.'];
  }

  const { ppq, notes, segments, clock } = parsed;
  const xmlClock = clockFromTimeline(timeline);
  const incompatible = () => ['MuseScore MIDI does not match the MusicXML playback; using MusicXML timing and dynamics.'];
  const groupsByPitch = new Map<number, OnsetGroup[]>();
  const groups: OnsetGroup[] = [];
  for (const note of timeline.performanceNotes) {
    let list = groupsByPitch.get(note.midiPitch);
    if (!list) groupsByPitch.set(note.midiPitch, (list = []));
    const beat = xmlClock.toBeat(note.startMicros);
    let group = list[list.length - 1];
    if (!group || group.beat !== beat) {
      group = { beat, written: [], played: [] };
      list.push(group);
      groups.push(group);
    }
    group.written.push(note);
  }
  const scoreEndBeat = xmlClock.toBeat(timeline.durationMicros);
  const releaseLimit = scoreEndBeat + 1;
  if (!Number.isSafeInteger(Math.round(clock.toMicros(releaseLimit)))) return incompatible();
  let candidateCount = 0;
  for (const note of notes) {
    const beat = note.startTick / ppq;
    if (beat > scoreEndBeat + MAX_ONSET_SHIFT_BEATS || note.endTick / ppq > releaseLimit) {
      return incompatible();
    }
    const pitchGroups = groupsByPitch.get(note.pitch);
    if (!pitchGroups) continue;
    const at = upperBound(pitchGroups, beat, (group) => group.beat);
    const before = pitchGroups[at - 1];
    const after = pitchGroups[at];
    const beforeDistance = before ? beat - before.beat : Infinity;
    const afterDistance = after ? after.beat - beat : Infinity;
    if (Math.min(beforeDistance, afterDistance) > MAX_ONSET_SHIFT_BEATS ||
      Math.abs(beforeDistance - afterDistance) < 0.5 / ppq) continue;
    (beforeDistance < afterDistance ? before : after)!.played.push(note);
    candidateCount++;
  }

  if (groups.length === 0) return notes.length > 0 ? incompatible() : [];
  let aligned = 0;
  let anchored = 0;
  for (const group of groups) {
    if (group.played.length) aligned++;
    if (group.played.some((note) => Math.abs(note.startTick - group.beat * ppq) <= 1)) anchored++;
  }
  // Leave room for ornamental attacks, but don't overlay a different MIDI that happens
  // to contain the written notes among a much larger unrelated performance.
  if (aligned * 5 < groups.length * 4 || anchored * 2 < groups.length || candidateCount * 4 < notes.length) {
    return incompatible();
  }

  const matches = linkPerformance(groups, ppq);
  const retime = (micros: number) => asPerformanceMicros(clock.toMicros(xmlClock.toBeat(micros)));
  let duration = retime(timeline.durationMicros);
  let shortenedTies = 0;
  const writtenById = timeline.performanceNotes.some((note) => note.scoreNoteIds.length > 1)
    ? new Map(timeline.scoreNotes.map((note) => [note.id, note]))
    : undefined;
  const performanceNotes = timeline.performanceNotes.map((note) => {
    const played = matches.get(note);
    const start = played ? asPerformanceMicros(clock.toMicros(played.startTick / ppq)) : retime(note.startMicros);
    let incompleteTie = false;
    if (played && writtenById && note.scoreNoteIds.length > 1) {
      let lastTieBeat = xmlClock.toBeat(note.startMicros);
      for (let i = 0; i + 1 < note.scoreNoteIds.length; i++) {
        const written = writtenById.get(note.scoreNoteIds[i]!);
        if (written) lastTieBeat += rationalToNumber(written.durationBeats);
      }
      incompleteTie = played.endTick <= Math.round(lastTieBeat * ppq);
      if (incompleteTie) shortenedTies++;
    }
    const end = played && !incompleteTie
      ? asPerformanceMicros(clock.toMicros(played.endTick / ppq))
      : retime(note.endMicros);
    const endMicros = asPerformanceMicros(Math.max(start + 1, end));
    if (endMicros > duration) duration = endMicros;
    return { ...note, startMicros: start, endMicros, velocity: played?.velocity ?? note.velocity };
  }).sort((a, b) => a.startMicros - b.startMicros || a.midiPitch - b.midiPitch);

  timeline.performanceNotes = performanceNotes;
  timeline.durationMicros = duration;
  timeline.repeatOccurrences = timeline.repeatOccurrences.map((repeat) => ({
    ...repeat, startMicros: retime(repeat.startMicros), endMicros: retime(repeat.endMicros),
  }));
  timeline.pedalEvents = timeline.pedalEvents.map((pedal) => ({
    ...pedal, startMicros: retime(pedal.startMicros), endMicros: retime(pedal.endMicros),
  }));
  timeline.tempoMap = [];
  for (const segment of segments) {
    if (segment.micros > duration) break;
    timeline.tempoMap.push({
      startMicros: asPerformanceMicros(segment.micros),
      bpm: MICROS_PER_MINUTE / segment.microsPerBeat,
      beatUnit: QUARTER,
    });
  }
  delete timeline.timemap;
  const warnings: string[] = [];
  const unmatched = performanceNotes.length - matches.size;
  if (unmatched > 0) {
    warnings.push(`MuseScore MIDI could not be linked to ${unmatched} note(s); those notes use MusicXML dynamics and beat positions.`);
  }
  if (shortenedTies > 0) {
    warnings.push(`MuseScore MIDI ended before ${shortenedTies} written tie(s); those notes use MusicXML release positions.`);
  }
  return warnings;
}

/** Use performed onsets and releases for the rendered written noteheads (including repeats). */
export function syncMuseScoreTimemap(timeline: TimelineIR, rendered: VerovioRenderResult): void {
  const renderedIds = new Set(rendered.noteOnsets.map((hit) => hit.notatedId));
  const clock = clockFromTimeline(timeline);
  if (!timeline.scoreNotes.some((note) => renderedIds.has(note.id))) {
    // For XML without shared IDs, only retime quarter stamps if both renderings cover the same span.
    const beat = (entry: (typeof rendered.timemap)[number]) => entry.qstamp ?? entry.qfrac[0] / entry.qfrac[1];
    const last = rendered.timemap[rendered.timemap.length - 1];
    const scoreEnd = timeline.repeatOccurrences[timeline.repeatOccurrences.length - 1]?.endMicros ?? timeline.durationMicros;
    const useBeats = last && Math.abs(beat(last) - clock.toBeat(scoreEnd)) < 1 / 64;
    timeline.timemap = rendered.timemap.map((entry) => ({
      tstampMs: useBeats ? clock.toMicros(beat(entry)) / 1000 : entry.tstamp,
      onIds: entry.on ?? [],
      offIds: entry.off ?? [],
    }));
    return;
  }

  type Entry = NonNullable<TimelineIR['timemap']>[number];
  const entries = new Map<number, Entry>();
  const entryAt = (micros: number) => {
    let entry = entries.get(micros);
    if (!entry) entries.set(micros, (entry = { tstampMs: micros / 1000, onIds: [], offIds: [] }));
    return entry;
  };
  const writtenById = new Map(timeline.scoreNotes.map((note) => [note.id, note]));
  const measureStarts = new Map<number, RepeatOccurrence[]>();
  for (const occurrence of timeline.repeatOccurrences) {
    let list = measureStarts.get(occurrence.measureStart);
    if (!list) measureStarts.set(occurrence.measureStart, (list = []));
    list[occurrence.occurrenceIndex] = occurrence;
  }
  for (const note of timeline.performanceNotes) {
    const first = writtenById.get(note.scoreNoteIds[0]!);
    if (!first) continue;
    const measure = measureStarts.get(first.scoreTime.measureIndex)?.[note.repeatOccurrence];
    let beat = measure
      ? clock.toBeat(measure.startMicros) + rationalToNumber(first.scoreTime.beat)
      : clock.toBeat(note.startMicros);
    let start: number = note.startMicros;
    for (let i = 0; i < note.scoreNoteIds.length; i++) {
      const id = note.scoreNoteIds[i]!;
      const written = writtenById.get(id);
      if (!written) continue;
      beat += rationalToNumber(written.durationBeats);
      // A tie sustains one performed note, but the cursor/highlight still advances at each tie boundary.
      const end = i + 1 === note.scoreNoteIds.length
        ? note.endMicros
        : Math.min(note.endMicros, Math.round(clock.toMicros(beat)));
      if (end > start) {
        entryAt(start).onIds.push(id);
        entryAt(end).offIds.push(id);
        start = end;
      }
    }
  }

  const ordered = [...entries.values()].sort((a, b) => a.tstampMs - b.tstampMs);
  const active = new Map<string, number>();
  for (const entry of ordered) {
    // Two occurrences may overlap; their shared written notehead remains active until both end.
    entry.offIds = entry.offIds.filter((id) => {
      const remaining = (active.get(id) ?? 1) - 1;
      if (remaining > 0) active.set(id, remaining);
      else active.delete(id);
      return remaining === 0;
    });
    for (const id of entry.onIds) active.set(id, (active.get(id) ?? 0) + 1);
  }
  timeline.timemap = ordered;
}
