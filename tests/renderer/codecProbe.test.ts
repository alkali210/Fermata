import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXPORT_FORMATS, type ExportConfig, type ExportFormatKey } from '@core/model/project';
import { probeExactExportConfig } from '@engines/export/codecProbe';

const level5 = 'hvc1.1.6.L150.B0';
const level51 = 'hvc1.1.6.L153.B0';
const level52 = 'hvc1.1.6.L156.B0';

function configFor(format: ExportFormatKey, width: number, height: number, fps: number, videoBitrate: number): ExportConfig {
  return {
    ...EXPORT_FORMATS[format],
    width,
    height,
    fps: { numerator: fps, denominator: 1 },
    videoBitrate,
    audioBitrate: 192_000,
  };
}

function withEncoder(supports: (config: VideoEncoderConfig) => boolean) {
  const isConfigSupported = vi.fn(async (config: VideoEncoderConfig) => ({ supported: supports(config) }));
  vi.stubGlobal('VideoEncoder', { isConfigSupported });
  vi.stubGlobal('AudioEncoder', { isConfigSupported: async () => ({ supported: true }) });
  return isConfigSupported;
}

afterEach(() => vi.unstubAllGlobals());

describe('HEVC export level negotiation', () => {
  it('supports 1440p60 on a device that only accepts Main Level 5', async () => {
    withEncoder((config) => config.codec === level5);
    expect(await probeExactExportConfig(configFor('mp4:h265', 2560, 1440, 60, 16_000_000))).toMatchObject({
      supported: true,
      encoder: { codec: 'hevc', fullCodecString: level5 },
    });
  });

  it.each([
    [3840, 2160, 30, 25_000_000, level5],
    [3840, 2160, 60, 38_000_000, level51],
    [2160, 3840, 60, 38_000_000, level51],
    [2560, 1440, 60, 25_000_001, level51],
    [3840, 2160, 60, 40_000_001, level52],
  ])('keeps %ix%i @ %i fps and %i bps within the declared level', async (width, height, fps, bitrate, level) => {
    withEncoder(() => true);
    expect(await probeExactExportConfig(configFor('mp4:h265', width, height, fps, bitrate))).toMatchObject({
      supported: true,
      encoder: { fullCodecString: level },
    });
  });

  it('uses the next compatible level if the lowest level is rejected', async () => {
    withEncoder((config) => config.codec === level51);
    // A different bitrate keeps the capability cache separate from the Level 5-only device.
    expect(await probeExactExportConfig(configFor('mp4:h265', 2560, 1440, 60, 17_000_000))).toMatchObject({
      supported: true,
      encoder: { fullCodecString: level51 },
    });
  });

  it('does not advertise HEVC support at 4K60 when the encoder only accepts Level 5', async () => {
    const isConfigSupported = withEncoder((config) => config.codec === level5);
    const result = await probeExactExportConfig(configFor('mp4:h265', 3840, 2160, 60, 24_000_000));
    expect(result).toMatchObject({ supported: false, reason: expect.stringContaining('3840x2160 @ 60 fps') });
    expect(isConfigSupported).not.toHaveBeenCalledWith(expect.objectContaining({ codec: level5 }));
  });
});

describe('AV1 export level negotiation', () => {
  it.each([
    ['mp4:av1', 1920, 1080, 30, 5_000_000, 'av01.0.08M.08'],
    ['webm:av1', 1920, 1080, 60, 7_000_000, 'av01.0.09M.08'],
    ['mp4:av1', 2560, 1440, 60, 13_000_000, 'av01.0.12M.08'],
    ['mp4:av1', 3840, 2160, 60, 32_000_000, 'av01.0.13M.08'],
    ['webm:av1', 2160, 3840, 60, 32_000_000, 'av01.0.13M.08'],
    ['mp4:av1', 3840, 2160, 60, 40_000_001, 'av01.0.14M.08'],
  ] as const)('%s supports %ix%i @ %i fps, %i bps using %s', async (format, width, height, fps, bitrate, codec) => {
    withEncoder((candidate) => candidate.codec.startsWith('av01.'));
    expect(await probeExactExportConfig(configFor(format, width, height, fps, bitrate))).toMatchObject({
      supported: true,
      encoder: { codec: 'av1', fullCodecString: codec },
    });
  });

  it('does not silently substitute VP9 when the device cannot encode AV1', async () => {
    withEncoder((candidate) => candidate.codec.startsWith('vp09.'));
    const result = await probeExactExportConfig(configFor('webm:av1', 2560, 1440, 30, 9_000_000));
    expect(result).toMatchObject({ supported: false, reason: expect.stringContaining('Unsupported video codec AV1') });
  });
});
