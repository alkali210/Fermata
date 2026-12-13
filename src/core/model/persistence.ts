import {
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  CONTACT_STYLES,
  DEFAULT_MEDIA_BACKGROUND_COLOR,
  EXPORT_FORMATS,
  HIT_LINE_BEAM_STYLES,
  LIGHT_BAND_STYLES,
  MAX_SCORE_SYSTEMS_PER_PAGE,
  MEDIA_FADE_EDGES,
  MIN_SCORE_SYSTEMS_PER_PAGE,
  recommendVideoBitrate,
  SCHEMA_VERSION,
  SCORE_BACKPLATE_STYLES,
  SCORE_LAYER_POSITIONS,
  STAGE_COLOR_MODES,
  STAGE_GRADIENT_PRESETS,
  WATERFALL_NOTE_GRADIENT_STYLES,
  WATERFALL_NOTE_STYLES,
  type AudioConfig,
  type BackgroundConfig,
  type ExportConfig,
  type LayoutZoneConfig,
  type NoteGradientConfig,
  type ProjectDocument,
  type StageColorConfig,
  type VisualPreset,
} from './project';
import { asCompositionMicros } from '../time/clock';
import type { RationalFps } from '../time/rational';
import type { TrackInfo } from './timeline';
import { OVERLAY_STYLES, PARTICLE_STYLES } from './visualState';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`Invalid field "${path}": expected object`);
  }
  return value;
}

function readOptionalField<T>(
  obj: Record<string, unknown>,
  key: string,
  fallback: T,
  validator: (val: unknown, path: string) => T,
  pathPrefix: string,
): T {
  if (!(key in obj) || obj[key] === undefined) {
    return fallback;
  }
  return validator(obj[key], `${pathPrefix}.${key}`);
}

function expectBoolean(val: unknown, path: string): boolean {
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid field "${path}": expected boolean`);
  }
  return val;
}

function expectString(val: unknown, path: string): string {
  if (typeof val !== 'string') {
    throw new Error(`Invalid field "${path}": expected string`);
  }
  return val;
}

function expectRgbHex(val: unknown, path: string): string {
  if (typeof val !== 'string' || val.length !== 7 || !/^#[0-9a-f]{6}$/i.test(val)) {
    throw new Error(`Invalid field "${path}": expected a #RRGGBB color`);
  }
  return val;
}

function expectChoice<T extends string>(value: unknown, path: string, choices: readonly T[]): T {
  for (const choice of choices) {
    if (value === choice) return choice;
  }
  throw new Error(`Invalid field "${path}": expected ${choices.join(' | ')}`);
}

function expectOptionalString(val: unknown, path: string): string | undefined {
  if (val === undefined) return undefined;
  return expectString(val, path);
}

