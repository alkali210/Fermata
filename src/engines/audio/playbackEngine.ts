import type { AudioConfig } from '@core/model/project';
import type { TimelineIR } from '@core/model/timeline';
import { renderTimelineOfflinePcm } from './spessaEngine';

export interface StereoPcmData {
  sampleRate: number;
  channels: [Float32Array, Float32Array];
}

/**
 * Slices and time-shifts stereo PCM according to trim bounds and `offsetMs`.
 * Positive `offsetMs` delays audio relative to composition time t=0;
 * negative `offsetMs` skips ahead into the source audio.
 */
export function sliceAndShiftStereoPcm(params: {
  channels: [Float32Array, Float32Array];
  sampleRate: number;
  trimStartMicros: number;
  trimEndMicros: number;
  offsetMs?: number;
  gain?: number;
}): StereoPcmData {
  const { channels, sampleRate, trimStartMicros, trimEndMicros } = params;
  const offsetMs = params.offsetMs ?? 0;
  const gain = Math.max(0, params.gain ?? 1);

  const durationMicros = Math.max(0, trimEndMicros - trimStartMicros);
  const outSamples = Math.max(1, Math.round((durationMicros / 1_000_000) * sampleRate));
  const outL = new Float32Array(outSamples);
  const outR = new Float32Array(outSamples);

  const srcL = channels[0];
  const srcR = channels[1];
  const srcLen = Math.min(srcL.length, srcR.length);

  // Source sample corresponding to outIdx = 0
  const startSourceSec = trimStartMicros / 1_000_000 - offsetMs / 1000;
  const startSourceSample = Math.round(startSourceSec * sampleRate);

  for (let i = 0; i < outSamples; i++) {
    const srcIdx = startSourceSample + i;
    if (srcIdx >= 0 && srcIdx < srcLen) {
      outL[i] = (srcL[srcIdx] ?? 0) * gain;
      outR[i] = (srcR[srcIdx] ?? 0) * gain;
    }
  }

  return {
    sampleRate,
    channels: [outL, outR],
  };
}

