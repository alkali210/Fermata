import { create } from 'zustand';
import type { ScoreAsset } from '@core/interfaces/scoreImporter';
import type { ExportProgress, ExportResult } from '@core/interfaces/videoExporter';
import {
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  type ProjectDocument,
  type VisualPreset,
} from '@core/model/project';
import type { TimelineIR } from '@core/model/timeline';
import { asCompositionMicros } from '@core/time/clock';
import { FPS_30, FPS_60 } from '@core/time/rational';
import { PlaybackAudioEngine } from '@engines/audio/playbackEngine';
import { runCodecProbe, type CodecProbeReport } from '@engines/export/codecProbe';
import { runFrozenExport } from '@engines/export/exportCoordinator';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import { buildScoreLayoutIndex, type ScoreLayoutIndex } from '@engines/score/scoreFollower';
import { renderScoreWithVerovio, type VerovioRenderResult } from '@engines/score/verovioEngine';
import { DEMO_PIANO_MUSICXML } from '../demo/demoScore';

const MAX_UNDO_HISTORY = 50;
const importer = new MusicXmlImporter();
export const sharedAudioEngine = new PlaybackAudioEngine();

export interface ProjectStoreState {
  project: ProjectDocument;
  timeline: TimelineIR | null;
  scoreAsset: ScoreAsset | null;
  verovioResult: VerovioRenderResult | null;
  scoreLayoutIndex: ScoreLayoutIndex | null;
  scoreError: string | null;

  past: ProjectDocument[];
  future: ProjectDocument[];

  isPlaying: boolean;
  currentMicros: number;
  previewSeekNonce: number;

  soundFontBuffer: ArrayBuffer | null;
  soundFontName: string;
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

  loadScoreBytes: (bytes: Uint8Array, fileName: string) => Promise<void>;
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

  loadSoundFontBytes: (bytes: Uint8Array, name: string) => void;
  loadExternalAudioBytes: (bytes: Uint8Array, name: string) => Promise<void>;
  loadBackgroundImageBytes: (bytes: Uint8Array, name: string) => void;

  togglePlay: () => Promise<void>;
  pausePlayback: () => void;
  seekToMicros: (micros: number) => void;
  syncPlaybackMicros: (micros: number) => void;

  probeCodecs: () => Promise<void>;
  startExport: (targetPath: string, overrideFrameCount?: number) => Promise<ExportResult | null>;
  cancelExport: () => void;
}

function getEffectiveTimeline(timeline: TimelineIR | null, project: ProjectDocument): TimelineIR | null {
  if (!timeline) return null;
  if (project.tracks.length === 0) return timeline;
  return { ...timeline, tracks: project.tracks };
}

function computeSynthCacheKey(project: ProjectDocument, sfName: string): string {
  const muteKey = project.tracks.map((t) => `${t.id}:${t.muted ? 1 : 0}`).join(',');
  return `${project.title}|${sfName}|${muteKey}`;
}