function expectNumber(
  val: unknown,
  path: string,
  opts?: { min?: number; max?: number; integer?: boolean; exclusiveMin?: number },
): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Invalid field "${path}": expected finite number`);
  }
  if (opts?.integer && !Number.isInteger(val)) {
    throw new Error(`Invalid field "${path}": expected integer`);
  }
  if (opts?.min !== undefined && val < opts.min) {
    throw new Error(`Invalid field "${path}": expected >= ${opts.min}`);
  }
  if (opts?.exclusiveMin !== undefined && val <= opts.exclusiveMin) {
    throw new Error(`Invalid field "${path}": expected > ${opts.exclusiveMin}`);
  }
  if (opts?.max !== undefined && val > opts.max) {
    throw new Error(`Invalid field "${path}": expected <= ${opts.max}`);
  }
  return val;
}

function expectRangeTuple(
  val: unknown,
  path: string,
  minAllowed: number,
  allowEqual = true,
): [number, number] {
  if (!Array.isArray(val) || val.length !== 2) {
    throw new Error(`Invalid field "${path}": expected 2-element number tuple`);
  }
  const lo = expectNumber(val[0], `${path}[0]`, { min: minAllowed });
  const hi = expectNumber(val[1], `${path}[1]`, { min: minAllowed });
  if (allowEqual ? lo > hi : lo >= hi) {
    throw new Error(`Invalid field "${path}": min (${lo}) exceeds max (${hi})`);
  }
  return [lo, hi];
}

function validateSchemaVersion(raw: Record<string, unknown>, label: string): void {
  const ver = raw['schemaVersion'];
  if (typeof ver !== 'number' || !Number.isInteger(ver) || ver < 1) {
    throw new Error(`Invalid ${label}: missing or invalid schemaVersion`);
  }
  if (ver > SCHEMA_VERSION) {
    throw new Error(
      `Unsupported ${label} schemaVersion ${ver} (current supported version is ${SCHEMA_VERSION})`,
    );
  }
}

function validateLayoutZone(
  raw: unknown,
  fallback: LayoutZoneConfig,
  path: string,
): LayoutZoneConfig {
  const obj = assertObject(raw, path);
  return {
    visible: readOptionalField(obj, 'visible', fallback.visible, expectBoolean, path),
    heightRatio: readOptionalField(
      obj,
      'heightRatio',
      fallback.heightRatio,
      (v, p) => expectNumber(v, p, { min: 0, max: 1 }),
      path,
    ),
    offsetYRatio: readOptionalField(
      obj,
      'offsetYRatio',
      fallback.offsetYRatio,
      (v, p) => expectNumber(v, p, { min: -1, max: 1 }),
      path,
    ),
  };
}

function validateBackground(raw: unknown, path: string): BackgroundConfig {
  const obj = assertObject(raw, path);
  const kind = expectString(obj['kind'], `${path}.kind`);

  if (kind === 'solid') {
    return {
      kind: 'solid',
      colorHex: expectString(obj['colorHex'], `${path}.colorHex`),
    };
  }
  if (kind === 'linear-gradient' || kind === 'radial-gradient') {
    if (!Array.isArray(obj['stops']) || obj['stops'].length === 0) {
      throw new Error(`Invalid field "${path}.stops": expected non-empty array`);
    }
    const stops = obj['stops'].map((s, idx) => {
      const stopObj = assertObject(s, `${path}.stops[${idx}]`);
      return {
        position: expectNumber(stopObj['position'], `${path}.stops[${idx}].position`, {
          min: 0,
          max: 1,
        }),
        colorHex: expectString(stopObj['colorHex'], `${path}.stops[${idx}].colorHex`),
      };
    });
    if (kind === 'linear-gradient') {
      return {
        kind: 'linear-gradient',
        angleDegrees: expectNumber(obj['angleDegrees'] ?? 0, `${path}.angleDegrees`),
        stops,
      };
    }
    return {
      kind: 'radial-gradient',
      stops,
    };
  }
  if (kind === 'scene') {
    const sceneId = expectString(obj['sceneId'], `${path}.sceneId`);
    if (sceneId !== 'aurora-v1' && !/^[a-f0-9]{64}$/.test(sceneId)) {
      throw new Error(`Invalid field "${path}.sceneId": unknown scene identifier`);
    }
    const name = expectString(obj['sourcePath'], `${path}.sourcePath`);
    if (name.length > 255 || /[/\\\x00-\x1f]/.test(name) || (!name && sceneId !== 'aurora-v1')) {
      throw new Error(`Invalid field "${path}.sourcePath": expected scene filename`);
    }
    return {
      kind, sceneId, sourcePath: name, fit: expectChoice(obj['fit'], `${path}.fit`, ['cover'] as const),
      colorHex: expectRgbHex(obj['colorHex'], `${path}.colorHex`),
      opacity: expectNumber(obj['opacity'], `${path}.opacity`, { min: 0, max: 1 }),
      blurPx: expectNumber(obj['blurPx'], `${path}.blurPx`, { min: 0, max: 64 }),
    };
  }
  if (kind === 'image' || kind === 'video') {
    const fit = obj['fit'];
    if (fit !== 'cover' && fit !== 'contain') {
      throw new Error(`Invalid field "${path}.fit": expected "cover" or "contain"`);
    }
    const background = {
      kind,
      sourcePath: expectString(obj['sourcePath'], `${path}.sourcePath`),
      fit,
      colorHex: readOptionalField(obj, 'colorHex', DEFAULT_MEDIA_BACKGROUND_COLOR, expectRgbHex, path),
      // Older files stored how much black to mix in, rather than how much media to keep.
      opacity: obj['opacity'] === undefined
        ? 1 - expectNumber(obj['dimOpacity'] ?? 0.3, `${path}.dimOpacity`, { min: 0, max: 1 })
        : expectNumber(obj['opacity'], `${path}.opacity`, { min: 0, max: 1 }),
      blurPx: expectNumber(obj['blurPx'] ?? 0, `${path}.blurPx`, { min: 0, max: 64 }),
    } satisfies BackgroundConfig;
    if (kind === 'video') return { ...background, kind };

    const bytesBase64 = expectOptionalString(obj['bytesBase64'], `${path}.bytesBase64`);
    return { ...background, kind, ...(bytesBase64 !== undefined ? { bytesBase64 } : {}) };
  }

  throw new Error(`Invalid field "${path}.kind": unsupported background kind "${kind}"`);
}

function validateVisualPresetObject(parsed: Record<string, unknown>, pathPrefix: string): VisualPreset {
  const d = createDefaultVisualPreset();

  function readLayout(value: unknown, lp: string) {
    const lObj = assertObject(value, lp);
    const score = assertObject(lObj['score'] === undefined ? {} : lObj['score'], lp + '.score');
    const media = assertObject(lObj['media'] === undefined ? {} : lObj['media'], lp + '.media');
    const waterfall = assertObject(lObj['waterfall'] === undefined ? {} : lObj['waterfall'], lp + '.waterfall');
    const offset = (v: unknown, p: string) => expectNumber(v, p, { min: -1, max: 1 });
    const size = (v: unknown, p: string) => expectNumber(v, p, { min: 0.05, max: 1 });
    return {
      score: {
        ...validateLayoutZone(score, d.layout.score, lp + '.score'),
        widthRatio: readOptionalField(score, 'widthRatio', d.layout.score.widthRatio, size, lp + '.score'),
        offsetXRatio: readOptionalField(score, 'offsetXRatio', d.layout.score.offsetXRatio, offset, lp + '.score'),
      },
      media: {
        fadeEdge: readOptionalField(media, 'fadeEdge', d.layout.media.fadeEdge,
          (v, p) => expectChoice(v, p, MEDIA_FADE_EDGES), lp + '.media'),
        fadeRatio: readOptionalField(media, 'fadeRatio', d.layout.media.fadeRatio,
          (v, p) => expectNumber(v, p, { min: 0.01, max: 0.5 }), lp + '.media'),
        widthRatio: readOptionalField(media, 'widthRatio', d.layout.media.widthRatio, size, lp + '.media'),
        heightRatio: readOptionalField(media, 'heightRatio', d.layout.media.heightRatio, size, lp + '.media'),
        offsetXRatio: readOptionalField(media, 'offsetXRatio', d.layout.media.offsetXRatio, offset, lp + '.media'),
        offsetYRatio: readOptionalField(media, 'offsetYRatio', d.layout.media.offsetYRatio, offset, lp + '.media'),
      },
      waterfall: {
        ...validateLayoutZone(waterfall, d.layout.waterfall, lp + '.waterfall'),
        measureLines: readOptionalField(waterfall, 'measureLines', d.layout.waterfall.measureLines, expectBoolean, lp + '.waterfall'),
        keyGroupLines: readOptionalField(waterfall, 'keyGroupLines', d.layout.waterfall.keyGroupLines, expectBoolean, lp + '.waterfall'),
      },
      keyboard:
        lObj['keyboard'] === undefined
          ? d.layout.keyboard
          : (() => {
              const kp = `${lp}.keyboard`;
              const kObj = assertObject(lObj['keyboard'], kp);
              return {
                ...validateLayoutZone(kObj, d.layout.keyboard, kp),
                widthRatio: readOptionalField(kObj, 'widthRatio', d.layout.keyboard.widthRatio,
                  (v, p) => expectNumber(v, p, { exclusiveMin: 0, max: 1 }), kp),
                offsetXPx: readOptionalField(kObj, 'offsetXPx', d.layout.keyboard.offsetXPx, expectNumber, kp),
                offsetYPx: readOptionalField(kObj, 'offsetYPx', undefined, expectNumber, kp),
              };
            })(),
      gapPx: readOptionalField(lObj, 'gapPx', d.layout.gapPx, (v, p) => expectNumber(v, p, { min: 0 }), lp),
      paddingPx: readOptionalField(
        lObj,
        'paddingPx',
        d.layout.paddingPx,
        (v, p) => expectNumber(v, p, { min: 0 }),
        lp,
      ),
    };
  }
  const layout = readOptionalField(parsed, 'layout', d.layout, readLayout, pathPrefix);
  const alternateLayout = readOptionalField(parsed, 'alternateLayout', undefined, (value, path) => {
    const other = assertObject(value, path);
    return {
      portrait: expectBoolean(other['portrait'], path + '.portrait'),
      layout: readLayout(other['layout'], path + '.layout'),
    };
  }, pathPrefix);
  const background =
    parsed['background'] === undefined
      ? d.background
      : validateBackground(parsed['background'], `${pathPrefix}.background`);

  const score =
    parsed['score'] === undefined
      ? d.score
      : (() => {
          const sObj = assertObject(parsed['score'], `${pathPrefix}.score`);
          const sp = `${pathPrefix}.score`;
          const backplate =
            sObj['backplate'] === undefined
              ? d.score.backplate
              : (() => {
                  const bObj = assertObject(sObj['backplate'], `${sp}.backplate`);
                  const bp = `${sp}.backplate`;
                  return {
                    enabled: readOptionalField(bObj, 'enabled', d.score.backplate.enabled, expectBoolean, bp),
                    style: readOptionalField(
                      bObj, 'style', d.score.backplate.style,
                      (v, p) => expectChoice(v, p, SCORE_BACKPLATE_STYLES), bp,
                    ),
                    borderEnabled: readOptionalField(
                      bObj, 'borderEnabled', d.score.backplate.borderEnabled, expectBoolean, bp,
                    ),
                    colorHex: readOptionalField(bObj, 'colorHex', d.score.backplate.colorHex, expectString, bp),
                    opacity: readOptionalField(
                      bObj,
                      'opacity',
                      d.score.backplate.opacity,
                      (v, p) => expectNumber(v, p, { min: 0, max: 1 }),
                      bp,
                    ),
                    cornerRadiusPx: readOptionalField(
                      bObj,
                      'cornerRadiusPx',
                      d.score.backplate.cornerRadiusPx,
                      (v, p) => expectNumber(v, p, { min: 0 }),
                      bp,
                    ),
                    blurPx: readOptionalField(
                      bObj,
                      'blurPx',
                      d.score.backplate.blurPx,
                      (v, p) => expectNumber(v, p, { min: 0 }),
                      bp,
                    ),
                  };
                })();
          return {
            colorHex: readOptionalField(sObj, 'colorHex', d.score.colorHex, expectString, sp),
            inverted: readOptionalField(sObj, 'inverted', d.score.inverted, expectBoolean, sp),
            opacity: readOptionalField(
              sObj,
              'opacity',
              d.score.opacity,
              (v, p) => expectNumber(v, p, { min: 0, max: 1 }),
              sp,
            ),
            scale: readOptionalField(
              sObj,
              'scale',
              d.score.scale,
              (v, p) => expectNumber(v, p, { exclusiveMin: 0 }),
              sp,
            ),
            marginPx: readOptionalField(
              sObj,
              'marginPx',
              d.score.marginPx,
              (v, p) => expectNumber(v, p, { min: 0 }),
              sp,
            ),
            layer: readOptionalField(
              sObj,
              'layer',
              d.score.layer,
              (v, p) => expectChoice(v, p, SCORE_LAYER_POSITIONS),
              sp,
            ),
            systemsPerPage: readOptionalField(
              sObj,
              'systemsPerPage',
              d.score.systemsPerPage,
              (v, p) =>
                expectNumber(v, p, {
                  integer: true,
                  min: MIN_SCORE_SYSTEMS_PER_PAGE,
                  max: MAX_SCORE_SYSTEMS_PER_PAGE,
                }),
              sp,
            ),
            preferEncodedSystemBreaks: readOptionalField(
              sObj,
              'preferEncodedSystemBreaks',
              d.score.preferEncodedSystemBreaks,
              expectBoolean,
              sp,
            ),
            highlightEnabled: readOptionalField(
              sObj,
              'highlightEnabled',
              d.score.highlightEnabled,
              expectBoolean,
              sp,
            ),
            highlightColorHex: readOptionalField(
              sObj,
              'highlightColorHex',
              d.score.highlightColorHex,
              expectString,
              sp,
            ),
            cursorEnabled: readOptionalField(sObj, 'cursorEnabled', d.score.cursorEnabled, expectBoolean, sp),
            cursorColorHex: readOptionalField(sObj, 'cursorColorHex', d.score.cursorColorHex, expectString, sp),
            followPlayback: readOptionalField(sObj, 'followPlayback', d.score.followPlayback, expectBoolean, sp),
            smoothScroll: readOptionalField(sObj, 'smoothScroll', d.score.smoothScroll, expectBoolean, sp),
            backplate,
          };
        })();

  const waterfall =
    parsed['waterfall'] === undefined
      ? d.waterfall
      : (() => {
          const wObj = assertObject(parsed['waterfall'], `${pathPrefix}.waterfall`);
          const wp = `${pathPrefix}.waterfall`;
          const keyboard =
            wObj['keyboard'] === undefined
              ? d.waterfall.keyboard
              : (() => {
                  const kObj = assertObject(wObj['keyboard'], `${wp}.keyboard`);
                  const kp = `${wp}.keyboard`;
                  const minMidiPitch = readOptionalField(
                    kObj,
                    'minMidiPitch',
                    d.waterfall.keyboard.minMidiPitch,
                    (v, p) => expectNumber(v, p, { integer: true, min: 0, max: 127 }),
                    kp,
                  );
                  const maxMidiPitch = readOptionalField(
                    kObj,
                    'maxMidiPitch',
                    d.waterfall.keyboard.maxMidiPitch,
                    (v, p) => expectNumber(v, p, { integer: true, min: 0, max: 127 }),
                    kp,
                  );
                  if (minMidiPitch >= maxMidiPitch) {
                    throw new Error(
                      `Invalid field "${kp}": minMidiPitch (${minMidiPitch}) must be < maxMidiPitch (${maxMidiPitch})`,
                    );
                  }
                  return {
                    minMidiPitch,
                    maxMidiPitch,
                    whiteKeyColorHex: readOptionalField(
                      kObj,
                      'whiteKeyColorHex',
                      d.waterfall.keyboard.whiteKeyColorHex,
                      expectString,
                      kp,
                    ),
                    blackKeyColorHex: readOptionalField(
                      kObj,
                      'blackKeyColorHex',
                      d.waterfall.keyboard.blackKeyColorHex,
                      expectString,
                      kp,
                    ),
                    opacity: readOptionalField(
                      kObj,
                      'opacity',
                      d.waterfall.keyboard.opacity,
                      (v, p) => expectNumber(v, p, { min: 0, max: 1 }),
                      kp,
                    ),
                    activeKeyIntensity: readOptionalField(
                      kObj,
                      'activeKeyIntensity',
                      d.waterfall.keyboard.activeKeyIntensity,
                      (v, p) => expectNumber(v, p, { min: 0 }),
                      kp,
                    ),
                    pedalIndicatorEnabled: readOptionalField(
                      kObj,
                      'pedalIndicatorEnabled',
                      d.waterfall.keyboard.pedalIndicatorEnabled,
                      expectBoolean,
                      kp,
                    ),
                  };
                })();

          const hitLine =
            wObj['hitLine'] === undefined
              ? d.waterfall.hitLine
              : (() => {
                  const hObj = assertObject(wObj['hitLine'], `${wp}.hitLine`);
                  const hp = `${wp}.hitLine`;
                  return {
                    enabled: readOptionalField(hObj, 'enabled', d.waterfall.hitLine.enabled, expectBoolean, hp),
                    colorHex: readOptionalField(hObj, 'colorHex', d.waterfall.hitLine.colorHex, expectString, hp),
                    thicknessPx: readOptionalField(
                      hObj,
                      'thicknessPx',
                      d.waterfall.hitLine.thicknessPx,
                      (v, p) => expectNumber(v, p, { exclusiveMin: 0 }),
                      hp,
                    ),
                    glowIntensity: readOptionalField(
                      hObj,
                      'glowIntensity',
                      d.waterfall.hitLine.glowIntensity,
                      (v, p) => expectNumber(v, p, { min: 0 }),
                      hp,
                    ),
                    beamStyle: readOptionalField(
                      hObj, 'beamStyle', d.waterfall.hitLine.beamStyle,
                      (v, p) => v === 'braided' || v === 'prismatic'
                        ? 'floating' : expectChoice(v, p, HIT_LINE_BEAM_STYLES),
                      hp,
                    ),
                    beamSpeed: readOptionalField(
                      hObj, 'beamSpeed', d.waterfall.hitLine.beamSpeed,
                      (v, p) => expectNumber(v, p, { min: 0, max: 3 }), hp,
                    ),
                    beamLiftPx: readOptionalField(
                      hObj, 'beamLiftPx', d.waterfall.hitLine.beamLiftPx,
                      (v, p) => expectNumber(v, p, { min: 0, max: 48 }), hp,
                    ),
                    contactStyle: readOptionalField(
                      hObj, 'contactStyle', d.waterfall.hitLine.contactStyle,
                      (v, p) => expectChoice(v, p, CONTACT_STYLES), hp,
                    ),
                    contactIntensity: readOptionalField(
                      hObj, 'contactIntensity', d.waterfall.hitLine.contactIntensity,
                      (v, p) => expectNumber(v, p, { min: 0, max: 3 }), hp,
                    ),
                    bandStyle: readOptionalField(
                      hObj, 'bandStyle', d.waterfall.hitLine.bandStyle,
                      (v, p) => expectChoice(v, p, LIGHT_BAND_STYLES), hp,
                    ),
                    bandIntensity: readOptionalField(
                      hObj, 'bandIntensity', d.waterfall.hitLine.bandIntensity,
                      (v, p) => expectNumber(v, p, { min: 0, max: 3 }), hp,
                    ),
                    bandHeightPx: readOptionalField(
                      hObj, 'bandHeightPx', d.waterfall.hitLine.bandHeightPx,
                      (v, p) => expectNumber(v, p, { min: 20, max: 360 }), hp,
                    ),
                  };
                })();

          const noteStyle = readOptionalField(
            wObj,
            'noteStyle',
            d.waterfall.noteStyle,
            (v, p) => v === 'capsule' ? 'flat' : expectChoice(v, p, WATERFALL_NOTE_STYLES),
            wp,
          );

          return {
            speedPxPerSecond: readOptionalField(
              wObj,
              'speedPxPerSecond',
              d.waterfall.speedPxPerSecond,
              (v, p) => expectNumber(v, p, { exclusiveMin: 0 }),
              wp,
            ),
            noteGapPx: readOptionalField(
              wObj,
              'noteGapPx',
              d.waterfall.noteGapPx,
              (v, p) => expectNumber(v, p, { min: 0 }),
              wp,
            ),
            noteCornerRadiusPx: readOptionalField(
              wObj,
              'noteCornerRadiusPx',
              d.waterfall.noteCornerRadiusPx,
              (v, p) => expectNumber(v, p, { min: 0 }),
              wp,
            ),
            noteOpacity: readOptionalField(
              wObj,
              'noteOpacity',
              d.waterfall.noteOpacity,
              (v, p) => expectNumber(v, p, { min: 0, max: 1 }),
              wp,
            ),
            noteStyle,
            darkenBlackKeyNotes: readOptionalField(
              wObj, 'darkenBlackKeyNotes',
              // Older Glossy 3D presets always shaded black-key notes.
              noteStyle === 'glossy', expectBoolean, wp,
            ),
            blackKeyDarkenAmount: readOptionalField(
              wObj,
              'blackKeyDarkenAmount',
              d.waterfall.blackKeyDarkenAmount,
              (v, p) => expectNumber(v, p, { min: 0, max: 0.85 }),
              wp,
            ),
            noteGradient: wObj['noteGradient'] === undefined
              ? {
                  ...d.waterfall.noteGradient,
                  // Old projects used a switch for the track-colored highlight.
                  style: readOptionalField(wObj, 'noteGradientEnabled', true, expectBoolean, wp)
                    ? d.waterfall.noteGradient.style
                    : 'solid',
                }
              : validateNoteGradient(wObj['noteGradient'], d.waterfall.noteGradient, `${wp}.noteGradient`),
            stageColor: wObj['stageColor'] === undefined
              ? { ...d.waterfall.stageColor, stops: [...d.waterfall.stageColor.stops] }
              : validateStageColor(wObj['stageColor'], d.waterfall.stageColor, `${wp}.stageColor`),
            emissiveIntensity: readOptionalField(
              wObj,
              'emissiveIntensity',
              d.waterfall.emissiveIntensity,
              (v, p) => expectNumber(v, p, { min: 0 }),
              wp,
            ),
            velocityResponsive: readOptionalField(
              wObj,
              'velocityResponsive',
              d.waterfall.velocityResponsive,
              expectBoolean,
              wp,
            ),
            velocityResponseAmount: readOptionalField(
              wObj,
              'velocityResponseAmount',
              d.waterfall.velocityResponseAmount,
              (v, p) => expectNumber(v, p, { min: 0, max: 2 }),
              wp,
            ),
            heldNoteHighlightIntensity: readOptionalField(
              wObj,
              wObj['heldNoteHighlightIntensity'] === undefined ? 'hitPulseIntensity' : 'heldNoteHighlightIntensity',
              d.waterfall.heldNoteHighlightIntensity,
              (v, p) => expectNumber(v, p, { min: 0 }),
              wp,
            ),
            releaseDecaySeconds: readOptionalField(
              wObj,
              'releaseDecaySeconds',
              d.waterfall.releaseDecaySeconds,
              (v, p) => expectNumber(v, p, { min: 0 }),
              wp,
            ),
            keyboard,
            hitLine,
          };
        })();

  const particles =
    parsed['particles'] === undefined
      ? d.particles
      : (() => {
          const pObj = assertObject(parsed['particles'], `${pathPrefix}.particles`);
          const pp = `${pathPrefix}.particles`;
          const paletteRaw = pObj['palette'];
          let palette = d.particles.palette;
          if (paletteRaw !== undefined) {
            if (!Array.isArray(paletteRaw) || paletteRaw.some((c) => typeof c !== 'string')) {
              throw new Error(`Invalid field "${pp}.palette": expected string[]`);
            }
            palette = [...paletteRaw];
          }
          return {
            enabled: readOptionalField(pObj, 'enabled', d.particles.enabled, expectBoolean, pp),
            seed: readOptionalField(pObj, 'seed', d.particles.seed, (v, p) => expectNumber(v, p, { integer: true }), pp),
            palette,
            style: readOptionalField(
              pObj, 'style', d.particles.style, (v, p) => expectChoice(v, p, PARTICLE_STYLES), pp,
            ),
            overlayStyle: readOptionalField(
              pObj, 'overlayStyle', d.particles.overlayStyle, (v, p) => expectChoice(v, p, OVERLAY_STYLES), pp,
            ),
            streamStrength: readOptionalField(
              pObj, 'streamStrength', d.particles.streamStrength,
              (v, p) => expectNumber(v, p, { min: 0, max: 2 }), pp,
            ),
            maxParticles: readOptionalField(
              pObj,
              'maxParticles',
              d.particles.maxParticles,
              (v, p) => expectNumber(v, p, { integer: true, min: 0 }),
              pp,
            ),
            particlesPerTrigger: readOptionalField(
              pObj,
              'particlesPerTrigger',
              d.particles.particlesPerTrigger,
              (v, p) => expectNumber(v, p, { min: 0 }),
              pp,
            ),
            velocityResponsive: readOptionalField(
              pObj,
              'velocityResponsive',
              d.particles.velocityResponsive,
              expectBoolean,
              pp,
            ),
            lifeSeconds: readOptionalField(
              pObj,
              'lifeSeconds',
              d.particles.lifeSeconds,
              (v, p) => expectRangeTuple(v, p, 0.01),
              pp,
            ),
            size: readOptionalField(
              pObj,
              'size',
              d.particles.size,
              (v, p) => expectRangeTuple(v, p, 0.1),
              pp,
            ),
            speed: readOptionalField(
              pObj,
              'speed',
              d.particles.speed,
              (v, p) => expectRangeTuple(v, p, 0),
              pp,
            ),
            gravity: readOptionalField(pObj, 'gravity', d.particles.gravity, (v, p) => expectNumber(v, p), pp),
            damping: readOptionalField(
              pObj,
              'damping',
              d.particles.damping,
              (v, p) => expectNumber(v, p, { min: 0 }),
              pp,
            ),
            turbulence: readOptionalField(
              pObj,
              'turbulence',
              d.particles.turbulence ?? 1,
              (v, p) => expectNumber(v, p, { min: 0, max: 3 }),
              pp,
            ),
            swirlScale: readOptionalField(
              pObj,
              'swirlScale',
              d.particles.swirlScale ?? 1,
              (v, p) => expectNumber(v, p, { min: 0.2, max: 4 }),
              pp,
            ),
          };
        })();

  const bloom =
    parsed['bloom'] === undefined
      ? d.bloom
      : (() => {
          const bObj = assertObject(parsed['bloom'], `${pathPrefix}.bloom`);
          const bp = `${pathPrefix}.bloom`;
          return {
            enabled: readOptionalField(bObj, 'enabled', d.bloom.enabled, expectBoolean, bp),
            threshold: readOptionalField(
              bObj,
              'threshold',
              d.bloom.threshold,
              (v, p) => expectNumber(v, p, { min: 0 }),
              bp,
            ),
            intensity: readOptionalField(
              bObj,
              'intensity',
              d.bloom.intensity,
              (v, p) => expectNumber(v, p, { min: 0 }),
              bp,
            ),
            radiusPx: readOptionalField(
              bObj,
              'radiusPx',
              d.bloom.radiusPx,
              (v, p) => expectNumber(v, p, { min: 0 }),
              bp,
            ),
          };
        })();

  return {
    schemaVersion: SCHEMA_VERSION,
    name: readOptionalField(parsed, 'name', d.name, expectString, pathPrefix),
    layout,
    ...(alternateLayout && { alternateLayout }),
    background,
    score,
    waterfall,
    particles,
    bloom,
  };
}

function validateNoteGradient(raw: unknown, fallback: NoteGradientConfig, path: string): NoteGradientConfig {
  const gradient = assertObject(raw, path);
  return {
    style: readOptionalField(
      gradient,
      'style',
      fallback.style,
      (v, p) => expectChoice(v, p, WATERFALL_NOTE_GRADIENT_STYLES),
      path,
    ),
    topColorHex: readOptionalField(gradient, 'topColorHex', fallback.topColorHex, expectRgbHex, path),
    bottomColorHex: readOptionalField(gradient, 'bottomColorHex', fallback.bottomColorHex, expectRgbHex, path),
  };
}

function validateStageColor(raw: unknown, fallback: StageColorConfig, path: string): StageColorConfig {
  const obj = assertObject(raw, path);
  const rawStops = obj['stops'];
  let stops: string[];
  if (rawStops === undefined) {
    stops = [...fallback.stops];
  } else {
    if (!Array.isArray(rawStops) || rawStops.length < 2 || rawStops.length > 4) {
      throw new Error(`Invalid field "${path}.stops": expected array of 2 to 4 colors`);
    }
    stops = rawStops.map((item, i) => expectRgbHex(item, `${path}.stops[${i}]`));
  }
  return {
    mode: readOptionalField(obj, 'mode', fallback.mode, (v, p) => expectChoice(v, p, STAGE_COLOR_MODES), path),
    preset: readOptionalField(obj, 'preset', fallback.preset, (v, p) => expectChoice(v, p, STAGE_GRADIENT_PRESETS), path),
    angleDegrees: readOptionalField(
      obj,
      'angleDegrees',
      fallback.angleDegrees,
      (v, p) => expectNumber(v, p, { min: 0, max: 360 }),
      path,
    ),
    stops,
  };
}

function validateTracks(raw: unknown, path: string): TrackInfo[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid field "${path}": expected array`);
  }
  const fallbackGradient = createDefaultVisualPreset().waterfall.noteGradient;
  return raw.map((item, idx) => {
    const tObj = assertObject(item, `${path}[${idx}]`);
    const tp = `${path}[${idx}]`;
    const noteGradient =
      tObj['noteGradient'] === undefined
        ? undefined
        : validateNoteGradient(tObj['noteGradient'], fallbackGradient, `${tp}.noteGradient`);
    const voice = tObj['voice'];
    return {
      id: expectString(tObj['id'], `${tp}.id`),
      name: expectString(tObj['name'], `${tp}.name`),
      staff: expectNumber(tObj['staff'], `${tp}.staff`, { integer: true, min: 1 }),
      ...(voice === undefined ? {} : {
        voice: typeof voice === 'number'
          ? expectNumber(voice, `${tp}.voice`, { integer: true })
          : expectString(voice, `${tp}.voice`),
      }),
      visible: expectBoolean(tObj['visible'], `${tp}.visible`),
      muted: expectBoolean(tObj['muted'], `${tp}.muted`),
      colorHex: expectString(tObj['colorHex'], `${tp}.colorHex`),
      ...(noteGradient ? { noteGradient } : {}),
    };
  });
}

