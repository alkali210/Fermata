import type { TimelineIR } from '@core/model/timeline';
import type { VerovioRenderResult } from './verovioEngine';

export interface NormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScoreSystemLayout {
  index: number;
  pageIndex: number;
  id: string;
  box: NormalizedBox;
  startMs: number;
  endMs: number;
}

export interface ScoreNoteBox {
  id: string;
  pageIndex: number;
  systemIndex: number;
  box: NormalizedBox;
}

export interface ScoreLayoutIndex {
  pageCount: number;
  systems: ScoreSystemLayout[];
  notesById: Map<string, ScoreNoteBox>;
  notatedIdMap: Map<string, string>;
}

export interface ScoreFollowState {
  pageIndex: number;
  currentSystemIndex: number;
  cursorNormalizedX: number;
  scrollOffsetNormY: number;
  visibleWindowNormHeight: number;
  activeNotatedNoteIds: string[];
  activeNoteBoxes: NormalizedBox[];
}

function parseAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2]) : undefined;
}

function parseNumberAttr(tag: string, name: string): number | undefined {
  const raw = parseAttr(tag, name);
  if (!raw) return undefined;
  const val = Number.parseFloat(raw);
  return Number.isFinite(val) ? val : undefined;
}

function extractPageTransformAndViewBox(svg: string): {
  innerW: number;
  innerH: number;
  tx: number;
  ty: number;
} {
  // Prefer inner definition-scale viewBox if present
  const defMatch = /<svg\b[^>]*class\s*=\s*["'][^"']*definition-scale[^"']*["'][^>]*>/i.exec(svg);
  const outerMatch = /<svg\b[^>]*>/i.exec(svg);
  const vbStr =
    (defMatch ? parseAttr(defMatch[0], 'viewBox') : undefined) ??
    (outerMatch ? parseAttr(outerMatch[0], 'viewBox') : undefined) ??
    '0 0 1000 1000';

  const parts = vbStr
    .trim()
    .split(/[\s,]+/)
    .map((v) => Number.parseFloat(v));
  const innerW = parts[2] && parts[2] > 0 ? parts[2] : 1000;
  const innerH = parts[3] && parts[3] > 0 ? parts[3] : 1000;

  let tx = 0;
  let ty = 0;
  const marginMatch = /<g\b[^>]*class\s*=\s*["'][^"']*page-margin[^"']*["'][^>]*>/i.exec(svg);
  if (marginMatch) {
    const tf = parseAttr(marginMatch[0], 'transform') ?? '';
    const tr = /translate\(\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s*\)/i.exec(tf);
    if (tr) {
      tx = Number.parseFloat(tr[1]!) || 0;
      ty = Number.parseFloat(tr[2]!) || 0;
    }
  }

  return { innerW, innerH, tx, ty };
}

/**
 * Extracts system and note bounding boxes from Verovio SVG pages and links them
 * to timemap timing spans. Works identically in Node and browser environments.
 */
export function buildScoreLayoutIndex(vrvResult: VerovioRenderResult): ScoreLayoutIndex {
  const systems: ScoreSystemLayout[] = [];
  const notesById = new Map<string, ScoreNoteBox>();
  const notatedIdMap = new Map<string, string>();

  for (const hit of vrvResult.noteOnsets) {
    if (hit.id && hit.notatedId) {
      notatedIdMap.set(hit.id, hit.notatedId);
    }
  }

  for (let pageIndex = 0; pageIndex < vrvResult.svgs.length; pageIndex++) {
    const svg = vrvResult.svgs[pageIndex]!;
    const { innerW, innerH, tx, ty } = extractPageTransformAndViewBox(svg);

    const normalizeBox = (x: number, y: number, w: number, h: number): NormalizedBox => ({
      x: Math.max(0, Math.min(1, (x + tx) / innerW)),
      y: Math.max(0, Math.min(1, (y + ty) / innerH)),
      width: Math.max(0, Math.min(1, w / innerW)),
      height: Math.max(0, Math.min(1, h / innerH)),
    });

    const tokenRe = /<\/?g\b[^>]*>|<rect\b[^>]*\/?>/gi;
    let gDepth = 0;
    let activeSystem: {
      index: number;
      id: string;
      depth: number;
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    } | null = null;
    let activeNote: { id: string; depth: number; captured: boolean } | null = null;

    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(svg)) !== null) {
      const token = match[0];
      if (token.startsWith('</g') || token.startsWith('</G')) {
        if (activeNote && gDepth === activeNote.depth) {
          activeNote = null;
        }
        if (activeSystem && gDepth === activeSystem.depth) {
          const w = Math.max(0, activeSystem.maxX - activeSystem.minX);
          const h = Math.max(0, activeSystem.maxY - activeSystem.minY);
          if (w > 0 && h > 0) {
            systems[activeSystem.index] = {
              index: activeSystem.index,
              pageIndex,
              id: activeSystem.id,
              box: normalizeBox(activeSystem.minX, activeSystem.minY, w, h),
              startMs: Number.POSITIVE_INFINITY,
              endMs: 0,
            };
          }
          activeSystem = null;
        }
        gDepth = Math.max(0, gDepth - 1);
        continue;
      }

      if (token.startsWith('<g') || token.startsWith('<G')) {
        const selfClosing = token.endsWith('/>');
        const nextDepth = gDepth + 1;
        const cls = parseAttr(token, 'class') ?? '';
        const id = parseAttr(token, 'id');

        if (!selfClosing) {
          gDepth = nextDepth;
          if (/\bsystem\b/.test(cls) && !/\bbounding-box\b/.test(cls) && id) {
            const sysIdx = systems.length;
            systems.push({
              index: sysIdx,
              pageIndex,
              id,
              box: { x: 0.05, y: 0.05, width: 0.9, height: 0.4 },
              startMs: Number.POSITIVE_INFINITY,
              endMs: 0,
            });
            activeSystem = {
              index: sysIdx,
              id,
              depth: gDepth,
              minX: Number.POSITIVE_INFINITY,
              minY: Number.POSITIVE_INFINITY,
              maxX: Number.NEGATIVE_INFINITY,
              maxY: Number.NEGATIVE_INFINITY,
            };
          } else if (/\bnote\b/.test(cls) && !/\bbounding-box\b/.test(cls) && id) {
            activeNote = { id, depth: gDepth, captured: false };
          }
        }
        continue;
      }

      // <rect ...>
      const x = parseNumberAttr(token, 'x');
      const y = parseNumberAttr(token, 'y');
      const w = parseNumberAttr(token, 'width');
      const h = parseNumberAttr(token, 'height');
      if (x === undefined || y === undefined || w === undefined || h === undefined) {
        continue;
      }
      if (w <= 0 && h <= 0) continue;

      if (activeSystem) {
        activeSystem.minX = Math.min(activeSystem.minX, x);
        activeSystem.minY = Math.min(activeSystem.minY, y);
        activeSystem.maxX = Math.max(activeSystem.maxX, x + w);
        activeSystem.maxY = Math.max(activeSystem.maxY, y + h);
      }

      if (activeNote && !activeNote.captured) {
        activeNote.captured = true;
        notesById.set(activeNote.id, {
          id: activeNote.id,
          pageIndex,
          systemIndex: activeSystem ? activeSystem.index : 0,
          box: normalizeBox(x, y, w, h),
        });
      }
    }
  }

  // Assign [startMs, endMs] time spans to each system using timemap
  const sysBounds = systems.map(() => ({ minMs: Number.POSITIVE_INFINITY, maxMs: 0 }));
  for (const entry of vrvResult.timemap) {
    const tMs = entry.tstamp;
    for (const id of entry.on ?? []) {
      const notated = notatedIdMap.get(id) ?? id;
      const note = notesById.get(notated);
      if (note) {
        const b = sysBounds[note.systemIndex];
        if (b) {
          b.minMs = Math.min(b.minMs, tMs);
          b.maxMs = Math.max(b.maxMs, tMs);
        }
      }
    }
    for (const id of entry.off ?? []) {
      const notated = notatedIdMap.get(id) ?? id;
      const note = notesById.get(notated);
      if (note) {
        const b = sysBounds[note.systemIndex];
        if (b) {
          b.maxMs = Math.max(b.maxMs, tMs);
        }
      }
    }
  }

  for (let i = 0; i < systems.length; i++) {
    const b = sysBounds[i]!;
    if (Number.isFinite(b.minMs)) {
      systems[i]!.startMs = b.minMs;
      systems[i]!.endMs = Math.max(b.minMs + 1, b.maxMs);
    } else {
      const prevEnd = i > 0 ? systems[i - 1]!.endMs : 0;
      systems[i]!.startMs = prevEnd;
      systems[i]!.endMs = prevEnd + 1000;
    }
  }

  return {
    pageCount: vrvResult.pageCount,
    systems,
    notesById,
    notatedIdMap,
  };
}

