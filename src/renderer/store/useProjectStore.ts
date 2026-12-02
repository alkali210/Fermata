import { create } from 'zustand';
import type { ScoreAsset } from '@core/interfaces/scoreImporter';
import type { ExportProgress, ExportResult } from '@core/interfaces/videoExporter';
import { stripScoreExtension } from '@core/model/filename';
import {
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  type ProjectDocument,
  type VisualPreset,
} from '@core/model/project';
import type { TimelineIR } from '@core/model/timeline';
import { resolveCompositionTiming } from '@core/model/timing';
import { asCompositionMicros } from '@core/time/clock';
import { FPS_30, FPS_60 } from '@core/time/rational';
import { PlaybackAudioEngine } from '@engines/audio/playbackEngine';
import { runCodecProbe, type CodecProbeReport } from '@engines/export/codecProbe';
import { runFrozenExport } from '@engines/export/exportCoordinator';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import {
  applyMuseScorePerformance,
  prepareMuseScoreMusicXml,
  syncMuseScoreTimemap,
} from '@engines/score/museScorePerformance';
import { buildScoreLayoutIndex, type ScoreLayoutIndex } from '@engines/score/scoreFollower';
import { renderProjectScore, type VerovioRenderResult } from '@engines/score/verovioEngine';
import { DEMO_PIANO_MUSICXML } from '../demo/demoScore';
import { localizeDiagnostic, t } from '../locale';

const MAX_UNDO_HISTORY = 50;
const importer = new MusicXmlImporter();
export const sharedAudioEngine = new PlaybackAudioEngine();

let playActionSeq = 0;
let documentLoadSeq = 0;
let verovioRenderSeq = 0;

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

  past: ProjectDocument[];
  future: ProjectDocument[];

  isPlaying: boolean;
  currentMicros: number;
  previewSeekNonce: number;

  soundFontBuffer: ArrayBuffer | null;
  soundFontName: string | null;
  externalAudioName: string | null;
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
  setProjectDocument: (doc: ProjectDocument) => Promise<void>;
  applyVisualPreset: (preset: VisualPreset) => void;
  resetVisualDefaults: () => void;
  undo: () => void;
  redo: () => void;

  toggleTrackVisible: (trackId: string) => void;
  toggleTrackMuted: (trackId: string) => void;
  setTrackColor: (trackId: string, colorHex: string) => void;

  setAspectRatioPreset: (aspect: '16:9' | '9:16', resTier?: '1080p' | '1440p' | '4K') => void;
  setFpsPreset: (fps: 30 | 60) => void;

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

function updateScoreTimemap(asset: ScoreAsset, timeline: TimelineIR, rendered: VerovioRenderResult): void {
  if (asset.format === 'mscz') {
    syncMuseScoreTimemap(timeline, rendered);
  } else {
    timeline.timemap = rendered.timemap.map(({ tstamp, on, off }) => ({
      tstampMs: tstamp,
      onIds: on ?? [],
      offIds: off ?? [],
    }));
  }
}

function getEffectiveTimeline(timeline: TimelineIR | null, project: ProjectDocument): TimelineIR | null {
  if (!timeline) return null;
  if (project.tracks.length === 0) return timeline;
  return { ...timeline, tracks: project.tracks };
}

function computeSynthCacheKey(project: ProjectDocument, sfName: string): string {
  const muteKey = project.tracks.map((t) => `${t.id}:${t.muted ? 1 : 0}`).join(',');
  const tailTenths = Math.round(Math.max(0.6, Math.min(5, project.timing.tailSeconds)) * 10);
  return `${project.title}|${sfName}|${muteKey}|t${tailTenths}`;
}

