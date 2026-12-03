import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomSourceOptions, WrappedCanvas } from 'mediabunny';
import { openBackgroundVideo } from '@engines/renderer/backgroundVideo';

const media = vi.hoisted(() => ({
  openTrack: vi.fn(),
  canvases: vi.fn<(timestamp: number) => AsyncGenerator<WrappedCanvas, void, unknown>>(),
  dispose: vi.fn(),
}));

vi.mock('mediabunny', () => {
  class CustomSource {
    constructor(readonly options: CustomSourceOptions) {}
  }
  return {
    MP4: Symbol('MP4'),
    QTFF: Symbol('QTFF'),
    WEBM: Symbol('WEBM'),
    CustomSource,
    Input: class {
      constructor(readonly options: { source: CustomSource }) {}
      getPrimaryVideoTrack() { return media.openTrack(this.options.source.options); }
      dispose() { media.dispose(); }
    },
    CanvasSink: class {
      canvases(timestamp: number) { return media.canvases(timestamp); }
    },
  };
});

const selectedPath = 'assets/background.webm';
const absolutePath = 'C:/Projects/Score/assets/background.webm';
const maxReadBytes = 8 * 1024 * 1024;
const readRange = vi.fn(async (_path: string, start: number, end: number) => new Uint8Array(end - start));
const bridge = {
  getBackgroundVideoInfo: async () => ({ filePath: absolutePath, size: maxReadBytes + 100 }),
  readBackgroundVideoRange: readRange,
};

function frame(timestamp: number): WrappedCanvas {
  return {
    timestamp,
    duration: 0.01,
    canvas: { timestamp } as unknown as OffscreenCanvas,
  };
}

function useTrack(first: number, end: number, frames: WrappedCanvas[]) {
  const track = {
    canDecode: async () => true,
    getFirstTimestampOrNull: async () => first,
    computeDurationOrNull: async () => end,
    getDisplayWidth: async () => 1920,
    getDisplayHeight: async () => 1080,
  };
  media.openTrack.mockResolvedValue(track);
  const pulled = vi.fn();
  const events: string[] = [];
  media.canvases.mockImplementation(async function* (timestamp) {
    events.push('open');
    try {
      // A CanvasSink range starts with the frame active at the seek timestamp.
      const firstIndex = frames.findLastIndex((candidate) => candidate.timestamp <= timestamp);
      for (let i = Math.max(0, firstIndex); i < frames.length; ++i) {
        pulled(frames[i]!.timestamp);
        yield frames[i]!;
      }
    } finally {
      events.push('close');
    }
  });
  return { events, pulled, track };
}

beforeEach(() => {
  media.openTrack.mockReset();
  media.canvases.mockReset();
  media.dispose.mockClear();
  readRange.mockClear();
});

describe('background video clock', () => {
  it('starts at the video track origin, holds through gaps, and loops at the video track end', async () => {
    const a = frame(0.1);
    const b = frame(0.17);
    const c = frame(0.36);
    useTrack(0.1, 0.4, [a, b, c]);
    const video = await openBackgroundVideo(selectedPath, bridge);
    try {
      expect(await video.frameAt(0)).toBe(a.canvas);
      expect(await video.frameAt(50_000)).toBe(a.canvas);
      expect(await video.frameAt(70_000)).toBe(b.canvas);
      expect(await video.frameAt(200_000)).toBe(b.canvas);
      expect(await video.frameAt(299_999)).toBe(c.canvas);
      expect(await video.frameAt(300_000)).toBe(a.canvas);
      expect(await video.frameAt(970_000)).toBe(b.canvas);
    } finally {
      video.dispose();
    }
  });

  it('reads sequentially with one frame of lookahead and seeks on forward jumps and backward movement', async () => {
    const frames = [1, 1.05, 1.2, 1.5, 2, 2.1].map(frame);
    const { events, pulled } = useTrack(1, 2.2, frames);
    const video = await openBackgroundVideo(selectedPath, bridge);
    try {
      expect(await video.frameAt(0)).toBe(frames[0]!.canvas);
      expect(await video.frameAt(30_000)).toBe(frames[0]!.canvas);
      expect(await video.frameAt(50_000)).toBe(frames[1]!.canvas);
      expect(pulled.mock.calls).toEqual([[1], [1.05], [1.2]]);

      expect(await video.frameAt(1_010_000)).toBe(frames[4]!.canvas);
      expect(await video.frameAt(10_000)).toBe(frames[0]!.canvas);
      expect(pulled.mock.calls).toEqual([[1], [1.05], [1.2], [2], [2.1], [1], [1.05]]);
      expect(events).toEqual(['open', 'close', 'open', 'close', 'open']);
    } finally {
      video.dispose();
    }
    expect(await video.frameAt(10_000)).toBeNull();
    expect(media.dispose).toHaveBeenCalledOnce();
  });

  it('restarts after crossing a loop even when the normalized timestamp increased', async () => {
    const a = frame(1);
    const b = frame(1.04);
    useTrack(1, 1.1, [a, b]);
    const video = await openBackgroundVideo(selectedPath, bridge);
    try {
      expect(await video.frameAt(20_000)).toBe(a.canvas);
      expect(await video.frameAt(150_000)).toBe(b.canvas);
      expect(media.canvases.mock.calls).toEqual([[1.02], [1.05]]);
    } finally {
      video.dispose();
    }
  });

  it('holds the first decodable frame instead of flashing null when its timestamp lags track origin', async () => {
    const first = frame(0.06);
    const second = frame(0.14);
    useTrack(0, 0.2, [first, second]);
    const video = await openBackgroundVideo(selectedPath, bridge);
    try {
      expect(await video.frameAt(0)).toBe(first.canvas);
      expect(await video.frameAt(30_000)).toBe(first.canvas);
      expect(await video.frameAt(60_000)).toBe(first.canvas);
      expect(await video.frameAt(140_000)).toBe(second.canvas);
      // Loop wraparound should also hold the first decodable frame rather than returning null.
      expect(await video.frameAt(200_000)).toBe(first.canvas);
    } finally {
      video.dispose();
    }
  });

  it('reports an undecodable selected video instead of returning the fallback frame', async () => {
    useTrack(0, 1, []);
    const video = await openBackgroundVideo(selectedPath, bridge);
    try {
      await expect(video.frameAt(0)).rejects.toThrow(/background video .+ no decodable frames/);
    } finally {
      video.dispose();
    }
  });

  it('streams oversized source ranges using the originally authorized absolute path', async () => {
    const { track } = useTrack(0, 1, [frame(0)]);
    const chunkLengths: number[] = [];
    media.openTrack.mockImplementationOnce(async (source: CustomSourceOptions) => {
      const size = await source.getSize();
      const bytes = await source.read(98, size);
      if (bytes instanceof Uint8Array) throw new Error('Expected a streamed oversized range');
      const reader = bytes.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        chunkLengths.push(chunk.value.byteLength);
      }
      return track;
    });
    const video = await openBackgroundVideo(selectedPath, bridge);
    try {
      expect(chunkLengths).toEqual([maxReadBytes, 2]);
      expect(readRange.mock.calls).toEqual([
        [absolutePath, 98, maxReadBytes + 98],
        [absolutePath, maxReadBytes + 98, maxReadBytes + 100],
      ]);
    } finally {
      video.dispose();
    }
  });
});