export const useProjectStore = create<ProjectStoreState>((set, get) => ({
  project: createDefaultProjectDocument('Untitled Score'),
  timeline: null,
  scoreAsset: null,
  verovioResult: null,
  scoreLayoutIndex: null,
  scoreError: null,

  past: [],
  future: [],

  isPlaying: false,
  currentMicros: 0,
  previewSeekNonce: 0,

  soundFontBuffer: null,
  soundFontName: 'Built-in CC0 Piano SF2',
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

  loadScoreBytes: async (bytes, fileName) => {
    set({ scoreError: null });
    try {
      get().pausePlayback();
      const imported = await importer.importFromBytes(bytes, fileName, {
        includeVerovioTimemap: true,
        preferEncodedBreaks: get().project.visual.score.preferEncodedSystemBreaks,
      });

      const currentProj = get().project;
      const nextProj: ProjectDocument = {
        ...structuredClone(currentProj),
        title: imported.timelineIR.title || fileName,
        score: imported.scoreAsset.rawXml
          ? {
              format: imported.scoreAsset.format,
              fileName: imported.scoreAsset.fileName,
              rawXml: imported.scoreAsset.rawXml,
            }
          : {
              format: imported.scoreAsset.format,
              fileName: imported.scoreAsset.fileName,
              bytesBase64: '',
            },
        tracks: structuredClone(imported.timelineIR.tracks),
        trim: {
          startMicros: asCompositionMicros(0),
          endMicros: asCompositionMicros(imported.timelineIR.durationMicros),
        },
      };

      const vrv = await renderScoreWithVerovio(imported.scoreAsset.rawXml!, {
        preferEncodedBreaks: nextProj.visual.score.preferEncodedSystemBreaks,
        pageWidth: 2100,
        scale: 42,
        theme: {
          inkColor: nextProj.visual.score.inverted ? nextProj.visual.score.colorHex : '#111827',
          highlightColor: nextProj.visual.score.highlightColorHex,
        },
      });
      const layoutIndex = buildScoreLayoutIndex(vrv);

      sharedAudioEngine.invalidateSynthCache();
      set((s) => ({
        project: nextProj,
        timeline: imported.timelineIR,
        scoreAsset: imported.scoreAsset,
        verovioResult: vrv,
        scoreLayoutIndex: layoutIndex,
        currentMicros: 0,
        previewSeekNonce: s.previewSeekNonce + 1,
        scoreBitmapVersion: s.scoreBitmapVersion + 1,
        past: [],
        future: [],
      }));
    } catch (err) {
      set({ scoreError: (err as Error).message });
    }
  },

  loadDemoScore: async () => {
    const bytes = new TextEncoder().encode(DEMO_PIANO_MUSICXML);
    await get().loadScoreBytes(bytes, 'Prelude_in_C_Demo.musicxml');
  },

  rerenderVerovioScore: async () => {
    const { scoreAsset, project } = get();
    if (!scoreAsset?.rawXml) return;
    try {
      const vrv = await renderScoreWithVerovio(scoreAsset.rawXml, {
        preferEncodedBreaks: project.visual.score.preferEncodedSystemBreaks,
        pageWidth: 2100,
        scale: 42,
        theme: {
          inkColor: project.visual.score.inverted ? project.visual.score.colorHex : '#111827',
          highlightColor: project.visual.score.highlightColorHex,
        },
      });
      const layoutIndex = buildScoreLayoutIndex(vrv);
      set((s) => ({
        verovioResult: vrv,
        scoreLayoutIndex: layoutIndex,
        scoreBitmapVersion: s.scoreBitmapVersion + 1,
      }));
    } catch (err) {
      set({ scoreError: (err as Error).message });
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
    get().pausePlayback();
    sharedAudioEngine.invalidateSynthCache();
    set({ project: doc, past: [], future: [], currentMicros: doc.trim.startMicros });
    if (doc.score && 'rawXml' in doc.score && doc.score.rawXml) {
      const bytes = new TextEncoder().encode(doc.score.rawXml);
      const imported = await importer.importFromBytes(bytes, doc.score.fileName, {
        includeVerovioTimemap: true,
        preferEncodedBreaks: doc.visual.score.preferEncodedSystemBreaks,
      });
      const vrv = await renderScoreWithVerovio(doc.score.rawXml, {
        preferEncodedBreaks: doc.visual.score.preferEncodedSystemBreaks,
        pageWidth: 2100,
        scale: 42,
        theme: {
          inkColor: doc.visual.score.inverted ? doc.visual.score.colorHex : '#111827',
          highlightColor: doc.visual.score.highlightColorHex,
        },
      });
      set((s) => ({
        project: {
          ...doc,
          tracks: doc.tracks.length > 0 ? doc.tracks : imported.timelineIR.tracks,
        },
        timeline: imported.timelineIR,
        scoreAsset: imported.scoreAsset,
        verovioResult: vrv,
        scoreLayoutIndex: buildScoreLayoutIndex(vrv),
        scoreBitmapVersion: s.scoreBitmapVersion + 1,
        previewSeekNonce: s.previewSeekNonce + 1,
      }));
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
    if (get().isPlaying) {
      const pos = get().currentMicros;
      get().pausePlayback();
      get().seekToMicros(pos);
      void get().togglePlay();
    }
  },

  setTrackColor: (trackId, colorHex) => {
    get().updateProject((draft) => {
      const tr = draft.tracks.find((t) => t.id === trackId);
      if (tr) tr.colorHex = colorHex;
    });
  },

  setAspectRatioPreset: (aspect, resTier = '1080p') => {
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
  },

  setFpsPreset: (fps) => {
    get().updateProject((draft) => {
      draft.export.fps = fps === 30 ? { ...FPS_30 } : { ...FPS_60 };
    });
  },

  loadSoundFontBytes: (bytes, name) => {
    sharedAudioEngine.invalidateSynthCache();
    set({
      soundFontBuffer: bytes.slice().buffer,
      soundFontName: name,
    });
    get().updateProject((draft) => {
      draft.audio.soundFontPath = name;
    });
  },

  loadExternalAudioBytes: async (bytes, name) => {
    await sharedAudioEngine.decodeExternalAudio(bytes);
    set({ externalAudioName: name });
    get().updateProject((draft) => {
      draft.audio.externalAudioPath = name;
      draft.audio.source = 'external';
    });
  },

  loadBackgroundImageBytes: (bytes, name) => {
    set((s) => ({
      backgroundImageBytes: bytes,
      backgroundImageName: name,
      backgroundBitmapVersion: s.backgroundBitmapVersion + 1,
    }));
    get().updateProject((draft) => {
      draft.visual.background = {
        kind: 'image',
        sourcePath: name,
        fit: 'cover',
        dimOpacity: 0.35,
        blurPx: 0,
      };
    });
  },

  togglePlay: async () => {
    const { isPlaying, timeline, project, currentMicros, soundFontBuffer, soundFontName } = get();
    const effective = getEffectiveTimeline(timeline, project);
    if (!effective) return;

    if (isPlaying) {
      const stoppedAt = sharedAudioEngine.pause();
      set({ isPlaying: false, currentMicros: stoppedAt });
      return;
    }

    const startUs = currentMicros >= effective.durationMicros ? 0 : currentMicros;
    set({ isPlaying: true, currentMicros: startUs });
    await sharedAudioEngine.play({
      startCompMicros: startUs,
      audioConfig: project.audio,
      timeline: effective,
      soundBankBuffer: soundFontBuffer ?? undefined,
      synthCacheKey: computeSynthCacheKey(project, soundFontName),
    });
  },

  pausePlayback: () => {
    if (!get().isPlaying) return;
    const pos = sharedAudioEngine.pause();
    set({ isPlaying: false, currentMicros: pos });
  },

  seekToMicros: (micros) => {
    const { isPlaying, timeline, project } = get();
    const clamped = Math.max(0, Math.min(timeline?.durationMicros ?? 0, Math.round(micros)));
    if (isPlaying) {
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
    void project;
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
      const msg = (err as Error).name === 'AbortError' ? 'Export canceled' : (err as Error).message;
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
