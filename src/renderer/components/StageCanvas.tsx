import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, FileMusic, ImagePlus, Sparkles } from 'lucide-react';
import { createParticleSystemState, type ParticleSystemState } from '@core/model/visualState';
import { asCompositionMicros } from '@core/time/clock';
import { rasterizeImageBytesToBitmap, rasterizeSvgToImageBitmap } from '@engines/export/exportCoordinator';
import { WebGpuOffscreenRenderer } from '@engines/renderer/offscreenRenderer';
import { initializeWebGpuContext, type WebGpuDeviceContext } from '@engines/renderer/webgpuContext';
import { evaluateScoreStateAt } from '@engines/score/scoreFollower';
import { sharedAudioEngine, useProjectStore } from '../store/useProjectStore';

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
  const lastPageIdxRef = useRef<number>(0);
  const scoreBitmapsRef = useRef<ImageBitmap[]>([]);

  const [gpuError, setGpuError] = useState<string | null>(null);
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

  const isPortrait = project.export.height > project.export.width;
  const previewW = isPortrait ? 720 : 1280;
  const previewH = isPortrait ? 1280 : 720;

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
          port ? 720 : 1280,
          port ? 1280 : 720,
          canvas,
        );
        setGpuReadyNonce((n) => n + 1);
        onGpuReady?.(ctx);
      })
      .catch((err) => {
        if (!disposed) {
          setGpuError((err as Error).message);
        }
      });

    return () => {
      disposed = true;
      for (const bmp of scoreBitmapsRef.current) bmp.close();
      scoreBitmapsRef.current = [];
      rendererRef.current?.destroy();
      rendererRef.current = null;
    };
  }, []);

  // Resize preview render target cleanly when aspect ratio or GPU readiness changes
  useEffect(() => {
    rendererRef.current?.resize(previewW, previewH);
  }, [previewW, previewH, gpuReadyNonce]);

  // Upload rasterized Verovio SVG pages whenever score, ink/breaks, or GPU readiness change
  useEffect(() => {
    let cancelled = false;
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (!verovioResult) {
      for (const old of scoreBitmapsRef.current) old.close();
      scoreBitmapsRef.current = [];
      renderer.setScoreImageBitmap(null);
      setTextureReadyNonce((n) => n + 1);
      return;
    }

    const texW = 2048;
    const texH = Math.round(texW * 0.68);
    void Promise.all(
      verovioResult.svgs.map((svg) => rasterizeSvgToImageBitmap(svg, texW, texH)),
    ).then((bitmaps) => {
      if (cancelled) {
        for (const b of bitmaps) b.close();
        return;
      }
      for (const old of scoreBitmapsRef.current) old.close();
      scoreBitmapsRef.current = bitmaps;
      lastPageIdxRef.current = 0;
      renderer.setScoreImageBitmap(bitmaps[0] ?? null);
      setTextureReadyNonce((n) => n + 1);
    });

    return () => {
      cancelled = true;
    };
  }, [verovioResult, scoreBitmapVersion, gpuReadyNonce]);

  // Upload background image texture when changed or once GPU initializes
  useEffect(() => {
    let cancelled = false;
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (!backgroundImageBytes) {
      renderer.setBackgroundImageBitmap(null);
      setTextureReadyNonce((n) => n + 1);
      return;
    }
    void rasterizeImageBytesToBitmap(backgroundImageBytes).then((bmp) => {
      if (cancelled) {
        bmp.close();
        return;
      }
      renderer.setBackgroundImageBitmap(bmp);
      bmp.close();
      setTextureReadyNonce((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [backgroundImageBytes, backgroundBitmapVersion, gpuReadyNonce]);

  // Render helper shared for paused updates and rAF playback loop
  const drawFrameAt = (compMicros: number, dtSeconds: number) => {
    const renderer = rendererRef.current;
    if (!renderer || !timeline) return;

    const effectiveTimeline =
      project.tracks.length > 0 ? { ...timeline, tracks: project.tracks } : timeline;

    if (lastSeedRef.current !== project.visual.particles.seed) {
      lastSeedRef.current = project.visual.particles.seed;
      particleStateRef.current = createParticleSystemState(project.visual.particles.seed);
    }

    if (lastSeekNonceRef.current !== previewSeekNonce) {
      lastSeekNonceRef.current = previewSeekNonce;
      renderer.resetPlaybackState();
      particleStateRef.current = createParticleSystemState(project.visual.particles.seed);
    }

    const followState = scoreLayoutIndex
      ? evaluateScoreStateAt(
          scoreLayoutIndex,
          effectiveTimeline,
          asCompositionMicros(compMicros),
          project.visual.score.smoothScroll,
        )
      : undefined;

    if (followState && followState.pageIndex !== lastPageIdxRef.current) {
      const nextBmp = scoreBitmapsRef.current[followState.pageIndex];
      if (nextBmp) {
        renderer.setScoreImageBitmap(nextBmp);
        lastPageIdxRef.current = followState.pageIndex;
      }
    }

    renderer.renderFrame({
      timeline: effectiveTimeline,
      compositionMicros: compMicros,
      dtSeconds,
      visual: project.visual,
      particleState: particleStateRef.current,
      scoreFollowState: followState,
    });
  };

  // Single-frame render on paused scrub, texture uploads, or GPU init completion
  useEffect(() => {
    if (!isPlaying && timeline) {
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

    const tick = (nowMs: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastWallMs) / 1000));
      lastWallMs = nowMs;
      const compMicros = sharedAudioEngine.getCurrentCompositionMicros();
      syncPlaybackMicros(compMicros);
      drawFrameAt(compMicros, dtSec);

      if (compMicros >= timeline.durationMicros) {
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
    const buf = new Uint8Array(await file.arrayBuffer());
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.musicxml') || lower.endsWith('.xml') || lower.endsWith('.mxl')) {
      await loadScoreBytes(buf, file.name);
    } else if (
      lower.endsWith('.png') ||
      lower.endsWith('.jpg') ||
      lower.endsWith('.jpeg') ||
      lower.endsWith('.webp')
    ) {
      loadBackgroundImageBytes(buf, file.name);
    }
  };

  if (gpuError) {
    return (
      <div className="flex flex-1 items-center justify-center bg-[#0B0D12] p-8">
        <div className="max-w-lg rounded-xl border border-rose-500/30 bg-[#141720] p-6 text-sm">
          <div className="flex items-center gap-2.5 text-rose-400">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            <h2 className="text-base font-semibold">WebGPU hardware context unavailable</h2>
          </div>
          <p className="mt-2 leading-relaxed text-[#9BA4B8]">{gpuError}</p>
          <p className="mt-3 text-xs text-[#70798F]">
            Fermata requires native WebGPU on Windows 10/11 (x64) without WebGL fallback. Update your
            GPU driver and ensure hardware acceleration is enabled.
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
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0B0D12]/90 px-6 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[#252D40] bg-[#141824] text-[#5BC0EB]">
              <FileMusic className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-[#ECEFF7]">
              Drop a MusicXML score to begin
            </h2>
            <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[#8B94A8]">
              Supports uncompressed <code className="text-[#C8D0E0]">.musicxml</code> /{' '}
              <code className="text-[#C8D0E0]">.xml</code>, compressed{' '}
              <code className="text-[#C8D0E0]">.mxl</code>, and drag-and-drop PNG/JPG/WebP stage
              backgrounds.
            </p>
            <div className="mt-5 flex items-center gap-2.5">
              <button
                type="button"
                onClick={async () => {
                  const file = await window.fermata.openFile('score');
                  if (file) await loadScoreBytes(new Uint8Array(file.bytes), file.fileName, file.filePath);
                }}
                className="rounded-md bg-[#5BC0EB] px-3.5 py-1.5 text-xs font-semibold text-[#0B0D12] transition hover:bg-[#77CCE0]"
              >
                Choose MusicXML file
              </button>
              <button
                type="button"
                onClick={() => void loadDemoScore()}
                className="flex items-center gap-1.5 rounded-md border border-[#2A3142] bg-[#161A24] px-3.5 py-1.5 text-xs font-medium text-[#E8ECF4] transition hover:bg-[#1E2433]"
              >
                <Sparkles className="h-3.5 w-3.5 text-[#E8B86D]" />
                Load Prelude Demo
              </button>
            </div>
          </div>
        )}

        {isDragging && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center border-2 border-dashed border-[#5BC0EB] bg-[#0B0D12]/80">
            <ImagePlus className="h-8 w-8 text-[#5BC0EB]" />
            <p className="mt-2 text-sm font-medium text-[#ECEFF7]">
              Drop MusicXML score or background image
            </p>
          </div>
        )}

        {(scoreError || audioError || assetWarnings.length > 0) && (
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
