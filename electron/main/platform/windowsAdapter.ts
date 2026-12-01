import { app } from 'electron';
import { join, normalize } from 'node:path';
import type { PlatformAdapter } from '@core/interfaces/platformAdapter';

export class WindowsPlatformAdapter implements PlatformAdapter {
  readonly platform = 'win32' as const;

  normalizePath(inputPath: string): string {
    return normalize(inputPath);
  }

  getDefaultExportDir(): string {
    return app.getPath('videos');
  }

  getAppDataDir(): string {
    return join(app.getPath('appData'), 'Fermata');
  }
}
