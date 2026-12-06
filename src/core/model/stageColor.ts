export const STAGE_COLOR_MODES = ['tracks', 'stage-gradient'] as const;
export type StageColorMode = (typeof STAGE_COLOR_MODES)[number];

export const STAGE_GRADIENT_PRESETS = [
  'prism',
  'dusk',
  'sapphire-ruby',
  'aurora-mist',
  'solar-gold',
  'custom',
] as const;
export type StageGradientPreset = (typeof STAGE_GRADIENT_PRESETS)[number];

export interface StageColorConfig {
  mode: StageColorMode;
  preset: StageGradientPreset;
  /** Direction in degrees: 0 = left->right, 90 = top->bottom, 270 = bottom->top. */
  angleDegrees: number;
  /** 2 to 4 hex color stops (#RRGGBB) ordered from t = 0 to t = 1. */
  stops: string[];
}

export interface StageGradientPresetSpec {
  angleDegrees: number;
  stops: readonly string[];
}

export const STAGE_GRADIENT_PALETTES: Record<
  Exclude<StageGradientPreset, 'custom'>,
  StageGradientPresetSpec
> = {
  prism: { angleDegrees: 0, stops: ['#F464C9', '#38A7FF', '#2CF2C4'] },
  dusk: { angleDegrees: 270, stops: ['#2786D1', '#FFAB1A', '#9B4DFF'] },
  'sapphire-ruby': { angleDegrees: 35, stops: ['#1A6BFF', '#9E52FF', '#FF4A5E'] },
  'aurora-mist': { angleDegrees: 15, stops: ['#368CFF', '#28F0CA', '#FFD95E'] },
  'solar-gold': { angleDegrees: 270, stops: ['#FFE985', '#FFA93A', '#FF5D73'] },
};

export function createDefaultStageColorConfig(): StageColorConfig {
  const preset = STAGE_GRADIENT_PALETTES.prism;
  return {
    mode: 'tracks',
    preset: 'prism',
    angleDegrees: preset.angleDegrees,
    stops: [...preset.stops],
  };
}

export function resolveStageGradientStops(config: StageColorConfig): readonly string[] {
  if (config.preset !== 'custom') {
    return STAGE_GRADIENT_PALETTES[config.preset].stops;
  }
  return config.stops.length >= 2 ? config.stops : STAGE_GRADIENT_PALETTES.prism.stops;
}

export type SrgbTriple = readonly [number, number, number];

export function parseHexToSrgbTriple(hex: string): [number, number, number] {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!match) return [0.48, 0.85, 0.96];
  return [
    parseInt(match[1]!, 16) / 255,
    parseInt(match[2]!, 16) / 255,
    parseInt(match[3]!, 16) / 255,
  ];
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Projects a normalized stage coordinate `(xNorm, yNorm)` in `[0, 1] x [0, 1]`
 * onto the linear gradient axis `[0, 1]` at `angleDegrees`.
 * 0 deg = left->right, 90 deg = top->bottom, 270 deg = bottom->top.
 */
export function projectStageGradientT(
  xNorm: number,
  yNorm: number,
  angleDegrees: number,
): number {
  const rad = (angleDegrees * Math.PI) / 180;
  const dx = Math.cos(rad);
  const dy = Math.sin(rad);
  const span = Math.abs(dx) + Math.abs(dy);
  if (span <= 1e-6) return 0.5;
  const proj = (xNorm - 0.5) * dx + (yNorm - 0.5) * dy;
  return Math.min(1, Math.max(0, 0.5 + proj / span));
}

/**
 * Samples a multi-stop stage gradient in sRGB (matching CSS linear-gradient perceptual
 * transitions) and writes the resulting linear RGBA color for WebGPU rendering.
 */
export function sampleStageGradientLinear(
  stopsSrgb: readonly SrgbTriple[],
  xNorm: number,
  yNorm: number,
  angleDegrees: number,
  alpha: number,
  out: [number, number, number, number] = [0, 0, 0, 1],
): [number, number, number, number] {
  if (stopsSrgb.length === 0) {
    out[0] = 0.2;
    out[1] = 0.6;
    out[2] = 0.9;
    out[3] = alpha;
    return out;
  }
  if (stopsSrgb.length === 1) {
    const s = stopsSrgb[0]!;
    out[0] = srgbToLinear(s[0]);
    out[1] = srgbToLinear(s[1]);
    out[2] = srgbToLinear(s[2]);
    out[3] = alpha;
    return out;
  }
  const t = projectStageGradientT(xNorm, yNorm, angleDegrees);
  const scaled = t * (stopsSrgb.length - 1);
  const idx = Math.min(stopsSrgb.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = stopsSrgb[idx]!;
  const b = stopsSrgb[idx + 1]!;
  const sr = a[0] + (b[0] - a[0]) * frac;
  const sg = a[1] + (b[1] - a[1]) * frac;
  const sb = a[2] + (b[2] - a[2]) * frac;
  out[0] = srgbToLinear(sr);
  out[1] = srgbToLinear(sg);
  out[2] = srgbToLinear(sb);
  out[3] = alpha;
  return out;
}
