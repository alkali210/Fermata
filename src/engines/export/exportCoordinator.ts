import type { ExportProgress, ExportResult } from '@core/interfaces/videoExporter';
import { resolveProjectTimeline, type ProjectDocument } from '@core/model/project';
import type { TimelineIR } from '@core/model/timeline';
import { resolveCompositionTiming } from '@core/model/timing';
import { createParticleSystemState } from '@core/model/visualState';
import { clampTrimRange } from '@core/time/clock';
import { prepareExportAudioPcm, type StereoPcmData } from '@engines/audio/playbackEngine';
import { openScene } from '@engines/renderer/backgroundScene';
import { openBackgroundVideo, type BackgroundVideo } from '@engines/renderer/backgroundVideo';
import { WebGpuOffscreenRenderer } from '@engines/renderer/offscreenRenderer';
import { initializeWebGpuContext } from '@engines/renderer/webgpuContext';
import { renderAndIndexProjectScore } from '@engines/score/museScoreSvg';
import {
  buildScoreDisplayPageSvg,
  computeSystemBitmapSize,
  evaluateScoreStateAt,
  getScoreDisplayPages,
  type ScoreLayoutIndex,
} from '@engines/score/scoreFollower';
import type { VerovioRenderResult } from '@engines/score/verovioEngine';
import { probeExactExportConfig } from './codecProbe';
import { WebCodecsMediabunnyExporter } from './webcodecsExporter';

function throwIfExportAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Export aborted', 'AbortError');
  }
}

export async function rasterizeSvgToImageBitmap(
  svg: string,
  targetWidth: number,
  targetHeight: number,
): Promise<ImageBitmap> {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolveImg, rejectImg) => {
      img.onload = () => resolveImg();
      img.onerror = () => rejectImg(new Error('Failed to decode SVG score image'));
      img.src = url;
    });
    if (typeof img.decode === 'function') {
      await img.decode().catch(() => {});
    }

    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) {
      throw new Error('Could not obtain 2D context for score SVG rasterization');
    }
    ctx2d.clearRect(0, 0, targetWidth, targetHeight);
    ctx2d.drawImage(img, 0, 0, targetWidth, targetHeight);
    return await createImageBitmap(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function rasterizeImageBytesToBitmap(bytes: Uint8Array): Promise<ImageBitmap> {
  const blob = new Blob([new Uint8Array(bytes)]);
  return await createImageBitmap(blob);
}

export interface ClosableBitmap {
  width: number;
  height: number;
  close(): void;
}

/**
 * Bounded LRU bitmap cache that closes evicted ImageBitmaps promptly so
 * long 4K exports with many system transitions never retain every page/system in memory.
 */
export class BoundedBitmapCache<K = number, T extends ClosableBitmap = ImageBitmap> {
  private readonly entries = new Map<K, { bitmap: T; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = 4,
    private readonly maxBytes = 48 * 1024 * 1024,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get residentBytes(): number {
    return this.totalBytes;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  get(key: K): T | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing.bitmap;
  }

  set(key: K, bitmap: T): void {
    const bytes = Math.max(1, Math.round(bitmap.width) * Math.round(bitmap.height) * 4);
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      if (existing.bitmap !== bitmap) {
        existing.bitmap.close();
      }
      this.entries.delete(key);
    }

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value as K;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.bytes;
      oldest.bitmap.close();
    }

    this.entries.set(key, { bitmap, bytes });
    this.totalBytes += bytes;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      entry.bitmap.close();
    }
    this.entries.clear();
    this.totalBytes = 0;
  }
}

export interface RunFrozenExportParams {
  project: ProjectDocument;
  timeline: TimelineIR;
  rawScoreXml?: string;
  targetPath: string;
  soundBankBuffer?: ArrayBuffer;
  externalPcm?: StereoPcmData;
  backgroundImageBytes?: Uint8Array;
  overrideFrameCount?: number;
  onProgress?: (progress: ExportProgress) => void;
  signal?: AbortSignal;
}

/**
 * Freezes a deep snapshot of project & timeline (EXP-05), renders deterministic
 * offline audio + WebGPU offscreen frames, and streams muxed video to disk.
 */
