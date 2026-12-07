import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
} from 'mediabunny';
import { registerAacEncoder } from '@mediabunny/aac-encoder';
import { recommendVideoBitrate, type ExportConfig } from '@core/model/project';
import { FPS_60, rationalToNumber } from '@core/time/rational';

export interface VideoCodecProbeEntry {
  label: string;
  codec: string;
  width: number;
  height: number;
  hardwareAcceleration: HardwareAcceleration;
  supported: boolean;
  error?: string;
}

const VIDEO_CODEC_IDS = {
  h264: 'avc', h265: 'hevc', vp9: 'vp9', av1: 'av1',
} as const satisfies Record<ExportConfig['videoCodec'], string>;
type ExportVideoCodec = (typeof VIDEO_CODEC_IDS)[keyof typeof VIDEO_CODEC_IDS];

export interface VideoEncoderSelection {
  codec: ExportVideoCodec;
  fullCodecString: string;
  hardwareAcceleration: HardwareAcceleration;
}

export type ExactExportProbeResult =
  | { supported: true; encoder: VideoEncoderSelection; reason?: never }
  | { supported: false; reason: string };

const exactProbeCache = new Map<string, Promise<ExactExportProbeResult>>();
const HARDWARE_MODES = ['prefer-hardware', 'no-preference', 'prefer-software'] as const;

// ITU-T H.265 Annex A, Main profile/tier (https://ffmpeg.org/doxygen/8.1/h265__profile__level_8c_source.html).
// [level_idc, max luma samples per picture, max luma samples per second, max bitrate in Mbps]
const HEVC_MAIN_LEVELS = [
  [120, 2_228_224, 66_846_720, 12],
  [123, 2_228_224, 133_693_440, 20],
  [150, 8_912_896, 267_386_880, 25],
  [153, 8_912_896, 534_773_760, 40],
  [156, 8_912_896, 1_069_547_520, 60],
  [180, 35_651_584, 1_069_547_520, 60],
  [183, 35_651_584, 2_139_095_040, 120],
  [186, 35_651_584, 4_278_190_080, 240],
] as const;

function hevcMainCodecStrings(width: number, height: number, fps: number, bitrate: number): string[] {
  const samples = width * height;
  const sampleRate = samples * fps;
  const longestSideSquared = Math.max(width, height) ** 2;
  const candidates: string[] = [];
  for (const [level, pictureLimit, sampleRateLimit, mbpsLimit] of HEVC_MAIN_LEVELS) {
    if (samples <= pictureLimit && longestSideSquared <= pictureLimit * 8 &&
        sampleRate <= sampleRateLimit && bitrate <= mbpsLimit * 1_000_000) {
      candidates.push(`hvc1.1.6.L${level}.B0`);
    }
  }
  return candidates;
}

// AV1 Annex A, Main profile/tier (https://aomediacodec.github.io/av1-spec/#levels).
// [level index, max picture samples, max width, max height, max display samples/s, max Mbps]
const AV1_MAIN_LEVELS = [
  ['00', 147_456, 2048, 1152, 4_423_680, 1.5],
  ['01', 278_784, 2816, 1584, 8_363_520, 3],
  ['04', 665_856, 4352, 2448, 19_975_680, 6],
  ['05', 1_065_024, 5504, 3096, 31_950_720, 10],
  ['08', 2_359_296, 6144, 3456, 70_778_880, 12],
  ['09', 2_359_296, 6144, 3456, 141_557_760, 20],
  ['12', 8_912_896, 8192, 4352, 267_386_880, 30],
  ['13', 8_912_896, 8192, 4352, 534_773_760, 40],
  ['14', 8_912_896, 8192, 4352, 1_069_547_520, 60],
  ['15', 8_912_896, 8192, 4352, 1_069_547_520, 60],
  ['16', 35_651_584, 16384, 8704, 1_069_547_520, 60],
  ['17', 35_651_584, 16384, 8704, 2_139_095_040, 100],
  ['18', 35_651_584, 16384, 8704, 4_278_190_080, 160],
  ['19', 35_651_584, 16384, 8704, 4_278_190_080, 160],
] as const;

function av1MainCodecStrings(width: number, height: number, fps: number, bitrate: number): string[] {
  const samples = width * height;
  const displayRate = samples * fps;
  const candidates: string[] = [];
  for (const [level, pictureLimit, widthLimit, heightLimit, displayRateLimit, mbpsLimit] of AV1_MAIN_LEVELS) {
    if (samples <= pictureLimit && width <= widthLimit && height <= heightLimit &&
        displayRate <= displayRateLimit && bitrate <= mbpsLimit * 1_000_000) {
      candidates.push(`av01.0.${level}M.08`);
    }
  }
  return candidates;
}

function videoCodecStrings(codec: ExportVideoCodec, width: number, height: number, fps: number, bitrate: number): string[] {
  const px = width * height;
  switch (codec) {
    case 'hevc':
      return hevcMainCodecStrings(width, height, fps, bitrate);
    case 'av1':
      return av1MainCodecStrings(width, height, fps, bitrate);
    case 'avc':
      if (px <= 1920 * 1088 && fps <= 60) return ['avc1.64002a']; // High@L4.2
      return [px * fps > 3840 * 2160 * 32 ? 'avc1.640034' : 'avc1.640033'];
    case 'vp9':
      return [px <= 1920 * 1088 ? 'vp09.00.41.08' : 'vp09.00.51.08'];
  }
}

