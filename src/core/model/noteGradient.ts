export const WATERFALL_NOTE_GRADIENT_STYLES = [
  'solid', 'track', 'sunset', 'aurora', 'ocean', 'orchid', 'custom',
] as const;

export type WaterfallNoteGradientStyle = (typeof WATERFALL_NOTE_GRADIENT_STYLES)[number];

export interface NoteGradientColors {
  topColorHex: string;
  bottomColorHex: string;
}

export type NoteGradientConfig = NoteGradientColors & {
  style: WaterfallNoteGradientStyle;
};

export const NOTE_GRADIENT_PALETTES = {
  sunset: { topColorHex: '#FFD47A', bottomColorHex: '#E94F71' },
  aurora: { topColorHex: '#8FFFD0', bottomColorHex: '#5571ED' },
  ocean: { topColorHex: '#69EDFF', bottomColorHex: '#294EB8' },
  orchid: { topColorHex: '#FFA5DE', bottomColorHex: '#6B47DB' },
} satisfies Record<Exclude<WaterfallNoteGradientStyle, 'solid' | 'track' | 'custom'>, NoteGradientColors>;

export function getNoteGradientColors(gradient: NoteGradientConfig): NoteGradientColors | undefined {
  switch (gradient.style) {
    case 'solid':
    case 'track':
      return undefined;
    case 'custom':
      return gradient;
    default:
      return NOTE_GRADIENT_PALETTES[gradient.style];
  }
}

export function resolveTrackNoteGradient(
  track: { noteGradient?: NoteGradientConfig },
  fallback: NoteGradientConfig,
): NoteGradientConfig {
  return track.noteGradient ?? fallback;
}

function lightenRgbHex(hex: string, amount = 0.38): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return '#FFFFFF';
  const r = Math.min(255, Math.round(parseInt(match[1]!, 16) + (255 - parseInt(match[1]!, 16)) * amount));
  const g = Math.min(255, Math.round(parseInt(match[2]!, 16) + (255 - parseInt(match[2]!, 16)) * amount));
  const b = Math.min(255, Math.round(parseInt(match[3]!, 16) + (255 - parseInt(match[3]!, 16)) * amount));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase();
}

export function createCustomGradientFromTrack(
  trackColorHex: string,
  currentGradient: NoteGradientConfig,
): NoteGradientConfig {
  const palette = getNoteGradientColors(currentGradient);
  if (palette) {
    return {
      style: 'custom',
      topColorHex: palette.topColorHex,
      bottomColorHex: palette.bottomColorHex,
    };
  }
  const normalizedBase = /^#[0-9a-f]{6}$/i.test(trackColorHex) ? trackColorHex.toUpperCase() : currentGradient.bottomColorHex;
  return {
    style: 'custom',
    topColorHex: lightenRgbHex(normalizedBase),
    bottomColorHex: normalizedBase,
  };
}
