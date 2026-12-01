export interface BackgroundVideoFileAccess {
  getBackgroundVideoInfo(filePath: string): Promise<{ filePath: string; size: number }>;
  /** Reads bytes in the half-open interval [start, end). */
  readBackgroundVideoRange(filePath: string, start: number, end: number): Promise<Uint8Array>;
}
