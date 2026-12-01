import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parseMusicXmlToTimeline } from '@engines/score/musicXmlImporter';
import {
  applyMuseScorePerformance,
  prepareMuseScoreMusicXml,
  syncMuseScoreTimemap,
} from '@engines/score/museScorePerformance';
import { buildScoreLayoutIndex, evaluateScoreStateAt } from '@engines/score/scoreFollower';
import { renderScoreWithVerovio } from '@engines/score/verovioEngine';

type MidiEvent = readonly [tick: number, ...bytes: number[]];

function vlq(value: number): number[] {
  const bytes = [value & 0x7f];
  while ((value >>>= 7) > 0) bytes.unshift(0x80 | (value & 0x7f));
  return bytes;
}

function smf(...tracks: MidiEvent[][]): Uint8Array {
  const bytes = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, 1, 0xe0];
  for (const events of tracks) {
    let tick = 0;
    const data: number[] = [];
    for (const [at, ...message] of events.sort(([a], [b]) => a - b)) {
      data.push(...vlq(at - tick), ...message);
      tick = at;
    }
    data.push(0, 0xff, 0x2f, 0);
    bytes.push(0x4d, 0x54, 0x72, 0x6b, 0, 0, data.length >> 8, data.length & 0xff, ...data);
  }
  return Uint8Array.from(bytes);
}

function tempo(tick: number, microsPerBeat: number): MidiEvent {
  return [tick, 0xff, 0x51, 3, microsPerBeat >> 16, (microsPerBeat >> 8) & 0xff, microsPerBeat & 0xff];
}

function note(pitch: number, start: number, end: number, velocity: number, channel = 0): MidiEvent[] {
  return [[start, 0x90 | channel, pitch, velocity], [end, 0x90 | channel, pitch, 0]];
}

function xmlNote(step: string, staff = 1): string {
  return `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type><staff>${staff}</staff></note>`;
}

function score(...parts: string[]): string {
  return `<score-partwise version="4.0"><part-list>${parts.map((_, i) =>
    `<score-part id="P${i + 1}"><part-name>Instrument</part-name></score-part>`,
  ).join('')}</part-list>${parts.map((part, i) =>
    `<part id="P${i + 1}"><measure number="1">${part}</measure></part>`,
  ).join('')}</score-partwise>`;
}

const unisonScore = score(`${xmlNote('C')}${xmlNote('E')}`, `${xmlNote('D')}${xmlNote('E')}`);

function parse(xml: string) {
  return parseMusicXmlToTimeline(prepareMuseScoreMusicXml(xml), 'MuseScore import').timeline;
}

