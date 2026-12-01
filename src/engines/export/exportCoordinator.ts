import type { ExportProgress, ExportResult } from '@core/interfaces/videoExporter';
import type { ProjectDocument } from '@core/model/project';
import type { TimelineIR } from '@core/model/timeline';
import { createParticleSystemState } from '@core/model/visualState';
import { clampTrimRange, compositionToPerformanceMicros } from '@core/time/clock';
import { prepareExportAudioPcm, type StereoPcmData } from '@engines/audio/playbackEngine';
import { WebGpuOffscreenRenderer } from '@engines/renderer/offscreenRenderer';
import { initializeWebGpuContext } from '@engines/renderer/webgpuContext';
import {
  buildScoreLayoutIndex,
  evaluateScoreStateAt,
  type ScoreLayoutIndex,
} from '@engines/score/scoreFollower';
import { renderScoreWithVerovio } from '@engines/score/verovioEngine';
import { WebCodecsMediabunnyExporter } from './webcodecsExporter';

export async function rasterizeSvgToImageBitmap(
  svg: string,
  targetWidth: number,
  targetHeight: number,
): Promise<ImageBitmap> {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'sync';
    await new Promise<void>((resolveImg, rejectImg) => {
      img.onload = () => resolveImg();
      img.onerror = () => rejectImg(new Error('Failed to decode SVG score image'));
      img.src = url;
    });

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
  const snapshotProject = structuredClone(params.project);
  const snapshotTimeline: TimelineIR = {
    ...params.timeline,
    tracks: snapshotProject.tracks.length > 0 ? structuredClone(snapshotProject.tracks) : params.timeline.tracks,
  };

  const { width, height } = snapshotProject.export;
  const trim = clampTrimRange(
    snapshotProject.trim.startMicros,
    snapshotProject.trim.endMicros ?? snapshotTimeline.durationMicros,
    snapshotTimeline.durationMicros,
  );

  const audioPcm = await prepareExportAudioPcm({
    timeline: snapshotTimeline,
    audioConfig: snapshotProject.audio,
    trimStartMicros: trim.startMicros,
    trimEndMicros: trim.endMicros,
    soundBankBuffer: params.soundBankBuffer,
    externalPcm: params.externalPcm,
  });

  const gpuCtx = await initializeWebGpuContext();
  const renderer = new WebGpuOffscreenRenderer(gpuCtx, width, height);

  let scoreBitmap: ImageBitmap | null = null;
  let bgBitmap: ImageBitmap | null = null;
  let scoreLayoutIndex: ScoreLayoutIndex | null = null;
  let scorePageBitmaps: ImageBitmap[] = [];

  try {
    if (params.rawScoreXml && snapshotProject.visual.layout.score.visible) {
      const vrv = await renderScoreWithVerovio(params.rawScoreXml, {
        preferEncodedBreaks: snapshotProject.visual.score.preferEncodedSystemBreaks,
        pageWidth: Math.max(1400, Math.round(width * 1.1)),
        scale: 42,
        theme: {
          inkColor: snapshotProject.visual.score.inverted
            ? snapshotProject.visual.score.colorHex
            : '#111827',
          highlightColor: snapshotProject.visual.score.highlightColorHex,
        },
      });
      scoreLayoutIndex = buildScoreLayoutIndex(vrv);
      const texW = Math.max(1024, Math.min(4096, width));
      const texH = Math.max(512, Math.min(4096, Math.round(texW * 0.7)));
      scorePageBitmaps = await Promise.all(
        vrv.svgs.map((svg) => rasterizeSvgToImageBitmap(svg, texW, texH)),
      );
      if (scorePageBitmaps[0]) {
        scoreBitmap = scorePageBitmaps[0];
        renderer.setScoreImageBitmap(scoreBitmap);
      }
    }

    if (snapshotProject.visual.background.kind === 'image' && params.backgroundImageBytes) {
      bgBitmap = await rasterizeImageBytesToBitmap(params.backgroundImageBytes);
      renderer.setBackgroundImageBitmap(bgBitmap);
    }

    const particleState = createParticleSystemState(snapshotProject.visual.particles.seed);
    let lastPageIdx = 0;

    const exporter = new WebCodecsMediabunnyExporter({
      canvas: renderer.canvas,
      overrideFrameCount: params.overrideFrameCount,
    });

    return await exporter.exportVideo({
      project: snapshotProject,
      timeline: snapshotTimeline,
      targetPath: params.targetPath,
      audioPcm,
      signal: params.signal,
      onProgress: params.onProgress,
      renderFrame: (compositionMicros, _frameIdx, dtSeconds) => {
        const perfMicros = compositionToPerformanceMicros(
          compositionMicros,
          snapshotProject.audio.source === 'external' ? snapshotProject.audio.audioOffsetMs : 0,
        );
        const followState = scoreLayoutIndex
          ? evaluateScoreStateAt(
              scoreLayoutIndex,
              snapshotTimeline,
              perfMicros,
              snapshotProject.visual.score.smoothScroll,
            )
          : undefined;

        if (followState && followState.pageIndex !== lastPageIdx) {
          const nextBmp = scorePageBitmaps[followState.pageIndex];
          if (nextBmp) {
            renderer.setScoreImageBitmap(nextBmp);
            lastPageIdx = followState.pageIndex;
          }
        }

        renderer.renderFrame({
          timeline: snapshotTimeline,
          compositionMicros,
          dtSeconds,
          visual: snapshotProject.visual,
          particleState,
          scoreFollowState: followState,
        });
      },
    });
  } finally {
    for (const bmp of scorePageBitmaps) bmp.close();
    bgBitmap?.close();
    renderer.destroy();
    gpuCtx.device.destroy();
  }
}
