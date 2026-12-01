import { describe, expect, it } from 'vitest';
import { createTimelineIR } from '@core/model/timeline';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';
import { prepareExportAudioPcm, sliceAndShiftStereoPcm } from '@engines/audio/playbackEngine';

describe('Audio mixer trim & millisecond offset alignment (MUS-05, AUD-02/03)', () => {
  it('applies positive and negative millisecond offsets and trim bounds accurately', () => {
    const sampleRate = 1000; // 1 sample = 1 ms for exact index verification
    const srcL = new Float32Array(2000);
    const srcR = new Float32Array(2000);
    for (let i = 0; i < 2000; i++) {
      srcL[i] = i + 1;
      srcR[i] = -(i + 1);
    }

    // Positive offset +200ms -> first 200 samples must be 0, sample 200 equals source 0
    const delayed = sliceAndShiftStereoPcm({
      channels: [srcL, srcR],
      sampleRate,
      trimStartMicros: 0,
      trimEndMicros: 1_000_000,
      offsetMs: 200,
      gain: 0.5,
    });
    expect(delayed.channels[0].length).toBe(1000);
    expect(delayed.channels[0][199]).toBe(0);
    expect(delayed.channels[0][200]).toBeCloseTo(0.5);
    expect(delayed.channels[1][200]).toBeCloseTo(-0.5);

    // Negative offset -150ms -> sample 0 equals source 150
    const advanced = sliceAndShiftStereoPcm({
      channels: [srcL, srcR],
      sampleRate,
      trimStartMicros: 0,
      trimEndMicros: 500_000,
      offsetMs: -150,
      gain: 1,
    });
    expect(advanced.channels[0].length).toBe(500);
    expect(advanced.channels[0][0]).toBe(151);
  });

  it('returns undefined when audio source is silent or muted, and renders synth when active', async () => {
    const timeline = createTimelineIR({
      title: 'Audio Mixer Test',
      durationMicros: asPerformanceMicros(500_000),
      tracks: [{ id: 't1', name: 'Piano', staff: 1, visible: true, muted: false, colorHex: '#38bdf8' }],
      scoreNotes: [],
      performanceNotes: [
        {
          id: 'n1',
          midiPitch: 60,
          velocity: 100,
          startMicros: asPerformanceMicros(0),
          endMicros: asPerformanceMicros(300_000),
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

    const silentRes = await prepareExportAudioPcm({
      timeline,
      audioConfig: { source: 'silent', volume: 1, muted: false, audioOffsetMs: 0 },
      trimStartMicros: 0,
      trimEndMicros: 500_000,
    });
    expect(silentRes).toBeUndefined();

    const synthRes = await prepareExportAudioPcm({
      timeline,
      audioConfig: { source: 'synth', volume: 0.8, muted: false, audioOffsetMs: 0 },
      trimStartMicros: 0,
      trimEndMicros: 500_000,
    });
    expect(synthRes).toBeDefined();
    expect(synthRes!.sampleRate).toBe(48000);
    expect(synthRes!.channels[0].length).toBe(24000);
    const peak = synthRes!.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.05);
  });
});
