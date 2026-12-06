import type { MuseScoreEngravingData, ProjectDocument } from '@core/model/project';
import type { PerformanceNoteEvent, TimelineIR } from '@core/model/timeline';
import { syncMuseScoreTimemap } from './museScorePerformance';
import {
  buildScoreLayoutIndex,
  type CursorRun,
  type CursorRunPoint,
  type NormalizedBox,
  type ScoreLayoutIndex,
  type ScoreNoteBox,
  type ScoreSystemLayout,
} from './scoreFollower';
import { sanitizeAndThemeScoreSvg, type ScoreSvgThemeOptions } from './svgSanitizer';
import { renderProjectScore, type VerovioRenderResult } from './verovioEngine';

interface PosElement {
  id: number;
  x: number;
  y: number;
  sx: number;
  sy: number;
  page: number;
}

interface PosEvent {
  elid: number;
  positionMs: number;
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface ParsedSvgElement {
  markup: string;
  tag: string;
  className: string;
  bbox: BBox;
}

interface RawMuseScoreSystem {
  index: number;
  pageIndex: number;
  rawY: number;
  staffTopY: number;
  staffBotY: number;
  staffH: number;
  staffMinX: number;
  staffMaxX: number;
  bandTop: number;
  bandBot: number;
  visMinX: number;
  visMaxX: number;
  visMinY: number;
  visMaxY: number;
  pageW: number;
  pageH: number;
  svgOpenAttrs: string;
  svgHeaderExtra: string;
  elements: string[];
  noteBoxes: BBox[];
}

interface SposSegmentInSvg {
  id: number;
  pageIndex: number;
  systemIndex: number;
  svgX: number;
  svgY: number;
  svgSx: number;
  svgSy: number;
  noteIds: string[];
}

const DEFAULT_POS_SCALE = 12;
const SAME_SYSTEM_REPEAT_DROP_THRESHOLD = 0.12;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function parseAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

function parseNumberAttr(attrs: string, name: string): number | undefined {
  const raw = parseAttr(attrs, name);
  if (raw === undefined) return undefined;
  const val = Number.parseFloat(raw);
  return Number.isFinite(val) ? val : undefined;
}

function parsePosXml(xml: string): { elements: PosElement[]; events: PosEvent[] } {
  const elements: PosElement[] = [];
  const events: PosEvent[] = [];

  for (const m of xml.matchAll(/<element\b([^>]*)>/gi)) {
    const attrs = m[1]!;
    const id = parseNumberAttr(attrs, 'id');
    const x = parseNumberAttr(attrs, 'x');
    const y = parseNumberAttr(attrs, 'y');
    const sx = parseNumberAttr(attrs, 'sx');
    const sy = parseNumberAttr(attrs, 'sy');
    const page = parseNumberAttr(attrs, 'page');
    if (
      id !== undefined &&
      x !== undefined &&
      y !== undefined &&
      sx !== undefined &&
      sy !== undefined &&
      page !== undefined
    ) {
      elements.push({ id, x, y, sx, sy, page });
    }
  }

  for (const m of xml.matchAll(/<event\b([^>]*)>/gi)) {
    const attrs = m[1]!;
    const elid = parseNumberAttr(attrs, 'elid');
    const pos = parseNumberAttr(attrs, 'position');
    if (elid !== undefined && pos !== undefined) {
      events.push({ elid, positionMs: pos });
    }
  }

  return { elements, events };
}

function parseViewBox(svgOpenTag: string): { x: number; y: number; w: number; h: number } {
  const vb = parseAttr(svgOpenTag, 'viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number.parseFloat);
    if (parts.length >= 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      return { x: parts[0]!, y: parts[1]!, w: parts[2]!, h: parts[3]! };
    }
  }
  const w = parseNumberAttr(svgOpenTag, 'width') ?? 9924;
  const h = parseNumberAttr(svgOpenTag, 'height') ?? 14028;
  return { x: 0, y: 0, w: Math.max(1, w), h: Math.max(1, h) };
}

const PATH_TOKEN_RE = /[AaCcHhLlMmQqSsTtVvZz]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;

function computePathBBox(d: string, halfStroke: number): BBox | null {
  const tokens = d.match(PATH_TOKEN_RE);
  if (!tokens || tokens.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const include = (px: number, py: number) => {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  };

  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  const nextNum = (): number => {
    if (i >= tokens.length) return Number.NaN;
    const val = Number.parseFloat(tokens[i++]!);
    return val;
  };

  const isCommand = (tok: string): boolean => tok.length === 1 && /[A-Za-z]/.test(tok);

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (isCommand(tok)) {
      cmd = tok;
      i++;
      if (cmd === 'Z' || cmd === 'z') {
        cx = sx;
        cy = sy;
        continue;
      }
    } else if (!cmd) {
      i++;
      continue;
    }

    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    if (upper === 'M' || upper === 'L' || upper === 'T') {
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      if (upper === 'M') {
        sx = cx;
        sy = cy;
        cmd = rel ? 'l' : 'L';
      }
      include(cx, cy);
    } else if (upper === 'H') {
      const x = nextNum();
      if (!Number.isFinite(x)) break;
      cx = rel ? cx + x : x;
      include(cx, cy);
    } else if (upper === 'V') {
      const y = nextNum();
      if (!Number.isFinite(y)) break;
      cy = rel ? cy + y : y;
      include(cx, cy);
    } else if (upper === 'C') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(y)) break;
      const ax1 = rel ? cx + x1 : x1;
      const ay1 = rel ? cy + y1 : y1;
      const ax2 = rel ? cx + x2 : x2;
      const ay2 = rel ? cy + y2 : y2;
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      include(ax1, ay1);
      include(ax2, ay2);
      include(cx, cy);
    } else if (upper === 'S' || upper === 'Q') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(y)) break;
      const ax1 = rel ? cx + x1 : x1;
      const ay1 = rel ? cy + y1 : y1;
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      include(ax1, ay1);
      include(cx, cy);
    } else if (upper === 'A') {
      const rx = nextNum();
      const ry = nextNum();
      nextNum(); // rotation
      nextNum(); // large-arc
      nextNum(); // sweep
      const x = nextNum();
      const y = nextNum();
      if (!Number.isFinite(y)) break;
      include(cx, cy);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      if (Number.isFinite(rx) && Number.isFinite(ry)) {
        include(cx - Math.abs(rx) * 0.25, cy - Math.abs(ry) * 0.25);
        include(cx + Math.abs(rx) * 0.25, cy + Math.abs(ry) * 0.25);
      }
      include(cx, cy);
    } else {
      break;
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    minX: minX - halfStroke,
    minY: minY - halfStroke,
    maxX: maxX + halfStroke,
    maxY: maxY + halfStroke,
  };
}