async function selectVideoEncoder(
  codec: ExportVideoCodec,
  codecStrings: readonly string[],
  width: number,
  height: number,
  frameRate: number,
  bitrate: number,
): Promise<VideoEncoderSelection | null> {
  const quality = new Quality({ bitrate });
  for (const hardwareAcceleration of HARDWARE_MODES) {
    for (const fullCodecString of codecStrings) {
      if (await canEncodeVideo(codec, { width, height, frameRate, quality, fullCodecString, hardwareAcceleration })) {
        return { codec, fullCodecString, hardwareAcceleration };
      }
    }
  }
  return null;
}

/**
 * Probes exact video+audio codec compatibility for the given `ExportConfig`
 * (exact width, height, framerate, bitrate, videoCodec, container).
 */
export function probeExactExportConfig(
  exportConfig: ExportConfig,
): Promise<ExactExportProbeResult> {
  const fps = rationalToNumber(exportConfig.fps);
  const videoCodecKey = VIDEO_CODEC_IDS[exportConfig.videoCodec];

  const cacheKey = `${exportConfig.container}:${videoCodecKey}:${exportConfig.width}x${exportConfig.height}@${fps}:${exportConfig.videoBitrate}`;
  const cached = exactProbeCache.get(cacheKey);
  if (cached) return cached;

  const pending = (async (): Promise<ExactExportProbeResult> => {
    if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') {
      return {
        supported: false,
        reason: 'WebCodecs VideoEncoder/AudioEncoder is unavailable in this environment',
      };
    }

    const { width, height, videoBitrate } = exportConfig;
    const codecStrings = videoCodecStrings(videoCodecKey, width, height, fps, videoBitrate);
    if (codecStrings.length === 0) {
      return {
        supported: false,
        reason: videoCodecKey === 'av1'
          ? 'AV1 Main does not support the selected resolution, frame rate and bitrate'
          : 'HEVC Main does not support the selected resolution, frame rate and bitrate',
      };
    }
    const encoder = await selectVideoEncoder(videoCodecKey, codecStrings, width, height, fps, videoBitrate);

    if (!encoder) {
      return {
        supported: false,
        reason: `Unsupported video codec ${exportConfig.videoCodec.toUpperCase()} (${codecStrings.join(', ')}) at ${width}x${height} @ ${fps.toFixed(0)} fps`,
      };
    }

    if (exportConfig.container === 'mp4') {
      const aacState = await ensureAacEncoderReady();
      if (!aacState.nativeAac && !aacState.wasmAacRegistered) {
        return {
          supported: false,
          reason: 'AAC audio encoder is unavailable for MP4 export',
        };
      }
    } else {
      const opusOk = await canEncodeAudio('opus').catch(() => false);
      if (!opusOk) {
        return {
          supported: false,
          reason: 'Opus audio encoder is unavailable for WebM export',
        };
      }
    }

    return { supported: true, encoder };
  })();

  exactProbeCache.set(cacheKey, pending);
  return pending;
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
  videoCodec: ExportVideoCodec;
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
    { name: '1080p', width: 1920, height: 1080, avc: 'avc1.64002a', vp9: 'vp09.00.41.08', bitrate: 16_000_000 },
    { name: '1440p', width: 2560, height: 1440, avc: 'avc1.640033', vp9: 'vp09.00.50.08', bitrate: 28_000_000 },
    { name: '4K', width: 3840, height: 2160, avc: 'avc1.640033', vp9: 'vp09.00.51.08', bitrate: 48_000_000 },
  ];

  for (const res of resolutions) {
    const hevcBitrate = recommendVideoBitrate({ width: res.width, height: res.height, fps: FPS_60, videoCodec: 'h265' });
    const av1Bitrate = recommendVideoBitrate({ width: res.width, height: res.height, fps: FPS_60, videoCodec: 'av1' });
    const candidates = [
      { label: `H.264 ${res.name}`, codec: res.avc, bitrate: res.bitrate },
      { label: `HEVC ${res.name}`, codec: hevcMainCodecStrings(res.width, res.height, 60, hevcBitrate)[0]!, bitrate: hevcBitrate },
      { label: `VP9 ${res.name}`, codec: res.vp9, bitrate: res.bitrate },
      { label: `AV1 ${res.name}`, codec: av1MainCodecStrings(res.width, res.height, 60, av1Bitrate)[0]!, bitrate: av1Bitrate },
    ];
    for (const c of candidates) {
      for (const hw of HARDWARE_MODES) {
        try {
          const support = await VideoEncoder.isConfigSupported({
            codec: c.codec,
            width: res.width,
            height: res.height,
            framerate: 60,
            bitrate: c.bitrate,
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
  smokeTests.push(
    await runSmokeMuxTest({
      name: 'MP4 AV1 + AAC',
      container: 'mp4',
      videoCodec: 'av1',
      audioCodec: 'aac',
      hardwareAcceleration: 'no-preference',
    }),
    await runSmokeMuxTest({
      name: 'WebM AV1 + Opus',
      container: 'webm',
      videoCodec: 'av1',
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
