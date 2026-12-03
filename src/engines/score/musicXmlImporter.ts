import { strFromU8, Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import type { ScoreAsset, ScoreImporter, ScoreImportResult } from '@core/interfaces/scoreImporter';
import {
  createTimelineIR,
  TRACK_PALETTE,
  type PedalEvent,
  type PerformanceNoteEvent,
  type RepeatOccurrence,
  type ScoreNote,
  type TempoEvent,
  type TimelineIR,
  type TrackInfo,
} from '@core/model/timeline';
import { asPerformanceMicros } from '@core/time/clock';
import { createRational } from '@core/time/rational';
import { detectEncodedSystemBreaks, renderScoreWithVerovio } from './verovioEngine';

export const MAX_MXL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_MXL_ENTRIES = 500;
const MXL_STREAM_CHUNK_BYTES = 64 * 1024;

type OrderedXmlNode = Record<string, unknown> & {
  ':@'?: Record<string, unknown>;
};

const orderedParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  preserveOrder: true,
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
});

const plainParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  trimValues: true,
});

function tagNameOf(node: OrderedXmlNode): string | undefined {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') {
      return key;
    }
  }
  return undefined;
}

function childrenOf(node: OrderedXmlNode, tag: string): OrderedXmlNode[] {
  const val = node[tag];
  return Array.isArray(val) ? (val as OrderedXmlNode[]) : [];
}

function findChild(nodes: OrderedXmlNode[], tag: string): OrderedXmlNode | undefined {
  return nodes.find((n) => tagNameOf(n) === tag);
}

function findChildren(nodes: OrderedXmlNode[], tag: string): OrderedXmlNode[] {
  return nodes.filter((n) => tagNameOf(n) === tag);
}

function textOf(nodes: OrderedXmlNode[], tag: string): string | undefined {
  const child = findChild(nodes, tag);
  if (!child) return undefined;
  const inner = childrenOf(child, tag);
  for (const item of inner) {
    if (typeof item['#text'] === 'string') {
      return item['#text'];
    }
  }
  return undefined;
}

function attrOf(node: OrderedXmlNode, key: string): string | undefined {
  const attrs = node[':@'];
  if (!attrs) return undefined;
  const v = attrs[key];
  return typeof v === 'string' ? v : v != null ? String(v) : undefined;
}

function assertSafeZipPath(entryPath: string): void {
  const normalized = entryPath.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..')
  ) {
    throw new Error(`Security error: unsafe ZIP entry path "${entryPath}"`);
  }
}

/**
 * Inspects ZIP Central Directory metadata BEFORE inflating any entry so oversized,
 * high-entry-count, or path-traversal MXL archives are rejected prior to memory allocation.
 */
