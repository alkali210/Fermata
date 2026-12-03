import { app, BrowserWindow, dialog, ipcMain, Menu, screen, type FileFilter, type IpcMainInvokeEvent } from 'electron';
import { type FileHandle, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WindowsPlatformAdapter } from './platform/windowsAdapter';
import { BACKGROUND_VIDEO_EXTENSIONS, isBackgroundVideoPath, ProjectAssetAuthorizer } from './assetAuth';
import { getBackgroundVideoInfo, readBackgroundVideoRange } from './backgroundVideoFile';
import { convertMuseScore } from './museScoreImport';
import type { OpenFileKind } from '../preload/index';
import { isLocalePreference, resolveAppLocale, translate, type AppLocale, type LocalePreference, type LocaleSettings, type MessageValues } from '../../src/shared/locale';

interface ActiveExportStream {
  streamId: string;
  handle: FileHandle;
  tempPath: string;
  targetPath: string;
  bytesWritten: number;
  writeQueue: Promise<void>;
}

const activeStreams = new Map<string, ActiveExportStream>();
const authorizedExportPaths = new Set<string>();
const platformAdapter = new WindowsPlatformAdapter();
let activeMainWindow: BrowserWindow | null = null;
let systemLocale: AppLocale = 'en';
let localePreference: LocalePreference = 'system';

function getAppLocale(): AppLocale {
  return localePreference === 'system' ? systemLocale : localePreference;
}

function getLocaleSettings(): LocaleSettings {
  return { preference: localePreference, locale: getAppLocale() };
}

function t(message: string, values?: MessageValues): string {
  return translate(getAppLocale(), message, values);
}

const assetAuthorizer = new ProjectAssetAuthorizer({
  confirmExternalAssets: async (projectFilePath, externalAssets) => {
    const win = activeMainWindow ?? undefined;
    const assetList = externalAssets
      .map((a) =>
        a.targetPath
          ? `• [${t(a.kind)}] ${a.resolvedPath} -> ${a.targetPath}`
          : `• [${t(a.kind)}] ${a.resolvedPath}`,
      )
      .join('\n');
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      title: t('Allow external project assets?'),
      message: t('Project "{name}" references files outside its folder.', { name: basename(projectFilePath) }),
      detail: t('Only allow reading these paths if you trust this project file:\n\n{paths}', { paths: assetList }),
      buttons: [t('Deny'), t('Allow')],
      defaultId: 0,
      cancelId: 0,
    };
    const res = win
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts);
    return res.response === 1;
  },
});

function assertAuthorizedSender(event: IpcMainInvokeEvent): void {
  if (!activeMainWindow || event.sender !== activeMainWindow.webContents) {
    throw new Error('Unauthorized IPC sender');
  }
}

async function chooseOpenFile(event: IpcMainInvokeEvent, filters: FileFilter[]): Promise<string | null> {
  const win = BrowserWindow.fromWebContents(event.sender);
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile'],
    filters: filters.map(({ name, extensions }) => ({ name: t(name), extensions })),
  };
  const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  const selectedPath = res.filePaths[0];
  return res.canceled || !selectedPath ? null : resolve(selectedPath);
}

function getAppRoot(): string {
  return resolve(app.getAppPath());
}

function getBenchOutDir(): string {
  return resolve(getAppRoot(), '.bench-out');
}

function parseFlagArg(flagName: string, defaultFileName: string): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1) || resolve(getBenchOutDir(), defaultFileName);
    }
    if (arg === flagName) {
      return resolve(getBenchOutDir(), defaultFileName);
    }
  }
  return null;
}

