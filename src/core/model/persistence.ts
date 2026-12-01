import {
  createDefaultProjectDocument,
  createDefaultVisualPreset,
  SCHEMA_VERSION,
  type ProjectDocument,
  type VisualPreset,
} from './project';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeDefaults<T>(defaults: T, incoming: unknown): T {
  if (!isPlainObject(defaults) || !isPlainObject(incoming)) {
    return (incoming !== undefined ? incoming : defaults) as T;
  }
  const result: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(incoming)) {
    const inVal = incoming[key];
    if (inVal === undefined) continue;
    const defVal = result[key];
    if (isPlainObject(defVal) && isPlainObject(inVal)) {
      result[key] = mergeDefaults(defVal, inVal);
    } else {
      result[key] = inVal;
    }
  }
  return result as T;
}

function validateSchemaVersion(raw: Record<string, unknown>, label: string): void {
  const ver = raw['schemaVersion'];
  if (typeof ver !== 'number' || !Number.isInteger(ver) || ver < 1) {
    throw new Error(`Invalid ${label}: missing or invalid schemaVersion`);
  }
  if (ver > SCHEMA_VERSION) {
    throw new Error(
      `Unsupported ${label} schemaVersion ${ver} (current supported version is ${SCHEMA_VERSION})`,
    );
  }
}

export function serializeVisualPreset(preset: VisualPreset): string {
  return JSON.stringify({ ...preset, schemaVersion: SCHEMA_VERSION }, null, 2);
}

export function parseVisualPreset(json: string): VisualPreset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid visual preset JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid visual preset: root value must be a JSON object');
  }
  validateSchemaVersion(parsed, 'visual preset');

  const defaults = createDefaultVisualPreset();
  const merged = mergeDefaults(defaults, parsed);
  // Preserve discriminated union replacement for background when kind changes
  if (isPlainObject(parsed['background']) && typeof parsed['background']['kind'] === 'string') {
    merged.background = parsed['background'] as VisualPreset['background'];
  }
  merged.schemaVersion = SCHEMA_VERSION;
  return merged;
}

export function serializeProjectDocument(doc: ProjectDocument): string {
  return JSON.stringify({ ...doc, schemaVersion: SCHEMA_VERSION }, null, 2);
}

export function parseProjectDocument(json: string): ProjectDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`Invalid project JSON: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid project document: root value must be a JSON object');
  }
  validateSchemaVersion(parsed, 'project document');

  const title = typeof parsed['title'] === 'string' ? parsed['title'] : 'Untitled';
  const defaults = createDefaultProjectDocument(title);
  const merged = mergeDefaults(defaults, parsed);
  if (isPlainObject(parsed['visual'])) {
    merged.visual = parseVisualPreset(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...parsed['visual'] }));
  }
  if (Array.isArray(parsed['tracks'])) {
    merged.tracks = parsed['tracks'] as ProjectDocument['tracks'];
  }
  if (isPlainObject(parsed['export'])) {
    merged.export = mergeDefaults(defaults.export, parsed['export']) as unknown as ProjectDocument['export'];
  }
  merged.schemaVersion = SCHEMA_VERSION;
  return merged;
}
