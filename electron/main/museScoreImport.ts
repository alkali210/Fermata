import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, open, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, normalize } from 'node:path';
import { crc32, createInflateRaw } from 'node:zlib';
import { XMLValidator } from 'fast-xml-parser';
import type { MuseScoreConversion, MuseScoreEngravingData, MuseScoreMediaAsset } from '../preload/index';

const MiB = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * MiB;
const MAX_EXPANDED_BYTES = 256 * MiB;
const MAX_ENTRIES = 512;
const MAX_SCORE_BYTES = 32 * MiB;
const MAX_ENGRAVED_BYTES = 48 * MiB;
const MAX_ENGRAVED_PAGES = 128;
const MAX_MIDI_BYTES = 16 * MiB;
const MAX_AUDIO_BYTES = 96 * MiB;
const MAX_SOUNDFONT_BYTES = 128 * MiB;
const SCORE_TIMEOUT_MS = 45_000;
const AUDIO_TIMEOUT_MS = 90_000;
const MAX_CLI_LOG_BYTES = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const audioExtensions: readonly string[] = ['ogg', 'flac', 'wav', 'mp3', 'm4a'];
const soundFontExtensions: readonly string[] = ['sf2', 'sf3'];

interface ZipEntry {
  name: string;
  method: number;
  size: number;
  dataOffset: number;
  dataEnd: number;
  localOffset: number;
  localEnd: number;
  crc: number;
}

function invalidArchive(reason: string): never {
  throw new Error(`Invalid or corrupted MuseScore archive: ${reason}`);
}