function validateEmbeddedAudioAsset(raw: unknown, path: string): AudioConfig['embeddedAudio'] {
  if (raw === undefined) return undefined;
  const obj = assertObject(raw, path);
  return {
    fileName: expectString(obj['fileName'], `${path}.fileName`),
    bytesBase64: expectString(obj['bytesBase64'], `${path}.bytesBase64`),
  };
}

function validateAudioConfig(raw: unknown, fallback: AudioConfig, path: string): AudioConfig {
  const obj = assertObject(raw, path);
  const source = readOptionalField(
    obj,
    'source',
    fallback.source,
    (v, p) => {
      if (v !== 'synth' && v !== 'external' && v !== 'silent') {
        throw new Error(`Invalid field "${p}": expected synth | external | silent`);
      }
      return v;
    },
    path,
  );
  return {
    source,
    soundFontPath: readOptionalField(obj, 'soundFontPath', fallback.soundFontPath, expectOptionalString, path),
    externalAudioPath: readOptionalField(
      obj,
      'externalAudioPath',
      fallback.externalAudioPath,
      expectOptionalString,
      path,
    ),
    embeddedSoundFont: validateEmbeddedAudioAsset(obj['embeddedSoundFont'], `${path}.embeddedSoundFont`),
    embeddedAudio: validateEmbeddedAudioAsset(obj['embeddedAudio'], `${path}.embeddedAudio`),
    volume: readOptionalField(
      obj,
      'volume',
      fallback.volume,
      (v, p) => expectNumber(v, p, { min: 0, max: 4 }),
      path,
    ),
    muted: readOptionalField(obj, 'muted', fallback.muted, expectBoolean, path),
    audioOffsetMs: readOptionalField(
      obj,
      'audioOffsetMs',
      fallback.audioOffsetMs,
      (v, p) => expectNumber(v, p),
      path,
    ),
  };
}

