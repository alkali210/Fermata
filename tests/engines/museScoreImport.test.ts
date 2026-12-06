import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { BasicMIDI } from 'spessasynth_core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { convertMuseScore } from '../../electron/main/museScoreImport';
import { createDefaultProjectDocument } from '../../src/core/model/project';
import { renderMuseScoreNativeScore } from '../../src/engines/score/museScoreSvg';
import { createMinimalTestSf2 } from '../helpers/minimalSf2';

const scoreEntry = 'score.mscx';
const scoreXml = strToU8('<?xml version="1.0" encoding="UTF-8"?><museScore version="4.0"><Score/></museScore>');
const makeZip = () => zipSync({ [scoreEntry]: scoreXml });

function zipDirectory(bytes: Uint8Array): { view: DataView; firstEntry: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { view, firstEntry: view.getUint32(bytes.byteLength - 6, true) };
}

describe('MuseScore archive preflight', () => {
  it.each(['../outside.ogg', '/root.ogg', 'A:\\outside.ogg', 'a/../../outside.ogg', 'a\\outside.ogg'])('rejects unsafe ZIP path %s', async (entry) => {
    const bytes = zipSync({ [scoreEntry]: scoreXml, [entry]: strToU8('not audio') });
    await expect(convertMuseScore(bytes)).rejects.toThrow(/unsafe ZIP entry path/i);
  });

  it('rejects a local entry whose path differs from the safe central directory', async () => {
    const bytes = makeZip();
    bytes.set(strToU8('../bad.txt'), 30); // Same length as score.mscx.
    await expect(convertMuseScore(bytes)).rejects.toThrow(/local and central ZIP headers disagree/i);
  });

  it('rejects a truncated ZIP archive and a ZIP without a main score', async () => {
    await expect(convertMuseScore(makeZip().subarray(0, -7))).rejects.toThrow(/missing ZIP end record/i);
    await expect(convertMuseScore(zipSync({ 'audio.ogg': new Uint8Array() }))).rejects.toThrow(/missing main .mscx/i);
  });

  it('rejects a corrupted payload even when its ZIP headers agree', async () => {
    const bytes = zipSync({ [scoreEntry]: scoreXml }, { level: 0 });
    const { view } = zipDirectory(bytes);
    const data = 30 + view.getUint16(26, true) + view.getUint16(28, true);
    bytes[data] = bytes[data]! ^ 0xff;
    // A trusted executable exists, but corruption must be detected before spawning it.
    await expect(convertMuseScore(bytes, process.execPath)).rejects.toThrow(/ZIP entry checksum mismatch/i);
  });

  it('bounds inflated output even if both headers understate the size', async () => {
    const bytes = makeZip();
    const { view, firstEntry } = zipDirectory(bytes);
    view.setUint32(22, 1, true);
    view.setUint32(firstEntry + 24, 1, true);
    await expect(convertMuseScore(bytes, process.execPath)).rejects.toThrow(/oversized ZIP deflate stream/i);
  });

  it('rejects excessive declared expansion and excessive entry count without allocating expanded data', async () => {
    const oversized = makeZip();
    const { view, firstEntry } = zipDirectory(oversized);
    view.setUint32(firstEntry + 24, 257 * 1024 * 1024, true);
    await expect(convertMuseScore(oversized)).rejects.toThrow(/256 MiB expanded/i);

    const entries = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [`item-${i}.txt`, new Uint8Array()]));
    await expect(convertMuseScore(zipSync({ [scoreEntry]: scoreXml, ...entries }))).rejects.toThrow(/512 ZIP entries/i);
  });

  it('does not fall back to another executable when the explicit path is missing or relative', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fermata-musescore-missing-'));
    try {
      const bytes = makeZip();
      await expect(convertMuseScore(bytes, join(directory, 'MuseScore4.exe'))).rejects.toThrow(/existing MuseScore executable/i);
      await expect(convertMuseScore(bytes, './MuseScore4.exe')).rejects.toThrow(/absolute local path/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

function wavRecording(): Uint8Array {
  const frames = 2_205;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44_100, 24);
  wav.writeUInt32LE(88_200, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(5000 * Math.sin((2 * Math.PI * 440 * i) / 44_100)), 44 + 2 * i);
  return new Uint8Array(wav);
}

// Opt in with an absolute path to a local MuseScore Studio 4 installation.
const executable = process.env.FERMATA_TEST_MUSESCORE_PATH;
describe.runIf(Boolean(executable))('local MuseScore conversion', () => {
  let directory: string | undefined;
  let score: Uint8Array;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'fermata-musescore-fixture-'));
    const mscz = join(directory, 'repeats fixture.mscz');
    const fixture = resolve('tests/fixtures/musicxml/03_repeats_volta.musicxml');
    await promisify(execFile)(executable!, ['-o', mscz, fixture], { cwd: directory, timeout: 15_000, windowsHide: true });
    score = await readFile(mscz);
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it('preserves written repeats and exports expanded playback MIDI and compact audio', async () => {
    const result = await convertMuseScore(score, executable);
    expect(result.musicXml).toMatch(/<repeat\b[^>]*direction="backward"/);
    expect(result.warnings).toEqual([]);
    const midi = BasicMIDI.fromArrayBuffer(Uint8Array.from(result.midi ?? []).buffer);
    const notes = midi.tracks.flatMap((track) => track.events.filter(({ statusByte, data }) =>
      (statusByte & 0xf0) === 0x90 && (data[1] ?? 0) > 0 && (data[0] ?? 0) >= 60,
    ).map(({ data }) => data[0]));
    expect(notes).toEqual([72, 74, 76, 72, 74, 79]);
    expect(midi.tracks.flatMap((track) => track.events.filter(({ statusByte }) => statusByte === 0x51))
      .some(({ data }) => Buffer.from(data).equals(Buffer.from([0x09, 0x89, 0x68])))).toBe(true); // 96 BPM.
    expect(result.audio?.fileName).toMatch(/\.ogg$/i);
    expect(Buffer.from(result.audio!.bytes).subarray(0, 4).toString()).toBe('OggS');
    expect(result.engraving?.svgs.length).toBeGreaterThanOrEqual(1);
    expect(result.engraving?.svgs[0]).toContain('<svg');
    expect(result.engraving?.sposXml).toContain('<events>');
    expect(result.engraving?.mposXml).toContain('<elements>');

    const nativeRendered = renderMuseScoreNativeScore(result.engraving!, createDefaultProjectDocument('Repeats'));
    expect(nativeRendered).not.toBeNull();
    expect(nativeRendered!.layoutIndex.systems.length).toBeGreaterThanOrEqual(1);
    expect(nativeRendered!.layoutIndex.cursorRuns.length).toBeGreaterThanOrEqual(1);
  });

  it('uses real embedded media instead of a named decoy or a new audio render', async () => {
    const wav = wavRecording();
    const sf2 = new Uint8Array(createMinimalTestSf2());
    const bytes = zipSync({
      ...unzipSync(score),
      'audio.ogg': strToU8('file:///outside.ogg'),
      'Media/Performance.wav': [wav, { level: 0 }],
      'SoundFonts/Instrument.sf2': sf2,
    });

    const result = await convertMuseScore(bytes, executable);
    expect(result.audio?.fileName).toBe('Performance.wav');
    expect(Buffer.from(result.audio!.bytes)).toEqual(Buffer.from(wav));
    expect(result.soundFont?.fileName).toBe('Instrument.sf2');
    expect(Buffer.from(result.soundFont!.bytes)).toEqual(Buffer.from(sf2));
  });
});