function validateEntryName(name: string): void {
  const pieces = name.replace(/\/$/u, '').split('/');
  if (pieces.some((piece) =>
    !piece || /[\u0000-\u001f\u007f\\:<>"|?*]/u.test(piece) || /[ .]$/u.test(piece) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(piece),
  )) {
    invalidArchive('unsafe ZIP entry path');
  }
}

function validateExtraFields(view: DataView, start: number, end: number): void {
  while (start < end) {
    if (start + 4 > end) invalidArchive('truncated ZIP extra field');
    const type = view.getUint16(start, true);
    const length = view.getUint16(start + 2, true);
    start += 4 + length;
    // Refuse ZIP64 sizes, alternate Unicode filenames, and Unix link metadata.
    if (type === 0x0001 || type === 0x7075 || type === 0x756e || start > end) {
      invalidArchive('unsupported ZIP extra field');
    }
  }
}

function inspectArchive(bytes: Uint8Array): ZipEntry[] {
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error('MuseScore archive exceeds 128 MiB');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (pos: number) => view.getUint16(pos, true);
  const u32 = (pos: number) => view.getUint32(pos, true);
  const readName = (start: number, end: number): string => {
    try {
      return utf8.decode(bytes.subarray(start, end));
    } catch {
      return invalidArchive('ZIP filenames must be UTF-8');
    }
  };

  let end = bytes.byteLength - 22;
  const searchLimit = Math.max(0, end - 0xffff);
  while (end >= searchLimit && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.byteLength)) {
    end--;
  }
  if (end < searchLimit) invalidArchive('missing ZIP end record');
  const count = u16(end + 10);
  if (!count || u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) {
    invalidArchive('empty or split ZIP');
  }
  if (count > MAX_ENTRIES) throw new Error('MuseScore archive exceeds 512 ZIP entries');

  const directoryOffset = u32(end + 16);
  if (directoryOffset + u32(end + 12) !== end) invalidArchive('central directory size mismatch');
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let expandedSize = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50) invalidArchive('invalid central directory entry');
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const crc = u32(cursor + 16);
    const compressedSize = u32(cursor + 20);
    const size = u32(cursor + 24);
    const nameSize = u16(cursor + 28);
    const nameEnd = cursor + 46 + nameSize;
    const extraEnd = nameEnd + u16(cursor + 30);
    const next = extraEnd + u16(cursor + 32);
    const attributes = u32(cursor + 38);
    const localOffset = u32(cursor + 42);
    if (next > end || u16(cursor + 34)) invalidArchive('central directory entry out of bounds');
    if (flags & ~0x080e || (method !== 0 && method !== 8) || (!method && compressedSize !== size)) {
      invalidArchive('unsupported ZIP compression or encryption');
    }
    const fileType = (attributes >>> 28) & 0xf;
    if (fileType !== 0 && fileType !== 4 && fileType !== 8) invalidArchive('unsupported ZIP file type');

    const name = readName(cursor + 46, nameEnd);
    validateEntryName(name);
    const nameKey = name.replace(/\/$/u, '').toLowerCase();
    if (names.has(nameKey)) invalidArchive('duplicate ZIP entry path');
    names.add(nameKey);
    if (name.endsWith('/') && size !== 0) invalidArchive('directory contains file data');
    validateExtraFields(view, nameEnd, extraEnd);

    expandedSize += size;
    if (expandedSize > MAX_EXPANDED_BYTES) throw new Error('MuseScore archive exceeds 256 MiB expanded');
    if (nameKey.endsWith('.mscx') && size > MAX_SCORE_BYTES) {
      throw new Error('MuseScore score exceeds 32 MiB expanded');
    }

    const localNameEnd = localOffset + 30 + nameSize;
    if (localNameEnd > directoryOffset || u32(localOffset) !== 0x04034b50 ||
        u16(localOffset + 6) !== flags || u16(localOffset + 8) !== method || u16(localOffset + 26) !== nameSize ||
        readName(localOffset + 30, localNameEnd) !== name) {
      invalidArchive('local and central ZIP headers disagree');
    }
    const dataOffset = localNameEnd + u16(localOffset + 28);
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > directoryOffset) invalidArchive('ZIP entry data out of bounds');
    validateExtraFields(view, localNameEnd, dataOffset);
    const hasDescriptor = (flags & 8) !== 0;
    if (([[14, crc], [18, compressedSize], [22, size]] as const).some(([offset, expected]) => {
      const local = u32(localOffset + offset);
      return local !== expected && !(hasDescriptor && local === 0);
    })) {
      invalidArchive('local and central ZIP sizes or checksums disagree');
    }

    let localEnd = dataEnd;
    if (hasDescriptor) {
      const descriptorMatches = (offset: number) => offset + 12 <= directoryOffset &&
        u32(offset) === crc && u32(offset + 4) === compressedSize && u32(offset + 8) === size;
      if (dataEnd + 4 <= directoryOffset && u32(dataEnd) === 0x08074b50 && descriptorMatches(dataEnd + 4)) {
        localEnd += 16;
      } else if (descriptorMatches(dataEnd)) {
        localEnd += 12;
      } else {
        invalidArchive('invalid ZIP data descriptor');
      }
    }
    entries.push({ name, method, size, dataOffset, dataEnd, localOffset, localEnd, crc });
    cursor = next;
  }
  if (cursor !== end) invalidArchive('central directory entry count mismatch');

  let nextLocal = 0;
  for (const entry of entries.slice().sort((a, b) => a.localOffset - b.localOffset)) {
    if (entry.localOffset !== nextLocal) invalidArchive('overlapping or unindexed ZIP entry data');
    nextLocal = entry.localEnd;
  }
  if (nextLocal !== directoryOffset) invalidArchive('unindexed ZIP entry data');
  if (!entries.some(({ name, size }) => size > 0 && !name.includes('/') && /\.mscx$/iu.test(name))) {
    invalidArchive('missing main .mscx score');
  }
  return entries;
}