function computePointsBBox(pointsStr: string, halfStroke: number): BBox | null {
  const nums = pointsStr.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!nums || nums.length < 2) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = Number.parseFloat(nums[i]!);
    const y = Number.parseFloat(nums[i + 1]!);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    minX: minX - halfStroke,
    minY: minY - halfStroke,
    maxX: maxX + halfStroke,
    maxY: maxY + halfStroke,
  };
}

type AffineMatrix = [number, number, number, number, number, number];
const IDENTITY_MATRIX: AffineMatrix = [1, 0, 0, 1, 0, 0];

function multiplyMatrices(m1: AffineMatrix, m2: AffineMatrix): AffineMatrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function parseSvgTransform(transformStr: string | undefined): AffineMatrix {
  if (!transformStr) return IDENTITY_MATRIX;
  let result: AffineMatrix = IDENTITY_MATRIX;
  const fnRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(transformStr)) !== null) {
    const fn = m[1]!.toLowerCase();
    const args = (m[2]!.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? []).map(Number.parseFloat);
    if (args.some((n) => !Number.isFinite(n))) continue;
    let next: AffineMatrix | null = null;
    if (fn === 'matrix' && args.length >= 6) {
      next = [args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!];
    } else if (fn === 'translate' && args.length >= 1) {
      next = [1, 0, 0, 1, args[0]!, args[1] ?? 0];
    } else if (fn === 'scale' && args.length >= 1) {
      next = [args[0]!, 0, 0, args[1] ?? args[0]!, 0, 0];
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0]! * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const cx = args[1] ?? 0;
      const cy = args[2] ?? 0;
      next =
        cx === 0 && cy === 0
          ? [cos, sin, -sin, cos, 0, 0]
          : multiplyMatrices(
              multiplyMatrices([1, 0, 0, 1, cx, cy], [cos, sin, -sin, cos, 0, 0]),
              [1, 0, 0, 1, -cx, -cy],
            );
    } else if (fn === 'skewx' && args.length >= 1) {
      next = [1, 0, Math.tan((args[0]! * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && args.length >= 1) {
      next = [1, Math.tan((args[0]! * Math.PI) / 180), 0, 1, 0, 0];
    }
    if (next) {
      result = multiplyMatrices(result, next);
    }
  }
  return result;
}

function isIdentityMatrix(m: AffineMatrix): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

function transformBBox(bbox: BBox, m: AffineMatrix): BBox {
  if (isIdentityMatrix(m)) return bbox;
  const corners: Array<[number, number]> = [
    [bbox.minX, bbox.minY],
    [bbox.maxX, bbox.minY],
    [bbox.minX, bbox.maxY],
    [bbox.maxX, bbox.maxY],
  ];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of corners) {
    const tx = m[0] * x + m[2] * y + m[4];
    const ty = m[1] * x + m[3] * y + m[5];
    if (tx < minX) minX = tx;
    if (tx > maxX) maxX = tx;
    if (ty < minY) minY = ty;
    if (ty > maxY) maxY = ty;
  }
  return { minX, minY, maxX, maxY };
}

