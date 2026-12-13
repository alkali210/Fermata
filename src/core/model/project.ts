import { asCompositionMicros, type CompositionTimeMicros } from '../time/clock';
import { FPS_60, rationalToNumber, type RationalFps } from '../time/rational';
import {
  createCustomGradientFromTrack,
  getNoteGradientColors,
  NOTE_GRADIENT_PALETTES,
  resolveTrackNoteGradient,
  WATERFALL_NOTE_GRADIENT_STYLES,
  type NoteGradientColors,
  type NoteGradientConfig,
  type WaterfallNoteGradientStyle,
} from './noteGradient';
import {
  createDefaultStageColorConfig,
  STAGE_COLOR_MODES,
  STAGE_GRADIENT_PALETTES,
  STAGE_GRADIENT_PRESETS,
  type StageColorConfig,
  type StageColorMode,
  type StageGradientPreset,
} from './stageColor';
import { getVoiceTrackLayout, type TimelineIR, type TrackInfo } from './timeline';
import type { ParticleSimConfig } from './visualState';

export {
  createCustomGradientFromTrack,
  createDefaultStageColorConfig,
  getNoteGradientColors,
  NOTE_GRADIENT_PALETTES,
  resolveTrackNoteGradient,
  STAGE_COLOR_MODES,
  STAGE_GRADIENT_PALETTES,
  STAGE_GRADIENT_PRESETS,
  WATERFALL_NOTE_GRADIENT_STYLES,
  type NoteGradientColors,
  type NoteGradientConfig,
  type StageColorConfig,
  type StageColorMode,
  type StageGradientPreset,
  type WaterfallNoteGradientStyle,
};

export const SCHEMA_VERSION = 1;

export interface LayoutZoneConfig {
  visible: boolean;
  heightRatio: number;
  offsetYRatio: number;
}

export const MEDIA_FADE_EDGES = ['off', 'left', 'right', 'top', 'bottom', 'all'] as const;

export interface LayoutConfig {
  score: LayoutZoneConfig & { widthRatio: number; offsetXRatio: number };
  media: {
    widthRatio: number;
    heightRatio: number;
    offsetXRatio: number;
    offsetYRatio: number;
    fadeEdge: typeof MEDIA_FADE_EDGES[number];
    fadeRatio: number;
  };
  waterfall: LayoutZoneConfig & { measureLines: boolean; keyGroupLines: boolean };
  keyboard: LayoutZoneConfig & {
    widthRatio: number;
    offsetXPx: number;
    offsetYPx?: number;
  };
  gapPx: number;
  paddingPx: number;
}

interface GradientStop {
  position: number;
  colorHex: string;
}

export const DEFAULT_MEDIA_BACKGROUND_COLOR = '#000000';
export const DEFAULT_MEDIA_BACKGROUND_OPACITY = 0.65;

interface MediaBackground {
  sourcePath: string;
  fit: 'cover' | 'contain';
  colorHex: string;
  opacity: number;
  blurPx: number;
}

export type BackgroundConfig =
  | { kind: 'solid'; colorHex: string }
  | { kind: 'linear-gradient'; angleDegrees: number; stops: GradientStop[] }
  | { kind: 'radial-gradient'; stops: GradientStop[] }
  | (MediaBackground & { kind: 'image'; bytesBase64?: string })
  | (MediaBackground & { kind: 'video' })
  | (MediaBackground & { kind: 'scene'; sceneId: string });

export interface ScoreVisualConfig {
  colorHex: string;
  inverted: boolean;
  opacity: number;
  scale: number;
  marginPx: number;
  layer: (typeof SCORE_LAYER_POSITIONS)[number];
  systemsPerPage: number;
  preferEncodedSystemBreaks: boolean;
  highlightEnabled: boolean;
  highlightColorHex: string;
  cursorEnabled: boolean;
  cursorColorHex: string;
  followPlayback: boolean;
  smoothScroll: boolean;
  backplate: {
    enabled: boolean;
    style: (typeof SCORE_BACKPLATE_STYLES)[number];
    borderEnabled: boolean;
    colorHex: string;
    opacity: number;
    cornerRadiusPx: number;
    blurPx: number;
  };
}