async function verifyEntry(bytes: Uint8Array, entry: ZipEntry, retain: boolean): Promise<Uint8Array | undefined> {
  const compressed = bytes.subarray(entry.dataOffset, entry.dataEnd);
  if (entry.method === 0) {
    if (crc32(compressed) !== entry.crc) invalidArchive('ZIP entry checksum mismatch');
    return retain ? compressed : undefined;
  }

  const inflater = createInflateRaw({ chunkSize: 64 * 1024 });
  const unpacked = retain ? new Uint8Array(entry.size) : undefined;
  let length = 0;
  let checksum = 0;
  inflater.end(compressed);
  try {
    for await (const chunk of inflater as AsyncIterable<Buffer>) {
      const nextLength = length + chunk.byteLength;
      if (nextLength > entry.size) invalidArchive('ZIP entry exceeds its declared size');
      unpacked?.set(chunk, length);
      checksum = crc32(chunk, checksum);
      length = nextLength;
    }
  } catch {
    invalidArchive('invalid or oversized ZIP deflate stream');
  }
  if (length !== entry.size || checksum !== entry.crc || inflater.bytesWritten !== compressed.byteLength) {
    invalidArchive('ZIP entry length or checksum mismatch');
  }
  return unpacked;
}

function hasSignature(bytes: Uint8Array, text: string, offset = 0): boolean {
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function isRiff(bytes: Uint8Array, form: string): boolean {
  return bytes.byteLength > 12 && hasSignature(bytes, 'RIFF') && hasSignature(bytes, form, 8) &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8 <= bytes.byteLength;
}

function hasAudioHeader(bytes: Uint8Array, extension: string): boolean {
  switch (extension) {
    case 'ogg': {
      if (!hasSignature(bytes, 'OggS') || bytes[4] !== 0 || ((bytes[5] ?? 0) & 2) === 0) return false;
      const packet = 27 + (bytes[26] ?? 0);
      return hasSignature(bytes, '\x01vorbis', packet) || hasSignature(bytes, 'OpusHead', packet) ||
        hasSignature(bytes, '\x7fFLAC', packet);
    }
    case 'wav': return isRiff(bytes, 'WAVE');
    case 'flac': return bytes.byteLength > 42 && hasSignature(bytes, 'fLaC');
    case 'm4a': return bytes.byteLength > 16 && hasSignature(bytes, 'ftyp', 4);
    case 'mp3': {
      let offset = 0;
      if (hasSignature(bytes, 'ID3') && bytes.byteLength >= 10) {
        offset = 10 + (bytes[5]! & 0x10 ? 10 : 0);
        for (let index = 6; index < 10; index++) offset += (bytes[index]! & 0x7f) << (7 * (9 - index));
      }
      const flags = bytes[offset + 1] ?? 0;
      return bytes.byteLength > offset + 4 && bytes[offset] === 0xff && (flags & 0xe0) === 0xe0 &&
        (flags & 0x18) !== 0x08 && (flags & 0x06) === 0x02;
    }
    default: return false;
  }
}

interface MediaCandidate {
  entry: ZipEntry;
  fileName: string;
  extension: string;
  priority: number;
}

function sortMedia(entries: ZipEntry[], kind: 'audio' | 'soundFont'): MediaCandidate[] {
  const isAudio = kind === 'audio';
  const extensions = isAudio ? audioExtensions : soundFontExtensions;
  const candidates: MediaCandidate[] = [];
  for (const entry of entries) {
    const fileName = entry.name.slice(entry.name.lastIndexOf('/') + 1);
    const extension = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase();
    const formatRank = extensions.indexOf(extension);
    if (formatRank < 0 || !fileName.includes('.')) continue;
    const lowerName = entry.name.toLowerCase();
    const canonicalName = `${isAudio ? 'audio' : 'soundfont'}.${extension}`;
    const mediaDirectory = isAudio ? /^(?:audio|media|recordings)\//u : /^(?:soundfonts|soundfont|sounds)\//u;
    // Native legacy `audio.ogg` first, then named root assets, role folders, root files, and other attachments.
    const locationRank = lowerName === canonicalName ? 0 : mediaDirectory.test(lowerName) ? 1 :
      lowerName.includes('/') ? 3 : 2;
    candidates.push({ entry, fileName, extension, priority: locationRank * extensions.length + formatRank });
  }
  return candidates.sort((a, b) => a.priority - b.priority || (a.entry.name < b.entry.name ? -1 : 1));
}

function localAbsolute(path: string): boolean {
  return isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/iu.test(path));
}