function computeElementBBox(tag: string, attrs: string, parentMatrix: AffineMatrix = IDENTITY_MATRIX): BBox | null {
  const strokeWidth = parseNumberAttr(attrs, 'stroke-width') ?? 0;
  const halfStroke = strokeWidth > 0 ? strokeWidth * 0.5 : 0;

  let local: BBox | null = null;
  if (tag === 'path') {
    const d = parseAttr(attrs, 'd');
    local = d ? computePathBBox(d, halfStroke) : null;
  } else if (tag === 'polyline' || tag === 'polygon') {
    const pts = parseAttr(attrs, 'points');
    local = pts ? computePointsBBox(pts, halfStroke) : null;
  } else if (tag === 'line') {
    const x1 = parseNumberAttr(attrs, 'x1');
    const y1 = parseNumberAttr(attrs, 'y1');
    const x2 = parseNumberAttr(attrs, 'x2');
    const y2 = parseNumberAttr(attrs, 'y2');
    if (x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined) {
      local = {
        minX: Math.min(x1, x2) - halfStroke,
        minY: Math.min(y1, y2) - halfStroke,
        maxX: Math.max(x1, x2) + halfStroke,
        maxY: Math.max(y1, y2) + halfStroke,
      };
    }
  } else if (tag === 'rect') {
    const x = parseNumberAttr(attrs, 'x') ?? 0;
    const y = parseNumberAttr(attrs, 'y') ?? 0;
    const w = parseNumberAttr(attrs, 'width') ?? 0;
    const h = parseNumberAttr(attrs, 'height') ?? 0;
    if (w > 0 || h > 0) {
      local = {
        minX: x - halfStroke,
        minY: y - halfStroke,
        maxX: x + w + halfStroke,
        maxY: y + h + halfStroke,
      };
    }
  } else if (tag === 'circle') {
    const cx = parseNumberAttr(attrs, 'cx') ?? 0;
    const cy = parseNumberAttr(attrs, 'cy') ?? 0;
    const r = parseNumberAttr(attrs, 'r') ?? 0;
    local = {
      minX: cx - r - halfStroke,
      minY: cy - r - halfStroke,
      maxX: cx + r + halfStroke,
      maxY: cy + r + halfStroke,
    };
  } else if (tag === 'ellipse') {
    const cx = parseNumberAttr(attrs, 'cx') ?? 0;
    const cy = parseNumberAttr(attrs, 'cy') ?? 0;
    const rx = parseNumberAttr(attrs, 'rx') ?? 0;
    const ry = parseNumberAttr(attrs, 'ry') ?? 0;
    local = {
      minX: cx - rx - halfStroke,
      minY: cy - ry - halfStroke,
      maxX: cx + rx + halfStroke,
      maxY: cy + ry + halfStroke,
    };
  } else if (tag === 'text') {
    const x = parseNumberAttr(attrs, 'x') ?? 0;
    const y = parseNumberAttr(attrs, 'y') ?? 0;
    const fontSize = parseNumberAttr(attrs, 'font-size') ?? 120;
    local = {
      minX: x,
      minY: y - fontSize,
      maxX: x + fontSize * 2,
      maxY: y + fontSize * 0.25,
    };
  }

  if (!local) return null;
  const ownMatrix = parseSvgTransform(parseAttr(attrs, 'transform'));
  const combined = multiplyMatrices(parentMatrix, ownMatrix);
  return transformBBox(local, combined);
}

function parseThemedPageSvg(themedSvg: string): {
  viewBox: { x: number; y: number; w: number; h: number };
  svgOpenAttrs: string;
  headerExtra: string;
  elements: ParsedSvgElement[];
  firstStaffLineY: number | null;
} {
  const openMatch = /<svg\b([^>]*)>/i.exec(themedSvg);
  const svgOpenAttrs = openMatch ? openMatch[1]! : '';
  const viewBox = parseViewBox(openMatch ? openMatch[0] : '<svg>');

  // Extract injected <style> and any <defs> to carry over into every single-system SVG
  const headerChunks: string[] = [];
  for (const m of themedSvg.matchAll(/<style\b[\s\S]*?<\/style>/gi)) {
    headerChunks.push(m[0]);
  }
  for (const m of themedSvg.matchAll(/<defs\b[\s\S]*?<\/defs>/gi)) {
    headerChunks.push(m[0]);
  }
  const headerExtra = headerChunks.join('\n');

  const elements: ParsedSvgElement[] = [];
  let firstStaffLineY: number | null = null;

  // Track any <g transform="..."> ancestors so both flat and grouped MuseScore SVGs compute exact world bboxes
  const groupStack: Array<{ matrix: AffineMatrix; openTag: string }> = [];
  const tokenRe =
    /<\/g\s*>|<g\b([^>]*?)(\/?)>|<(path|polyline|polygon|line|rect|circle|ellipse|text)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\3>)/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(themedSvg)) !== null) {
    const full = match[0];
    if (/^<\/g\b/i.test(full)) {
      if (groupStack.length > 0) groupStack.pop();
      continue;
    }
    if (/^<g\b/i.test(full)) {
      const gAttrs = match[1] ?? '';
      const selfClosing = match[2] === '/';
      if (!selfClosing) {
        const parentMat = groupStack.length > 0 ? groupStack[groupStack.length - 1]!.matrix : IDENTITY_MATRIX;
        const ownMat = parseSvgTransform(parseAttr(gAttrs, 'transform'));
        groupStack.push({
          matrix: multiplyMatrices(parentMat, ownMat),
          openTag: full,
        });
      }
      continue;
    }

    const tag = match[3]!.toLowerCase();
    const attrs = match[4]!;
    const className = (parseAttr(attrs, 'class') ?? '').trim();
    const parentMatrix = groupStack.length > 0 ? groupStack[groupStack.length - 1]!.matrix : IDENTITY_MATRIX;
    const bbox = computeElementBBox(tag, attrs, parentMatrix);
    if (!bbox) continue;

    if (className === 'StaffLines' && tag === 'polyline') {
      const lineY = (bbox.minY + bbox.maxY) * 0.5;
      if (firstStaffLineY === null || lineY < firstStaffLineY) {
        firstStaffLineY = lineY;
      }
    }

    const markup =
      groupStack.length > 0
        ? `${groupStack.map((g) => g.openTag).join('')}${full}${'</g>'.repeat(groupStack.length)}`
        : full;

    elements.push({
      markup,
      tag,
      className,
      bbox,
    });
  }

  return { viewBox, svgOpenAttrs, headerExtra, elements, firstStaffLineY };
}