function linearResampleChannel(
  input: Float32Array,
  srcRate: number,
  dstRate: number,
): Float32Array {
  if (srcRate === dstRate) return input;
  const outLen = Math.max(1, Math.round((input.length * dstRate) / srcRate));
  const out = new Float32Array(outLen);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    const s0 = input[i0] ?? 0;
    const s1 = input[i1] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

export async function prepareExportAudioPcm(params: {
  timeline: TimelineIR;
  audioConfig: AudioConfig;
  trimStartMicros: number;
  trimEndMicros: number;
  leadInMicros?: number;
  tailSeconds?: number;
  soundBankBuffer?: ArrayBuffer;
  externalPcm?: StereoPcmData;
  signal?: AbortSignal;
}): Promise<StereoPcmData | undefined> {
  const {
    timeline,
    audioConfig,
    trimStartMicros,
    trimEndMicros,
    soundBankBuffer,
    externalPcm,
    signal,
  } = params;
  const leadInMs = (params.leadInMicros ?? 0) / 1000;
  const synthTailSec = Math.max(0.6, Math.min(5, params.tailSeconds ?? 0.6));

  if (signal?.aborted) {
    const err = new Error('Export audio preparation aborted');
    err.name = 'AbortError';
    throw err;
  }

  if (audioConfig.source === 'silent' || audioConfig.muted || audioConfig.volume <= 0) {
    return undefined;
  }

  const targetSampleRate = 48000;

  if (audioConfig.source === 'external') {
    if (!externalPcm) return undefined;
    const chL = linearResampleChannel(
      externalPcm.channels[0],
      externalPcm.sampleRate,
      targetSampleRate,
    );
    const chR = linearResampleChannel(
      externalPcm.channels[1],
      externalPcm.sampleRate,
      targetSampleRate,
    );
    return sliceAndShiftStereoPcm({
      channels: [chL, chR],
      sampleRate: targetSampleRate,
      trimStartMicros,
      trimEndMicros,
      offsetMs: audioConfig.audioOffsetMs + leadInMs,
      gain: audioConfig.volume,
    });
  }

  const synthResult = await renderTimelineOfflinePcm(timeline, {
    sampleRate: targetSampleRate,
    soundBankBuffer,
    tailSeconds: synthTailSec,
    masterGain: 1.0,
    signal,
  });

  if (signal?.aborted) {
    const err = new Error('Export audio preparation aborted');
    err.name = 'AbortError';
    throw err;
  }

  return sliceAndShiftStereoPcm({
    channels: synthResult.channels,
    sampleRate: synthResult.sampleRate,
    trimStartMicros,
    trimEndMicros,
    offsetMs: leadInMs,
    gain: audioConfig.volume,
  });
}

export interface PlaybackAudioEngineDeps {
  createContext?: () => AudioContext;
  renderOffline?: typeof renderTimelineOfflinePcm;
}

/**
 * Web Audio playback engine using the AudioContext hardware clock as master (AUD-03).
 */
export class PlaybackAudioEngine {
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private activeSource: AudioBufferSourceNode | null = null;

  private synthBuffer: AudioBuffer | null = null;
  private synthCacheKey = '';
  private synthCacheGeneration = 0;

  private externalBuffer: AudioBuffer | null = null;
  private externalPcm: StereoPcmData | null = null;

  private isAudioClockActive = false;
  private isFallbackClockActive = false;
  private isPendingPlayStart = false;
  private playRequestId = 0;
  private playOriginCompMicros = 0;
  private playOriginAudioCtxTime = 0;
  private playOriginPerfMs = 0;

  private readonly createContextFn: () => AudioContext;
  private readonly renderOfflineFn: typeof renderTimelineOfflinePcm;

  constructor(deps: PlaybackAudioEngineDeps = {}) {
    this.createContextFn = deps.createContext ?? (() => new AudioContext({ sampleRate: 48000 }));
    this.renderOfflineFn = deps.renderOffline ?? renderTimelineOfflinePcm;
  }

  private ensureContext(): AudioContext {
    if (!this.audioCtx) {
      this.audioCtx = this.createContextFn();
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.connect(this.audioCtx.destination);
    }
    return this.audioCtx;
  }

  invalidateSynthCache(): void {
    this.playRequestId++;
    this.synthCacheGeneration++;
    this.isPendingPlayStart = false;
    this.synthBuffer = null;
    this.synthCacheKey = '';
  }

  getExternalPcm(): StereoPcmData | undefined {
    return this.externalPcm ?? undefined;
  }

  async decodeAudioToPrepared(
    bytes: Uint8Array,
  ): Promise<{ buffer: AudioBuffer; pcm: StereoPcmData; durationSeconds: number }> {
    const ctx = this.ensureContext();
    const copy = bytes.slice().buffer;
    const decoded = await ctx.decodeAudioData(copy);
    const ch0 = decoded.getChannelData(0);
    const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : ch0;
    return {
      buffer: decoded,
      pcm: {
        sampleRate: decoded.sampleRate,
        channels: [new Float32Array(ch0), new Float32Array(ch1)],
      },
      durationSeconds: decoded.duration,
    };
  }

  setPreparedExternalAudio(
    prepared: { buffer: AudioBuffer; pcm: StereoPcmData } | null,
  ): void {
    this.playRequestId++;
    this.isPendingPlayStart = false;
    if (prepared) {
      this.externalBuffer = prepared.buffer;
      this.externalPcm = prepared.pcm;
    } else {
      this.externalBuffer = null;
      this.externalPcm = null;
    }
  }

  async decodeExternalAudio(bytes: Uint8Array): Promise<{ durationSeconds: number }> {
    const prepared = await this.decodeAudioToPrepared(bytes);
    this.setPreparedExternalAudio(prepared);
    return { durationSeconds: prepared.durationSeconds };
  }

  clearExternalAudio(): void {
    this.setPreparedExternalAudio(null);
  }

  async ensureSynthBuffer(
    timeline: TimelineIR,
    soundBankBuffer?: ArrayBuffer,
    cacheKey = 'default',
    tailSeconds = 0.6,
  ): Promise<AudioBuffer> {
    if (this.synthBuffer && this.synthCacheKey === cacheKey) {
      return this.synthBuffer;
    }
    const gen = this.synthCacheGeneration;
    const ctx = this.ensureContext();
    const rendered = await this.renderOfflineFn(timeline, {
      sampleRate: ctx.sampleRate,
      soundBankBuffer,
      tailSeconds: Math.max(0.6, Math.min(5, tailSeconds)),
    });
    const buf = ctx.createBuffer(2, rendered.channels[0].length, rendered.sampleRate);
    buf.getChannelData(0).set(rendered.channels[0]);
    buf.getChannelData(1).set(rendered.channels[1]);
    if (gen === this.synthCacheGeneration) {
      this.synthBuffer = buf;
      this.synthCacheKey = cacheKey;
    }
    return buf;
  }

  async play(params: {
    startCompMicros: number;
    audioConfig: AudioConfig;
    timeline: TimelineIR;
    soundBankBuffer?: ArrayBuffer;
    synthCacheKey: string;
    leadInMicros?: number;
    tailSeconds?: number;
  }): Promise<void> {
    const requestId = ++this.playRequestId;
    this.stopSourceOnly();

    const { startCompMicros, audioConfig, timeline, soundBankBuffer, synthCacheKey } = params;
    const leadInMs = (params.leadInMicros ?? 0) / 1000;
    this.playOriginCompMicros = startCompMicros;
    this.playOriginPerfMs = performance.now();

    if (audioConfig.source === 'silent' || audioConfig.muted || audioConfig.volume <= 0) {
      this.isPendingPlayStart = false;
      this.isAudioClockActive = false;
      this.isFallbackClockActive = true;
      return;
    }

    this.isPendingPlayStart = true;
    let ctx: AudioContext;
    let bufferToPlay: AudioBuffer | null = null;
    let offsetMs = 0;

    try {
      ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      if (requestId !== this.playRequestId) {
        return;
      }

      if (audioConfig.source === 'external') {
        bufferToPlay = this.externalBuffer;
        offsetMs = audioConfig.audioOffsetMs + leadInMs;
      } else {
        bufferToPlay = await this.ensureSynthBuffer(
          timeline,
          soundBankBuffer,
          synthCacheKey,
          params.tailSeconds ?? 0.6,
        );
        offsetMs = leadInMs;
      }
    } catch (err) {
      if (requestId !== this.playRequestId) {
        return;
      }
      this.isPendingPlayStart = false;
      throw err;
    }

    if (requestId !== this.playRequestId) {
      return;
    }

    if (!bufferToPlay || !this.gainNode) {
      this.isPendingPlayStart = false;
      this.isAudioClockActive = false;
      this.isFallbackClockActive = true;
      this.playOriginPerfMs = performance.now();
      return;
    }

    this.gainNode.gain.setValueAtTime(audioConfig.volume, ctx.currentTime);

    const sourceTimeSec = startCompMicros / 1_000_000 - offsetMs / 1000;
    const srcNode = ctx.createBufferSource();
    srcNode.buffer = bufferToPlay;
    srcNode.connect(this.gainNode);

    const now = ctx.currentTime;
    if (sourceTimeSec >= 0) {
      if (sourceTimeSec < bufferToPlay.duration) {
        srcNode.start(now, sourceTimeSec);
      }
    } else {
      srcNode.start(now + Math.abs(sourceTimeSec), 0);
    }

    this.activeSource = srcNode;
    this.playOriginCompMicros = startCompMicros;
    this.playOriginAudioCtxTime = now;
    this.isPendingPlayStart = false;
    this.isFallbackClockActive = false;
    this.isAudioClockActive = true;
  }

  setVolumeAndMute(volume: number, muted: boolean): void {
    if (this.audioCtx && this.gainNode) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : Math.max(0, volume), this.audioCtx.currentTime);
    }
  }

  getCurrentCompositionMicros(): number {
    if (this.isPendingPlayStart) {
      return this.playOriginCompMicros;
    }
    if (this.isAudioClockActive && this.audioCtx) {
      const elapsedSec = Math.max(0, this.audioCtx.currentTime - this.playOriginAudioCtxTime);
      return this.playOriginCompMicros + Math.round(elapsedSec * 1_000_000);
    }
    if (this.isFallbackClockActive) {
      const elapsedMs = Math.max(0, performance.now() - this.playOriginPerfMs);
      return this.playOriginCompMicros + Math.round(elapsedMs * 1000);
    }
    return this.playOriginCompMicros;
  }

  private stopSourceOnly(): void {
    if (this.activeSource) {
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // Ignore already-stopped source
      }
      this.activeSource = null;
    }
    this.isAudioClockActive = false;
    this.isFallbackClockActive = false;
  }

  pause(): number {
    const pos = this.getCurrentCompositionMicros();
    this.playRequestId++;
    this.isPendingPlayStart = false;
    this.stopSourceOnly();
    this.playOriginCompMicros = pos;
    return pos;
  }

  dispose(): void {
    this.playRequestId++;
    this.synthCacheGeneration++;
    this.isPendingPlayStart = false;
    this.stopSourceOnly();
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
      this.gainNode = null;
    }
  }
}