async function checkExecutable(path: string): Promise<string | undefined> {
  if (!localAbsolute(path) || (process.platform === 'win32' && !/\.exe$/iu.test(path))) return undefined;
  try {
    const actualPath = await realpath(path);
    if (!localAbsolute(actualPath) || (process.platform === 'win32' && !/\.exe$/iu.test(actualPath)) ||
        !(await stat(actualPath)).isFile()) return undefined;
    await access(actualPath, constants.X_OK);
    return actualPath;
  } catch {
    return undefined;
  }
}

function absolutePathDirectories(): string[] {
  return (process.env.PATH ?? '').split(delimiter).map((path) =>
    process.platform === 'win32' ? path.replace(/^"(.*)"$/u, '$1') : path,
  ).filter(localAbsolute);
}

async function findExecutable(override?: string): Promise<string> {
  const selected = override ?? process.env.FERMATA_MUSESCORE_PATH;
  if (selected !== undefined) {
    const executable = await checkExecutable(selected);
    if (!executable) {
      const label = override === undefined ? 'FERMATA_MUSESCORE_PATH' : 'The selected MuseScore path';
      throw new Error(`${label} must point to an existing MuseScore executable at an absolute local path.`);
    }
    return executable;
  }

  let installPaths: string[];
  const exeNames = process.platform === 'win32' ? ['MuseScore4.exe'] : ['musescore4', 'mscore4'];
  if (process.platform === 'win32') {
    const windowsProgramFiles = [`${process.env.SystemDrive ?? 'C:'}\\Program Files`,
      process.env.ProgramW6432 ?? '', process.env.ProgramFiles ?? '', process.env['ProgramFiles(x86)'] ?? ''];
    installPaths = windowsProgramFiles.filter(localAbsolute).flatMap((path) =>
      ['MuseScore 4', 'MuseScore Studio 4', 'MuseScore Studio'].map((product) => join(path, product, 'bin', 'MuseScore4.exe')),
    );
  } else if (process.platform === 'darwin') {
    installPaths = ['MuseScore 4', 'MuseScore Studio'].flatMap((product) =>
      ['mscore', 'MuseScore4', 'MuseScore'].map((name) => `/Applications/${product}.app/Contents/MacOS/${name}`),
    );
  } else {
    installPaths = ['/usr/bin', '/usr/local/bin'].flatMap((path) => exeNames.map((name) => join(path, name)));
  }
  for (const path of new Set(installPaths)) {
    const executable = await checkExecutable(path);
    if (executable) return executable;
  }

  const isWindows = process.platform === 'win32';
  const pathKey = (path: string) => isWindows ? normalize(path).toLowerCase() : normalize(path);
  const cwd = pathKey(await realpath(process.cwd()));
  for (const path of new Set(absolutePathDirectories())) {
    let directory: string;
    try {
      directory = await realpath(path);
    } catch {
      continue;
    }
    if (pathKey(directory) === cwd) continue;
    for (const name of exeNames) {
      const executable = await checkExecutable(join(directory, name));
      if (executable && pathKey(dirname(executable)) !== cwd) return executable;
    }
  }
  throw new Error('MuseScore Studio 4 was not found. Install it or set FERMATA_MUSESCORE_PATH to its absolute executable path.');
}

function runExport(executable: string, directory: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolveOutput, reject) => {
    execFile(executable, args, {
      cwd: directory,
      shell: false,
      windowsHide: true,
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_CLI_LOG_BYTES,
      env: { ...process.env, PATH: absolutePathDirectories().join(delimiter) },
    }, (error, _stdout, stderr) => {
      if (!error) {
        resolveOutput();
        return;
      }
      const detail = stderr.replace(/[\u0000-\u0020\u007f]+/gu, ' ').trim().slice(-750);
      const reason = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'exceeded the diagnostic output limit' :
        error.killed ? `timed out after ${timeout / 1000} seconds` : `failed (${error.code ?? error.signal ?? 'unknown error'})`;
      reject(new Error(`MuseScore ${reason}${detail ? `: ${detail}` : '.'}`));
    });
  });
}

