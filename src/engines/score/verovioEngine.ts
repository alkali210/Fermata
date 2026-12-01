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

    if (!toolkit.setOptions(vrvOptions)) {
      throw new Error(`Verovio failed to apply options: ${toolkit.getLog()}`);
    }

    if (!toolkit.loadData(musicXml)) {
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