function inspectZipCentralDirectory(bytes: Uint8Array): string[] {
  if (bytes.byteLength < 22) {
    throw new Error('Invalid or corrupted MXL archive: truncated ZIP header');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;

  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }

  if (eocdOffset < 0) {
    throw new Error('Invalid or corrupted MXL archive: missing ZIP end-of-central-directory');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries === 0) {
    throw new Error('MXL archive is empty');
  }
  if (totalEntries > MAX_MXL_ENTRIES) {
    throw new Error(`MXL archive exceeds max entry count (${MAX_MXL_ENTRIES})`);
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error('Invalid or corrupted MXL archive: central directory out of bounds');
  }

  let cursor = cdOffset;
  let declaredTotalBytes = 0;
  const entryNames: string[] = [];

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Invalid or corrupted MXL archive: invalid central directory entry');
    }
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);

    if (cursor + 46 + nameLen > bytes.byteLength) {
      throw new Error('Invalid or corrupted MXL archive: entry name out of bounds');
    }
    const entryName = strFromU8(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    assertSafeZipPath(entryName);
    entryNames.push(entryName);

    declaredTotalBytes += uncompressedSize;
    if (declaredTotalBytes > MAX_MXL_UNCOMPRESSED_BYTES) {
      throw new Error('MXL archive exceeds maximum uncompressed size limit (32 MB)');
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entryNames;
}

function streamMxlArchive(
  bytes: Uint8Array,
  opts: {
    bufferPredicate: (name: string) => boolean;
    inflateAll: boolean;
  },
): Map<string, Uint8Array[]> {
  const collected = new Map<string, Uint8Array[]>();
  const entryNames: string[] = [];
  let actualTotalBytes = 0;
  let streamError: Error | null = null;

  const unzip = new Unzip((file) => {
    if (streamError) return;
    try {
      assertSafeZipPath(file.name);
    } catch (err) {
      streamError = err as Error;
      return;
    }

    entryNames.push(file.name);
    if (entryNames.length > MAX_MXL_ENTRIES) {
      streamError = new Error(`MXL archive exceeds max entry count (${MAX_MXL_ENTRIES})`);
      return;
    }

    const shouldBuffer = opts.bufferPredicate(file.name);
    if (!opts.inflateAll && !shouldBuffer) {
      return;
    }

    const chunks: Uint8Array[] = [];
    if (shouldBuffer) {
      collected.set(file.name, chunks);
    }

    file.ondata = (err, data, final) => {
      if (streamError) return;
      if (err) {
        streamError = new Error(`Invalid or corrupted MXL archive: ${err.message}`);
        return;
      }
      if (data && data.byteLength > 0) {
        actualTotalBytes += data.byteLength;
        if (actualTotalBytes > MAX_MXL_UNCOMPRESSED_BYTES) {
          collected.clear();
          streamError = new Error('MXL archive exceeds maximum uncompressed size limit (32 MB)');
          return;
        }
        if (shouldBuffer) {
          chunks.push(data);
        }
      }
      void final;
    };
    file.start();
  });

  unzip.register(UnzipPassThrough);
  unzip.register(UnzipInflate);

  for (let offset = 0; offset < bytes.byteLength; offset += MXL_STREAM_CHUNK_BYTES) {
    const end = Math.min(bytes.byteLength, offset + MXL_STREAM_CHUNK_BYTES);
    try {
      unzip.push(bytes.subarray(offset, end), end === bytes.byteLength);
    } catch (err) {
      throw new Error(`Invalid or corrupted MXL archive: ${(err as Error).message}`);
    }
    if (streamError) {
      throw streamError;
    }
  }

  if (entryNames.length === 0) {
    throw new Error('MXL archive is empty');
  }

  return collected;
}

function joinChunks(collected: Map<string, Uint8Array[]>, name: string): Uint8Array | undefined {
  const parts = collected.get(name);
  if (!parts) return undefined;
  const total = parts.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

export function extractMusicXmlFromMxl(bytes: Uint8Array): string {
  const centralEntries = inspectZipCentralDirectory(bytes);

  let targetEntryName: string | undefined;
  if (centralEntries.includes('META-INF/container.xml')) {
    const containerCollected = streamMxlArchive(bytes, {
      bufferPredicate: (n) => n === 'META-INF/container.xml',
      inflateAll: false,
    });
    const containerBytes = joinChunks(containerCollected, 'META-INF/container.xml');
    if (containerBytes) {
      const containerXml = strFromU8(containerBytes);
      const parsed = plainParser.parse(containerXml) as {
        container?: {
          rootfiles?: {
            rootfile?: { 'full-path'?: string } | Array<{ 'full-path'?: string }>;
          };
        };
      };
      const rootfileNode = parsed.container?.rootfiles?.rootfile;
      const firstRoot = Array.isArray(rootfileNode) ? rootfileNode[0] : rootfileNode;
      const fullPath = firstRoot?.['full-path'];
      if (fullPath) {
        assertSafeZipPath(fullPath);
        if (!centralEntries.includes(fullPath)) {
          throw new Error(`MXL container rootfile "${fullPath}" not found in archive`);
        }
        targetEntryName = fullPath;
      }
    }
  }

  if (!targetEntryName) {
    targetEntryName = centralEntries.find(
      (n) => !n.startsWith('META-INF/') && /\.(musicxml|xml)$/i.test(n),
    );
  }
  if (!targetEntryName) {
    throw new Error('No MusicXML document found inside MXL archive');
  }

  const extracted = streamMxlArchive(bytes, {
    bufferPredicate: (n) => n === targetEntryName,
    inflateAll: true,
  });
  const targetBytes = joinChunks(extracted, targetEntryName);
  if (!targetBytes) {
    throw new Error(`MXL container rootfile "${targetEntryName}" not found in archive`);
  }
  return strFromU8(targetBytes);
}

const STEP_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

function pitchToMidi(step: string, alter: number, octave: number): number {
  const semi = STEP_TO_SEMITONE[step.toUpperCase()];
  if (semi === undefined) {
    throw new Error(`Invalid MusicXML pitch step "${step}"`);
  }
  return (octave + 1) * 12 + semi + Math.round(alter);
}

const DYNAMIC_VELOCITIES: ReadonlyMap<string, number> = new Map([
  ['pppppp', 4], ['ppppp', 8], ['pppp', 12], ['ppp', 16], ['pp', 33], ['p', 49],
  ['mp', 64], ['mf', 80], ['f', 96], ['ff', 112], ['fff', 120], ['ffff', 124],
  ['fffff', 126], ['ffffff', 127],
]);

function dynamicsVelocity(raw: string | undefined): number | undefined {
  const dynamics = Number.parseFloat(raw ?? '');
  return Number.isFinite(dynamics)
    ? Math.max(1, Math.min(127, Math.round((dynamics / 100) * 90)))
    : undefined;
}

function soundVelocity(sound: OrderedXmlNode | undefined): number | undefined {
  return sound ? dynamicsVelocity(attrOf(sound, 'dynamics')) : undefined;
}

interface MeasureExpansionStep {
  sourceMeasureIndex: number;
  occurrenceIndex: number;
}

/**
 * Expands forward/backward repeats and 1st/2nd volta endings into a flat
 * playback sequence. Tracks backward repeats per section so multiple
 * independent repeat sections without volta endings reset pass cleanly.
 */
function expandMeasureSequence(measures: OrderedXmlNode[]): MeasureExpansionStep[] {
  const sequence: MeasureExpansionStep[] = [];
  const visitCounts = new Map<number, number>();
  const backwardJumpCounts = new Map<number, number>();
  let repeatStartIdx = 0;
  let pass = 1;
  let i = 0;
  const maxSteps = Math.max(1, measures.length * 16);

  while (i < measures.length && sequence.length < maxSteps) {
    const m = measures[i]!;
    const mChildren = childrenOf(m, 'measure');
    const barlines = findChildren(mChildren, 'barline');

    let hasForwardRepeat = false;
    let hasBackwardRepeat = false;
    let backwardTimes = 2;
    let endingStartNumbers: number[] | null = null;
    let endingEndType: 'stop' | 'discontinue' | undefined;

    for (const bl of barlines) {
      const blChildren = childrenOf(bl, 'barline');
      const rep = findChild(blChildren, 'repeat');
      if (rep) {
        const dir = attrOf(rep, 'direction');
        if (dir === 'forward') hasForwardRepeat = true;
        if (dir === 'backward') {
          hasBackwardRepeat = true;
          const timesAttr = attrOf(rep, 'times');
          if (timesAttr) {
            const parsedTimes = Number.parseInt(timesAttr, 10);
            if (Number.isFinite(parsedTimes) && parsedTimes >= 2) {
              backwardTimes = parsedTimes;
            }
          }
        }
      }
      const ending = findChild(blChildren, 'ending');
      if (ending) {
        const numStr = attrOf(ending, 'number') ?? '';
        const nums = numStr
          .split(',')
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter((n) => Number.isFinite(n));
        const t = attrOf(ending, 'type');
        if (t === 'start') {
          endingStartNumbers = nums;
        } else if (t === 'stop' || t === 'discontinue') {
          endingEndType = t;
        }
      }
    }

    if (hasForwardRepeat && pass === 1) {
      repeatStartIdx = i;
    }

    if (endingStartNumbers && endingStartNumbers.length > 0 && !endingStartNumbers.includes(pass)) {
      let j = i;
      while (j < measures.length) {
        const mj = measures[j]!;
        const mjBarlines = findChildren(childrenOf(mj, 'measure'), 'barline');
        const stopsHere = mjBarlines.some((bl) => {
          const end = findChild(childrenOf(bl, 'barline'), 'ending');
          const t = end ? attrOf(end, 'type') : undefined;
          return t === 'stop' || t === 'discontinue';
        });
        j++;
        if (stopsHere) break;
      }
      i = j;
      continue;
    }

    const count = (visitCounts.get(i) ?? 0) + 1;
    visitCounts.set(i, count);
    sequence.push({
      sourceMeasureIndex: i,
      occurrenceIndex: count - 1,
    });

    if (hasBackwardRepeat) {
      const jumpsTaken = backwardJumpCounts.get(i) ?? 0;
      if (jumpsTaken < backwardTimes - 1) {
        backwardJumpCounts.set(i, jumpsTaken + 1);
        pass = jumpsTaken + 2;
        i = repeatStartIdx;
        continue;
      }
      // Exiting this repeat section cleanly: reset pass & repeat start for any following section
      pass = 1;
      repeatStartIdx = i + 1;
    } else if (endingEndType === 'discontinue' || (endingEndType === 'stop' && pass > 1)) {
      pass = 1;
      repeatStartIdx = i + 1;
    }

    i++;
  }

  return sequence;
}

interface GlobalTempoSegment {
  startBeat: number;
  bpm: number;
  startMicros: number;
}

function buildGlobalTempoIntegrator(
  parts: OrderedXmlNode[],
  playbackSteps: MeasureExpansionStep[],
): {
  stepStartBeats: number[];
  stepEndBeats: number[];
  beatToMicros: (globalQuarterBeat: number) => number;
  tempoEvents: TempoEvent[];
} {
  const stepBeatLengths = new Array<number>(playbackSteps.length).fill(0);
  const rawTempoMarks: Array<{ beat: number; partOrder: number; bpm: number }> = [];

  for (let partIdx = 0; partIdx < parts.length; partIdx++) {
    const measures = findChildren(childrenOf(parts[partIdx]!, 'part'), 'measure');
    let divisions = 1;
    let timeSigQuarterBeats: number | null = null;

    // Pass 1a: discover beat length per step across all parts
    for (let stepIdx = 0; stepIdx < playbackSteps.length; stepIdx++) {
      const step = playbackSteps[stepIdx]!;
      const mNode = measures[step.sourceMeasureIndex];
      if (!mNode) continue;
      const mChildren = childrenOf(mNode, 'measure');
      let cursorDivs = 0;
      let maxDivs = 0;

      for (const item of mChildren) {
        const tag = tagNameOf(item);
        if (!tag) continue;
        const inner = childrenOf(item, tag);
        if (tag === 'attributes') {
          const divText = textOf(inner, 'divisions');
          if (divText) {
            const parsed = Number.parseFloat(divText);
            if (Number.isFinite(parsed) && parsed > 0) divisions = parsed;
          }
          const timeNode = findChild(inner, 'time');
          if (timeNode) {
            const timeInner = childrenOf(timeNode, 'time');
            const beats = Number.parseFloat(textOf(timeInner, 'beats') ?? '');
            const beatType = Number.parseFloat(textOf(timeInner, 'beat-type') ?? '');
            if (Number.isFinite(beats) && Number.isFinite(beatType) && beats > 0 && beatType > 0) {
              timeSigQuarterBeats = beats * (4 / beatType);
            }
          }
        } else if (tag === 'backup') {
          const d = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(d) && d > 0) cursorDivs = Math.max(0, cursorDivs - d);
        } else if (tag === 'forward') {
          const d = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(d) && d > 0) {
            cursorDivs += d;
            maxDivs = Math.max(maxDivs, cursorDivs);
          }
        } else if (tag === 'note') {
          const isGrace = findChild(inner, 'grace') !== undefined;
          const isChord = findChild(inner, 'chord') !== undefined;
          const d = isGrace ? 0 : Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (!isChord && Number.isFinite(d) && d > 0) {
            cursorDivs += d;
            maxDivs = Math.max(maxDivs, cursorDivs);
          }
        }
      }

      const partStepBeats = maxDivs > 0 ? maxDivs / divisions : (timeSigQuarterBeats ?? 4);
      stepBeatLengths[stepIdx] = Math.max(stepBeatLengths[stepIdx] ?? 0, partStepBeats);
    }
  }

  const stepStartBeats = new Array<number>(playbackSteps.length).fill(0);
  const stepEndBeats = new Array<number>(playbackSteps.length).fill(0);
  let accumBeat = 0;
  for (let s = 0; s < playbackSteps.length; s++) {
    stepStartBeats[s] = accumBeat;
    accumBeat += stepBeatLengths[s]! > 0 ? stepBeatLengths[s]! : 4;
    stepEndBeats[s] = accumBeat;
  }

  // Pass 1b: collect all <sound tempo="..."/> events across ALL parts on global beat axis
  for (let partIdx = 0; partIdx < parts.length; partIdx++) {
    const measures = findChildren(childrenOf(parts[partIdx]!, 'part'), 'measure');
    let divisions = 1;

    for (let stepIdx = 0; stepIdx < playbackSteps.length; stepIdx++) {
      const step = playbackSteps[stepIdx]!;
      const mNode = measures[step.sourceMeasureIndex];
      if (!mNode) continue;
      const mChildren = childrenOf(mNode, 'measure');
      const stepStartBeat = stepStartBeats[stepIdx]!;
      let cursorDivs = 0;

      const recordTempoFromSound = (soundNode: OrderedXmlNode | undefined, beat: number) => {
        const tempoAttr = soundNode ? attrOf(soundNode, 'tempo') : undefined;
        if (!tempoAttr) return;
        const bpm = Number.parseFloat(tempoAttr);
        if (Number.isFinite(bpm) && bpm > 0) {
          rawTempoMarks.push({
            beat,
            partOrder: partIdx,
            bpm,
          });
        }
      };

      for (const item of mChildren) {
        const tag = tagNameOf(item);
        if (!tag) continue;
        const inner = childrenOf(item, tag);
        if (tag === 'attributes') {
          const divText = textOf(inner, 'divisions');
          if (divText) {
            const parsed = Number.parseFloat(divText);
            if (Number.isFinite(parsed) && parsed > 0) divisions = parsed;
          }
        } else if (tag === 'direction') {
          const offsetText = textOf(inner, 'offset');
          const offsetDivs = offsetText ? Number.parseFloat(offsetText) || 0 : 0;
          recordTempoFromSound(
            findChild(inner, 'sound'),
            stepStartBeat + Math.max(0, cursorDivs + offsetDivs) / divisions,
          );
        } else if (tag === 'sound') {
          recordTempoFromSound(item, stepStartBeat + cursorDivs / divisions);
        } else if (tag === 'backup') {
          const d = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(d) && d > 0) cursorDivs = Math.max(0, cursorDivs - d);
        } else if (tag === 'forward') {
          const d = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(d) && d > 0) cursorDivs += d;
        } else if (tag === 'note') {
          const isGrace = findChild(inner, 'grace') !== undefined;
          const isChord = findChild(inner, 'chord') !== undefined;
          const d = isGrace ? 0 : Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (!isChord && Number.isFinite(d) && d > 0) cursorDivs += d;
        }
      }
    }
  }

  rawTempoMarks.sort((a, b) => a.beat - b.beat || a.partOrder - b.partOrder);

  const segments: GlobalTempoSegment[] = [];
  for (const mark of rawTempoMarks) {
    const prev = segments[segments.length - 1];
    if (prev && Math.abs(prev.startBeat - mark.beat) < 1e-6) {
      // Same beat: keep earlier part's tempo if already defined, else update
      continue;
    }
    if (segments.length === 0 && mark.beat > 1e-6) {
      segments.push({ startBeat: 0, bpm: 120, startMicros: 0 });
    }
    const last = segments[segments.length - 1];
    const startMicros = last
      ? last.startMicros + ((mark.beat - last.startBeat) * 60_000_000) / last.bpm
      : 0;
    segments.push({ startBeat: mark.beat, bpm: mark.bpm, startMicros });
  }

  if (segments.length === 0) {
    segments.push({ startBeat: 0, bpm: 120, startMicros: 0 });
  }

  const beatToMicros = (globalQuarterBeat: number): number => {
    const b = Math.max(0, globalQuarterBeat);
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid]!.startBeat <= b) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const seg = segments[lo]!;
    return Math.round(seg.startMicros + ((b - seg.startBeat) * 60_000_000) / seg.bpm);
  };

  const tempoEvents: TempoEvent[] = segments.map((s) => ({
    startMicros: asPerformanceMicros(Math.round(s.startMicros)),
    bpm: s.bpm,
    beatUnit: createRational(1, 4),
  }));

  return { stepStartBeats, stepEndBeats, beatToMicros, tempoEvents };
}