function validateRationalFps(raw: unknown, fallback: RationalFps, path: string): RationalFps {
  const obj = assertObject(raw, path);
  return {
    numerator: readOptionalField(
      obj,
      'numerator',
      fallback.numerator,
      (v, p) => expectNumber(v, p, { integer: true, exclusiveMin: 0 }),
      path,
    ),
    denominator: readOptionalField(
      obj,
      'denominator',
      fallback.denominator,
      (v, p) => expectNumber(v, p, { integer: true, exclusiveMin: 0 }),
      path,
    ),
  };
}

function validateExportConfig(raw: unknown, fallback: ExportConfig, path: string): ExportConfig {
  const obj = assertObject(raw, path);
  const width = readOptionalField(
    obj,
    'width',
    fallback.width,
    (v, p) => expectNumber(v, p, { integer: true, min: 16 }),
    path,
  );
  const height = readOptionalField(
    obj,
    'height',
    fallback.height,
    (v, p) => expectNumber(v, p, { integer: true, min: 16 }),
    path,
  );
  const fps =
    obj['fps'] === undefined
      ? fallback.fps
      : validateRationalFps(obj['fps'], fallback.fps, `${path}.fps`);
  const audioBitrate = readOptionalField(
    obj,
    'audioBitrate',
    fallback.audioBitrate,
    (v, p) => expectNumber(v, p, { exclusiveMin: 0 }),
    path,
  );

  const container = readOptionalField(
    obj,
    'container',
    fallback.container,
    (v, p) => {
      if (v !== 'mp4' && v !== 'webm') {
        throw new Error(`Invalid field "${p}": expected "mp4" or "webm"`);
      }
      return v;
    },
    path,
  );

  const resolveVideoBitrate = (videoCodec: ExportConfig['videoCodec']) => obj['videoBitrate'] === undefined
    ? recommendVideoBitrate({ width, height, fps, videoCodec })
    : expectNumber(obj['videoBitrate'], `${path}.videoBitrate`, { exclusiveMin: 0 });

  if (container === 'mp4') {
    const videoCodec = obj['videoCodec'] ?? (fallback.container === 'mp4' ? fallback.videoCodec : 'h264');
    const audioCodec = obj['audioCodec'] ?? 'aac';
    if (videoCodec !== 'h264' && videoCodec !== 'h265' && videoCodec !== 'av1') {
      throw new Error(`Invalid field "${path}.videoCodec": MP4 requires "h264", "h265", or "av1"`);
    }
    if (audioCodec !== 'aac') {
      throw new Error(`Invalid field "${path}.audioCodec": MP4 requires "aac"`);
    }
    return {
      width,
      height,
      fps,
      videoBitrate: resolveVideoBitrate(videoCodec),
      audioBitrate,
      ...EXPORT_FORMATS[`mp4:${videoCodec}`],
    };
  }

  const videoCodec = obj['videoCodec'] ?? 'vp9';
  const audioCodec = obj['audioCodec'] ?? 'opus';
  if (videoCodec !== 'vp9' && videoCodec !== 'av1') {
    throw new Error(`Invalid field "${path}.videoCodec": WebM requires "vp9" or "av1"`);
  }
  if (audioCodec !== 'opus') {
    throw new Error(`Invalid field "${path}.audioCodec": WebM requires "opus"`);
  }
  return {
    width,
    height,
    fps,
    videoBitrate: resolveVideoBitrate(videoCodec),
    audioBitrate,
    ...EXPORT_FORMATS[`webm:${videoCodec}`],
  };
}