function resolveInsideRoot(root: string, targetPath: string): string {
  const normalizedRoot = resolve(root);
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(normalizedRoot, targetPath);
  const rel = relative(normalizedRoot, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path escapes allowed root directory: ${targetPath}`);
  }
  return resolved;
}

function resolveAuthorizedExportTarget(benchOutDir: string, targetPath: string): string {
  const resolved = isAbsolute(targetPath) ? resolve(targetPath) : resolve(benchOutDir, targetPath);
  if (authorizedExportPaths.has(resolved)) {
    return resolved;
  }
  return resolveInsideRoot(benchOutDir, targetPath);
}

function registerIpcHandlers(
  verifyReportPath: string | null,
  uiSmokeReportPath: string | null,
  localePath: string,
): void {
  const appRoot = getAppRoot();
  const benchOutDir = getBenchOutDir();
  const isVerificationMode = Boolean(verifyReportPath || uiSmokeReportPath);
  const fileFilters: Record<OpenFileKind, FileFilter[]> = {
    score: [{ name: 'Score Files', extensions: ['musicxml', 'xml', 'mxl', 'mscz'] }],
    audio: [{ name: 'Audio Files', extensions: ['wav', 'mp3', 'flac', 'ogg', 'm4a'] }],
    image: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    soundfont: [{ name: 'SoundFonts', extensions: ['sf2', 'sf3'] }],
    project: [{ name: 'Fermata Project', extensions: ['fermata.json', 'json'] }],
    preset: [{ name: 'Fermata Visual Preset', extensions: ['preset.json', 'json'] }],
  };
  const backgroundVideoFilters: FileFilter[] = [{
    name: 'Video Files',
    extensions: BACKGROUND_VIDEO_EXTENSIONS.map((extension) => extension.slice(1)),
  }];

  ipcMain.handle('fermata:get-locale-settings', (event) => {
    assertAuthorizedSender(event);
    return getLocaleSettings();
  });

  ipcMain.handle('fermata:set-locale-preference', async (event, preference: unknown) => {
    assertAuthorizedSender(event);
    if (!isLocalePreference(preference)) throw new Error('Invalid locale preference');
    if (preference === localePreference) return getAppLocale();

    const tempPath = `${localePath}.tmp-${randomUUID()}`;
    try {
      await writeFile(tempPath, preference, 'utf8');
      await rename(tempPath, localePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
    localePreference = preference;
    return getAppLocale();
  });

  ipcMain.handle('fermata:get-p0-config', (event) => {
    assertAuthorizedSender(event);
    return {
      verifyReportPath,
      uiSmokeReportPath,
      benchOutDir,
      appRoot,
      platform: platformAdapter.platform,
    };
  });

  if (isVerificationMode) {
    ipcMain.handle('fermata:read-project-file', async (event, relativePath: string) => {
      assertAuthorizedSender(event);
      const safePath = resolveInsideRoot(appRoot, relativePath);
      const buf = await readFile(safePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });

    ipcMain.handle('fermata:write-json-file', async (event, targetPath: string, data: unknown) => {
      assertAuthorizedSender(event);
      const safePath = resolveInsideRoot(benchOutDir, targetPath);
      await mkdir(dirname(safePath), { recursive: true });
      await writeFile(safePath, JSON.stringify(data, null, 2), 'utf8');
    });

    ipcMain.handle('fermata:quit-with-code', (event, exitCode: number) => {
      assertAuthorizedSender(event);
      app.exit(exitCode);
    });
  }

  ipcMain.handle('fermata:open-file', async (event, kind: OpenFileKind) => {
    assertAuthorizedSender(event);
    const filePath = await chooseOpenFile(event, fileFilters[kind] ?? []);
    if (filePath === null) return null;
    const canonicalPath = await realpath(filePath).catch(() => filePath);
    if (isBackgroundVideoPath(filePath) || isBackgroundVideoPath(canonicalPath)) {
      throw new Error('Use the background video picker to open video files');
    }
    const buf = await readFile(filePath);
    assetAuthorizer.authorizeUserPickedPath(filePath);
    if (kind === 'project') {
      await assetAuthorizer.activateProject(filePath, buf.toString('utf8'));
    }
    return {
      filePath,
      fileName: basename(filePath),
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  });

  ipcMain.handle('fermata:choose-background-video', async (event) => {
    assertAuthorizedSender(event);
    const filePath = await chooseOpenFile(event, backgroundVideoFilters);
    if (filePath === null) return null;
    const canonicalPath = await realpath(filePath).catch(() => filePath);
    if (!isBackgroundVideoPath(filePath) || !isBackgroundVideoPath(canonicalPath)) {
      throw new Error('Background videos must be MP4, MOV, or WebM files');
    }
    assetAuthorizer.authorizeUserPickedPath(filePath);
    return filePath;
  });

  ipcMain.handle('fermata:get-background-video-info', (event, filePath: string) => {
    assertAuthorizedSender(event);
    return getBackgroundVideoInfo(assetAuthorizer, filePath);
  });

  ipcMain.handle('fermata:read-background-video-range', (event, filePath: string, start: number, end: number) => {
    assertAuthorizedSender(event);
    return readBackgroundVideoRange(assetAuthorizer, filePath, start, end);
  });

  ipcMain.handle('fermata:convert-musescore', async (event, bytes: Uint8Array) => {
    assertAuthorizedSender(event);
    if (!(bytes instanceof Uint8Array)) throw new Error('Invalid MuseScore file data');
    return convertMuseScore(bytes);
  });

  ipcMain.handle('fermata:read-authorized-file', async (event, requestedPath: string) => {
    assertAuthorizedSender(event);
    if (typeof requestedPath !== 'string' || requestedPath.trim().length === 0) {
      return { ok: false, filePath: '', missing: false, error: 'Invalid file path' };
    }
    const auth = await assetAuthorizer.resolveAuthorizedRead(requestedPath);
    if (!auth.ok) {
      return {
        ok: false,
        filePath: auth.resolvedPath,
        missing: false,
        error: auth.error,
      };
    }
    if (isBackgroundVideoPath(auth.resolvedPath)) {
      return {
        ok: false,
        filePath: auth.resolvedPath,
        missing: false,
        error: 'Background videos can only be read in byte ranges',
      };
    }
    try {
      const buf = await readFile(auth.resolvedPath);
      return {
        ok: true,
        filePath: auth.resolvedPath,
        fileName: basename(auth.resolvedPath),
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
      return {
        ok: false,
        filePath: auth.resolvedPath,
        missing,
        error: missing ? `Missing asset file: ${basename(auth.resolvedPath)}` : (err as Error).message,
      };
    }
  });

  ipcMain.handle(
    'fermata:save-text-file',
    async (
      event,
      params: { kind: 'project' | 'preset'; defaultName: string; content: string },
    ) => {
      assertAuthorizedSender(event);
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const filters: FileFilter[] =
        params.kind === 'project'
          ? [{ name: t('Fermata Project'), extensions: ['json'] }]
          : [{ name: t('Fermata Visual Preset'), extensions: ['json'] }];
      const opts = {
        defaultPath: join(platformAdapter.getDefaultExportDir(), params.defaultName),
        filters,
      };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) {
        return null;
      }
      const tmpPath = `${res.filePath}.tmp-${randomUUID()}`;
      await writeFile(tmpPath, params.content, 'utf8');
      await rename(tmpPath, res.filePath);
      const resolvedSave = resolve(res.filePath);
      assetAuthorizer.authorizeUserPickedPath(resolvedSave);
      return { filePath: resolvedSave };
    },
  );

  ipcMain.handle(
    'fermata:choose-export-path',
    async (event, params: { container: 'mp4' | 'webm'; defaultName: string }) => {
      assertAuthorizedSender(event);
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const ext = params.container;
      const opts = {
        defaultPath: join(platformAdapter.getDefaultExportDir(), params.defaultName),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) {
        return null;
      }
      const resolved = resolve(res.filePath);
      authorizedExportPaths.add(resolved);
      return { targetPath: resolved };
    },
  );

  ipcMain.handle('fermata:export-open', async (event, targetPath: string) => {
    assertAuthorizedSender(event);
    const safeTarget = resolveAuthorizedExportTarget(benchOutDir, targetPath);
    await mkdir(dirname(safeTarget), { recursive: true });
    const streamId = randomUUID();
    const tempPath = join(dirname(safeTarget), `.fermata-tmp-${streamId}.part`);
    const handle = await open(tempPath, 'w+');
    activeStreams.set(streamId, {
      streamId,
      handle,
      tempPath,
      targetPath: safeTarget,
      bytesWritten: 0,
      writeQueue: Promise.resolve(),
    });
    return { streamId, tempPath, targetPath: safeTarget };
  });

  ipcMain.handle(
    'fermata:export-write',
    async (event, streamId: string, chunk: Uint8Array, position: number) => {
      assertAuthorizedSender(event);
      const entry = activeStreams.get(streamId);
      if (!entry) {
        throw new Error(`Unknown export stream: ${streamId}`);
      }
      const nextWrite = entry.writeQueue.then(async () => {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await entry.handle.write(
            chunk,
            offset,
            chunk.byteLength - offset,
            position + offset,
          );
          if (bytesWritten <= 0) {
            throw new Error('Failed to write bytes to export temp file');
          }
          offset += bytesWritten;
        }
        entry.bytesWritten = Math.max(entry.bytesWritten, position + chunk.byteLength);
      });
      entry.writeQueue = nextWrite;
      await nextWrite;
    },
  );

  ipcMain.handle('fermata:export-finalize', async (event, streamId: string) => {
    assertAuthorizedSender(event);
    const entry = activeStreams.get(streamId);
    if (!entry) {
      throw new Error(`Unknown export stream: ${streamId}`);
    }
    activeStreams.delete(streamId);
    try {
      await entry.writeQueue;
      await entry.handle.close();
      await rename(entry.tempPath, entry.targetPath);
      return { targetPath: entry.targetPath, bytesWritten: entry.bytesWritten };
    } catch (err) {
      await entry.handle.close().catch(() => {});
      await rm(entry.tempPath, { force: true }).catch(() => {});
      throw err;
    }
  });

  ipcMain.handle('fermata:export-abort', async (event, streamId: string) => {
    assertAuthorizedSender(event);
    const entry = activeStreams.get(streamId);
    if (!entry) {
      return;
    }
    activeStreams.delete(streamId);
    try {
      await entry.writeQueue;
    } catch {
      // Ignore failed pending writes during abort cleanup
    }
    await entry.handle.close().catch(() => {});
    await rm(entry.tempPath, { force: true });
  });

  ipcMain.handle('fermata:window-minimize', (event) => {
    assertAuthorizedSender(event);
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle('fermata:window-toggle-maximize', (event) => {
    assertAuthorizedSender(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });

  ipcMain.handle('fermata:window-close', (event) => {
    assertAuthorizedSender(event);
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle('fermata:window-is-maximized', (event) => {
    assertAuthorizedSender(event);
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });
}

function createMainWindow(): BrowserWindow {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(1520, Math.max(800, Math.round(workArea.width * 0.92)));
  const height = Math.min(940, Math.max(540, Math.round(workArea.height * 0.92)));
  const minWidth = Math.min(1120, Math.max(760, Math.round(workArea.width * 0.72)));
  const minHeight = Math.min(740, Math.max(520, Math.round(workArea.height * 0.72)));

  const mainWindow = new BrowserWindow({
    title: 'Fermata',
    width,
    height,
    minWidth,
    minHeight,
    titleBarStyle: 'hidden',
    backgroundColor: '#0B0D12',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: resolve(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);

  activeMainWindow = mainWindow;
  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('fermata:window-maximized-changed', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('fermata:window-maximized-changed', false);
  });
  mainWindow.on('closed', () => {
    if (activeMainWindow === mainWindow) {
      activeMainWindow = null;
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void mainWindow.loadFile(resolve(__dirname, '../renderer/index.html'));
  }

  return mainWindow;
}

app.whenReady().then(async () => {
  systemLocale = resolveAppLocale(app.getPreferredSystemLanguages()[0] || app.getSystemLocale());
  const localePath = join(app.getPath('userData'), 'locale-preference');
  const savedLocale = (await readFile(localePath, 'utf8').catch(() => '')).trim();
  if (isLocalePreference(savedLocale)) localePreference = savedLocale;
  Menu.setApplicationMenu(null);
  const verifyReportPath = parseFlagArg('--p0-verify', 'p0-report.json');
  const uiSmokeReportPath = parseFlagArg('--ui-smoke', 'ui-smoke.json');
  registerIpcHandlers(verifyReportPath, uiSmokeReportPath, localePath);
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
