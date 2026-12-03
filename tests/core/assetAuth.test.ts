import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProjectAssetAuthorizer } from '../../electron/main/assetAuth';
import { getBackgroundVideoInfo, readBackgroundVideoRange } from '../../electron/main/backgroundVideoFile';

describe('Project-scoped asset read authorization (PRJ-01 / security)', () => {
  it('resolves relative asset paths strictly against the project directory rather than process.cwd()', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'fermata-proj-rel-'));
    try {
      const projectPath = join(projectDir, 'song.fermata.json');
      const json = JSON.stringify({
        schemaVersion: 1,
        audio: { soundFontPath: 'assets/piano.sf3', externalAudioPath: './audio/take.wav' },
        visual: { background: { kind: 'image', sourcePath: 'images/bg.png' } },
      });

      const confirmExternal = vi.fn(async () => false);
      const authorizer = new ProjectAssetAuthorizer({ confirmExternalAssets: confirmExternal });
      await authorizer.activateProject(projectPath, json);

      // Inside-project relative paths do not require external confirmation
      expect(confirmExternal).not.toHaveBeenCalled();

      // Reading relative paths from renderer resolves against projectDir even though cwd is repo root
      const sfAuth = await authorizer.resolveAuthorizedRead('assets/piano.sf3');
      expect(sfAuth.ok).toBe(true);
      expect(sfAuth.resolvedPath).toBe(resolve(projectDir, 'assets/piano.sf3'));

      const absBgAuth = await authorizer.resolveAuthorizedRead(resolve(projectDir, 'images/bg.png'));
      expect(absBgAuth.ok).toBe(true);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('requires user confirmation for paths outside the project folder and revokes grants when opening another project', async () => {
    const projADir = await mkdtemp(join(tmpdir(), 'fermata-proj-a-'));
    const projBDir = await mkdtemp(join(tmpdir(), 'fermata-proj-b-'));
    const externalDir = await mkdtemp(join(tmpdir(), 'fermata-ext-'));
    try {
      const extSf2 = resolve(externalDir, 'shared.sf2');
      const projAPath = join(projADir, 'a.fermata.json');
      const projBPath = join(projBDir, 'b.fermata.json');

      const jsonA = JSON.stringify({
        schemaVersion: 1,
        audio: { soundFontPath: extSf2, externalAudioPath: 'local.wav' },
        visual: { background: { kind: 'image', sourcePath: 'local.png' } },
      });

      // Denied confirmation must reject reading external file
      const authorizerDeny = new ProjectAssetAuthorizer({ confirmExternalAssets: async () => false });
      await authorizerDeny.activateProject(projAPath, jsonA);
      expect((await authorizerDeny.resolveAuthorizedRead(extSf2)).ok).toBe(false);
      expect((await authorizerDeny.resolveAuthorizedRead('local.wav')).ok).toBe(true);

      // Approved confirmation allows reading ONLY while Project A is active
      const confirmApprove = vi.fn(async () => true);
      const authorizerAllow = new ProjectAssetAuthorizer({ confirmExternalAssets: confirmApprove });
      await authorizerAllow.activateProject(projAPath, jsonA);
      expect(confirmApprove).toHaveBeenCalledTimes(1);
      expect((await authorizerAllow.resolveAuthorizedRead(extSf2)).ok).toBe(true);
      expect((await authorizerAllow.resolveAuthorizedRead('local.wav')).ok).toBe(true);

      // Opening Project B revokes Project A's grants (both local and confirmed external)
      await authorizerAllow.activateProject(projBPath, JSON.stringify({ schemaVersion: 1 }));
      expect((await authorizerAllow.resolveAuthorizedRead(extSf2)).ok).toBe(false);
      expect((await authorizerAllow.resolveAuthorizedRead(resolve(projADir, 'local.wav'))).ok).toBe(false);
    } finally {
      await rm(projADir, { recursive: true, force: true });
      await rm(projBDir, { recursive: true, force: true });
      await rm(externalDir, { recursive: true, force: true });
    }
  });

  it('rejects disallowed file extensions and symlink escapes outside the project folder', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'fermata-proj-sec-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'fermata-out-sec-'));
    try {
      const projectPath = join(projectDir, 'sec.fermata.json');
      const sneakyJson = JSON.stringify({
        schemaVersion: 1,
        audio: { soundFontPath: 'secrets.txt', externalAudioPath: 'symlinked.wav' },
        visual: { background: { kind: 'image', sourcePath: 'escape.png' } },
      });

      const confirmSpy = vi.fn(async () => true);
      const symlinkPath = resolve(projectDir, 'symlinked.wav');
      const authorizer = new ProjectAssetAuthorizer({
        confirmExternalAssets: confirmSpy,
        realpathFn: async (p) => {
          if (resolve(p).toLowerCase() === symlinkPath.toLowerCase()) {
            return resolve(outsideDir, 'target.wav');
          }
          return resolve(p);
        },
      });

      await authorizer.activateProject(projectPath, sneakyJson);

      // secrets.txt has invalid extension -> never authorized, never prompts
      expect((await authorizer.resolveAuthorizedRead('secrets.txt')).ok).toBe(false);
      // symlinked.wav resolves outside projectDir via realpath -> treated as external prompt if reached,
      // and even if symlink appeared after activation, resolveAuthorizedRead checks realpath again.
      const escapedAuth = await authorizer.resolveAuthorizedRead(resolve(outsideDir, 'target.wav'));
      expect(escapedAuth.ok).toBe(false);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects symlinks to disallowed extensions and reveals real target paths for external symlinks', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'fermata-proj-sym-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'fermata-out-sym-'));
    try {
      const projectPath = join(projectDir, 'sym.fermata.json');
      const insideDisguised = resolve(projectDir, 'inside.mp4');
      const insideSecret = resolve(projectDir, 'secret.env');
      const outsideDisguised = resolve(projectDir, 'outside-secret.mp4');
      const outsideSecret = resolve(outsideDir, 'secret.txt');
      const outsideValidLink = resolve(projectDir, 'external-link.mp4');
      const outsideValidTarget = resolve(outsideDir, 'real-clip.mp4');

      // 1) In-project and out-of-project symlinks pointing to disallowed extensions are rejected without prompting
      const confirmDisguised = vi.fn(async () => true);
      const authDisguised = new ProjectAssetAuthorizer({
        confirmExternalAssets: confirmDisguised,
        realpathFn: async (p) => {
          const r = resolve(p).toLowerCase();
          if (r === insideDisguised.toLowerCase()) return insideSecret;
          if (r === outsideDisguised.toLowerCase()) return outsideSecret;
          return resolve(p);
        },
      });
      await authDisguised.activateProject(
        projectPath,
        JSON.stringify({ visual: { background: { kind: 'video', sourcePath: 'inside.mp4' } } }),
      );
      expect(confirmDisguised).not.toHaveBeenCalled();
      expect((await authDisguised.resolveAuthorizedRead('inside.mp4')).ok).toBe(false);

      await authDisguised.activateProject(
        projectPath,
        JSON.stringify({ visual: { background: { kind: 'video', sourcePath: 'outside-secret.mp4' } } }),
      );
      expect(confirmDisguised).not.toHaveBeenCalled();
      expect((await authDisguised.resolveAuthorizedRead('outside-secret.mp4')).ok).toBe(false);

      // 2) External symlink pointing to a valid video extension reveals targetPath in prompt and resolves to realpath
      const confirmValid = vi.fn(async () => true);
      let swappedTarget: string | null = null;
      const authValid = new ProjectAssetAuthorizer({
        confirmExternalAssets: confirmValid,
        realpathFn: async (p) => {
          if (resolve(p).toLowerCase() === outsideValidLink.toLowerCase()) {
            return swappedTarget ?? outsideValidTarget;
          }
          return resolve(p);
        },
      });
      await authValid.activateProject(
        projectPath,
        JSON.stringify({ visual: { background: { kind: 'video', sourcePath: 'external-link.mp4' } } }),
      );
      expect(confirmValid).toHaveBeenCalledWith(projectPath, [
        {
          rawRef: 'external-link.mp4',
          resolvedPath: outsideValidLink,
          targetPath: outsideValidTarget,
          kind: 'video',
        },
      ]);
      const authorized = await authValid.resolveAuthorizedRead('external-link.mp4');
      expect(authorized).toEqual({ ok: true, resolvedPath: outsideValidTarget });

      // 3) Post-activation symlink swap to a disallowed file type is rejected on read
      swappedTarget = outsideSecret;
      const afterSwap = await authValid.resolveAuthorizedRead('external-link.mp4');
      expect(afterSwap.ok).toBe(false);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('Background video file access', () => {
  it('requires approval for external project videos and rechecks authorization on each read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fermata-video-auth-'));
    try {
      const videoPath = join(dir, 'external.mp4');
      const projectPath = join(dir, 'project', 'song.fermata.json');
      await writeFile(videoPath, Uint8Array.of(10, 20));
      const json = JSON.stringify({
        visual: { background: { kind: 'video', sourcePath: videoPath } },
      });
      let approved = false;
      const confirmExternalAssets = vi.fn(async () => approved);
      const authorizer = new ProjectAssetAuthorizer({ confirmExternalAssets });

      await authorizer.activateProject(projectPath, json);
      expect(confirmExternalAssets).toHaveBeenLastCalledWith(projectPath, [
        { rawRef: videoPath, resolvedPath: videoPath, kind: 'video' },
      ]);
      await expect(getBackgroundVideoInfo(authorizer, videoPath)).rejects.toThrow('not authorized');
      await expect(readBackgroundVideoRange(authorizer, videoPath, 0, 1)).rejects.toThrow('not authorized');

      approved = true;
      await authorizer.activateProject(projectPath, json);
      await expect(getBackgroundVideoInfo(authorizer, videoPath)).resolves.toEqual({ filePath: videoPath, size: 2 });

      await authorizer.activateProject(join(dir, 'other.fermata.json'), '{}');
      await expect(readBackgroundVideoRange(authorizer, videoPath, 0, 1)).rejects.toThrow('not authorized');
      authorizer.authorizeUserPickedPath(videoPath);
      await expect(readBackgroundVideoRange(authorizer, videoPath, 0, 1)).resolves.toEqual(Uint8Array.of(10));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads exact bounded byte ranges from project-relative videos', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fermata-video-range-'));
    try {
      const videoName = 'backdrop.WEBM';
      const authorizer = new ProjectAssetAuthorizer();
      await authorizer.activateProject(join(dir, 'song.fermata.json'), JSON.stringify({
        visual: { background: { kind: 'video', sourcePath: videoName } },
      }));
      await expect(getBackgroundVideoInfo(authorizer, videoName)).rejects.toThrow(`Missing background video: ${videoName}`);

      await writeFile(join(dir, videoName), Uint8Array.of(0, 10, 20, 30, 40));
      await expect(getBackgroundVideoInfo(authorizer, videoName)).resolves.toEqual({ filePath: join(dir, videoName), size: 5 });
      await expect(readBackgroundVideoRange(authorizer, videoName, 1, 4)).resolves.toEqual(Uint8Array.of(10, 20, 30));
      await expect(readBackgroundVideoRange(authorizer, videoName, 4, 5)).resolves.toEqual(Uint8Array.of(40));
      await expect(readBackgroundVideoRange(authorizer, videoName, 5, 5)).resolves.toEqual(new Uint8Array());
      await expect(readBackgroundVideoRange(authorizer, videoName, 4, 6)).rejects.toThrow('exceeds file size');
      await expect(readBackgroundVideoRange(authorizer, videoName, 0, 8 * 1024 * 1024 + 1)).rejects.toThrow('8 MiB');
      for (const [start, end] of [[-1, 1], [0.5, 1], [2, 1], [0, NaN], [0, Number.MAX_SAFE_INTEGER + 1]]) {
        await expect(readBackgroundVideoRange(authorizer, videoName, start!, end!)).rejects.toThrow('Invalid');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsupported formats even if the path was granted by another picker', async () => {
    const filePath = resolve('not-a-video.txt');
    const authorizer = new ProjectAssetAuthorizer();
    authorizer.authorizeUserPickedPath(filePath);
    await expect(getBackgroundVideoInfo(authorizer, filePath)).rejects.toThrow('MP4, MOV, or WebM');
    await expect(readBackgroundVideoRange(authorizer, filePath, 0, 1)).rejects.toThrow('MP4, MOV, or WebM');
  });
});
