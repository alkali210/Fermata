import { useEffect, useRef, useState } from 'react';
import { BasicMIDI } from 'spessasynth_core';
import { WorkletSynthesizer } from 'spessasynth_lib';
import {
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  type ProjectDocument,
} from '@core/model/project';
import { createTimelineIR, type PerformanceNoteEvent, type TimelineIR } from '@core/model/timeline';
import { createParticleSystemState } from '@core/model/visualState';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational, FPS_60 } from '@core/time/rational';
import { generateBuiltInPianoSf2 } from '@engines/audio/sf2Generator';
import {
  buildMidiBytesFromTimeline,
  detectAudioOnsetsMs,
  renderTimelineOfflinePcm,
} from '@engines/audio/spessaEngine';
import { runCodecProbe, type CodecProbeReport } from '@engines/export/codecProbe';
import { WebCodecsMediabunnyExporter } from '@engines/export/webcodecsExporter';
import { WebGpuOffscreenRenderer } from '@engines/renderer/offscreenRenderer';
import {
  initializeWebGpuContext,
  type WebGpuDiagnostics,
} from '@engines/renderer/webgpuContext';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import { renderScoreWithVerovio } from '@engines/score/verovioEngine';

interface BenchmarkSpecResult {
  name: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
  container: 'mp4' | 'webm';
  videoCodec: string;
  audioCodec: string | null;
  targetPath: string;
  durationMs: number;
  averageFps: number;
  targetFps: number;
  bytesWritten: number;
  peakJsHeapMb: number | null;
  passed: boolean;
  error?: string;
}

interface P0FullReport {
  timestampIso: string;
  platform: string;
  webgpu: WebGpuDiagnostics | { available: false; errorMessage: string };
  colorCalibration: {
    passed: boolean;
    sampledRgba: [number, number, number, number] | null;
    error?: string;
  };
  renderOnly1080p: {
    frames: number;
    durationMs: number;
    fps: number;
  } | null;
  risk1CodecProbe: CodecProbeReport | null;
  risk2ExportBenchmarks: BenchmarkSpecResult[];
  risk3Verovio: {
    passed: boolean;
    verovioVersion: string;
    grandStaffNotes: number;
    repeatNotesExpanded: number;
    timemapEntries: number;
    svgWidth: number;
    svgHeight: number;
    cornerAlpha: number;
    opaquePixelCount: number;
    error?: string;
  };
  risk4SpessaSynth: {
    passed: boolean;
    expectedOnsetsMs: number[];
    offlineOnsetsMs: number[];
    workletOnsetsMs: number[];
    maxOfflineErrorMs: number;
    maxWorkletDriftMs: number;
    error?: string;
  };
  overallPassed: boolean;
}

function getHeapMb(): number | null {
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return mem ? Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10 : null;
}