export const MIN_SCORE_SYSTEMS_PER_PAGE = 1;
export const MAX_SCORE_SYSTEMS_PER_PAGE = 8;
export const SCORE_BACKPLATE_STYLES = ['frosted', 'liquid-glass'] as const;
export const SCORE_LAYER_POSITIONS = ['above-notes', 'below-notes'] as const;

export const WATERFALL_NOTE_STYLES = [
  'flat', 'glossy', 'neon', 'outline', 'opal', 'acrylic', 'liquid-glass', 'glass-capsule', 'crystal',
] as const;
export const HIT_LINE_BEAM_STYLES = ['steady', 'floating', 'filament'] as const;
export const CONTACT_STYLES = ['soft', 'pulse', 'shockwave', 'current', 'off'] as const;
export const LIGHT_BAND_STYLES = ['glow', 'aurora', 'laser', 'streamline', 'off'] as const;

export type WaterfallNoteStyle = (typeof WATERFALL_NOTE_STYLES)[number];

export interface WaterfallVisualConfig {
  speedPxPerSecond: number;
  noteGapPx: number;
  noteCornerRadiusPx: number;
  noteOpacity: number;
  noteStyle: WaterfallNoteStyle;
  darkenBlackKeyNotes: boolean;
  blackKeyDarkenAmount: number;
  noteGradient: NoteGradientConfig;
  stageColor: StageColorConfig;
  emissiveIntensity: number;
  velocityResponsive: boolean;
  velocityResponseAmount: number;
  heldNoteHighlightIntensity: number;
  releaseDecaySeconds: number;
  keyboard: {
    minMidiPitch: number;
    maxMidiPitch: number;
    whiteKeyColorHex: string;
    blackKeyColorHex: string;
    opacity: number;
    activeKeyIntensity: number;
    pedalIndicatorEnabled: boolean;
  };
  hitLine: {
    enabled: boolean;
    colorHex: string;
    thicknessPx: number;
    glowIntensity: number;
    beamStyle: (typeof HIT_LINE_BEAM_STYLES)[number];
    beamSpeed: number;
    beamLiftPx: number;
    contactStyle: (typeof CONTACT_STYLES)[number];
    contactIntensity: number;
    bandStyle: (typeof LIGHT_BAND_STYLES)[number];
    bandIntensity: number;
    bandHeightPx: number;
  };
}

export interface ParticleVisualConfig extends ParticleSimConfig {
  enabled: boolean;
  seed: number;
  palette: string[];
  streamStrength: number;
}

export interface BloomConfig {
  enabled: boolean;
  threshold: number;
  intensity: number;
  radiusPx: number;
}

interface EmbeddedAudioAsset {
  fileName: string;
  bytesBase64: string;
}

export interface AudioConfig {
  source: 'synth' | 'external' | 'silent';
  soundFontPath?: string;
  externalAudioPath?: string;
  embeddedSoundFont?: EmbeddedAudioAsset;
  embeddedAudio?: EmbeddedAudioAsset;
  volume: number;
  muted: boolean;
  audioOffsetMs: number;
}

interface ExportSettings {
  width: number;
  height: number;
  fps: RationalFps;
  videoBitrate: number;
  audioBitrate: number;
}

export const EXPORT_FORMATS = {
  'mp4:h264': { container: 'mp4', videoCodec: 'h264', audioCodec: 'aac' },
  'mp4:h265': { container: 'mp4', videoCodec: 'h265', audioCodec: 'aac' },
  'mp4:av1': { container: 'mp4', videoCodec: 'av1', audioCodec: 'aac' },
  'webm:vp9': { container: 'webm', videoCodec: 'vp9', audioCodec: 'opus' },
  'webm:av1': { container: 'webm', videoCodec: 'av1', audioCodec: 'opus' },
} as const;

export type ExportFormatKey = keyof typeof EXPORT_FORMATS;
export type ExportConfig = ExportSettings & (typeof EXPORT_FORMATS)[ExportFormatKey];

