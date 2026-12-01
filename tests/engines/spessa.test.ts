import { describe, expect, it } from 'vitest';
import { SoundBankLoader } from 'spessasynth_core';
import { createTimelineIR, type TimelineIR } from '@core/model/timeline';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';
import {
  buildMidiBytesFromTimeline,
  detectAudioOnsetsMs,
  renderTimelineOfflinePcm,
} from '@engines/audio/spessaEngine';
import { createMinimalTestSf2 } from '../helpers/minimalSf2';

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

describe('SpessaSynth offline engine (P0 Risk #4)', () => {
  const testSf2 = createMinimalTestSf2();

  it('produces a valid minimal RIFF/sfbk SoundFont 2 test fixture and rejects missing soundBankBuffer at runtime', async () => {
    expect(testSf2.byteLength).toBeGreaterThan(2000);
    const bank = SoundBankLoader.fromArrayBuffer(testSf2);
    expect(bank.presets.length).toBe(1);
    expect(bank.samples.length).toBe(1);

    await expect(
      renderTimelineOfflinePcm(makeTestTimeline(), { sampleRate: 48000, tailSeconds: 0.1 }),
    ).rejects.toThrow(/No SoundFont/i);
  });

  it('renders deterministic, bit-identical stereo PCM across independent runs', async () => {
    const timeline = makeTestTimeline();
    const res1 = await renderTimelineOfflinePcm(timeline, {
      sampleRate: 48000,
      soundBankBuffer: testSf2,
      tailSeconds: 0.25,
    });
    const res2 = await renderTimelineOfflinePcm(timeline, {
      sampleRate: 48000,
      soundBankBuffer: testSf2,
      tailSeconds: 0.25,
    });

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
    const res = await renderTimelineOfflinePcm(timeline, {
      sampleRate: 48000,
      soundBankBuffer: testSf2,
      tailSeconds: 0.2,
    });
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
      { sampleRate: 48000, soundBankBuffer: testSf2, tailSeconds: 0.1 },
    );
    const mutedVisible = await renderTimelineOfflinePcm(
      makeTestTimeline({ rhVisible: true, rhMuted: true }),
      { sampleRate: 48000, soundBankBuffer: testSf2, tailSeconds: 0.1 },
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

  it('keeps sustained notes sounding when an overlapping same-pitch note releases earlier', async () => {
    const baseTimeline = createTimelineIR({
      title: 'Overlapping Same Pitch',
      durationMicros: asPerformanceMicros(1_200_000),
      tracks: [
        { id: 'rh', name: 'Right Hand', staff: 1, visible: true, muted: false, colorHex: '#38bdf8' },
        { id: 'lh', name: 'Left Hand', staff: 2, visible: true, muted: false, colorHex: '#f59e0b' },
      ],
      scoreNotes: [],
      performanceNotes: [
        {
          id: 'held',
          midiPitch: 60,
          velocity: 100,
          startMicros: asPerformanceMicros(0),
          endMicros: asPerformanceMicros(1_000_000),
          trackId: 'rh',
          staff: 1,
          voice: 1,
          scoreNoteIds: [],
          repeatOccurrence: 0,
        },
        {
          id: 'short-overlap',
          midiPitch: 60,
          velocity: 100,
          startMicros: asPerformanceMicros(100_000),
          endMicros: asPerformanceMicros(200_000),
          trackId: 'lh',
          staff: 2,
          voice: 2,
          scoreNoteIds: [],
          repeatOccurrence: 0,
        },
      ],
      tempoMap: [{ startMicros: asPerformanceMicros(0), bpm: 120, beatUnit: createRational(1, 4) }],
      pedalEvents: [],
      repeatOccurrences: [],
    });

    const soloTimeline = createTimelineIR({
      ...baseTimeline,
      performanceNotes: [baseTimeline.performanceNotes[0]!],
    });

    const [rendered, soloRendered] = await Promise.all([
      renderTimelineOfflinePcm(baseTimeline, { sampleRate: 48000, soundBankBuffer: testSf2, tailSeconds: 0.1 }),
      renderTimelineOfflinePcm(soloTimeline, { sampleRate: 48000, soundBankBuffer: testSf2, tailSeconds: 0.1 }),
    ]);

    const rmsBetween = (buf: Float32Array, sr: number, startSec: number, endSec: number): number => {
      const s0 = Math.round(startSec * sr);
      const s1 = Math.round(endSec * sr);
      let sumSq = 0;
      for (let i = s0; i < s1; i++) {
        const v = buf[i] ?? 0;
        sumSq += v * v;
      }
      return Math.sqrt(sumSq / Math.max(1, s1 - s0));
    };

    const rmsOverlap = rmsBetween(rendered.channels[0], rendered.sampleRate, 0.4, 0.8);
    const rmsSolo = rmsBetween(soloRendered.channels[0], soloRendered.sampleRate, 0.4, 0.8);
    expect(rmsSolo).toBeGreaterThan(0.001);
    expect(rmsOverlap).toBeGreaterThanOrEqual(rmsSolo * 0.8);
  });

  it('aborts offline synthesis cleanly when AbortSignal triggers', async () => {
    const ac = new AbortController();
    const longTimeline = makeTestTimeline();
    longTimeline.durationMicros = asPerformanceMicros(20_000_000);
    ac.abort();
    await expect(
      renderTimelineOfflinePcm(longTimeline, {
        sampleRate: 48000,
        soundBankBuffer: testSf2,
        tailSeconds: 0.2,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
