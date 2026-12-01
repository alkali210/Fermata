import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MusicXmlImporter } from '@engines/score/musicXmlImporter';
import { sanitizeAndThemeScoreSvg } from '@engines/score/svgSanitizer';
import { renderScoreWithVerovio } from '@engines/score/verovioEngine';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/musicxml');

async function loadFixture(name: string): Promise<Uint8Array> {
  const buf = await readFile(resolve(FIXTURES_DIR, name));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

describe('Verovio WASM & MusicXML/MXL importer (P0 Risk #3)', () => {
  const importer = new MusicXmlImporter();

  it('imports grand staff chords & multi-voice fixture and preserves encoded system breaks', async () => {
    const bytes = await loadFixture('01_grand_staff_chords.musicxml');
    const result = await importer.importFromBytes(bytes, '01_grand_staff_chords.musicxml');

    expect(result.scoreAsset.format).toBe('musicxml');
    expect(result.scoreAsset.hasEncodedSystemBreaks).toBe(true);
    expect(result.timelineIR.tracks.length).toBe(2);
    expect(result.timelineIR.tracks.every((t) => t.visible && !t.muted)).toBe(true);
    expect(result.timelineIR.performanceNotes.length).toBeGreaterThanOrEqual(13);
    expect(result.timelineIR.timemap?.length).toBeGreaterThan(0);

    const vrv = await renderScoreWithVerovio(result.scoreAsset.rawXml!, {
      preferEncodedBreaks: true,
      theme: { inkColor: '#f4f4f5', highlightColor: '#38bdf8' },
    });
    expect(vrv.breaksModeUsed).toBe('encoded');
    expect(vrv.pageCount).toBeGreaterThanOrEqual(1);
    expect(vrv.svgs[0]).toContain('background: transparent !important');
    expect(vrv.svgs[0]).toContain('--fermata-score-ink: #f4f4f5');
    expect(vrv.svgs[0]).toContain('--fermata-score-highlight: #38bdf8');
    // Should contain system groups rendered by Verovio
    expect(vrv.svgs[0]).toContain('class="system"');
  });

  it('handles cross-staff notes, non-bijective tie merges, and sustain pedal events', async () => {
    const bytes = await loadFixture('02_cross_staff_ties.musicxml');
    const result = await importer.importFromBytes(bytes, '02_cross_staff_ties.musicxml');

    // Cross-staff B3 (MIDI 59) in voice 1 assigned to staff 2
    const crossStaffB3 = result.timelineIR.performanceNotes.find(
      (n) => n.midiPitch === 59 && n.voice === 1,
    );
    expect(crossStaffB3).toBeDefined();
    expect(crossStaffB3?.staff).toBe(2);

    // C5 (MIDI 72) and C3 (MIDI 48) are tied across the barline -> 1 performance note each with 2 scoreNoteIds
    const tiedC5 = result.timelineIR.performanceNotes.find(
      (n) => n.midiPitch === 72 && n.scoreNoteIds.length === 2,
    );
    const tiedC3 = result.timelineIR.performanceNotes.find(
      (n) => n.midiPitch === 48 && n.scoreNoteIds.length === 2,
    );
    expect(tiedC5).toBeDefined();
    expect(tiedC3).toBeDefined();
    expect(tiedC3!.endMicros - tiedC3!.startMicros).toBe(4_000_000); // 2 whole notes @ 120 BPM = 4.0s

    // Sustain pedal event
    expect(result.timelineIR.pedalEvents.length).toBe(1);
    expect(result.timelineIR.pedalEvents[0]!.value).toBe(127);
  });

  it('expands repeats and 1st/2nd volta endings and aligns Verovio timemap', async () => {
    const bytes = await loadFixture('03_repeats_volta.musicxml');
    const result = await importer.importFromBytes(bytes, '03_repeats_volta.musicxml');

    // Measure 1 (C5, D5) played twice -> occurrence 0 and occurrence 1
    const c5Occurrences = result.timelineIR.performanceNotes.filter((n) => n.midiPitch === 72);
    expect(c5Occurrences.length).toBe(2);
    expect(c5Occurrences.map((n) => n.repeatOccurrence)).toEqual([0, 1]);

    // Ending 1 (E5 = 76) played once; Ending 2 (G5 = 79) played once after tempo drop to 96 BPM
    const e5 = result.timelineIR.performanceNotes.filter((n) => n.midiPitch === 76);
    const g5 = result.timelineIR.performanceNotes.filter((n) => n.midiPitch === 79);
    expect(e5.length).toBe(1);
    expect(g5.length).toBe(1);
    expect(result.timelineIR.tempoMap.some((t) => t.bpm === 96)).toBe(true);

    const vrv = await renderScoreWithVerovio(result.scoreAsset.rawXml!);
    expect(vrv.timemap.length).toBeGreaterThan(0);
    expect(vrv.noteOnsets.length).toBeGreaterThan(0);
  });

  it('falls back to auto system breaks when XML lacks encoded breaks', async () => {
    const bytes = await loadFixture('04_unencoded_breaks.musicxml');
    const result = await importer.importFromBytes(bytes, '04_unencoded_breaks.musicxml');

    expect(result.scoreAsset.hasEncodedSystemBreaks).toBe(false);
    const vrv = await renderScoreWithVerovio(result.scoreAsset.rawXml!, {
      preferEncodedBreaks: true,
      pageWidth: 1200,
    });
    expect(vrv.breaksModeUsed).toBe('auto');
    expect(vrv.svgs[0]).toContain('<svg');
  });

  it('imports valid .mxl archive and rejects zip-slip traversal or corrupt XML', async () => {
    const xmlBytes = await loadFixture('01_grand_staff_chords.musicxml');
    const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="score.musicxml" media-type="application/vnd.recordare.musicxml+xml"/>
  </rootfiles>
</container>`;
    const validMxl = zipSync({
      'META-INF/container.xml': strToU8(containerXml),
      'score.musicxml': xmlBytes,
    });

    const mxlResult = await importer.importFromBytes(validMxl, 'test_piece.mxl');
    expect(mxlResult.scoreAsset.format).toBe('mxl');
    expect(mxlResult.timelineIR.performanceNotes.length).toBeGreaterThanOrEqual(13);

    const maliciousMxl = zipSync({
      '../evil.musicxml': xmlBytes,
    });
    await expect(importer.importFromBytes(maliciousMxl, 'evil.mxl')).rejects.toThrow(/unsafe ZIP entry path/i);

    await expect(
      importer.importFromBytes(strToU8('<not-musicxml><broken></not-musicxml>'), 'bad.musicxml'),
    ).rejects.toThrow(/score-partwise/i);
  });

  it('sanitizes scripts, event handlers, and external URLs from SVG', () => {
    const dirtySvg = `<svg viewBox="0 0 100 100" onload="alert(1)">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <script>alert("xss")</script>
      <image href="https://evil.example/tracker.png" onclick="hack()"/>
      <a xlink:href="javascript:alert(2)"><path d="M0 0 L10 10"/></a>
    </svg>`;

    const clean = sanitizeAndThemeScoreSvg(dirtySvg, {
      inkColor: '#e4e4e7',
      highlightColor: '#38bdf8',
    });

    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/onload=/i);
    expect(clean).not.toMatch(/onclick=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/https:\/\/evil\.example/i);
    expect(clean).not.toContain('fill="#ffffff"');
    expect(clean).toContain('fermata-score-theme');
  });
});
