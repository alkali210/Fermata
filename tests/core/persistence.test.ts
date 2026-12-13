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
  it('preserves star veil in projects and presets and rejects unknown particle styles', () => {
    const doc = createDefaultProjectDocument();
    const particles = doc.visual.particles;
    particles.style = 'star-veil';
    particles.turbulence = 0.75;
    particles.swirlScale = 1.5;
    const project = () => parseProjectDocument(serializeProjectDocument(doc)).visual;
    const preset = () => parseVisualPreset(serializeVisualPreset(doc.visual));
    expect(project().particles).toEqual(particles);
    expect(preset().particles).toEqual(particles);
    Object.assign(particles, { style: 'star-veil-invalid' });
    expect(project).toThrow(/particles.style/);
    expect(preset).toThrow(/particles.style/);
  });

  it('validates alternate layouts and particle overlays in projects and standalone presets', () => {
    const project = createDefaultProjectDocument();
    const v = project.visual;
    v.alternateLayout = { portrait: true, layout: { ...structuredClone(v.layout), gapPx: 28 } };
    v.particles.overlayStyle = 'mist';
    for (const read of [
      () => parseProjectDocument(serializeProjectDocument(project)).visual,
      () => parseVisualPreset(serializeVisualPreset(v)),
    ]) {
      expect(read().alternateLayout).toEqual(v.alternateLayout);
      expect(read().particles.overlayStyle).toBe('mist');
      v.alternateLayout.layout.keyboard.widthRatio = 2;
      expect(read).toThrow(/widthRatio/);
      v.alternateLayout.layout.keyboard.widthRatio = 1;
      Object.assign(v.particles, { overlayStyle: 'invalid' });
      expect(read).toThrow(/overlayStyle/);
      v.particles.overlayStyle = 'mist';
    }
    delete v.particles.overlayStyle;
    delete v.alternateLayout;
    for (const old of [parseProjectDocument(serializeProjectDocument(project)).visual, parseVisualPreset(serializeVisualPreset(v))]) {
      expect(old.particles.overlayStyle).toBe('off');
      expect(old.alternateLayout).toBeUndefined();
    }
  });

  it.each([
    ['neon', 'floating', 'sunset'],
    ['opal', 'filament', 'custom'],
    ['acrylic', 'steady', 'ocean'],
    ['liquid-glass', 'filament', 'aurora'],
  ] as const)('round-trips %s notes, a %s beam and a %s gradient', (noteStyle, beamStyle, style) => {
    const doc = createDefaultProjectDocument('Nocturne Op.9');
    doc.audio.audioOffsetMs = -42;
    doc.visual.bloom.intensity = 1.15;
    doc.visual.waterfall.noteStyle = noteStyle;
    doc.visual.waterfall.noteGradient = { style, topColorHex: '#FA4488', bottomColorHex: '#1536ab' };
    Object.assign(doc.visual.waterfall.hitLine, {
      beamStyle,
      beamSpeed: 1.6,
      beamLiftPx: 32,
      contactStyle: 'shockwave',
      contactIntensity: 0.4,
      bandStyle: 'streamline',
      bandIntensity: 2.3,
      bandHeightPx: 200,
    });
    doc.visual.particles.style = 'cinder';
    doc.visual.particles.streamStrength = 0;
    doc.visual.waterfall.keyboard.whiteKeyColorHex = '#DCE6F8';
    doc.visual.waterfall.keyboard.blackKeyColorHex = '#241B35';
    doc.visual.waterfall.keyboard.opacity = 0.65;
    doc.timing = { autoLeadIn: false, leadInSeconds: 1.5, tailSeconds: 2.5 };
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
    expect(restored.visual.waterfall.noteStyle).toBe(noteStyle);
    expect(restored.visual.waterfall.noteGradient).toEqual(doc.visual.waterfall.noteGradient);
    expect(restored.visual.waterfall.hitLine).toEqual(doc.visual.waterfall.hitLine);
    expect(restored.visual.particles).toEqual(doc.visual.particles);
    expect(restored.visual.waterfall.keyboard.whiteKeyColorHex).toBe('#DCE6F8');
    expect(restored.visual.waterfall.keyboard.blackKeyColorHex).toBe('#241B35');
    expect(restored.visual.waterfall.keyboard.opacity).toBe(0.65);
    expect(restored.timing).toEqual({ autoLeadIn: false, leadInSeconds: 1.5, tailSeconds: 2.5 });
    expect(restored.visual.background.kind).toBe('linear-gradient');

    const preset = createDefaultVisualPreset();
    preset.name = 'Midnight Concert';
    preset.score.backplate.enabled = true;
    preset.waterfall = doc.visual.waterfall;
    preset.particles = doc.visual.particles;
    const restoredPreset = parseVisualPreset(serializeVisualPreset(preset));
    expect(restoredPreset.name).toBe('Midnight Concert');
    expect(restoredPreset.score.backplate.enabled).toBe(true);
    expect(restoredPreset.waterfall).toEqual(preset.waterfall);
    expect(restoredPreset.particles).toEqual(preset.particles);
  });

  it.each([true, false])('preserves explicitly setting black-key note shading to %s', (darkenBlackKeyNotes) => {
    const doc = createDefaultProjectDocument();
    Object.assign(doc.visual.waterfall, { noteStyle: 'glossy', darkenBlackKeyNotes });
    expect(parseProjectDocument(serializeProjectDocument(doc)).visual.waterfall.darkenBlackKeyNotes)
      .toBe(darkenBlackKeyNotes);
    expect(parseVisualPreset(serializeVisualPreset(doc.visual)).waterfall.darkenBlackKeyNotes)
      .toBe(darkenBlackKeyNotes);
  });

  it.each([['glossy', true], ['flat', false]])('preserves the black-key shading of legacy %s notes', (noteStyle, expected) => {
    const visual = { schemaVersion: SCHEMA_VERSION, waterfall: { noteStyle } };
    expect(parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual }))
      .visual.waterfall.darkenBlackKeyNotes).toBe(expected);
    expect(parseVisualPreset(JSON.stringify(visual)).waterfall.darkenBlackKeyNotes).toBe(expected);
  });

  it('rejects a non-boolean black-key note shading setting', () => {
    const visual = { schemaVersion: SCHEMA_VERSION, waterfall: { darkenBlackKeyNotes: 'false' } };
    expect(() => parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual })))
      .toThrow('waterfall.darkenBlackKeyNotes');
    expect(() => parseVisualPreset(JSON.stringify(visual))).toThrow('waterfall.darkenBlackKeyNotes');
  });

  it.each([0, 1.35])('migrates strike pulse %s to held-note brightness and saves only the new setting', (intensity) => {
    const visual = { schemaVersion: SCHEMA_VERSION, waterfall: { hitPulseIntensity: intensity } };
    const project = parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual }));
    const preset = parseVisualPreset(JSON.stringify(visual));
    const projectJson = serializeProjectDocument(project);
    const presetJson = serializeVisualPreset(preset);
    for (const waterfall of [JSON.parse(projectJson).visual.waterfall, JSON.parse(presetJson).waterfall]) {
      expect(waterfall.heldNoteHighlightIntensity).toBe(intensity);
      expect(waterfall).not.toHaveProperty('hitPulseIntensity');
    }
    expect(parseProjectDocument(projectJson).visual.waterfall.heldNoteHighlightIntensity).toBe(intensity);
    expect(parseVisualPreset(presetJson).waterfall.heldNoteHighlightIntensity).toBe(intensity);
  });

  it('validates the explicit held-note brightness instead of falling back to the old pulse', () => {
    const visual = { schemaVersion: SCHEMA_VERSION, waterfall: { hitPulseIntensity: 1, heldNoteHighlightIntensity: -1 } };
    expect(() => parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual })))
      .toThrow('waterfall.heldNoteHighlightIntensity');
    expect(() => parseVisualPreset(JSON.stringify(visual))).toThrow('waterfall.heldNoteHighlightIntensity');
  });

  it('recommends a bitrate for legacy exports without one and keeps an explicitly saved bitrate', () => {
    const profile = { width: 3840, height: 2160, fps: { numerator: 60, denominator: 1 }, videoCodec: 'h265' };
    const reopen = (settings: object) =>
      parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, export: settings })).export;
    expect(reopen(profile).videoBitrate).toBeGreaterThan(30_000_000);
    expect(reopen(profile).videoBitrate).toBeLessThan(reopen({ ...profile, videoCodec: 'h264' }).videoBitrate);
    expect(reopen({ ...profile, videoBitrate: 23_000_000 }).videoBitrate).toBe(23_000_000);
  });

  it.each([['mp4', 'aac'], ['webm', 'opus']] as const)('round-trips AV1 in %s with %s audio', (container, audioCodec) => {
    const exportSettings = { container, videoCodec: 'av1', audioCodec, videoBitrate: 17_000_000 };
    const project = parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, export: exportSettings }));
    expect(parseProjectDocument(serializeProjectDocument(project)).export).toMatchObject(exportSettings);
    const mismatchedAudio = audioCodec === 'aac' ? 'opus' : 'aac';
    expect(() => parseProjectDocument(JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      export: { ...exportSettings, audioCodec: mismatchedAudio },
    }))).toThrow(/audioCodec/);
  });

  it('round-trips a borderless liquid glass backplate with no additional blur', () => {
    const doc = createDefaultProjectDocument();
    const backplate = doc.visual.score.backplate;
    Object.assign(backplate, { enabled: true, style: 'liquid-glass', borderEnabled: false, blurPx: 0 });
    expect(parseProjectDocument(serializeProjectDocument(doc)).visual.score.backplate).toEqual(backplate);
    expect(parseVisualPreset(serializeVisualPreset(doc.visual)).score.backplate).toEqual(backplate);
  });

  it('keeps the frosted border and blur of older score backplates', () => {
    const legacy = { enabled: true, colorHex: '#3d4456', opacity: 0.42, cornerRadiusPx: 6, blurPx: 12 };
    const visual = { schemaVersion: 1, score: { backplate: legacy } };
    const expected = { ...legacy, style: 'frosted', borderEnabled: true };
    expect(parseVisualPreset(JSON.stringify(visual)).score.backplate).toEqual(expected);
    expect(parseProjectDocument(JSON.stringify({ schemaVersion: 1, visual })).visual.score.backplate).toEqual(expected);
  });

  it('reopens a standalone preset for quiet performances with a contact current and fireflies', () => {
    const preset = createDefaultVisualPreset();
    preset.waterfall.hitLine.contactStyle = 'current';
    preset.particles.style = 'firefly';
    const reopened = parseVisualPreset(serializeVisualPreset(preset));
    expect(reopened.waterfall.hitLine.contactStyle).toBe('current');
    expect(reopened.particles.style).toBe('firefly');
  });

  it('preserves zero animation speed and halo spread for a frozen hit line', () => {
    const preset = createDefaultVisualPreset();
    Object.assign(preset.waterfall.hitLine, { beamStyle: 'floating', beamSpeed: 0, beamLiftPx: 0 });
    const restored = parseVisualPreset(serializeVisualPreset(preset));
    expect(restored.waterfall.hitLine).toMatchObject({ beamStyle: 'floating', beamSpeed: 0, beamLiftPx: 0 });
  });

  it('opens legacy capsule notes as flat notes without resetting the waterfall settings', () => {
    const visual = { schemaVersion: SCHEMA_VERSION, waterfall: { noteStyle: 'capsule', noteOpacity: 0.42 } };
    const expected = { noteStyle: 'flat', noteOpacity: 0.42 };
    expect(parseVisualPreset(JSON.stringify(visual)).waterfall).toMatchObject(expected);
    expect(parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual })).visual.waterfall)
      .toMatchObject(expected);
  });

  it.each([
    [true, 'track'],
    [false, 'solid'],
    [undefined, 'track'],
  ])('migrates legacy noteGradientEnabled=%s to %s in projects and presets', (noteGradientEnabled, style) => {
    const visual = { schemaVersion: SCHEMA_VERSION, waterfall: { noteGradientEnabled } };
    expect(parseVisualPreset(JSON.stringify(visual)).waterfall.noteGradient.style).toBe(style);
    expect(parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual }))
      .visual.waterfall.noteGradient.style).toBe(style);
  });

  it('prefers a saved gradient style to the legacy switch', () => {
    const visual = {
      schemaVersion: SCHEMA_VERSION, waterfall: { noteGradientEnabled: false, noteGradient: { style: 'aurora' } },
    };
    expect(parseVisualPreset(JSON.stringify(visual)).waterfall.noteGradient.style).toBe('aurora');
  });

  it.each([
    ['style', 'rainbow'],
    ['topColorHex', '#xyz123'],
    ['bottomColorHex', '#01234567'],
  ])('rejects an invalid note gradient %s', (key, value) => {
    expect(() => parseVisualPreset(JSON.stringify({
      schemaVersion: SCHEMA_VERSION, waterfall: { noteGradient: { [key]: value } },
    }))).toThrow(`waterfall.noteGradient.${key}`);
  });

  it('round-trips independent per-track note gradients and rejects invalid track gradients', () => {
    const doc = createDefaultProjectDocument('Duet');
    doc.tracks = [
      {
        id: 'P1-S1',
        name: 'Piano — Right Hand',
        staff: 1,
        visible: true,
        muted: false,
        colorHex: '#5BC0EB',
        noteGradient: { style: 'sunset', topColorHex: '#FFD47A', bottomColorHex: '#E94F71' },
      },
      {
        id: 'P1-S2',
        name: 'Piano — Left Hand',
        staff: 2,
        visible: true,
        muted: false,
        colorHex: '#B57BFF',
        noteGradient: { style: 'custom', topColorHex: '#E8B8FF', bottomColorHex: '#6329B5' },
      },
      {
        id: 'P2-S1',
        name: 'Cello',
        staff: 1,
        visible: true,
        muted: false,
        colorHex: '#50C878',
      },
    ];

    const restored = parseProjectDocument(serializeProjectDocument(doc));
    expect(restored.tracks[0]?.noteGradient).toEqual(doc.tracks[0]?.noteGradient);
    expect(restored.tracks[1]?.noteGradient).toEqual(doc.tracks[1]?.noteGradient);
    expect(restored.tracks[2]?.noteGradient).toBeUndefined();

    expect(() =>
      parseProjectDocument(
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          tracks: [
            {
              id: 'P1-S1',
              name: 'RH',
              staff: 1,
              visible: true,
              muted: false,
              colorHex: '#5BC0EB',
              noteGradient: { style: 'invalid-style' },
            },
          ],
        }),
      ),
    ).toThrow('project.tracks[0].noteGradient.style');
  });

  it.each(['braided', 'prismatic'])('opens a saved %s beam as a floating wave', (beamStyle) => {
    const visual = {
      schemaVersion: SCHEMA_VERSION,
      waterfall: { hitLine: { beamStyle, beamSpeed: 1.6, beamLiftPx: 30 } },
    };
    const preset = parseVisualPreset(JSON.stringify(visual));
    const project = parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual }));
    const expected = { beamStyle: 'floating', beamSpeed: 1.6, beamLiftPx: 30 };
    expect(preset.waterfall.hitLine).toMatchObject(expected);
    expect(project.visual.waterfall.hitLine).toMatchObject(expected);
  });

  it('round-trips placement and guides, migrates old zones and rejects malformed fields', () => {
    const doc = createDefaultProjectDocument();
    const { layout } = doc.visual;
    Object.assign(layout.score, { widthRatio: 0.5, offsetXRatio: 0.02 });
    Object.assign(layout.media, { widthRatio: 0.45, heightRatio: 0.8, offsetXRatio: 0.55, offsetYRatio: -0.1, fadeEdge: 'left', fadeRatio: 0.3 });
    Object.assign(layout.waterfall, { measureLines: true, keyGroupLines: true });
    for (const read of [
      (visual: unknown) => parseVisualPreset(JSON.stringify(visual)).layout,
      (visual: unknown) => parseProjectDocument(JSON.stringify({ ...doc, visual })).visual.layout,
    ]) {
      expect(read(doc.visual)).toEqual(layout);
      const legacy = { schemaVersion: 1, layout: { score: { visible: true }, waterfall: {} } };
      expect(read(legacy)).toEqual(createDefaultVisualPreset().layout);
      for (const invalid of [
        { media: { fadeEdge: 'center' } }, { media: { fadeRatio: 0 } }, { media: { fadeRatio: 0.6 } },
        { media: { widthRatio: 0 } }, { media: { heightRatio: 2 } },
        { media: { offsetXRatio: -2 } }, { media: { offsetYRatio: null } },
        { score: { widthRatio: '50' } }, { score: { offsetXRatio: 2 } },
        { waterfall: { measureLines: 1 } }, { waterfall: { keyGroupLines: 'yes' } },
      ]) {
        expect(() => read({ ...legacy, layout: invalid })).toThrow(/layout/);
      }
    }
  });

  it('keeps the zone gap in projects and presets and defaults legacy layouts to overlap', () => {
    const doc = createDefaultProjectDocument();
    doc.visual.layout.gapPx = 16;
    expect(parseProjectDocument(serializeProjectDocument(doc)).visual.layout.gapPx).toBe(16);
    expect(parseVisualPreset(serializeVisualPreset(doc.visual)).layout.gapPx).toBe(16);
    const legacy = { schemaVersion: 1, layout: {} };
    expect(parseVisualPreset(JSON.stringify(legacy)).layout.gapPx).toBe(0);
    expect(parseProjectDocument(JSON.stringify({ schemaVersion: 1, visual: legacy })).visual.layout.gapPx).toBe(0);
    const invalid = { schemaVersion: 1, layout: { gapPx: -1 } };
    expect(() => parseVisualPreset(JSON.stringify(invalid))).toThrow('layout.gapPx');
    expect(() => parseProjectDocument(JSON.stringify({ schemaVersion: 1, visual: invalid }))).toThrow('layout.gapPx');
  });

  it('round-trips keyboard placement and keeps older presets at full width', () => {
    const doc = createDefaultProjectDocument();
    Object.assign(doc.visual.layout.keyboard, { widthRatio: 0.72, offsetXPx: -20, offsetYPx: 182 });
    doc.visual.layout.paddingPx = 24;
    const placement = doc.visual.layout.keyboard;
    expect(parseProjectDocument(serializeProjectDocument(doc)).visual.layout.keyboard).toEqual(placement);
    expect(parseVisualPreset(serializeVisualPreset(doc.visual)).layout.keyboard).toEqual(placement);
    const old = parseVisualPreset(JSON.stringify({
      schemaVersion: 1, layout: { keyboard: { offsetYRatio: -0.15 } },
      background: { kind: 'image', fit: 'contain', sourcePath: 'cover.png' },
    }));
    expect(old.layout.keyboard).toMatchObject({ widthRatio: 1, offsetXPx: 0, offsetYRatio: -0.15 });
    expect(old.background).toMatchObject({ colorHex: '#000000', opacity: 0.7 });
  });

  it('round-trips scene references without trusting embedded scripts or paths', () => {
    const doc = createDefaultProjectDocument();
    const background = {
      kind: 'scene', sceneId: 'a'.repeat(64), sourcePath: 'orbit.mjs',
      fit: 'cover', opacity: 0.7, blurPx: 4, colorHex: '#000000',
    } as const;
    doc.visual.background = background;
    expect(parseVisualPreset(serializeVisualPreset(doc.visual)).background).toEqual(background);
    expect(parseProjectDocument(serializeProjectDocument(doc)).visual.background).toEqual(background);
    const visual = { ...doc.visual, background: { ...background, script: 'ignored' } };
    expect(parseVisualPreset(JSON.stringify(visual)).background).toEqual(background);
    for (const invalid of [{ sceneId: 'other' }, { sourcePath: '../file' }, { opacity: 2 }, { blurPx: -1 }]) {
      const bad = { ...visual, background: { ...background, ...invalid } };
      expect(() => parseVisualPreset(JSON.stringify(bad))).toThrow('background.');
      expect(() => parseProjectDocument(JSON.stringify({ ...doc, visual: bad }))).toThrow('background.');
    }
  });

  it('round-trips video backgrounds as linked assets in projects and presets', () => {
    const doc = createDefaultProjectDocument('Video backdrop');
    const background = {
      kind: 'video' as const,
      sourcePath: '素材/背景.webm',
      fit: 'contain' as const,
      colorHex: '#324658',
      opacity: 0.22,
      blurPx: 4,
    };
    doc.visual.background = background;
    expect(parseProjectDocument(serializeProjectDocument(doc)).visual.background).toEqual(background);
    expect(parseVisualPreset(serializeVisualPreset(doc.visual)).background).toEqual(background);
  });

  it.each([
    ['image', { dimOpacity: 0.35 }, 0.65],
    ['video', { dimOpacity: 0 }, 1],
    ['image', { dimOpacity: 1 }, 0],
    ['video', { opacity: 0, dimOpacity: 0 }, 0],
  ] as const)('loads %s background opacity from saved fields %j', (kind, fields, opacity) => {
    const visual = {
      schemaVersion: SCHEMA_VERSION,
      background: { kind, sourcePath: 'background', fit: 'contain', colorHex: '#324658', ...fields },
    };
    const expected = { kind, sourcePath: 'background', fit: 'contain', colorHex: '#324658', opacity, blurPx: 0 };
    expect(parseVisualPreset(JSON.stringify(visual)).background).toEqual(expected);
    expect(parseProjectDocument(JSON.stringify({ schemaVersion: SCHEMA_VERSION, visual })).visual.background)
      .toEqual(expected);
  });

  it('requires converted notation for MuseScore projects and retains their imported playback assets', () => {
    const doc = createDefaultProjectDocument('MuseScore piece');
    doc.score = {
      format: 'mscz',
      fileName: 'piece.mscz',
      rawXml: '<score-partwise/>',
      midiBase64: 'TVRoZA==',
    };
    doc.audio.source = 'external';
    doc.audio.embeddedAudio = { fileName: 'recording.ogg', bytesBase64: 'T2dnUw==' };
    doc.audio.embeddedSoundFont = { fileName: 'piano.sf3', bytesBase64: 'UklGRg==' };
    const restored = parseProjectDocument(serializeProjectDocument(doc));
    expect(restored.score).toEqual(doc.score);
    expect(restored.audio).toEqual(doc.audio);
    expect(() => parseProjectDocument(JSON.stringify({
      ...doc,
      score: { format: 'mscz', fileName: 'piece.mscz', sourcePath: 'piece.mscz' },
    }))).toThrow(/score\.rawXml/);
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
    expect(merged.waterfall.noteStyle).toBe('flat');
    expect(merged.waterfall.keyboard.opacity).toBe(1);

    const legacyPreset = parseVisualPreset(JSON.stringify({
      schemaVersion: 1,
      waterfall: { noteStyle: 'glossy', hitLine: { enabled: false, glowIntensity: 1.5 } },
      particles: { enabled: false, particlesPerTrigger: 8 },
    }));
    expect(legacyPreset.waterfall.noteStyle).toBe('glossy');
    expect(legacyPreset.waterfall.hitLine).toMatchObject({
      enabled: false, glowIntensity: 1.5, contactStyle: 'soft', bandStyle: 'glow',
      beamStyle: 'steady',
      contactIntensity: 1, bandIntensity: 1, bandHeightPx: 115,
    });
    expect(legacyPreset.particles).toMatchObject({
      enabled: false, particlesPerTrigger: 8, style: 'mixed', streamStrength: 1,
    });

    const legacyProject = parseProjectDocument(JSON.stringify({ schemaVersion: 1, title: 'Legacy' }));
    expect(legacyProject.timing).toEqual({ autoLeadIn: true, leadInSeconds: 2.0, tailSeconds: 2.0 });
    expect(legacyProject.visual.waterfall.noteStyle).toBe('flat');
    expect(legacyProject.visual.score.layer).toBe('above-notes');
    expect(legacyProject.splitVoices).toBe(false);

    const belowPreset = createDefaultVisualPreset();
    belowPreset.score.layer = 'below-notes';
    belowPreset.waterfall.noteStyle = 'glass-capsule';
    belowPreset.particles.style = 'stardust';
    belowPreset.particles.turbulence = 1.65;
    belowPreset.particles.swirlScale = 0.85;
    const restoredBelow = parseVisualPreset(serializeVisualPreset(belowPreset));
    expect(restoredBelow.score.layer).toBe('below-notes');
    expect(restoredBelow.waterfall.noteStyle).toBe('glass-capsule');
    expect(restoredBelow.particles).toMatchObject({
      style: 'stardust',
      turbulence: 1.65,
      swirlScale: 0.85,
    });
    const crystalPreset = createDefaultVisualPreset();
    crystalPreset.waterfall.noteStyle = 'crystal';
    expect(parseVisualPreset(serializeVisualPreset(crystalPreset)).waterfall.noteStyle).toBe('crystal');
    expect(() =>
      parseVisualPreset(JSON.stringify({ schemaVersion: 1, score: { layer: 'behind' } })),
    ).toThrow(/score\.layer/i);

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
      parseVisualPreset(
        JSON.stringify({
          schemaVersion: 1,
          waterfall: { keyboard: { opacity: 1.5 } },
        }),
      ),
    ).toThrow(/opacity/i);

    expect(() =>
      parseVisualPreset(
        JSON.stringify({
          schemaVersion: 1,
          waterfall: { keyboard: { opacity: -0.1 } },
        }),
      ),
    ).toThrow(/opacity/i);

    expect(() =>
      parseVisualPreset(
        JSON.stringify({
          schemaVersion: 1,
          waterfall: { noteStyle: 'beveled' },
        }),
      ),
    ).toThrow(/noteStyle/i);

    expect(() =>
      parseProjectDocument(
        JSON.stringify({
          schemaVersion: 1,
          timing: { tailSeconds: -0.5 },
        }),
      ),
    ).toThrow(/tailSeconds/i);

    expect(() =>
      parseProjectDocument(
        JSON.stringify({
          schemaVersion: 1,
          timing: { leadInSeconds: 31 },
        }),
      ),
    ).toThrow(/leadInSeconds/i);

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

  it.each([
    [{ waterfall: { hitLine: { beamStyle: 'invalid' } } }, 'beamStyle'],
    [{ waterfall: { hitLine: { beamSpeed: -0.05 } } }, 'beamSpeed'],
    [{ waterfall: { hitLine: { beamLiftPx: 49 } } }, 'beamLiftPx'],
    [{ waterfall: { hitLine: { contactStyle: 'invalid' } } }, 'contactStyle'],
    [{ waterfall: { hitLine: { bandStyle: 'invalid' } } }, 'bandStyle'],
    [{ waterfall: { hitLine: { contactIntensity: -1 } } }, 'contactIntensity'],
    [{ waterfall: { hitLine: { bandIntensity: 3.1 } } }, 'bandIntensity'],
    [{ waterfall: { hitLine: { bandHeightPx: 361 } } }, 'bandHeightPx'],
    [{ particles: { style: 'invalid' } }, 'particles.style'],
    [{ particles: { streamStrength: 2.1 } }, 'streamStrength'],
    [{ particles: { turbulence: 3.5 } }, 'turbulence'],
    [{ particles: { swirlScale: 0.1 } }, 'swirlScale'],
    [{ waterfall: { stageColor: { mode: 'invalid' } } }, 'stageColor.mode'],
    [{ waterfall: { stageColor: { preset: 'invalid' } } }, 'stageColor.preset'],
    [{ waterfall: { stageColor: { angleDegrees: 400 } } }, 'stageColor.angleDegrees'],
    [{ waterfall: { stageColor: { stops: ['#112233'] } } }, 'stageColor.stops'],
    [{ waterfall: { stageColor: { stops: ['#112233', 'not-hex'] } } }, 'stageColor.stops[1]'],
  ])('rejects invalid effects settings (%j)', (visual, field) => {
    expect(() => parseVisualPreset(JSON.stringify({ schemaVersion: 1, ...visual }))).toThrow(field);
  });

  it('round-trips stageColor settings and hydrates older presets cleanly', () => {
    const legacy = parseVisualPreset(JSON.stringify({ schemaVersion: 1, name: 'Legacy' }));
    expect(legacy.waterfall.stageColor.mode).toBe('tracks');
    expect(legacy.waterfall.stageColor.stops).toHaveLength(3);

    const custom = parseVisualPreset(JSON.stringify({
      schemaVersion: 1,
      name: 'Spatial',
      waterfall: {
        stageColor: {
          mode: 'stage-gradient',
          preset: 'custom',
          angleDegrees: 266,
          stops: ['#2786D1', '#FFAB1A', '#9B4DFF', '#FF5D73'],
        },
      },
    }));
    expect(custom.waterfall.stageColor).toEqual({
      mode: 'stage-gradient',
      preset: 'custom',
      angleDegrees: 266,
      stops: ['#2786D1', '#FFAB1A', '#9B4DFF', '#FF5D73'],
    });
  });

  it('round-trips score.systemsPerPage, hydrates legacy presets/projects to 1, and rejects invalid counts', () => {
    const legacyPreset = parseVisualPreset(JSON.stringify({ schemaVersion: 1, name: 'Legacy' }));
    expect(legacyPreset.score.systemsPerPage).toBe(1);

    const preset = createDefaultVisualPreset();
    preset.score.systemsPerPage = 4;
    const roundTrippedPreset = parseVisualPreset(serializeVisualPreset(preset));
    expect(roundTrippedPreset.score.systemsPerPage).toBe(4);

    const doc = createDefaultProjectDocument('Multi-Line');
    doc.visual.score.systemsPerPage = 6;
    const roundTrippedDoc = parseProjectDocument(serializeProjectDocument(doc));
    expect(roundTrippedDoc.visual.score.systemsPerPage).toBe(6);

    for (const bad of [0, 9, 2.5, '3']) {
      expect(() =>
        parseVisualPreset(JSON.stringify({ schemaVersion: 1, score: { systemsPerPage: bad } })),
      ).toThrow(/systemsPerPage/);
    }
  });

  it('round-trips blackKeyDarkenAmount and velocityResponseAmount, hydrates legacy files, and rejects invalid ranges', () => {
    const legacy = parseVisualPreset(JSON.stringify({ schemaVersion: 1, name: 'Legacy' }));
    expect(legacy.waterfall.blackKeyDarkenAmount).toBe(0.22);
    expect(legacy.waterfall.velocityResponseAmount).toBe(1);

    const doc = createDefaultProjectDocument('Shading Amounts');
    doc.visual.waterfall.darkenBlackKeyNotes = true;
    doc.visual.waterfall.blackKeyDarkenAmount = 0.45;
    doc.visual.waterfall.velocityResponseAmount = 1.6;

    const restoredDoc = parseProjectDocument(serializeProjectDocument(doc));
    expect(restoredDoc.visual.waterfall.blackKeyDarkenAmount).toBe(0.45);
    expect(restoredDoc.visual.waterfall.velocityResponseAmount).toBe(1.6);

    const restoredPreset = parseVisualPreset(serializeVisualPreset(doc.visual));
    expect(restoredPreset.waterfall.blackKeyDarkenAmount).toBe(0.45);
    expect(restoredPreset.waterfall.velocityResponseAmount).toBe(1.6);

    for (const bad of [-0.05, 0.9, '0.2']) {
      expect(() =>
        parseVisualPreset(JSON.stringify({ schemaVersion: 1, waterfall: { blackKeyDarkenAmount: bad } })),
      ).toThrow(/blackKeyDarkenAmount/);
    }
    for (const bad of [-0.1, 2.1, '1']) {
      expect(() =>
        parseVisualPreset(JSON.stringify({ schemaVersion: 1, waterfall: { velocityResponseAmount: bad } })),
      ).toThrow(/velocityResponseAmount/);
    }
  });

  it('round-trips optional MuseScore native engraving data, hydrates legacy mscz projects, and rejects invalid payloads', () => {
    const doc = createDefaultProjectDocument('MuseScore Native');
    doc.score = {
      format: 'mscz',
      fileName: 'sonata.mscz',
      rawXml: '<score-partwise/>',
      midiBase64: 'TVRoZA==',
      engraving: {
        svgs: ['<svg viewBox="0 0 100 100"/>'],
        sposXml: '<score><elements/><events/></score>',
        mposXml: '<score><elements/><events/></score>',
      },
    };
    const roundTripped = parseProjectDocument(serializeProjectDocument(doc));
    expect(roundTripped.score?.format).toBe('mscz');
    if (roundTripped.score?.format === 'mscz') {
      expect(roundTripped.score.engraving).toEqual(doc.score.engraving);
    }

    const legacy = parseProjectDocument(JSON.stringify({
      schemaVersion: 1,
      title: 'Legacy MSCZ',
      score: { format: 'mscz', fileName: 'old.mscz', rawXml: '<score-partwise/>' },
    }));
    expect(legacy.score?.format).toBe('mscz');
    if (legacy.score?.format === 'mscz') {
      expect(legacy.score.engraving).toBeUndefined();
    }

    expect(() =>
      parseProjectDocument(JSON.stringify({
        schemaVersion: 1,
        score: {
          format: 'mscz',
          fileName: 'bad.mscz',
          rawXml: '<score-partwise/>',
          engraving: { svgs: [], sposXml: '<score/>', mposXml: '<score/>' },
        },
      })),
    ).toThrow(/engraving\.svgs/);

    expect(() =>
      parseProjectDocument(JSON.stringify({
        schemaVersion: 1,
        score: {
          format: 'mscz',
          fileName: 'bad.mscz',
          rawXml: '<score-partwise/>',
          engraving: { svgs: ['<svg/>'], sposXml: 123, mposXml: '<score/>' },
        },
      })),
    ).toThrow(/engraving\.sposXml/);
  });

  it('derives default export filenames from the imported score filename and preserves Unicode', () => {
    expect(buildDefaultExportFileName('空を見上げて.musicxml', '空を見上げて', 'mp4')).toBe(
      '空を見上げて.mp4',
    );
    expect(buildDefaultExportFileName('梦中的婚礼.mxl', 'Ignored Title', 'mp4')).toBe(
      '梦中的婚礼.mp4',
    );
    expect(buildDefaultExportFileName('夜曲.MSCZ', 'Ignored Title', 'mp4')).toBe('夜曲.mp4');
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