export const VIDEO_BITRATE_RANGE_MBPS = { min: 4, max: 60 } as const;
const VIDEO_CODEC_BITRATE_SCALE = {
  h264: 1, h265: 0.7, vp9: 0.75, av1: 0.6,
} satisfies Record<ExportConfig['videoCodec'], number>;

export function recommendVideoBitrate({
  width, height, fps, videoCodec,
}: Pick<ExportConfig, 'width' | 'height' | 'fps' | 'videoCodec'>): number {
  // Start at 8 Mbps for H.264 1080p30. Double framerate needs about 1.5× the bitrate,
  // while larger frames need slightly more per pixel to preserve fine detail.
  const resolutionScale = ((width * height) / (1920 * 1080)) ** 1.08;
  const framerateScale = (rationalToNumber(fps) / 30) ** 0.585;
  const mbps = Math.round(8 * resolutionScale * framerateScale * VIDEO_CODEC_BITRATE_SCALE[videoCodec]);
  const { min, max } = VIDEO_BITRATE_RANGE_MBPS;
  return Math.max(min, Math.min(max, mbps)) * 1_000_000;
}

export interface VisualPreset {
  schemaVersion: typeof SCHEMA_VERSION;
  name: string;
  layout: LayoutConfig;
  alternateLayout?: { portrait: boolean; layout: LayoutConfig };
  background: BackgroundConfig;
  score: ScoreVisualConfig;
  waterfall: WaterfallVisualConfig;
  particles: ParticleVisualConfig;
  bloom: BloomConfig;
}

export interface MuseScoreEngravingData {
  svgs: string[];
  sposXml: string;
  mposXml: string;
}

type ProjectScore =
  | {
      format: 'mscz';
      fileName: string;
      rawXml: string;
      midiBase64?: string;
      engraving?: MuseScoreEngravingData;
    }
  | ({
      format: 'musicxml' | 'xml' | 'mxl';
      fileName: string;
    } & ({ sourcePath: string } | { rawXml: string } | { bytesBase64: string }));

export interface ProjectTimingConfig {
  /** Automatically calculate lead-in so the first note enters from the top of the page at t = 0. */
  autoLeadIn: boolean;
  /** Manual lead-in duration in seconds before performance t = 0 (used when autoLeadIn is false). */
  leadInSeconds: number;
  /** Extra duration in seconds after the score ends so particles and reverb fully dissipate. */
  tailSeconds: number;
}

export interface ProjectDocument {
  schemaVersion: typeof SCHEMA_VERSION;
  title: string;
  score?: ProjectScore;
  tracks: TrackInfo[];
  splitVoices: boolean;
  voiceTracks: TrackInfo[];
  visual: VisualPreset;
  audio: AudioConfig;
  export: ExportConfig;
  timing: ProjectTimingConfig;
  trim: {
    startMicros: CompositionTimeMicros;
    /** Null keeps the end of the composition as the trim endpoint. */
    endMicros: CompositionTimeMicros | null;
  };
}

export function getProjectTracks(project: ProjectDocument): TrackInfo[] {
  return project.splitVoices ? project.voiceTracks : project.tracks;
}

export function resolveProjectTimeline(project: ProjectDocument, timeline: TimelineIR): TimelineIR {
  const settings = getProjectTracks(project);
  if (project.splitVoices) {
    const { tracks, performanceNotes } = getVoiceTrackLayout(timeline);
    return { ...timeline, tracks: settings.length ? settings : tracks, performanceNotes };
  }
  return settings.length ? { ...timeline, tracks: settings } : timeline;
}

export const RESOLUTION_PRESETS = [
  { aspectRatio: '16:9', width: 1920, height: 1080 },
  { aspectRatio: '16:9', width: 2560, height: 1440 },
  { aspectRatio: '16:9', width: 3840, height: 2160 },
  { aspectRatio: '9:16', width: 1080, height: 1920 },
  { aspectRatio: '9:16', width: 2160, height: 3840 },
] as const;