async function rasterizeSvgWithTransparencyCheck(
  svg: string,
  targetWidth: number,
  targetHeight: number,
): Promise<{
  bitmap: ImageBitmap;
  cornerAlpha: number;
  opaquePixelCount: number;
}> {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'sync';
    await new Promise<void>((resolveImg, rejectImg) => {
      img.onload = () => resolveImg();
      img.onerror = () => rejectImg(new Error('Failed to load Verovio SVG into Image'));
      img.src = url;
    });

    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) throw new Error('Failed to obtain 2D context for SVG rasterization');
    ctx2d.clearRect(0, 0, targetWidth, targetHeight);
    ctx2d.drawImage(img, 0, 0, targetWidth, targetHeight);

    const imgData = ctx2d.getImageData(0, 0, targetWidth, targetHeight).data;
    const cornerAlpha = imgData[3] ?? 255;
    let opaquePixelCount = 0;
    for (let i = 3; i < imgData.length; i += 4) {
      if ((imgData[i] ?? 0) > 16) opaquePixelCount++;
    }
    const bitmap = await createImageBitmap(canvas);
    return { bitmap, cornerAlpha, opaquePixelCount };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function createDensePianoTimeline(durationSeconds: number): TimelineIR {
  const notes: PerformanceNoteEvent[] = [];
  const stepMs = 125; // 8 notes/sec across RH + LH -> high density waterfall + particles
  const totalSteps = Math.floor((durationSeconds * 1000) / stepMs);
  const rhScale = [60, 62, 64, 67, 69, 72, 74, 76, 79, 81, 84];
  const lhScale = [36, 40, 43, 48, 52, 55];

  for (let i = 0; i < totalSteps; i++) {
    const startUs = i * stepMs * 1000;
    const endUs = startUs + 320_000;
    const rhPitch = rhScale[i % rhScale.length]!;
    const rhHarm = rhScale[(i + 2) % rhScale.length]!;
    notes.push({
      id: `rh-${i}-a`,
      midiPitch: rhPitch,
      velocity: 92,
      startMicros: asPerformanceMicros(startUs),
      endMicros: asPerformanceMicros(endUs),
      trackId: 'rh',
      staff: 1,
      voice: 1,
      scoreNoteIds: [],
      repeatOccurrence: 0,
    });
    notes.push({
      id: `rh-${i}-b`,
      midiPitch: rhHarm,
      velocity: 84,
      startMicros: asPerformanceMicros(startUs),
      endMicros: asPerformanceMicros(endUs),
      trackId: 'rh',
      staff: 1,
      voice: 1,
      scoreNoteIds: [],
      repeatOccurrence: 0,
    });
    if (i % 2 === 0) {
      const lhPitch = lhScale[(i / 2) % lhScale.length]!;
      notes.push({
        id: `lh-${i}`,
        midiPitch: lhPitch,
        velocity: 88,
        startMicros: asPerformanceMicros(startUs),
        endMicros: asPerformanceMicros(startUs + 500_000),
        trackId: 'lh',
        staff: 2,
        voice: 5,
        scoreNoteIds: [],
        repeatOccurrence: 0,
      });
    }
  }

  return createTimelineIR({
    title: 'P0 Dense Benchmark Etude',
    durationMicros: asPerformanceMicros(durationSeconds * 1_000_000),
    tracks: [
      { id: 'rh', name: 'Right Hand', staff: 1, visible: true, muted: false, colorHex: '#38bdf8' },
      { id: 'lh', name: 'Left Hand', staff: 2, visible: true, muted: false, colorHex: '#a855f7' },
    ],
    scoreNotes: [],
    performanceNotes: notes,
    tempoMap: [{ startMicros: asPerformanceMicros(0), bpm: 120, beatUnit: createRational(1, 4) }],
    pedalEvents: [
      {
        startMicros: asPerformanceMicros(500_000),
        endMicros: asPerformanceMicros(Math.max(1_000_000, durationSeconds * 1_000_000 - 500_000)),
        kind: 'sustain',
        value: 127,
      },
    ],
    repeatOccurrences: [],
  });
}

function createOnsetTestTimeline(): TimelineIR {
  const onsetsMs = [0, 500, 1000, 1500];
  const pitches = [60, 64, 67, 72];
  return createTimelineIR({
    title: 'P0 Onset Drift Test',
    durationMicros: asPerformanceMicros(2_000_000),
    tracks: [
      { id: 'rh', name: 'Right Hand', staff: 1, visible: true, muted: false, colorHex: '#38bdf8' },
    ],
    scoreNotes: [],
    performanceNotes: onsetsMs.map((ms, i) => ({
      id: `on-${i}`,
      midiPitch: pitches[i]!,
      velocity: 105,
      startMicros: asPerformanceMicros(ms * 1000),
      endMicros: asPerformanceMicros((ms + 180) * 1000),
      trackId: 'rh',
      staff: 1,
      voice: 1,
      scoreNoteIds: [],
      repeatOccurrence: 0,
    })),
    tempoMap: [{ startMicros: asPerformanceMicros(0), bpm: 120, beatUnit: createRational(1, 4) }],
    pedalEvents: [],
    repeatOccurrences: [],
  });
}

