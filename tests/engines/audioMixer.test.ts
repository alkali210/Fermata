import { describe, expect, it, vi } from 'vitest';
import { createTimelineIR } from '@core/model/timeline';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';
import {
  PlaybackAudioEngine,
  prepareExportAudioPcm,
  sliceAndShiftStereoPcm,
} from '@engines/audio/playbackEngine';
import { createMinimalTestSf2 } from '../helpers/minimalSf2';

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
      soundBankBuffer: createMinimalTestSf2(),
    });
    expect(synthRes).toBeDefined();
    expect(synthRes!.sampleRate).toBe(48000);
    expect(synthRes!.channels[0].length).toBe(24000);
    const peak = synthRes!.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.05);

    // With leadInMicros=500ms and tailSeconds=1.0s, first 500ms is silent and total length includes leadIn+score+tail
    const paddedRes = await prepareExportAudioPcm({
      timeline,
      audioConfig: { source: 'synth', volume: 0.8, muted: false, audioOffsetMs: 0 },
      trimStartMicros: 0,
      trimEndMicros: 2_000_000,
      leadInMicros: 500_000,
      tailSeconds: 1.0,
      soundBankBuffer: createMinimalTestSf2(),
    });
    expect(paddedRes).toBeDefined();
    expect(paddedRes!.channels[0].length).toBe(96000);
    let preRollMax = 0;
    for (let i = 0; i < 23900; i++) {
      preRollMax = Math.max(preRollMax, Math.abs(paddedRes!.channels[0][i]!));
    }
    expect(preRollMax).toBe(0);
    let activePeak = 0;
    for (let i = 24000; i < 48000; i++) {
      activePeak = Math.max(activePeak, Math.abs(paddedRes!.channels[0][i]!));
    }
    expect(activePeak).toBeGreaterThan(0.05);
  });

  it('cancels pending play() requests on pause() without calling start() or advancing clock', async () => {
    let resolveResume!: () => void;
    let resolveSynth!: (res: {
      sampleRate: number;
      channels: [Float32Array, Float32Array];
      durationSeconds: number;
    }) => void;

    const startSpy = vi.fn();
    const fakeSource = {
      buffer: null as AudioBuffer | null,
      connect: vi.fn(),
      start: startSpy,
      stop: vi.fn(),
      disconnect: vi.fn(),
    };
    const fakeGain = {
      gain: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
    };
    let fakeCtxTime = 1.0;
    let fakeState: AudioContextState = 'suspended';
    const fakeCtxObj = {
      sampleRate: 48000,
      get state() {
        return fakeState;
      },
      get currentTime() {
        return fakeCtxTime;
      },
      destination: {} as AudioDestinationNode,
      resume: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveResume = () => {
              fakeState = 'running';
              resolve();
            };
          }),
      ),
      createGain: vi.fn(() => fakeGain as unknown as GainNode),
      createBuffer: vi.fn((channels: number, length: number, sampleRate: number) => {
        const arrays = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          sampleRate,
          length,
          duration: length / sampleRate,
          numberOfChannels: channels,
          getChannelData: (idx: number) => arrays[idx]!,
        } as unknown as AudioBuffer;
      }),
      createBufferSource: vi.fn(() => fakeSource as unknown as AudioBufferSourceNode),
      close: vi.fn(async () => {}),
    };
    const fakeCtx = fakeCtxObj as unknown as AudioContext;

    const engine = new PlaybackAudioEngine({
      createContext: () => fakeCtx,
      renderOffline: () =>
        new Promise((resolve) => {
          resolveSynth = resolve;
        }),
    });

    const timeline = createTimelineIR({
      title: 'Cancel Play Test',
      durationMicros: asPerformanceMicros(1_000_000),
      tracks: [{ id: 't1', name: 'Piano', staff: 1, visible: true, muted: false, colorHex: '#38bdf8' }],
      scoreNotes: [],
      performanceNotes: [],
      tempoMap: [{ startMicros: asPerformanceMicros(0), bpm: 120, beatUnit: createRational(1, 4) }],
      pedalEvents: [],
      repeatOccurrences: [],
    });

    const playPromise = engine.play({
      startCompMicros: 500_000,
      audioConfig: { source: 'synth', volume: 1, muted: false, audioOffsetMs: 0 },
      timeline,
      synthCacheKey: 'k1',
    });

    // Pause while play() is still awaiting ctx.resume()
    const pausedPos = engine.pause();
    expect(pausedPos).toBe(500_000);

    resolveResume();
    await playPromise;

    expect(startSpy).not.toHaveBeenCalled();

    // Now test cancelling during delayed offline synthesis
    const playPromise2 = engine.play({
      startCompMicros: 750_000,
      audioConfig: { source: 'synth', volume: 1, muted: false, audioOffsetMs: 0 },
      timeline,
      synthCacheKey: 'k2',
    });

    // Advance ctx time while paused happens during synthesis
    await Promise.resolve();
    const pausedPos2 = engine.pause();
    expect(pausedPos2).toBe(750_000);

    fakeCtxTime = 5.0;
    resolveSynth({
      sampleRate: 48000,
      channels: [new Float32Array(48000), new Float32Array(48000)],
      durationSeconds: 1,
    });
    await playPromise2;

    expect(startSpy).not.toHaveBeenCalled();
    expect(engine.getCurrentCompositionMicros()).toBe(750_000);
  });
});
