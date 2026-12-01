import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const ELECTRON_EXE = resolve(ROOT, 'node_modules/electron/dist/electron.exe');
const REPORT_ABS = resolve(
  ROOT,
  `.bench-out/p0-report-${Date.now()}-${randomUUID().slice(0, 8)}.json`,
);

async function verifyBinaryContainer(filePath, container) {
  const s = await stat(filePath);
  const fd = await readFile(filePath);
  const head = fd.subarray(0, 16);
  const valid =
    container === 'mp4'
      ? head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70
      : head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  return { bytes: s.size, valid };
}

async function main() {
  console.log('Launching Electron for P0 Empirical Verification...');
  const child = spawn(ELECTRON_EXE, ['.', `--p0-verify=${REPORT_ABS}`], {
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
    console.error(`Electron exited with code ${exitCode}${diag}; aborting P0 verification.`);
    process.exit(exitCode);
  }

  const reportRaw = await readFile(REPORT_ABS, 'utf8');
  const report = JSON.parse(reportRaw);

  console.log('\n=== Fermata P0 Verification Summary ===');
  console.log(`Overall Passed: ${report.overallPassed}`);
  if (report.webgpu?.available) {
    console.log(
      `GPU: ${report.webgpu.adapterDescription} (${report.webgpu.adapterVendor}), rgba16float=${report.webgpu.supportsRgba16FloatRenderable}`,
    );
  }
  if (report.renderOnly1080p) {
    console.log(
      `Render-Only 1080p: ${report.renderOnly1080p.fps} fps (${report.renderOnly1080p.frames} frames in ${report.renderOnly1080p.durationMs}ms)`,
    );
  }
  for (const b of report.risk2ExportBenchmarks ?? []) {
    const fileInfo = b.passed
      ? await verifyBinaryContainer(b.targetPath, b.container)
      : { bytes: 0, valid: false };
    console.log(
      `- ${b.name}: ${b.averageFps} fps (target ${b.targetFps}) | ${(fileInfo.bytes / 1024).toFixed(1)} KB | headerValid=${fileInfo.valid}`,
    );
  }
  console.log(
    `Verovio: passed=${report.risk3Verovio?.passed}, cornerAlpha=${report.risk3Verovio?.cornerAlpha}, inkPixels=${report.risk3Verovio?.opaquePixelCount}`,
  );
  console.log(
    `SpessaSynth: passed=${report.risk4SpessaSynth?.passed}, offlineErr=${report.risk4SpessaSynth?.maxOfflineErrorMs}ms, workletDrift=${report.risk4SpessaSynth?.maxWorkletDriftMs}ms`,
  );

  if (exitCode !== 0 || !report.overallPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