export async function runFrozenExport(params: RunFrozenExportParams): Promise<ExportResult> {
  throwIfExportAborted(params.signal);

  const snapshotProject = structuredClone(params.project);
  const snapshotTimeline = { ...resolveProjectTimeline(snapshotProject, params.timeline) };

  const { width, height } = snapshotProject.export;
  const timing = resolveCompositionTiming(snapshotProject, snapshotTimeline);
  const trim = clampTrimRange(
    snapshotProject.trim.startMicros,
    snapshotProject.trim.endMicros ?? timing.totalDurationMicros,
    timing.totalDurationMicros,
  );

  const codecCheck = await probeExactExportConfig(snapshotProject.export);
  if (!codecCheck.supported) {
    throw new Error(codecCheck.reason);
  }
  throwIfExportAborted(params.signal);

  const audioPcm = await prepareExportAudioPcm({
    timeline: snapshotTimeline,
    audioConfig: snapshotProject.audio,
    trimStartMicros: trim.startMicros,
    trimEndMicros: trim.endMicros,
    leadInMicros: timing.leadInMicros,
    tailSeconds: timing.tailMicros / 1_000_000,
    soundBankBuffer: params.soundBankBuffer,
    externalPcm: params.externalPcm,
    signal: params.signal,
  });
  throwIfExportAborted(params.signal);

  const gpuCtx = await initializeWebGpuContext();
  const renderer = new WebGpuOffscreenRenderer(gpuCtx, width, height);

  let vrvResult: VerovioRenderResult | null = null;
  let bgBitmap: ImageBitmap | null = null;
  let backgroundVideo: BackgroundVideo | null = null;
  let scene: ReturnType<typeof openScene> | undefined;
  const disposeBackground = () => {
    scene?.dispose();
    backgroundVideo?.dispose();
  };
  let scoreLayoutIndex: ScoreLayoutIndex | null = null;
  const systemsPerPage = snapshotProject.visual.score.systemsPerPage;
  const systemBitmaps = new BoundedBitmapCache<number, ImageBitmap>(
    4,
    (systemsPerPage > 1 ? 96 : 48) * 1024 * 1024,
  );
  const systemBitmapMaxWidth = Math.max(1280, Math.min(4096, width));

  const ensureExportDisplayPageBitmap = async (displayPageIdx: number): Promise<ImageBitmap | null> => {
    const existing = systemBitmaps.get(displayPageIdx);
    if (existing) return existing;
    if (!vrvResult || !scoreLayoutIndex) return null;
    const displayPages = getScoreDisplayPages(scoreLayoutIndex, systemsPerPage);
    const pageLayout = displayPages[displayPageIdx];
    const pageSvg = pageLayout
      ? buildScoreDisplayPageSvg(vrvResult.svgs, scoreLayoutIndex, displayPageIdx, systemsPerPage)
      : vrvResult.svgs[0];
    if (!pageSvg) return null;
    const sz = pageLayout
      ? computeSystemBitmapSize(pageLayout.svgCrop, systemBitmapMaxWidth)
      : { width: systemBitmapMaxWidth, height: Math.round(systemBitmapMaxWidth * 0.25) };
    const bmp = await rasterizeSvgToImageBitmap(pageSvg, sz.width, sz.height);
    systemBitmaps.set(displayPageIdx, bmp);
    return bmp;
  };

  try {
    throwIfExportAborted(params.signal);

    const background = snapshotProject.visual.background;
    if (background.kind === 'video' && background.sourcePath) {
      backgroundVideo = await openBackgroundVideo(background.sourcePath, window.fermata);
      throwIfExportAborted(params.signal);
    } else if (background.kind === 'scene') {
      scene = openScene(background.sceneId, width, height);
    }
    if (scene || backgroundVideo) {
      params.signal?.addEventListener('abort', disposeBackground, { once: true });
    }

    if (params.rawScoreXml && snapshotProject.visual.layout.score.visible) {
      const rendered = await renderAndIndexProjectScore(
        params.rawScoreXml,
        snapshotProject,
        snapshotTimeline,
      );
      throwIfExportAborted(params.signal);
      vrvResult = rendered.renderResult;
      scoreLayoutIndex = rendered.layoutIndex;
      const firstPageBmp = await ensureExportDisplayPageBitmap(0);
      throwIfExportAborted(params.signal);
      if (firstPageBmp) {
        renderer.setScoreImageBitmap(firstPageBmp);
      }
    }

    if (background.kind === 'image' && params.backgroundImageBytes) {
      bgBitmap = await rasterizeImageBytesToBitmap(params.backgroundImageBytes);
      throwIfExportAborted(params.signal);
      renderer.setBackgroundImageBitmap(bgBitmap);
      bgBitmap.close();
      bgBitmap = null;
    }

    const particleState = createParticleSystemState(snapshotProject.visual.particles.seed);
    let lastDisplayPageIdx = systemBitmaps.has(0) ? 0 : -1;

    const exporter = new WebCodecsMediabunnyExporter({
      canvas: renderer.canvas,
      encoder: codecCheck.encoder,
      overrideFrameCount: params.overrideFrameCount,
    });

    return await exporter.exportVideo({
      project: snapshotProject,
      timeline: snapshotTimeline,
      targetPath: params.targetPath,
      audioPcm,
      signal: params.signal,
      onProgress: params.onProgress,
      renderFrame: async (compositionMicros, _frameIdx, dtSeconds) => {
        // Keep score follower and all GPU layers locked to compositionMicros;
        // audioOffsetMs shifts only the external audio track in prepareExportAudioPcm.
        const perfMicros = compositionMicros - timing.leadInMicros;
        const followState = scoreLayoutIndex
          ? evaluateScoreStateAt(
              scoreLayoutIndex,
              snapshotTimeline,
              perfMicros,
              snapshotProject.visual.score.smoothScroll,
              systemsPerPage,
            )
          : undefined;

        if (followState && followState.displayPageIndex !== lastDisplayPageIdx) {
          const nextBmp = await ensureExportDisplayPageBitmap(followState.displayPageIndex);
          if (nextBmp) {
            renderer.setScoreImageBitmap(nextBmp);
            lastDisplayPageIdx = followState.displayPageIndex;
          }
        }

        if (scene) {
          const bitmap = await scene.frameAt(compositionMicros, snapshotTimeline, timing.leadInMicros)
            .catch(error => {
              throwIfExportAborted(params.signal);
              throw error;
            });
          try {
            throwIfExportAborted(params.signal);
            renderer.setBackgroundImageBitmap(bitmap);
          } finally {
            bitmap.close();
          }
        } else if (backgroundVideo) {
          const frame = await backgroundVideo.frameAt(compositionMicros);
          throwIfExportAborted(params.signal);
          if (frame) renderer.setBackgroundVideoFrame(frame);
          else renderer.setBackgroundImageBitmap(null);
        }

        renderer.renderFrame({
          timeline: snapshotTimeline,
          compositionMicros,
          leadInMicros: timing.leadInMicros,
          dtSeconds,
          visual: snapshotProject.visual,
          particleState,
          scoreFollowState: followState,
        });
      },
    });
  } finally {
    params.signal?.removeEventListener('abort', disposeBackground);
    disposeBackground();
    systemBitmaps.clear();
    bgBitmap?.close();
    renderer.destroy();
    gpuCtx.device.destroy();
  }
}
