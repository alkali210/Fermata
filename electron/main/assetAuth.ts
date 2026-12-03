import { realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';

export type ProjectAssetKind = 'score' | 'audio' | 'image' | 'video' | 'soundfont';

export interface ProjectAssetReference {
  rawRef: string;
  kind: ProjectAssetKind;
}

export interface ExternalAssetPromptEntry {
  rawRef: string;
  resolvedPath: string;
  targetPath?: string;
  kind: ProjectAssetKind;
}

interface ProjectAuthorizedEntry {
  resolvedPath: string;
  kind: ProjectAssetKind;
  requireInsideBaseDir: boolean;
}

interface ActiveProjectScope {
  baseDir: string;
  assets: Map<string, ProjectAuthorizedEntry>;
}

export const BACKGROUND_VIDEO_EXTENSIONS: readonly string[] = ['.mp4', '.mov', '.webm'];

const ALLOWED_EXTENSIONS: Record<ProjectAssetKind, readonly string[]> = {
  score: ['.musicxml', '.xml', '.mxl'],
  audio: ['.wav', '.mp3', '.flac', '.ogg', '.m4a'],
  image: ['.png', '.jpg', '.jpeg', '.webp'],
  video: BACKGROUND_VIDEO_EXTENSIONS,
  soundfont: ['.sf2', '.sf3'],
};

export function isBackgroundVideoPath(filePath: string): boolean {
  return BACKGROUND_VIDEO_EXTENSIONS.includes(extname(filePath).toLowerCase());
}

function isAllowedAssetExtension(kind: ProjectAssetKind, filePath: string): boolean {
  return ALLOWED_EXTENSIONS[kind].includes(extname(filePath).toLowerCase());
}

export function normalizePathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizePathKey(rootDir);
  const normCandidate = normalizePathKey(candidatePath);
  const rel = relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

export function extractProjectAssetRefs(rawJson: string): ProjectAssetReference[] {
  const refs: ProjectAssetReference[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return refs;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return refs;
  }
  const obj = parsed as Record<string, unknown>;

  const audio = obj['audio'];
  if (audio && typeof audio === 'object' && !Array.isArray(audio)) {
    const audioObj = audio as Record<string, unknown>;
    if (hasNonEmptyString(audioObj['soundFontPath']) && !audioObj['embeddedSoundFont']) {
      refs.push({ rawRef: audioObj['soundFontPath'], kind: 'soundfont' });
    }
    if (hasNonEmptyString(audioObj['externalAudioPath']) && !audioObj['embeddedAudio']) {
      refs.push({ rawRef: audioObj['externalAudioPath'], kind: 'audio' });
    }
  }

  const visual = obj['visual'];
  if (visual && typeof visual === 'object' && !Array.isArray(visual)) {
    const bg = (visual as Record<string, unknown>)['background'];
    if (bg && typeof bg === 'object' && !Array.isArray(bg)) {
      const bgObj = bg as Record<string, unknown>;
      if (
        bgObj['kind'] === 'image' &&
        hasNonEmptyString(bgObj['sourcePath']) &&
        !hasNonEmptyString(bgObj['bytesBase64'])
      ) {
        refs.push({ rawRef: bgObj['sourcePath'], kind: 'image' });
      }
      if (bgObj['kind'] === 'video' && hasNonEmptyString(bgObj['sourcePath'])) {
        refs.push({ rawRef: bgObj['sourcePath'], kind: 'video' });
      }
    }
  }

  const score = obj['score'];
  if (score && typeof score === 'object' && !Array.isArray(score)) {
    const scoreObj = score as Record<string, unknown>;
    if (
      hasNonEmptyString(scoreObj['sourcePath']) &&
      !hasNonEmptyString(scoreObj['rawXml']) &&
      !hasNonEmptyString(scoreObj['bytesBase64'])
    ) {
      refs.push({ rawRef: scoreObj['sourcePath'], kind: 'score' });
    }
  }

  return refs;
}

export interface ProjectAssetAuthorizerDeps {
  confirmExternalAssets?: (
    projectFilePath: string,
    externalAssets: readonly ExternalAssetPromptEntry[],
  ) => Promise<boolean>;
  realpathFn?: (targetPath: string) => Promise<string>;
}

/**
 * Enforces project-scoped file read authorization. Asset paths declared inside a
 * project JSON are only auto-granted when they resolve strictly within the project's
 * directory; external paths require explicit user confirmation and are revoked as
 * soon as a different project is opened.
 */
export class ProjectAssetAuthorizer {
  private readonly userPickedPaths = new Set<string>();
  private activeProjectScope: ActiveProjectScope | null = null;
  private readonly confirmExternalAssets: (
    projectFilePath: string,
    externalAssets: readonly ExternalAssetPromptEntry[],
  ) => Promise<boolean>;
  private readonly realpathFn: (targetPath: string) => Promise<string>;

  constructor(deps: ProjectAssetAuthorizerDeps = {}) {
    this.confirmExternalAssets = deps.confirmExternalAssets ?? (async () => false);
    this.realpathFn = deps.realpathFn ?? ((p) => realpath(p));
  }

  authorizeUserPickedPath(filePath: string): void {
    this.userPickedPaths.add(normalizePathKey(filePath));
  }

  private async resolveCanonicalPath(
    targetPath: string,
  ): Promise<{ exists: true; realPath: string } | { exists: false; missing: boolean }> {
    try {
      const realPath = await this.realpathFn(targetPath);
      return { exists: true, realPath };
    } catch (err) {
      // Allow missing files to pass through so readAuthorizedFile reports missing=true cleanly
      const code = (err as NodeJS.ErrnoException)?.code;
      return { exists: false, missing: code === 'ENOENT' };
    }
  }

  async activateProject(projectFilePath: string, rawJson: string): Promise<void> {
    const baseDir = dirname(resolve(projectFilePath));
    const scope: ActiveProjectScope = {
      baseDir,
      assets: new Map(),
    };
    // Replace active scope immediately so opening a new project revokes previous project grants
    this.activeProjectScope = scope;

    const baseDirTarget = await this.resolveCanonicalPath(baseDir);
    const realBaseDir = baseDirTarget.exists ? baseDirTarget.realPath : baseDir;

    const refs = extractProjectAssetRefs(rawJson);
    const externalPending: ExternalAssetPromptEntry[] = [];
    const seenKeys = new Set<string>();

    for (const { rawRef, kind } of refs) {
      if (!isAllowedAssetExtension(kind, rawRef)) {
        continue;
      }

      const resolvedPath = isAbsolute(rawRef) ? resolve(rawRef) : resolve(baseDir, rawRef);
      const key = normalizePathKey(resolvedPath);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);

      const target = await this.resolveCanonicalPath(resolvedPath);
      if (target.exists && !isAllowedAssetExtension(kind, target.realPath)) {
        // Reject symlinks whose real target violates the extension allowlist.
        continue;
      }
      if (!target.exists && !target.missing) {
        continue;
      }

      if (
        this.userPickedPaths.has(key) ||
        (target.exists && this.userPickedPaths.has(normalizePathKey(target.realPath)))
      ) {
        scope.assets.set(key, { resolvedPath, kind, requireInsideBaseDir: false });
        continue;
      }

      const isContained =
        isPathInsideDir(baseDir, resolvedPath) &&
        (target.exists ? isPathInsideDir(realBaseDir, target.realPath) : target.missing);
      if (isContained) {
        scope.assets.set(key, { resolvedPath, kind, requireInsideBaseDir: true });
        continue;
      }

      const targetPath =
        target.exists && normalizePathKey(target.realPath) !== key ? target.realPath : undefined;
      externalPending.push(
        targetPath ? { rawRef, resolvedPath, targetPath, kind } : { rawRef, resolvedPath, kind },
      );
    }

    if (externalPending.length === 0) {
      return;
    }

    const allowed = await this.confirmExternalAssets(projectFilePath, externalPending);
    if (!allowed || this.activeProjectScope !== scope) {
      return;
    }

    for (const extEntry of externalPending) {
      const key = normalizePathKey(extEntry.resolvedPath);
      scope.assets.set(key, {
        resolvedPath: extEntry.resolvedPath,
        kind: extEntry.kind,
        requireInsideBaseDir: false,
      });
    }
  }

  async resolveAuthorizedRead(
    requestedPath: string,
  ): Promise<{ ok: true; resolvedPath: string } | { ok: false; resolvedPath: string; error: string }> {
    const scope = this.activeProjectScope;
    if (scope) {
      const scopedCandidate = isAbsolute(requestedPath)
        ? resolve(requestedPath)
        : resolve(scope.baseDir, requestedPath);
      const entry = scope.assets.get(normalizePathKey(scopedCandidate));
      if (entry) {
        const target = await this.resolveCanonicalPath(entry.resolvedPath);
        if (target.exists) {
          if (!isAllowedAssetExtension(entry.kind, target.realPath)) {
            return {
              ok: false,
              resolvedPath: target.realPath,
              error: 'Path target has disallowed file type',
            };
          }
          if (entry.requireInsideBaseDir) {
            const baseTarget = await this.resolveCanonicalPath(scope.baseDir);
            if (
              !isPathInsideDir(scope.baseDir, entry.resolvedPath) ||
              !baseTarget.exists ||
              !isPathInsideDir(baseTarget.realPath, target.realPath)
            ) {
              return {
                ok: false,
                resolvedPath: entry.resolvedPath,
                error: 'Path escapes active project directory',
              };
            }
          }
          return { ok: true, resolvedPath: target.realPath };
        }
        if (!target.missing) {
          return {
            ok: false,
            resolvedPath: entry.resolvedPath,
            error: 'Path escapes active project directory',
          };
        }
        if (entry.requireInsideBaseDir && !isPathInsideDir(scope.baseDir, entry.resolvedPath)) {
          return {
            ok: false,
            resolvedPath: entry.resolvedPath,
            error: 'Path escapes active project directory',
          };
        }
        return { ok: true, resolvedPath: entry.resolvedPath };
      }
    }

    if (isAbsolute(requestedPath)) {
      const absResolved = resolve(requestedPath);
      if (this.userPickedPaths.has(normalizePathKey(absResolved))) {
        const target = await this.resolveCanonicalPath(absResolved);
        if (target.exists) {
          return { ok: true, resolvedPath: target.realPath };
        }
        if (target.missing) {
          return { ok: true, resolvedPath: absResolved };
        }
        return {
          ok: false,
          resolvedPath: absResolved,
          error: 'Path is not authorized (re-import file from disk to grant access)',
        };
      }
      return {
        ok: false,
        resolvedPath: absResolved,
        error: 'Path is not authorized (re-import file from disk to grant access)',
      };
    }

    const fallbackResolved = scope ? resolve(scope.baseDir, requestedPath) : resolve(requestedPath);
    return {
      ok: false,
      resolvedPath: fallbackResolved,
      error: 'Path is not authorized (re-import file from disk to grant access)',
    };
  }
}
