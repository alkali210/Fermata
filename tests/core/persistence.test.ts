import { describe, expect, it } from 'vitest';
import {
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  SCHEMA_VERSION,
} from '@core/model/project';
import { buildDefaultExportFileName } from '@core/model/filename';
import {
  parseProjectDocument,
  parseVisualPreset,
  serializeProjectDocument,
  serializeVisualPreset,
} from '@core/model/persistence';

describe('Versioned project & preset JSON persistence (PRJ-01)', () => {
  it('round-trips ProjectDocument and VisualPreset losslessly', () => {
    const doc = createDefaultProjectDocument('Nocturne Op.9');
    doc.audio.audioOffsetMs = -42;
    doc.visual.bloom.intensity = 1.15;
    doc.visual.background = {
      kind: 'linear-gradient',
      angleDegrees: 135,
      stops: [
        { position: 0, colorHex: '#0B0D12' },
        { position: 1, colorHex: '#18243E' },
      ],
    };

    const json = serializeProjectDocument(doc);
    const restored = parseProjectDocument(json);
    expect(restored.schemaVersion).toBe(SCHEMA_VERSION);
    expect(restored.title).toBe('Nocturne Op.9');
    expect(restored.audio.audioOffsetMs).toBe(-42);
    expect(restored.visual.bloom.intensity).toBe(1.15);
    expect(restored.visual.background.kind).toBe('linear-gradient');

    const preset = createDefaultVisualPreset();
    preset.name = 'Midnight Concert';
    preset.score.backplate.enabled = true;
    const restoredPreset = parseVisualPreset(serializeVisualPreset(preset));
    expect(restoredPreset.name).toBe('Midnight Concert');
    expect(restoredPreset.score.backplate.enabled).toBe(true);
  });

  it('merges partial presets with defaults and rejects invalid or future versions', () => {
    const partial = JSON.stringify({
      schemaVersion: 1,
      name: 'Minimal',
      bloom: { intensity: 0.35 },
    });
    const merged = parseVisualPreset(partial);
    expect(merged.name).toBe('Minimal');
    expect(merged.bloom.intensity).toBe(0.35);
    expect(merged.bloom.threshold).toBe(createDefaultVisualPreset().bloom.threshold);

    expect(() => parseProjectDocument('{not-json')).toThrow(/Invalid project JSON/i);
    expect(() =>
      parseVisualPreset(JSON.stringify({ schemaVersion: 99, name: 'Future' })),
    ).toThrow(/Unsupported visual preset schemaVersion 99/i);
  });

  it('rejects malformed field types, inverted bounds, and inconsistent codec combinations', () => {
    expect(() =>
      parseProjectDocument(JSON.stringify({ schemaVersion: 1, visual: null })),
    ).toThrow(/project\.visual/i);

    expect(() =>
      parseProjectDocument(JSON.stringify({ schemaVersion: 1, tracks: 'not-an-array' })),
    ).toThrow(/project\.tracks/i);

    expect(() =>
      parseVisualPreset(
        JSON.stringify({
          schemaVersion: 1,
          waterfall: { keyboard: { minMidiPitch: 90, maxMidiPitch: 60 } },
        }),
      ),
    ).toThrow(/minMidiPitch/i);

    expect(() =>
      parseProjectDocument(
        JSON.stringify({
          schemaVersion: 1,
          export: { container: 'mp4', videoCodec: 'vp9', audioCodec: 'aac' },
        }),
      ),
    ).toThrow(/videoCodec/i);

    expect(() =>
      parseVisualPreset(
        JSON.stringify({
          schemaVersion: 1,
          particles: { size: [12, 3] },
        }),
      ),
    ).toThrow(/size/i);
  });

  it('derives default export filenames from the imported score filename and preserves Unicode', () => {
    expect(buildDefaultExportFileName('空を見上げて.musicxml', '空を見上げて', 'mp4')).toBe(
      '空を見上げて.mp4',
    );
    expect(buildDefaultExportFileName('梦中的婚礼.mxl', 'Ignored Title', 'mp4')).toBe(
      '梦中的婚礼.mp4',
    );
    expect(buildDefaultExportFileName('bad:name*?.xml', 'Fallback', 'webm')).toBe(
      'bad_name_.webm',
    );
    expect(buildDefaultExportFileName('CON.musicxml', 'Title', 'mp4')).toBe('CON_.mp4');
    expect(buildDefaultExportFileName(undefined, 'Prelude in C', 'mp4')).toBe(
      'Prelude in C.mp4',
    );
    expect(buildDefaultExportFileName(undefined, '///', 'mp4')).toBe('fermata-export.mp4');
  });
});
