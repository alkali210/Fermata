import { create } from 'zustand';
import type { ScoreAsset } from '@core/interfaces/scoreImporter';
import type { ExportProgress, ExportResult } from '@core/interfaces/videoExporter';
import { stripScoreExtension } from '@core/model/filename';
import {
  createCustomGradientFromTrack,
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  DEFAULT_MEDIA_BACKGROUND_COLOR,
  DEFAULT_MEDIA_BACKGROUND_OPACITY,
  EXPORT_FORMATS,
  getProjectTracks,
  recommendVideoBitrate,
  RESOLUTION_PRESETS,
  resolveProjectTimeline,
  type ExportFormatKey,
  type ProjectDocument,
  type VisualPreset,
  type WaterfallNoteGradientStyle,
} from '@core/model/project';
import { getVoiceTrackLayout, type TimelineIR, type TrackInfo } from '@core/model/timeline';
import { clampKeyboardOffsets } from '@core/model/stageLayout';
import { resolveCompositionTiming } from '@core/model/timing';
import { asCompositionMicros } from '@core/time/clock';
import { FPS_30, FPS_60, rationalToNumber } from '@core/time/rational';
import { PlaybackAudioEngine } from '@engines/audio/playbackEngine';
import { runCodecProbe, type CodecProbeReport } from '@engines/export/codecProbe';
import { runFrozenExport } from '@engines/export/exportCoordinator';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import {
  applyMuseScorePerformance,
  prepareMuseScoreMusicXml,
} from '@engines/score/museScorePerformance';
import { renderAndIndexProjectScore } from '@engines/score/museScoreSvg';
import type { ScoreLayoutIndex } from '@engines/score/scoreFollower';
import type { VerovioRenderResult } from '@engines/score/verovioEngine';
import { DEMO_PIANO_MUSICXML } from '../demo/demoScore';
import { localizeDiagnostic, t } from '../locale';

const MAX_UNDO_HISTORY = 50;
const importer = new MusicXmlImporter();
export const sharedAudioEngine = new PlaybackAudioEngine();

let playActionSeq = 0;
let documentLoadSeq = 0;
let verovioRenderSeq = 0;
let externalAudioSeq = 0;
let nextContinuousEditId = 0;
let continuousEdit: { id: number; initialProject: ProjectDocument; recorded: boolean } | null = null;

type PreparedExternalAudio = Awaited<ReturnType<PlaybackAudioEngine['decodeAudioToPrepared']>>;

export interface HistoryEntry {
  project: ProjectDocument;
  soundFontBuffer: ArrayBuffer | null;
  soundFontName: string | null;
  externalAudioName: string | null;
  preparedExternalAudio: PreparedExternalAudio | null;
  backgroundImageBytes: Uint8Array | null;
  backgroundImageName: string | null;
}

export interface ProjectStoreState {
  project: ProjectDocument;
  isNewProject: boolean;
  timeline: TimelineIR | null;
  scoreAsset: ScoreAsset | null;
  verovioResult: VerovioRenderResult | null;
  scoreLayoutIndex: ScoreLayoutIndex | null;
  scoreError: string | null;
  audioError: string | null;
  assetWarnings: string[];
  isLoadingScore: boolean;

  past: HistoryEntry[];
  future: HistoryEntry[];

  loopEnabled: boolean;
  isPlaying: boolean;
  currentMicros: number;
  previewSeekNonce: number;

  soundFontBuffer: ArrayBuffer | null;
  soundFontName: string | null;
  externalAudioName: string | null;
  preparedExternalAudio: PreparedExternalAudio | null;
  backgroundImageBytes: Uint8Array | null;
  backgroundImageName: string | null;
  backgroundBitmapVersion: number;
  scoreBitmapVersion: number;

  codecReport: CodecProbeReport | null;
  isExporting: boolean;
  exportProgress: ExportProgress | null;
  exportError: string | null;
  lastExportResult: ExportResult | null;
  exportAbortController: AbortController | null;

  loadScoreBytes: (bytes: Uint8Array, fileName: string, filePath?: string) => Promise<void>;
  loadDemoScore: () => Promise<void>;
  rerenderVerovioScore: () => Promise<void>;

  updateProject: (
    updater: (draft: ProjectDocument) => void,
    recordHistory?: boolean,
  ) => void;
  beginContinuousEdit: () => number;
  endContinuousEdit: (editId?: number) => void;
  setProjectDocument: (doc: ProjectDocument) => Promise<void>;
  applyVisualPreset: (preset: VisualPreset) => void;
  resetVisualDefaults: () => void;
  undo: () => void;
  redo: () => void;

  setSplitVoices: (split: boolean) => void;
  toggleTrackVisible: (trackId: string) => void;
  toggleTrackMuted: (trackId: string) => void;
  setTrackColor: (trackId: string, colorHex: string) => void;
  setTrackNoteGradientStyle: (trackId: string, style: WaterfallNoteGradientStyle) => void;
  setTrackNoteGradientColor: (trackId: string, edge: 'top' | 'bottom', colorHex: string) => void;

  setAspectRatioPreset: (aspect: '16:9' | '9:16', resTier?: '1080p' | '1440p' | '4K') => void;
  setFpsPreset: (fps: 30 | 60) => void;
  setExportFormat: (key: ExportFormatKey) => void;

  loadSoundFontBytes: (bytes: Uint8Array, name: string, filePath?: string) => void;
  clearSoundFont: () => void;
  loadExternalAudioBytes: (bytes: Uint8Array, name: string, filePath?: string) => Promise<void>;
  loadBackgroundImageBytes: (bytes: Uint8Array, name: string, filePath?: string) => void;
  resyncLiveAudio: () => Promise<void>;

  togglePlay: () => Promise<void>;
  pausePlayback: () => void;
  seekToMicros: (micros: number) => void;
  syncPlaybackMicros: (micros: number) => void;