export interface MusicXmlParseOptions {
  includeVerovioTimemap?: boolean;
  preferEncodedBreaks?: boolean;
}

export function parseMusicXmlToTimeline(
  xmlString: string,
  titleFallback: string,
): { title: string; timeline: TimelineIR } {
  let doc: OrderedXmlNode[];
  try {
    doc = orderedParser.parse(xmlString) as OrderedXmlNode[];
  } catch (err) {
    throw new Error(`Malformed MusicXML: ${(err as Error).message}`);
  }

  const root = findChild(doc, 'score-partwise');
  if (!root) {
    throw new Error('Unsupported or invalid MusicXML: missing <score-partwise> root element');
  }
  const rootChildren = childrenOf(root, 'score-partwise');
  const workNode = findChild(rootChildren, 'work');
  const workTitle = workNode ? textOf(childrenOf(workNode, 'work'), 'work-title') : undefined;
  const movementTitle = textOf(rootChildren, 'movement-title');
  const title = (workTitle || movementTitle || titleFallback).trim();

  const partListNode = findChild(rootChildren, 'part-list');
  const partNameMap = new Map<string, string>();
  if (partListNode) {
    for (const sp of findChildren(childrenOf(partListNode, 'part-list'), 'score-part')) {
      const id = attrOf(sp, 'id');
      const name = textOf(childrenOf(sp, 'score-part'), 'part-name') ?? id ?? 'Piano';
      if (id) partNameMap.set(id, name);
    }
  }

  const parts = findChildren(rootChildren, 'part');
  if (parts.length === 0) {
    throw new Error('MusicXML document contains no <part> elements');
  }

  const masterMeasures = findChildren(childrenOf(parts[0]!, 'part'), 'measure');
  const playbackSteps = expandMeasureSequence(masterMeasures);
  const { stepStartBeats, stepEndBeats, beatToMicros, tempoEvents } = buildGlobalTempoIntegrator(
    parts,
    playbackSteps,
  );

  const tracksMap = new Map<string, TrackInfo>();
  const scoreNotes: ScoreNote[] = [];
  const scoreNotesById = new Map<string, ScoreNote>();
  const performanceNotes: PerformanceNoteEvent[] = [];
  const pedalEvents: PedalEvent[] = [];
  const repeatOccurrences: RepeatOccurrence[] = [];

  let maxDurationMicros = stepEndBeats.length > 0 ? beatToMicros(stepEndBeats[stepEndBeats.length - 1]!) : 0;

  const ensureTrack = (partId: string, partIndex: number, staff: number): TrackInfo => {
    const trackId = `${partId}-staff-${staff}`;
    const existing = tracksMap.get(trackId);
    if (existing) return existing;

    const partName = partNameMap.get(partId) ?? `Part ${partIndex + 1}`;
    const handLabel = staff === 1 ? 'Right Hand' : staff === 2 ? 'Left Hand' : `Staff ${staff}`;
    const colorHex = TRACK_PALETTE[tracksMap.size % TRACK_PALETTE.length]!;
    const track: TrackInfo = {
      id: trackId,
      name: `${partName} — ${handLabel}`,
      staff,
      visible: true,
      muted: false,
      colorHex,
    };
    tracksMap.set(trackId, track);
    return track;
  };

  for (let partIdx = 0; partIdx < parts.length; partIdx++) {
    const partNode = parts[partIdx]!;
    const partId = attrOf(partNode, 'id') ?? `P${partIdx + 1}`;
    const measures = findChildren(childrenOf(partNode, 'part'), 'measure');
    if (measures.length === 0) continue;

    let divisions = 1;
    let currentDynamics = 80;
    const staffDynamics = new Map<number, number>();
    const dynamicsMarks: Array<{ micros: number; staff: number; velocity: number }> = [];
    let transpose = 0;
    const staffTranspose = new Map<number, number>();
    let activePedalStartBeat: number | null = null;

    // Active ties keyed by `${partId}:${voice}:${midiPitch}`
    const openTies = new Map<string, { perf: PerformanceNoteEvent; lastScoreNoteId: string }>();
    let lastNoteStartDivs = 0;
    let lastNoteOnsetBeat = 0;

    for (let stepIdx = 0; stepIdx < playbackSteps.length; stepIdx++) {
      const step = playbackSteps[stepIdx]!;
      const measureNode = measures[step.sourceMeasureIndex];
      const stepStartBeat = stepStartBeats[stepIdx]!;
      const stepEndBeat = stepEndBeats[stepIdx]!;

      if (partIdx === 0) {
        repeatOccurrences.push({
          occurrenceIndex: step.occurrenceIndex,
          measureStart: step.sourceMeasureIndex,
          measureEnd: step.sourceMeasureIndex,
          startMicros: asPerformanceMicros(beatToMicros(stepStartBeat)),
          endMicros: asPerformanceMicros(beatToMicros(stepEndBeat)),
        });
      }

      if (!measureNode) continue;
      const measureChildren = childrenOf(measureNode, 'measure');
      let cursorDivs = 0;
      let noteIdxInMeasure = 0;
      const firstNewNote = performanceNotes.length;
      let explicitVelocities: Set<PerformanceNoteEvent> | undefined;
      dynamicsMarks.length = 0;

      for (const item of measureChildren) {
        const tag = tagNameOf(item);
        if (!tag) continue;
        const inner = childrenOf(item, tag);

        if (tag === 'attributes') {
          const divText = textOf(inner, 'divisions');
          if (divText) {
            const parsedDiv = Number.parseFloat(divText);
            if (Number.isFinite(parsedDiv) && parsedDiv > 0) {
              divisions = parsedDiv;
            }
          }
          for (const node of findChildren(inner, 'transpose')) {
            const values = childrenOf(node, 'transpose');
            const semitones = Number(textOf(values, 'chromatic') ?? '0')
              + 12 * Number(textOf(values, 'octave-change') ?? '0');
            if (!Number.isFinite(semitones)) continue;
            const staff = Number(attrOf(node, 'number') ?? '0');
            if (staff > 0) {
              staffTranspose.set(staff, semitones);
            } else {
              transpose = semitones;
              staffTranspose.clear();
            }
          }
          const stavesText = textOf(inner, 'staves');
          const staveCount = stavesText ? Number.parseInt(stavesText, 10) : 1;
          for (let s = 1; s <= Math.max(1, staveCount); s++) {
            ensureTrack(partId, partIdx, s);
          }
        } else if (tag === 'sound') {
          const velocity = soundVelocity(item);
          if (velocity !== undefined) {
            dynamicsMarks.push({ micros: beatToMicros(stepStartBeat + cursorDivs / divisions), staff: 0, velocity });
          }
        } else if (tag === 'direction') {
          const offsetDivs = Number(textOf(inner, 'offset') ?? '0') || 0;
          const curBeat = stepStartBeat + Math.max(0, cursorDivs + offsetDivs) / divisions;
          let velocity = soundVelocity(findChild(inner, 'sound'));
          const dirTypes = findChildren(inner, 'direction-type');
          for (const dt of dirTypes) {
            const values = childrenOf(dt, 'direction-type');
            if (velocity === undefined) {
              const dynamics = findChild(values, 'dynamics');
              for (const marking of dynamics ? childrenOf(dynamics, 'dynamics') : []) {
                const name = tagNameOf(marking);
                if (name) velocity = DYNAMIC_VELOCITIES.get(name);
                if (velocity !== undefined) break;
              }
            }
            const pedalNode = findChild(values, 'pedal');
            if (pedalNode) {
              const pType = attrOf(pedalNode, 'type');
              if (pType === 'start') {
                if (activePedalStartBeat === null) {
                  activePedalStartBeat = curBeat;
                }
              } else if (pType === 'stop') {
                if (activePedalStartBeat !== null && curBeat > activePedalStartBeat) {
                  pedalEvents.push({
                    startMicros: asPerformanceMicros(beatToMicros(activePedalStartBeat)),
                    endMicros: asPerformanceMicros(beatToMicros(curBeat)),
                    kind: 'sustain',
                    value: 127,
                  });
                }
                activePedalStartBeat = null;
              } else if (pType === 'change') {
                if (activePedalStartBeat !== null && curBeat > activePedalStartBeat) {
                  pedalEvents.push({
                    startMicros: asPerformanceMicros(beatToMicros(activePedalStartBeat)),
                    endMicros: asPerformanceMicros(beatToMicros(curBeat)),
                    kind: 'sustain',
                    value: 127,
                  });
                }
                activePedalStartBeat = curBeat;
              }
            }
          }
          if (velocity !== undefined) {
            const staff = Number.parseInt(textOf(inner, 'staff') ?? '0', 10) || 0;
            dynamicsMarks.push({ micros: beatToMicros(curBeat), staff, velocity });
          }
        } else if (tag === 'backup') {
          const durVal = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(durVal) && durVal > 0) {
            cursorDivs = Math.max(0, cursorDivs - durVal);
          }
        } else if (tag === 'forward') {
          const durVal = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(durVal) && durVal > 0) {
            cursorDivs += durVal;
          }
        } else if (tag === 'note') {
          const isGrace = findChild(inner, 'grace') !== undefined;
          const isRest = findChild(inner, 'rest') !== undefined;
          const isChord = findChild(inner, 'chord') !== undefined;
          const durVal = isGrace ? 0 : Number.parseFloat(textOf(inner, 'duration') ?? '0');
          const staff = Number.parseInt(textOf(inner, 'staff') ?? '1', 10) || 1;
          const voiceText = textOf(inner, 'voice')?.trim() || '1';
          const voiceNumber = Number(voiceText);
          const voice = Number.isSafeInteger(voiceNumber) && String(voiceNumber) === voiceText ? voiceNumber : voiceText;
          const track = ensureTrack(partId, partIdx, staff);

          const noteStartDivs = isChord ? lastNoteStartDivs : cursorDivs;
          const noteStartBeat = isChord ? lastNoteOnsetBeat : stepStartBeat + noteStartDivs / divisions;
          const noteEndBeat = noteStartBeat + durVal / divisions;

          if (!isChord) {
            lastNoteStartDivs = noteStartDivs;
            lastNoteOnsetBeat = noteStartBeat;
            cursorDivs += durVal;
          }

          if (isRest) continue;

          const pitchNode = findChild(inner, 'pitch');
          if (!pitchNode) continue;
          const pitchChildren = childrenOf(pitchNode, 'pitch');
          const stepChar = textOf(pitchChildren, 'step');
          const octText = textOf(pitchChildren, 'octave');
          if (!stepChar || !octText) continue;
          const alterText = textOf(pitchChildren, 'alter');
          const midiPitch = pitchToMidi(
            stepChar,
            alterText ? Number.parseFloat(alterText) : 0,
            Number.parseInt(octText, 10),
          ) + (staffTranspose.get(staff) ?? transpose);

          const noteStartMicros = beatToMicros(noteStartBeat);
          const noteEndMicros = beatToMicros(noteEndBeat);
          maxDurationMicros = Math.max(maxDurationMicros, noteEndMicros);

          const tieNodes = findChildren(inner, 'tie');
          const hasTieStart = tieNodes.some((t) => attrOf(t, 'type') === 'start');
          const hasTieStop = tieNodes.some((t) => attrOf(t, 'type') === 'stop');

          const writtenIdx = noteIdxInMeasure++;
          const scoreNoteId =
            attrOf(item, 'id') ?? `${partId}-m${step.sourceMeasureIndex}-n${writtenIdx}`;

          const tieKey = `${partId}:${voice}:${midiPitch}`;
          const existingTie = hasTieStop ? openTies.get(tieKey) : undefined;

          if (!scoreNotesById.has(scoreNoteId)) {
            const scoreNote: ScoreNote = {
              id: scoreNoteId,
              midiPitch,
              staff,
              voice,
              scoreTime: {
                measureIndex: step.sourceMeasureIndex,
                beat: createRational(Math.round(noteStartDivs), Math.round(divisions)),
                scoreElementId: scoreNoteId,
              },
              durationBeats: createRational(Math.max(1, Math.round(durVal)), Math.round(divisions)),
              ...(existingTie ? { tiedFromId: existingTie.lastScoreNoteId } : {}),
            };
            if (existingTie) {
              const startWritten = scoreNotesById.get(existingTie.lastScoreNoteId);
              if (startWritten) {
                startWritten.tiedToId = scoreNoteId;
              }
            }
            scoreNotes.push(scoreNote);
            scoreNotesById.set(scoreNoteId, scoreNote);
          }

          if (existingTie) {
            existingTie.perf.endMicros = asPerformanceMicros(
              Math.max(existingTie.perf.endMicros, noteEndMicros),
            );
            if (!existingTie.perf.scoreNoteIds.includes(scoreNoteId)) {
              existingTie.perf.scoreNoteIds.push(scoreNoteId);
            }
            if (hasTieStart) {
              existingTie.lastScoreNoteId = scoreNoteId;
            } else {
              openTies.delete(tieKey);
            }
          } else {
            // MuseScore exports per-note playback overrides as a MusicXML percentage of velocity 90.
            const velocity = dynamicsVelocity(attrOf(item, 'dynamics'));
            const perfEvent: PerformanceNoteEvent = {
              id: `perf-${performanceNotes.length}`,
              midiPitch,
              velocity: velocity ?? staffDynamics.get(staff) ?? currentDynamics,
              startMicros: asPerformanceMicros(noteStartMicros),
              endMicros: asPerformanceMicros(Math.max(noteStartMicros + 10_000, noteEndMicros)),
              trackId: track.id,
              staff,
              voice,
              scoreNoteIds: [scoreNoteId],
              repeatOccurrence: step.occurrenceIndex,
            };
            performanceNotes.push(perfEvent);
            if (velocity !== undefined) (explicitVelocities ??= new Set()).add(perfEvent);
            if (hasTieStart) {
              openTies.set(tieKey, { perf: perfEvent, lastScoreNoteId: scoreNoteId });
            }
          }
        }
      }

      if (dynamicsMarks.length > 0) {
        dynamicsMarks.sort((a, b) => a.micros - b.micros);
        // Voices and staves can be written out of time order after <backup>.
        const notes = performanceNotes.slice(firstNewNote).sort((a, b) => a.startMicros - b.startMicros);
        const setDynamics = (mark: (typeof dynamicsMarks)[number]) => {
          if (mark.staff) {
            staffDynamics.set(mark.staff, mark.velocity);
          } else {
            currentDynamics = mark.velocity;
            staffDynamics.clear();
          }
        };
        let next = 0;
        for (const note of notes) {
          while (next < dynamicsMarks.length && dynamicsMarks[next]!.micros <= note.startMicros) {
            setDynamics(dynamicsMarks[next++]!);
          }
          if (!explicitVelocities?.has(note)) note.velocity = staffDynamics.get(note.staff) ?? currentDynamics;
        }
        while (next < dynamicsMarks.length) setDynamics(dynamicsMarks[next++]!);
      }
    }

    if (activePedalStartBeat !== null) {
      const endBeat = stepEndBeats[stepEndBeats.length - 1] ?? activePedalStartBeat;
      if (endBeat > activePedalStartBeat) {
        pedalEvents.push({
          startMicros: asPerformanceMicros(beatToMicros(activePedalStartBeat)),
          endMicros: asPerformanceMicros(beatToMicros(endBeat)),
          kind: 'sustain',
          value: 127,
        });
      }
    }
  }

  const timeline = createTimelineIR({
    title,
    durationMicros: asPerformanceMicros(maxDurationMicros),
    tracks: Array.from(tracksMap.values()),
    scoreNotes,
    performanceNotes,
    tempoMap: tempoEvents,
    pedalEvents,
    repeatOccurrences,
  });

  return { title, timeline };
}

