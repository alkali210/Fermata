import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  WebMOutputFormat,
  canEncodeAudio,
} from 'mediabunny';
import { registerAacEncoder } from '@mediabunny/aac-encoder';

export interface VideoCodecProbeEntry {
  label: string;
  codec: string;
  width: number;
  height: number;
  hardwareAcceleration: HardwareAcceleration;
  supported: boolean;
  error?: string;
}

const FULL_CODEC_CANDIDATES: Record<'avc' | 'hevc' | 'vp9', (w: number, h: number) => string> = {
  avc: (w, h) => (w * h <= 1920 * 1088 ? 'avc1.64002a' : 'avc1.640033'),
  hevc: (w, h) => (w * h <= 1920 * 1088 ? 'hvc1.1.6.L123.B0' : 'hvc1.1.6.L153.B0'),
  vp9: (w, h) => (w * h <= 1920 * 1088 ? 'vp09.00.41.08' : 'vp09.00.51.08'),
};

/**
 * Probes `VideoEncoder.isConfigSupported` prioritizing hardware acceleration (EXP-02),
 * falling back to `'no-preference'` / `'prefer-software'` when HW is unsupported for a given codec/resolution.
 */
export async function selectHardwareAcceleration(
  videoCodec: 'avc' | 'hevc' | 'vp9',
  width: number,
  height: number,
  bitrate: number,
): Promise<HardwareAcceleration> {
  if (typeof VideoEncoder === 'undefined') return 'no-preference';
  const codecStr = FULL_CODEC_CANDIDATES[videoCodec](width, height);
  for (const mode of ['prefer-hardware', 'no-preference', 'prefer-software'] as const) {
    try {
      const res = await VideoEncoder.isConfigSupported({
        codec: codecStr,
        width,
        height,
        framerate: 60,
        bitrate,
        hardwareAcceleration: mode,
      });
      if (res.supported) return mode;
    } catch {
      // Try next acceleration mode
    }
  }
  return 'no-preference';
}

export interface AudioCodecProbeEntry {
  label: string;
  codec: string;
  supported: boolean;
  error?: string;
}

export interface SmokeMuxResult {
  name: string;
  container: 'mp4' | 'webm';
  videoCodec: string;
  audioCodec: string;
  passed: boolean;
  bytes: number;
  headerValid: boolean;
  durationMs: number;
  error?: string;
}

export interface CodecProbeReport {
  webCodecsAvailable: boolean;
  videoMatrix: VideoCodecProbeEntry[];
  audioMatrix: AudioCodecProbeEntry[];
  nativeAacSupported: boolean;
  wasmAacRegisteredSupported: boolean;
  smokeTests: SmokeMuxResult[];
}

let aacRegistered = false;

export async function ensureAacEncoderReady(): Promise<{
  nativeAac: boolean;
  wasmAacRegistered: boolean;
}> {
  const nativeAac = await canEncodeAudio('aac').catch(() => false);
  if (nativeAac) {
    return { nativeAac: true, wasmAacRegistered: false };
  }
  if (!aacRegistered) {
    registerAacEncoder();
    aacRegistered = true;
  }
  const afterRegister = await canEncodeAudio('aac').catch(() => false);
  return { nativeAac: false, wasmAacRegistered: afterRegister };
}