function validateMuseScoreEngraving(
  raw: unknown,
  path: string,
): { svgs: string[]; sposXml: string; mposXml: string } | undefined {
  if (raw === undefined) return undefined;
  const obj = assertObject(raw, path);
  const rawSvgs = obj['svgs'];
  if (!Array.isArray(rawSvgs) || rawSvgs.length === 0) {
    throw new Error(`Invalid field "${path}.svgs": expected non-empty string array`);
  }
  const svgs = rawSvgs.map((item, idx) => {
    const svg = expectString(item, `${path}.svgs[${idx}]`);
    if (svg.length === 0) {
      throw new Error(`Invalid field "${path}.svgs[${idx}]": expected non-empty SVG string`);
    }
    return svg;
  });
  return {
    svgs,
    sposXml: expectString(obj['sposXml'], `${path}.sposXml`),
    mposXml: expectString(obj['mposXml'], `${path}.mposXml`),
  };
}

function validateProjectScore(raw: unknown, path: string): NonNullable<ProjectDocument['score']> {
  const obj = assertObject(raw, path);
  const format = obj['format'];
  if (format === 'mscz') {
    const midiBase64 = expectOptionalString(obj['midiBase64'], `${path}.midiBase64`);
    const engraving = validateMuseScoreEngraving(obj['engraving'], `${path}.engraving`);
    return {
      format,
      fileName: expectString(obj['fileName'], `${path}.fileName`),
      rawXml: expectString(obj['rawXml'], `${path}.rawXml`),
      ...(midiBase64 !== undefined ? { midiBase64 } : {}),
      ...(engraving !== undefined ? { engraving } : {}),
    };
  }
  if (format !== 'musicxml' && format !== 'xml' && format !== 'mxl') {
    throw new Error(`Invalid field "${path}.format": expected musicxml | xml | mxl | mscz`);
  }
  const fileName = expectString(obj['fileName'], `${path}.fileName`);

  const hasRawXml = typeof obj['rawXml'] === 'string';
  const hasSourcePath = typeof obj['sourcePath'] === 'string';
  const hasBase64 = typeof obj['bytesBase64'] === 'string';
  if (!hasRawXml && !hasSourcePath && !hasBase64) {
    throw new Error(`Invalid field "${path}": missing score payload (rawXml, sourcePath, or bytesBase64)`);
  }

  return {
    format,
    fileName,
    ...(hasRawXml ? { rawXml: obj['rawXml'] as string } : {}),
    ...(hasSourcePath ? { sourcePath: obj['sourcePath'] as string } : {}),
    ...(hasBase64 ? { bytesBase64: obj['bytesBase64'] as string } : {}),
  } as NonNullable<ProjectDocument['score']>;
}