function derivePosScale(mposElements: readonly PosElement[], page0FirstStaffY: number | null): number {
  const page0Mpos = mposElements
    .filter((el) => el.page === 0 && el.y > 0)
    .sort((a, b) => a.y - b.y)[0];
  if (page0Mpos && page0FirstStaffY !== null && page0FirstStaffY > 10) {
    const ratio = page0Mpos.y / page0FirstStaffY;
    if (Number.isFinite(ratio) && ratio > 1 && ratio < 100) {
      return Math.abs(ratio - DEFAULT_POS_SCALE) < 0.05 ? DEFAULT_POS_SCALE : ratio;
    }
  }
  return DEFAULT_POS_SCALE;
}

function buildStandaloneSystemSvg(
  svgOpenAttrs: string,
  headerExtra: string,
  crop: { x: number; y: number; width: number; height: number },
  elements: readonly string[],
): string {
  const cleanedAttrs = svgOpenAttrs
    .replace(/\s+viewBox\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+preserveAspectRatio\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  const vb = `${crop.x.toFixed(2)} ${crop.y.toFixed(2)} ${crop.width.toFixed(2)} ${crop.height.toFixed(2)}`;
  return `<svg${cleanedAttrs} viewBox="${vb}" width="${crop.width.toFixed(2)}" height="${crop.height.toFixed(2)}" preserveAspectRatio="xMidYMid meet">\n${headerExtra}\n${elements.join('\n')}\n</svg>`;
}

function buildMuseScoreCursorRuns(
  systems: readonly ScoreSystemLayout[],
  segmentsById: ReadonlyMap<number, SposSegmentInSvg>,
  events: readonly PosEvent[],
  durationMs: number,
): CursorRun[] {
  const runs: CursorRun[] = [];
  let current: CursorRun | null = null;

  for (const ev of events) {
    const seg = segmentsById.get(ev.elid);
    if (!seg) continue;
    const sys = systems[seg.systemIndex];
    if (!sys) continue;

    // Anchor cursor dead-center through the primary notehead (spos.x is the left edge of the stem/notehead)
    const noteheadHalf = Math.min(seg.svgSx, 110) * 0.5;
    const rawX = clamp01((seg.svgX + noteheadHalf - sys.svgCrop.x) / Math.max(1, sys.svgCrop.width));

    if (!current || current.systemIndex !== seg.systemIndex) {
      current = {
        systemIndex: seg.systemIndex,
        pageIndex: sys.pageIndex,
        startMs: ev.positionMs,
        endMs: ev.positionMs,
        points: [{ tMs: ev.positionMs, x: rawX }],
      };
      runs.push(current);
      continue;
    }

    const lastPt = current.points[current.points.length - 1]!;
    if (rawX < lastPt.x - SAME_SYSTEM_REPEAT_DROP_THRESHOLD) {
      current = {
        systemIndex: seg.systemIndex,
        pageIndex: sys.pageIndex,
        startMs: ev.positionMs,
        endMs: ev.positionMs,
        points: [{ tMs: ev.positionMs, x: rawX }],
      };
      runs.push(current);
      continue;
    }

    const clampedX = Math.max(lastPt.x, rawX);
    if (ev.positionMs > lastPt.tMs + 1e-4) {
      current.points.push({ tMs: ev.positionMs, x: clampedX });
      current.endMs = ev.positionMs;
    } else if (clampedX > lastPt.x) {
      lastPt.x = clampedX;
    }
  }

  // Smooth terminal glide to each system's right barline (matching Verovio cursor behavior)
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    const sys = systems[run.systemIndex];
    if (!sys || run.points.length === 0) continue;
    const lastPt: CursorRunPoint = run.points[run.points.length - 1]!;
    const nextRun = runs[i + 1];
    const targetEndMs = nextRun
      ? Math.max(lastPt.tMs, nextRun.startMs)
      : Math.max(lastPt.tMs, durationMs, sys.endMs);
    const targetEndX = Math.max(lastPt.x, sys.staffEndNormX);

    if (targetEndMs > lastPt.tMs + 1e-3 && targetEndX > lastPt.x + 1e-4) {
      run.points.push({ tMs: targetEndMs, x: targetEndX });
      run.endMs = targetEndMs;
    } else if (targetEndMs > run.endMs) {
      run.endMs = targetEndMs;
    }
  }

  return runs;
}