/**
 * Pure deterministic evaluator shared across live preview, timeline scrubbing,
 * and offline export (SCO-05). Handles repeats via Verovio expanded timemap entries.
 */
export function evaluateScoreStateAt(
  index: ScoreLayoutIndex,
  timeline: TimelineIR,
  performanceMicros: number,
  smoothScroll: boolean,
): ScoreFollowState {
  const perfMs = Math.max(0, performanceMicros / 1000);
  const timemap = timeline.timemap ?? [];

  const activeExpanded = new Set<string>();
  let latestOnsetIds: string[] = [];
  let latestEntryMs = 0;
  let nextEntryMs: number | undefined;
  let nextNoteId: string | undefined;

  for (const entry of timemap) {
    if (entry.tstampMs <= perfMs) {
      for (const offId of entry.offIds) {
        activeExpanded.delete(offId);
      }
      if (entry.onIds.length > 0) {
        latestOnsetIds = entry.onIds;
        latestEntryMs = entry.tstampMs;
      }
      for (const onId of entry.onIds) {
        activeExpanded.add(onId);
      }
    } else if (entry.onIds.length > 0 && nextEntryMs === undefined) {
      nextEntryMs = entry.tstampMs;
      nextNoteId = entry.onIds[0];
      break;
    }
  }

  const activeNotatedSet = new Set<string>();
  for (const expId of activeExpanded) {
    activeNotatedSet.add(index.notatedIdMap.get(expId) ?? expId);
  }
  const activeNotatedNoteIds = Array.from(activeNotatedSet);

  const activeNoteBoxes: NormalizedBox[] = [];
  for (const nid of activeNotatedNoteIds) {
    const nb = index.notesById.get(nid);
    if (nb) activeNoteBoxes.push(nb.box);
  }

  // Determine current system & cursor X from the LATEST note onset (not oldest held bass note)
  let currentSystemIndex = 0;
  let pageIndex = 0;
  let cursorNormalizedX = 0.08;

  let anchorNote: ScoreNoteBox | undefined;
  for (const expId of latestOnsetIds) {
    const notated = index.notatedIdMap.get(expId) ?? expId;
    const candidate = index.notesById.get(notated);
    if (
      candidate &&
      (!anchorNote ||
        candidate.systemIndex > anchorNote.systemIndex ||
        (candidate.systemIndex === anchorNote.systemIndex && candidate.box.x > anchorNote.box.x))
    ) {
      anchorNote = candidate;
    }
  }
  if (!anchorNote && activeNotatedNoteIds[0]) {
    anchorNote = index.notesById.get(activeNotatedNoteIds[0]);
  }

  if (anchorNote) {
    currentSystemIndex = anchorNote.systemIndex;
    pageIndex = anchorNote.pageIndex;
    cursorNormalizedX = anchorNote.box.x + anchorNote.box.width * 0.5;

    // Smoothly interpolate cursor toward next note in the same system
    if (nextNoteId && nextEntryMs !== undefined && nextEntryMs > latestEntryMs) {
      const nextNotated = index.notatedIdMap.get(nextNoteId) ?? nextNoteId;
      const nextBox = index.notesById.get(nextNotated);
      if (nextBox && nextBox.systemIndex === currentSystemIndex) {
        const nextX = nextBox.box.x + nextBox.box.width * 0.5;
        if (nextX >= cursorNormalizedX) {
          const frac = Math.min(1, Math.max(0, (perfMs - latestEntryMs) / (nextEntryMs - latestEntryMs)));
          cursorNormalizedX = cursorNormalizedX + (nextX - cursorNormalizedX) * frac;
        }
      }
    }
  } else if (index.systems.length > 0) {
    const sys = index.systems[0]!;
    cursorNormalizedX = sys.box.x;
  }

  // Compute vertical scroll window showing ~1.1 systems cleanly
  let scrollOffsetNormY = 0;
  let visibleWindowNormHeight = 1;
  const currentSys = index.systems[currentSystemIndex];
  const pageSystems = index.systems.filter((s) => s.pageIndex === pageIndex);

  if (currentSys && pageSystems.length > 1) {
    const targetH = Math.min(1, Math.max(0.28, currentSys.box.height * 1.25));
    visibleWindowNormHeight = targetH;
    const maxOffset = Math.max(0, 1 - targetH);

    if (smoothScroll) {
      // Gently bias toward system top, interpolating across system duration
      const sysCenter = currentSys.box.y + currentSys.box.height * 0.5 - targetH * 0.5;
      const clampedSysOffset = Math.max(0, Math.min(maxOffset, sysCenter));
      const nextSys = pageSystems.find((s) => s.index === currentSystemIndex + 1);
      if (nextSys && currentSys.endMs > currentSys.startMs) {
        const progress = Math.min(
          1,
          Math.max(0, (perfMs - currentSys.startMs) / (currentSys.endMs - currentSys.startMs)),
        );
        const eased = progress > 0.7 ? (progress - 0.7) / 0.3 : 0;
        const nextOffset = Math.max(
          0,
          Math.min(maxOffset, nextSys.box.y + nextSys.box.height * 0.5 - targetH * 0.5),
        );
        scrollOffsetNormY = clampedSysOffset + (nextOffset - clampedSysOffset) * eased;
      } else {
        scrollOffsetNormY = clampedSysOffset;
      }
    } else {
      const topPadding = Math.max(0, (targetH - currentSys.box.height) * 0.5);
      scrollOffsetNormY = Math.max(0, Math.min(maxOffset, currentSys.box.y - topPadding));
    }
  }

  return {
    pageIndex,
    currentSystemIndex,
    cursorNormalizedX,
    scrollOffsetNormY,
    visibleWindowNormHeight,
    activeNotatedNoteIds,
    activeNoteBoxes,
  };
}

export function applyActiveHighlightsToSvg(themedSvg: string, activeIds: readonly string[]): string {
  if (activeIds.length === 0) return themedSvg;
  const set = new Set(activeIds);
  return themedSvg.replace(/<g\b([^>]*\bid\s*=\s*["']([^"']+)["'][^>]*)>/gi, (full, attrs, id) => {
    if (!set.has(id)) return full;
    if (/class\s*=\s*["'][^"']*fermata-active-note/i.test(attrs)) return full;
    if (/class\s*=\s*["']([^"']*)["']/i.test(attrs)) {
      return `<g${attrs.replace(/class\s*=\s*(["'])([^"']*)\1/i, 'class=$1$2 fermata-active-note$1')}>`;
    }
    return `<g${attrs} class="fermata-active-note">`;
  });
}
