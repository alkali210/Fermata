import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ALL_FORMATS, BufferSource, Input } from 'mediabunny';

const ROOT = process.cwd();
const ELECTRON_EXE = resolve(ROOT, 'node_modules/electron/dist/electron.exe');
const REPORT_ABS = resolve(
  ROOT,
  `.bench-out/ui-smoke-${Date.now()}-${randomUUID().slice(0, 8)}.json`,
);

async function verifyMp4Streams(filePath, expectedSeconds = 1.0) {
  const s = await stat(filePath);
  const buf = await readFile(filePath);
  const headerValid = buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70;
  if (!headerValid) {
    throw new Error(`${filePath} missing MP4 ftyp header`);
  }

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BufferSource(buf),
  });

  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    if (!videoTrack || !audioTrack) {
      throw new Error(`${filePath} missing video (${Boolean(videoTrack)}) or audio (${Boolean(audioTrack)}) track`);
    }
    const videoDurationSec = await videoTrack.computeDuration();
    const audioDurationSec = await audioTrack.computeDuration();
    if (
      Math.abs(videoDurationSec - expectedSeconds) > 0.15 ||
      Math.abs(audioDurationSec - expectedSeconds) > 0.15 ||
      Math.abs(videoDurationSec - audioDurationSec) > 0.15
    ) {
      throw new Error(
        `${filePath} stream duration mismatch: video=${videoDurationSec.toFixed(3)}s, audio=${audioDurationSec.toFixed(3)}s, expected ~${expectedSeconds.toFixed(3)}s`,
      );
    }

    return {
      bytes: s.size,
      headerValid,
      videoDurationSec,
      audioDurationSec,
      codedWidth: videoTrack.codedWidth,
      codedHeight: videoTrack.codedHeight,
    };
  } finally {
    input.dispose();
  }
}

async function main() {
  console.log('Launching Electron StudioWorkbench for UI, MXL reopen & 16:9 / 9:16 export smoke check...');
  const child = spawn(ELECTRON_EXE, ['.', `--ui-smoke=${REPORT_ABS}`], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  const exitCode = await new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('close', (code) => resolveExit(code ?? 1));
  });

  if (exitCode !== 0) {
    let diag = '';
    try {
      const errReport = JSON.parse(await readFile(REPORT_ABS, 'utf8'));
      if (errReport?.error) diag = ` (${errReport.error})`;
    } catch {
      // Electron exited before writing report for this run
    }
    console.error(`Electron exited with code ${exitCode}${diag}; aborting UI smoke check.`);
    process.exit(exitCode);
  }

  const report = JSON.parse(await readFile(REPORT_ABS, 'utf8'));
  console.log('\n=== Fermata Studio UI Smoke Summary ===');
  console.log(`Passed: ${report.passed}`);
  console.log(`Title: ${report.title}, Tracks: ${report.tracks}, Systems: ${report.systems}`);
  console.log(`MXL Save/Reopen Verified: ${report.mxlReopenVerified}`);
  console.log(`Undo/Redo Verified: ${report.undoRedoVerified}`);

  if (!report.mxlReopenVerified) {
    throw new Error('MXL project save/reopen verification failed');
  }

  if (!report.export16x9?.targetPath || !report.export9x16?.targetPath) {
    throw new Error('Missing 16:9 or 9:16 export artifact path in smoke report');
  }

  const info16 = await verifyMp4Streams(report.export16x9.targetPath, 1.0);
  console.log(
    `16:9 ${info16.codedWidth}x${info16.codedHeight} MP4: ${report.export16x9.averageFps.toFixed(1)} fps | ${(info16.bytes / 1024).toFixed(1)} KB | video=${info16.videoDurationSec.toFixed(3)}s | audio=${info16.audioDurationSec.toFixed(3)}s`,
  );

  const info9 = await verifyMp4Streams(report.export9x16.targetPath, 1.0);
  console.log(
    `9:16 ${info9.codedWidth}x${info9.codedHeight} MP4: ${report.export9x16.averageFps.toFixed(1)} fps | ${(info9.bytes / 1024).toFixed(1)} KB | video=${info9.videoDurationSec.toFixed(3)}s | audio=${info9.audioDurationSec.toFixed(3)}s`,
  );

  if (!report.passed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
