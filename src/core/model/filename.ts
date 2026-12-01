const WINDOWS_RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const SCORE_EXTENSION_RE = /\.(?:musicxml|xml|mxl)$/i;

/**
 * Strips known MusicXML / MXL score extensions from an imported filename.
 */
export function stripScoreExtension(fileName: string): string {
  return fileName.trim().replace(SCORE_EXTENSION_RE, '');
}

/**
 * Sanitizes a user-facing title or filename stem for cross-platform filesystem use
 * while preserving Unicode letters/characters (e.g. CJK, kana, Latin accents).
 */
export function sanitizeFileNameStem(raw: string | undefined, fallback: string): string {
  const normalized = (raw ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s_]+|[.\s]+$/g, '');

  const stem = !normalized || /^_+$/.test(normalized) ? fallback : normalized;
  return WINDOWS_RESERVED_NAMES.test(stem) ? `${stem}_` : stem;
}

/**
 * Builds the default export / save filename, preferring the imported score's filename
 * (without extension) over project title, then falling back cleanly.
 */
export function buildDefaultExportFileName(
  scoreFileName: string | undefined,
  projectTitle: string | undefined,
  extension: string,
  fallback = 'fermata-export',
): string {
  const fromScore = scoreFileName ? stripScoreExtension(scoreFileName) : '';
  const preferred = fromScore.trim().length > 0 ? fromScore : projectTitle;
  const stem = sanitizeFileNameStem(preferred, fallback);
  const cleanExt = extension.replace(/^\.+/, '');
  return `${stem}.${cleanExt}`;
}