export function createDefaultVisualPreset(): VisualPreset {
  return {
    schemaVersion: SCHEMA_VERSION,
    name: 'Default',
    layout: {
      score: { visible: true, heightRatio: 0.34, offsetYRatio: 0, widthRatio: 1, offsetXRatio: 0 },
      media: { widthRatio: 1, heightRatio: 1, offsetXRatio: 0, offsetYRatio: 0, fadeEdge: 'off', fadeRatio: 0.25 },
      waterfall: { visible: true, heightRatio: 0.51, offsetYRatio: 0, measureLines: false, keyGroupLines: false },
      keyboard: { visible: true, heightRatio: 0.15, offsetYRatio: 0, widthRatio: 1, offsetXPx: 0 },
      gapPx: 0,
      paddingPx: 0,
    },
    background: { kind: 'solid', colorHex: '#101521' },
    score: {
      colorHex: '#F4F6FC',
      inverted: true,
      opacity: 1,
      scale: 1,
      marginPx: 8,
      layer: 'above-notes',
      systemsPerPage: 1,
      preferEncodedSystemBreaks: true,
      highlightEnabled: true,
      highlightColorHex: '#7ADAF5',
      cursorEnabled: true,
      cursorColorHex: '#7ADAF5',
      followPlayback: true,
      smoothScroll: true,
      backplate: {
        enabled: false, style: 'frosted', borderEnabled: true,
        colorHex: '#141A29', opacity: 0.6, cornerRadiusPx: 12, blurPx: 8,
      },
    },
    waterfall: {
      speedPxPerSecond: 320,
      noteGapPx: 2,
      noteCornerRadiusPx: 4,
      noteOpacity: 1,
      noteStyle: 'flat',
      darkenBlackKeyNotes: false,
      blackKeyDarkenAmount: 0.22,
      noteGradient: { style: 'track', ...NOTE_GRADIENT_PALETTES.ocean },
      stageColor: createDefaultStageColorConfig(),
      emissiveIntensity: 0.7,
      velocityResponsive: true,
      velocityResponseAmount: 1,
      heldNoteHighlightIntensity: 1,
      releaseDecaySeconds: 0.18,
      keyboard: {
        minMidiPitch: 21,
        maxMidiPitch: 108,
        whiteKeyColorHex: '#F4F6FC',
        blackKeyColorHex: '#161C2B',
        opacity: 1,
        activeKeyIntensity: 1,
        pedalIndicatorEnabled: true,
      },
      hitLine: {
        enabled: true,
        colorHex: '#7ADAF5',
        thicknessPx: 1.5,
        glowIntensity: 0.75,
        beamStyle: 'steady',
        beamSpeed: 1,
        beamLiftPx: 24,
        contactStyle: 'soft',
        contactIntensity: 1,
        bandStyle: 'glow',
        bandIntensity: 1,
        bandHeightPx: 115,
      },
    },
    particles: {
      enabled: true,
      seed: 1,
      palette: ['#7ADAF5', '#B9A5FF'],
      style: 'mixed',
      overlayStyle: 'off',
      streamStrength: 1,
      maxParticles: 3_072,
      particlesPerTrigger: 22,
      velocityResponsive: true,
      lifeSeconds: [0.7, 1.85],
      size: [2.5, 8.0],
      speed: [75, 280],
      gravity: -95,
      damping: 1.45,
      turbulence: 1,
      swirlScale: 1,
    },
    bloom: { enabled: true, threshold: 0.95, intensity: 0.36, radiusPx: 12 },
  };
}

export function createDefaultProjectDocument(title = 'Untitled'): ProjectDocument {
  const { width, height } = RESOLUTION_PRESETS[0];
  return {
    schemaVersion: SCHEMA_VERSION,
    title,
    tracks: [],
    splitVoices: false,
    voiceTracks: [],
    visual: createDefaultVisualPreset(),
    audio: { source: 'silent', volume: 1, muted: false, audioOffsetMs: 0 },
    export: {
      width,
      height,
      fps: { ...FPS_60 },
      ...EXPORT_FORMATS['mp4:h264'],
      videoBitrate: recommendVideoBitrate({ width, height, fps: FPS_60, videoCodec: 'h264' }),
      audioBitrate: 192_000,
    },
    timing: {
      autoLeadIn: true,
      leadInSeconds: 2.0,
      tailSeconds: 2.0,
    },
    trim: { startMicros: asCompositionMicros(0), endMicros: null },
  };
}
