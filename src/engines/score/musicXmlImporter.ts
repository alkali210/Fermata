import { strFromU8, unzipSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import type { ScoreAsset, ScoreImporter, ScoreImportResult } from '@core/interfaces/scoreImporter';
import {
  createTimelineIR,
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

const MAX_MXL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_MXL_ENTRIES = 500;

const TRACK_PALETTE = ['#38bdf8', '#a855f7', '#34d399', '#fbbf24', '#f472b6', '#fb7185'] as const;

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

export function extractMusicXmlFromMxl(bytes: Uint8Array): string {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch (err) {
    throw new Error(`Invalid or corrupted MXL archive: ${(err as Error).message}`);
  }

  const names = Object.keys(entries);
  if (names.length === 0) {
    throw new Error('MXL archive is empty');
  }
  if (names.length > MAX_MXL_ENTRIES) {
    throw new Error(`MXL archive exceeds max entry count (${MAX_MXL_ENTRIES})`);
  }

  let totalBytes = 0;
  for (const name of names) {
    assertSafeZipPath(name);
    totalBytes += entries[name]?.byteLength ?? 0;
    if (totalBytes > MAX_MXL_UNCOMPRESSED_BYTES) {
      throw new Error('MXL archive exceeds maximum uncompressed size limit (32 MB)');
    }
  }

  // Check META-INF/container.xml for rootfile path
  const containerEntry = entries['META-INF/container.xml'];
  if (containerEntry) {
    const containerXml = strFromU8(containerEntry);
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
      const rootBytes = entries[fullPath];
      if (!rootBytes) {
        throw new Error(`MXL container rootfile "${fullPath}" not found in archive`);
      }
      return strFromU8(rootBytes);
    }
  }

  // Fallback to first XML/MusicXML file outside META-INF
  const fallbackName = names.find(
    (n) => !n.startsWith('META-INF/') && /\.(musicxml|xml)$/i.test(n),
  );
  if (!fallbackName || !entries[fallbackName]) {
    throw new Error('No MusicXML document found inside MXL archive');
  }
  return strFromU8(entries[fallbackName]!);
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

interface MeasureExpansionStep {
  sourceMeasureIndex: number;
  occurrenceIndex: number;
}

/**
 * Expands forward/backward repeats and 1st/2nd volta endings into a flat
 * playback sequence of source measure indices.
 */
function expandMeasureSequence(measures: OrderedXmlNode[]): MeasureExpansionStep[] {
  const sequence: MeasureExpansionStep[] = [];
  const visitCounts = new Map<number, number>();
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
    let endingStartNumbers: number[] | null = null;
    let endingEndType: 'stop' | 'discontinue' | undefined;

    for (const bl of barlines) {
      const blChildren = childrenOf(bl, 'barline');
      const rep = findChild(blChildren, 'repeat');
      if (rep) {
        const dir = attrOf(rep, 'direction');
        if (dir === 'forward') hasForwardRepeat = true;
        if (dir === 'backward') hasBackwardRepeat = true;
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

    // If entering an ending that does not include the current pass, skip until ending ends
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

    if (hasBackwardRepeat && pass === 1) {
      pass = 2;
      i = repeatStartIdx;
      continue;
    }

    if (endingEndType === 'discontinue' || (endingEndType === 'stop' && pass > 1 && !hasBackwardRepeat)) {
      pass = 1;
    }

    i++;
  }

  return sequence;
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

  const tracksMap = new Map<string, TrackInfo>();
  const scoreNotes: ScoreNote[] = [];
  const performanceNotes: PerformanceNoteEvent[] = [];
  const tempoMap: TempoEvent[] = [];
  const pedalEvents: PedalEvent[] = [];
  const repeatOccurrences: RepeatOccurrence[] = [];

  let maxDurationMicros = 0;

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

    const playbackSteps = expandMeasureSequence(measures);

    let divisions = 1;
    let currentBpm = 120;
    let currentDynamics = 80;
    let measureStartMicros = 0;
    let activePedalStartMicros: number | null = null;

    // Active ties keyed by `${voice}:${midiPitch}`
    const openTies = new Map<string, PerformanceNoteEvent>();
    let lastNoteOnsetMicros = 0;
    let prevScoreNoteId: string | undefined;

    if (partIdx === 0) {
      tempoMap.push({
        startMicros: asPerformanceMicros(0),
        bpm: currentBpm,
        beatUnit: createRational(1, 4),
      });
    }

    for (let stepIdx = 0; stepIdx < playbackSteps.length; stepIdx++) {
      const step = playbackSteps[stepIdx]!;
      const measureNode = measures[step.sourceMeasureIndex]!;
      const measureChildren = childrenOf(measureNode, 'measure');
      const measureNumberAttr = attrOf(measureNode, 'number');
      const measureNumber = measureNumberAttr ? Number.parseInt(measureNumberAttr, 10) || step.sourceMeasureIndex + 1 : step.sourceMeasureIndex + 1;

      let cursorDivs = 0;
      let maxCursorDivs = 0;
      // Accumulate elapsed microseconds within measure using current BPM
      const divsToMicros = (divs: number, bpm: number, divPerQuarter: number): number =>
        Math.round((divs / divPerQuarter) * (60 / bpm) * 1_000_000);

      let cursorMicros = measureStartMicros;
      let maxMeasureEndMicros = measureStartMicros;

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
          const stavesText = textOf(inner, 'staves');
          const staveCount = stavesText ? Number.parseInt(stavesText, 10) : 1;
          for (let s = 1; s <= Math.max(1, staveCount); s++) {
            ensureTrack(partId, partIdx, s);
          }
        } else if (tag === 'direction') {
          const soundNode = findChild(inner, 'sound');
          if (soundNode) {
            const tempoAttr = attrOf(soundNode, 'tempo');
            if (tempoAttr) {
              const bpm = Number.parseFloat(tempoAttr);
              if (Number.isFinite(bpm) && bpm > 0) {
                currentBpm = bpm;
                if (partIdx === 0) {
                  tempoMap.push({
                    startMicros: asPerformanceMicros(cursorMicros),
                    bpm: currentBpm,
                    beatUnit: createRational(1, 4),
                  });
                }
              }
            }
            const dynAttr = attrOf(soundNode, 'dynamics');
            if (dynAttr) {
              const dyn = Number.parseFloat(dynAttr);
              if (Number.isFinite(dyn)) {
                currentDynamics = Math.max(1, Math.min(127, Math.round((dyn / 100) * 90)));
              }
            }
          }

          const dirTypes = findChildren(inner, 'direction-type');
          for (const dt of dirTypes) {
            const pedalNode = findChild(childrenOf(dt, 'direction-type'), 'pedal');
            if (pedalNode && partIdx === 0) {
              const pType = attrOf(pedalNode, 'type');
              if (pType === 'start') {
                if (activePedalStartMicros === null) {
                  activePedalStartMicros = cursorMicros;
                }
              } else if (pType === 'stop') {
                if (activePedalStartMicros !== null && cursorMicros > activePedalStartMicros) {
                  pedalEvents.push({
                    startMicros: asPerformanceMicros(activePedalStartMicros),
                    endMicros: asPerformanceMicros(cursorMicros),
                    kind: 'sustain',
                    value: 127,
                  });
                }
                activePedalStartMicros = null;
              } else if (pType === 'change') {
                if (activePedalStartMicros !== null && cursorMicros > activePedalStartMicros) {
                  pedalEvents.push({
                    startMicros: asPerformanceMicros(activePedalStartMicros),
                    endMicros: asPerformanceMicros(cursorMicros),
                    kind: 'sustain',
                    value: 127,
                  });
                }
                activePedalStartMicros = cursorMicros;
              }
            }
          }
        } else if (tag === 'backup') {
          const durVal = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(durVal) && durVal > 0) {
            cursorDivs = Math.max(0, cursorDivs - durVal);
            cursorMicros = measureStartMicros + divsToMicros(cursorDivs, currentBpm, divisions);
          }
        } else if (tag === 'forward') {
          const durVal = Number.parseFloat(textOf(inner, 'duration') ?? '0');
          if (Number.isFinite(durVal) && durVal > 0) {
            cursorDivs += durVal;
            cursorMicros = measureStartMicros + divsToMicros(cursorDivs, currentBpm, divisions);
            maxCursorDivs = Math.max(maxCursorDivs, cursorDivs);
            maxMeasureEndMicros = Math.max(maxMeasureEndMicros, cursorMicros);
          }
        } else if (tag === 'note') {
          const isGrace = findChild(inner, 'grace') !== undefined;
          const isRest = findChild(inner, 'rest') !== undefined;
          const isChord = findChild(inner, 'chord') !== undefined;
          const durVal = isGrace ? 0 : Number.parseFloat(textOf(inner, 'duration') ?? '0');
          const staff = Number.parseInt(textOf(inner, 'staff') ?? '1', 10) || 1;
          const voice = Number.parseInt(textOf(inner, 'voice') ?? '1', 10) || 1;
          const track = ensureTrack(partId, partIdx, staff);

          const noteStartDivs = isChord ? Math.max(0, cursorDivs - durVal) : cursorDivs;
          const noteStartMicros = isChord
            ? lastNoteOnsetMicros
            : measureStartMicros + divsToMicros(noteStartDivs, currentBpm, divisions);
          const noteDurMicros = divsToMicros(durVal, currentBpm, divisions);
          const noteEndMicros = noteStartMicros + noteDurMicros;

          if (!isChord) {
            lastNoteOnsetMicros = noteStartMicros;
            cursorDivs += durVal;
            cursorMicros = measureStartMicros + divsToMicros(cursorDivs, currentBpm, divisions);
            maxCursorDivs = Math.max(maxCursorDivs, cursorDivs);
            maxMeasureEndMicros = Math.max(maxMeasureEndMicros, noteEndMicros);
          } else {
            maxMeasureEndMicros = Math.max(maxMeasureEndMicros, noteEndMicros);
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
          );

          const tieNodes = findChildren(inner, 'tie');
          const hasTieStart = tieNodes.some((t) => attrOf(t, 'type') === 'start');
          const hasTieStop = tieNodes.some((t) => attrOf(t, 'type') === 'stop');

          const scoreNoteId = attrOf(item, 'id') ?? `${partId}-m${measureNumber}-s${stepIdx}-n${scoreNotes.length}`;
          if (step.occurrenceIndex === 0) {
            scoreNotes.push({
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
              ...(hasTieStop && prevScoreNoteId ? { tiedFromId: prevScoreNoteId } : {}),
            });
            prevScoreNoteId = scoreNoteId;
          }

          const tieKey = `${voice}:${midiPitch}`;
          if (hasTieStop && openTies.has(tieKey)) {
            const existingPerf = openTies.get(tieKey)!;
            existingPerf.endMicros = asPerformanceMicros(Math.max(existingPerf.endMicros, noteEndMicros));
            existingPerf.scoreNoteIds.push(scoreNoteId);
            if (!hasTieStart) {
              openTies.delete(tieKey);
            }
          } else {
            const perfEvent: PerformanceNoteEvent = {
              id: `perf-${performanceNotes.length}`,
              midiPitch,
              velocity: currentDynamics,
              startMicros: asPerformanceMicros(noteStartMicros),
              endMicros: asPerformanceMicros(Math.max(noteStartMicros + 10_000, noteEndMicros)),
              trackId: track.id,
              staff,
              voice,
              scoreNoteIds: [scoreNoteId],
              repeatOccurrence: step.occurrenceIndex,
            };
            performanceNotes.push(perfEvent);
            if (hasTieStart) {
              openTies.set(tieKey, perfEvent);
            }
          }
        }
      }

      if (partIdx === 0) {
        repeatOccurrences.push({
          occurrenceIndex: step.occurrenceIndex,
          measureStart: step.sourceMeasureIndex,
          measureEnd: step.sourceMeasureIndex,
          startMicros: asPerformanceMicros(measureStartMicros),
          endMicros: asPerformanceMicros(maxMeasureEndMicros),
        });
      }

      measureStartMicros = Math.max(
        measureStartMicros + divsToMicros(maxCursorDivs, currentBpm, divisions),
        maxMeasureEndMicros,
      );
      maxDurationMicros = Math.max(maxDurationMicros, measureStartMicros);
    }

    if (activePedalStartMicros !== null && measureStartMicros > activePedalStartMicros && partIdx === 0) {
      pedalEvents.push({
        startMicros: asPerformanceMicros(activePedalStartMicros),
        endMicros: asPerformanceMicros(measureStartMicros),
        kind: 'sustain',
        value: 127,
      });
    }
  }

  const timeline = createTimelineIR({
    title,
    durationMicros: asPerformanceMicros(maxDurationMicros),
    tracks: Array.from(tracksMap.values()),
    scoreNotes,
    performanceNotes,
    tempoMap,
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

  async importFromBytes(
    bytes: Uint8Array,
    fileName: string,
    options: MusicXmlParseOptions = {},
  ): Promise<ScoreImportResult> {
    const lower = fileName.toLowerCase();
    const isMxl = lower.endsWith('.mxl');
    const rawXml = isMxl ? extractMusicXmlFromMxl(bytes) : new TextDecoder('utf-8').decode(bytes);
    const hasEncodedSystemBreaks = detectEncodedSystemBreaks(rawXml);

    const { timeline } = parseMusicXmlToTimeline(rawXml, fileName.replace(/\.(musicxml|xml|mxl)$/i, ''));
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
      format: isMxl ? 'mxl' : 'musicxml',
      rawXml,
      rawBytes: bytes,
      fileName,
      hasEncodedSystemBreaks,
    };

    return {
      scoreAsset,
      timelineIR: timeline,
      warnings,
    };
  }
}
