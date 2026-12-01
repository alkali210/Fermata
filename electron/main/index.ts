import { app, BrowserWindow, ipcMain } from 'electron';
import { type FileHandle, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WindowsPlatformAdapter } from './platform/windowsAdapter';

interface ActiveExportStream {
  streamId: string;
  handle: FileHandle;
  tempPath: string;
  targetPath: string;
  bytesWritten: number;
  writeQueue: Promise<void>;
}

const activeStreams = new Map<string, ActiveExportStream>();
const platformAdapter = new WindowsPlatformAdapter();

function getAppRoot(): string {
  return resolve(app.getAppPath());
}

function getBenchOutDir(): string {
  return resolve(getAppRoot(), '.bench-out');
}

function parseVerifyReportArg(): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith('--p0-verify=')) {
      return arg.slice('--p0-verify='.length) || resolve(getBenchOutDir(), 'p0-report.json');
    }
    if (arg === '--p0-verify') {
      return resolve(getBenchOutDir(), 'p0-report.json');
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

function registerIpcHandlers(verifyReportPath: string | null): void {
  const appRoot = getAppRoot();
  const benchOutDir = getBenchOutDir();

  ipcMain.handle('fermata:get-p0-config', () => ({
    verifyReportPath,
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

  ipcMain.handle('fermata:export-open', async (_event, targetPath: string) => {
    const safeTarget = resolveInsideRoot(benchOutDir, targetPath);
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
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 720,
    backgroundColor: '#09090b',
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
  const verifyReportPath = parseVerifyReportArg();
  registerIpcHandlers(verifyReportPath);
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
