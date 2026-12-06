export interface ScoreSvgThemeOptions {
  /** Primary color for staves, clefs, stems, noteheads, and text (e.g. '#f4f4f5' for dark mode). */
  inkColor: string;
  /** Highlight color applied to currently sounding notes (`.fermata-active-note`). */
  highlightColor: string;
  /** Optional explicit width/height override; keeps viewBox intact. */
  transparentBackground?: boolean;
}

const DEFAULT_THEME: ScoreSvgThemeOptions = {
  inkColor: '#f4f4f5',
  highlightColor: '#38bdf8',
  transparentBackground: true,
};

/**
 * Strips potentially dangerous scripts, event handlers, and external references from Verovio SVG output,
 * and injects transparent-background + vector recoloring styles (SCO-02, Section 10.3).
 */
export function sanitizeAndThemeScoreSvg(
  rawSvg: string,
  options: Partial<ScoreSvgThemeOptions> = {},
): string {
  const theme: ScoreSvgThemeOptions = { ...DEFAULT_THEME, ...options };

  let svg = rawSvg;

  // 1. Strip dangerous elements (<script>, <foreignObject>)
  svg = svg.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  svg = svg.replace(/<script\b[^>]*\/\s*>/gi, '');
  svg = svg.replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '');

  // 2. Strip inline event handler attributes (e.g., onload="...", onclick='...')
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // 3. Strip javascript:/vbscript: URIs and external http(s) href/xlink:href/src attributes
  svg = svg.replace(
    /\s+(?:xlink:)?(?:href|src)\s*=\s*(?:"\s*(?:javascript:|vbscript:|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|https?:|\/\/)[^']*')/gi,
    '',
  );

  // 4. Strip external url(http...) references inside style attributes
  svg = svg.replace(/url\(\s*["']?\s*(?:https?:|\/\/)[^)]*\)/gi, 'none');

  // 5. Remove opaque white full-page backgrounds (Verovio <rect> and MuseScore Studio <path>)
  if (theme.transparentBackground !== false) {
    svg = svg.replace(
      /<rect\b[^>]*\bfill\s*=\s*(?:"(?:#fff|#ffffff|white)"|'(?:#fff|#ffffff|white)')[^>]*\/?\s*>/gi,
      (match) => {
        // Only remove full-bleed background rects, preserve small white notation primitives if any
        if (/width\s*=\s*["']100%["']/i.test(match) || /class\s*=\s*["'][^"']*background/i.test(match)) {
          return '';
        }
        return match;
      },
    );
    svg = svg.replace(
      /<path\b[^>]*\bfill\s*=\s*(?:"(?:#fff|#ffffff|white)"|'(?:#fff|#ffffff|white)')[^>]*\/?\s*>/gi,
      (match) => {
        const cls = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match);
        const className = (cls?.[1] ?? cls?.[2] ?? '').trim();
        const dAttr = /\bd\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match);
        const d = (dAttr?.[1] ?? dAttr?.[2] ?? '').trim();
        if (className === '' && /^M\s*0[\s,]+0\b/i.test(d)) {
          return '';
        }
        return match;
      },
    );
  }

  // 6. Inject clean vector theme <style> inside <svg ...>
  const styleBlock = `<style id="fermata-score-theme"><![CDATA[
svg {
  background: transparent !important;
  color: var(--fermata-score-ink);
  --fermata-score-ink: ${theme.inkColor};
  --fermata-score-highlight: ${theme.highlightColor};
}
svg .definition-scale,
svg .page-margin,
svg .system,
svg .measure,
svg .staff,
svg .layer {
  color: var(--fermata-score-ink) !important;
}
svg path:not([fill="none"]):not([fill="transparent"]),
svg rect:not([fill="none"]):not([fill="transparent"]),
svg polygon:not([fill="none"]):not([fill="transparent"]),
svg polyline:not([fill="none"]):not([fill="transparent"]),
svg circle:not([fill="none"]):not([fill="transparent"]),
svg ellipse:not([fill="none"]):not([fill="transparent"]),
svg use:not([fill="none"]):not([fill="transparent"]) {
  fill: currentColor;
}
svg [fill="none"] {
  fill: none !important;
}
svg path[stroke],
svg path[stroke-width],
svg line,
svg rect[stroke],
svg rect[stroke-width],
svg polyline,
svg polygon[stroke],
svg polygon[stroke-width],
svg circle[stroke],
svg ellipse[stroke] {
  stroke: currentColor;
}
svg .bounding-box,
svg .bounding-box rect {
  fill: transparent !important;
  stroke: none !important;
}
svg text,
svg tspan {
  fill: var(--fermata-score-ink);
}
svg .fermata-active-note,
svg .fermata-active-note * {
  color: var(--fermata-score-highlight) !important;
  fill: var(--fermata-score-highlight) !important;
  stroke: var(--fermata-score-highlight) !important;
}
]]></style>`;

  const svgOpenMatch = /<svg\b[^>]*>/i.exec(svg);
  if (!svgOpenMatch) {
    throw new Error('Invalid SVG input: missing <svg> root element');
  }

  const insertPos = svgOpenMatch.index + svgOpenMatch[0].length;
  return `${svg.slice(0, insertPos)}\n${styleBlock}\n${svg.slice(insertPos)}`;
}