function buildNativeMuseScoreTimemap(
  timeline: TimelineIR,
  segmentsById: ReadonlyMap<number, SposSegmentInSvg>,
  events: readonly PosEvent[],
): NonNullable<TimelineIR['timemap']> {
  if (events.length === 0 || timeline.performanceNotes.length === 0) {
    return [];
  }

  // Build lookup of sorted spos events that have at least one engraved notehead
  const noteEvents = events
    .map((ev) => ({ ev, seg: segmentsById.get(ev.elid) }))
    .filter((item): item is { ev: PosEvent; seg: SposSegmentInSvg } =>
      Boolean(item.seg && item.seg.noteIds.length > 0),
    )
    .sort((a, b) => a.ev.positionMs - b.ev.positionMs);

  if (noteEvents.length === 0) return [];

  // Group performance notes by nearest spos event onset (binary search)
  const bucketNotes = new Map<number, PerformanceNoteEvent[]>();
  const MAX_MATCH_WINDOW_MS = 140;

  for (const note of timeline.performanceNotes) {
    const startMs = note.startMicros / 1000;
    let lo = 0;
    let hi = noteEvents.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (noteEvents[mid]!.ev.positionMs < startMs) lo = mid + 1;
      else hi = mid;
    }

    let bestIdx = -1;
    let bestDist = MAX_MATCH_WINDOW_MS + 1;
    for (const candidate of [lo - 1, lo]) {
      if (candidate >= 0 && candidate < noteEvents.length) {
        const dist = Math.abs(noteEvents[candidate]!.ev.positionMs - startMs);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = candidate;
        }
      }
    }
    if (bestIdx < 0) continue;

    let list = bucketNotes.get(bestIdx);
    if (!list) {
      list = [];
      bucketNotes.set(bestIdx, list);
    }
    list.push(note);
  }

  type Entry = NonNullable<TimelineIR['timemap']>[number];
  const entries = new Map<number, Entry>();
  const entryAt = (micros: number): Entry => {
    const key = Math.round(micros);
    let entry = entries.get(key);
    if (!entry) {
      entry = { tstampMs: key / 1000, onIds: [], offIds: [] };
      entries.set(key, entry);
    }
    return entry;
  };

  for (const [evIdx, notes] of bucketNotes.entries()) {
    const seg = noteEvents[evIdx]!.seg;
    // Both arrays ordered high-to-low: highest MIDI pitch matches top-most notehead (smallest Y)
    const sortedNotes = [...notes].sort((a, b) => b.midiPitch - a.midiPitch || a.staff - b.staff);
    const noteIds = seg.noteIds;
    const nCount = sortedNotes.length;
    const hCount = noteIds.length;

    for (let i = 0; i < nCount; i++) {
      const note = sortedNotes[i]!;
      const headIdx =
        nCount === hCount
          ? i
          : nCount === 1
            ? 0
            : Math.min(hCount - 1, Math.round((i * (hCount - 1)) / Math.max(1, nCount - 1)));
      const headId = noteIds[headIdx]!;
      if (note.endMicros > note.startMicros) {
        entryAt(note.startMicros).onIds.push(headId);
        entryAt(note.endMicros).offIds.push(headId);
      }
    }
  }

  const ordered = [...entries.values()].sort((a, b) => a.tstampMs - b.tstampMs);
  const active = new Map<string, number>();
  for (const entry of ordered) {
    entry.offIds = entry.offIds.filter((id) => {
      const remaining = (active.get(id) ?? 1) - 1;
      if (remaining > 0) active.set(id, remaining);
      else active.delete(id);
      return remaining === 0;
    });
    for (const id of entry.onIds) {
      active.set(id, (active.get(id) ?? 0) + 1);
    }
  }
  return ordered;
}

export interface MuseScoreNativeRenderOutput {
  renderResult: VerovioRenderResult;
  layoutIndex: ScoreLayoutIndex;
}

/**
 * Renders and indexes MuseScore Studio 4's native engraved SVGs + `.mpos` + `.spos`
 * into Fermata's standard `VerovioRenderResult` + `ScoreLayoutIndex` contracts.
 * Returns `null` if the engraving payload has no usable systems so callers can fall back to Verovio.
 */
