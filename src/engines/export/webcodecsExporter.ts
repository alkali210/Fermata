import {
  AudioBufferSource,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  WebMOutputFormat,
  type StreamTargetChunk,
} from 'mediabunny';
import type {
  ExportRequest,
  ExportResult,
  VideoExporter,
} from '@core/interfaces/videoExporter';
import { resolveCompositionTiming } from '@core/model/timing';
import { clampTrimRange, computeExportFrameCount, frameIndexToMicros } from '@core/time/clock';
import { rationalToNumber } from '@core/time/rational';
import { ensureAacEncoderReady, selectHardwareAcceleration } from './codecProbe';

export { computeExportFrameCount };

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Export aborted', 'AbortError');
  }
}

export interface WebCodecsExporterOptions {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  hardwareAcceleration?: HardwareAcceleration;
  /** Override total frame count for short P0 benchmark runs while preserving project settings. */
  overrideFrameCount?: number;
}

/**
 * Fixed-timestep offline video exporter powered by WebCodecs + Mediabunny (EXP-01..EXP-06).
 * Streams muxed output chunks via Electron IPC to a temp file and atomically renames on completion.
 */
export class WebCodecsMediabunnyExporter implements VideoExporter {
  readonly id = 'webcodecs-mediabunny';
  private readonly options: WebCodecsExporterOptions;

  constructor(options: WebCodecsExporterOptions) {
    this.options = options;
  }

  async exportVideo(request: ExportRequest): Promise<ExportResult> {
    const { project, timeline, targetPath, audioPcm, renderFrame, onProgress, signal } = request;
    throwIfAborted(signal);

    const expCfg = project.export;
    const fpsNumber = rationalToNumber(expCfg.fps);
    const frameDurationSec = 1 / fpsNumber;

    const timing = resolveCompositionTiming(project, timeline);
    const trim = clampTrimRange(
      project.trim.startMicros,
      project.trim.endMicros ?? timing.totalDurationMicros,
      timing.totalDurationMicros,
    );
    const totalFrames =
      this.options.overrideFrameCount ??
      computeExportFrameCount(trim.startMicros, trim.endMicros, expCfg.fps);

    if (expCfg.container === 'mp4') {
      const aacState = await ensureAacEncoderReady();
      if (!aacState.nativeAac && !aacState.wasmAacRegistered) {
        throw new Error('Neither native AAC nor @mediabunny/aac-encoder is available for MP4 export');
      }
    }

    const videoCodec =
      expCfg.container === 'mp4'
        ? expCfg.videoCodec === 'h265'
          ? 'hevc'
          : 'avc'
        : 'vp9';

    const resolvedHwAccel =
      this.options.hardwareAcceleration ??
      (await selectHardwareAcceleration(
        videoCodec,
        expCfg.width,
        expCfg.height,
        expCfg.videoBitrate,
        fpsNumber,
      ));

    throwIfAborted(signal);

    let streamId: string | null = null;
    let streamClosed = false;
    let bytesWritten = 0;

    const format =
      expCfg.container === 'mp4'
        ? new Mp4OutputFormat({ fastStart: false })
        : new WebMOutputFormat();

    const writable = new WritableStream<StreamTargetChunk>({
      write: async (chunk) => {
        throwIfAborted(signal);
        if (!streamId) {
          throw new Error('Export stream is not open');
        }
        await window.fermata.exportStream.write(streamId, chunk.data, chunk.position);
        bytesWritten = Math.max(bytesWritten, chunk.position + chunk.data.byteLength);
      },
    });

    const target = new StreamTarget(writable, {
      chunked: true,
      chunkSize: 1024 * 1024, // 1 MiB chunking keeps IPC overhead minimal with bounded RAM
    });
    const output = new Output({ format, target });

    const videoSource = new CanvasSource(this.options.canvas, {
      codec: videoCodec,
      quality: new Quality({ bitrate: expCfg.videoBitrate }),
      hardwareAcceleration: resolvedHwAccel,
    });
    output.addVideoTrack(videoSource, { frameRate: fpsNumber });

    let audioSource: AudioBufferSource | null = null;
    const hasAudio = Boolean(
      audioPcm &&
        audioPcm.channels.length >= 1 &&
        (audioPcm.channels[0]?.length ?? 0) > 0 &&
        project.audio.source !== 'silent' &&
        !project.audio.muted,
    );
    const audioCodecName = expCfg.container === 'mp4' ? 'aac' : 'opus';

    if (hasAudio && audioPcm) {
      audioSource = new AudioBufferSource({
        codec: audioCodecName,
        quality: new Quality({ bitrate: expCfg.audioBitrate }),
      });
      output.addAudioTrack(audioSource);
    }

    const startWall = performance.now();

    try {
      const openRes = await window.fermata.exportStream.open(targetPath);
      streamId = openRes.streamId;
      throwIfAborted(signal);

      await output.start();

      if (audioSource && audioPcm) {
        throwIfAborted(signal);
        const chCount = audioPcm.channels.length;
        const sampleCount = audioPcm.channels[0]!.length;
        const audioBuffer = new AudioBuffer({
          length: sampleCount,
          numberOfChannels: chCount,
          sampleRate: audioPcm.sampleRate,
        });
        for (let c = 0; c < chCount; c++) {
          const src = audioPcm.channels[c]!;
          const dst = audioBuffer.getChannelData(c);
          dst.set(src);
        }
        await audioSource.add(audioBuffer);
        audioSource.close();
      }

      for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
        throwIfAborted(signal);

        const relMicros = frameIndexToMicros(frameIndex, expCfg.fps);
        const compMicros = (trim.startMicros + relMicros) as typeof relMicros;

        await renderFrame(compMicros, frameIndex, frameDurationSec);
        await videoSource.add(relMicros / 1_000_000, frameDurationSec);

        if (onProgress && (frameIndex % 10 === 0 || frameIndex === totalFrames - 1)) {
          const elapsedMs = performance.now() - startWall;
          const currentFps = elapsedMs > 0 ? ((frameIndex + 1) / elapsedMs) * 1000 : 0;
          const remaining = totalFrames - (frameIndex + 1);
          const etaSeconds = currentFps > 0 ? remaining / currentFps : 0;
          onProgress({
            frame: frameIndex + 1,
            totalFrames,
            elapsedMs,
            currentFps,
            etaSeconds,
            bytesWritten,
          });
        }
      }

      throwIfAborted(signal);
      videoSource.close();
      await output.finalize();
      throwIfAborted(signal);

      const fin = await window.fermata.exportStream.finalize(streamId);
      streamClosed = true;

      const totalElapsedMs = performance.now() - startWall;
      return {
        targetPath: fin.targetPath,
        bytesWritten: fin.bytesWritten,
        totalFrames,
        durationMs: totalElapsedMs,
        averageFps: totalElapsedMs > 0 ? (totalFrames / totalElapsedMs) * 1000 : 0,
        videoCodec,
        audioCodec: hasAudio ? audioCodecName : null,
      };
    } catch (err) {
      await output.cancel().catch(() => {});
      if (streamId && !streamClosed) {
        await window.fermata.exportStream.abort(streamId).catch(() => {});
      }
      throw err;
    }
  }
}
