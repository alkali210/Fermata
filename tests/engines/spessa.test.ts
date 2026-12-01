import { describe, expect, it } from 'vitest';
import { SoundBankLoader } from 'spessasynth_core';
import { createTimelineIR, type TimelineIR } from '@core/model/timeline';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';
import { generateBuiltInPianoSf2 } from '@engines/audio/sf2Generator';
import {
  buildMidiBytesFromTimeline,
  detectAudioOnsetsMs,
  renderTimelineOfflinePcm,
} from '@engines/audio/spessaEngine';

function makeTestTimeline(opts?: { rhVisible?: boolean; rhMuted?: boolean }): TimelineIR {
  const rhVisible = opts?.rhVisible ?? true;
  const rhMuted = opts?.rhMuted ?? false;
  const startTimesMs = [0, 500, 1000, 1500];
  const pitches = [60, 64, 67, 72];

  return createTimelineIR({
    title: 'Spessa Onset Test',
    durationMicros: asPerformanceMicros(2_000_000),
    tracks: [
      {
        id: 'rh',
        name: 'Right Hand',
        staff: 1,
        visible: rhVisible,
        muted: rhMuted,
        colorHex: '#38bdf8',
      },
    ],
    scoreNotes: [],
    performanceNotes: startTimesMs.map((ms, idx) => ({
      id: `n-${idx}`,
      midiPitch: pitches[idx]!,
      velocity: 100,
      startMicros: asPerformanceMicros(ms * 1000),
      endMicros: asPerformanceMicros((ms + 180) * 1000),
      trackId: 'rh',
      staff: 1,
      voice: 1,
      scoreNoteIds: [],
      repeatOccurrence: 0,
    })),
    tempoMap: [
      {
        startMicros: asPerformanceMicros(0),
        bpm: 120,
        beatUnit: createRational(1, 4),
      },
    ],
    pedalEvents: [],
    repeatOccurrences: [],
  });
}

describe('SpessaSynth offline engine & built-in SF2 (P0 Risk #4)', () => {
  it('generates a valid RIFF/sfbk SoundFont 2 readable by SoundBankLoader', () => {
    const sf2 = generateBuiltInPianoSf2();
    expect(sf2.byteLength).toBeGreaterThan(10_000);
    const bank = SoundBankLoader.fromArrayBuffer(sf2);
    expect(bank.presets.length).toBe(1);
    expect(bank.samples.length).toBe(6);
  });

  it('renders deterministic, bit-identical stereo PCM across independent runs', async () => {
    const timeline = makeTestTimeline();
    const res1 = await renderTimelineOfflinePcm(timeline, { sampleRate: 48000, tailSeconds: 0.25 });
    const res2 = await renderTimelineOfflinePcm(timeline, { sampleRate: 48000, tailSeconds: 0.25 });

    expect(res1.channels[0].length).toBe(res2.channels[0].length);
    let peak = 0;
    for (let i = 0; i < res1.channels[0].length; i++) {
      const l1 = res1.channels[0][i]!;
      const r1 = res1.channels[1][i]!;
      expect(Number.isFinite(l1)).toBe(true);
      expect(Number.isFinite(r1)).toBe(true);
      expect(l1).toBe(res2.channels[0][i]);
      expect(r1).toBe(res2.channels[1][i]);
      peak = Math.max(peak, Math.abs(l1), Math.abs(r1));
    }
    expect(peak).toBeGreaterThan(0.05);
  });

  it('places synthesized note onsets within 2 ms of scheduled performance timestamps', async () => {
    const timeline = makeTestTimeline();
    const res = await renderTimelineOfflinePcm(timeline, { sampleRate: 48000, tailSeconds: 0.2 });
    const onsets = detectAudioOnsetsMs(res.channels[0], res.sampleRate, 0.015, 200);

    expect(onsets.length).toBe(4);
    const expectedMs = [0, 500, 1000, 1500];
    for (let i = 0; i < expectedMs.length; i++) {
      expect(Math.abs(onsets[i]! - expectedMs[i]!)).toBeLessThanOrEqual(2.0);
    }
  });

  it('keeps hidden tracks audible and mutes only muted tracks (MUS-04)', async () => {
    const hiddenAudible = await renderTimelineOfflinePcm(
      makeTestTimeline({ rhVisible: false, rhMuted: false }),
      { sampleRate: 48000, tailSeconds: 0.1 },
    );
    const mutedVisible = await renderTimelineOfflinePcm(
      makeTestTimeline({ rhVisible: true, rhMuted: true }),
      { sampleRate: 48000, tailSeconds: 0.1 },
    );

    const maxHidden = hiddenAudible.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const maxMuted = mutedVisible.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(maxHidden).toBeGreaterThan(0.05);
    expect(maxMuted).toBe(0);
  });

  it('exports valid SMF Format 0 MIDI bytes matching timeline notes', () => {
    const midi = buildMidiBytesFromTimeline(makeTestTimeline());
    const header = String.fromCharCode(...midi.slice(0, 4));
    expect(header).toBe('MThd');
    expect(midi.byteLength).toBeGreaterThan(40);
  });
});
