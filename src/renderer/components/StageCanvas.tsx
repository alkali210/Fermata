import { useEffect, useId, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { AlertTriangle, FileMusic, ImagePlus, Sparkles, X } from 'lucide-react';
import { resolveProjectTimeline } from '@core/model/project';
import { createParticleSystemState, type ParticleSystemState } from '@core/model/visualState';
import { resolveStageLayout } from '@core/model/stageLayout';
import { resolveCompositionTiming } from '@core/model/timing';
import type { TimelineIR } from '@core/model/timeline';
import { asCompositionMicros, asPerformanceMicros } from '@core/time/clock';
import { rasterizeImageBytesToBitmap, rasterizeSvgToImageBitmap } from '@engines/export/exportCoordinator';
import { hasScene, openScene } from '@engines/renderer/backgroundScene';
import { openBackgroundVideo, type BackgroundVideo } from '@engines/renderer/backgroundVideo';
import { WebGpuOffscreenRenderer } from '@engines/renderer/offscreenRenderer';
import { initializeWebGpuContext, type WebGpuDeviceContext } from '@engines/renderer/webgpuContext';
import {
  buildScoreDisplayPageSvg,
  computeSystemBitmapSize,
  evaluateScoreStateAt,
  getScoreDisplayPages,
} from '@engines/score/scoreFollower';
import { localizeDiagnostic, t } from '../locale';
import { sharedAudioEngine, useProjectStore } from '../store/useProjectStore';

const MAX_CACHED_SYSTEM_BITMAPS = 24;

const EMPTY_TIMELINE: TimelineIR = {
  title: '',
  durationMicros: asPerformanceMicros(0),
  tracks: [],
  scoreNotes: [],
  performanceNotes: [],
  tempoMap: [],
  pedalEvents: [],
  repeatOccurrences: [],
};

interface PreviewBackground {
  media: BackgroundVideo | ReturnType<typeof openScene>;
  pending: boolean;
  requestedMicros: number;
}

function DismissPreviewButton({ onDismiss, describedBy, label = t('Dismiss preview message'), className = '' }: {
  onDismiss: () => void;
  describedBy: string;
  label?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-describedby={describedBy}
      title={label}
      onClick={(event) => {
        event.currentTarget.closest('section')?.focus({ preventScroll: true });
        onDismiss();
      }}
      className={`grid size-7 shrink-0 place-items-center rounded hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-current ${className}`}
    >
      <X aria-hidden="true" className="size-4" />
    </button>
  );
}

const NOTICE_COLORS = {
  error: 'border-rose-500/40 bg-rose-950/90 text-rose-200',
  warning: 'border-amber-500/40 bg-amber-950/90 text-amber-200',
  status: 'border-[#252D40] bg-[#141824] text-[#ECEFF7]',
};

function PreviewNotice({ children, onDismiss, tone = 'error', className = '' }: {
  children: ReactNode;
  onDismiss: () => void;
  tone?: keyof typeof NOTICE_COLORS;
  className?: string;
}) {
  const messageId = useId();
  return (
    <div className={`flex items-start gap-2 rounded-md border py-1 pl-3 pr-1 text-xs ${NOTICE_COLORS[tone]} ${className}`}>
      <div id={messageId} role={tone === 'error' ? 'alert' : 'status'} className="min-w-0 flex-1 wrap-anywhere py-1.5">
        {children}
      </div>
      <DismissPreviewButton onDismiss={onDismiss} describedBy={messageId} />
    </div>
  );
}

function ImportingNotice() {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <PreviewNotice tone="status" className="absolute left-3 top-3" onDismiss={() => setDismissed(true)}>
      {t('Importing score…')}
    </PreviewNotice>
  );
}

type ScoreBounds = NonNullable<ReturnType<WebGpuOffscreenRenderer['renderFrame']>>;
type CanvasPointer = PointerEvent<HTMLCanvasElement>;