  probeCodecs: () => Promise<void>;
  startExport: (targetPath: string, overrideFrameCount?: number) => Promise<ExportResult | null>;
  cancelExport: () => void;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function soundFontArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

async function importMuseScoreXml(rawXml: string, fileName: string, midi?: Uint8Array) {
  const imported = await importer.importFromXmlString(rawXml, stripScoreExtension(fileName), {
    includeVerovioTimemap: false,
  });
  imported.scoreAsset.format = 'mscz';
  imported.scoreAsset.fileName = fileName;
  if (midi) imported.warnings.push(...applyMuseScorePerformance(imported.timelineIR, midi));
  return imported;
}

function computeSynthCacheKey(project: ProjectDocument, sfName: string): string {
  const muteKey = getProjectTracks(project).map((t) => `${t.id}:${t.muted ? 1 : 0}`).join(',');
  const tailTenths = Math.round(Math.max(0.6, Math.min(5, project.timing.tailSeconds)) * 10);
  return `${project.title}|${sfName}|${muteKey}|t${tailTenths}`;
}

function switchLayout(visual: VisualPreset, portrait: boolean) {
  const previous = visual.layout;
  visual.layout = visual.alternateLayout?.portrait === portrait
    ? structuredClone(visual.alternateLayout.layout)
    : structuredClone(previous);
  visual.alternateLayout = { portrait: !portrait, layout: previous };
}

function cloneVisualPresetForEdit(visual: VisualPreset): VisualPreset {
  const bg = visual.background;
  const background: VisualPreset['background'] =
    bg.kind === 'linear-gradient'
      ? { ...bg, stops: bg.stops.map((s) => ({ ...s })) }
      : bg.kind === 'radial-gradient'
        ? { ...bg, stops: bg.stops.map((s) => ({ ...s })) }
        : { ...bg };
  return {
    ...visual,
    layout: {
      ...visual.layout,
      score: { ...visual.layout.score },
      media: { ...visual.layout.media },
      waterfall: { ...visual.layout.waterfall },
      keyboard: { ...visual.layout.keyboard },
    },
    background,
    score: {
      ...visual.score,
      backplate: { ...visual.score.backplate },
    },
    waterfall: {
      ...visual.waterfall,
      noteGradient: { ...visual.waterfall.noteGradient },
      keyboard: { ...visual.waterfall.keyboard },
      hitLine: { ...visual.waterfall.hitLine },
    },
    particles: {
      ...visual.particles,
      palette: [...visual.particles.palette],
    },
    bloom: { ...visual.bloom },
  };
}

function cloneTrackSettings(tracks: TrackInfo[]): TrackInfo[] {
  return tracks.map((track) => ({
    ...track,
    ...(track.noteGradient ? { noteGradient: { ...track.noteGradient } } : {}),
  }));
}

function cloneProjectForEdit(prev: ProjectDocument): ProjectDocument {
  // Share immutable multi-MB embedded payloads (score, embeddedAudio, embeddedSoundFont,
  // background.bytesBase64 string) by reference instead of deep-cloning them on every edit.
  return {
    ...prev,
    tracks: cloneTrackSettings(prev.tracks),
    voiceTracks: cloneTrackSettings(prev.voiceTracks),
    visual: cloneVisualPresetForEdit(prev.visual),
    audio: { ...prev.audio },
    export: { ...prev.export, fps: { ...prev.export.fps } },
    timing: { ...prev.timing },
    trim: { ...prev.trim },
  };
}

function captureHistoryEntry(s: ProjectStoreState): HistoryEntry {
  return {
    project: s.project,
    soundFontBuffer: s.soundFontBuffer,
    soundFontName: s.soundFontName,
    externalAudioName: s.externalAudioName,
    preparedExternalAudio: s.preparedExternalAudio,
    backgroundImageBytes: s.backgroundImageBytes,
    backgroundImageName: s.backgroundImageName,
  };
}

function needsVerovioRerender(a: ProjectDocument, b: ProjectDocument): boolean {
  return (
    a.visual.score.inverted !== b.visual.score.inverted ||
    a.visual.score.colorHex !== b.visual.score.colorHex ||
    a.visual.score.highlightColorHex !== b.visual.score.highlightColorHex ||
    a.visual.score.preferEncodedSystemBreaks !== b.visual.score.preferEncodedSystemBreaks ||
    (a.export.height > a.export.width) !== (b.export.height > b.export.width)
  );
}

function clampProjectTrimAndCursor(
  next: ProjectDocument,
  timeline: TimelineIR | null,
  currentMicros: number,
): number {
  if (!timeline) return currentMicros;
  const maxUs = resolveCompositionTiming(next, timeline).totalDurationMicros;
  if (next.trim.endMicros !== null && next.trim.endMicros >= maxUs) {
    next.trim.endMicros = null;
  }
  const effectiveEndUs = next.trim.endMicros ?? maxUs;
  if (maxUs > 0 && next.trim.startMicros >= effectiveEndUs) {
    next.trim.startMicros = asCompositionMicros(Math.max(0, effectiveEndUs - 100_000));
  } else if (next.trim.startMicros > maxUs) {
    next.trim.startMicros = asCompositionMicros(0);
  }
  return Math.min(currentMicros, maxUs);
}

function trackMutesDiffer(a: ProjectDocument, b: ProjectDocument): boolean {
  const lhs = getProjectTracks(a);
  const rhs = getProjectTracks(b);
  if (lhs === rhs) return false;
  if (lhs.length !== rhs.length) return true;
  for (let i = 0; i < lhs.length; i++) {
    if (lhs[i]!.id !== rhs[i]!.id || lhs[i]!.muted !== rhs[i]!.muted) return true;
  }
  return false;
}

function resetContinuousEdit(): void {
  continuousEdit = null;
}

export const useProjectStore = create<ProjectStoreState>((set, get) => {
  // Multiple layout controls can move the waterfall start. Restart audio only
  // when the effective lead-in changes, once per drag or preset application.
  const resyncAutoLeadIn = (previous: ProjectDocument) => {
    const { isPlaying, timeline, project, resyncLiveAudio } = get();
    if (!isPlaying || !timeline || !project.timing.autoLeadIn || !previous.timing.autoLeadIn) return;
    if (resolveCompositionTiming(previous, timeline).leadInMicros !== resolveCompositionTiming(project, timeline).leadInMicros) {
      void resyncLiveAudio();
    }
  };

  const restoreHistoryEntry = (
    state: ProjectStoreState,
    target: HistoryEntry,
    nextPast: HistoryEntry[],
    nextFuture: HistoryEntry[],
  ): void => {
    resetContinuousEdit();
    externalAudioSeq++;

    if (target.preparedExternalAudio !== state.preparedExternalAudio) {
      sharedAudioEngine.setPreparedExternalAudio(target.preparedExternalAudio);
    }
    const volumeOrMuteChanged =
      target.project.audio.volume !== state.project.audio.volume ||
      target.project.audio.muted !== state.project.audio.muted;
    if (volumeOrMuteChanged) {
      sharedAudioEngine.setVolumeAndMute(target.project.audio.volume, target.project.audio.muted);
    }
    const synthChanged =
      target.soundFontBuffer !== state.soundFontBuffer ||
      target.soundFontName !== state.soundFontName ||
      target.project.timing.tailSeconds !== state.project.timing.tailSeconds ||
      trackMutesDiffer(state.project, target.project);
    if (synthChanged) {
      sharedAudioEngine.invalidateSynthCache();
    }
    const bgChanged = target.backgroundImageBytes !== state.backgroundImageBytes;
    const timingChanged =
      state.timeline !== null &&
      resolveCompositionTiming(state.project, state.timeline).leadInMicros !==
        resolveCompositionTiming(target.project, state.timeline).leadInMicros;
    const clampedMicros = state.timeline
      ? Math.min(state.currentMicros, resolveCompositionTiming(target.project, state.timeline).totalDurationMicros)
      : state.currentMicros;
    const audioChanged =
      volumeOrMuteChanged ||
      synthChanged ||
      timingChanged ||
      target.preparedExternalAudio !== state.preparedExternalAudio ||
      target.project.audio.source !== state.project.audio.source ||
      target.project.audio.audioOffsetMs !== state.project.audio.audioOffsetMs;

    set((s) => ({
      project: target.project,
      soundFontBuffer: target.soundFontBuffer,
      soundFontName: target.soundFontName,
      externalAudioName: target.externalAudioName,
      preparedExternalAudio: target.preparedExternalAudio,
      backgroundImageBytes: target.backgroundImageBytes,
      backgroundImageName: target.backgroundImageName,
      backgroundBitmapVersion: bgChanged ? s.backgroundBitmapVersion + 1 : s.backgroundBitmapVersion,
      currentMicros: clampedMicros,
      past: nextPast,
      future: nextFuture,
    }));
    if (needsVerovioRerender(state.project, target.project)) {
      void get().rerenderVerovioScore();
    }
    if (state.isPlaying && audioChanged) {
      void get().resyncLiveAudio();
    }
  };

  return {
  project: createDefaultProjectDocument('Untitled Score'),
  isNewProject: true,
  timeline: null,
  scoreAsset: null,
  verovioResult: null,
  scoreLayoutIndex: null,
  scoreError: null,
  audioError: null,
  assetWarnings: [],
  isLoadingScore: false,

  past: [],
  future: [],

  loopEnabled: false,
  isPlaying: false,
  currentMicros: 0,
  previewSeekNonce: 0,

  soundFontBuffer: null,
  soundFontName: null,
  externalAudioName: null,
  preparedExternalAudio: null,
  backgroundImageBytes: null,
  backgroundImageName: null,
  backgroundBitmapVersion: 0,
  scoreBitmapVersion: 0,

  codecReport: null,
  isExporting: false,
  exportProgress: null,
  exportError: null,
  lastExportResult: null,
  exportAbortController: null,

  loadScoreBytes: async (bytes, fileName, filePath) => {
    const loadSeq = ++documentLoadSeq;
    verovioRenderSeq++;
    externalAudioSeq++;
    resetContinuousEdit();
    set({ scoreError: null, assetWarnings: [], isLoadingScore: true });
    try {
      const isMuseScore = /\.mscz$/i.test(fileName);
      const conversion = isMuseScore
        ? await window.fermata.convertMuseScore(bytes)
        : null;
      if (loadSeq !== documentLoadSeq) return;
      const imported = conversion
        ? await importMuseScoreXml(prepareMuseScoreMusicXml(conversion.musicXml), fileName, conversion.midi)
        : await importer.importFromBytes(bytes, fileName, { includeVerovioTimemap: false });
      if (loadSeq !== documentLoadSeq) return;
      const warnings: string[] = [];
      if (conversion) {
        for (const warning of conversion.warnings) warnings.push(localizeDiagnostic(warning));
      }
      for (const warning of imported.warnings) warnings.push(localizeDiagnostic(warning));
      let preparedAudio: Awaited<ReturnType<PlaybackAudioEngine['decodeAudioToPrepared']>> | null = null;
      if (conversion?.audio) {
        try {
          preparedAudio = await sharedAudioEngine.decodeAudioToPrepared(conversion.audio.bytes);
        } catch (err) {
          warnings.push(t('MuseScore audio "{name}" failed to decode: {detail}', {
            name: conversion.audio.fileName,
            detail: localizeDiagnostic((err as Error).message),
          }));
        }
      }
      if (loadSeq !== documentLoadSeq) return;

      const { project: currentProj, soundFontBuffer } = get();
      const audio = { ...currentProj.audio };
      const replaceAudio = isMuseScore || audio.embeddedAudio !== undefined;
      const replaceFont = Boolean(conversion?.soundFont || audio.embeddedSoundFont);
      const nextSoundFont = conversion?.soundFont;
      const nextAudio = preparedAudio ? conversion?.audio : undefined;
      if (replaceAudio) {
        delete audio.externalAudioPath;
        audio.audioOffsetMs = 0;
        audio.embeddedAudio = nextAudio && {
          fileName: nextAudio.fileName,
          bytesBase64: encodeBytesToBase64(nextAudio.bytes),
        };
      }
      if (replaceFont) {
        delete audio.soundFontPath;
        audio.embeddedSoundFont = nextSoundFont && {
          fileName: nextSoundFont.fileName,
          bytesBase64: encodeBytesToBase64(nextSoundFont.bytes),
        };
      }
      if (isMuseScore || (replaceAudio && audio.source === 'external') || (replaceFont && audio.source === 'synth')) {
        audio.source = nextAudio
          ? 'external'
          : nextSoundFont || (!replaceFont && soundFontBuffer)
            ? 'synth'
            : 'silent';
      }
      const rawXml = imported.scoreAsset.rawXml!;
      const nextProj: ProjectDocument = {
        ...currentProj,
        title: imported.timelineIR.title || fileName,
        audio,
        score: conversion
          ? {
              format: 'mscz',
              fileName,
              rawXml,
              ...(conversion.midi ? { midiBase64: encodeBytesToBase64(conversion.midi) } : {}),
              ...(conversion.engraving ? { engraving: conversion.engraving } : {}),
            }
          : {
              format: imported.scoreAsset.format === 'mxl' ? 'mxl' : 'musicxml',
              fileName,
              rawXml,
              ...(filePath ? { sourcePath: filePath } : {}),
            },
        tracks: structuredClone(imported.timelineIR.tracks),
        voiceTracks: currentProj.splitVoices ? cloneTrackSettings(getVoiceTrackLayout(imported.timelineIR).tracks) : [],
        trim: {
          startMicros: asCompositionMicros(0),
          endMicros: null,
        },
      };

      const { renderResult: vrv, layoutIndex } = await renderAndIndexProjectScore(
        rawXml,
        nextProj,
        imported.timelineIR,
      );
      if (loadSeq !== documentLoadSeq) return;

      playActionSeq++;
      sharedAudioEngine.pause();
      sharedAudioEngine.invalidateSynthCache();
      if (replaceAudio) sharedAudioEngine.setPreparedExternalAudio(preparedAudio);
      set((s) => ({
        project: nextProj,
        isNewProject: false,
        timeline: imported.timelineIR,
        scoreAsset: imported.scoreAsset,
        verovioResult: vrv,
        scoreLayoutIndex: layoutIndex,
        ...(replaceAudio
          ? {
              externalAudioName: nextAudio?.fileName ?? null,
              preparedExternalAudio: preparedAudio,
            }
          : {}),
        ...(replaceFont
          ? {
              soundFontBuffer: nextSoundFont ? soundFontArrayBuffer(nextSoundFont.bytes) : null,
              soundFontName: nextSoundFont?.fileName ?? null,
            }
          : {}),
        audioError: null,
        assetWarnings: warnings,
        isLoadingScore: false,
        loopEnabled: false,
        isPlaying: false,
        currentMicros: 0,
        previewSeekNonce: s.previewSeekNonce + 1,
        scoreBitmapVersion: s.scoreBitmapVersion + 1,
        past: [],
        future: [],
      }));
    } catch (err) {
      if (loadSeq !== documentLoadSeq) return;
      set({ scoreError: localizeDiagnostic((err as Error).message, 'Failed to import score'), isLoadingScore: false });
    }
  },

  loadDemoScore: async () => {
    const bytes = new TextEncoder().encode(DEMO_PIANO_MUSICXML);
    await get().loadScoreBytes(bytes, 'Prelude_in_C_Demo.musicxml');
  },

  rerenderVerovioScore: async () => {
    const { scoreAsset, timeline, project } = get();
    if (!scoreAsset?.rawXml || !timeline) return;
    const renderSeq = ++verovioRenderSeq;
    const capturedDocLoadSeq = documentLoadSeq;
    try {
      const nextTimeline = { ...timeline };
      const { renderResult: vrv, layoutIndex } = await renderAndIndexProjectScore(
        scoreAsset.rawXml,
        project,
        nextTimeline,
      );
      if (renderSeq !== verovioRenderSeq || capturedDocLoadSeq !== documentLoadSeq) {
        return;
      }
      set((s) => ({
        timeline: nextTimeline,
        verovioResult: vrv,
        scoreLayoutIndex: layoutIndex,
        scoreBitmapVersion: s.scoreBitmapVersion + 1,
      }));
    } catch (err) {
      if (renderSeq !== verovioRenderSeq || capturedDocLoadSeq !== documentLoadSeq) {
        return;
      }
      set({ scoreError: localizeDiagnostic((err as Error).message, 'Failed to render score') });
    }
  },

  beginContinuousEdit: () => {
    const id = ++nextContinuousEditId;
    continuousEdit = { id, initialProject: get().project, recorded: false };
    return id;
  },

  endContinuousEdit: (editId) => {
    if (!continuousEdit || (editId !== undefined && continuousEdit.id !== editId)) return;
    const { initialProject } = continuousEdit;
    resetContinuousEdit();
    resyncAutoLeadIn(initialProject);
  },

  updateProject: (updater, recordHistory = true) => {
    const state = get();
    const prevEntry = captureHistoryEntry(state);
    const next = cloneProjectForEdit(state.project);
    updater(next);
    const clampedMicros = clampProjectTrimAndCursor(next, state.timeline, state.currentMicros);
    const shouldPushHistory = recordHistory && !continuousEdit?.recorded;
    if (shouldPushHistory && continuousEdit) continuousEdit.recorded = true;
    set((s) => ({
      project: next,
      currentMicros: clampedMicros,
      past: shouldPushHistory ? [...s.past.slice(-(MAX_UNDO_HISTORY - 1)), prevEntry] : s.past,
      future: shouldPushHistory ? [] : s.future,
    }));
    if (!continuousEdit) resyncAutoLeadIn(state.project);
  },

  setProjectDocument: async (doc) => {
    const loadSeq = ++documentLoadSeq;
    verovioRenderSeq++;
    externalAudioSeq++;
    resetContinuousEdit();
    set({ scoreError: null, isLoadingScore: true });
    try {
      let imported: Awaited<ReturnType<MusicXmlImporter['importFromBytes']>> | null = null;
      let vrv: VerovioRenderResult | null = null;
      let layoutIndex: ScoreLayoutIndex | null = null;
      const warnings: string[] = [];

      if (doc.score) {
        if (doc.score.format === 'mscz') {
          let midi: Uint8Array | undefined;
          if (doc.score.midiBase64) {
            try {
              midi = decodeBase64ToBytes(doc.score.midiBase64);
            } catch {
              warnings.push(t('The saved MuseScore MIDI could not be read. Using MusicXML playback data.'));
            }
          }
          imported = await importMuseScoreXml(doc.score.rawXml, doc.score.fileName, midi);
        } else if ('rawXml' in doc.score && typeof doc.score.rawXml === 'string' && doc.score.rawXml.length > 0) {
          const sourceFmt = doc.score.format === 'mxl' ? 'mxl' : 'musicxml';
          imported = await importer.importFromXmlString(
            doc.score.rawXml,
            doc.score.fileName,
            { includeVerovioTimemap: false },
            sourceFmt,
          );
        } else if ('sourcePath' in doc.score && doc.score.sourcePath) {
          const scoreFile = await window.fermata?.readAuthorizedFile(doc.score.sourcePath);
          if (loadSeq !== documentLoadSeq) return;
          if (!scoreFile || !scoreFile.ok) {
            throw new Error(scoreFile
              ? localizeDiagnostic(scoreFile.error)
              : t('Unable to read score file: {name}', { name: doc.score.fileName }));
          }
          imported = await importer.importFromBytes(new Uint8Array(scoreFile.bytes), doc.score.fileName, {
            includeVerovioTimemap: false,
          });
        } else if ('bytesBase64' in doc.score && doc.score.bytesBase64) {
          imported = await importer.importFromBytes(
            decodeBase64ToBytes(doc.score.bytesBase64),
            doc.score.fileName,
            { includeVerovioTimemap: false },
          );
        }
        if (loadSeq !== documentLoadSeq) return;

        if (imported?.scoreAsset.rawXml) {
          const rendered = await renderAndIndexProjectScore(
            imported.scoreAsset.rawXml,
            doc,
            imported.timelineIR,
          );
          if (loadSeq !== documentLoadSeq) return;
          for (const warning of imported.warnings) warnings.push(localizeDiagnostic(warning));
          vrv = rendered.renderResult;
          layoutIndex = rendered.layoutIndex;
        }
      }

      // Prepare referenced assets into locals without mutating live playback/store until commit
      let nextSoundFontBuffer: ArrayBuffer | null = null;
      let nextSoundFontName: string | null = null;
      let nextExternalAudioName: string | null = null;
      let preparedExternalAudio: Awaited<ReturnType<PlaybackAudioEngine['decodeAudioToPrepared']>> | null = null;
      let nextBgBytes: Uint8Array | null = null;
      let nextBgName: string | null = null;

      if (doc.audio.embeddedSoundFont) {
        const asset = doc.audio.embeddedSoundFont;
        try {
          nextSoundFontBuffer = decodeBase64ToBytes(asset.bytesBase64).buffer;
          nextSoundFontName = asset.fileName;
        } catch (err) {
          warnings.push(t('Embedded SoundFont "{name}" could not be read: {detail}', {
            name: asset.fileName,
            detail: localizeDiagnostic((err as Error).message),
          }));
        }
      } else if (doc.audio.soundFontPath) {
        const res = await window.fermata?.readAuthorizedFile(doc.audio.soundFontPath);
        if (loadSeq !== documentLoadSeq) return;
        if (res && res.ok) {
          nextSoundFontBuffer = soundFontArrayBuffer(res.bytes);
          nextSoundFontName = res.fileName;
        } else {
          warnings.push(t('SoundFont "{path}" could not be reloaded ({detail}).', {
            path: doc.audio.soundFontPath,
            detail: res ? localizeDiagnostic(res.error) : t('missing'),
          }));
        }
      }

      if (doc.audio.embeddedAudio) {
        const asset = doc.audio.embeddedAudio;
        try {
          preparedExternalAudio = await sharedAudioEngine.decodeAudioToPrepared(decodeBase64ToBytes(asset.bytesBase64));
          if (loadSeq !== documentLoadSeq) return;
          nextExternalAudioName = asset.fileName;
        } catch (err) {
          warnings.push(t('Embedded audio "{name}" failed to decode: {detail}', {
            name: asset.fileName,
            detail: localizeDiagnostic((err as Error).message),
          }));
        }
      } else if (doc.audio.externalAudioPath) {
        const res = await window.fermata?.readAuthorizedFile(doc.audio.externalAudioPath);
        if (loadSeq !== documentLoadSeq) return;
        if (res && res.ok) {
          try {
            preparedExternalAudio = await sharedAudioEngine.decodeAudioToPrepared(new Uint8Array(res.bytes));
            if (loadSeq !== documentLoadSeq) return;
            nextExternalAudioName = res.fileName;
          } catch (err) {
            if (loadSeq !== documentLoadSeq) return;
            warnings.push(t('External audio "{path}" failed to decode: {detail}', {
              path: doc.audio.externalAudioPath,
              detail: localizeDiagnostic((err as Error).message),
            }));
          }
        } else {
          warnings.push(t('External audio "{path}" could not be reloaded ({detail}).', {
            path: doc.audio.externalAudioPath,
            detail: res ? localizeDiagnostic(res.error) : t('missing'),
          }));
        }
      }

      if (doc.visual.background.kind === 'image') {
        if (doc.visual.background.bytesBase64) {
          try {
            nextBgBytes = decodeBase64ToBytes(doc.visual.background.bytesBase64);
            nextBgName = doc.visual.background.sourcePath || 'Background image';
          } catch (err) {
            warnings.push(t('Embedded background image failed to decode: {detail}', {
              detail: localizeDiagnostic((err as Error).message),
            }));
          }
        } else if (doc.visual.background.sourcePath) {
          const res = await window.fermata?.readAuthorizedFile(doc.visual.background.sourcePath);
          if (loadSeq !== documentLoadSeq) return;
          if (res && res.ok) {
            nextBgBytes = new Uint8Array(res.bytes);
            nextBgName = res.fileName;
          } else {
            warnings.push(t('Background image "{path}" could not be reloaded ({detail}).', {
              path: doc.visual.background.sourcePath,
              detail: res ? localizeDiagnostic(res.error) : t('missing'),
            }));
          }
        }
      }

      if (loadSeq !== documentLoadSeq) return;

      const nextDoc: ProjectDocument = {
        ...doc,
        tracks:
          doc.tracks.length > 0
            ? doc.tracks
            : imported
              ? structuredClone(imported.timelineIR.tracks)
              : [],
        voiceTracks: doc.splitVoices && doc.voiceTracks.length === 0 && imported
          ? cloneTrackSettings(getVoiceTrackLayout(imported.timelineIR).tracks)
          : doc.voiceTracks,
      };

      // Atomically replace audio engine state and store state only when this request is still current
      playActionSeq++;
      sharedAudioEngine.pause();
      sharedAudioEngine.invalidateSynthCache();
      sharedAudioEngine.setPreparedExternalAudio(preparedExternalAudio);

      set((s) => ({
        project: nextDoc,
        isNewProject: false,
        timeline: imported ? imported.timelineIR : null,
        scoreAsset: imported ? imported.scoreAsset : null,
        verovioResult: vrv,
        scoreLayoutIndex: layoutIndex,
        soundFontBuffer: nextSoundFontBuffer,
        soundFontName: nextSoundFontName,
        externalAudioName: nextExternalAudioName,
        preparedExternalAudio,
        backgroundImageBytes: nextBgBytes,
        backgroundImageName: nextBgName,
        scoreError: null,
        audioError: null,
        assetWarnings: warnings,
        isLoadingScore: false,
        loopEnabled: false,
        isPlaying: false,
        past: [],
        future: [],
        currentMicros: Math.min(
          doc.trim.startMicros,
          imported ? resolveCompositionTiming(nextDoc, imported.timelineIR).totalDurationMicros : 0,
        ),
        scoreBitmapVersion: s.scoreBitmapVersion + 1,
        backgroundBitmapVersion: s.backgroundBitmapVersion + 1,
        previewSeekNonce: s.previewSeekNonce + 1,
      }));
    } catch (err) {
      if (loadSeq !== documentLoadSeq) return;
      set({
        scoreError: t('Failed to open project: {detail}', { detail: localizeDiagnostic((err as Error).message) }),
        isLoadingScore: false,
      });
    }
  },

  applyVisualPreset: (preset) => {
    get().updateProject((draft) => {
      draft.visual = structuredClone(preset);
      const portrait = draft.export.height > draft.export.width;
      if (draft.visual.alternateLayout?.portrait === portrait) switchLayout(draft.visual, portrait);
      clampKeyboardOffsets(draft.visual.layout, draft.export.width, draft.export.height);
    });
    void get().rerenderVerovioScore();
  },

  resetVisualDefaults: () => {
    get().updateProject((draft) => {
      draft.visual = createDefaultVisualPreset();
    });
    void get().rerenderVerovioScore();
  },

  undo: () => {
    const state = get();
    if (state.past.length === 0) return;
    const target = state.past[state.past.length - 1]!;
    const currentEntry = captureHistoryEntry(state);
    restoreHistoryEntry(state, target, state.past.slice(0, -1), [currentEntry, ...state.future]);
  },

  redo: () => {
    const state = get();
    if (state.future.length === 0) return;
    const target = state.future[0]!;
    const currentEntry = captureHistoryEntry(state);
    restoreHistoryEntry(state, target, [...state.past, currentEntry], state.future.slice(1));
  },

  setSplitVoices: (split) => {
    const { project, timeline } = get();
    if (!timeline || project.splitVoices === split) return;
    get().updateProject((draft) => {
      draft.splitVoices = split;
      if (split && draft.voiceTracks.length === 0) {
        draft.voiceTracks = cloneTrackSettings(getVoiceTrackLayout(timeline).tracks);
      }
    });
    if (project.audio.source === 'synth') {
      sharedAudioEngine.invalidateSynthCache();
      void get().resyncLiveAudio();
    }
  },

  toggleTrackVisible: (trackId) => {
    get().updateProject((draft) => {
      const tr = getProjectTracks(draft).find((t) => t.id === trackId);
      if (tr) tr.visible = !tr.visible;
    });
  },

  toggleTrackMuted: (trackId) => {
    get().updateProject((draft) => {
      const tr = getProjectTracks(draft).find((t) => t.id === trackId);
      if (tr) tr.muted = !tr.muted;
    });
    sharedAudioEngine.invalidateSynthCache();
    void get().resyncLiveAudio();
  },

  setTrackColor: (trackId, colorHex) => {
    get().updateProject((draft) => {
      const tr = getProjectTracks(draft).find((t) => t.id === trackId);
      if (tr) tr.colorHex = colorHex;
    });
  },

  setTrackNoteGradientStyle: (trackId, style) => {
    get().updateProject((draft) => {
      const tr = getProjectTracks(draft).find((t) => t.id === trackId);
      if (!tr) return;
      if (style === 'custom') {
        if (tr.noteGradient?.style === 'custom') return;
        tr.noteGradient = createCustomGradientFromTrack(
          tr.colorHex,
          tr.noteGradient ?? draft.visual.waterfall.noteGradient,
        );
        return;
      }
      const existing = tr.noteGradient ?? draft.visual.waterfall.noteGradient;
      tr.noteGradient = {
        style,
        topColorHex: existing.topColorHex,
        bottomColorHex: existing.bottomColorHex,
      };
    });
  },

  setTrackNoteGradientColor: (trackId, edge, colorHex) => {
    get().updateProject((draft) => {
      const tr = getProjectTracks(draft).find((t) => t.id === trackId);
      if (!tr) return;
      if (!tr.noteGradient || tr.noteGradient.style !== 'custom') {
        tr.noteGradient = createCustomGradientFromTrack(
          tr.colorHex,
          tr.noteGradient ?? draft.visual.waterfall.noteGradient,
        );
      }
      if (edge === 'top') {
        tr.noteGradient.topColorHex = colorHex;
      } else {
        tr.noteGradient.bottomColorHex = colorHex;
      }
    });
  },

  setAspectRatioPreset: (aspect, resTier) => {
    const current = get().project.export;
    const wasPortrait = current.height > current.width;
    if (!resTier && wasPortrait === (aspect === '9:16')) return;
    // The toolbar only changes orientation. Portrait has no 1440p preset.
    const shortEdge = resTier
      ? { '1080p': 1080, '1440p': 1440, '4K': 2160 }[resTier]
      : Math.min(current.width, current.height);
    const presets = RESOLUTION_PRESETS.filter((preset) => preset.aspectRatio === aspect);
    const { width, height } = presets.find((preset) => Math.min(preset.width, preset.height) === shortEdge)
      ?? presets[0]!;
    if (current.width === width && current.height === height) return;
    get().updateProject((draft) => {
      if (wasPortrait !== (height > width)) switchLayout(draft.visual, height > width);
      draft.export.width = width;
      draft.export.height = height;
      if (current.width !== height || current.height !== width) {
        draft.export.videoBitrate = recommendVideoBitrate(draft.export);
      }
      clampKeyboardOffsets(draft.visual.layout, width, height);
    });
    if ((height > width) !== wasPortrait) {
      void get().rerenderVerovioScore();
    }
  },

  setFpsPreset: (fps) => {
    if (rationalToNumber(get().project.export.fps) === fps) return;
    get().updateProject((draft) => {
      draft.export.fps = fps === 30 ? { ...FPS_30 } : { ...FPS_60 };
      draft.export.videoBitrate = recommendVideoBitrate(draft.export);
    });
  },

  setExportFormat: (key) => {
    const format = EXPORT_FORMATS[key];
    const current = get().project.export;
    if (current.container === format.container && current.videoCodec === format.videoCodec) return;
    get().updateProject((draft) => {
      draft.export = { ...draft.export, ...format };
      draft.export.videoBitrate = recommendVideoBitrate(draft.export);
    });
  },

  loadSoundFontBytes: (bytes, name, filePath) => {
    resetContinuousEdit();
    sharedAudioEngine.invalidateSynthCache();
    const nextBuf = soundFontArrayBuffer(bytes);
    set((s) => {
      const prevEntry = captureHistoryEntry(s);
      const next = cloneProjectForEdit(s.project);
      next.audio.soundFontPath = filePath ?? name;
      delete next.audio.embeddedSoundFont;
      next.audio.source = 'synth';
      return {
        project: next,
        soundFontBuffer: nextBuf,
        soundFontName: name,
        audioError: null,
        past: [...s.past.slice(-(MAX_UNDO_HISTORY - 1)), prevEntry],
        future: [],
      };
    });
    void get().resyncLiveAudio();
  },

  clearSoundFont: () => {
    resetContinuousEdit();
    sharedAudioEngine.invalidateSynthCache();
    set((s) => {
      const prevEntry = captureHistoryEntry(s);
      const next = cloneProjectForEdit(s.project);
      next.audio.soundFontPath = undefined;
      delete next.audio.embeddedSoundFont;
      if (next.audio.source === 'synth') {
        next.audio.source = s.externalAudioName ? 'external' : 'silent';
      }
      return {
        project: next,
        soundFontBuffer: null,
        soundFontName: null,
        audioError: null,
        past: [...s.past.slice(-(MAX_UNDO_HISTORY - 1)), prevEntry],
        future: [],
      };
    });
    void get().resyncLiveAudio();
  },

  loadExternalAudioBytes: async (bytes, name, filePath) => {
    const reqSeq = ++externalAudioSeq;
    const capturedDocLoadSeq = documentLoadSeq;
    try {
      const prepared = await sharedAudioEngine.decodeAudioToPrepared(bytes);
      if (reqSeq !== externalAudioSeq || capturedDocLoadSeq !== documentLoadSeq) return;
      resetContinuousEdit();
      sharedAudioEngine.setPreparedExternalAudio(prepared);
      set((s) => {
        const prevEntry = captureHistoryEntry(s);
        const next = cloneProjectForEdit(s.project);
        next.audio.externalAudioPath = filePath ?? name;
        delete next.audio.embeddedAudio;
        next.audio.source = 'external';
        return {
          project: next,
          externalAudioName: name,
          preparedExternalAudio: prepared,
          audioError: null,
          past: [...s.past.slice(-(MAX_UNDO_HISTORY - 1)), prevEntry],
          future: [],
        };
      });
      await get().resyncLiveAudio();
    } catch (err) {
      if (reqSeq !== externalAudioSeq || capturedDocLoadSeq !== documentLoadSeq) return;
      set({ audioError: t('Failed to decode external audio: {detail}', { detail: localizeDiagnostic((err as Error).message) }) });
    }
  },

  loadBackgroundImageBytes: (bytes, name, filePath) => {
    resetContinuousEdit();
    set((s) => {
      const prevEntry = captureHistoryEntry(s);
      const next = cloneProjectForEdit(s.project);
      const previous = next.visual.background;
      next.visual.background = {
        kind: 'image',
        sourcePath: filePath || name,
        ...(filePath ? {} : { bytesBase64: encodeBytesToBase64(bytes) }),
        fit: previous.kind === 'image' ? previous.fit : 'cover',
        colorHex: previous.kind === 'image' ? previous.colorHex : DEFAULT_MEDIA_BACKGROUND_COLOR,
        opacity: previous.kind === 'image' ? previous.opacity : DEFAULT_MEDIA_BACKGROUND_OPACITY,
        blurPx: previous.kind === 'image' ? previous.blurPx : 0,
      };
      return {
        project: next,
        backgroundImageBytes: bytes,
        backgroundImageName: name,
        backgroundBitmapVersion: s.backgroundBitmapVersion + 1,
        past: [...s.past.slice(-(MAX_UNDO_HISTORY - 1)), prevEntry],
        future: [],
      };
    });
  },

  resyncLiveAudio: async () => {
    const { isPlaying, timeline, project, soundFontBuffer, soundFontName } = get();
    if (!isPlaying || !timeline) return;
    const effective = resolveProjectTimeline(project, timeline);

    const reqSeq = ++playActionSeq;
    const currentPos = sharedAudioEngine.pause();
    const timing = resolveCompositionTiming(project, effective);
    set({ currentMicros: currentPos, audioError: null });
    try {
      await sharedAudioEngine.play({
        startCompMicros: currentPos,
        audioConfig: project.audio,
        timeline: effective,
        soundBankBuffer: soundFontBuffer ?? undefined,
        synthCacheKey: computeSynthCacheKey(project, soundFontName ?? 'none'),
        leadInMicros: timing.leadInMicros,
        tailSeconds: timing.tailMicros / 1_000_000,
      });
    } catch (err) {
      if (reqSeq !== playActionSeq) return;
      sharedAudioEngine.pause();
      set({
        isPlaying: false,
        audioError: t('Audio engine error: {detail}', { detail: localizeDiagnostic((err as Error).message) }),
      });
    }
  },

  togglePlay: async () => {
    const { isPlaying, timeline, project, currentMicros, soundFontBuffer, soundFontName } = get();
    if (!timeline) return;

    if (isPlaying) {
      playActionSeq++;
      const stoppedAt = sharedAudioEngine.pause();
      set({ isPlaying: false, currentMicros: stoppedAt });
      return;
    }
    const effective = resolveProjectTimeline(project, timeline);

    const reqSeq = ++playActionSeq;
    const timing = resolveCompositionTiming(project, effective);
    const startUs = get().loopEnabled
      ? (currentMicros < project.trim.startMicros || currentMicros >= (project.trim.endMicros ?? timing.totalDurationMicros)
        ? project.trim.startMicros : currentMicros)
      : currentMicros >= timing.totalDurationMicros ? 0 : currentMicros;
    set({ isPlaying: true, currentMicros: startUs, audioError: null });
    try {
      await sharedAudioEngine.play({
        startCompMicros: startUs,
        audioConfig: project.audio,
        timeline: effective,
        soundBankBuffer: soundFontBuffer ?? undefined,
        synthCacheKey: computeSynthCacheKey(project, soundFontName ?? 'none'),
        leadInMicros: timing.leadInMicros,
        tailSeconds: timing.tailMicros / 1_000_000,
      });
    } catch (err) {
      if (reqSeq !== playActionSeq) return;
      sharedAudioEngine.pause();
      set({
        isPlaying: false,
        currentMicros: startUs,
        audioError: t('Audio playback failed: {detail}', { detail: localizeDiagnostic((err as Error).message) }),
      });
    }
  },

  pausePlayback: () => {
    if (!get().isPlaying) return;
    playActionSeq++;
    const pos = sharedAudioEngine.pause();
    set({ isPlaying: false, currentMicros: pos });
  },

  seekToMicros: (micros) => {
    const { isPlaying, timeline, project } = get();
    const maxUs = resolveCompositionTiming(project, timeline).totalDurationMicros;
    const clamped = Math.max(0, Math.min(maxUs, Math.round(micros)));
    if (isPlaying) {
      playActionSeq++;
      sharedAudioEngine.pause();
      set((s) => ({
        isPlaying: false,
        currentMicros: clamped,
        previewSeekNonce: s.previewSeekNonce + 1,
      }));
      void get().togglePlay();
    } else {
      set((s) => ({
        currentMicros: clamped,
        previewSeekNonce: s.previewSeekNonce + 1,
      }));
    }
  },

  syncPlaybackMicros: (micros) => {
    set({ currentMicros: micros });
  },

  probeCodecs: async () => {
    const report = await runCodecProbe();
    set({ codecReport: report });
  },

  startExport: async (targetPath, overrideFrameCount) => {
    const {
      project,
      timeline,
      scoreAsset,
      soundFontBuffer,
      backgroundImageBytes,
      isExporting,
    } = get();
    if (!timeline || isExporting) return null;

    get().pausePlayback();
    const controller = new AbortController();
    set({
      isExporting: true,
      exportProgress: null,
      exportError: null,
      lastExportResult: null,
      exportAbortController: controller,
    });

    try {
      const result = await runFrozenExport({
        project,
        timeline,
        rawScoreXml: scoreAsset?.rawXml,
        targetPath,
        soundBankBuffer: soundFontBuffer ?? undefined,
        externalPcm: sharedAudioEngine.getExternalPcm(),
        backgroundImageBytes: backgroundImageBytes ?? undefined,
        overrideFrameCount,
        signal: controller.signal,
        onProgress: (progress) => set({ exportProgress: progress }),
      });
      set({
        isExporting: false,
        lastExportResult: result,
        exportAbortController: null,
      });
      return result;
    } catch (err) {
      const msg = (err as Error).name === 'AbortError'
        ? t('Export canceled')
        : localizeDiagnostic((err as Error).message, 'Failed to export');
      set({
        isExporting: false,
        exportError: msg,
        exportAbortController: null,
      });
      return null;
    }
  },

  cancelExport: () => {
    get().exportAbortController?.abort();
  },
  };
});
