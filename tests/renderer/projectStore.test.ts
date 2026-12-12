import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseProjectDocument, serializeProjectDocument } from '@core/model/persistence';
import { createDefaultProjectDocument, getProjectTracks, resolveProjectTimeline } from '@core/model/project';
import { applyLook } from '@core/model/looks';
import { stepFrame, markTrim } from '../../src/renderer/components/transportActions';
import { BoundedBitmapCache } from '@engines/export/exportCoordinator';
import { createMinimalTestSf2 } from '../helpers/minimalSf2';
import { DEMO_PIANO_MUSICXML } from '../../src/renderer/demo/demoScore';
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
      colorHex: '#000000',
      opacity: 0.25,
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

  it('restores imported MSCZ audio and SoundFont without MuseScore and clears both on a new bare score', async () => {
    const soundFont = createMinimalTestSf2();
    const convertMuseScore = vi.fn(async () => ({
      musicXml: DEMO_PIANO_MUSICXML,
      soundFont: { fileName: 'Bundled.sf2', bytes: new Uint8Array(soundFont) },
      audio: { fileName: 'Bundled.ogg', bytes: Uint8Array.of(79, 103, 103, 83) },
      warnings: [],
    }));
    globalThis.window = { fermata: { convertMuseScore } } as unknown as Window & typeof globalThis;
    const preparedPcm = {
      sampleRate: 48000,
      channels: [Float32Array.of(0.25), Float32Array.of(-0.25)] as [Float32Array, Float32Array],
    };
    vi.spyOn(sharedAudioEngine, 'decodeAudioToPrepared').mockResolvedValue({
      buffer: {} as AudioBuffer,
      pcm: preparedPcm,
      durationSeconds: 1 / preparedPcm.sampleRate,
    });

    const store = useProjectStore.getState();
    await store.loadScoreBytes(Uint8Array.of(), 'My Piece.MSCZ');
    const imported = useProjectStore.getState();
    expect(imported.scoreError).toBeNull();
    expect(imported.scoreAsset?.hasEncodedSystemBreaks).toBe(true);
    expect(imported.project.score?.format).toBe('mscz');
    expect(imported.verovioResult?.breaksModeUsed).toBe('encoded');
    expect(imported.project.audio.source).toBe('external');
    expect(imported.externalAudioName).toBe('Bundled.ogg');
    expect(imported.soundFontBuffer).toEqual(soundFont);

    const saved = parseProjectDocument(serializeProjectDocument(imported.project));
    await store.setProjectDocument(createDefaultProjectDocument('Empty'));
    expect(sharedAudioEngine.getExternalPcm()).toBeUndefined();
    globalThis.window = {} as unknown as Window & typeof globalThis;
    await store.setProjectDocument(saved);
    const reopened = useProjectStore.getState();
    expect(reopened.scoreError).toBeNull();
    expect(reopened.timeline?.performanceNotes).toEqual(imported.timeline?.performanceNotes);
    expect(reopened.externalAudioName).toBe('Bundled.ogg');
    expect(reopened.soundFontName).toBe('Bundled.sf2');
    expect(sharedAudioEngine.getExternalPcm()).toBe(preparedPcm);

    await store.loadDemoScore();
    const demo = useProjectStore.getState();
    expect(demo.project.audio.source).toBe('silent');
    expect(demo.externalAudioName).toBeNull();
    expect(demo.soundFontName).toBeNull();
    expect(sharedAudioEngine.getExternalPcm()).toBeUndefined();
  });

  it('uses native MuseScore SVG engraving across import, offline reopen, and ink re-theming', async () => {
    const engraving = {
      svgs: [
        '<svg viewBox="0 0 9924 14028" xmlns="http://www.w3.org/2000/svg"><path class="" fill="#ffffff" d="M0,0 L9924,0 L9924,14028 L0,14028 L0,0 "/><polyline class="StaffLines" fill="none" stroke="#000000" stroke-width="9" points="1000,2000 9000,2000"/><polyline class="StaffLines" fill="none" stroke="#000000" stroke-width="9" points="1000,3000 9000,3000"/><path class="Note" d="M2000,2200 L2100,2200 L2100,2280 L2000,2280 Z"/></svg>',
      ],
      mposXml: '<score><elements><element id="0" x="12000" y="24000" sx="96000" sy="12000" page="0"></element></elements><events><event elid="0" position="0"></event></events></score>',
      sposXml: '<score><elements><element id="0" x="24000" y="24000" sx="1200" sy="12000" page="0"></element></elements><events><event elid="0" position="0"></event></events></score>',
    };
    const convertMuseScore = vi.fn(async () => ({
      musicXml: DEMO_PIANO_MUSICXML,
      engraving,
      warnings: [],
    }));
    globalThis.window = { fermata: { convertMuseScore } } as unknown as Window & typeof globalThis;

    const store = useProjectStore.getState();
    await store.loadScoreBytes(Uint8Array.of(), 'Native.mscz');
    const imported = useProjectStore.getState();
    expect(imported.scoreError).toBeNull();
    expect(imported.verovioResult?.version).toBe('musescore-native');
    expect(imported.scoreLayoutIndex?.systems).toHaveLength(1);
    expect(imported.scoreLayoutIndex?.systems[0]?.prebuiltSvg).toContain('--fermata-score-ink:');

    const saved = parseProjectDocument(serializeProjectDocument(imported.project));
    globalThis.window = {} as unknown as Window & typeof globalThis;
    await store.setProjectDocument(saved);
    const reopened = useProjectStore.getState();
    expect(reopened.verovioResult?.version).toBe('musescore-native');
    expect(reopened.scoreLayoutIndex?.systems).toHaveLength(1);

    reopened.updateProject((d) => {
      d.visual.score.colorHex = '#ffaa33';
      d.visual.score.inverted = true;
    });
    await useProjectStore.getState().rerenderVerovioScore();
    expect(useProjectStore.getState().scoreLayoutIndex?.systems[0]?.prebuiltSvg).toContain(
      '--fermata-score-ink: #ffaa33',
    );
  });

  it('styles three written voices across two MSCZ staves and restores both track modes', async () => {
    const musicXml = await readFile(new URL('../fixtures/musicxml/01_grand_staff_chords.musicxml', import.meta.url), 'utf8');
    globalThis.window = {
      fermata: { convertMuseScore: async () => ({ musicXml, warnings: [] }) },
    } as unknown as Window & typeof globalThis;
    const store = useProjectStore.getState();
    const state = useProjectStore.getState;
    await store.setProjectDocument(createDefaultProjectDocument());
    await store.loadScoreBytes(Uint8Array.of(), 'three-voices.mscz');
    const { timeline, project } = state();
    const staffTracks = getProjectTracks(project);
    expect(staffTracks.map(({ staff }) => staff)).toEqual([1, 2]);
    store.setTrackColor(staffTracks[0]!.id, '#123456');

    store.setSplitVoices(true);
    const voices = getProjectTracks(state().project);
    expect(voices.map(({ staff, voice }) => [staff, voice])).toEqual([[1, 1], [1, 2], [2, 5]]);
    const [upper, inner, lower] = voices;
    expect(upper!.colorHex).not.toBe(inner!.colorHex);
    const effective = resolveProjectTimeline(state().project, timeline!);
    expect(effective.performanceNotes).toEqual(timeline!.performanceNotes.map((note) => ({
      ...note,
      trackId: (note.voice === 1 ? upper : note.voice === 2 ? inner : lower)!.id,
    })));

    store.setTrackColor(inner!.id, '#DE7744');
    store.setTrackNoteGradientStyle(inner!.id, 'aurora');
    store.toggleTrackVisible(inner!.id);
    expect(getProjectTracks(state().project).filter(({ visible }) => !visible).map(({ id }) => id)).toEqual([inner!.id]);

    store.setSplitVoices(false);
    expect(getProjectTracks(state().project)[0]?.colorHex).toBe('#123456');
    store.undo();
    expect(getProjectTracks(state().project).find(({ id }) => id === inner!.id)?.colorHex).toBe('#DE7744');
    store.redo();
    expect(getProjectTracks(state().project)[0]?.colorHex).toBe('#123456');
    store.setSplitVoices(true);

    const saved = parseProjectDocument(serializeProjectDocument(state().project));
    globalThis.window = {} as Window & typeof globalThis;
    await store.setProjectDocument(saved);
    expect(state().project.splitVoices).toBe(true);
    const reopened = resolveProjectTimeline(state().project, state().timeline!);
    expect(reopened.tracks.map(({ voice }) => voice)).toEqual([1, 2, 5]);
    expect(reopened.tracks.find(({ id }) => id === inner!.id)).toMatchObject({
      colorHex: '#DE7744', visible: false, noteGradient: { style: 'aurora' },
    });
    expect(reopened.performanceNotes).toEqual(effective.performanceNotes);
    store.setSplitVoices(false);
    expect(getProjectTracks(state().project)[0]?.colorHex).toBe('#123456');
  });

  it('keeps per-note MuseScore dynamics on import and reopen without a MIDI overlay', async () => {
    const quarter = '<pitch><step>C</step><octave>4</octave></pitch><duration>1</duration>';
    const musicXml = `<score-partwise version="4.0">
      <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
      <part id="P1"><measure number="1">
        <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
        <direction><sound dynamics="54.44"/></direction>
        <note dynamics="25.56">${quarter}<tie type="start"/><type>quarter</type></note>
        <note dynamics="100">${quarter}<tie type="stop"/><type>quarter</type></note>
        <note dynamics="124.44">${quarter}<type>quarter</type></note>
        <note>${quarter}<type>quarter</type></note>
      </measure></part></score-partwise>`;
    globalThis.window = {
      fermata: { convertMuseScore: async () => ({ musicXml, warnings: [] }) },
    } as unknown as Window & typeof globalThis;
    const store = useProjectStore.getState();
    await store.loadScoreBytes(Uint8Array.of(), 'dynamics.mscz');
    const imported = useProjectStore.getState();
    expect(imported.timeline?.performanceNotes.map(({ velocity }) => velocity)).toEqual([23, 112, 49]);
    expect(imported.timeline?.performanceNotes[0]?.scoreNoteIds).toHaveLength(2);
    const saved = parseProjectDocument(serializeProjectDocument(imported.project));
    globalThis.window = {} as Window & typeof globalThis;
    await store.setProjectDocument(saved);
    expect(useProjectStore.getState().timeline?.performanceNotes).toEqual(imported.timeline?.performanceNotes);
  });

  it('keeps the current score and clears import progress when MuseScore conversion fails', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();
    const previous = useProjectStore.getState().timeline;
    const conversion = createDeferred<never>();
    globalThis.window = {
      fermata: { convertMuseScore: () => conversion.promise },
    } as unknown as Window & typeof globalThis;
    const loading = store.loadScoreBytes(Uint8Array.of(), 'broken.mscz');
    expect(useProjectStore.getState().isLoadingScore).toBe(true);
    conversion.reject(new Error('Invalid MuseScore file'));
    await loading;
    const after = useProjectStore.getState();
    expect(after.scoreError).toBe('Invalid MuseScore file');
    expect(after.isLoadingScore).toBe(false);
    expect(after.timeline).toBe(previous);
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
    useProjectStore.getState().updateProject((draft) => {
      if (draft.visual.background.kind === 'image') {
        draft.visual.background.fit = 'contain';
        draft.visual.background.colorHex = '#14385A';
        draft.visual.background.opacity = 0;
        draft.visual.background.blurPx = 3;
      }
    });

    // Case 2: file path known -> stores sourcePath without duplicating bytesBase64
    useProjectStore.getState().loadBackgroundImageBytes(rawBg, 'picked.png', 'D:/proj/picked.png');
    const bgWithPath = useProjectStore.getState().project.visual.background;
    expect(bgWithPath.kind).toBe('image');
    if (bgWithPath.kind === 'image') {
      expect(bgWithPath.sourcePath).toBe('D:/proj/picked.png');
      expect(bgWithPath.bytesBase64).toBeUndefined();
      expect(bgWithPath).toMatchObject({ fit: 'contain', colorHex: '#14385A', opacity: 0, blurPx: 3 });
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

  it('restores sidecar assets and audio state on undo/redo, shares embedded payloads, and coalesces continuous edits', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();

    // Seed embedded audio/score payload references to verify updateProject shares them without cloning
    const scoreRef = useProjectStore.getState().project.score;
    const sfBytes = new Uint8Array(createMinimalTestSf2());
    useProjectStore.getState().loadSoundFontBytes(sfBytes, 'Piano.sf2', 'D:/sf/Piano.sf2');
    const loadedSfBuf = useProjectStore.getState().soundFontBuffer;
    expect(loadedSfBuf).not.toBeNull();

    // Clear SoundFont -> Undo restores soundFontBuffer and soundFontName
    useProjectStore.getState().clearSoundFont();
    expect(useProjectStore.getState().soundFontBuffer).toBeNull();
    useProjectStore.getState().undo();
    expect(useProjectStore.getState().soundFontBuffer).toBe(loadedSfBuf);
    expect(useProjectStore.getState().soundFontName).toBe('Piano.sf2');
    expect(useProjectStore.getState().project.audio.source).toBe('synth');

    // Replace background image A -> B -> Undo restores A bytes and name
    const imgA = new Uint8Array([1, 2, 3, 4]);
    const imgB = new Uint8Array([5, 6, 7, 8]);
    useProjectStore.getState().loadBackgroundImageBytes(imgA, 'a.png', 'D:/img/a.png');
    useProjectStore.getState().loadBackgroundImageBytes(imgB, 'b.png', 'D:/img/b.png');
    useProjectStore.getState().undo();
    expect(useProjectStore.getState().backgroundImageBytes).toBe(imgA);
    expect(useProjectStore.getState().backgroundImageName).toBe('a.png');

    // Continuous slider drag records a single history entry and shares project.score by reference
    const pastBeforeDrag = useProjectStore.getState().past.length;
    const editId = useProjectStore.getState().beginContinuousEdit();
    for (let i = 1; i <= 5; i++) {
      useProjectStore.getState().updateProject((d) => {
        d.visual.bloom.intensity = 0.2 * i;
      });
    }
    useProjectStore.getState().endContinuousEdit(editId);
    expect(useProjectStore.getState().past.length).toBe(pastBeforeDrag + 1);
    expect(useProjectStore.getState().project.score).toBe(scoreRef);

    // Visual-only bloom undo does not trigger Verovio rerender
    const rerenderSpy = vi.spyOn(useProjectStore.getState(), 'rerenderVerovioScore');
    useProjectStore.getState().undo();
    expect(rerenderSpy).not.toHaveBeenCalled();

    // Volume/mute undo syncs sharedAudioEngine.setVolumeAndMute
    const volSpy = vi.spyOn(sharedAudioEngine, 'setVolumeAndMute');
    useProjectStore.getState().updateProject((d) => {
      d.audio.volume = 0.4;
      d.audio.muted = true;
    });
    useProjectStore.getState().undo();
    expect(volSpy).toHaveBeenCalledWith(1, false);
  });

  it('ignores stale loadExternalAudioBytes decode after switching project or starting a newer decode', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();

    const firstDecode = createDeferred<{
      buffer: AudioBuffer;
      pcm: { sampleRate: number; channels: [Float32Array, Float32Array] };
      durationSeconds: number;
    }>();
    const secondPcm = {
      sampleRate: 48000,
      channels: [Float32Array.of(0.5), Float32Array.of(-0.5)] as [Float32Array, Float32Array],
    };
    const firstPcm = {
      sampleRate: 48000,
      channels: [Float32Array.of(0.1), Float32Array.of(-0.1)] as [Float32Array, Float32Array],
    };

    vi.spyOn(sharedAudioEngine, 'decodeAudioToPrepared')
      .mockImplementationOnce(() => firstDecode.promise)
      .mockResolvedValueOnce({ buffer: {} as AudioBuffer, pcm: secondPcm, durationSeconds: 1 });

    const p1 = useProjectStore.getState().loadExternalAudioBytes(Uint8Array.of(1), 'old.wav', 'D:/old.wav');
    await useProjectStore.getState().loadExternalAudioBytes(Uint8Array.of(2), 'new.wav', 'D:/new.wav');

    // Resolve stale first decode after second has already committed
    firstDecode.resolve({ buffer: {} as AudioBuffer, pcm: firstPcm, durationSeconds: 1 });
    await p1;

    expect(useProjectStore.getState().externalAudioName).toBe('new.wav');
    expect(useProjectStore.getState().project.audio.externalAudioPath).toBe('D:/new.wav');
    expect(sharedAudioEngine.getExternalPcm()).toBe(secondPcm);

    // Undo restores prior state and removes new.wav from sharedAudioEngine
    useProjectStore.getState().undo();
    expect(useProjectStore.getState().externalAudioName).toBeNull();
    expect(sharedAudioEngine.getExternalPcm()).toBeUndefined();
  });

  it('clamps trim range and playback cursor when composition duration shrinks', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();

    useProjectStore.getState().updateProject((d) => {
      d.timing.autoLeadIn = false;
      d.timing.leadInSeconds = 5;
      d.timing.tailSeconds = 10;
    });
    const longDuration = useProjectStore.getState().project.timing.tailSeconds;
    expect(longDuration).toBe(10);

    // Place trim start and cursor near the tail
    useProjectStore.getState().updateProject((d) => {
      d.trim.startMicros = 28_000_000 as typeof d.trim.startMicros;
      d.trim.endMicros = 30_000_000 as typeof d.trim.endMicros;
    }, false);
    useProjectStore.getState().seekToMicros(29_000_000);

    // Shrink lead-in and tail dramatically
    useProjectStore.getState().updateProject((d) => {
      d.timing.leadInSeconds = 0;
      d.timing.tailSeconds = 0.6;
    });

    const state = useProjectStore.getState();
    expect(state.project.trim.endMicros).toBeNull();
    expect(state.project.trim.startMicros).toBeLessThan(20_000_000);
    expect(state.currentMicros).toBeLessThan(20_000_000);
  });

  it('supports independent per-track note gradients with track-seeded custom stops and clean undo', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();

    const [rh, lh] = useProjectStore.getState().project.tracks;
    expect(rh).toBeDefined();
    expect(lh).toBeDefined();

    // Setting Right Hand to Sunset leaves Left Hand inheriting the default gradient
    useProjectStore.getState().setTrackNoteGradientStyle(rh!.id, 'sunset');
    expect(useProjectStore.getState().project.tracks[0]?.noteGradient?.style).toBe('sunset');
    expect(useProjectStore.getState().project.tracks[1]?.noteGradient).toBeUndefined();

    // Switching Left Hand to Custom seeds from Left Hand's own track color without touching Right Hand
    useProjectStore.getState().setTrackNoteGradientStyle(lh!.id, 'custom');
    const lhGrad = useProjectStore.getState().project.tracks[1]?.noteGradient;
    expect(lhGrad?.style).toBe('custom');
    expect(lhGrad?.bottomColorHex).toBe(lh!.colorHex.toUpperCase());
    expect(lhGrad?.topColorHex).not.toBe(lhGrad?.bottomColorHex);
    expect(useProjectStore.getState().project.tracks[0]?.noteGradient?.style).toBe('sunset');

    // Editing Left Hand custom color and undoing restores previous stop immutably
    const seededTop = lhGrad!.topColorHex;
    useProjectStore.getState().setTrackNoteGradientColor(lh!.id, 'top', '#FFAA00');
    expect(useProjectStore.getState().project.tracks[1]?.noteGradient?.topColorHex).toBe('#FFAA00');
    useProjectStore.getState().undo();
    expect(useProjectStore.getState().project.tracks[1]?.noteGradient?.topColorHex).toBe(seededTop);

    // Switching Right Hand to Track highlight updates only Right Hand
    useProjectStore.getState().setTrackNoteGradientStyle(rh!.id, 'track');
    expect(useProjectStore.getState().project.tracks[0]?.noteGradient?.style).toBe('track');
    expect(useProjectStore.getState().project.tracks[1]?.noteGradient?.style).toBe('custom');
  });

  it('keeps 4K and the chosen bitrate on toolbar rotation and ignores repeated clicks', async () => {
    const store = useProjectStore.getState();
    await store.setProjectDocument(createDefaultProjectDocument());
    store.setAspectRatioPreset('16:9', '4K');
    store.updateProject((d) => { d.export.videoBitrate = 37_000_000; });
    const landscape = useProjectStore.getState();
    store.setAspectRatioPreset('16:9');
    expect(useProjectStore.getState()).toBe(landscape);
    store.setAspectRatioPreset('9:16');
    const portrait = useProjectStore.getState();
    expect(portrait.project.export).toMatchObject({ width: 2160, height: 3840, videoBitrate: 37_000_000 });
    store.setAspectRatioPreset('9:16');
    expect(useProjectStore.getState()).toBe(portrait);
    store.undo();
    expect(useProjectStore.getState().project.export).toEqual(landscape.project.export);
    store.redo();
    expect(useProjectStore.getState().project.export).toEqual(portrait.project.export);
    store.setAspectRatioPreset('16:9');
    expect(useProjectStore.getState().project.export).toEqual(landscape.project.export);
    store.setAspectRatioPreset('16:9', '1440p');
    store.setAspectRatioPreset('16:9');
    expect(useProjectStore.getState().project.export.width).toBe(2560);
    store.setAspectRatioPreset('9:16');
    expect(useProjectStore.getState().project.export).toMatchObject({ width: 1080, height: 1920 });
  });

  it('resyncs a changed automatic lead-in once per gap drag and on score visibility changes', async () => {
    const store = useProjectStore.getState();
    await store.setProjectDocument(createDefaultProjectDocument());
    await store.loadDemoScore();
    const play = vi.spyOn(sharedAudioEngine, 'play').mockResolvedValue(undefined);
    await store.togglePlay();
    try {
      const edit = store.beginContinuousEdit();
      store.updateProject((d) => { d.visual.layout.gapPx = 8; });
      store.updateProject((d) => { d.visual.layout.gapPx = 16; });
      expect(play).toHaveBeenCalledTimes(1);
      store.endContinuousEdit(edit);
      expect(play).toHaveBeenCalledTimes(2);
      expect(play.mock.calls[1]![0].leadInMicros).toBe(1_671_250);
      store.updateProject((d) => { d.visual.layout.score.visible = false; });
      expect(play.mock.calls[2]![0].leadInMicros).toBe(2_868_750);
      store.updateProject((d) => { d.visual.layout.gapPx = 24; });
      expect(play).toHaveBeenCalledTimes(3);
    } finally {
      store.pausePlayback();
    }
  });

  it('steps on frame boundaries, marks a loop and starts inside its selection', async () => {
    const store = useProjectStore.getState();
    await store.loadDemoScore();
    store.setFpsPreset(60);
    store.seekToMicros(10001);
    stepFrame(1);
    expect(useProjectStore.getState().currentMicros).toBe(16667);
    stepFrame(1);
    stepFrame(-1);
    expect(useProjectStore.getState().currentMicros).toBe(16667);
    markTrim('in');
    markTrim('out', 500000);
    store.seekToMicros(900000);
    useProjectStore.setState({ loopEnabled: true });
    const play = vi.spyOn(sharedAudioEngine, 'play').mockResolvedValue(undefined);
    await store.togglePlay();
    expect(play.mock.calls[0]?.[0].startCompMicros).toBe(16667);
    store.pausePlayback();
    useProjectStore.setState({ loopEnabled: false });
  });

  it('keeps both orientations through project and preset round trips, with single-step look undo', async () => {
    const store = useProjectStore.getState();
    await store.setProjectDocument(createDefaultProjectDocument());
    const visual = () => useProjectStore.getState().project.visual;
    store.updateProject(d => { d.visual.layout.gapPx = 17; });
    store.setAspectRatioPreset('9:16');
    store.updateProject(d => { d.visual.layout.gapPx = 39; });
    const before = structuredClone(visual());
    store.updateProject(d => applyLook(d.visual, 'Nocturne'));
    store.undo();
    expect(visual()).toEqual(before);
    const saved = parseProjectDocument(serializeProjectDocument(useProjectStore.getState().project));
    await store.setProjectDocument(saved);
    store.setAspectRatioPreset('16:9');
    expect(visual().layout.gapPx).toBe(17);
    store.applyVisualPreset(saved.visual);
    expect(visual().layout.gapPx).toBe(17);
    store.setAspectRatioPreset('9:16');
    expect(visual().layout.gapPx).toBe(39);
    await store.setProjectDocument(createDefaultProjectDocument());
  });

  it('clamps keyboard offsets when switching aspect ratio presets', async () => {
    const store = useProjectStore.getState();
    await store.setProjectDocument(createDefaultProjectDocument('Aspect Clamp'));
    store.setAspectRatioPreset('16:9', '1080p');
    store.updateProject((d) => {
      d.visual.layout.keyboard.widthRatio = 0.7;
      d.visual.layout.keyboard.offsetXPx = 576;
    });
    store.setAspectRatioPreset('9:16', '1080p');
    // 1080 * (1 - 0.7) = 324 px max horizontal offset in 9:16
    expect(useProjectStore.getState().project.visual.layout.keyboard.offsetXPx).toBe(324);
  });

  it('recommends a bitrate from resolution, frame rate and codec in any selection order', async () => {
    const store = useProjectStore.getState();
    await store.setProjectDocument(createDefaultProjectDocument('Export profiles'));
    const bitrate = () => useProjectStore.getState().project.export.videoBitrate;
    const fullHd60 = bitrate();
    store.setFpsPreset(30);
    expect(bitrate()).toBeLessThan(fullHd60);
    store.setAspectRatioPreset('16:9', '4K');
    const uhd30 = bitrate();
    expect(uhd30).toBeGreaterThan(fullHd60 * 2);
    store.setFpsPreset(60);
    const uhd60 = bitrate();
    expect(uhd60).toBeGreaterThan(uhd30);
    store.setExportFormat('mp4:h265');
    const hevcUhd60 = bitrate();
    expect(hevcUhd60).toBeLessThan(uhd60);
    store.setAspectRatioPreset('9:16', '4K');
    expect(bitrate()).toBe(hevcUhd60);
    store.setExportFormat('webm:vp9');
    expect(bitrate()).toBeGreaterThan(hevcUhd60);
    expect(bitrate()).toBeLessThan(uhd60);
    store.setExportFormat('mp4:h264');
    expect(bitrate()).toBe(uhd60);
    store.setAspectRatioPreset('9:16', '1080p');
    expect(bitrate()).toBe(fullHd60);
  });

  it('preserves a manual bitrate until a different profile is selected, and restores it on undo', async () => {
    const doc = createDefaultProjectDocument('Manual export');
    doc.export.videoBitrate = 19_000_000;
    const store = useProjectStore.getState();
    await store.setProjectDocument(doc);
    store.setFpsPreset(60);
    store.setAspectRatioPreset('16:9', '1080p');
    store.setExportFormat('mp4:h264');
    expect(useProjectStore.getState().project.export.videoBitrate).toBe(19_000_000);
    store.setFpsPreset(30);
    expect(useProjectStore.getState().project.export.videoBitrate).toBeLessThan(19_000_000);
    store.undo();
    expect(useProjectStore.getState().project.export).toEqual(doc.export);
  });

  it('switches AV1 containers without confusing their audio tracks or keeping the old bitrate', async () => {
    const store = useProjectStore.getState();
    await store.setProjectDocument(createDefaultProjectDocument('AV1 export'));
    const currentExport = () => useProjectStore.getState().project.export;
    const h264Bitrate = currentExport().videoBitrate;
    store.setExportFormat('mp4:av1');
    const av1Bitrate = currentExport().videoBitrate;
    expect(av1Bitrate).toBeLessThan(h264Bitrate);
    expect(currentExport()).toMatchObject({ container: 'mp4', videoCodec: 'av1', audioCodec: 'aac' });
    store.updateProject((d) => { d.export.videoBitrate = h264Bitrate; });
    store.setExportFormat('webm:av1');
    expect(currentExport()).toMatchObject({ container: 'webm', videoCodec: 'av1', audioCodec: 'opus', videoBitrate: av1Bitrate });
  });
});
