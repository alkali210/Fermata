import { MAX_SCORE_SYSTEMS_PER_PAGE, MIN_SCORE_SYSTEMS_PER_PAGE } from '@core/model/project';
import type { TimelineIR } from '@core/model/timeline';
import type { VerovioRenderResult } from './verovioEngine';

export interface NormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScoreSvgCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
  innerW: number;
  innerH: number;
}

export interface ScoreSystemSvgSlice {
  startOffset: number;
  endOffset: number;
  pageFirstSysStart: number;
  pageLastSysEnd: number;
}

export interface ScoreSystemLayout {
  index: number;
  pageIndex: number;
  id: string;
  box: NormalizedBox;
  svgCrop: ScoreSvgCropRect;
  cursorVMin: number;
  cursorVMax: number;
  staffEndNormX: number;
  svgSlice?: ScoreSystemSvgSlice;
  prebuiltSvg?: string;
  startMs: number;
  endMs: number;
}

export interface ScoreNoteBox {
  id: string;
  pageIndex: number;
  systemIndex: number;
  box: NormalizedBox;
  systemLocalBox: NormalizedBox;
}

export interface CursorRunPoint {
  tMs: number;
  x: number;
}

export interface CursorRun {
  systemIndex: number;
  pageIndex: number;
  startMs: number;
  endMs: number;
  points: CursorRunPoint[];
}

export interface ScoreLayoutIndex {
  pageCount: number;
  systems: ScoreSystemLayout[];
  notesById: Map<string, ScoreNoteBox>;
  notatedIdMap: Map<string, string>;
  cursorRuns: CursorRun[];
  usePrebuiltCursorRuns?: boolean;
}

export interface ScoreDisplayPageSlot {
  systemIndex: number;
  slotIndex: number;
  /** Normalized [0..1] placement of this system's svgCrop inside the display page bitmap. */
  pageRect: NormalizedBox;
  /** SVG-space X offset inside the display page viewBox. */
  svgX: number;
  /** SVG-space Y offset inside the display page viewBox. */
  svgY: number;
}

export interface ScoreDisplayPageLayout {
  displayPageIndex: number;
  startSystemIndex: number;
  endSystemIndex: number;
  svgCrop: ScoreSvgCropRect;
  slots: ScoreDisplayPageSlot[];
}

export interface ScoreFollowState {
  pageIndex: number;
  displayPageIndex: number;
  currentSystemIndex: number;
  cursorNormalizedX: number;
  cursorVMin: number;
  cursorVMax: number;
  scrollOffsetNormY: number;
  visibleWindowNormHeight: number;
  systemFadeAlpha: number;
  activeNotatedNoteIds: string[];
  activeNoteBoxes: NormalizedBox[];
}

const SYSTEM_FADE_MS = 180;
const SAME_SYSTEM_REPEAT_DROP_THRESHOLD = 0.12;
const DISPLAY_PAGE_GAP_RATIO = 0.06;
const customTimemapRunCache = new WeakMap<
  ScoreLayoutIndex,
  WeakMap<NonNullable<TimelineIR['timemap']>, CursorRun[]>
>();
const displayPagesCache = new WeakMap<ScoreLayoutIndex, Map<number, ScoreDisplayPageLayout[]>>();

