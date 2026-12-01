import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseProjectDocument, serializeProjectDocument } from '@core/model/persistence';
import { createDefaultProjectDocument } from '@core/model/project';
import { BoundedBitmapCache } from '@engines/export/exportCoordinator';
import { sharedAudioEngine, useProjectStore } from '../../src/renderer/store/useProjectStore';

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Project store concurrency, playback request isolation & bitmap cache', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWindow === undefined) {
      // @ts-expect-error test cleanup for node environment
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('ignores stale play() rejection after switching to silent and resyncing playback', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();

    const firstPlay = createDeferred<void>();
    const playSpy = vi
      .spyOn(sharedAudioEngine, 'play')
      .mockImplementationOnce(() => firstPlay.promise)
      .mockImplementationOnce(async () => {});

    // Start play with synth (stays pending while synth renders)
    const p1 = useProjectStore.getState().togglePlay();
    expect(useProjectStore.getState().isPlaying).toBe(true);

    // Switch audio source to silent and resync while firstPlay is still pending
    useProjectStore.getState().updateProject((d) => {
      d.audio.source = 'silent';
    }, false);
    await useProjectStore.getState().resyncLiveAudio();

    // Now the stale first synth attempt rejects
    firstPlay.reject(new Error('Corrupt SF2 in old request'));
    await p1;

    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(useProjectStore.getState().isPlaying).toBe(true);
    expect(useProjectStore.getState().audioError).toBeNull();

    useProjectStore.getState().pausePlayback();
  });

  it('prevents slow earlier project open from overwriting a newer project or clearing shared external PCM', async () => {
    const aGate = createDeferred<{ ok: true; filePath: string; fileName: string; bytes: Uint8Array }>();

    globalThis.window = {
      fermata: {
        readAuthorizedFile: vi.fn(async (filePath: string) => {
          if (filePath.includes('slow-a.sf2')) {
            return await aGate.promise;
          }
          return { ok: false, filePath, missing: true, error: 'Missing' };
        }),
      },
    } as unknown as Window & typeof globalThis;

    // Seed shared external audio beforehand to verify project A does not clear it before committing
    const sentinelPcm = {
      sampleRate: 48000,
      channels: [new Float32Array([0.25]), new Float32Array([-0.25])] as [Float32Array, Float32Array],
    };
    sharedAudioEngine.setPreparedExternalAudio({
      buffer: {} as AudioBuffer,
      pcm: sentinelPcm,
    });

    const docA = createDefaultProjectDocument('Project A');
    docA.audio.soundFontPath = 'slow-a.sf2';

    const docB = createDefaultProjectDocument('Project B');
    const bgB = new Uint8Array([9, 8, 7, 6]);
    docB.visual.background = {
      kind: 'image',
      sourcePath: 'b-bg.png',
      bytesBase64: btoa(String.fromCharCode(...bgB)),
      fit: 'cover',
      dimOpacity: 0.25,
      blurPx: 0,
    };

    const loadA = useProjectStore.getState().setProjectDocument(docA);
    // While A is suspended on readAuthorizedFile('slow-a.sf2'), shared external PCM must still be intact
    expect(sharedAudioEngine.getExternalPcm()).toBe(sentinelPcm);

    // Open B cleanly
    await useProjectStore.getState().setProjectDocument(docB);
    expect(useProjectStore.getState().project.title).toBe('Project B');

    // Finish A's stale read afterwards: B must remain active
    aGate.resolve({
      ok: true,
      filePath: 'D:/projA/slow-a.sf2',
      fileName: 'slow-a.sf2',
      bytes: new Uint8Array([1, 2, 3]),
    });
    await loadA;

    const state = useProjectStore.getState();
    expect(state.project.title).toBe('Project B');
    expect(state.backgroundImageBytes).toEqual(bgB);
  });

  it('persists dragged background images without disk path via base64 and preserves path when available', async () => {
    const rawBg = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42]);

    // Case 1: drag-and-drop fallback with no disk path -> embedded bytesBase64 survives save/reopen
    useProjectStore.getState().loadBackgroundImageBytes(rawBg, 'dropped-cover.png');
    const serialized = serializeProjectDocument(useProjectStore.getState().project);
    const parsed = parseProjectDocument(serialized);
    expect(parsed.visual.background.kind).toBe('image');
    if (parsed.visual.background.kind === 'image') {
      expect(parsed.visual.background.bytesBase64).toBeDefined();
    }

    await useProjectStore.getState().setProjectDocument(parsed);
    expect(useProjectStore.getState().backgroundImageBytes).toEqual(rawBg);
    expect(useProjectStore.getState().backgroundImageName).toBe('dropped-cover.png');

    // Case 2: file path known -> stores sourcePath without duplicating bytesBase64
    useProjectStore.getState().loadBackgroundImageBytes(rawBg, 'picked.png', 'D:/proj/picked.png');
    const bgWithPath = useProjectStore.getState().project.visual.background;
    expect(bgWithPath.kind).toBe('image');
    if (bgWithPath.kind === 'image') {
      expect(bgWithPath.sourcePath).toBe('D:/proj/picked.png');
      expect(bgWithPath.bytesBase64).toBeUndefined();
    }
  });

  it('evicts and closes old system bitmaps when BoundedBitmapCache exceeds entry or byte limits', () => {
    const closed: number[] = [];
    const makeBmp = (id: number, w: number, h: number) => ({
      id,
      width: w,
      height: h,
      close: () => closed.push(id),
    });

    // maxEntries = 2, maxBytes = 100 KB
    const cache = new BoundedBitmapCache<number, ReturnType<typeof makeBmp>>(2, 100 * 1024);
    const b1 = makeBmp(1, 100, 100); // 40 KB
    const b2 = makeBmp(2, 100, 100); // 40 KB
    const b3 = makeBmp(3, 100, 100); // 40 KB (exceeds both count and byte cap)

    cache.set(0, b1);
    cache.set(1, b2);
    // Touch key 0 so key 1 becomes least-recently-used
    expect(cache.get(0)).toBe(b1);

    cache.set(2, b3);
    expect(cache.size).toBe(2);
    expect(closed).toEqual([2]);
    expect(cache.has(0)).toBe(true);
    expect(cache.has(2)).toBe(true);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.residentBytes).toBe(0);
    expect(closed).toEqual([2, 1, 3]);
  });
});