export function serializeVisualPreset(preset: VisualPreset): string {
  return JSON.stringify({ ...preset, schemaVersion: SCHEMA_VERSION }, null, 2);
}

export function parseVisualPreset(json: string): VisualPreset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid visual preset JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid visual preset: root value must be a JSON object');
  }
  validateSchemaVersion(parsed, 'visual preset');
  return validateVisualPresetObject(parsed, 'visual');
}

export function serializeProjectDocument(doc: ProjectDocument): string {
  return JSON.stringify({ ...doc, schemaVersion: SCHEMA_VERSION }, null, 2);
}

export function parseProjectDocument(json: string): ProjectDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid project JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid project document: root value must be a JSON object');
  }
  validateSchemaVersion(parsed, 'project document');

  const title = readOptionalField(parsed, 'title', 'Untitled', expectString, 'project');
  const defaults = createDefaultProjectDocument(title);

  const visual =
    parsed['visual'] === undefined
      ? defaults.visual
      : validateVisualPresetObject(assertObject(parsed['visual'], 'project.visual'), 'project.visual');

  const tracks =
    parsed['tracks'] === undefined ? defaults.tracks : validateTracks(parsed['tracks'], 'project.tracks');
  const splitVoices = readOptionalField(parsed, 'splitVoices', defaults.splitVoices, expectBoolean, 'project');
  const voiceTracks = parsed['voiceTracks'] === undefined
    ? defaults.voiceTracks
    : validateTracks(parsed['voiceTracks'], 'project.voiceTracks');

  const audio =
    parsed['audio'] === undefined
      ? defaults.audio
      : validateAudioConfig(parsed['audio'], defaults.audio, 'project.audio');

  const exportCfg =
    parsed['export'] === undefined
      ? defaults.export
      : validateExportConfig(parsed['export'], defaults.export, 'project.export');

  const timing =
    parsed['timing'] === undefined
      ? defaults.timing
      : (() => {
          const tmObj = assertObject(parsed['timing'], 'project.timing');
          return {
            autoLeadIn: readOptionalField(
              tmObj,
              'autoLeadIn',
              defaults.timing.autoLeadIn,
              expectBoolean,
              'project.timing',
            ),
            leadInSeconds: readOptionalField(
              tmObj,
              'leadInSeconds',
              defaults.timing.leadInSeconds,
              (v, p) => expectNumber(v, p, { min: 0, max: 30 }),
              'project.timing',
            ),
            tailSeconds: readOptionalField(
              tmObj,
              'tailSeconds',
              defaults.timing.tailSeconds,
              (v, p) => expectNumber(v, p, { min: 0, max: 30 }),
              'project.timing',
            ),
          };
        })();

  const trim =
    parsed['trim'] === undefined
      ? defaults.trim
      : (() => {
          const tObj = assertObject(parsed['trim'], 'project.trim');
          const startMicros = asCompositionMicros(
            readOptionalField(
              tObj,
              'startMicros',
              defaults.trim.startMicros,
              (v, p) => expectNumber(v, p, { min: 0 }),
              'project.trim',
            ),
          );
          const rawEnd = tObj['endMicros'];
          const endMicros =
            rawEnd === undefined || rawEnd === null
              ? null
              : asCompositionMicros(expectNumber(rawEnd, 'project.trim.endMicros', { exclusiveMin: startMicros }));
          return { startMicros, endMicros };
        })();

  const score =
    parsed['score'] === undefined ? undefined : validateProjectScore(parsed['score'], 'project.score');

  return {
    schemaVersion: SCHEMA_VERSION,
    title,
    ...(score ? { score } : {}),
    tracks,
    splitVoices,
    voiceTracks,
    visual,
    audio,
    export: exportCfg,
    timing,
    trim,
  };
}