describe('MuseScore MIDI performance', () => {
  it('integrates tempo steps and repeat timing while highlighting performed notes in real Verovio layout', async () => {
    const fixture = await readFile(new URL('../fixtures/musicxml/03_repeats_volta.musicxml', import.meta.url), 'utf8');
    const xml = prepareMuseScoreMusicXml(fixture
      .replace('<sound tempo="120"/>\n      </direction>', `<sound tempo="120"/>
      </direction><direction><direction-type><pedal type="start"/></direction-type><offset>4</offset><staff>2</staff></direction>`)
      .replace('<sound tempo="96"/>\n      </direction>', `<sound tempo="96"/>
      </direction><direction><direction-type><pedal type="stop"/></direction-type><staff>2</staff></direction>`)
      .replace('<note>', '<note id="existing-note-id">'));
    const timeline = parseMusicXmlToTimeline(xml, 'MuseScore import').timeline;
    const firstC = timeline.performanceNotes.find((event) => event.scoreNoteIds.includes('existing-note-id'))!;
    const savedLinks = timeline.performanceNotes.map(({ id, trackId, repeatOccurrence, scoreNoteIds }) =>
      ({ id, trackId, repeatOccurrence, scoreNoteIds }));
    const bass = [
      ...note(48, 0, 1919, 50), ...note(55, 1920, 3839, 51),
      ...note(48, 3840, 5759, 52), ...note(48, 5760, 7679, 53),
    ];
    const treble = [
      ...note(72, 0, 840, 75), ...note(74, 960, 1919, 82), ...note(76, 1920, 3839, 92),
      ...note(72, 3840, 4799, 81), ...note(74, 4880, 5520, 96), ...note(79, 5760, 7679, 102),
    ];
    const midi = smf([
      tempo(0, 600_000), tempo(480, 750_000), tempo(960, 1_000_000),
      tempo(2880, 800_000), tempo(5760, 400_000),
    ], bass, treble);

    expect(prepareMuseScoreMusicXml(xml)).toBe(xml);
    expect(applyMuseScorePerformance(timeline, midi)).toEqual([]);
    for (const original of savedLinks) {
      expect(timeline.performanceNotes.find(({ id }) => id === original.id)).toMatchObject(original);
    }
    expect(timeline.tempoMap.map(({ startMicros }) => startMicros)).toEqual([
      0, 600_000, 1_350_000, 5_350_000, 10_150_000,
    ]);
    expect(timeline.repeatOccurrences.map(({ measureStart, startMicros }) => [measureStart, startMicros])).toEqual([
      [0, 0], [1, 3_350_000], [0, 6_950_000], [2, 10_150_000],
    ]);
    expect(timeline.pedalEvents).toMatchObject([{ startMicros: 600_000, endMicros: 10_150_000 }]);
    expect(timeline.durationMicros).toBe(11_750_000);
    expect(timeline.performanceNotes.find(({ id }) => id === firstC.id)).toMatchObject({
      velocity: 75, endMicros: 1_162_500,
    });
    const delayed = timeline.performanceNotes.find(({ midiPitch, repeatOccurrence }) => midiPitch === 74 && repeatOccurrence === 1)!;
    expect(delayed).toMatchObject({ startMicros: 8_683_333, endMicros: 9_750_000, velocity: 96 });

    const rendered = await renderScoreWithVerovio(xml, { preferEncodedBreaks: false });
    const layout = buildScoreLayoutIndex(rendered);
    expect(layout.notesById.has('existing-note-id')).toBe(true);
    syncMuseScoreTimemap(timeline, rendered);
    const id = delayed.scoreNoteIds[0]!;
    expect(evaluateScoreStateAt(layout, timeline, delayed.startMicros - 1, false).activeNotatedNoteIds).not.toContain(id);
    expect(evaluateScoreStateAt(layout, timeline, delayed.startMicros, false).activeNotatedNoteIds).toContain(id);
    expect(evaluateScoreStateAt(layout, timeline, delayed.endMicros, false).activeNotatedNoteIds).not.toContain(id);
  });

  it('resolves simultaneous unisons from pitch and onset anchors instead of MIDI track order', () => {
    const timeline = parse(unisonScore);
    const midi = smf(
      [...note(62, 0, 430, 55), [480, 64, 65], [840, 0x90, 64, 0]],
      [...note(60, 0, 450, 90), ...note(64, 480, 920, 106)],
    );
    expect(applyMuseScorePerformance(timeline, midi)).toEqual([]);
    const unison = timeline.performanceNotes.filter((event) => event.midiPitch === 64);
    expect(unison.find((event) => event.trackId === 'P1-staff-1')).toMatchObject({ velocity: 106, endMicros: 958333 });
    expect(unison.find((event) => event.trackId === 'P2-staff-1')).toMatchObject({ velocity: 65, endMicros: 875000 });
  });

  it('keeps written dynamics when identical note positions cannot disambiguate the tracks', () => {
    const timeline = parse(unisonScore);
    const writtenUnison = timeline.performanceNotes.filter((event) => event.midiPitch === 64);
    const midi = smf(
      [tempo(0, 600_000), ...note(60, 0, 470, 86), ...note(62, 0, 475, 70), ...note(64, 480, 910, 92)],
      note(64, 480, 820, 32),
    );
    expect(applyMuseScorePerformance(timeline, midi)[0]).toMatch(/could not be linked/);
    const unison = timeline.performanceNotes.filter((event) => event.midiPitch === 64);
    expect(unison.map((event) => event.velocity)).toEqual(writtenUnison.map((event) => event.velocity));
    expect(unison.map((event) => event.startMicros)).toEqual([600_000, 600_000]);
    expect(timeline.performanceNotes.find((event) => event.midiPitch === 60)?.velocity).toBe(86);
  });

  it('does not mutate MusicXML playback for invalid SMF or incompatible note positions', () => {
    const timeline = parse(unisonScore);
    const before = structuredClone(timeline);
    const valid = smf([tempo(0, 1_000_000), ...note(60, 0, 450, 100)]);
    expect(applyMuseScorePerformance(timeline, valid.subarray(0, -1))[0]).toMatch(/could not be read/);
    expect(timeline).toEqual(before);
    expect(applyMuseScorePerformance(timeline, valid)[0]).toMatch(/does not match/);
    expect(timeline).toEqual(before);
    const cluttered = smf(
      [...note(60, 0, 450, 100), ...note(62, 0, 450, 100), ...note(64, 480, 940, 100),
        ...Array.from({ length: 13 }, (_, i) => note(24 + i, 0, 450, 100)).flat()],
    );
    expect(applyMuseScorePerformance(timeline, cluttered)[0]).toMatch(/does not match/);
    expect(timeline).toEqual(before);
  });

  it('keeps tied noteheads in sync when a matched MIDI release does not reach the continuation', async () => {
    const xml = prepareMuseScoreMusicXml(await readFile(
      new URL('../fixtures/musicxml/02_cross_staff_ties.musicxml', import.meta.url),
      'utf8',
    ));
    const timeline = parseMusicXmlToTimeline(xml, 'Tie import').timeline;
    const midi = smf(
      [tempo(0, 500_000), tempo(960, 750_000), ...note(64, 0, 960, 75),
        ...note(59, 960, 1440, 78), ...note(72, 1440, 1920, 96), ...note(74, 2880, 3800, 100)],
      note(48, 0, 3839, 68),
    );
    expect(applyMuseScorePerformance(timeline, midi)[0]).toMatch(/ended before .* written tie/);
    const tied = timeline.performanceNotes.find(({ midiPitch }) => midiPitch === 72)!;
    expect(tied).toMatchObject({ startMicros: 1_750_000, endMicros: 4_000_000, velocity: 96 });
    const [startId, continuationId] = tied.scoreNoteIds;
    const rendered = await renderScoreWithVerovio(xml);
    syncMuseScoreTimemap(timeline, rendered);
    const layout = buildScoreLayoutIndex(rendered);
    const beforeBarline = evaluateScoreStateAt(layout, timeline, 2_499_999, false).activeNotatedNoteIds;
    expect(beforeBarline).toContain(startId);
    expect(beforeBarline).not.toContain(continuationId);
    const atBarline = evaluateScoreStateAt(layout, timeline, 2_500_000, false).activeNotatedNoteIds;
    expect(atBarline).not.toContain(startId);
    expect(atBarline).toContain(continuationId);
  });

  it('uses staff-scoped symbolic and sound dynamics at their written offsets without MIDI', () => {
    const timeline = parse(score(`<attributes><staves>2</staves><transpose number="2"><chromatic>-2</chromatic></transpose></attributes>
      <direction><direction-type><dynamics><p/></dynamics></direction-type><staff>1</staff></direction>
      ${xmlNote('C')}${xmlNote('D')}<backup><duration>2</duration></backup>
      <direction><direction-type><dynamics><f/></dynamics></direction-type><offset>1</offset><staff>1</staff></direction>
      <direction><direction-type><dynamics><ff/></dynamics></direction-type><staff>2</staff><sound dynamics="50"/></direction>
      ${xmlNote('C', 2)}${xmlNote('D', 2)}`));
    const treble = timeline.performanceNotes.filter((event) => event.staff === 1);
    expect(treble[1]!.velocity).toBeGreaterThan(treble[0]!.velocity);
    const bass = timeline.performanceNotes.filter((event) => event.staff === 2);
    expect(bass.map(({ midiPitch, velocity }) => [midiPitch, velocity])).toEqual([[58, 45], [60, 45]]);
  });
});
