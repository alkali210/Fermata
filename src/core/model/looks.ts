import { createDefaultVisualPreset, type VisualPreset } from './project';

export const LOOKS = ['Reading', 'Nocturne', 'Minimal'] as const;
export type Look = typeof LOOKS[number] | 'Portrait glow';

export function resetNoteAppearance(v: VisualPreset) {
  const { speedPxPerSecond, stageColor, noteGradient, keyboard, hitLine } = v.waterfall;
  v.waterfall = {
    ...createDefaultVisualPreset().waterfall,
    speedPxPerSecond, stageColor, noteGradient, keyboard, hitLine,
  };
}

export function resetKeyboardAppearance(v: VisualPreset) {
  const { minMidiPitch, maxMidiPitch } = v.waterfall.keyboard;
  v.waterfall.keyboard = {
    ...createDefaultVisualPreset().waterfall.keyboard, minMidiPitch, maxMidiPitch,
  };
}

// Only change styling. In particular the lead-in depends on layout and fall speed.
export function applyLook(v: VisualPreset, look: Look) {
  const defaults = createDefaultVisualPreset();
  resetNoteAppearance(v);
  resetKeyboardAppearance(v);
  const notes = v.waterfall;
  notes.hitLine = defaults.waterfall.hitLine;
  const line = notes.hitLine;
  const night = look === 'Nocturne';
  const reading = look === 'Reading';
  const minimal = look === 'Minimal';
  const accent = night ? '#B8A3FF' : minimal ? '#CDD5E3' : reading ? '#72DEFF' : '#FFBC88';
  v.score.cursorColorHex = line.colorHex = accent;
  v.score.opacity = 1;
  v.score.backplate = {
    ...defaults.score.backplate, enabled: !minimal, borderEnabled: false,
    colorHex: v.score.inverted ? '#101421' : '#FAFAFF', opacity: reading ? 0.9 : 0.58,
  };
  notes.noteStyle = night ? 'glass-capsule' : look === 'Portrait glow' ? 'opal' : 'flat';
  notes.noteCornerRadiusPx = minimal ? 0 : 4;
  notes.emissiveIntensity = minimal ? 0 : reading ? 0.22 : night ? 1.1 : 0.65;
  notes.keyboard.activeKeyIntensity = minimal ? 0.25 : reading ? 0.5 : 0.9;
  if (night) notes.keyboard.whiteKeyColorHex = '#BCC1DD';
  line.enabled = !minimal;
  line.glowIntensity = reading ? 0.25 : 0.85;
  line.beamStyle = night ? 'filament' : 'steady';
  line.contactStyle = minimal ? 'off' : 'soft';
  line.bandStyle = night ? 'aurora' : look === 'Portrait glow' ? 'glow' : 'off';
  v.bloom = { ...defaults.bloom, enabled: !minimal && !reading };
  v.particles = {
    ...defaults.particles, seed: v.particles.seed, enabled: v.bloom.enabled,
    style: night ? 'stardust' : 'glint',
  };
}

// Fast strike, then a softer shoulder that connects the flash to the sustained glow.
// Release attenuation is supplied by the note's timestamp-based decay.
export function keyLightEnvelope(ageSeconds: number, release: number): number {
  const age = Math.max(0, ageSeconds);
  return release * (0.32 + 0.94 * Math.exp(-age * 22) + 0.52 * Math.exp(-age * 5.8));
}

// Reduce additive peaks only where several nearby pitches sound together.
export function chordGain(active: readonly unknown[], pitch: number, release?: Float32Array): number {
  let neighbors = 0;
  for (let p = pitch - 5; p <= pitch + 5; p++) {
    if (p === pitch) continue;
    const strength = active[p] ? 1 : (release?.[p] ?? 0);
    neighbors += strength * (Math.abs(p - pitch) <= 2 ? 1 : 0.62);
  }
  return 1 / (1 + neighbors * 0.4);
}
