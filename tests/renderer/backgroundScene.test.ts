import { expect, it } from 'vitest';
import { sceneFrame, hasScene, openScene } from '@engines/renderer/backgroundScene';
import { asPerformanceMicros as us } from '@core/time/clock';
import { createTimelineIR } from '@core/model/timeline';

it('keeps scene motion absolute and exposes only time-local musical data after a seek', () => {
  const timeline = createTimelineIR({
    title: 'private', tracks: [], scoreNotes: [], durationMicros: us(8_000_000),
    pedalEvents: [{ kind: 'sustain', value: 127, startMicros: us(3_000_000), endMicros: us(4_000_000) }],
    performanceNotes: [[0, 5], [2, 3], [4, 5]].map(([start, end], i) => ({
      startMicros: us(start! * 1e6), endMicros: us(end! * 1e6), midiPitch: i + 60, velocity: 90,
      id: String(i), trackId: 'private', voice: 1, staff: 1, scoreNoteIds: [], repeatOccurrence: 0,
    })),
    tempoMap: [], repeatOccurrences: [],
  });
  const frame = sceneFrame(timeline, 5e6, 2e6);
  expect(frame).toMatchObject({ time: 5, performanceTime: 3, pedal: 1 });
  expect(frame.activeNotes.map(n => n.midiPitch)).toEqual([60]);
  expect(frame.recentNotes.map(n => n.midiPitch)).toEqual([61]);
  expect(JSON.stringify(frame)).not.toContain('private');
  expect(sceneFrame(timeline, 0, 2e6)).toMatchObject({ performanceTime: -2, activeNotes: [], pedal: 0 });
  expect(sceneFrame(timeline, 5e6, 2e6)).toEqual(frame);
});

it('requires explicit module selection before a project can render a custom scene', () => {
  expect(hasScene('aurora-v1')).toBe(true);
  expect(() => openScene('0'.repeat(64), 1920, 1080)).toThrow('Select the original scene module');
});
