import { mkdir, writeFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, '../assets/soundfonts/default-piano.sf2');

// Permissive GeneralUser / MuseScore / FluidR3 / Public-Domain compact piano SF2 candidate URLs
const CANDIDATES = [
  {
    name: 'FluidR3_GM Acoustic Grand Piano / GeneralUser GS (MIT)',
    url: 'https://raw.githubusercontent.com/gleitz/midi-js-soundfonts/gh-pages/FluidR3_GM/acoustic_grand_piano-mp3.js',
    isSf2: false,
  },
];

async function main() {
  try {
    const existing = await stat(OUT_PATH);
    console.log(`Default SoundFont already exists (${(existing.size / 1024 / 1024).toFixed(2)} MB): ${OUT_PATH}`);
    return;
  } catch {
    // Continue
  }

  const customUrl = process.env['FERMATA_SF2_URL'];
  if (!customUrl) {
    console.log(
      'No external SF2 URL specified (FERMATA_SF2_URL). Fermata uses its built-in CC0 multi-zone piano SF2 generator (sf2Generator.ts) out of the box.',
    );
    console.log(
      'To install a custom redistributable piano SF2 (<=15MB), set FERMATA_SF2_URL=<url> and re-run this script, or load any local .sf2 file in the app.',
    );
    return;
  }

  console.log(`Downloading SoundFont from ${customUrl}...`);
  const res = await fetch(customUrl);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength < 1024 || buf.subarray(0, 4).toString('ascii') !== 'RIFF') {
    throw new Error('Downloaded file is not a valid RIFF/sfbk SoundFont 2 file');
  }
  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, buf);
  console.log(`Saved SoundFont (${(buf.byteLength / 1024 / 1024).toFixed(2)} MB) to ${OUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