function hitScore(event: CanvasPointer, bounds: ScoreBounds | null) {
  if (!bounds) return false;
  const rect = event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
}

export interface StageCanvasProps {
  editScore?: boolean;
  onGpuReady?: (ctx: WebGpuDeviceContext) => void;
}

export function StageCanvas({ onGpuReady, editScore = false }: StageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scoreBounds = useRef<ScoreBounds | null>(null);
  const scoreDrag = useRef<{
    pointerId: number; editId: number; x: number; y: number;
    offsetX: number; offsetY: number; bounds: ScoreBounds;
  } | null>(null);
  const rendererRef = useRef<WebGpuOffscreenRenderer | null>(null);
  const gpuCtxRef = useRef<WebGpuDeviceContext | null>(null);
  const particleStateRef = useRef<ParticleSystemState>(createParticleSystemState(1));
  const lastSeedRef = useRef<number>(1);
  const lastSeekNonceRef = useRef<number>(-1);
  const activeSystemIdxRef = useRef<number>(-1);
  const systemBitmapCacheRef = useRef<Map<number, ImageBitmap>>(new Map());
  const pendingSystemLoadsRef = useRef<Set<number>>(new Set());
  const scoreEpochRef = useRef<number>(0);
  const backgroundRef = useRef<PreviewBackground | null>(null);

  const [gpuError, setGpuError] = useState<string | null>(null);
  const [gpuErrorDismissed, setGpuErrorDismissed] = useState(false);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [guides, setGuides] = useState(false);
  const [showWelcome, setShowWelcome] = useState(true);
  const welcomeHeadingId = useId();
  const [gpuReadyNonce, setGpuReadyNonce] = useState(0);
  const [textureReadyNonce, setTextureReadyNonce] = useState(0);

  const project = useProjectStore((s) => s.project);
  const timeline = useProjectStore((s) => s.timeline);
  const effectiveTimeline = useMemo(
    () => timeline ? resolveProjectTimeline(project, timeline) : EMPTY_TIMELINE,
    [project, timeline],
  );
  const verovioResult = useProjectStore((s) => s.verovioResult);
  const scoreLayoutIndex = useProjectStore((s) => s.scoreLayoutIndex);
  const scoreError = useProjectStore((s) => s.scoreError);
  const audioError = useProjectStore((s) => s.audioError);
  const assetWarnings = useProjectStore((s) => s.assetWarnings);
  const isLoadingScore = useProjectStore((s) => s.isLoadingScore);
  const isPlaying = useProjectStore((s) => s.isPlaying);
  const currentMicros = useProjectStore((s) => s.currentMicros);
  const previewSeekNonce = useProjectStore((s) => s.previewSeekNonce);
  const scoreBitmapVersion = useProjectStore((s) => s.scoreBitmapVersion);
  const backgroundImageBytes = useProjectStore((s) => s.backgroundImageBytes);
  const backgroundBitmapVersion = useProjectStore((s) => s.backgroundBitmapVersion);

  const loadScoreBytes = useProjectStore((s) => s.loadScoreBytes);
  const loadDemoScore = useProjectStore((s) => s.loadDemoScore);
  const loadBackgroundImageBytes = useProjectStore((s) => s.loadBackgroundImageBytes);
  const syncPlaybackMicros = useProjectStore((s) => s.syncPlaybackMicros);
  const pausePlayback = useProjectStore((s) => s.pausePlayback);

  const backgroundKind = project.visual.background.kind;
  const backgroundVideoPath = backgroundKind === 'video' ? project.visual.background.sourcePath : '';
  const sceneId = backgroundKind === 'scene' ? project.visual.background.sceneId : '';
  const sceneLoaded = hasScene(sceneId);
  const sceneLead = sceneId ? resolveCompositionTiming(project, effectiveTimeline).leadInMicros : 0;
  const hasBackgroundMedia = Boolean(sceneId) || Boolean(backgroundVideoPath) || (backgroundKind === 'image' && Boolean(backgroundImageBytes));
  const showGpuErrorNotice = Boolean(gpuError && !gpuErrorDismissed);
  const systemsPerPage = project.visual.score.systemsPerPage;
  const isPortrait = project.export.height > project.export.width;
  const previewW = isPortrait ? 1080 : 1920;
  const previewH = isPortrait ? 1920 : 1080;

  const canMoveScore = editScore && !!timeline && project.visual.layout.score.visible && !isLoadingScore;
  const finishScoreDrag = (event?: CanvasPointer) => {
    const drag = scoreDrag.current;
    if (event && event.pointerId !== drag?.pointerId) return;
    scoreDrag.current = null;
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = '';
    if (!drag) return;
    if (canvas?.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
    useProjectStore.getState().endContinuousEdit(drag.editId);
  };

  useEffect(() => {
    const stop = () => finishScoreDrag();
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('blur', stop);
      stop();
    };
  }, [canMoveScore, isPortrait, timeline]);

  const startScoreDrag = (event: CanvasPointer) => {
    const bounds = scoreBounds.current;
    if (!canMoveScore || !event.isPrimary || event.button !== 0 || scoreDrag.current ||
        !bounds || !hitScore(event, bounds)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.style.cursor = 'grabbing';
    const score = project.visual.layout.score;
    scoreDrag.current = {
      pointerId: event.pointerId, editId: useProjectStore.getState().beginContinuousEdit(),
      x: event.clientX, y: event.clientY, offsetX: score.offsetXRatio, offsetY: score.offsetYRatio, bounds,
    };
  };

  const moveScore = (event: CanvasPointer) => {
    if (!canMoveScore) return;
    const drag = scoreDrag.current;
    if (!drag) {
      event.currentTarget.style.cursor = hitScore(event, scoreBounds.current) ? 'grab' : '';
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const layout = project.visual.layout;
    const stage = resolveStageLayout(layout, previewW, previewH);
    // Keep a handle inside the canvas even if the captured pointer leaves the stage.
    const { left, right, top, bottom } = drag.bounds;
    const dx = Math.max(Math.min(0, 12 - right * rect.width),
      Math.min(Math.max(0, (1 - left) * rect.width - 12), event.clientX - drag.x));
    const dy = Math.max(Math.min(0, 12 - bottom * rect.height),
      Math.min(Math.max(0, (1 - top) * rect.height - 12), event.clientY - drag.y));
    const offsetXRatio = Math.max(-1, Math.min(1, drag.offsetX + dx / rect.width * previewW / stage.innerW));
    const offsetYRatio = Math.max(-1, Math.min(1, drag.offsetY + dy / rect.height * previewH / stage.innerH));
    if (offsetXRatio === layout.score.offsetXRatio && offsetYRatio === layout.score.offsetYRatio) return;
    useProjectStore.getState().updateProject((d) => {
      Object.assign(d.visual.layout.score, { offsetXRatio, offsetYRatio });
    });
  };

  // Initialize WebGPU live preview renderer once canvas mounts
  useEffect(() => {
    let disposed = false;
    const canvas = canvasRef.current;
    if (!canvas) return;

    void initializeWebGpuContext()
      .then((ctx) => {
        if (disposed) return;
        gpuCtxRef.current = ctx;
        const latestProj = useProjectStore.getState().project;
        const port = latestProj.export.height > latestProj.export.width;
        rendererRef.current = new WebGpuOffscreenRenderer(
          ctx,
          port ? 1080 : 1920,
          port ? 1920 : 1080,
          canvas,
        );
        setGpuReadyNonce((n) => n + 1);
        onGpuReady?.(ctx);
      })
      .catch((err) => {
        if (!disposed) {
          setGpuErrorDismissed(false);
          setGpuError(localizeDiagnostic((err as Error).message));
        }
      });

    return () => {
      disposed = true;
      scoreEpochRef.current += 1;
      for (const bmp of systemBitmapCacheRef.current.values()) bmp.close();
      systemBitmapCacheRef.current.clear();
      pendingSystemLoadsRef.current.clear();
      activeSystemIdxRef.current = -1;
      rendererRef.current?.destroy();
      rendererRef.current = null;
    };
  }, []);

  // Resize preview render target cleanly when aspect ratio or GPU readiness changes
  useEffect(() => {
    rendererRef.current?.resize(previewW, previewH);
  }, [previewW, previewH, gpuReadyNonce]);

  const requestDisplayPageBitmap = (displayPageIdx: number, perPage: number, prewarm: boolean) => {
    const renderer = rendererRef.current;
    if (!renderer || !verovioResult || !scoreLayoutIndex) return;
    if (systemBitmapCacheRef.current.has(displayPageIdx) || pendingSystemLoadsRef.current.has(displayPageIdx)) {
      return;
    }
    const displayPages = getScoreDisplayPages(scoreLayoutIndex, perPage);
    const pageLayout = displayPages[displayPageIdx];
    const svgToRasterize = pageLayout
      ? buildScoreDisplayPageSvg(verovioResult.svgs, scoreLayoutIndex, displayPageIdx, perPage)
      : verovioResult.svgs[0];
    if (!svgToRasterize) return;

    const targetSize = pageLayout
      ? computeSystemBitmapSize(pageLayout.svgCrop, 2560)
      : { width: 2560, height: 600 };
    const epoch = scoreEpochRef.current;

    pendingSystemLoadsRef.current.add(displayPageIdx);
    void rasterizeSvgToImageBitmap(svgToRasterize, targetSize.width, targetSize.height)
      .then((bmp) => {
        pendingSystemLoadsRef.current.delete(displayPageIdx);
        const curRenderer = rendererRef.current;
        if (epoch !== scoreEpochRef.current || !curRenderer) {
          bmp.close();
          return;
        }
        const cache = systemBitmapCacheRef.current;
        const maxCached = perPage > 1 ? 8 : MAX_CACHED_SYSTEM_BITMAPS;
        if (cache.size >= maxCached) {
          for (const [oldKey, oldBmp] of cache.entries()) {
            if (oldKey !== activeSystemIdxRef.current) {
              cache.delete(oldKey);
              oldBmp.close();
              break;
            }
          }
        }
        cache.set(displayPageIdx, bmp);
        if (!prewarm || activeSystemIdxRef.current === displayPageIdx) {
          curRenderer.setScoreImageBitmap(bmp);
          activeSystemIdxRef.current = displayPageIdx;
          setTextureReadyNonce((n) => n + 1);
        }
      })
      .catch(() => {
        pendingSystemLoadsRef.current.delete(displayPageIdx);
      });
  };

  // Reset display-page bitmap cache and decode active page whenever score, layout mode, or GPU initializes
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;

    scoreEpochRef.current += 1;
    for (const bmp of systemBitmapCacheRef.current.values()) bmp.close();
    systemBitmapCacheRef.current.clear();
    pendingSystemLoadsRef.current.clear();
    activeSystemIdxRef.current = -1;

    if (!verovioResult || !scoreLayoutIndex || !timeline) {
      renderer.setScoreImageBitmap(null);
      setTextureReadyNonce((n) => n + 1);
      return;
    }

    const latestState = useProjectStore.getState();
    const perPage = latestState.project.visual.score.systemsPerPage;
    const displayPages = getScoreDisplayPages(scoreLayoutIndex, perPage);
    const initialTiming = resolveCompositionTiming(latestState.project, timeline);
    const initialState = evaluateScoreStateAt(
      scoreLayoutIndex,
      timeline,
      asCompositionMicros(latestState.currentMicros - initialTiming.leadInMicros),
      latestState.project.visual.score.smoothScroll,
      perPage,
    );
    const pageIdx = initialState.displayPageIndex;
    activeSystemIdxRef.current = pageIdx;
    requestDisplayPageBitmap(pageIdx, perPage, false);
    if (pageIdx + 1 < displayPages.length) {
      requestDisplayPageBitmap(pageIdx + 1, perPage, true);
    }
    if (perPage === 1 && pageIdx + 2 < displayPages.length) {
      requestDisplayPageBitmap(pageIdx + 2, perPage, true);
    }
  }, [verovioResult, scoreLayoutIndex, scoreBitmapVersion, systemsPerPage, gpuReadyNonce]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    let cancelled = false;
    renderer.setBackgroundImageBitmap(null);
    setBackgroundError(null);

    if (sceneId) {
      try {
        const media = openScene(sceneId, previewW, previewH);
        backgroundRef.current = { media, pending: false, requestedMicros: -1 };
        setTextureReadyNonce((n) => n + 1);
      } catch (error) {
        setBackgroundError(localizeDiagnostic((error as Error).message));
      }
    } else if (backgroundVideoPath) {
      void openBackgroundVideo(backgroundVideoPath, window.fermata)
        .then((video) => {
          if (cancelled) {
            video.dispose();
            return;
          }
          backgroundRef.current = { media: video, pending: false, requestedMicros: -1 };
          setTextureReadyNonce((n) => n + 1);
        })
        .catch((err) => {
          if (!cancelled) setBackgroundError(localizeDiagnostic((err as Error).message, 'Could not open background video'));
        });
    } else if (backgroundKind === 'image' && backgroundImageBytes) {
      void rasterizeImageBytesToBitmap(backgroundImageBytes)
        .then((bmp) => {
          if (!cancelled) {
            renderer.setBackgroundImageBitmap(bmp);
            setTextureReadyNonce((n) => n + 1);
          }
          bmp.close();
        })
        .catch((err) => {
          if (!cancelled) {
            setBackgroundError(t('Could not open background image: {detail}', { detail: localizeDiagnostic((err as Error).message) }));
          }
        });
    }
    return () => {
      cancelled = true;
      backgroundRef.current?.media.dispose();
      backgroundRef.current = null;
    };
  }, [backgroundKind, backgroundVideoPath, backgroundImageBytes, backgroundBitmapVersion, gpuReadyNonce,
    sceneId, sceneLoaded, sceneId ? previewW : 0, sceneId ? timeline : null, sceneId ? project.splitVoices : false, sceneLead]);

  const requestBackgroundFrame = (renderer: WebGpuOffscreenRenderer, compMicros: number, dtSeconds: number) => {
    const playback = backgroundRef.current;
    if (!playback) return false;
    if (playback.pending) return Boolean(sceneId);
    if (playback.requestedMicros === compMicros) return false;
    playback.pending = true;
    playback.requestedMicros = compMicros;
    void playback.media.frameAt(compMicros, effectiveTimeline, sceneLead)
      .then((frame) => {
        try {
          if (backgroundRef.current !== playback) return;
          playback.pending = false;
          const state = useProjectStore.getState();
          if (!state.isPlaying && state.currentMicros !== compMicros) {
            setTextureReadyNonce((n) => n + 1);
            return;
          }
          if (!frame || frame instanceof ImageBitmap) renderer.setBackgroundImageBitmap(frame);
          else renderer.setBackgroundVideoFrame(frame);
          // Pair moving scenes with the exact foreground timestamp they requested.
          if (sceneId && state.isPlaying && state.previewSeekNonce === previewSeekNonce) {
            renderAt(renderer, compMicros, dtSeconds);
          }
        } finally {
          if (frame instanceof ImageBitmap) frame.close();
        }
        if (!useProjectStore.getState().isPlaying) setTextureReadyNonce((n) => n + 1);
      })
      .catch((err) => {
        if (backgroundRef.current !== playback) return;
        playback.media.dispose();
        backgroundRef.current = null;
        renderer.setBackgroundImageBitmap(null);
        setBackgroundError(sceneId
          ? t('Scene failed ({detail})', { detail: localizeDiagnostic((err as Error).message) })
          : localizeDiagnostic((err as Error).message, 'Could not open background video'));
        setTextureReadyNonce((n) => n + 1);
      });
    return Boolean(sceneId);
  };

  // Render helper shared for paused updates and rAF playback loop
  const drawFrameAt = (compMicros: number, dtSeconds: number) => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (!requestBackgroundFrame(renderer, compMicros, dtSeconds)) renderAt(renderer, compMicros, dtSeconds);
  };

  const renderAt = (renderer: WebGpuOffscreenRenderer, compMicros: number, dtSeconds: number) => {
    if (lastSeedRef.current !== project.visual.particles.seed) {
      lastSeedRef.current = project.visual.particles.seed;
      particleStateRef.current = createParticleSystemState(project.visual.particles.seed);
    }

    if (lastSeekNonceRef.current !== previewSeekNonce) {
      lastSeekNonceRef.current = previewSeekNonce;
      renderer.resetPlaybackState();
      particleStateRef.current = createParticleSystemState(project.visual.particles.seed);
    }

    const timing = resolveCompositionTiming(project, effectiveTimeline);
    const perPage = project.visual.score.systemsPerPage;
    const followState = scoreLayoutIndex
      ? evaluateScoreStateAt(
          scoreLayoutIndex,
          effectiveTimeline,
          asCompositionMicros(compMicros - timing.leadInMicros),
          project.visual.score.smoothScroll,
          perPage,
        )
      : undefined;

    if (followState && scoreLayoutIndex && verovioResult) {
      const displayPages = getScoreDisplayPages(scoreLayoutIndex, perPage);
      const targetPageIdx = followState.displayPageIndex;
      if (targetPageIdx !== activeSystemIdxRef.current) {
        const cache = systemBitmapCacheRef.current;
        const cached = cache.get(targetPageIdx);
        if (cached) {
          // Refresh LRU position
          cache.delete(targetPageIdx);
          cache.set(targetPageIdx, cached);
          renderer.setScoreImageBitmap(cached);
          activeSystemIdxRef.current = targetPageIdx;
        } else {
          activeSystemIdxRef.current = targetPageIdx;
          renderer.setScoreImageBitmap(null);
          requestDisplayPageBitmap(targetPageIdx, perPage, false);
        }
      }
      if (targetPageIdx + 1 < displayPages.length) {
        requestDisplayPageBitmap(targetPageIdx + 1, perPage, true);
      }
      if (perPage === 1 && targetPageIdx + 2 < displayPages.length) {
        requestDisplayPageBitmap(targetPageIdx + 2, perPage, true);
      }
    }

    const visual = project.visual;
    scoreBounds.current = renderer.renderFrame({
      timeline: effectiveTimeline,
      compositionMicros: compMicros,
      leadInMicros: timing.leadInMicros,
      dtSeconds,
      visual: timeline ? visual : {
        ...visual,
        layout: {
          ...visual.layout,
          score: { ...visual.layout.score, visible: false },
          waterfall: { ...visual.layout.waterfall, visible: false },
          keyboard: { ...visual.layout.keyboard, visible: false },
        },
      },
      particleState: particleStateRef.current,
      scoreFollowState: followState,
    });
  };

  // Single-frame render on paused scrub, texture uploads, or GPU init completion
  useEffect(() => {
    if (!isPlaying) {
      drawFrameAt(currentMicros, 0);
    }
  }, [
    isPlaying,
    timeline,
    project,
    scoreLayoutIndex,
    currentMicros,
    previewSeekNonce,
    gpuReadyNonce,
    textureReadyNonce,
    previewW,
    previewH,
  ]);

  // Real-time playback animation loop synced to Web Audio clock
  useEffect(() => {
    if (!isPlaying || !timeline) return;
    let rafId = 0;
    let lastWallMs = performance.now();
    const totalDurationMicros = resolveCompositionTiming(project, timeline).totalDurationMicros;

    const tick = (nowMs: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastWallMs) / 1000));
      lastWallMs = nowMs;
      const compMicros = sharedAudioEngine.getCurrentCompositionMicros();
      const state = useProjectStore.getState();
      if (state.loopEnabled && (compMicros < project.trim.startMicros ||
        compMicros >= (project.trim.endMicros ?? totalDurationMicros))) {
        state.seekToMicros(project.trim.startMicros);
        rafId = requestAnimationFrame(tick);
        return;
      }
      syncPlaybackMicros(compMicros);
      drawFrameAt(compMicros, dtSec);

      if (compMicros >= totalDurationMicros) {
        pausePlayback();
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, timeline, project, scoreLayoutIndex]);

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files[0];
    if (!file) return;
    const droppedPath = window.fermata?.getPathForFile?.(file) || undefined;
    const lower = file.name.toLowerCase();
    if (/\.(?:musicxml|xml|mxl|mscz)$/.test(lower)) {
      if (isLoadingScore) return;
      await loadScoreBytes(new Uint8Array(await file.arrayBuffer()), file.name, droppedPath);
    } else if (
      lower.endsWith('.png') ||
      lower.endsWith('.jpg') ||
      lower.endsWith('.jpeg') ||
      lower.endsWith('.webp')
    ) {
      loadBackgroundImageBytes(new Uint8Array(await file.arrayBuffer()), file.name, droppedPath);
    }
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => void handleDrop(e)}
      className="relative flex flex-1 items-center justify-center overflow-hidden bg-[#0B0D12] p-5 [container-type:size]"
    >
      <section
        aria-label={t('Score preview')}
        tabIndex={-1}
        className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-black shadow-2xl ring-1 ring-[#222838] transition ${
          isPortrait
            ? 'h-[min(100cqh,82vh,100cqw*16/9)] aspect-[9/16]'
            : 'w-[min(100cqw,1160px,100cqh*16/9)] aspect-video'
        }`}
      >
        <canvas ref={canvasRef} className="h-full w-full block"
          onPointerDown={startScoreDrag} onPointerMove={moveScore}
          onPointerUp={finishScoreDrag} onPointerCancel={finishScoreDrag}
          onLostPointerCapture={finishScoreDrag} />
        {isPortrait && guides && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-[5%] inset-y-[10%] border border-dashed border-white/70 shadow-[0_0_0_100vmax_#0002]" />
        )}

        {!timeline && showWelcome && !showGpuErrorNotice && (
          <div className={`absolute inset-0 flex flex-col items-center justify-center px-6 text-center ${hasBackgroundMedia ? 'bg-[#0B0D12]/30' : 'bg-[#0B0D12]/90'}`}>
            <DismissPreviewButton
              onDismiss={() => setShowWelcome(false)}
              describedBy={welcomeHeadingId}
              label={t('Hide welcome overlay')}
              className="absolute right-3 top-3 text-[#ECEFF7]"
            />
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[#252D40] bg-[#141824] text-[#5BC0EB]">
              <FileMusic className="h-6 w-6" />
            </div>
            <h2 id={welcomeHeadingId} className="mt-4 text-base font-semibold text-[#ECEFF7]">
              {t('Drop a score to begin')}
            </h2>
            <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[#8B94A8]">
              {t('Supports uncompressed .musicxml / .xml, compressed .mxl, and MuseScore .mscz (requires MuseScore Studio).')
                .split(/(\.musicxml|\.xml|\.mxl|\.mscz)/)
                .map((part, i) => i % 2 === 0 ? part : <code key={part} className="text-[#C8D0E0]">{part}</code>)}
            </p>
            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                disabled={isLoadingScore}
                onClick={async () => {
                  const file = await window.fermata.openFile('score');
                  if (file) await loadScoreBytes(file.bytes, file.fileName, file.filePath);
                }}
                className="rounded-md bg-[#5BC0EB] px-3.5 py-1.5 text-xs font-semibold text-[#0B0D12] transition hover:bg-[#77CCE0]"
              >
                {t('Choose score file')}
              </button>
              <button
                type="button"
                onClick={() => void loadDemoScore()}
                className="flex items-center gap-1.5 rounded-md border border-[#2A3142] bg-[#161A24] px-3.5 py-1.5 text-xs font-medium text-[#E8ECF4] transition hover:bg-[#1E2433]"
              >
                <Sparkles className="h-3.5 w-3.5 text-[#E8B86D]" />
                {t('Load Prelude Demo')}
              </button>
            </div>
          </div>
        )}

        {isDragging && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center border-2 border-dashed border-[#5BC0EB] bg-[#0B0D12]/80">
            <ImagePlus className="h-8 w-8 text-[#5BC0EB]" />
            <p className="mt-2 text-sm font-medium text-[#ECEFF7]">
              {t('Drop a score or background image')}
            </p>
          </div>
        )}

        {isLoadingScore && <ImportingNotice />}

        {(showGpuErrorNotice || scoreError || audioError || backgroundError || assetWarnings.length > 0) && (
          <div
            role="region"
            aria-label={t('Preview messages')}
            className="absolute inset-x-3 bottom-3 max-h-[65%] space-y-1.5 overflow-y-auto p-0.5"
          >
            {showGpuErrorNotice && (
              <PreviewNotice onDismiss={() => setGpuErrorDismissed(true)}>
                <h2 className="flex items-center gap-2 font-semibold">
                  <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
                  {t('WebGPU hardware context unavailable')}
                </h2>
                <p className="mt-1">{gpuError}</p>
                <p className="mt-1">
                  {t('Fermata requires native WebGPU on Windows 10/11 (x64) without WebGL fallback. Update your GPU driver and ensure hardware acceleration is enabled.')}
                </p>
              </PreviewNotice>
            )}
            {scoreError && (
              <PreviewNotice onDismiss={() => useProjectStore.setState({ scoreError: null })}>
                {scoreError}
              </PreviewNotice>
            )}
            {audioError && (
              <PreviewNotice onDismiss={() => useProjectStore.setState({ audioError: null })}>
                {audioError}
              </PreviewNotice>
            )}
            {backgroundError && (
              <PreviewNotice onDismiss={() => setBackgroundError(null)}>
                {backgroundError}
              </PreviewNotice>
            )}
            {assetWarnings.map((warning, index) => (
              <PreviewNotice
                key={`${index}:${warning}`}
                tone="warning"
                onDismiss={() => useProjectStore.setState(({ assetWarnings }) => ({
                  assetWarnings: assetWarnings.filter((_, i) => i !== index),
                }))}
              >
                {warning}
              </PreviewNotice>
            ))}
          </div>
        )}

        {gpuError && gpuErrorDismissed && (
          <button
            type="button"
            title={t('Show WebGPU error')}
            onClick={() => setGpuErrorDismissed(false)}
            className="absolute bottom-3 right-3 flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-950/90 px-2.5 py-1 text-xs text-rose-200 transition hover:bg-rose-900/90 focus-visible:outline-2 focus-visible:outline-current"
          >
            <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
            {t('WebGPU unavailable')}
          </button>
        )}
      </section>
      {isPortrait && (
        <button type="button" aria-pressed={guides} onClick={() => setGuides(value => !value)}
          className="absolute bottom-3 left-3 rounded-md border border-[#354058] bg-[#151A26] px-2 py-1.5 text-xs text-[#BEC9DB] aria-pressed:border-[#5BC0EB] aria-pressed:text-[#5BC0EB]">
          {t('Portrait safe area')}
        </button>
      )}
    </div>
  );
}
