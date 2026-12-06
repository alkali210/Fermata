import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { BackgroundVideoFileAccess } from '../../src/core/interfaces/backgroundVideoFileAccess';
import type { AppLocale, LocalePreference, LocaleSettings } from '../../src/shared/locale';

export interface ExportStreamOpenResult {
  streamId: string;
  tempPath: string;
  targetPath: string;
}

export type OpenFileKind = 'score' | 'audio' | 'image' | 'soundfont' | 'project' | 'preset';

export interface OpenedFileResult {
  filePath: string;
  fileName: string;
  bytes: Uint8Array;
}

export interface MuseScoreMediaAsset {
  fileName: string;
  bytes: Uint8Array;
}

export interface MuseScoreEngravingData {
  svgs: string[];
  sposXml: string;
  mposXml: string;
}

export interface MuseScoreConversion {
  musicXml: string;
  midi?: Uint8Array;
  audio?: MuseScoreMediaAsset;
  soundFont?: MuseScoreMediaAsset;
  engraving?: MuseScoreEngravingData;
  warnings: string[];
}

export type AuthorizedReadResult =
  | { ok: true; filePath: string; fileName: string; bytes: Uint8Array }
  | { ok: false; filePath: string; missing: boolean; error: string };

export interface FermataBridge extends BackgroundVideoFileAccess {
  readonly platform: string;
  getLocaleSettings(): Promise<LocaleSettings>;
  setLocalePreference(preference: LocalePreference): Promise<AppLocale>;
  getP0Config(): Promise<{
    verifyReportPath: string | null;
    uiSmokeReportPath: string | null;
    benchOutDir: string;
    appRoot: string;
    platform: string;
  }>;
  readProjectFile(relativePath: string): Promise<Uint8Array>;
  writeJsonFile(targetPath: string, data: unknown): Promise<void>;
  openFile(kind: OpenFileKind): Promise<OpenedFileResult | null>;
  chooseBackgroundVideo(): Promise<string | null>;
  convertMuseScore(bytes: Uint8Array): Promise<MuseScoreConversion>;
  getPathForFile(file: File): string;
  readAuthorizedFile(filePath: string): Promise<AuthorizedReadResult>;
  saveTextFile(params: {
    kind: 'project' | 'preset';
    defaultName: string;
    content: string;
  }): Promise<{ filePath: string } | null>;
  chooseExportPath(params: {
    container: 'mp4' | 'webm';
    defaultName: string;
  }): Promise<{ targetPath: string } | null>;
  exportStream: {
    open(targetPath: string): Promise<ExportStreamOpenResult>;
    write(streamId: string, chunk: Uint8Array, position: number): Promise<void>;
    finalize(streamId: string): Promise<{ targetPath: string; bytesWritten: number }>;
    abort(streamId: string): Promise<void>;
  };
  windowControls: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    onMaximizedChange(cb: (maximized: boolean) => void): () => void;
  };
  quitWithCode(exitCode: number): Promise<void>;
}

const api: FermataBridge = {
  platform: process.platform,
  getLocaleSettings: () => ipcRenderer.invoke('fermata:get-locale-settings'),
  setLocalePreference: (preference) => ipcRenderer.invoke('fermata:set-locale-preference', preference),
  getP0Config: () => ipcRenderer.invoke('fermata:get-p0-config'),
  readProjectFile: (relativePath: string) =>
    ipcRenderer.invoke('fermata:read-project-file', relativePath),
  writeJsonFile: (targetPath: string, data: unknown) =>
    ipcRenderer.invoke('fermata:write-json-file', targetPath, data),
  openFile: (kind: OpenFileKind) => ipcRenderer.invoke('fermata:open-file', kind),
  chooseBackgroundVideo: () => ipcRenderer.invoke('fermata:choose-background-video'),
  getBackgroundVideoInfo: (filePath) => ipcRenderer.invoke('fermata:get-background-video-info', filePath),
  readBackgroundVideoRange: (filePath, start, end) =>
    ipcRenderer.invoke('fermata:read-background-video-range', filePath, start, end),
  convertMuseScore: (bytes) => ipcRenderer.invoke('fermata:convert-musescore', bytes),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  readAuthorizedFile: (filePath: string) =>
    ipcRenderer.invoke('fermata:read-authorized-file', filePath),
  saveTextFile: (params) => ipcRenderer.invoke('fermata:save-text-file', params),
  chooseExportPath: (params) => ipcRenderer.invoke('fermata:choose-export-path', params),
  exportStream: {
    open: (targetPath: string) => ipcRenderer.invoke('fermata:export-open', targetPath),
    write: (streamId: string, chunk: Uint8Array, position: number) =>
      ipcRenderer.invoke('fermata:export-write', streamId, chunk, position),
    finalize: (streamId: string) => ipcRenderer.invoke('fermata:export-finalize', streamId),
    abort: (streamId: string) => ipcRenderer.invoke('fermata:export-abort', streamId),
  },
  windowControls: {
    minimize: () => ipcRenderer.invoke('fermata:window-minimize'),
    toggleMaximize: () => ipcRenderer.invoke('fermata:window-toggle-maximize'),
    close: () => ipcRenderer.invoke('fermata:window-close'),
    isMaximized: () => ipcRenderer.invoke('fermata:window-is-maximized'),
    onMaximizedChange: (cb: (maximized: boolean) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, maximized: boolean) => cb(maximized);
      ipcRenderer.on('fermata:window-maximized-changed', listener);
      return () => ipcRenderer.removeListener('fermata:window-maximized-changed', listener);
    },
  },
  quitWithCode: (exitCode: number) => ipcRenderer.invoke('fermata:quit-with-code', exitCode),
};

contextBridge.exposeInMainWorld('fermata', api);
