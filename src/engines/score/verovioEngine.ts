import type { ProjectDocument } from '@core/model/project';
import createVerovioModule from 'verovio/wasm';
import { VerovioToolkit } from 'verovio/esm';
import type {
  ExpansionMap,
  TimeMapEntry,
  VerovioModule,
  VerovioOptions,
} from 'verovio';
import { sanitizeAndThemeScoreSvg, type ScoreSvgThemeOptions } from './svgSanitizer';

let modulePromise: Promise<VerovioModule> | null = null;

async function getVerovioModule(): Promise<VerovioModule> {
  if (!modulePromise) {
    modulePromise = createVerovioModule();
  }
  return modulePromise;
}

export interface VerovioRenderOptions {
  preferEncodedBreaks?: boolean;
  pageWidth?: number;
  pageHeight?: number;
  scale?: number;
  theme?: Partial<ScoreSvgThemeOptions>;
}

export interface VerovioTimemapNoteHit {
  tstampMs: number;
  id: string;
  notatedId: string;
}

export interface VerovioRenderResult {
  version: string;
  pageCount: number;
  svgs: string[];
  timemap: TimeMapEntry[];
  expansionMap: ExpansionMap;
  hasEncodedSystemBreaks: boolean;
  breaksModeUsed: 'encoded' | 'auto';
  noteOnsets: VerovioTimemapNoteHit[];
}

export function detectEncodedSystemBreaks(xml: string): boolean {
  return /<print\b[^>]*\bnew-system\s*=\s*(?:"yes"|'yes')/i.test(xml);
}

function normalizePartPedals(segment: string, maxStaves: number): string {
  return segment.replace(
    /<direction\b[^>]*>[\s\S]*?<\/direction>/gi,
    (directionBlock) => {
      if (!/<pedal\b/i.test(directionBlock)) {
        return directionBlock;
      }

      // Attach grand-staff/multi-staff <pedal> directions without explicit <staff> to the bottom staff
      // so Verovio doesn't default to staff 1 and break pedal stop/start chains across measures.
      let normalized = directionBlock;
      if (maxStaves > 1 && !/<staff\b[^>]*>/i.test(normalized)) {
        normalized = normalized.replace(/<\/direction>/i, `<staff>${maxStaves}</staff></direction>`);
      }

      if (!/<pedal\b[^>]*\btype\s*=\s*(?:"change"|'change')/i.test(normalized)) {
        return normalized;
      }
      const stopBlock = normalized.replace(
        /<pedal\b([^>]*?)\btype\s*=\s*(?:"change"|'change')([^>]*?)(\s*\/?)>/gi,
        '<pedal$1type="stop"$2$3>',
      );
      const startBlock = normalized.replace(
        /<pedal\b([^>]*?)\btype\s*=\s*(?:"change"|'change')([^>]*?)(\s*\/?)>/gi,
        (_m, before: string, after: string, slash: string) => {
          const combined = `${before} ${after}`;
          const hasLine = /\bline\s*=\s*(?:"yes"|'yes')/i.test(combined);
          const hasSign = /\bsign\s*=/i.test(combined);
          const extraSign = hasLine && !hasSign ? ' sign="no"' : '';
          return `<pedal${before}type="start"${after}${extraSign}${slash}>`;
        },
      );
      return `${stopBlock}\n${startBlock}`;
    },
  );
}

/**
 * Normalizes MusicXML `<pedal>` directions for Verovio: assigns missing `<staff>`
 * tags on multi-staff parts to the bottom staff and splits `<pedal type="change"/>`
 * into stop+start pairs so brackets and symbols render cleanly across systems.
 */
export function normalizePedalsForVerovio(xml: string): string {
  if (!/<part\b/i.test(xml)) {
    return normalizePartPedals(xml, 1);
  }
  return xml.replace(/<part\b[^>]*>[\s\S]*?<\/part>/gi, (partBlock) => {
    let maxStaves = 1;
    for (const m of partBlock.matchAll(/<staves>\s*(\d+)\s*<\/staves>/gi)) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > maxStaves) {
        maxStaves = n;
      }
    }
    return normalizePartPedals(partBlock, maxStaves);
  });
}

/**
 * Renders MusicXML through Verovio WASM with native vector transparency,
 * dark/custom SVG recoloring, system-break preservation/fallback (SCO-01..SCO-03),
 * and timemap extraction.
 */
export async function renderScoreWithVerovio(
  musicXml: string,
  options: VerovioRenderOptions = {},
): Promise<VerovioRenderResult> {
  const vrvModule = await getVerovioModule();
  const toolkit = new VerovioToolkit(vrvModule);

  try {
    const hasEncodedSystemBreaks = detectEncodedSystemBreaks(musicXml);
    const preferEncoded = options.preferEncodedBreaks ?? true;
    const breaksModeUsed: 'encoded' | 'auto' =
      preferEncoded && hasEncodedSystemBreaks ? 'encoded' : 'auto';

    const vrvOptions: VerovioOptions = {
      pageWidth: options.pageWidth ?? 2100,
      pageHeight: options.pageHeight ?? 2970,
      adjustPageHeight: true,
      scale: options.scale ?? 40,
      breaks: breaksModeUsed,
      header: 'none',
      footer: 'none',
      xmlIdSeed: 1,
      svgViewBox: true,
      svgBoundingBoxes: true,
    };

    const preparedXml = normalizePedalsForVerovio(musicXml);

    if (!toolkit.setOptions(vrvOptions)) {
      throw new Error(`Verovio failed to apply options: ${toolkit.getLog()}`);
    }

    if (!toolkit.loadData(preparedXml)) {
      const log = toolkit.getLog().trim();
      throw new Error(`Verovio failed to load MusicXML${log ? `: ${log}` : ''}`);
    }

    const pageCount = toolkit.getPageCount();
    if (pageCount <= 0) {
      throw new Error('Verovio produced zero pages for the input MusicXML');
    }

    const svgs: string[] = [];
    for (let page = 1; page <= pageCount; page++) {
      const rawSvg = toolkit.renderToSVG(page, false);
      svgs.push(sanitizeAndThemeScoreSvg(rawSvg, options.theme));
    }

    const timemap = toolkit.renderToTimemap({
      includeMeasures: true,
      includeRests: false,
    });
    const expansionMap = toolkit.renderToExpansionMap();

    const noteOnsets: VerovioTimemapNoteHit[] = [];
    for (const entry of timemap) {
      if (!entry.on) continue;
      for (const id of entry.on) {
        const notatedId = toolkit.getNotatedIdForElement(id) || id;
        noteOnsets.push({
          tstampMs: entry.tstamp,
          id,
          notatedId,
        });
      }
    }

    return {
      version: toolkit.getVersion(),
      pageCount,
      svgs,
      timemap,
      expansionMap,
      hasEncodedSystemBreaks,
      breaksModeUsed,
      noteOnsets,
    };
  } finally {
    toolkit.destroy();
  }
}

export function renderProjectScore(musicXml: string, project: ProjectDocument): Promise<VerovioRenderResult> {
  return renderScoreWithVerovio(musicXml, {
    preferEncodedBreaks: project.score?.format !== 'mscz' && project.visual.score.preferEncodedSystemBreaks,
    pageWidth: project.export.height > project.export.width ? 1200 : 1850,
    scale: 48,
    theme: {
      inkColor: project.visual.score.inverted ? project.visual.score.colorHex : '#111827',
      highlightColor: project.visual.score.highlightColorHex,
    },
  });
}
