import { SoundBankLoader, SpessaSynthProcessor, type MIDIController } from 'spessasynth_core';
import type { TimelineIR } from '@core/model/timeline';

export interface OfflineAudioRenderOptions {
  sampleRate?: number;
  soundBankBuffer?: ArrayBuffer;
  tailSeconds?: number;
  masterGain?: number;
  signal?: AbortSignal;
}

export interface OfflineAudioRenderResult {
  sampleRate: number;
  channels: [Float32Array, Float32Array];
  durationSeconds: number;
}

interface ScheduledMidiEvent {
  sampleIndex: number;
  order: number;
  channel: number;
  kind: 'noteOn' | 'noteOff' | 'cc';
  data1: number;
  data2: number;
}

const QUANTUM_SIZE = 128;
const YIELD_EVERY_QUANTA = 256;
// Skip GM channel 9 (percussion) when distributing overlapping pitched notes.
const MELODIC_MIDI_CHANNELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15] as const;

function createAbortError(message = 'Offline audio rendering aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/**
 * Assigns each audible note to a melodic MIDI channel such that simultaneous or
 * overlapping occurrences of the same MIDI pitch (e.g., across hands/voices) never
 * share a channel and therefore cannot cut each other off on `noteOff`.
 */
function allocateNoteMidiChannels<T extends { start: number; end: number; pitch: number; trackId: string; orderKey: string }>(
  items: T[],
): Array<{ item: T; channel: number }> {
  const sorted = [...items].sort(
    (a, b) =>
      a.start - b.start ||
      a.end - b.end ||
      a.pitch - b.pitch ||
      a.trackId.localeCompare(b.trackId) ||
      a.orderKey.localeCompare(b.orderKey),
  );

  // Track the latest active end timestamp per (channel, pitch).
  const activeEndByChannelPitch: number[][] = MELODIC_MIDI_CHANNELS.map(() =>
    new Array<number>(128).fill(-Infinity),
  );
  const trackOrder = new Map<string, number>();

  return sorted.map((item) => {
    let trackIdx = trackOrder.get(item.trackId);
    if (trackIdx === undefined) {
      trackIdx = trackOrder.size;
      trackOrder.set(item.trackId, trackIdx);
    }

    const startSlot = trackIdx % MELODIC_MIDI_CHANNELS.length;
    let chosenSlot = -1;
    let earliestEndSlot = 0;
    let earliestEnd = Infinity;

    for (let offset = 0; offset < MELODIC_MIDI_CHANNELS.length; offset++) {
      const slot = (startSlot + offset) % MELODIC_MIDI_CHANNELS.length;
      const busyUntil = activeEndByChannelPitch[slot]![item.pitch]!;
      if (busyUntil <= item.start) {
        chosenSlot = slot;
        break;
      }
      if (busyUntil < earliestEnd) {
        earliestEnd = busyUntil;
        earliestEndSlot = slot;
      }
    }

    if (chosenSlot < 0) {
      chosenSlot = earliestEndSlot;
    }

    activeEndByChannelPitch[chosenSlot]![item.pitch] = Math.max(
      activeEndByChannelPitch[chosenSlot]![item.pitch]!,
      item.end,
    );

    return {
      item,
      channel: MELODIC_MIDI_CHANNELS[chosenSlot]!,
    };
  });
}

/**
 * Deterministically renders a `TimelineIR` to stereo Float32Array PCM using `SpessaSynthProcessor`
 * in 128-sample Web Audio quanta with sub-quantum event splitting for sample-accurate note onsets.
 *
 * Respects `track.muted` strictly and ignores `track.visible` (MUS-04).
 */
export async function renderTimelineOfflinePcm(
  timeline: TimelineIR,
  options: OfflineAudioRenderOptions = {},
): Promise<OfflineAudioRenderResult> {
  throwIfAborted(options.signal);

  const sampleRate = options.sampleRate ?? 48000;
  const tailSeconds = options.tailSeconds ?? 0.6;
  const masterGain = options.masterGain ?? 1.0;

  const soundBankBuffer = options.soundBankBuffer;
  if (!soundBankBuffer || soundBankBuffer.byteLength === 0) {
    throw new Error(
      'No SoundFont loaded. Load an .sf2 or .sf3 file in Audio settings or switch audio source to External / Silent.',
    );
  }
  const soundBank = SoundBankLoader.fromArrayBuffer(soundBankBuffer);

  const processor = new SpessaSynthProcessor(sampleRate, {
    maxBufferSize: QUANTUM_SIZE,
    effectsEnabled: false,
    eventsEnabled: false,
  });

  try {
    await processor.ready;
    throwIfAborted(options.signal);

    processor.soundBankManager.addSoundBank(soundBank, 'main');

    const mutedTrackIds = new Set(
      timeline.tracks.filter((t) => t.muted).map((t) => t.id),
    );

    const rawNotes = timeline.performanceNotes
      .filter((note) => !mutedTrackIds.has(note.trackId))
      .map((note) => {
        const startSample = Math.max(0, Math.round((note.startMicros / 1_000_000) * sampleRate));
        const endSample = Math.max(
          startSample + 1,
          Math.round((note.endMicros / 1_000_000) * sampleRate),
        );
        return {
          start: startSample,
          end: endSample,
          pitch: Math.max(0, Math.min(127, note.midiPitch)),
          velocity: Math.max(1, Math.min(127, Math.round(note.velocity))),
          trackId: note.trackId,
          orderKey: note.id,
        };
      });

    const allocatedNotes = allocateNoteMidiChannels(rawNotes);
    const usedChannels = new Set<number>([0]);
    for (const entry of allocatedNotes) {
      usedChannels.add(entry.channel);
    }
    for (const channel of usedChannels) {
      processor.programChange(channel, 0);
    }

    const events: ScheduledMidiEvent[] = [];
    for (const { item, channel } of allocatedNotes) {
      events.push({
        sampleIndex: item.start,
        order: 1,
        channel,
        kind: 'noteOn',
        data1: item.pitch,
        data2: item.velocity,
      });
      events.push({
        sampleIndex: item.end,
        order: 0, // process noteOff before noteOn on the same sample
        channel,
        kind: 'noteOff',
        data1: item.pitch,
        data2: 0,
      });
    }

    for (const pedal of timeline.pedalEvents) {
      const startSample = Math.max(0, Math.round((pedal.startMicros / 1_000_000) * sampleRate));
      const endSample = Math.max(
        startSample + 1,
        Math.round((pedal.endMicros / 1_000_000) * sampleRate),
      );
      const ccVal = Math.max(0, Math.min(127, Math.round(pedal.value)));
      for (const channel of usedChannels) {
        events.push({
          sampleIndex: startSample,
          order: 0,
          channel,
          kind: 'cc',
          data1: 64,
          data2: ccVal,
        });
        events.push({
          sampleIndex: endSample,
          order: 0,
          channel,
          kind: 'cc',
          data1: 64,
          data2: 0,
        });
      }
    }

    events.sort((a, b) => a.sampleIndex - b.sampleIndex || a.order - b.order);

    const durationSeconds = Math.max(0.1, timeline.durationMicros / 1_000_000 + tailSeconds);
    const totalSamples = Math.ceil(durationSeconds * sampleRate);
    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);

    let eventIdx = 0;
    let sampleCursor = 0;
    let quantumCount = 0;

    while (sampleCursor < totalSamples) {
      throwIfAborted(options.signal);
      const blockEnd = Math.min(totalSamples, sampleCursor + QUANTUM_SIZE);

      // Split quantum at exact event sample boundaries for 0-sample onset jitter
      while (sampleCursor < blockEnd) {
        while (eventIdx < events.length && events[eventIdx]!.sampleIndex <= sampleCursor) {
          const ev = events[eventIdx]!;
          if (ev.kind === 'noteOn') {
            processor.noteOn(ev.channel, ev.data1, ev.data2);
          } else if (ev.kind === 'noteOff') {
            processor.noteOff(ev.channel, ev.data1);
          } else {
            processor.controllerChange(ev.channel, ev.data1 as MIDIController, ev.data2);
          }
          eventIdx++;
        }

        const nextEventSample =
          eventIdx < events.length ? events[eventIdx]!.sampleIndex : blockEnd;
        const sliceEnd = Math.min(blockEnd, nextEventSample);
        const count = sliceEnd - sampleCursor;
        if (count > 0) {
          processor.process(left, right, sampleCursor, count);
          sampleCursor = sliceEnd;
        }
      }

      quantumCount++;
      if (quantumCount % YIELD_EVERY_QUANTA === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    throwIfAborted(options.signal);

    if (masterGain !== 1.0) {
      for (let i = 0; i < totalSamples; i++) {
        left[i] = (left[i] ?? 0) * masterGain;
        right[i] = (right[i] ?? 0) * masterGain;
      }
    }

    return {
      sampleRate,
      channels: [left, right],
      durationSeconds: totalSamples / sampleRate,
    };
  } finally {
    processor.destroy();
  }
}

/**
 * Detects note onset timestamps (in milliseconds) from synthesized PCM using
 * short-window RMS energy jumps. Used in P0 Risk #4 onset drift checks.
 */
export function detectAudioOnsetsMs(
  pcm: Float32Array,
  sampleRate: number,
  thresholdLinear = 0.015,
  minGapMs = 120,
): number[] {
  const windowSamples = Math.max(16, Math.round(sampleRate * 0.002)); // 2ms RMS window
  const minGapSamples = Math.round((minGapMs / 1000) * sampleRate);
  const onsets: number[] = [];

  let prevRms = 0;
  let lastOnsetSample = -minGapSamples;

  for (let start = 0; start + windowSamples <= pcm.length; start += windowSamples) {
    let sumSq = 0;
    for (let i = 0; i < windowSamples; i++) {
      const s = pcm[start + i] ?? 0;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / windowSamples);
    const deltaRms = rms - prevRms;
    if (
      deltaRms >= thresholdLinear &&
      rms >= thresholdLinear * 1.2 &&
      start - lastOnsetSample >= minGapSamples
    ) {
      onsets.push((start / sampleRate) * 1000);
      lastOnsetSample = start;
    }
    prevRms = rms;
  }

  return onsets;
}

function encodeVlq(value: number): number[] {
  let v = Math.max(0, Math.floor(value));
  const bytes: number[] = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  return bytes;
}

/**
 * Encodes a `TimelineIR` into a Standard MIDI File (Format 0, PPQN=1000 @ 60 BPM => 1 tick = 1 ms)
 * for `spessasynth_lib` `WorkletSynthesizer` + `Sequencer` real-time parity comparison.
 */
export function buildMidiBytesFromTimeline(timeline: TimelineIR): Uint8Array {
  const mutedTrackIds = new Set(timeline.tracks.filter((t) => t.muted).map((t) => t.id));

  interface RawMidiMsg {
    tickMs: number;
    order: number;
    bytes: number[];
  }

  const msgs: RawMidiMsg[] = [
    // Set Tempo = 1,000,000 us/quarter (60 BPM), combined with PPQN=1000 => 1 tick = 1ms exact
    { tickMs: 0, order: 0, bytes: [0xff, 0x51, 0x03, 0x0f, 0x42, 0x40] },
  ];

  const rawNotes = timeline.performanceNotes
    .filter((note) => !mutedTrackIds.has(note.trackId))
    .map((note) => {
      const startMs = Math.max(0, Math.round(note.startMicros / 1000));
      const endMs = Math.max(startMs + 1, Math.round(note.endMicros / 1000));
      return {
        start: startMs,
        end: endMs,
        pitch: Math.max(0, Math.min(127, note.midiPitch)),
        velocity: Math.max(1, Math.min(127, Math.round(note.velocity))),
        trackId: note.trackId,
        orderKey: note.id,
      };
    });

  const allocated = allocateNoteMidiChannels(rawNotes);
  const usedChannels = new Set<number>([0]);
  for (const entry of allocated) {
    usedChannels.add(entry.channel);
  }
  for (const channel of usedChannels) {
    msgs.push({ tickMs: 0, order: 1, bytes: [0xc0 | channel, 0x00] });
  }

  for (const { item, channel } of allocated) {
    msgs.push({ tickMs: item.start, order: 3, bytes: [0x90 | channel, item.pitch, item.velocity] });
    msgs.push({ tickMs: item.end, order: 2, bytes: [0x80 | channel, item.pitch, 0] });
  }

  for (const pedal of timeline.pedalEvents) {
    const startMs = Math.max(0, Math.round(pedal.startMicros / 1000));
    const endMs = Math.max(startMs + 1, Math.round(pedal.endMicros / 1000));
    const val = Math.min(127, Math.round(pedal.value));
    for (const channel of usedChannels) {
      msgs.push({ tickMs: startMs, order: 2, bytes: [0xb0 | channel, 64, val] });
      msgs.push({ tickMs: endMs, order: 2, bytes: [0xb0 | channel, 64, 0] });
    }
  }

  msgs.sort((a, b) => a.tickMs - b.tickMs || a.order - b.order);

  const trackData: number[] = [];
  let prevTick = 0;
  for (const m of msgs) {
    const delta = Math.max(0, m.tickMs - prevTick);
    prevTick = m.tickMs;
    trackData.push(...encodeVlq(delta), ...m.bytes);
  }
  // End of track meta event
  trackData.push(0x00, 0xff, 0x2f, 0x00);

  const header = [
    0x4d, 0x54, 0x68, 0x64, // MThd
    0x00, 0x00, 0x00, 0x06, // header length 6
    0x00, 0x00, // format 0
    0x00, 0x01, // 1 track
    0x03, 0xe8, // division = 1000 PPQN
    0x4d, 0x54, 0x72, 0x6b, // MTrk
    (trackData.length >>> 24) & 0xff,
    (trackData.length >>> 16) & 0xff,
    (trackData.length >>> 8) & 0xff,
    trackData.length & 0xff,
  ];

  return new Uint8Array([...header, ...trackData]);
}
