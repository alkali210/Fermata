import type { TimelineIR } from '../model/timeline';

export interface ScoreAsset {
  format: 'musicxml' | 'mxl' | 'mscz' | 'midi';
  rawXml?: string;
  rawBytes?: Uint8Array;
  fileName: string;
  hasEncodedSystemBreaks: boolean;
}

export interface ScoreImportResult {
  scoreAsset: ScoreAsset;
  timelineIR: TimelineIR;
  warnings: string[];
}

export interface ScoreImporter {
  readonly id: string;
  readonly supportedExtensions: readonly string[];
  canImport(fileName: string): boolean;
  importFromBytes(bytes: Uint8Array, fileName: string): Promise<ScoreImportResult>;
}