export class MusicXmlImporter implements ScoreImporter {
  readonly id = 'musicxml';
  readonly supportedExtensions = ['.musicxml', '.xml', '.mxl'] as const;

  canImport(fileName: string): boolean {
    const lower = fileName.toLowerCase();
    return this.supportedExtensions.some((ext) => lower.endsWith(ext));
  }

  async importFromXmlString(
    rawXml: string,
    fileName: string,
    options: MusicXmlParseOptions = {},
    sourceFormat: 'musicxml' | 'mxl' = 'musicxml',
    rawBytes?: Uint8Array,
  ): Promise<ScoreImportResult> {
    const hasEncodedSystemBreaks = detectEncodedSystemBreaks(rawXml);
    const { timeline } = parseMusicXmlToTimeline(
      rawXml,
      fileName.replace(/\.(musicxml|xml|mxl)$/i, ''),
    );
    const warnings: string[] = [];

    if (options.includeVerovioTimemap !== false) {
      const vrv = await renderScoreWithVerovio(rawXml, {
        preferEncodedBreaks: options.preferEncodedBreaks ?? true,
      });
      timeline.timemap = vrv.timemap.map((entry) => ({
        tstampMs: entry.tstamp,
        onIds: entry.on ?? [],
        offIds: entry.off ?? [],
      }));
    }

    const scoreAsset: ScoreAsset = {
      format: sourceFormat,
      rawXml,
      rawBytes,
      fileName,
      hasEncodedSystemBreaks,
    };

    return {
      scoreAsset,
      timelineIR: timeline,
      warnings,
    };
  }

  async importFromBytes(
    bytes: Uint8Array,
    fileName: string,
    options: MusicXmlParseOptions = {},
  ): Promise<ScoreImportResult> {
    const lower = fileName.toLowerCase();
    const isMxl = lower.endsWith('.mxl');
    const rawXml = isMxl ? extractMusicXmlFromMxl(bytes) : new TextDecoder('utf-8').decode(bytes);
    return this.importFromXmlString(
      rawXml,
      fileName,
      options,
      isMxl ? 'mxl' : 'musicxml',
      bytes,
    );
  }
}