async function readOutput(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0) throw new Error('MuseScore did not create a non-empty file.');
    const { size } = info;
    if (size > maxBytes) throw new Error(`MuseScore output exceeds ${maxBytes / MiB} MiB.`);
    // Own the backing buffer: Electron serializes it in full when returning the asset over IPC.
    const bytes = Buffer.allocUnsafeSlow(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error('MuseScore output was truncated.');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function convertMuseScore(bytes: Uint8Array, executableOverride?: string): Promise<MuseScoreConversion> {
  const entries = inspectArchive(bytes);
  const executable = await findExecutable(executableOverride);
  const warnings: string[] = [];
  const audioCandidates = sortMedia(entries, 'audio');
  const soundFontCandidates = sortMedia(entries, 'soundFont');
  const checked = new Set<ZipEntry>();

  const selectAsset = async (candidates: MediaCandidate[], isAudio: boolean): Promise<MuseScoreMediaAsset | undefined> => {
    for (const { entry, fileName, extension } of candidates) {
      if (entry.size === 0 || entry.size > (isAudio ? MAX_AUDIO_BYTES : MAX_SOUNDFONT_BYTES)) continue;
      const unpacked = await verifyEntry(bytes, entry, true);
      checked.add(entry);
      if (unpacked && (isAudio ? hasAudioHeader(unpacked, extension) : isRiff(unpacked, 'sfbk'))) {
        return { fileName, bytes: entry.method === 0 ? new Uint8Array(unpacked) : unpacked };
      }
    }
    if (candidates.length) warnings.push(`No supported embedded ${isAudio ? 'audio' : 'SoundFont'} was usable.`);
    return undefined;
  };

  // Only archive members can become attached media. Score paths and URLs are never resolved here.
  const audio = await selectAsset(audioCandidates, true);
  const soundFont = await selectAsset(soundFontCandidates, false);
  for (const entry of entries) if (!checked.has(entry)) await verifyEntry(bytes, entry, false);

  const directory = await mkdtemp(join(tmpdir(), 'fermata-musescore-'));
  try {
    const input = join(directory, 'input.mscz');
    await writeFile(input, bytes, { flag: 'wx', mode: 0o600 });
    const xmlPath = join(directory, 'score.musicxml');
    const svgPath = join(directory, 'page.svg');
    const sposPath = join(directory, 'score.spos');
    const mposPath = join(directory, 'score.mpos');
    const jobPath = join(directory, 'export-job.json');
    let musicXml: string;
    let batchSucceeded = false;
    try {
      await writeFile(
        jobPath,
        JSON.stringify([{ in: input, out: [xmlPath, svgPath, sposPath, mposPath] }]),
        { flag: 'wx', mode: 0o600 },
      );
      try {
        await runExport(executable, directory, ['-j', jobPath], SCORE_TIMEOUT_MS);
        batchSucceeded = true;
      } catch {
        await runExport(executable, directory, ['-o', xmlPath, input], SCORE_TIMEOUT_MS);
      }
      musicXml = utf8.decode(await readOutput(xmlPath, MAX_SCORE_BYTES));
      const prolog = /^\uFEFF?\s*(?:<\?xml[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+score-partwise[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<score-partwise(?:\s|>)/u;
      if (!prolog.test(musicXml) || XMLValidator.validate(musicXml) !== true) {
        throw new Error('MuseScore output was not a valid partwise MusicXML score.');
      }
    } catch (error) {
      throw new Error(`Could not export MusicXML from the MuseScore score: ${(error as Error).message}`);
    }

    const result: MuseScoreConversion = { musicXml, warnings };
    if (batchSucceeded) {
      try {
        const dirEntries = await readdir(directory);
        const numberedPages = dirEntries
          .map((name) => {
            const match = /^page-(\d+)\.svg$/iu.exec(name);
            return match ? { name, pageNum: Number.parseInt(match[1]!, 10) } : null;
          })
          .filter((item): item is { name: string; pageNum: number } => item !== null && Number.isFinite(item.pageNum))
          .sort((a, b) => a.pageNum - b.pageNum);
        const pageNames = numberedPages.length > 0
          ? numberedPages.map((p) => p.name)
          : dirEntries.includes('page.svg')
            ? ['page.svg']
            : [];
        if (pageNames.length === 0) {
          throw new Error('MuseScore did not produce any SVG pages.');
        }
        if (pageNames.length > MAX_ENGRAVED_PAGES) {
          throw new Error(`Score exceeds ${MAX_ENGRAVED_PAGES} SVG pages.`);
        }

        let remainingBytes = MAX_ENGRAVED_BYTES;
        const sposBuf = await readOutput(sposPath, Math.min(MAX_SCORE_BYTES, remainingBytes));
        remainingBytes -= sposBuf.length;
        const mposBuf = await readOutput(mposPath, Math.min(MAX_SCORE_BYTES, remainingBytes));
        remainingBytes -= mposBuf.length;

        const sposXml = utf8.decode(sposBuf);
        const mposXml = utf8.decode(mposBuf);
        if (XMLValidator.validate(sposXml) !== true || XMLValidator.validate(mposXml) !== true) {
          throw new Error('MuseScore position maps were not valid XML.');
        }

        const svgs: string[] = [];
        for (const pageName of pageNames) {
          if (remainingBytes <= 0) {
            throw new Error(`MuseScore SVG output exceeds ${MAX_ENGRAVED_BYTES / MiB} MiB.`);
          }
          const svgBuf = await readOutput(join(directory, pageName), remainingBytes);
          remainingBytes -= svgBuf.length;
          const svgText = utf8.decode(svgBuf);
          if (!/<svg\b/iu.test(svgText)) {
            throw new Error(`MuseScore page "${pageName}" was not a valid SVG.`);
          }
          svgs.push(svgText);
        }

        const engraving: MuseScoreEngravingData = { svgs, sposXml, mposXml };
        result.engraving = engraving;
      } catch (error) {
        warnings.push(`MuseScore native page layout could not be exported: ${(error as Error).message}`);
      }
    } else {
      warnings.push('MuseScore native page layout could not be exported; using automatic score engraving.');
    }
    if (soundFont) result.soundFont = soundFont;
    if (audio) result.audio = audio;
    const midiPath = join(directory, 'score.mid');
    try {
      // This option unrolls the score in the converter before MIDI serialization, regardless of export preferences.
      await runExport(executable, directory, ['--unroll-repeats', '-o', midiPath, input], SCORE_TIMEOUT_MS);
      const midi = await readOutput(midiPath, MAX_MIDI_BYTES);
      if (midi.length < 22 || !hasSignature(midi, 'MThd') || midi.readUInt32BE(4) !== 6 || !hasSignature(midi, 'MTrk', 14)) {
        throw new Error('MuseScore output was not a standard MIDI file.');
      }
      result.midi = midi;
    } catch (error) {
      warnings.push(`MuseScore could not export playback MIDI: ${(error as Error).message}`);
    }
    if (!audio) {
      // Audio must run separately from other writers. Do not override the score's mixer/sound profile.
      const audioName = 'MuseScore Playback.ogg';
      const audioPath = join(directory, audioName);
      try {
        await runExport(executable, directory, ['-o', audioPath, input], AUDIO_TIMEOUT_MS);
        const rendered = await readOutput(audioPath, MAX_AUDIO_BYTES);
        if (!hasAudioHeader(rendered, 'ogg')) throw new Error('MuseScore output was not Ogg audio.');
        result.audio = { fileName: audioName, bytes: rendered };
      } catch (error) {
        warnings.push(`MuseScore could not render playback audio: ${(error as Error).message}`);
      }
    }
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