export function P0VerificationApp() {
  const [logs, setLogs] = useState<string[]>([]);
  const [status, setStatus] = useState<'idle' | 'running' | 'passed' | 'failed'>('idle');
  const [report, setReport] = useState<P0FullReport | null>(null);
  const startedRef = useRef(false);

  const appendLog = (msg: string) => {
    setLogs((prev) => [...prev, `[${new Date().toISOString().slice(11, 23)}] ${msg}`]);
  };

  async function runAllP0Checks() {
    if (status === 'running') return;
    setStatus('running');
    setLogs([]);

    const cfg = await window.fermata.getP0Config();
    const platformName = window.fermata.platform;
    appendLog(`Starting P0 verification on platform=${platformName}`);

    // --- Risk #1: Codec Probe ---
    appendLog('Risk #1: Probing WebCodecs VideoEncoder / AudioEncoder + Mediabunny smoke mux...');
    const codecReport = await runCodecProbe();
    appendLog(
      `Risk #1 complete: nativeAAC=${codecReport.nativeAacSupported}, wasmAAC=${codecReport.wasmAacRegisteredSupported}, smoke=${codecReport.smokeTests.map((s) => `${s.name}:${s.passed ? 'OK' : 'FAIL'}`).join(', ')}`,
    );

    // --- Risk #3: Verovio WASM + Transparency + Repeat Timemap ---
    appendLog('Risk #3: Testing Verovio WASM + MusicXML fixtures + SVG transparency...');
    let scoreBitmap: ImageBitmap | null = null;
    let risk3: P0FullReport['risk3Verovio'] = {
      passed: false,
      verovioVersion: '',
      grandStaffNotes: 0,
      repeatNotesExpanded: 0,
      timemapEntries: 0,
      svgWidth: 1600,
      svgHeight: 280,
      cornerAlpha: 255,
      opaquePixelCount: 0,
    };
    try {
      const importer = new MusicXmlImporter();
      const grandBytes = await window.fermata.readProjectFile(
        'tests/fixtures/musicxml/01_grand_staff_chords.musicxml',
      );
      const repeatBytes = await window.fermata.readProjectFile(
        'tests/fixtures/musicxml/03_repeats_volta.musicxml',
      );
      const grandRes = await importer.importFromBytes(grandBytes, '01_grand_staff_chords.musicxml');
      const repeatRes = await importer.importFromBytes(repeatBytes, '03_repeats_volta.musicxml');

      const vrv = await renderScoreWithVerovio(grandRes.scoreAsset.rawXml!, {
        preferEncodedBreaks: true,
        pageWidth: 2200,
        scale: 42,
        theme: { inkColor: '#f4f4f5', highlightColor: '#38bdf8' },
      });

      const raster = await rasterizeSvgWithTransparencyCheck(vrv.svgs[0]!, 1600, 280);
      scoreBitmap = raster.bitmap;

      const passed =
        vrv.pageCount >= 1 &&
        raster.cornerAlpha === 0 &&
        raster.opaquePixelCount > 1000 &&
        (repeatRes.timelineIR.timemap?.length ?? 0) > 0 &&
        repeatRes.timelineIR.performanceNotes.filter((n) => n.midiPitch === 72).length === 2;

      risk3 = {
        passed,
        verovioVersion: vrv.version,
        grandStaffNotes: grandRes.timelineIR.performanceNotes.length,
        repeatNotesExpanded: repeatRes.timelineIR.performanceNotes.length,
        timemapEntries: repeatRes.timelineIR.timemap?.length ?? 0,
        svgWidth: 1600,
        svgHeight: 280,
        cornerAlpha: raster.cornerAlpha,
        opaquePixelCount: raster.opaquePixelCount,
      };
      appendLog(
        `Risk #3 complete: v${vrv.version}, cornerAlpha=${raster.cornerAlpha}, inkPixels=${raster.opaquePixelCount}`,
      );
    } catch (err) {
      risk3.error = (err as Error).message;
      appendLog(`Risk #3 FAILED: ${risk3.error}`);
    }

    // --- Risk #4: SpessaSynth Offline vs WorkletSynthesizer Parity ---
    appendLog('Risk #4: Comparing SpessaSynthProcessor offline vs WorkletSynthesizer onset timing...');
    let risk4: P0FullReport['risk4SpessaSynth'] = {
      passed: false,
      expectedOnsetsMs: [0, 500, 1000, 1500],
      offlineOnsetsMs: [],
      workletOnsetsMs: [],
      maxOfflineErrorMs: 999,
      maxWorkletDriftMs: 999,
    };
    try {
      const onsetTimeline = createOnsetTestTimeline();
      const sf2Buf = generateBuiltInPianoSf2();
      const offlinePcm = await renderTimelineOfflinePcm(onsetTimeline, {
        sampleRate: 48000,
        soundBankBuffer: sf2Buf,
        tailSeconds: 0.25,
      });
      const offlineOnsets = detectAudioOnsetsMs(offlinePcm.channels[0], 48000, 0.015, 200);

      // Render via spessasynth_lib WorkletSynthesizer in OfflineAudioContext
      const sampleRate = 48000;
      const sampleCount = Math.ceil(2.25 * sampleRate);
      const offlineAudioCtx = new OfflineAudioContext(2, sampleCount, sampleRate);
      const workletBytes = await window.fermata.readProjectFile(
        'node_modules/spessasynth_lib/dist/spessasynth_processor.min.js',
      );
      const workletBlobUrl = URL.createObjectURL(
        new Blob([new Uint8Array(workletBytes)], { type: 'application/javascript' }),
      );
      try {
        await offlineAudioCtx.audioWorklet.addModule(workletBlobUrl);
        const workletSynth = new WorkletSynthesizer(offlineAudioCtx);
        await workletSynth.isReady;
        workletSynth.connect(offlineAudioCtx.destination);
        const midiBytes = buildMidiBytesFromTimeline(onsetTimeline);
        const midiAb = midiBytes.slice().buffer;
        const parsedMidi = BasicMIDI.fromArrayBuffer(midiAb, 'onset-test.mid');
        await workletSynth.startOfflineRender({
          midiSequence: parsedMidi,
          loopCount: 0,
          soundBankList: [{ bankOffset: 0, soundBankBuffer: sf2Buf }],
        });
        const renderedAudioBuf = await offlineAudioCtx.startRendering();
        const workletOnsets = detectAudioOnsetsMs(
          renderedAudioBuf.getChannelData(0),
          sampleRate,
          0.015,
          200,
        );

        let maxOfflineErr = 999;
        let maxWorkletDrift = 999;
        if (offlineOnsets.length === 4 && workletOnsets.length === 4) {
          maxOfflineErr = Math.max(
            ...offlineOnsets.map((t, idx) => Math.abs(t - risk4.expectedOnsetsMs[idx]!)),
          );
          maxWorkletDrift = Math.max(
            ...workletOnsets.map((t, idx) => Math.abs(t - offlineOnsets[idx]!)),
          );
        }
        risk4 = {
          passed: offlineOnsets.length === 4 && workletOnsets.length === 4 && maxOfflineErr <= 3 && maxWorkletDrift <= 5,
          expectedOnsetsMs: [0, 500, 1000, 1500],
          offlineOnsetsMs: offlineOnsets,
          workletOnsetsMs: workletOnsets,
          maxOfflineErrorMs: Math.round(maxOfflineErr * 100) / 100,
          maxWorkletDriftMs: Math.round(maxWorkletDrift * 100) / 100,
        };
        appendLog(
          `Risk #4 complete: offlineErr=${risk4.maxOfflineErrorMs}ms, workletDrift=${risk4.maxWorkletDriftMs}ms`,
        );
      } finally {
        URL.revokeObjectURL(workletBlobUrl);
      }
    } catch (err) {
      risk4.error = (err as Error).message;
      appendLog(`Risk #4 FAILED: ${risk4.error}`);
    }

    // --- Risk #2: WebGPU + VideoFrame + Streaming Export Benchmarks ---
    appendLog('Risk #2: Initializing WebGPU high-performance adapter...');
    let webgpuDiag: P0FullReport['webgpu'];
    let colorCalibration: P0FullReport['colorCalibration'] = {
      passed: false,
      sampledRgba: null,
    };
    let renderOnly1080p: P0FullReport['renderOnly1080p'] = null;
    const benchmarks: BenchmarkSpecResult[] = [];

    try {
      const gpuCtx = await initializeWebGpuContext();
      webgpuDiag = gpuCtx.diagnostics;
      appendLog(
        `WebGPU adapter: ${gpuCtx.diagnostics.adapterDescription} (${gpuCtx.diagnostics.adapterVendor}), rgba16float=${gpuCtx.diagnostics.supportsRgba16FloatRenderable}`,
      );

      const denseTimeline = createDensePianoTimeline(10);
      const visual = createDefaultVisualPreset();
      visual.background = {
        kind: 'linear-gradient',
        angleDegrees: 160,
        stops: [
          { position: 0, colorHex: '#09090b' },
          { position: 1, colorHex: '#1e1b4b' },
        ],
      };

      // Pre-render 10s stereo PCM audio once for muxing benchmarks
      const benchAudio = await renderTimelineOfflinePcm(denseTimeline, {
        sampleRate: 48000,
        tailSeconds: 0.3,
      });

      // Color calibration + Render-only 1080p benchmark
      const r1080 = new WebGpuOffscreenRenderer(gpuCtx, 1920, 1080);
      if (scoreBitmap) r1080.setScoreImageBitmap(scoreBitmap);

      try {
        r1080.renderColorCalibrationFrame();
        await gpuCtx.device.queue.onSubmittedWorkDone();
        const vf = new VideoFrame(r1080.canvas, { timestamp: 0 });
        try {
          const readCanvas = new OffscreenCanvas(64, 64);
          const readCtx = readCanvas.getContext('2d');
          if (!readCtx) throw new Error('2D context unavailable for calibration check');
          readCtx.drawImage(vf, 0, 0, 64, 64);
          const px = readCtx.getImageData(32, 32, 1, 1).data;
          const sampled: [number, number, number, number] = [
            px[0] ?? 0,
            px[1] ?? 0,
            px[2] ?? 0,
            px[3] ?? 0,
          ];
          const colorOk = sampled[2] > sampled[1] && sampled[1] > sampled[0] && sampled[2] > 180;
          colorCalibration = { passed: colorOk, sampledRgba: sampled };
          appendLog(
            `Color calibration OffscreenCanvas->VideoFrame: rgba(${sampled.join(',')}) passed=${colorOk}`,
          );
        } finally {
          vf.close();
        }

        const renderFrames = 300;
        const pState = createParticleSystemState(visual.particles.seed);
        const t0 = performance.now();
        for (let i = 0; i < renderFrames; i++) {
          r1080.renderFrame({
            timeline: denseTimeline,
            compositionMicros: i * 16_667,
            dtSeconds: 1 / 60,
            visual,
            particleState: pState,
          });
        }
        await gpuCtx.device.queue.onSubmittedWorkDone();
        const renderMs = performance.now() - t0;
        renderOnly1080p = {
          frames: renderFrames,
          durationMs: Math.round(renderMs),
          fps: Math.round(((renderFrames / renderMs) * 1000) * 10) / 10,
        };
        appendLog(`Render-only 1080p (${renderFrames}f): ${renderOnly1080p.fps} fps`);
      } finally {
        r1080.destroy();
      }

      // End-to-end streaming export benchmarks
      const mp4AvcOk = codecReport.smokeTests.find((s) => s.videoCodec === 'avc')?.passed ?? false;
      const mp4HevcOk = codecReport.smokeTests.find((s) => s.videoCodec === 'hevc')?.passed ?? false;
      const chosenMp4Video: 'h264' | 'h265' = mp4AvcOk ? 'h264' : mp4HevcOk ? 'h265' : 'h264';

      const specs: Array<{
        name: string;
        width: number;
        height: number;
        frames: number;
        targetFps: number;
        container: 'mp4' | 'webm';
        bitrate: number;
        fileName: string;
      }> = [
        {
          name: '1080p @ 60fps (MP4)',
          width: 1920,
          height: 1080,
          frames: 600,
          targetFps: 240,
          container: 'mp4',
          bitrate: 16_000_000,
          fileName: 'p0-1080p-h264.mp4',
        },
        {
          name: '1440p @ 60fps (MP4)',
          width: 2560,
          height: 1440,
          frames: 360,
          targetFps: 180,
          container: 'mp4',
          bitrate: 28_000_000,
          fileName: 'p0-1440p-h264.mp4',
        },
        {
          name: '2160p 4K @ 60fps (MP4)',
          width: 3840,
          height: 2160,
          frames: 240,
          targetFps: 120,
          container: 'mp4',
          bitrate: 48_000_000,
          fileName: 'p0-2160p-h264.mp4',
        },
        {
          name: '1080p @ 60fps (WebM VP9+Opus)',
          width: 1920,
          height: 1080,
          frames: 120,
          targetFps: 60,
          container: 'webm',
          bitrate: 14_000_000,
          fileName: 'p0-1080p-vp9.webm',
        },
      ];

      for (const spec of specs) {
        appendLog(`Benchmarking ${spec.name} (${spec.frames} frames)...`);
        const renderer = new WebGpuOffscreenRenderer(gpuCtx, spec.width, spec.height);
        if (scoreBitmap) renderer.setScoreImageBitmap(scoreBitmap);
        const pState = createParticleSystemState(visual.particles.seed);
        let peakHeap = getHeapMb();

        try {
          const proj: ProjectDocument = createDefaultProjectDocument(spec.name);
          proj.visual = visual;
          proj.export =
            spec.container === 'mp4'
              ? {
                  width: spec.width,
                  height: spec.height,
                  fps: FPS_60,
                  videoBitrate: spec.bitrate,
                  audioBitrate: 192_000,
                  container: 'mp4',
                  videoCodec: chosenMp4Video,
                  audioCodec: 'aac',
                }
              : {
                  width: spec.width,
                  height: spec.height,
                  fps: FPS_60,
                  videoBitrate: spec.bitrate,
                  audioBitrate: 192_000,
                  container: 'webm',
                  videoCodec: 'vp9',
                  audioCodec: 'opus',
                };

          const exporter = new WebCodecsMediabunnyExporter({
            canvas: renderer.canvas,
            hardwareAcceleration: 'prefer-hardware',
            overrideFrameCount: spec.frames,
          });

          const res = await exporter.exportVideo({
            project: proj,
            timeline: denseTimeline,
            targetPath: spec.fileName,
            audioPcm: {
              sampleRate: benchAudio.sampleRate,
              channels: benchAudio.channels,
            },
            renderFrame: (compMicros, _idx, dtSec) => {
              renderer.renderFrame({
                timeline: denseTimeline,
                compositionMicros: compMicros,
                dtSeconds: dtSec,
                visual,
                particleState: pState,
              });
              const curHeap = getHeapMb();
              if (curHeap !== null && (peakHeap === null || curHeap > peakHeap)) {
                peakHeap = curHeap;
              }
            },
          });

          const avgFps = Math.round(res.averageFps * 10) / 10;
          benchmarks.push({
            name: spec.name,
            width: spec.width,
            height: spec.height,
            fps: 60,
            frames: spec.frames,
            container: spec.container,
            videoCodec: res.videoCodec,
            audioCodec: res.audioCodec,
            targetPath: res.targetPath,
            durationMs: Math.round(res.durationMs),
            averageFps: avgFps,
            targetFps: spec.targetFps,
            bytesWritten: res.bytesWritten,
            peakJsHeapMb: peakHeap,
            passed: res.bytesWritten > 1024,
          });
          appendLog(
            `  -> ${spec.name}: ${avgFps} fps (target ${spec.targetFps} fps), ${(res.bytesWritten / 1024).toFixed(1)} KB, heap=${peakHeap ?? 'n/a'} MB`,
          );
        } catch (err) {
          benchmarks.push({
            name: spec.name,
            width: spec.width,
            height: spec.height,
            fps: 60,
            frames: spec.frames,
            container: spec.container,
            videoCodec: spec.container === 'mp4' ? chosenMp4Video : 'vp9',
            audioCodec: spec.container === 'mp4' ? 'aac' : 'opus',
            targetPath: spec.fileName,
            durationMs: 0,
            averageFps: 0,
            targetFps: spec.targetFps,
            bytesWritten: 0,
            peakJsHeapMb: peakHeap,
            passed: false,
            error: (err as Error).message,
          });
          appendLog(`  -> ${spec.name} FAILED: ${(err as Error).message}`);
        } finally {
          renderer.destroy();
        }
      }
    } catch (err) {
      webgpuDiag = {
        available: false,
        errorMessage: (err as Error).message,
      };
      appendLog(`Risk #2 WebGPU FAILED: ${(err as Error).message}`);
    } finally {
      scoreBitmap?.close();
    }

    const overallPassed =
      webgpuDiag.available &&
      colorCalibration.passed &&
      codecReport.smokeTests.some((s) => s.container === 'mp4' && s.passed) &&
      codecReport.smokeTests.some((s) => s.container === 'webm' && s.passed) &&
      benchmarks.length > 0 &&
      benchmarks.every((b) => b.passed) &&
      risk3.passed &&
      risk4.passed;

    const fullReport: P0FullReport = {
      timestampIso: new Date().toISOString(),
      platform: platformName,
      webgpu: webgpuDiag,
      colorCalibration,
      renderOnly1080p,
      risk1CodecProbe: codecReport,
      risk2ExportBenchmarks: benchmarks,
      risk3Verovio: risk3,
      risk4SpessaSynth: risk4,
      overallPassed,
    };

    setReport(fullReport);
    setStatus(overallPassed ? 'passed' : 'failed');
    appendLog(`P0 Verification finished. overallPassed=${overallPassed}`);

    if (cfg.verifyReportPath) {
      await window.fermata.writeJsonFile(cfg.verifyReportPath, fullReport);
      await window.fermata.quitWithCode(overallPassed ? 0 : 1);
    }
  }

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void window.fermata.getP0Config().then((cfg) => {
      if (cfg.verifyReportPath) {
        void runAllP0Checks();
      }
    });
  }, []);

  return (
    <main className="min-h-screen bg-zinc-950 p-6 text-zinc-100">
      <div className="mx-auto max-w-5xl space-y-5">
        <header className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/70 px-5 py-4">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">
              Fermata v0.1 — P0 Empirical Verification Workbench
            </h1>
            <p className="text-sm text-zinc-400">
              Native WebGPU WGSL + WebCodecs/Mediabunny + Verovio WASM + SpessaSynth
            </p>
          </div>
          <button
            type="button"
            onClick={() => void runAllP0Checks()}
            disabled={status === 'running'}
            className="rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950 transition hover:bg-sky-400 disabled:opacity-50"
          >
            {status === 'running' ? 'Running P0 Suite...' : 'Run P0 Verification'}
          </button>
        </header>

        {report && (
          <section className="grid grid-cols-2 gap-4">
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-sm">
              <h2 className="font-semibold text-zinc-200">WebGPU & Color Calibration</h2>
              <p className="mt-1 text-zinc-400">
                Adapter:{' '}
                {report.webgpu.available
                  ? `${report.webgpu.adapterDescription} (${report.webgpu.adapterVendor})`
                  : report.webgpu.errorMessage}
              </p>
              <p className="text-zinc-400">
                Color Calibration: {report.colorCalibration.passed ? 'PASS' : 'FAIL'}{' '}
                {report.colorCalibration.sampledRgba
                  ? `rgba(${report.colorCalibration.sampledRgba.join(',')})`
                  : ''}
              </p>
              <p className="text-zinc-400">
                1080p Render-Only: {report.renderOnly1080p ? `${report.renderOnly1080p.fps} fps` : 'n/a'}
              </p>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-sm">
              <h2 className="font-semibold text-zinc-200">Verovio & SpessaSynth Parity</h2>
              <p className="mt-1 text-zinc-400">
                Verovio v{report.risk3Verovio.verovioVersion}:{' '}
                {report.risk3Verovio.passed ? 'PASS' : 'FAIL'} (cornerAlpha=
                {report.risk3Verovio.cornerAlpha}, inkPixels={report.risk3Verovio.opaquePixelCount})
              </p>
              <p className="text-zinc-400">
                SpessaSynth Drift: {report.risk4SpessaSynth.passed ? 'PASS' : 'FAIL'} (offlineErr=
                {report.risk4SpessaSynth.maxOfflineErrorMs}ms, workletDrift=
                {report.risk4SpessaSynth.maxWorkletDriftMs}ms)
              </p>
            </div>
          </section>
        )}

        {report && report.risk2ExportBenchmarks.length > 0 && (
          <section className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-zinc-800 bg-zinc-900 text-zinc-400">
                <tr>
                  <th className="px-4 py-2">Export Profile</th>
                  <th className="px-4 py-2">Codecs</th>
                  <th className="px-4 py-2">Measured FPS</th>
                  <th className="px-4 py-2">Target FPS</th>
                  <th className="px-4 py-2">Size</th>
                  <th className="px-4 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {report.risk2ExportBenchmarks.map((b) => (
                  <tr key={b.name}>
                    <td className="px-4 py-2 font-medium">{b.name}</td>
                    <td className="px-4 py-2 text-zinc-400">
                      {b.videoCodec} + {b.audioCodec ?? 'none'}
                    </td>
                    <td className="px-4 py-2 font-mono">{b.averageFps}</td>
                    <td className="px-4 py-2 font-mono text-zinc-400">{b.targetFps}</td>
                    <td className="px-4 py-2 font-mono text-zinc-400">
                      {(b.bytesWritten / 1024).toFixed(1)} KB
                    </td>
                    <td className="px-4 py-2">
                      {b.passed ? (
                        <span className="text-emerald-400">PASS</span>
                      ) : (
                        <span className="text-rose-400">FAIL {b.error}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
          <h2 className="text-sm font-semibold text-zinc-300">Live Verification Log</h2>
          <pre className="mt-2 max-h-72 overflow-auto font-mono text-xs text-zinc-400">
            {logs.length > 0 ? logs.join('\n') : 'Ready to run P0 empirical verification suite.'}
          </pre>
        </section>
      </div>
    </main>
  );
}
