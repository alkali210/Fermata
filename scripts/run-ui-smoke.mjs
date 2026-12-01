import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const ELECTRON_EXE = resolve(ROOT, 'node_modules/electron/dist/electron.exe');
const REPORT_ABS = resolve(ROOT, '.bench-out/ui-smoke.json');

async function verifyMp4Header(filePath) {
  const s = await stat(filePath);
  const buf = await readFile(filePath);
  const valid = buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70;
  return { bytes: s.size, valid };
}

async function main() {
  console.log('Launching Electron StudioWorkbench for UI & 16:9 / 9:16 export smoke check...');
  const child = spawn(ELECTRON_EXE, ['.', `--ui-smoke=${REPORT_ABS}`], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  const exitCode = await new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('close', (code) => resolveExit(code ?? 1));
  });

  const report = JSON.parse(await readFile(REPORT_ABS, 'utf8'));
  console.log('\n=== Fermata Studio UI Smoke Summary ===');
  console.log(`Passed: ${report.passed}`);
  console.log(`Title: ${report.title}, Tracks: ${report.tracks}, Systems: ${report.systems}`);
  console.log(`Undo/Redo Verified: ${report.undoRedoVerified}`);

  if (report.export16x9?.targetPath) {
    const h16 = await verifyMp4Header(report.export16x9.targetPath);
    console.log(
      `16:9 1080p MP4: ${report.export16x9.averageFps.toFixed(1)} fps | ${(h16.bytes / 1024).toFixed(1)} KB | ftyp=${h16.valid}`,
    );
    if (!h16.valid) throw new Error('16:9 export missing MP4 ftyp header');
  }

  if (report.export9x16?.targetPath) {
    const h9 = await verifyMp4Header(report.export9x16.targetPath);
    console.log(
      `9:16 1080x1920 MP4: ${report.export9x16.averageFps.toFixed(1)} fps | ${(h9.bytes / 1024).toFixed(1)} KB | ftyp=${h9.valid}`,
    );
    if (!h9.valid) throw new Error('9:16 export missing MP4 ftyp header');
  }

  if (exitCode !== 0 || !report.passed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
