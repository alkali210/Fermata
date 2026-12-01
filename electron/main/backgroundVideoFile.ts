import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { isBackgroundVideoPath, type ProjectAssetAuthorizer } from './assetAuth';

const MAX_VIDEO_RANGE_BYTES = 8 * 1024 * 1024;

async function withBackgroundVideoFile<T>(
  authorizer: ProjectAssetAuthorizer,
  requestedPath: string,
  useFile: (file: FileHandle, size: number, resolvedPath: string) => T | Promise<T>,
): Promise<T> {
  if (typeof requestedPath !== 'string' || !requestedPath.trim() || requestedPath.includes('\0')) {
    throw new Error('Invalid background video path');
  }
  const auth = await authorizer.resolveAuthorizedRead(requestedPath);
  if (!auth.ok) throw new Error(auth.error);
  if (!isBackgroundVideoPath(auth.resolvedPath)) {
    throw new Error('Background videos must be MP4, MOV, or WebM files');
  }

  const fileName = basename(auth.resolvedPath);
  try {
    // Avoid blocking on a named pipe before verifying that the path is a regular file.
    const file = await open(auth.resolvedPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = await file.stat();
      if (!stats.isFile()) throw new Error(`Background video is not a regular file: ${fileName}`);
      if (!Number.isSafeInteger(stats.size) || stats.size < 0) {
        throw new Error(`Background video file size is out of range: ${fileName}`);
      }
      return await useFile(file, stats.size, auth.resolvedPath);
    } finally {
      await file.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error(`Missing background video: ${fileName}`);
    if (code === 'EACCES' || code === 'EPERM') throw new Error(`Cannot access background video: ${fileName}`);
    throw err;
  }
}

export function getBackgroundVideoInfo(authorizer: ProjectAssetAuthorizer, requestedPath: string) {
  return withBackgroundVideoFile(authorizer, requestedPath, (_file, size, filePath) => ({ filePath, size }));
}

export async function readBackgroundVideoRange(
  authorizer: ProjectAssetAuthorizer,
  filePath: string,
  start: number,
  end: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new RangeError('Invalid background video byte range');
  }
  const length = end - start;
  if (length > MAX_VIDEO_RANGE_BYTES) {
    throw new RangeError('Background video byte ranges are limited to 8 MiB per read');
  }

  return withBackgroundVideoFile(authorizer, filePath, async (file, size) => {
    if (end > size) throw new RangeError('Background video byte range exceeds file size');
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(bytes, offset, length - offset, start + offset);
      if (bytesRead === 0) throw new Error('Background video ended before the requested range was read');
      offset += bytesRead;
    }
    return bytes;
  });
}
