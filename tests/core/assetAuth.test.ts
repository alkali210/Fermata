import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProjectAssetAuthorizer } from '../../electron/main/assetAuth';

describe('Project-scoped asset read authorization (PRJ-01 / security)', () => {
  it('resolves relative asset paths strictly against the project directory rather than process.cwd()', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'fermata-proj-rel-'));
    try {
      const projectPath = join(projectDir, 'song.fermata.json');
      const json = JSON.stringify({
        schemaVersion: 1,
        audio: { soundFontPath: 'assets/piano.sf2', externalAudioPath: './audio/take.wav' },
        visual: { background: { kind: 'image', sourcePath: 'images/bg.png' } },
      });

      const confirmExternal = vi.fn(async () => false);
      const authorizer = new ProjectAssetAuthorizer({ confirmExternalAssets: confirmExternal });
      await authorizer.activateProject(projectPath, json);

      // Inside-project relative paths do not require external confirmation
      expect(confirmExternal).not.toHaveBeenCalled();

      // Reading relative paths from renderer resolves against projectDir even though cwd is repo root
      const sfAuth = await authorizer.resolveAuthorizedRead('assets/piano.sf2');
      expect(sfAuth.ok).toBe(true);
      expect(sfAuth.resolvedPath).toBe(resolve(projectDir, 'assets/piano.sf2'));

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
});
