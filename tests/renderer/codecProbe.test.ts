import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXPORT_FORMATS, type ExportConfig } from '@core/model/project';
import { probeExactExportConfig } from '@engines/export/codecProbe';

const level5 = 'hvc1.1.6.L150.B0';
const level51 = 'hvc1.1.6.L153.B0';
const level52 = 'hvc1.1.6.L156.B0';

function hevc(width: number, height: number, fps: number, videoBitrate: number): ExportConfig {
  return {
    ...EXPORT_FORMATS.h265,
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
    expect(await probeExactExportConfig(hevc(2560, 1440, 60, 16_000_000))).toMatchObject({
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
    expect(await probeExactExportConfig(hevc(width, height, fps, bitrate))).toMatchObject({
      supported: true,
      encoder: { fullCodecString: level },
    });
  });

  it('uses the next compatible level if the lowest level is rejected', async () => {
    withEncoder((config) => config.codec === level51);
    // A different bitrate keeps the capability cache separate from the Level 5-only device.
    expect(await probeExactExportConfig(hevc(2560, 1440, 60, 17_000_000))).toMatchObject({
      supported: true,
      encoder: { fullCodecString: level51 },
    });
  });

  it('does not advertise HEVC support at 4K60 when the encoder only accepts Level 5', async () => {
    const isConfigSupported = withEncoder((config) => config.codec === level5);
    const result = await probeExactExportConfig(hevc(3840, 2160, 60, 24_000_000));
    expect(result).toMatchObject({ supported: false, reason: expect.stringContaining('3840x2160 @ 60 fps') });
    expect(isConfigSupported).not.toHaveBeenCalledWith(expect.objectContaining({ codec: level5 }));
  });
});
