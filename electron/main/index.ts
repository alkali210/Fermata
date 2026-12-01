import { app, BrowserWindow, dialog, ipcMain, type FileFilter } from 'electron';
import { type FileHandle, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WindowsPlatformAdapter } from './platform/windowsAdapter';
import type { OpenFileKind } from '../preload/index';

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

const FILE_FILTERS: Record<OpenFileKind, FileFilter[]> = {
  score: [{ name: 'MusicXML Scores', extensions: ['musicxml', 'xml', 'mxl'] }],
  audio: [{ name: 'Audio Files', extensions: ['wav', 'mp3', 'flac', 'ogg', 'm4a'] }],
  image: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  soundfont: [{ name: 'SoundFont 2', extensions: ['sf2'] }],
  project: [{ name: 'Fermata Project', extensions: ['fermata.json', 'json'] }],
  preset: [{ name: 'Fermata Visual Preset', extensions: ['preset.json', 'json'] }],
};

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
): void {
  const appRoot = getAppRoot();
  const benchOutDir = getBenchOutDir();

  ipcMain.handle('fermata:get-p0-config', () => ({
    verifyReportPath,
    uiSmokeReportPath,
    benchOutDir,
    appRoot,
    platform: platformAdapter.platform,
  }));

  ipcMain.handle('fermata:read-project-file', async (_event, relativePath: string) => {
    const safePath = resolveInsideRoot(appRoot, relativePath);
    const buf = await readFile(safePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  });

  ipcMain.handle('fermata:write-json-file', async (_event, targetPath: string, data: unknown) => {
    const safePath = resolveInsideRoot(benchOutDir, targetPath);
    await mkdir(dirname(safePath), { recursive: true });
    await writeFile(safePath, JSON.stringify(data, null, 2), 'utf8');
  });

  ipcMain.handle('fermata:open-file', async (event, kind: OpenFileKind) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const filters = FILE_FILTERS[kind] ?? [];
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openFile'], filters })
      : await dialog.showOpenDialog({ properties: ['openFile'], filters });
    if (res.canceled || res.filePaths.length === 0) {
      return null;
    }
    const filePath = res.filePaths[0]!;
    const buf = await readFile(filePath);
    return {
      filePath,
      fileName: basename(filePath),
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  });

  ipcMain.handle(
    'fermata:save-text-file',
    async (
      event,
      params: { kind: 'project' | 'preset'; defaultName: string; content: string },
    ) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const filters: FileFilter[] =
        params.kind === 'project'
          ? [{ name: 'Fermata Project', extensions: ['json'] }]
          : [{ name: 'Fermata Visual Preset', extensions: ['json'] }];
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
      return { filePath: res.filePath };
    },
  );

  ipcMain.handle(
    'fermata:choose-export-path',
    async (event, params: { container: 'mp4' | 'webm'; defaultName: string }) => {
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

  ipcMain.handle('fermata:export-open', async (_event, targetPath: string) => {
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
    async (_event, streamId: string, chunk: Uint8Array, position: number) => {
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

  ipcMain.handle('fermata:export-finalize', async (_event, streamId: string) => {
    const entry = activeStreams.get(streamId);
    if (!entry) {
      throw new Error(`Unknown export stream: ${streamId}`);
    }
    activeStreams.delete(streamId);
    await entry.writeQueue;
    await entry.handle.close();
    await rename(entry.tempPath, entry.targetPath);
    return { targetPath: entry.targetPath, bytesWritten: entry.bytesWritten };
  });

  ipcMain.handle('fermata:export-abort', async (_event, streamId: string) => {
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

  ipcMain.handle('fermata:quit-with-code', (_event, exitCode: number) => {
    app.exit(exitCode);
  });
}

function createMainWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 1120,
    minHeight: 740,
    backgroundColor: '#0B0D12',
    show: false,
    webPreferences: {
      preload: resolve(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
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

app.whenReady().then(() => {
  const verifyReportPath = parseFlagArg('--p0-verify', 'p0-report.json');
  const uiSmokeReportPath = parseFlagArg('--ui-smoke', 'ui-smoke.json');
  registerIpcHandlers(verifyReportPath, uiSmokeReportPath);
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