export const useProjectStore = create<ProjectStoreState>((set, get) => ({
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

  isPlaying: false,
  currentMicros: 0,
  previewSeekNonce: 0,

  soundFontBuffer: null,
  soundFontName: null,
  externalAudioName: null,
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
            }
          : {
              format: imported.scoreAsset.format === 'mxl' ? 'mxl' : 'musicxml',
              fileName,
              rawXml,
              ...(filePath ? { sourcePath: filePath } : {}),
            },
        tracks: structuredClone(imported.timelineIR.tracks),
        trim: {
          startMicros: asCompositionMicros(0),
          endMicros: null,
        },
      };

      const vrv = await renderProjectScore(rawXml, nextProj);
      if (loadSeq !== documentLoadSeq) return;
      updateScoreTimemap(imported.scoreAsset, imported.timelineIR, vrv);
      const layoutIndex = buildScoreLayoutIndex(vrv);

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
        ...(replaceAudio ? { externalAudioName: nextAudio?.fileName ?? null } : {}),
        ...(replaceFont
          ? {
              soundFontBuffer: nextSoundFont ? soundFontArrayBuffer(nextSoundFont.bytes) : null,
              soundFontName: nextSoundFont?.fileName ?? null,
            }
          : {}),
        audioError: null,
        assetWarnings: warnings,
        isLoadingScore: false,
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
      const vrv = await renderProjectScore(scoreAsset.rawXml, project);
      if (renderSeq !== verovioRenderSeq || capturedDocLoadSeq !== documentLoadSeq) {
        return;
      }
      const nextTimeline = { ...timeline };
      updateScoreTimemap(scoreAsset, nextTimeline, vrv);
      const layoutIndex = buildScoreLayoutIndex(vrv);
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

  updateProject: (updater, recordHistory = true) => {
    const prev = get().project;
    const next = structuredClone(prev);
    updater(next);
    set((s) => ({
      project: next,
      past: recordHistory ? [...s.past.slice(-(MAX_UNDO_HISTORY - 1)), prev] : s.past,
      future: recordHistory ? [] : s.future,
    }));
  },

  setProjectDocument: async (doc) => {
    const loadSeq = ++documentLoadSeq;
    verovioRenderSeq++;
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
          vrv = await renderProjectScore(imported.scoreAsset.rawXml, doc);
          if (loadSeq !== documentLoadSeq) return;
          for (const warning of imported.warnings) warnings.push(localizeDiagnostic(warning));
          updateScoreTimemap(imported.scoreAsset, imported.timelineIR, vrv);
          layoutIndex = buildScoreLayoutIndex(vrv);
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
        backgroundImageBytes: nextBgBytes,
        backgroundImageName: nextBgName,
        scoreError: null,
        audioError: null,
        assetWarnings: warnings,
        isLoadingScore: false,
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
    const { past, project, future } = get();
    if (past.length === 0) return;
    const previous = past[past.length - 1]!;
    set({
      project: previous,
      past: past.slice(0, -1),
      future: [project, ...future],
    });
    void get().rerenderVerovioScore();
  },

  redo: () => {
    const { past, project, future } = get();
    if (future.length === 0) return;
    const next = future[0]!;
    set({
      project: next,
      past: [...past, project],
      future: future.slice(1),
    });
    void get().rerenderVerovioScore();
  },

  toggleTrackVisible: (trackId) => {
    get().updateProject((draft) => {
      const tr = draft.tracks.find((t) => t.id === trackId);
      if (tr) tr.visible = !tr.visible;
    });
  },

  toggleTrackMuted: (trackId) => {
    get().updateProject((draft) => {
      const tr = draft.tracks.find((t) => t.id === trackId);
      if (tr) tr.muted = !tr.muted;
    });
    sharedAudioEngine.invalidateSynthCache();
    void get().resyncLiveAudio();
  },

  setTrackColor: (trackId, colorHex) => {
    get().updateProject((draft) => {
      const tr = draft.tracks.find((t) => t.id === trackId);
      if (tr) tr.colorHex = colorHex;
    });
  },

  setAspectRatioPreset: (aspect, resTier = '1080p') => {
    const prevProj = get().project;
    const wasPortrait = prevProj.export.height > prevProj.export.width;
    const dims =
      aspect === '16:9'
        ? resTier === '4K'
          ? { w: 3840, h: 2160, br: 42_000_000 }
          : resTier === '1440p'
            ? { w: 2560, h: 1440, br: 24_000_000 }
            : { w: 1920, h: 1080, br: 14_000_000 }
        : resTier === '4K'
          ? { w: 2160, h: 3840, br: 42_000_000 }
          : { w: 1080, h: 1920, br: 14_000_000 };
    get().updateProject((draft) => {
      draft.export.width = dims.w;
      draft.export.height = dims.h;
      draft.export.videoBitrate = dims.br;
    });
    const isNowPortrait = dims.h > dims.w;
    if (isNowPortrait !== wasPortrait) {
      void get().rerenderVerovioScore();
    }
    if (get().isPlaying && get().project.timing.autoLeadIn) {
      void get().resyncLiveAudio();
    }
  },

  setFpsPreset: (fps) => {
    get().updateProject((draft) => {
      draft.export.fps = fps === 30 ? { ...FPS_30 } : { ...FPS_60 };
    });
  },

  loadSoundFontBytes: (bytes, name, filePath) => {
    sharedAudioEngine.invalidateSynthCache();
    set({
      soundFontBuffer: soundFontArrayBuffer(bytes),
      soundFontName: name,
      audioError: null,
    });
    get().updateProject((draft) => {
      draft.audio.soundFontPath = filePath ?? name;
      delete draft.audio.embeddedSoundFont;
      draft.audio.source = 'synth';
    });
    void get().resyncLiveAudio();
  },

  clearSoundFont: () => {
    sharedAudioEngine.invalidateSynthCache();
    set({
      soundFontBuffer: null,
      soundFontName: null,
      audioError: null,
    });
    get().updateProject((draft) => {
      draft.audio.soundFontPath = undefined;
      delete draft.audio.embeddedSoundFont;
      if (draft.audio.source === 'synth') {
        draft.audio.source = get().externalAudioName ? 'external' : 'silent';
      }
    });
    void get().resyncLiveAudio();
  },

  loadExternalAudioBytes: async (bytes, name, filePath) => {
    try {
      await sharedAudioEngine.decodeExternalAudio(bytes);
      set({ externalAudioName: name, audioError: null });
      get().updateProject((draft) => {
        draft.audio.externalAudioPath = filePath ?? name;
        delete draft.audio.embeddedAudio;
        draft.audio.source = 'external';
      });
      await get().resyncLiveAudio();
    } catch (err) {
      set({ audioError: t('Failed to decode external audio: {detail}', { detail: localizeDiagnostic((err as Error).message) }) });
    }
  },

  loadBackgroundImageBytes: (bytes, name, filePath) => {
    set((s) => ({
      backgroundImageBytes: bytes,
      backgroundImageName: name,
      backgroundBitmapVersion: s.backgroundBitmapVersion + 1,
    }));
    get().updateProject((draft) => {
      draft.visual.background = {
        kind: 'image',
        sourcePath: filePath || name,
        ...(filePath ? {} : { bytesBase64: encodeBytesToBase64(bytes) }),
        fit: 'cover',
        dimOpacity: 0.35,
        blurPx: 0,
      };
    });
  },

  resyncLiveAudio: async () => {
    const { isPlaying, timeline, project, soundFontBuffer, soundFontName } = get();
    if (!isPlaying) return;
    const effective = getEffectiveTimeline(timeline, project);
    if (!effective) return;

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
    const effective = getEffectiveTimeline(timeline, project);
    if (!effective) return;

    if (isPlaying) {
      playActionSeq++;
      const stoppedAt = sharedAudioEngine.pause();
      set({ isPlaying: false, currentMicros: stoppedAt });
      return;
    }

    const reqSeq = ++playActionSeq;
    const timing = resolveCompositionTiming(project, effective);
    const startUs = currentMicros >= timing.totalDurationMicros ? 0 : currentMicros;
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
    const effective = getEffectiveTimeline(timeline, project);
    if (!effective || isExporting) return null;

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
        timeline: effective,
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
}));