function checkContainerHeader(bytes: Uint8Array, container: 'mp4' | 'webm'): boolean {
  if (bytes.byteLength < 16) return false;
  if (container === 'mp4') {
    // ISOBMFF starts with box size (4 bytes) + 'ftyp'
    return (
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    );
  }
  // WebM / Matroska EBML header: 0x1A 0x45 0xDF 0xA3
  return (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

async function runSmokeMuxTest(params: {
  name: string;
  container: 'mp4' | 'webm';
  videoCodec: 'avc' | 'hevc' | 'vp9';
  audioCodec: 'aac' | 'opus';
  hardwareAcceleration: HardwareAcceleration;
}): Promise<SmokeMuxResult> {
  const start = performance.now();
  try {
    const canvas = new OffscreenCanvas(640, 360);
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) {
      throw new Error('Could not get 2d context for smoke test canvas');
    }

    const format =
      params.container === 'mp4'
        ? new Mp4OutputFormat({ fastStart: false })
        : new WebMOutputFormat();
    const target = new BufferTarget();
    const output = new Output({ format, target });

    const videoSource = new CanvasSource(canvas, {
      codec: params.videoCodec,
      quality: new Quality({ bitrate: 4_000_000 }),
      hardwareAcceleration: params.hardwareAcceleration,
    });
    const audioSource = new AudioBufferSource({
      codec: params.audioCodec,
      quality: new Quality({ bitrate: 192_000 }),
    });

    output.addVideoTrack(videoSource);
    output.addAudioTrack(audioSource);
    await output.start();

    const sampleRate = 48000;
    const audioSamples = Math.round(sampleRate * 0.25);
    const audioBuffer = new AudioBuffer({
      length: audioSamples,
      numberOfChannels: 2,
      sampleRate,
    });
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.getChannelData(1);
    for (let i = 0; i < audioSamples; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.1;
      ch0[i] = s;
      ch1[i] = s;
    }
    await audioSource.add(audioBuffer);
    audioSource.close();

    const fps = 60;
    const frameDur = 1 / fps;
    for (let f = 0; f < 15; f++) {
      ctx2d.fillStyle = `rgb(${(f * 16) % 255}, 90, 190)`;
      ctx2d.fillRect(0, 0, 640, 360);
      await videoSource.add(f * frameDur, frameDur);
    }
    videoSource.close();
    await output.finalize();

    const raw = new Uint8Array(target.buffer ?? new ArrayBuffer(0));
    const headerValid = checkContainerHeader(raw, params.container);
    return {
      name: params.name,
      container: params.container,
      videoCodec: params.videoCodec,
      audioCodec: params.audioCodec,
      passed: raw.byteLength > 256 && headerValid,
      bytes: raw.byteLength,
      headerValid,
      durationMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    return {
      name: params.name,
      container: params.container,
      videoCodec: params.videoCodec,
      audioCodec: params.audioCodec,
      passed: false,
      bytes: 0,
      headerValid: false,
      durationMs: Math.round(performance.now() - start),
      error: (err as Error).message,
    };
  }
}

export async function runCodecProbe(): Promise<CodecProbeReport> {
  const webCodecsAvailable =
    typeof VideoEncoder !== 'undefined' && typeof AudioEncoder !== 'undefined';

  const videoMatrix: VideoCodecProbeEntry[] = [];
  const audioMatrix: AudioCodecProbeEntry[] = [];

  if (!webCodecsAvailable) {
    return {
      webCodecsAvailable: false,
      videoMatrix,
      audioMatrix,
      nativeAacSupported: false,
      wasmAacRegisteredSupported: false,
      smokeTests: [],
    };
  }

  const resolutions = [
    { name: '1080p', width: 1920, height: 1080, avc: 'avc1.64002a', hevc: 'hvc1.1.6.L123.B0', vp9: 'vp09.00.41.08', av1: 'av01.0.08M.08', bitrate: 16_000_000 },
    { name: '1440p', width: 2560, height: 1440, avc: 'avc1.640033', hevc: 'hvc1.1.6.L150.B0', vp9: 'vp09.00.50.08', av1: 'av01.0.12M.08', bitrate: 28_000_000 },
    { name: '4K', width: 3840, height: 2160, avc: 'avc1.640033', hevc: 'hvc1.1.6.L153.B0', vp9: 'vp09.00.51.08', av1: 'av01.0.13M.08', bitrate: 48_000_000 },
  ];

  for (const res of resolutions) {
    const candidates: Array<{ label: string; codec: string }> = [
      { label: `H.264 ${res.name}`, codec: res.avc },
      { label: `HEVC ${res.name}`, codec: res.hevc },
      { label: `VP9 ${res.name}`, codec: res.vp9 },
      { label: `AV1 ${res.name}`, codec: res.av1 },
    ];
    for (const c of candidates) {
      for (const hw of ['prefer-hardware', 'no-preference', 'prefer-software'] as const) {
        try {
          const support = await VideoEncoder.isConfigSupported({
            codec: c.codec,
            width: res.width,
            height: res.height,
            framerate: 60,
            bitrate: res.bitrate,
            hardwareAcceleration: hw,
          });
          videoMatrix.push({
            label: c.label,
            codec: c.codec,
            width: res.width,
            height: res.height,
            hardwareAcceleration: hw,
            supported: Boolean(support.supported),
          });
        } catch (err) {
          videoMatrix.push({
            label: c.label,
            codec: c.codec,
            width: res.width,
            height: res.height,
            hardwareAcceleration: hw,
            supported: false,
            error: (err as Error).message,
          });
        }
      }
    }
  }

  for (const ac of [
    { label: 'Native AAC (mp4a.40.2)', codec: 'mp4a.40.2' },
    { label: 'Opus', codec: 'opus' },
  ]) {
    try {
      const sup = await AudioEncoder.isConfigSupported({
        codec: ac.codec,
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 192_000,
      });
      audioMatrix.push({
        label: ac.label,
        codec: ac.codec,
        supported: Boolean(sup.supported),
      });
    } catch (err) {
      audioMatrix.push({
        label: ac.label,
        codec: ac.codec,
        supported: false,
        error: (err as Error).message,
      });
    }
  }

  const aacCheck = await ensureAacEncoderReady();

  const smokeTests: SmokeMuxResult[] = [];
  smokeTests.push(
    await runSmokeMuxTest({
      name: 'MP4 H.264 (HW) + AAC',
      container: 'mp4',
      videoCodec: 'avc',
      audioCodec: 'aac',
      hardwareAcceleration: 'prefer-hardware',
    }),
  );
  smokeTests.push(
    await runSmokeMuxTest({
      name: 'MP4 HEVC (HW) + AAC',
      container: 'mp4',
      videoCodec: 'hevc',
      audioCodec: 'aac',
      hardwareAcceleration: 'prefer-hardware',
    }),
  );
  smokeTests.push(
    await runSmokeMuxTest({
      name: 'WebM VP9 (no-preference) + Opus',
      container: 'webm',
      videoCodec: 'vp9',
      audioCodec: 'opus',
      hardwareAcceleration: 'no-preference',
    }),
  );

  return {
    webCodecsAvailable,
    videoMatrix,
    audioMatrix,
    nativeAacSupported: aacCheck.nativeAac,
    wasmAacRegisteredSupported: aacCheck.wasmAacRegistered,
    smokeTests,
  };
}
