import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, FileMusic, ImagePlus, Sparkles } from 'lucide-react';
import { createParticleSystemState, type ParticleSystemState } from '@core/model/visualState';
import { resolveCompositionTiming } from '@core/model/timing';
import type { TimelineIR } from '@core/model/timeline';
import { asCompositionMicros, asPerformanceMicros } from '@core/time/clock';
import { rasterizeImageBytesToBitmap, rasterizeSvgToImageBitmap } from '@engines/export/exportCoordinator';
import { openBackgroundVideo, type BackgroundVideo } from '@engines/renderer/backgroundVideo';
import { WebGpuOffscreenRenderer } from '@engines/renderer/offscreenRenderer';
import { initializeWebGpuContext, type WebGpuDeviceContext } from '@engines/renderer/webgpuContext';
import {
  buildSingleSystemSvg,
  computeSystemBitmapSize,
  evaluateScoreStateAt,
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

interface PreviewBackgroundVideo {
  video: BackgroundVideo;
  pending: boolean;
  requestedMicros: number;
}

export interface StageCanvasProps {
  onGpuReady?: (ctx: WebGpuDeviceContext) => void;
}

export function StageCanvas({ onGpuReady }: StageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<WebGpuOffscreenRenderer | null>(null);
  const gpuCtxRef = useRef<WebGpuDeviceContext | null>(null);
  const particleStateRef = useRef<ParticleSystemState>(createParticleSystemState(1));
  const lastSeedRef = useRef<number>(1);
  const lastSeekNonceRef = useRef<number>(-1);
  const activeSystemIdxRef = useRef<number>(-1);
  const systemBitmapCacheRef = useRef<Map<number, ImageBitmap>>(new Map());
  const pendingSystemLoadsRef = useRef<Set<number>>(new Set());
  const scoreEpochRef = useRef<number>(0);
  const backgroundVideoRef = useRef<PreviewBackgroundVideo | null>(null);

  const [gpuError, setGpuError] = useState<string | null>(null);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [gpuReadyNonce, setGpuReadyNonce] = useState(0);
  const [textureReadyNonce, setTextureReadyNonce] = useState(0);

  const project = useProjectStore((s) => s.project);
  const timeline = useProjectStore((s) => s.timeline);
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
  const isPortrait = project.export.height > project.export.width;
  const previewW = isPortrait ? 1080 : 1920;
  const previewH = isPortrait ? 1920 : 1080;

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

  const requestSystemBitmap = (sysIdx: number, prewarm: boolean) => {
    const renderer = rendererRef.current;
    if (!renderer || !verovioResult || !scoreLayoutIndex) return;
    if (systemBitmapCacheRef.current.has(sysIdx) || pendingSystemLoadsRef.current.has(sysIdx)) {
      return;
    }
    const sys = scoreLayoutIndex.systems[sysIdx];
    const pageSvg = sys ? verovioResult.svgs[sys.pageIndex] : verovioResult.svgs[0];
    if (!pageSvg) return;

    const svgToRasterize = sys ? buildSingleSystemSvg(pageSvg, sys) : pageSvg;
    const targetSize = sys
      ? computeSystemBitmapSize(sys.svgCrop, 2560)
      : { width: 2560, height: 600 };
    const epoch = scoreEpochRef.current;

    pendingSystemLoadsRef.current.add(sysIdx);
    void rasterizeSvgToImageBitmap(svgToRasterize, targetSize.width, targetSize.height)
      .then((bmp) => {
        pendingSystemLoadsRef.current.delete(sysIdx);
        const curRenderer = rendererRef.current;
        if (epoch !== scoreEpochRef.current || !curRenderer) {
          bmp.close();
          return;
        }
        const cache = systemBitmapCacheRef.current;
        if (cache.size >= MAX_CACHED_SYSTEM_BITMAPS) {
          for (const [oldKey, oldBmp] of cache.entries()) {
            if (oldKey !== activeSystemIdxRef.current) {
              cache.delete(oldKey);
              oldBmp.close();
              break;
            }
          }
        }
        cache.set(sysIdx, bmp);
        if (!prewarm || activeSystemIdxRef.current === sysIdx) {
          curRenderer.setScoreImageBitmap(bmp);
          activeSystemIdxRef.current = sysIdx;
          setTextureReadyNonce((n) => n + 1);
        }
      })
      .catch(() => {
        pendingSystemLoadsRef.current.delete(sysIdx);
      });
  };

  // Reset per-system bitmap cache and decode active system whenever score or GPU initializes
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
    const initialTiming = resolveCompositionTiming(latestState.project, timeline);
    const initialState = evaluateScoreStateAt(
      scoreLayoutIndex,
      timeline,
      asCompositionMicros(latestState.currentMicros - initialTiming.leadInMicros),
      latestState.project.visual.score.smoothScroll,
    );
    const sysIdx = initialState.currentSystemIndex;
    activeSystemIdxRef.current = sysIdx;
    requestSystemBitmap(sysIdx, false);
    if (sysIdx + 1 < scoreLayoutIndex.systems.length) {
      requestSystemBitmap(sysIdx + 1, true);
    }
    if (sysIdx + 2 < scoreLayoutIndex.systems.length) {
      requestSystemBitmap(sysIdx + 2, true);
    }
  }, [verovioResult, scoreLayoutIndex, scoreBitmapVersion, gpuReadyNonce]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    let cancelled = false;
    renderer.setBackgroundImageBitmap(null);
    setBackgroundError(null);

    if (backgroundVideoPath) {
      void openBackgroundVideo(backgroundVideoPath, window.fermata)
        .then((video) => {
          if (cancelled) {
            video.dispose();
            return;
          }
          backgroundVideoRef.current = { video, pending: false, requestedMicros: -1 };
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
      backgroundVideoRef.current?.video.dispose();
      backgroundVideoRef.current = null;
    };
  }, [backgroundKind, backgroundVideoPath, backgroundImageBytes, backgroundBitmapVersion, gpuReadyNonce]);

  const requestVideoFrame = (renderer: WebGpuOffscreenRenderer, compMicros: number) => {
    const playback = backgroundVideoRef.current;
    if (!playback || playback.pending || playback.requestedMicros === compMicros) return;
    playback.pending = true;
    playback.requestedMicros = compMicros;
    void playback.video.frameAt(compMicros)
      .then((frame) => {
        if (backgroundVideoRef.current !== playback) return;
        playback.pending = false;
        if (frame) renderer.setBackgroundVideoFrame(frame);
        else renderer.setBackgroundImageBitmap(null);
        if (!useProjectStore.getState().isPlaying) setTextureReadyNonce((n) => n + 1);
      })
      .catch((err) => {
        if (backgroundVideoRef.current !== playback) return;
        playback.video.dispose();
        backgroundVideoRef.current = null;
        renderer.setBackgroundImageBitmap(null);
        setBackgroundError(localizeDiagnostic((err as Error).message, 'Could not open background video'));
        setTextureReadyNonce((n) => n + 1);
      });
  };

  // Render helper shared for paused updates and rAF playback loop
  const drawFrameAt = (compMicros: number, dtSeconds: number) => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    requestVideoFrame(renderer, compMicros);

    const effectiveTimeline = !timeline
      ? EMPTY_TIMELINE
      : project.tracks.length > 0
        ? { ...timeline, tracks: project.tracks }
        : timeline;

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
    const followState = scoreLayoutIndex
      ? evaluateScoreStateAt(
          scoreLayoutIndex,
          effectiveTimeline,
          asCompositionMicros(compMicros - timing.leadInMicros),
          project.visual.score.smoothScroll,
        )
      : undefined;

    if (followState && scoreLayoutIndex && verovioResult) {
      const targetSysIdx = followState.currentSystemIndex;
      if (targetSysIdx !== activeSystemIdxRef.current) {
        const cache = systemBitmapCacheRef.current;
        const cached = cache.get(targetSysIdx);
        if (cached) {
          // Refresh LRU position
          cache.delete(targetSysIdx);
          cache.set(targetSysIdx, cached);
          renderer.setScoreImageBitmap(cached);
          activeSystemIdxRef.current = targetSysIdx;
        } else {
          activeSystemIdxRef.current = targetSysIdx;
          renderer.setScoreImageBitmap(null);
          requestSystemBitmap(targetSysIdx, false);
        }
      }
      if (targetSysIdx + 1 < scoreLayoutIndex.systems.length) {
        requestSystemBitmap(targetSysIdx + 1, true);
      }
      if (targetSysIdx + 2 < scoreLayoutIndex.systems.length) {
        requestSystemBitmap(targetSysIdx + 2, true);
      }
    }

    const visual = project.visual;
    renderer.renderFrame({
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

  if (gpuError) {
    return (
      <div className="flex flex-1 items-center justify-center bg-[#0B0D12] p-8">
        <div className="max-w-lg rounded-xl border border-rose-500/30 bg-[#141720] p-6 text-sm">
          <div className="flex items-center gap-2.5 text-rose-400">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            <h2 className="text-base font-semibold">{t('WebGPU hardware context unavailable')}</h2>
          </div>
          <p className="mt-2 leading-relaxed text-[#9BA4B8]">{gpuError}</p>
          <p className="mt-3 text-xs text-[#70798F]">
            {t('Fermata requires native WebGPU on Windows 10/11 (x64) without WebGL fallback. Update your GPU driver and ensure hardware acceleration is enabled.')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => void handleDrop(e)}
      className="relative flex flex-1 items-center justify-center overflow-hidden bg-[#0B0D12] p-5"
    >
      <div
        className={`relative flex items-center justify-center overflow-hidden rounded-lg border border-[#222838] bg-black shadow-2xl transition ${
          isPortrait ? 'h-full max-h-[82vh] aspect-[9/16]' : 'w-full max-w-[1160px] max-h-full aspect-video'
        }`}
      >
        <canvas ref={canvasRef} className="h-full w-full block" />

        {!timeline && (
          <div className={`absolute inset-0 flex flex-col items-center justify-center px-6 text-center ${backgroundVideoPath ? 'bg-[#0B0D12]/30' : 'bg-[#0B0D12]/90'}`}>
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[#252D40] bg-[#141824] text-[#5BC0EB]">
              <FileMusic className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[#ECEFF7]">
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

        {isLoadingScore && (
          <div role="status" className="absolute left-3 top-3 rounded-md bg-[#141824] px-3 py-2 text-xs text-[#ECEFF7]">
            {t('Importing score…')}
          </div>
        )}

        {(scoreError || audioError || backgroundError || assetWarnings.length > 0) && (
          <div className="absolute bottom-3 left-3 right-3 flex flex-col gap-1.5">
            {scoreError && (
              <div className="rounded-md border border-rose-500/40 bg-rose-950/90 px-3 py-2 text-xs text-rose-200">
                {scoreError}
              </div>
            )}
            {audioError && (
              <div className="rounded-md border border-rose-500/40 bg-rose-950/90 px-3 py-2 text-xs text-rose-200">
                {audioError}
              </div>
            )}
            {backgroundError && (
              <div role="alert" className="rounded-md border border-rose-500/40 bg-rose-950/90 px-3 py-2 text-xs text-rose-200">
                {backgroundError}
              </div>
            )}
            {assetWarnings.length > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-950/90 px-3 py-2 text-xs text-amber-200">
                {assetWarnings.map((w, idx) => (
                  <div key={idx}>{w}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