export function clampSystemsPerPage(systemsPerPage?: number): number {
  if (typeof systemsPerPage !== 'number' || !Number.isFinite(systemsPerPage)) {
    return MIN_SCORE_SYSTEMS_PER_PAGE;
  }
  return Math.max(
    MIN_SCORE_SYSTEMS_PER_PAGE,
    Math.min(MAX_SCORE_SYSTEMS_PER_PAGE, Math.round(systemsPerPage)),
  );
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

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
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
 * Computes crisp target rasterization dimensions preserving a system or multi-system page's
 * exact SVG crop aspect ratio within WebGPU texture limits.
 */
export function computeSystemBitmapSize(
  crop: ScoreSvgCropRect,
  maxWidth = 2560,
  maxHeight?: number,
): { width: number; height: number } {
  const aspect = crop.height / Math.max(1, crop.width);
  const capW = Math.max(64, Math.min(4096, Math.round(maxWidth)));
  const capH = Math.max(128, Math.min(4096, Math.round(maxHeight ?? Math.max(2048, capW * 1.5))));
  let width = capW;
  let height = Math.round(width * aspect);
  if (height > capH) {
    height = capH;
    width = Math.max(64, Math.round(height / Math.max(1e-4, aspect)));
  }
  height = Math.max(64, height);
  return { width, height };
}

/**
 * Produces a lightweight single-system SVG by slicing out only the target
 * `<g class="system">` subtree from the page SVG and tightening the viewBox to `svgCrop`.
 */
export function buildSingleSystemSvg(pageSvg: string, system: ScoreSystemLayout): string {
  if (system.prebuiltSvg) {
    return system.prebuiltSvg;
  }
  const { svgCrop, svgSlice } = system;
  const cropViewBox = `${svgCrop.x.toFixed(2)} ${svgCrop.y.toFixed(2)} ${svgCrop.width.toFixed(2)} ${svgCrop.height.toFixed(2)}`;
  const outerViewBox = `0 0 ${svgCrop.width.toFixed(2)} ${svgCrop.height.toFixed(2)}`;

  let out = pageSvg;
  const hasValidSlice =
    svgSlice &&
    svgSlice.pageFirstSysStart >= 0 &&
    svgSlice.startOffset >= svgSlice.pageFirstSysStart &&
    svgSlice.endOffset > svgSlice.startOffset &&
    svgSlice.pageLastSysEnd >= svgSlice.endOffset &&
    svgSlice.pageLastSysEnd <= pageSvg.length;

  if (hasValidSlice) {
    out =
      pageSvg.slice(0, svgSlice.pageFirstSysStart) +
      pageSvg.slice(svgSlice.startOffset, svgSlice.endOffset) +
      pageSvg.slice(svgSlice.pageLastSysEnd);
  }

  const hasDefScale = /<svg\b[^>]*class\s*=\s*["'][^"']*definition-scale/i.test(out);

  // Rewrite outer <svg> dimensions & viewBox
  out = out.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    const cleaned = attrs
      .replace(/\s+viewBox\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\s+preserveAspectRatio\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
    const vb = hasDefScale ? outerViewBox : cropViewBox;
    return `<svg${cleaned} viewBox="${vb}" width="${svgCrop.width.toFixed(2)}" height="${svgCrop.height.toFixed(2)}" preserveAspectRatio="xMidYMid meet">`;
  });

  // Rewrite inner <svg class="definition-scale"> so only this single system fills 0..cropWidth × 0..cropHeight
  if (hasDefScale) {
    out = out.replace(
      /<svg\b([^>]*class\s*=\s*["'][^"']*definition-scale[^"']*["'][^>]*)>/i,
      (_full, attrs: string) => {
        const cleaned = attrs
          .replace(/\s+viewBox\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+x\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+y\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\s+preserveAspectRatio\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
        return `<svg${cleaned} x="0" y="0" width="${svgCrop.width.toFixed(2)}" height="${svgCrop.height.toFixed(2)}" viewBox="${cropViewBox}" preserveAspectRatio="none">`;
      },
    );
  }

  // Keep CSS isolation fallback when a caller invokes buildSingleSystemSvg without slice bounds
  if (!hasValidSlice) {
    const escapedId = system.id.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
    const isolateStyle = `<style id="fermata-single-system"><![CDATA[
g.system { display: none !important; }
g.system#${escapedId} { display: inline !important; }
]]></style>`;

    if (out.includes('</style>')) {
      out = out.replace('</style>', `</style>\n${isolateStyle}`);
    } else {
      out = out.replace(/<\/svg>\s*$/i, `${isolateStyle}\n</svg>`);
    }
  }

  return out;
}

/**
 * Groups systems into uniform-scale display pages of `systemsPerPage` stacked lines.
 * The last page keeps the same nominal vertical span as full pages so staff size never jumps.
 */
export function getScoreDisplayPages(
  index: ScoreLayoutIndex,
  systemsPerPage = 1,
): ScoreDisplayPageLayout[] {
  const perPage = clampSystemsPerPage(systemsPerPage);
  let byCount = displayPagesCache.get(index);
  const cached = byCount?.get(perPage);
  if (cached) return cached;

  const systems = index.systems;
  const pages: ScoreDisplayPageLayout[] = [];

  if (systems.length > 0) {
    if (perPage === 1) {
      for (let i = 0; i < systems.length; i++) {
        const sys = systems[i]!;
        pages.push({
          displayPageIndex: i,
          startSystemIndex: i,
          endSystemIndex: i + 1,
          svgCrop: sys.svgCrop,
          slots: [
            {
              systemIndex: i,
              slotIndex: 0,
              pageRect: { x: 0, y: 0, width: 1, height: 1 },
              svgX: 0,
              svgY: 0,
            },
          ],
        });
      }
    } else {
      let refW = 1;
      const heights: number[] = [];
      for (const sys of systems) {
        refW = Math.max(refW, sys.svgCrop.width);
        heights.push(sys.svgCrop.height);
      }
      heights.sort((a, b) => a - b);
      const refH = heights[Math.floor(heights.length / 2)] ?? 1000;
      const slotGap = Math.round(refH * DISPLAY_PAGE_GAP_RATIO);
      const nominalPageH = perPage * refH + (perPage - 1) * slotGap;

      const pageCount = Math.ceil(systems.length / perPage);
      for (let p = 0; p < pageCount; p++) {
        const startIdx = p * perPage;
        const endIdx = Math.min(systems.length, startIdx + perPage);
        let rawH = 0;
        for (let s = startIdx; s < endIdx; s++) {
          if (s > startIdx) rawH += slotGap;
          rawH += systems[s]!.svgCrop.height;
        }
        const pageH = Math.max(nominalPageH, rawH);
        const slots: ScoreDisplayPageSlot[] = [];
        let cursorY = 0;
        for (let s = startIdx; s < endIdx; s++) {
          const sys = systems[s]!;
          slots.push({
            systemIndex: s,
            slotIndex: s - startIdx,
            pageRect: {
              x: 0,
              y: cursorY / Math.max(1, pageH),
              width: sys.svgCrop.width / Math.max(1, refW),
              height: sys.svgCrop.height / Math.max(1, pageH),
            },
            svgX: 0,
            svgY: cursorY,
          });
          cursorY += sys.svgCrop.height + slotGap;
        }

        pages.push({
          displayPageIndex: p,
          startSystemIndex: startIdx,
          endSystemIndex: endIdx,
          svgCrop: {
            x: 0,
            y: 0,
            width: refW,
            height: pageH,
            innerW: refW,
            innerH: pageH,
          },
          slots,
        });
      }
    }
  }

  if (!byCount) {
    byCount = new Map();
    displayPagesCache.set(index, byCount);
  }
  byCount.set(perPage, pages);
  return pages;
}

function scopeSvgIds(svg: string, prefix: string): string {
  if (!/\bid\s*=/i.test(svg)) return svg;
  return svg
    .replace(/\bid\s*=\s*(["'])([^"']+)\1/gi, (_m, q: string, id: string) => `id=${q}${prefix}${id}${q}`)
    .replace(
      /\b((?:xlink:)?href)\s*=\s*(["'])#([^"']+)\2/gi,
      (_m, attr: string, q: string, id: string) => `${attr}=${q}#${prefix}${id}${q}`,
    )
    .replace(/url\(\s*#([^)\s"']+)\s*\)/gi, (_m, id: string) => `url(#${prefix}${id})`);
}

/**
 * Builds a single-system SVG when `systemsPerPage === 1`, or composes multiple sliced
 * systems vertically into one self-contained display-page SVG when `systemsPerPage > 1`.
 */
export function buildScoreDisplayPageSvg(
  pageSvgs: readonly string[],
  index: ScoreLayoutIndex,
  displayPageIndex: number,
  systemsPerPage = 1,
): string {
  const perPage = clampSystemsPerPage(systemsPerPage);
  const pages = getScoreDisplayPages(index, perPage);
  const pageLayout = pages[displayPageIndex];
  if (!pageLayout || pageLayout.slots.length === 0) {
    return pageSvgs[0] ?? '';
  }

  if (perPage === 1) {
    const sys = index.systems[pageLayout.startSystemIndex]!;
    const pageSvg = pageSvgs[sys.pageIndex] ?? pageSvgs[0] ?? '';
    return buildSingleSystemSvg(pageSvg, sys);
  }

  const children: string[] = [];
  for (const slot of pageLayout.slots) {
    const sys = index.systems[slot.systemIndex];
    if (!sys) continue;
    const rawPageSvg = pageSvgs[sys.pageIndex] ?? pageSvgs[0];
    if (!rawPageSvg) continue;

    let child = buildSingleSystemSvg(rawPageSvg, sys)
      .replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, '')
      .replace(/^\s*<!DOCTYPE[\s\S]*?>\s*/i, '');
    child = scopeSvgIds(child, `s${slot.slotIndex}_`);
    child = child.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
      const cleaned = attrs
        .replace(/\s+x\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
        .replace(/\s+y\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
        .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
        .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
      return `<svg${cleaned} x="${slot.svgX.toFixed(2)}" y="${slot.svgY.toFixed(2)}" width="${sys.svgCrop.width.toFixed(2)}" height="${sys.svgCrop.height.toFixed(2)}">`;
    });
    children.push(child);
  }

  const pageW = pageLayout.svgCrop.width.toFixed(2);
  const pageH = pageLayout.svgCrop.height.toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${pageW} ${pageH}" width="${pageW}" height="${pageH}" preserveAspectRatio="xMidYMid meet" style="background: transparent !important;">\n${children.join('\n')}\n</svg>`;
}

interface TimemapLikeEntry {
  tstampMs: number;
  onIds: readonly string[];
}

/**
 * Builds monotonically non-decreasing cursor runs per system traversal so multi-voice
 * chords, 2nd-interval notehead offsets, and grace notes never bounce the cursor backward.
 */
function buildCursorRuns(
  systems: readonly ScoreSystemLayout[],
  notesById: ReadonlyMap<string, ScoreNoteBox>,
  notatedIdMap: ReadonlyMap<string, string>,
  entries: readonly TimemapLikeEntry[],
  totalDurationMs = 0,
): CursorRun[] {
  const runs: CursorRun[] = [];
  let maxEntryMs = 0;
  let activeRun: {
    systemIndex: number;
    pageIndex: number;
    startMs: number;
    endMs: number;
    lastRawX: number;
    lastMonoX: number;
    points: CursorRunPoint[];
  } | null = null;

  for (const entry of entries) {
    if (entry.tstampMs > maxEntryMs) {
      maxEntryMs = entry.tstampMs;
    }
    if (entry.onIds.length === 0) continue;

    // Group resolved noteheads by systemIndex so beat column uses leftmost notehead center
    const minXBySystem = new Map<number, number>();
    for (const expId of entry.onIds) {
      const notated = notatedIdMap.get(expId) ?? expId;
      const note = notesById.get(notated);
      if (!note) continue;
      const cx = note.systemLocalBox.x + note.systemLocalBox.width * 0.5;
      const prev = minXBySystem.get(note.systemIndex);
      if (prev === undefined || cx < prev) {
        minXBySystem.set(note.systemIndex, cx);
      }
    }

    if (minXBySystem.size === 0) continue;

    let chosenSysIdx: number | undefined;
    if (activeRun && minXBySystem.has(activeRun.systemIndex)) {
      chosenSysIdx = activeRun.systemIndex;
    } else {
      for (const sysIdx of minXBySystem.keys()) {
        if (chosenSysIdx === undefined || sysIdx > chosenSysIdx) {
          chosenSysIdx = sysIdx;
        }
      }
    }
    if (chosenSysIdx === undefined) continue;

    const rawBeatX = clamp01(minXBySystem.get(chosenSysIdx)!);
    const sys: ScoreSystemLayout | undefined = systems[chosenSysIdx];
    const pageIndex: number = sys?.pageIndex ?? 0;

    const isSameSystemRepeatJump =
      activeRun !== null &&
      chosenSysIdx === activeRun.systemIndex &&
      rawBeatX < activeRun.lastRawX - SAME_SYSTEM_REPEAT_DROP_THRESHOLD;

    if (!activeRun || chosenSysIdx !== activeRun.systemIndex || isSameSystemRepeatJump) {
      activeRun = {
        systemIndex: chosenSysIdx,
        pageIndex,
        startMs: entry.tstampMs,
        endMs: entry.tstampMs,
        lastRawX: rawBeatX,
        lastMonoX: rawBeatX,
        points: [{ tMs: entry.tstampMs, x: rawBeatX }],
      };
      runs.push(activeRun);
    } else {
      const monoX = Math.max(activeRun.lastMonoX, rawBeatX);
      activeRun.lastRawX = rawBeatX;
      activeRun.lastMonoX = monoX;
      activeRun.endMs = entry.tstampMs;
      const lastPt = activeRun.points[activeRun.points.length - 1]!;
      if (entry.tstampMs <= lastPt.tMs) {
        lastPt.x = Math.max(lastPt.x, monoX);
      } else {
        activeRun.points.push({ tMs: entry.tstampMs, x: monoX });
      }
    }
  }

  // Smoothly glide each system-ending run (and the final run at piece end) from its
  // last notehead onset to the right barline instead of freezing on the final chord/note.
  const pieceEndMs = Math.max(totalDurationMs, maxEntryMs);
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    const nextRun = runs[i + 1];
    const endsAtSystemOrPiece = !nextRun || nextRun.systemIndex !== run.systemIndex;
    if (!endsAtSystemOrPiece) continue;

    const sys = systems[run.systemIndex];
    const targetEndX = sys?.staffEndNormX;
    const runEndMs = nextRun ? nextRun.startMs : pieceEndMs;
    const lastPt = run.points[run.points.length - 1];
    if (
      lastPt &&
      targetEndX !== undefined &&
      targetEndX > lastPt.x &&
      runEndMs > lastPt.tMs
    ) {
      run.points.push({ tMs: runEndMs, x: targetEndX });
      run.endMs = Math.max(run.endMs, runEndMs);
    }
  }

  return runs;
}

/**
 * Extracts single-system crops and note bounding boxes from Verovio SVG pages and
 * precomputes monotonic beat-aligned cursor runs. Works identically in Node and browser.
 */
export function buildScoreLayoutIndex(vrvResult: VerovioRenderResult): ScoreLayoutIndex {
  interface RawSystemEntry {
    index: number;
    pageIndex: number;
    id: string;
    innerW: number;
    innerH: number;
    tx: number;
    ty: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    staffMinY: number;
    staffMaxY: number;
    staffMaxX: number;
    startOffset: number;
    endOffset: number;
  }

  interface RawNoteEntry {
    id: string;
    pageIndex: number;
    systemIndex: number;
    innerX: number;
    innerY: number;
    width: number;
    height: number;
    pageNormBox: NormalizedBox;
  }

  const rawSystems: RawSystemEntry[] = [];
  const rawNotes: RawNoteEntry[] = [];
  const notatedIdMap = new Map<string, string>();

  for (const hit of vrvResult.noteOnsets) {
    if (hit.id && hit.notatedId) {
      notatedIdMap.set(hit.id, hit.notatedId);
    }
  }

  for (let pageIndex = 0; pageIndex < vrvResult.svgs.length; pageIndex++) {
    const svg = vrvResult.svgs[pageIndex]!;
    const { innerW, innerH, tx, ty } = extractPageTransformAndViewBox(svg);

    const normalizePageBox = (x: number, y: number, w: number, h: number): NormalizedBox => ({
      x: clamp01((x + tx) / innerW),
      y: clamp01((y + ty) / innerH),
      width: clamp01(w / innerW),
      height: clamp01(h / innerH),
    });

    const tokenRe = /<\/?g\b[^>]*>|<rect\b[^>]*\/?>|<path\b[^>]*\/?>/gi;
    let gDepth = 0;
    let activeSystem:
      | (RawSystemEntry & {
          depth: number;
          rects: Array<{ x: number; y: number; w: number; h: number }>;
        })
      | null = null;
    let activeStaffDepth: number | null = null;
    let activeLayerDepth: number | null = null;
    let activeNote: { id: string; depth: number; captured: boolean } | null = null;

    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(svg)) !== null) {
      const token = match[0];
      if (token.startsWith('</g') || token.startsWith('</G')) {
        if (activeNote && gDepth === activeNote.depth) {
          activeNote = null;
        }
        if (activeLayerDepth !== null && gDepth === activeLayerDepth) {
          activeLayerDepth = null;
        }
        if (activeStaffDepth !== null && gDepth === activeStaffDepth) {
          activeStaffDepth = null;
        }
        if (activeSystem && gDepth === activeSystem.depth) {
          activeSystem.endOffset = match.index + token.length;
          const hasStaffSpan =
            Number.isFinite(activeSystem.staffMinY) &&
            Number.isFinite(activeSystem.staffMaxY) &&
            activeSystem.staffMaxY > activeSystem.staffMinY;
          const staffSpan = hasStaffSpan
            ? activeSystem.staffMaxY - activeSystem.staffMinY
            : 0;
          const maxAllowedYOffset = Math.max(700, staffSpan * 0.35);

          let minX = Number.POSITIVE_INFINITY;
          let minY = hasStaffSpan ? activeSystem.staffMinY : Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = hasStaffSpan ? activeSystem.staffMaxY : Number.NEGATIVE_INFINITY;

          for (const r of activeSystem.rects) {
            minX = Math.min(minX, r.x);
            maxX = Math.max(maxX, r.x + r.w);
            if (
              hasStaffSpan &&
              (r.y + r.h < activeSystem.staffMinY - maxAllowedYOffset ||
                r.y > activeSystem.staffMaxY + maxAllowedYOffset)
            ) {
              // Filter out Verovio cross-system tie/slur continuation bounding-box outliers
              continue;
            }
            minY = Math.min(minY, r.y);
            maxY = Math.max(maxY, r.y + r.h);
          }

          const w = Math.max(0, maxX - minX);
          const h = Math.max(0, maxY - minY);
          if (w > 0 && h > 0) {
            rawSystems[activeSystem.index] = {
              index: activeSystem.index,
              pageIndex,
              id: activeSystem.id,
              innerW,
              innerH,
              tx,
              ty,
              minX,
              minY,
              maxX,
              maxY,
              staffMinY: activeSystem.staffMinY,
              staffMaxY: activeSystem.staffMaxY,
              staffMaxX: activeSystem.staffMaxX,
              startOffset: activeSystem.startOffset,
              endOffset: activeSystem.endOffset,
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
            const sysIdx = rawSystems.length;
            const entry = {
              index: sysIdx,
              pageIndex,
              id,
              innerW,
              innerH,
              tx,
              ty,
              depth: gDepth,
              minX: Number.POSITIVE_INFINITY,
              minY: Number.POSITIVE_INFINITY,
              maxX: Number.NEGATIVE_INFINITY,
              maxY: Number.NEGATIVE_INFINITY,
              staffMinY: Number.POSITIVE_INFINITY,
              staffMaxY: Number.NEGATIVE_INFINITY,
              staffMaxX: Number.NEGATIVE_INFINITY,
              rects: [],
              startOffset: match.index,
              endOffset: match.index,
            };
            rawSystems.push(entry);
            activeSystem = entry;
          } else if (/\bstaff\b/.test(cls) && !/\bbounding-box\b/.test(cls)) {
            activeStaffDepth = gDepth;
          } else if (/\blayer\b/.test(cls) && !/\bbounding-box\b/.test(cls)) {
            activeLayerDepth = gDepth;
          } else if (/\bnote\b/.test(cls) && !/\bbounding-box\b/.test(cls) && id) {
            activeNote = { id, depth: gDepth, captured: false };
          }
        }
        continue;
      }

      if (token.startsWith('<path') || token.startsWith('<PATH')) {
        if (activeSystem && activeStaffDepth !== null && activeLayerDepth === null) {
          const d = parseAttr(token, 'd');
          if (d) {
            const m = /^M\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s+L\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s*$/i.exec(
              d.trim(),
            );
            if (m) {
              const x1 = Number.parseFloat(m[1]!);
              const y1 = Number.parseFloat(m[2]!);
              const x2 = Number.parseFloat(m[3]!);
              const y2 = Number.parseFloat(m[4]!);
              if (
                Number.isFinite(y1) &&
                Number.isFinite(y2) &&
                Math.abs(y1 - y2) < 1 &&
                Math.abs(x2 - x1) > 150
              ) {
                activeSystem.staffMinY = Math.min(activeSystem.staffMinY, y1);
                activeSystem.staffMaxY = Math.max(activeSystem.staffMaxY, y1);
                activeSystem.staffMaxX = Math.max(activeSystem.staffMaxX, x1, x2);
              }
            }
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
        activeSystem.rects.push({ x, y, w, h });
      }

      if (activeNote && !activeNote.captured) {
        activeNote.captured = true;
        rawNotes.push({
          id: activeNote.id,
          pageIndex,
          systemIndex: activeSystem ? activeSystem.index : 0,
          innerX: x + tx,
          innerY: y + ty,
          width: w,
          height: h,
          pageNormBox: normalizePageBox(x, y, w, h),
        });
      }
    }
  }

  // Compute per-page system SVG byte span so buildSingleSystemSvg trims sibling systems completely
  const pageSpans = new Map<number, { first: number; last: number }>();
  for (const raw of rawSystems) {
    if (raw.endOffset > raw.startOffset) {
      const prev = pageSpans.get(raw.pageIndex);
      if (!prev) {
        pageSpans.set(raw.pageIndex, { first: raw.startOffset, last: raw.endOffset });
      } else {
        prev.first = Math.min(prev.first, raw.startOffset);
        prev.last = Math.max(prev.last, raw.endOffset);
      }
    }
  }

  // Compute uniform horizontal & vertical crop across all systems so staff size stays consistent
  const validHeights = rawSystems
    .map((s) => (Number.isFinite(s.minY) ? Math.max(100, s.maxY - s.minY) : 0))
    .filter((h) => h > 0)
    .sort((a, b) => a - b);
  const medianSysH =
    validHeights.length > 0 ? validHeights[Math.floor(validHeights.length / 2)]! : 2600;

  const perSysMetrics = rawSystems.map((raw) => {
    const hasBounds = Number.isFinite(raw.minX) && Number.isFinite(raw.minY) && raw.maxX > raw.minX;
    const minX = hasBounds ? raw.minX : 0;
    const maxX = hasBounds ? raw.maxX : raw.innerW * 0.9;
    const minY = hasBounds ? raw.minY : 0;
    const maxY = hasBounds ? raw.maxY : Math.min(raw.innerH, medianSysH);
    const rawW = Math.max(1, maxX - minX);
    const rawH = Math.max(1, maxY - minY);
    const padY = Math.max(150, Math.round(rawH * 0.06));
    const padXLeft = Math.round(raw.innerW * 0.015);
    const padXRight = Math.round(raw.innerW * 0.025);
    return {
      minX,
      maxX,
      minY,
      maxY,
      rawW,
      rawH,
      padY,
      padXLeft,
      padXRight,
      innerLeft: minX + raw.tx,
      innerRight: maxX + raw.tx,
      neededW: rawW + padXLeft + padXRight,
      needH: rawH + padY * 2,
    };
  });

  let globalInnerLeft = Number.POSITIVE_INFINITY;
  let globalInnerRight = Number.NEGATIVE_INFINITY;
  let maxNeededW = 0;
  for (const m of perSysMetrics) {
    globalInnerLeft = Math.min(globalInnerLeft, m.innerLeft);
    globalInnerRight = Math.max(globalInnerRight, m.innerRight);
    maxNeededW = Math.max(maxNeededW, m.neededW);
  }
  const sortedNeedH = perSysMetrics.map((m) => m.needH).sort((a, b) => a - b);
  const medianNeedH = sortedNeedH.length > 0 ? sortedNeedH[Math.floor(sortedNeedH.length / 2)]! : medianSysH + 360;
  const p90NeedH = sortedNeedH.length > 0 ? sortedNeedH[Math.min(sortedNeedH.length - 1, Math.floor(sortedNeedH.length * 0.9))]! : medianNeedH;
  const uniformCropH = Math.max(medianNeedH, Math.min(p90NeedH, medianNeedH * 1.32));

  const systems: ScoreSystemLayout[] = rawSystems.map((raw, idx) => {
    const m = perSysMetrics[idx]!;
    const { minX, maxX, minY, maxY, rawW, rawH, padY, padXLeft, padXRight, neededW, needH } = m;
    const box: NormalizedBox = {
      x: clamp01((minX + raw.tx) / raw.innerW),
      y: clamp01((minY + raw.ty) / raw.innerH),
      width: clamp01(rawW / raw.innerW),
      height: clamp01(rawH / raw.innerH),
    };

    const hasStaffSpan =
      Number.isFinite(raw.staffMinY) &&
      Number.isFinite(raw.staffMaxY) &&
      raw.staffMaxY > raw.staffMinY;

    const targetCropH = Math.min(raw.innerH, Math.max(uniformCropH, needH));
    const contentTop = minY + raw.ty - padY;
    const contentBot = maxY + raw.ty + padY;
    const anchorY = hasStaffSpan
      ? (raw.staffMinY + raw.staffMaxY) * 0.5 + raw.ty
      : (minY + maxY) * 0.5 + raw.ty;
    let cropY = anchorY - targetCropH * 0.5;
    if (contentTop < cropY) {
      cropY = contentTop;
    } else if (contentBot > cropY + targetCropH) {
      cropY = contentBot - targetCropH;
    }
    cropY = Math.max(0, Math.min(raw.innerH - targetCropH, cropY));

    const globalSpanW =
      Number.isFinite(globalInnerLeft) && Number.isFinite(globalInnerRight)
        ? globalInnerRight - globalInnerLeft + padXLeft + padXRight
        : neededW;
    const targetCropW = Math.min(raw.innerW, Math.max(neededW, maxNeededW, globalSpanW, raw.innerW * 0.72));
    let cropX = Number.isFinite(globalInnerLeft)
      ? globalInnerLeft - padXLeft
      : minX + raw.tx - padXLeft;
    if (minX + raw.tx - padXLeft < cropX) {
      cropX = minX + raw.tx - padXLeft;
    } else if (maxX + raw.tx + padXRight > cropX + targetCropW) {
      cropX = maxX + raw.tx + padXRight - targetCropW;
    }
    cropX = Math.max(0, Math.min(raw.innerW - targetCropW, cropX));

    let cursorVMin = 0.06;
    let cursorVMax = 0.94;
    if (hasStaffSpan) {
      const topV = clamp01((raw.staffMinY + raw.ty - cropY) / Math.max(1, targetCropH));
      const botV = clamp01((raw.staffMaxY + raw.ty - cropY) / Math.max(1, targetCropH));
      const overhang = Math.max(0.02, (botV - topV) * 0.07);
      cursorVMin = clamp01(topV - overhang);
      cursorVMax = clamp01(botV + overhang);
    }

    const staffEndInnerX = Number.isFinite(raw.staffMaxX) ? raw.staffMaxX : maxX;
    const staffEndNormX = clamp01((staffEndInnerX + raw.tx - cropX) / Math.max(1, targetCropW));

    const pSpan = pageSpans.get(raw.pageIndex);
    const svgSlice: ScoreSystemSvgSlice | undefined =
      pSpan && raw.endOffset > raw.startOffset
        ? {
            startOffset: raw.startOffset,
            endOffset: raw.endOffset,
            pageFirstSysStart: pSpan.first,
            pageLastSysEnd: pSpan.last,
          }
        : undefined;

    return {
      index: raw.index,
      pageIndex: raw.pageIndex,
      id: raw.id,
      box,
      svgCrop: {
        x: cropX,
        y: cropY,
        width: targetCropW,
        height: targetCropH,
        innerW: raw.innerW,
        innerH: raw.innerH,
      },
      cursorVMin,
      cursorVMax,
      staffEndNormX,
      svgSlice,
      startMs: Number.POSITIVE_INFINITY,
      endMs: 0,
    };
  });

  // Project note bounding boxes into their own system's local [0..1] svgCrop coordinate frame
  const notesById = new Map<string, ScoreNoteBox>();
  for (const rn of rawNotes) {
    const sys = systems[rn.systemIndex];
    const crop = sys?.svgCrop;
    const systemLocalBox: NormalizedBox = crop
      ? {
          x: clamp01((rn.innerX - crop.x) / Math.max(1, crop.width)),
          y: clamp01((rn.innerY - crop.y) / Math.max(1, crop.height)),
          width: clamp01(rn.width / Math.max(1, crop.width)),
          height: clamp01(rn.height / Math.max(1, crop.height)),
        }
      : rn.pageNormBox;

    notesById.set(rn.id, {
      id: rn.id,
      pageIndex: rn.pageIndex,
      systemIndex: rn.systemIndex,
      box: rn.pageNormBox,
      systemLocalBox,
    });
  }

  // Assign [startMs, endMs] time spans to each system using Verovio's timemap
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

  const maxVrvMs = vrvResult.timemap.reduce((m, e) => Math.max(m, e.tstamp), 0);
  const cursorRuns = buildCursorRuns(
    systems,
    notesById,
    notatedIdMap,
    vrvResult.timemap.map((e) => ({ tstampMs: e.tstamp, onIds: e.on ?? [] })),
    maxVrvMs,
  );

  return {
    pageCount: vrvResult.pageCount,
    systems,
    notesById,
    notatedIdMap,
    cursorRuns,
  };
}

function getCursorRunsForTimeline(index: ScoreLayoutIndex, timeline: TimelineIR): CursorRun[] {
  if (index.usePrebuiltCursorRuns) {
    return index.cursorRuns;
  }
  const tm = timeline.timemap;
  if (!tm || tm.length === 0) {
    return index.cursorRuns;
  }
  let byTimemap = customTimemapRunCache.get(index);
  const cached = byTimemap?.get(tm);
  if (cached) return cached;

  const built = buildCursorRuns(
    index.systems,
    index.notesById,
    index.notatedIdMap,
    tm,
    timeline.durationMicros / 1000,
  );
  if (!byTimemap) {
    byTimemap = new WeakMap<NonNullable<TimelineIR['timemap']>, CursorRun[]>();
    customTimemapRunCache.set(index, byTimemap);
  }
  byTimemap.set(tm, built);
  return built;
}

/**
 * Pure deterministic evaluator shared across live preview, timeline scrubbing,
 * and offline export (SCO-05). Selects the current single system, evaluates a
 * strictly non-bouncing monotonic cursor X within each line traversal, and computes
 * either an instant cut or a smooth fade-in on line changes.
 */
export function evaluateScoreStateAt(
  index: ScoreLayoutIndex,
  timeline: TimelineIR,
  performanceMicros: number,
  fadeOnSystemChange: boolean,
  systemsPerPage = 1,
): ScoreFollowState {
  const perPage = clampSystemsPerPage(systemsPerPage);
  const rawPerfMs = performanceMicros / 1000;
  const perfMs = Math.max(0, rawPerfMs);
  const timemap = timeline.timemap ?? [];

  const activeExpanded = new Set<string>();
  for (const entry of timemap) {
    if (entry.tstampMs <= rawPerfMs) {
      for (const offId of entry.offIds) {
        activeExpanded.delete(offId);
      }
      for (const onId of entry.onIds) {
        activeExpanded.add(onId);
      }
    } else {
      break;
    }
  }

  const activeNotatedSet = new Set<string>();
  for (const expId of activeExpanded) {
    activeNotatedSet.add(index.notatedIdMap.get(expId) ?? expId);
  }
  const activeNotatedNoteIds = Array.from(activeNotatedSet);

  // Locate active monotonic cursor run by binary / linear scan
  const runs = getCursorRunsForTimeline(index, timeline);
  let activeRunIdx = -1;
  for (let i = 0; i < runs.length; i++) {
    if (runs[i]!.startMs <= perfMs) {
      activeRunIdx = i;
    } else {
      break;
    }
  }

  let currentSystemIndex = 0;
  let pageIndex = 0;
  let cursorNormalizedX = 0.08;
  let systemFadeAlpha = 1;

  if (runs.length > 0) {
    const runIndexToUse = activeRunIdx >= 0 ? activeRunIdx : 0;
    const run = runs[runIndexToUse]!;
    currentSystemIndex = run.systemIndex;
    pageIndex = run.pageIndex;

    const pts = run.points;
    if (perfMs <= pts[0]!.tMs || pts.length === 1) {
      cursorNormalizedX = pts[0]!.x;
    } else if (perfMs >= pts[pts.length - 1]!.tMs) {
      cursorNormalizedX = pts[pts.length - 1]!.x;
    } else {
      // Binary search bracketing point pair within the monotonic run
      let lo = 0;
      let hi = pts.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (pts[mid]!.tMs <= perfMs) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const p0 = pts[lo]!;
      const p1 = pts[hi]!;
      const span = Math.max(1e-4, p1.tMs - p0.tMs);
      const frac = Math.min(1, Math.max(0, (perfMs - p0.tMs) / span));
      cursorNormalizedX = p0.x + (p1.x - p0.x) * frac;
    }

    if (fadeOnSystemChange && activeRunIdx > 0) {
      const prevRun = runs[activeRunIdx - 1]!;
      const prevDisplayPage = Math.floor(prevRun.systemIndex / perPage);
      const curDisplayPage = Math.floor(run.systemIndex / perPage);
      if (prevDisplayPage !== curDisplayPage) {
        const elapsed = Math.max(0, perfMs - run.startMs);
        const t = Math.min(1, elapsed / SYSTEM_FADE_MS);
        systemFadeAlpha = t * t * (3 - 2 * t);
      }
    }
  } else if (index.systems.length > 0) {
    const sys = index.systems[0]!;
    cursorNormalizedX = sys.box.x;
  }

  const displayPageIndex = Math.floor(currentSystemIndex / perPage);
  const displayPages = getScoreDisplayPages(index, perPage);
  const displayPage = displayPages[displayPageIndex];
  const currentSlot = displayPage?.slots[currentSystemIndex - displayPage.startSystemIndex];

  // Highlight active notes visible on the current display page mapped into page UV space
  const activeNoteBoxes: NormalizedBox[] = [];
  for (const nid of activeNotatedNoteIds) {
    const nb = index.notesById.get(nid);
    if (!nb) continue;
    if (perPage === 1) {
      if (nb.systemIndex === currentSystemIndex) {
        activeNoteBoxes.push(nb.systemLocalBox);
      }
    } else if (
      displayPage &&
      nb.systemIndex >= displayPage.startSystemIndex &&
      nb.systemIndex < displayPage.endSystemIndex
    ) {
      const slot = displayPage.slots[nb.systemIndex - displayPage.startSystemIndex];
      if (slot) {
        const b = nb.systemLocalBox;
        activeNoteBoxes.push({
          x: slot.pageRect.x + b.x * slot.pageRect.width,
          y: slot.pageRect.y + b.y * slot.pageRect.height,
          width: b.width * slot.pageRect.width,
          height: b.height * slot.pageRect.height,
        });
      }
    }
  }

  const currentSys = index.systems[currentSystemIndex];
  const localVMin = currentSys?.cursorVMin ?? 0.06;
  const localVMax = currentSys?.cursorVMax ?? 0.94;
  const mappedCursorX =
    perPage > 1 && currentSlot
      ? currentSlot.pageRect.x + cursorNormalizedX * currentSlot.pageRect.width
      : cursorNormalizedX;
  const mappedVMin =
    perPage > 1 && currentSlot
      ? currentSlot.pageRect.y + localVMin * currentSlot.pageRect.height
      : localVMin;
  const mappedVMax =
    perPage > 1 && currentSlot
      ? currentSlot.pageRect.y + localVMax * currentSlot.pageRect.height
      : localVMax;
  const scrollOffsetNormY = currentSys?.box.y ?? 0;
  const visibleWindowNormHeight = currentSys?.box.height ?? 1;

  return {
    pageIndex,
    displayPageIndex,
    currentSystemIndex,
    cursorNormalizedX: mappedCursorX,
    cursorVMin: mappedVMin,
    cursorVMax: mappedVMax,
    scrollOffsetNormY,
    visibleWindowNormHeight,
    systemFadeAlpha,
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
