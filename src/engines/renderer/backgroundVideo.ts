import { CanvasSink, CustomSource, Input, MP4, QTFF, WEBM, type WrappedCanvas } from 'mediabunny';
import { microsToSeconds, secondsToMicros } from '@core/time/clock';
import type { BackgroundVideoFileAccess } from '@core/interfaces/backgroundVideoFileAccess';

const MAX_READ_BYTES = 8 * 1024 * 1024;
// Match the minimum WebGPU texture limit required by the renderer, including for portrait video.
const MAX_FRAME_DIMENSION = 4096;
const MAX_SEQUENTIAL_STEP_MICROS = 250_000;
const TIMESTAMP_EPSILON = 1e-10;

export interface BackgroundVideo {
  /** Read serially. Upload the returned pooled canvas before requesting another frame. */
  frameAt(compositionMicros: number): Promise<HTMLCanvasElement | OffscreenCanvas | null>;
  dispose(): void;
}

function readInChunks(
  read: (start: number, end: number) => Promise<Uint8Array>,
  start: number,
  end: number,
): Promise<Uint8Array> | ReadableStream<Uint8Array> {
  if (end - start <= MAX_READ_BYTES) return read(start, end);

  let offset = start;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = Math.min(end, offset + MAX_READ_BYTES);
      const bytes = await read(offset, next);
      if (offset === end) return; // Canceled while waiting for IPC.
      if (bytes.byteLength !== next - offset) throw new Error('Incomplete background video read');
      offset = next;
      controller.enqueue(bytes);
      if (offset === end) controller.close();
    },
    cancel() {
      offset = end;
    },
  }, { highWaterMark: 0 });
}

function backgroundVideoError(action: 'open' | 'decode', filePath: string, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`Could not ${action} background video "${filePath}": ${reason}`, { cause: error });
}

export async function openBackgroundVideo(
  filePath: string,
  bridge: BackgroundVideoFileAccess,
): Promise<BackgroundVideo> {
  const info = await bridge.getBackgroundVideoInfo(filePath).catch((error: unknown) => {
    throw backgroundVideoError('open', filePath, error);
  });
  const read = (start: number, end: number) => bridge.readBackgroundVideoRange(info.filePath, start, end);
  let prefetchError: unknown;
  const input = new Input({
    formats: [MP4, QTFF, WEBM],
    source: new CustomSource({
      getSize: () => info.size,
      read: (start, end) => readInChunks(read, start, end),
      prefetchProfile: 'fileSystem',
      handleUnhandledError: (reason) => { prefetchError ??= reason; },
    }),
  });

  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('No video track');
    if (!(await track.canDecode())) throw new Error('Video codec is not supported');

    const [firstTimestamp, endTimestamp, width, height] = await Promise.all([
      track.getFirstTimestampOrNull(),
      track.computeDurationOrNull(),
      track.getDisplayWidth(),
      track.getDisplayHeight(),
    ]);
    if (prefetchError !== undefined) throw prefetchError;
    if (firstTimestamp === null || endTimestamp === null) throw new Error('Video track is empty');
    const durationMicros = secondsToMicros(endTimestamp - firstTimestamp);
    if (durationMicros <= 0) throw new Error('Video track has no positive duration');

    const scale = MAX_FRAME_DIMENSION / Math.max(width, height);
    let sink: CanvasSink | null = new CanvasSink(track, scale < 1 ? {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      fit: 'fill',
      poolSize: 2,
    } : { poolSize: 2 });
    let iterator: ReturnType<CanvasSink['canvases']> | null = null;
    let current: WrappedCanvas | null = null;
    let lookahead: WrappedCanvas | null = null;
    let exhausted = false;
    let lastCycle = -1;
    let lastCompositionMicros = 0;

    return {
      async frameAt(compositionMicros) {
        if (!sink) return null;
        const elapsedMicros = Math.max(0, compositionMicros);
        const cycle = Math.floor(elapsedMicros / durationMicros);
        const timestamp = firstTimestamp + microsToSeconds(elapsedMicros % durationMicros);
        const step = elapsedMicros - lastCompositionMicros;

        try {
          if (prefetchError !== undefined) throw prefetchError;
          if (!iterator || cycle !== lastCycle || step < 0 || step > MAX_SEQUENTIAL_STEP_MICROS) {
            if (iterator) await iterator.return();
            if (!sink) return null;
            // The range sink seeks via a keyframe and includes the frame active at the start timestamp.
            iterator = sink.canvases(timestamp);
            current = lookahead = null;
            exhausted = false;
          }
          lastCycle = cycle;
          lastCompositionMicros = elapsedMicros;

          // Keep one frame of lookahead. Like CanvasSink.getCanvas, hold the last presented
          // frame through timestamp gaps instead of flashing the fallback background.
          while (!exhausted) {
            if (!lookahead) {
              const result = await iterator.next();
              if (!sink) return null;
              if (result.done) {
                if (!current) throw new Error('Video track has no decodable frames');
                exhausted = true;
                break;
              }
              lookahead = result.value;
            }
            if (lookahead.timestamp - timestamp > TIMESTAMP_EPSILON) break;
            current = lookahead;
            lookahead = null;
          }
          if (prefetchError !== undefined) throw prefetchError;
          return (current ?? lookahead)?.canvas ?? null;
        } catch (error) {
          if (!sink) return null;
          throw backgroundVideoError('decode', filePath, error);
        }
      },
      dispose() {
        if (!sink) return;
        sink = null;
        input.dispose();
        void iterator?.return();
        iterator = current = lookahead = null;
      },
    };
  } catch (error) {
    input.dispose();
    throw backgroundVideoError('open', filePath, error);
  }
}