export function renderMuseScoreNativeScore(
  engraving: MuseScoreEngravingData,
  project: ProjectDocument,
  timeline?: TimelineIR | null,
): MuseScoreNativeRenderOutput | null {
  if (!engraving.svgs.length || !engraving.mposXml || !engraving.sposXml) {
    return null;
  }

  const theme: Partial<ScoreSvgThemeOptions> = {
    inkColor: project.visual.score.inverted ? project.visual.score.colorHex : '#111827',
    highlightColor: project.visual.score.highlightColorHex,
    transparentBackground: true,
  };

  const themedSvgs = engraving.svgs.map((raw) => sanitizeAndThemeScoreSvg(raw, theme));
  const parsedPages = themedSvgs.map((svg) => parseThemedPageSvg(svg));
  const mpos = parsePosXml(engraving.mposXml);
  const spos = parsePosXml(engraving.sposXml);

  if (mpos.elements.length === 0) {
    return null;
  }

  const posScale = derivePosScale(mpos.elements, parsedPages[0]?.firstStaffLineY ?? null);

  // 1. Group mpos measures into systems per page
  const systemsByPage = new Map<number, RawMuseScoreSystem[]>();
  const rawSystems: RawMuseScoreSystem[] = [];
  const sortedMeasures = [...mpos.elements].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);

  for (const el of sortedMeasures) {
    const pageInfo = parsedPages[el.page];
    if (!pageInfo) continue;

    let pageList = systemsByPage.get(el.page);
    if (!pageList) {
      pageList = [];
      systemsByPage.set(el.page, pageList);
    }

    const tol = Math.max(12, el.sy * 0.15);
    let sys = pageList.find((s) => Math.abs(s.rawY - el.y) <= tol);
    const svgX = el.x / posScale;
    const svgRight = (el.x + el.sx) / posScale;
    const svgY = el.y / posScale;
    const svgBot = (el.y + el.sy) / posScale;

    if (!sys) {
      sys = {
        index: rawSystems.length,
        pageIndex: el.page,
        rawY: el.y,
        staffTopY: svgY,
        staffBotY: svgBot,
        staffH: Math.max(50, svgBot - svgY),
        staffMinX: svgX,
        staffMaxX: svgRight,
        bandTop: 0,
        bandBot: pageInfo.viewBox.h,
        visMinX: svgX,
        visMaxX: svgRight,
        visMinY: svgY,
        visMaxY: svgBot,
        pageW: pageInfo.viewBox.w,
        pageH: pageInfo.viewBox.h,
        svgOpenAttrs: pageInfo.svgOpenAttrs,
        svgHeaderExtra: pageInfo.headerExtra,
        elements: [],
        noteBoxes: [],
      };
      pageList.push(sys);
      rawSystems.push(sys);
    } else {
      sys.staffMinX = Math.min(sys.staffMinX, svgX);
      sys.staffMaxX = Math.max(sys.staffMaxX, svgRight);
      sys.staffTopY = Math.min(sys.staffTopY, svgY);
      sys.staffBotY = Math.max(sys.staffBotY, svgBot);
      sys.staffH = Math.max(50, sys.staffBotY - sys.staffTopY);
      sys.visMinX = Math.min(sys.visMinX, svgX);
      sys.visMaxX = Math.max(sys.visMaxX, svgRight);
      sys.visMinY = Math.min(sys.visMinY, svgY);
      sys.visMaxY = Math.max(sys.visMaxY, svgBot);
    }
  }

  if (rawSystems.length === 0) {
    return null;
  }

  // Re-index systems strictly in (pageIndex, staffTopY) order
  rawSystems.sort((a, b) => a.pageIndex - b.pageIndex || a.staffTopY - b.staffTopY);
  rawSystems.forEach((s, idx) => {
    s.index = idx;
  });

  // 2. Compute vertical system bands per page & partition SVG elements cleanly into systems
  for (const [pageIdx, pageList] of systemsByPage.entries()) {
    pageList.sort((a, b) => a.staffTopY - b.staffTopY);
    const pageInfo = parsedPages[pageIdx]!;

    for (let i = 0; i < pageList.length; i++) {
      const cur = pageList[i]!;
      cur.bandTop =
        i > 0
          ? (pageList[i - 1]!.staffBotY + cur.staffTopY) * 0.5
          : Math.max(0, cur.staffTopY - Math.max(cur.staffH * 0.95, 650));
      cur.bandBot =
        i + 1 < pageList.length
          ? (cur.staffBotY + pageList[i + 1]!.staffTopY) * 0.5
          : Math.min(pageInfo.viewBox.h, cur.staffBotY + Math.max(cur.staffH * 0.95, 650));
    }

    const firstSys = pageList[0]!;
    const lastSys = pageList[pageList.length - 1]!;
    const PAGE_CHROME_CLASSES = new Set([
      'Text',
      'Title',
      'Subtitle',
      'Composer',
      'Lyricist',
      'Header',
      'Footer',
    ]);
    for (const el of pageInfo.elements) {
      const cy = (el.bbox.minY + el.bbox.maxY) * 0.5;

      // Exclude page titles / subtitles / composers / headers above system 0 and footers below last system
      if (cy < firstSys.bandTop || cy > lastSys.bandBot) {
        continue;
      }
      if (
        PAGE_CHROME_CLASSES.has(el.className) &&
        (el.bbox.maxY < firstSys.staffTopY - Math.max(firstSys.staffH * 0.48, 340) ||
          el.bbox.minY > lastSys.staffBotY + Math.max(lastSys.staffH * 0.65, 480))
      ) {
        continue;
      }

      let target: RawMuseScoreSystem | undefined;
      for (const sys of pageList) {
        if (cy >= sys.bandTop && cy <= sys.bandBot) {
          target = sys;
          break;
        }
      }
      if (!target) continue;

      target.elements.push(el.markup);

      // Update visual bounds while guarding against stray extreme vertical outliers
      const vMarginLimit = Math.max(target.staffH * 1.15, 700);
      if (el.bbox.minY >= target.staffTopY - vMarginLimit && el.bbox.maxY <= target.staffBotY + vMarginLimit) {
        target.visMinX = Math.min(target.visMinX, el.bbox.minX);
        target.visMaxX = Math.max(target.visMaxX, el.bbox.maxX);
        target.visMinY = Math.min(target.visMinY, el.bbox.minY);
        target.visMaxY = Math.max(target.visMaxY, el.bbox.maxY);
      }

      if (el.tag === 'path' && el.className === 'Note') {
        target.noteBoxes.push(el.bbox);
      }
    }
  }

  // 3. Compute UNIFORM crop width & height across all systems so staff size never jumps
  let globalMinX = Number.POSITIVE_INFINITY;
  let globalMaxX = Number.NEGATIVE_INFINITY;
  let refPageW = parsedPages[0]!.viewBox.w;
  for (const s of rawSystems) {
    globalMinX = Math.min(globalMinX, s.visMinX);
    globalMaxX = Math.max(globalMaxX, s.visMaxX);
    refPageW = Math.max(refPageW, s.pageW);
  }
  const contentSpanX = Math.max(100, globalMaxX - globalMinX);
  const padX = Math.max(60, Math.round(contentSpanX * 0.015));
  const uniformCropW = Math.min(refPageW, contentSpanX + padX * 2);
  const uniformCropX = Math.max(0, Math.min(refPageW - uniformCropW, globalMinX - padX));

  const neededHeights = rawSystems.map((s) => {
    const padY = Math.max(70, Math.round(s.staffH * 0.14));
    return Math.max(s.staffH, s.visMaxY - s.visMinY) + padY * 2;
  });
  const sortedHeights = [...neededHeights].sort((a, b) => a - b);
  const medianNeedH = sortedHeights[Math.floor(sortedHeights.length / 2)]!;
  const p90NeedH = sortedHeights[Math.min(sortedHeights.length - 1, Math.floor(sortedHeights.length * 0.9))]!;
  const uniformCropH = Math.max(medianNeedH, Math.min(p90NeedH, medianNeedH * 1.32));

  const systems: ScoreSystemLayout[] = rawSystems.map((raw, idx) => {
    const padY = Math.max(70, Math.round(raw.staffH * 0.14));
    const contentTop = Math.min(raw.staffTopY, raw.visMinY) - padY;
    const contentBot = Math.max(raw.staffBotY, raw.visMaxY) + padY;
    const needH = neededHeights[idx]!;
    const cropW = Math.min(raw.pageW, uniformCropW);
    const cropX = Math.max(0, Math.min(raw.pageW - cropW, uniformCropX));
    const cropH = Math.min(raw.pageH, Math.max(uniformCropH, needH));

    // Keep the staff center steady vertically while ensuring zero clipping of top/bottom markings
    const staffMidY = (raw.staffTopY + raw.staffBotY) * 0.5;
    let cropY = staffMidY - cropH * 0.5;
    if (contentTop < cropY) {
      cropY = contentTop;
    } else if (contentBot > cropY + cropH) {
      cropY = contentBot - cropH;
    }
    cropY = Math.max(0, Math.min(raw.pageH - cropH, cropY));

    const topV = clamp01((raw.staffTopY - cropY) / Math.max(1, cropH));
    const botV = clamp01((raw.staffBotY - cropY) / Math.max(1, cropH));
    const overhang = Math.max(0.02, (botV - topV) * 0.07);
    const cursorVMin = clamp01(topV - overhang);
    const cursorVMax = clamp01(botV + overhang);
    const staffEndNormX = clamp01((raw.staffMaxX - cropX) / Math.max(1, cropW));

    const prebuiltSvg = buildStandaloneSystemSvg(
      raw.svgOpenAttrs,
      raw.svgHeaderExtra,
      { x: cropX, y: cropY, width: cropW, height: cropH },
      raw.elements,
    );

    const box: NormalizedBox = {
      x: clamp01(raw.visMinX / raw.pageW),
      y: clamp01(raw.visMinY / raw.pageH),
      width: clamp01(Math.max(1, raw.visMaxX - raw.visMinX) / raw.pageW),
      height: clamp01(Math.max(1, raw.visMaxY - raw.visMinY) / raw.pageH),
    };

    return {
      index: raw.index,
      pageIndex: raw.pageIndex,
      id: `ms-sys-${raw.index}`,
      box,
      svgCrop: {
        x: cropX,
        y: cropY,
        width: cropW,
        height: cropH,
        innerW: raw.pageW,
        innerH: raw.pageH,
      },
      cursorVMin,
      cursorVMax,
      staffEndNormX,
      prebuiltSvg,
      startMs: Number.POSITIVE_INFINITY,
      endMs: 0,
    };
  });

  // 4. Map spos segments to systems and match <path class="Note"> noteheads to spos segments
  const segmentsById = new Map<number, SposSegmentInSvg>();
  const segmentsBySystem = new Map<number, SposSegmentInSvg[]>();

  for (const el of spos.elements) {
    const pageList = systemsByPage.get(el.page);
    if (!pageList || pageList.length === 0) continue;

    let bestSys = pageList[0]!;
    let bestDiff = Math.abs(el.y - bestSys.rawY);
    for (let i = 1; i < pageList.length; i++) {
      const d = Math.abs(el.y - pageList[i]!.rawY);
      if (d < bestDiff) {
        bestDiff = d;
        bestSys = pageList[i]!;
      }
    }

    const seg: SposSegmentInSvg = {
      id: el.id,
      pageIndex: el.page,
      systemIndex: bestSys.index,
      svgX: el.x / posScale,
      svgY: el.y / posScale,
      svgSx: el.sx / posScale,
      svgSy: el.sy / posScale,
      noteIds: [],
    };
    segmentsById.set(seg.id, seg);

    let list = segmentsBySystem.get(bestSys.index);
    if (!list) {
      list = [];
      segmentsBySystem.set(bestSys.index, list);
    }
    list.push(seg);
  }

  const notesById = new Map<string, ScoreNoteBox>();
  let nextNoteId = 0;

  for (const raw of rawSystems) {
    const sys = systems[raw.index]!;
    const segs = segmentsBySystem.get(raw.index);
    if (!segs || segs.length === 0 || raw.noteBoxes.length === 0) continue;

    const assignedBySeg = new Map<number, Array<{ id: string; cy: number }>>();
    for (const nb of raw.noteBoxes) {
      const noteW = Math.max(20, nb.maxX - nb.minX);
      const noteH = Math.max(20, nb.maxY - nb.minY);
      const leftPad = Math.max(130, noteW * 1.45);

      let bestSeg: SposSegmentInSvg | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const seg of segs) {
        const rightPad = Math.max(seg.svgSx, noteW) + 45;
        if (nb.minX < seg.svgX - leftPad || nb.minX > seg.svgX + rightPad) continue;
        // Normal noteheads start right at seg.svgX; 2nd-interval displaced heads touch seg.svgX with nb.maxX
        const dist = Math.min(Math.abs(nb.minX - seg.svgX), Math.abs(nb.maxX - seg.svgX) + 12);
        if (dist < bestDist) {
          bestDist = dist;
          bestSeg = seg;
        }
      }
      if (!bestSeg) continue;

      const id = `ms-n-${nextNoteId++}`;
      const systemLocalBox: NormalizedBox = {
        x: clamp01((nb.minX - sys.svgCrop.x) / Math.max(1, sys.svgCrop.width)),
        y: clamp01((nb.minY - sys.svgCrop.y) / Math.max(1, sys.svgCrop.height)),
        width: clamp01(noteW / Math.max(1, sys.svgCrop.width)),
        height: clamp01(noteH / Math.max(1, sys.svgCrop.height)),
      };
      const pageNormBox: NormalizedBox = {
        x: clamp01(nb.minX / raw.pageW),
        y: clamp01(nb.minY / raw.pageH),
        width: clamp01(noteW / raw.pageW),
        height: clamp01(noteH / raw.pageH),
      };

      notesById.set(id, {
        id,
        pageIndex: raw.pageIndex,
        systemIndex: raw.index,
        box: pageNormBox,
        systemLocalBox,
      });

      let list = assignedBySeg.get(bestSeg.id);
      if (!list) {
        list = [];
        assignedBySeg.set(bestSeg.id, list);
      }
      list.push({ id, cy: (nb.minY + nb.maxY) * 0.5 });
    }

    for (const seg of segs) {
      const assigned = assignedBySeg.get(seg.id);
      if (assigned && assigned.length > 0) {
        // Top-to-bottom Y order matches highest-to-lowest pitch order
        assigned.sort((a, b) => a.cy - b.cy);
        seg.noteIds = assigned.map((item) => item.id);
      }
    }
  }

  // 5. Assign system startMs/endMs from spos events (falling back to mpos events if spos empty)
  const sysTimeBounds = systems.map(() => ({ minMs: Number.POSITIVE_INFINITY, maxMs: 0 }));
  for (const ev of spos.events) {
    const seg = segmentsById.get(ev.elid);
    if (!seg) continue;
    const b = sysTimeBounds[seg.systemIndex]!;
    b.minMs = Math.min(b.minMs, ev.positionMs);
    b.maxMs = Math.max(b.maxMs, ev.positionMs);
  }
  const durationMs = Math.max(
    timeline ? timeline.durationMicros / 1000 : 0,
    spos.events.reduce((m, e) => Math.max(m, e.positionMs), 0),
  );
  for (let i = 0; i < systems.length; i++) {
    const b = sysTimeBounds[i]!;
    if (Number.isFinite(b.minMs)) {
      systems[i]!.startMs = b.minMs;
      systems[i]!.endMs = Math.max(b.minMs + 1, b.maxMs);
    } else {
      const prevEnd = i > 0 ? systems[i - 1]!.endMs : 0;
      systems[i]!.startMs = prevEnd;
      systems[i]!.endMs = prevEnd + 1000;
    }
  }

  const cursorRuns = buildMuseScoreCursorRuns(systems, segmentsById, spos.events, durationMs);

  // Sync timeline.timemap to the native MuseScore noteheads for vector-only active notehead highlights
  if (timeline) {
    timeline.timemap = buildNativeMuseScoreTimemap(timeline, segmentsById, spos.events);
  }

  const layoutIndex: ScoreLayoutIndex = {
    pageCount: themedSvgs.length,
    systems,
    notesById,
    notatedIdMap: new Map(),
    cursorRuns,
    usePrebuiltCursorRuns: true,
  };

  const renderResult: VerovioRenderResult = {
    version: 'musescore-native',
    pageCount: themedSvgs.length,
    svgs: themedSvgs,
    timemap: [],
    expansionMap: {},
    hasEncodedSystemBreaks: true,
    breaksModeUsed: 'encoded',
    noteOnsets: [],
  };

  return { renderResult, layoutIndex };
}

/**
 * Unified score rendering + layout indexing entry point shared by live preview,
 * project reopen, rerenders, and offline export. Uses MuseScore Studio 4's native
 * engraved SVGs when available on `.mscz` projects, and Verovio otherwise.
 */
export async function renderAndIndexProjectScore(
  rawXml: string,
  project: ProjectDocument,
  timeline: TimelineIR,
): Promise<MuseScoreNativeRenderOutput> {
  if (project.score?.format === 'mscz' && project.score.engraving) {
    const nativeOut = renderMuseScoreNativeScore(project.score.engraving, project, timeline);
    if (nativeOut) {
      return nativeOut;
    }
  }

  const renderResult = await renderProjectScore(rawXml, project);
  if (project.score?.format === 'mscz') {
    syncMuseScoreTimemap(timeline, renderResult);
  } else {
    timeline.timemap = renderResult.timemap.map(({ tstamp, on, off }) => ({
      tstampMs: tstamp,
      onIds: on ?? [],
      offIds: off ?? [],
    }));
  }
  return {
    renderResult,
    layoutIndex: buildScoreLayoutIndex(renderResult),
  };
}
