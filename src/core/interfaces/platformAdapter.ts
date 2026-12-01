export interface PlatformAdapter {
  readonly platform: 'win32' | 'darwin' | 'linux';
  normalizePath(inputPath: string): string;
  getDefaultExportDir(): string;
  getAppDataDir(): string;
}
