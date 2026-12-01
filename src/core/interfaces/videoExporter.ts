import type { ProjectDocument } from '../model/project';
import type { TimelineIR } from '../model/timeline';
import type { CompositionTimeMicros } from '../time/clock';

export interface ExportProgress {
  frame: number;
  totalFrames: number;
  elapsedMs: number;
  currentFps: number;
  etaSeconds: number;
  bytesWritten: number;
}

export interface ExportRequest {
  project: ProjectDocument;
  timeline: TimelineIR;
  targetPath: string;
  audioPcm?: { sampleRate: number; channels: Float32Array[] };
  renderFrame: (compositionMicros: CompositionTimeMicros, frameIndex: number, dtSeconds: number) => Promise<void> | void;
  onProgress?: (progress: ExportProgress) => void;
  signal?: AbortSignal;
}

export interface ExportResult {
  targetPath: string;
  bytesWritten: number;
  totalFrames: number;
  durationMs: number;
  averageFps: number;
  videoCodec: string;
  audioCodec: string | null;
}

export interface VideoExporter {
  readonly id: string;
  exportVideo(request: ExportRequest): Promise<ExportResult>;
}
